import { afterAll, describe, expect, it } from "vitest";
import { MemoryBlobStore, LocalKms, newId, sealSecret, parseConfig } from "@silmas/core";
import { admitRun, closeDb, eq, orgs, runLimitsFromEnv, runs, secrets, seedProject, testDb, trials, usageEvents } from "@silmas/db";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { createRun, createStageHandlers, directorySource, executeRun, modelEnvFor, priceOf, serverKeysAllowed } from "../src";

const db = testDb();
afterAll(() => closeDb(db));
const offline = { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" };

describe("audit S4: who may spend the server's model keys", () => {
  it("everyone locally; on the hosted service only allow-listed organizations", async () => {
    const { orgId } = await seedProject(db);
    const org = (await db.query.orgs.findFirst({ where: eq(orgs.id, orgId) }))!;
    expect(await serverKeysAllowed(db, orgId, {})).toBe(true);
    expect(await serverKeysAllowed(db, orgId, { SILMAS_HOSTED: "1" })).toBe(false);
    expect(await serverKeysAllowed(db, orgId, { SILMAS_HOSTED: "1", SILMAS_SHARED_KEY_ORGS: "someone-else" })).toBe(false);
    expect(await serverKeysAllowed(db, orgId, { SILMAS_HOSTED: "1", SILMAS_SHARED_KEY_ORGS: `x, ${org.name.toUpperCase()}` })).toBe(true);
    expect(await serverKeysAllowed(db, orgId, { SILMAS_HOSTED: "1", SILMAS_SHARED_KEY_ORGS: orgId })).toBe(true);
  });

  it("strips server keys for other organizations, and sends a project's own key straight to its provider", async () => {
    const { orgId, project } = await seedProject(db);
    const kms = new LocalKms("test-master-key-0123456789abcdef");
    const base = { SILMAS_HOSTED: "1", ANTHROPIC_API_KEY: "server-anthropic", OPENAI_API_KEY: "server-openai", OPENAI_BASE_URL: "https://gateway.example", AI_GATEWAY_API_KEY: "gw" };
    const stripped = await modelEnvFor(db, kms, project.id, orgId, base);
    expect(stripped.ANTHROPIC_API_KEY).toBeUndefined();
    expect(stripped.OPENAI_API_KEY).toBeUndefined();
    expect(stripped.AI_GATEWAY_API_KEY).toBeUndefined();

    const sealed = await sealSecret(kms, "project-openai");
    await db.insert(secrets).values({ id: newId("sec"), orgId, projectId: project.id, name: "OPENAI_API_KEY", ciphertext: sealed.ciphertext, dekWrapped: sealed.dekWrapped, kmsKeyId: kms.keyId });
    const own = await modelEnvFor(db, kms, project.id, orgId, { ...base, SILMAS_SHARED_KEY_ORGS: orgId });
    expect(own.OPENAI_API_KEY).toBe("project-openai");
    expect(own.OPENAI_BASE_URL).toBeUndefined();
    expect(own.AI_GATEWAY_API_KEY).toBeUndefined();
    expect(own.ANTHROPIC_API_KEY).toBe("server-anthropic");
  });
});

describe("audit S4: run admission", () => {
  it("refuses a run past the active-run limit or the daily budget", async () => {
    const { orgId, project } = await seedProject(db);
    const limits = { maxActiveRuns: 2, orgDailyBudgetUsd: 10, runBudgetUsd: 0 };
    expect(await admitRun(db, orgId, limits)).toEqual({ ok: true });
    for (let i = 0; i < 2; i++) await db.insert(runs).values({ id: newId("run"), orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    const busy = await admitRun(db, orgId, limits);
    expect(busy.ok).toBe(false);
    await db.update(runs).set({ status: "completed" }).where(eq(runs.orgId, orgId));
    await db.insert(usageEvents).values({ id: newId("use"), orgId, trials: 1, tokens: 1, costUsd: 10.5 });
    const broke = await admitRun(db, orgId, limits);
    expect(broke.ok).toBe(false);
    if (!broke.ok) expect(broke.reason).toMatch(/\$10\.50/);
  });

  it("hosted defaults are on, local defaults are off", () => {
    expect(runLimitsFromEnv({ SILMAS_HOSTED: "1" })).toEqual({ maxActiveRuns: 3, orgDailyBudgetUsd: 50, runBudgetUsd: 25 });
    expect(runLimitsFromEnv({})).toEqual({ maxActiveRuns: 0, orgDailyBudgetUsd: 0, runBudgetUsd: 0 });
    expect(runLimitsFromEnv({ SILMAS_HOSTED: "1", SILMAS_RUN_BUDGET_USD: "5" }).runBudgetUsd).toBe(5);
  });
});

describe("audit S4/B15: per-run budget and per-model prices", () => {
  it("prices models individually", () => {
    const u = { inputTokens: 1_000_000, outputTokens: 0 };
    expect(priceOf("anthropic/claude-sonnet-5-5", undefined, u)).toBe(3);
    expect(priceOf("anthropic/claude-haiku-5-5", undefined, u)).toBe(1);
    expect(priceOf("openrouter/anthropic/claude-haiku-5-5", undefined, u)).toBe(1);
    expect(priceOf("openai/gpt-5.5", undefined, u)).toBe(2.5);
    expect(priceOf("reference/alpha", undefined, u)).toBe(0);
  });

  it("stops starting trials once the run's budget is spent, and records spend per trial", async () => {
    const { orgId, project } = await seedProject(db);
    const handlers = createStageHandlers({
      source: directorySource(GOLDEN_ROOT),
      modelOverride: offline,
      // the reference agents report token usage; price them so each trial costs $1
      prices: { reference: { input: 1_000_000, output: 0 } },
      limits: { maxActiveRuns: 0, orgDailyBudgetUsd: 0, runBudgetUsd: 3 },
      concurrencyPerProvider: 1,
    });
    const deps = { db, blobs: new MemoryBlobStore() };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    await executeRun(run.id, deps, handlers);
    const r = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    const ts = await db.select().from(trials).where(eq(trials.runId, run.id));
    const spend = await db.select().from(usageEvents).where(eq(usageEvents.runId, run.id));
    expect((r.summary as any).budgetReached).toBe(true);
    expect(ts.length).toBeLessThan(40);
    expect(spend.length).toBe(ts.filter((t) => t.tokensIn > 0).length);
    expect(r.costUsd).toBeCloseTo(spend.reduce((a, x) => a + x.costUsd, 0), 6);
    void parseConfig;
  });
});
