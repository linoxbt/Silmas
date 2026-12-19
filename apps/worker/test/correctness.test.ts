import { afterAll, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "@silmas/core";
import { closeDb, eq, runs, seedProject, testDb } from "@silmas/db";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import { agentErrorKind, createRun, createStageHandlers, directorySource, executeRun, runPlanTrial } from "../src";

const db = testDb();
afterAll(() => closeDb(db));
const offline = { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" };

describe("audit B3: only the environment's faults are ENV_ERROR", () => {
  it.each([
    [Object.assign(new Error("Request timed out"), { name: "TimeoutError" }), "env"],
    [Object.assign(new Error("Too Many Requests"), { name: "AI_APICallError", statusCode: 429 }), "env"],
    [Object.assign(new Error("Internal error"), { statusCode: 503 }), "env"],
    [Object.assign(new Error("invalid x-api-key"), { statusCode: 401 }), "env"],
    [new Error("fetch failed"), "env"],
    [new Error("This request requires more credits"), "env"],
    [Object.assign(new Error("No object generated: response did not match schema."), { name: "AI_NoObjectGeneratedError" }), "agent"],
    [Object.assign(new Error("Expected string, received number"), { name: "ZodError" }), "agent"],
  ])("%s → %s", (e, kind) => expect(agentErrorKind(e).kind).toBe(kind));

  it("a plan the model could not produce is a discovery failure, with its tokens still counted", async () => {
    const { BuiltSnapshot } = {} as never;
    void BuiltSnapshot;
    const failing = {
      plan: async () => {
        throw Object.assign(new Error("No object generated: could not parse the response."), { name: "AI_NoObjectGeneratedError", usage: { inputTokens: 1200, outputTokens: 80 } });
      },
    };
    const { buildSnapshot } = await import("@silmas/ingest");
    const { loadProjectDir } = await import("@silmas/core");
    const project = await loadProjectDir(GOLDEN_ROOT);
    const snapshot = await buildSnapshot({ root: GOLDEN_ROOT, config: project.config, blobs: new MemoryBlobStore() });
    const recorder = { registerTrial: async () => {}, exchanges: async () => [], release: async () => {} } as never;
    const r = await runPlanTrial({
      task: project.tasks[0]!,
      profile: project.config.profiles[0]!,
      repeat: 0,
      snapshot,
      recorder,
      target: { upstream: "http://mock", real: false, credentialEnv: "ACME_API_KEY", credentialValue: "x" },
      agent: failing as never,
    });
    expect(r.classification.verdict).toBe("DISCOVERY_FAILURE");
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 80 });
  });
});

describe("audit B4/B6: baselines and failure counts", () => {
  it("a complete run records failure counts; a baseline that could not run every trial is not reusable", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    const head = await materializeGolden("renamed-field-in-prose");
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    await executeRun(run.id, deps, createStageHandlers({ source: directorySource(head), modelOverride: offline }));
    const done = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect((done.summary as any).failures.tasks).toBeGreaterThan(0);

    // a baseline whose trials ran out of time (no worker to hand on to) completes as neutral, not success
    const base = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "baseline", repeats: 1 });
    await executeRun(base.id, deps, createStageHandlers({ source: directorySource(GOLDEN_ROOT), modelOverride: offline, deadlineAt: Date.now() + 1000 }));
    const b = (await db.query.runs.findFirst({ where: eq(runs.id, base.id) }))!;
    expect(b.status).toBe("completed");
    expect(b.conclusion).toBe("neutral");
  });
});
