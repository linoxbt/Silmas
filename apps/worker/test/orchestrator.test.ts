import { afterAll, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "@silmas/core";
import { and, closeDb, eq, findings, regressions, runs, seedProject, taskResults, testDb, trials } from "@silmas/db";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import { createRun, createStageHandlers, directorySource, executeRun, type RunReport } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

const offline = { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" };

describe("phase 7: the full pipeline on the golden suite", () => {
  it("a PR run builds its baseline, selects impacted tasks, gates and attributes the defect", async () => {
    const { orgId, project } = await seedProject(db);
    const blobs = new MemoryBlobStore();
    const head = await materializeGolden("renamed-field-in-prose");
    const reports: RunReport[] = [];
    const handlers = createStageHandlers({
      source: directorySource(head, GOLDEN_ROOT),
      modelOverride: offline,
      onReport: async (_run, r) => void reports.push(r),
    });
    const deps = { db, blobs };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "pull_request", kind: "pr", repeats: 2, prNumber: 7, headSha: "head1", baseSha: "base1" });
    const done = await executeRun(run.id, deps, handlers);
    expect(done.status).toBe("completed");

    // the baseline was built first, with the configured baseline repeats, on the base checkout
    const baseline = (await db.query.runs.findFirst({ where: eq(runs.id, done.baselineRunId!) }))!;
    expect(baseline.kind).toBe("baseline");
    expect(baseline.status).toBe("completed");
    expect(baseline.repeats).toBe(10);

    // only impacted tasks ran; the others reuse baseline results
    const final = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    const summary = final.summary as any;
    expect(summary.tasksReused).toBeGreaterThan(0);
    expect(summary.tasksRun + summary.tasksReused).toBe(20);
    const reused = await db.select().from(taskResults).where(and(eq(taskResults.runId, run.id), eq(taskResults.reused, true)));
    expect(reused.length).toBeGreaterThan(0);

    expect(final.conclusion).toBe("failure");
    const regs = await db.select().from(regressions).where(eq(regressions.runId, run.id));
    expect(regs.filter((r) => r.status === "gating").map((r) => r.taskId).sort()).toEqual(["create-customer", "create-customer-attach-card", "get-customer", "new-customer-first-charge"]);

    const fs = await db.select().from(findings).where(eq(findings.runId, run.id));
    const top = fs.find((f) => f.number === 1)!;
    expect(top.scope).toBe("docs");
    expect(top.gating).toBe(true);
    expect(top.quote).toContain("sending their name and email");
    expect(top.failureSignature).toBe("CONTRACT_VIOLATION|createCustomer|unknown_param|/body/name");

    expect(reports).toHaveLength(2); // baseline, then the PR
    const pr = reports[1]!;
    expect(pr.check.conclusion).toBe("failure");
    expect(pr.check.summary).toContain("Documentation regression detected");
    expect(pr.check.annotations[0]).toMatchObject({ path: "docs/guides/customers.md", annotation_level: "failure" });

    // trials carry signatures and transcripts
    const ts = await db.select().from(trials).where(eq(trials.runId, run.id));
    expect(ts.every((t) => t.transcriptKey && (t.verdict === "PASS" || t.failureSignature))).toBe(true);

    // M18: the author pushes the docs fix to the same PR; the report says what the push repaired
    const fixedHandlers = createStageHandlers({ source: directorySource(GOLDEN_ROOT, GOLDEN_ROOT), modelOverride: offline, onReport: async (_run, r) => void reports.push(r) });
    const next = await createRun(deps, { orgId, projectId: project.id, trigger: "pull_request", kind: "pr", repeats: 2, prNumber: 7, headSha: "head2", baseSha: "base1" });
    const fixedRun = await executeRun(next.id, deps, fixedHandlers);
    expect(fixedRun.conclusion).toBe("success");
    const fixedSummary = (await db.query.runs.findFirst({ where: eq(runs.id, next.id) }))!.summary as any;
    expect(fixedSummary.fixedSinceLastPush.sort()).toEqual(["create-customer", "create-customer-attach-card", "get-customer", "new-customer-first-charge"]);
    expect(reports.at(-1)!.check.title).toContain("4 tasks fixed since the last push");
  }, 360_000);

  it("a second PR reuses the existing baseline and passes on clean docs", async () => {
    const { orgId, project } = await seedProject(db);
    const blobs = new MemoryBlobStore();
    const deps = { db, blobs };
    const handlers = createStageHandlers({ source: directorySource(GOLDEN_ROOT, GOLDEN_ROOT), modelOverride: offline });
    const first = await executeRun((await createRun(deps, { orgId, projectId: project.id, trigger: "pull_request", kind: "pr", repeats: 2 })).id, deps, handlers);
    const second = await executeRun((await createRun(deps, { orgId, projectId: project.id, trigger: "pull_request", kind: "pr", repeats: 2 })).id, deps, handlers);
    expect(second.baselineRunId).toBe(first.baselineRunId);
    const s = (await db.query.runs.findFirst({ where: eq(runs.id, second.id) }))!;
    expect(s.conclusion).toBe("success");
    // identical docs: only always_run tasks are selected
    expect((s.summary as any).tasksRun).toBeLessThan(20);
  }, 240_000);

  it("a run whose trials mostly hit environment errors is neutral and never becomes a baseline", async () => {
    const { orgId, project } = await seedProject(db);
    const blobs = new MemoryBlobStore();
    const broken = { plan: async () => { throw new Error("Anthropic API key is missing"); } };
    const handlers = createStageHandlers({ source: directorySource(GOLDEN_ROOT), agentFor: () => broken, retryBaseMs: 0 });
    const deps = { db, blobs };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "baseline", repeats: 1 });
    await executeRun(run.id, deps, handlers);
    const final = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(final.conclusion).toBe("neutral");
    expect((final.summary as any).check.title).toMatch(/Could not evaluate/);
    expect((final.summary as any).check.summary).toMatch(/API key is missing/);

    // a PR afterwards does not reuse that baseline: it builds a fresh one
    const ok = createStageHandlers({ source: directorySource(GOLDEN_ROOT, GOLDEN_ROOT), modelOverride: offline });
    const pr = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const done = await executeRun(pr.id, deps, ok);
    expect(done.baselineRunId).not.toBe(run.id);
    expect((await db.query.runs.findFirst({ where: eq(runs.id, pr.id) }))!.conclusion).toBe("success");
  }, 120_000);

  it("a run where one model could not be reached is neutral, even when the other passed everything", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    let calls = 0;
    const broken = { plan: async () => { calls++; throw new Error("This request would exceed your available credits"); } };
    const handlers = createStageHandlers({
      source: directorySource(GOLDEN_ROOT, GOLDEN_ROOT),
      modelOverride: offline,
      agentFor: (model) => (model === "reference/beta" ? broken : undefined),
      retryBaseMs: 0,
    });
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "baseline", repeats: 1 });
    await executeRun(run.id, deps, handlers);
    const final = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(final.conclusion).toBe("neutral");
    expect((final.summary as any).check.title).toMatch(/Could not evaluate/);
    expect((final.summary as any).check.summary).toMatch(/available credits/);
    // a model out of credit is stopped after a few trials, not retried across all 20 tasks
    expect(calls).toBeLessThanOrEqual(8);
    expect(Object.keys((final.summary as any).unavailableProfiles)).toEqual(["gpt-plan"]);
    expect((final.summary as any).skippedUnavailable).toBeGreaterThan(10);
    expect((final.summary as any).check.summary).toMatch(/Stopped early for gpt-plan/);
  }, 120_000);

  it("a run out of time starts no more trials and reports that it could not evaluate", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    const handlers = createStageHandlers({ source: directorySource(GOLDEN_ROOT, GOLDEN_ROOT), modelOverride: offline, deadlineAt: Date.now() - 1 });
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "baseline", repeats: 1 });
    await executeRun(run.id, deps, handlers);
    const final = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(final.status).toBe("completed");
    expect(final.conclusion).toBe("neutral");
    expect((final.summary as any).check.title).toMatch(/time limit/);
    expect((final.summary as any).skippedForTime).toBeGreaterThan(0);
  }, 120_000);
});


describe("a pull request that adds Silmas", () => {
  it("runs the head without a baseline when the base has no config, and never fails the PR for it", async () => {
    const { orgId, project } = await seedProject(db);
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const emptyBase = await mkdtemp(join(tmpdir(), "silmas-nobase-"));
    const reports: RunReport[] = [];
    const handlers = createStageHandlers({
      source: directorySource(GOLDEN_ROOT, emptyBase),
      modelOverride: offline,
      onReport: async (_run, r) => void reports.push(r),
    });
    const deps = { db, blobs: new MemoryBlobStore() };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "pull_request", kind: "pr", repeats: 1, prNumber: 8 });
    const done = await executeRun(run.id, deps, handlers);
    expect(done.status).toBe("completed");
    expect(done.baselineRunId).toBeNull();
    const all = await db.select().from(runs).where(eq(runs.projectId, project.id));
    expect(all).toHaveLength(1); // no baseline run was attempted
    expect(reports[0]!.check.summary).toMatch(/^No baseline yet/);
    expect(reports[0]!.check.conclusion).not.toBe("failure");
  });
});
