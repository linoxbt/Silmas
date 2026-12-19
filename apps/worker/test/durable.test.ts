import { afterAll, describe, expect, it } from "vitest";
import { MemoryBlobStore, newId, signDispatch, verifyDispatch } from "@silmas/core";
import { closeDb, eq, runs, runStages, seedProject, testDb, trials } from "@silmas/db";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { claimRun, createRun, createStageHandlers, directorySource, executeRun, handlersFrom } from "../src";

const db = testDb();
afterAll(() => closeDb(db));
const offline = { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" };

describe("audit B1: a run executes once", () => {
  it("a second worker cannot claim a run another worker holds", async () => {
    const { orgId, project } = await seedProject(db);
    const run = await createRun({ db, blobs: new MemoryBlobStore() }, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    expect(await claimRun(db, run.id, "worker-a")).toBeTruthy();
    expect(await claimRun(db, run.id, "worker-b")).toBeUndefined();
    expect(await claimRun(db, run.id, "worker-a")).toBeTruthy(); // the holder may renew
    // once the lease lapses another worker may take over
    expect(await claimRun(db, run.id, "worker-b", new Date(Date.now() + 5 * 60_000))).toBeTruthy();
  });

  it("two concurrent executions of one run write each trial once", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    const handlers = createStageHandlers({ source: directorySource(GOLDEN_ROOT), modelOverride: offline });
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    const [a, b] = await Promise.all([executeRun(run.id, deps, handlers), executeRun(run.id, deps, handlers)]);
    expect([a.status, b.status]).toContain("completed");
    const ts = await db.select().from(trials).where(eq(trials.runId, run.id));
    const keys = ts.map((t) => `${t.taskId}|${t.profileId}|${t.repeat}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(ts.length).toBe(40);
    const final = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(final.status).toBe("completed");
    expect(final.leaseOwner).toBeNull();
  });
});

describe("audit B5/M2: a run that runs out of time continues in a fresh worker", () => {
  it("hands the run on, and the next worker resumes the trials without repeating any", async () => {
    const { orgId, project } = await seedProject(db);
    const blobs = new MemoryBlobStore();
    const handed: string[] = [];
    const deps = { db, blobs, continueRun: async (id: string) => void handed.push(id) };
    // the first worker has almost no time left: every trial is skipped for time
    const tight = createStageHandlers({ source: directorySource(GOLDEN_ROOT), modelOverride: offline, deadlineAt: Date.now() + 1000 });
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    const first = await executeRun(run.id, deps, tight);
    expect(first.status).toBe("queued");
    expect(first.continuations).toBe(1);
    expect(handed).toEqual([run.id]);
    const stage = await db.select().from(runStages).where(eq(runStages.runId, run.id));
    expect(stage.find((s) => s.stage === "trials")!.status).toBe("interrupted");

    const roomy = createStageHandlers({ source: directorySource(GOLDEN_ROOT), modelOverride: offline });
    const second = await executeRun(run.id, deps, roomy);
    expect(second.status).toBe("completed");
    expect((await db.select().from(trials).where(eq(trials.runId, run.id))).length).toBe(40);
  });

  it("completed and failed runs are never re-executed", async () => {
    const { orgId, project } = await seedProject(db);
    let calls = 0;
    const counting = handlersFrom(() => async () => (calls++, {}));
    const run = await createRun({ db, blobs: new MemoryBlobStore() }, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    await db.update(runs).set({ status: "failed" }).where(eq(runs.id, run.id));
    expect((await executeRun(run.id, { db, blobs: new MemoryBlobStore() }, counting)).status).toBe("failed");
    expect(calls).toBe(0);
    void newId;
  });
});

describe("audit S13: dispatch requests expire", () => {
  it("accepts a fresh signature and refuses a stale, forged or other-run one", () => {
    const now = Date.now();
    const d = signDispatch("k", "run_1", now);
    expect(verifyDispatch("k", d, now)).toBe(true);
    expect(verifyDispatch("k", d, now + 11 * 60_000)).toBe(false);
    expect(verifyDispatch("other", d, now)).toBe(false);
    expect(verifyDispatch("k", { ...d, runId: "run_2" }, now)).toBe(false);
    expect(verifyDispatch("k", { ...d, exp: d.exp + 60 }, now)).toBe(false);
    expect(verifyDispatch("k", null, now)).toBe(false);
  });
});
