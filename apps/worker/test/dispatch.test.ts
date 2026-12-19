import { afterAll, describe, expect, it } from "vitest";
import { MemoryBlobStore } from "@silmas/core";
import { closeDb, eq, projects, runs, seedProject, testDb, trials } from "@silmas/db";
import { createRun, failAbandonedRuns, failRunSetup, pruneOldTranscripts, runDeadline, scheduleRuns, sweepRuns } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

describe("runs that cannot start", () => {
  it("a setup failure marks a queued run failed with the reason", async () => {
    const { orgId, project } = await seedProject(db);
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    await failRunSetup(db, run.id, new Error("no source provider"));
    const row = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(row.status).toBe("failed");
    expect(row.error).toBe("setup: no source provider");
    expect(row.finishedAt).not.toBeNull();
  });

  it("does not overwrite a run that already finished", async () => {
    const { orgId, project } = await seedProject(db);
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    await db.update(runs).set({ status: "completed" }).where(eq(runs.id, run.id));
    await failRunSetup(db, run.id, "late error");
    const row = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(row.status).toBe("completed");
    expect(row.error).toBeNull();
  });
});

describe("runs the host stopped", () => {
  it("resumes a running run whose worker's lease lapsed, and fails it once it has been handed on too often", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: undefined as never };
    const lapsed = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const alive = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const spent = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const past = new Date(Date.now() - 10 * 60_000);
    await db.update(runs).set({ status: "running", leaseOwner: "w1", leaseUntil: past }).where(eq(runs.id, lapsed.id));
    await db.update(runs).set({ status: "running", leaseOwner: "w2", leaseUntil: new Date(Date.now() + 60_000) }).where(eq(runs.id, alive.id));
    await db.update(runs).set({ status: "running", leaseOwner: "w3", leaseUntil: past, continuations: 6 }).where(eq(runs.id, spent.id));
    const dispatched: string[] = [];
    await sweepRuns(db, { dispatch: async (id) => void dispatched.push(id) });
    const get = async (id: string) => (await db.query.runs.findFirst({ where: eq(runs.id, id) }))!;
    expect((await get(lapsed.id)).status).toBe("queued");
    expect((await get(lapsed.id)).continuations).toBe(1);
    expect((await get(alive.id)).status).toBe("running");
    expect((await get(spent.id)).status).toBe("failed");
    expect(dispatched).toContain(lapsed.id);
    expect(dispatched).not.toContain(alive.id);
  });

  it("re-dispatches queued runs nobody picked up, and fails ones that never started within an hour", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: undefined as never };
    const stuck = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const ancient = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const fresh = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    await db.update(runs).set({ createdAt: new Date(Date.now() - 5 * 60_000) }).where(eq(runs.id, stuck.id));
    await db.update(runs).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(runs.id, ancient.id));
    const dispatched: string[] = [];
    await sweepRuns(db, { dispatch: async (id) => void dispatched.push(id) });
    expect(dispatched).toContain(stuck.id);
    expect(dispatched).not.toContain(fresh.id);
    expect((await db.query.runs.findFirst({ where: eq(runs.id, ancient.id) }))!.status).toBe("failed");
  });

  it("keeps a long run alive across hand-offs: an old run that lapsed is resumed, not failed in the same pass", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: undefined as never };
    const old = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const handed = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
    await db.update(runs).set({ createdAt: twoHoursAgo, status: "running", leaseOwner: "w1", leaseUntil: new Date(Date.now() - 10 * 60_000), continuations: 2 }).where(eq(runs.id, old.id));
    // handed to a fresh worker 5 minutes ago (ContinueLater), never picked up
    await db.update(runs).set({ createdAt: twoHoursAgo, status: "queued", heartbeatAt: new Date(Date.now() - 5 * 60_000), continuations: 3 }).where(eq(runs.id, handed.id));
    const dispatched: string[] = [];
    await sweepRuns(db, { dispatch: async (id) => void dispatched.push(id) });
    expect((await db.query.runs.findFirst({ where: eq(runs.id, old.id) }))!.status).toBe("queued");
    expect((await db.query.runs.findFirst({ where: eq(runs.id, handed.id) }))!.status).toBe("queued");
    expect(dispatched).toEqual(expect.arrayContaining([old.id, handed.id]));
  });

  it("marks runs left running for over 20 minutes failed, and leaves recent ones alone", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: undefined as never };
    const old = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const recent = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    await db.update(runs).set({ status: "running", createdAt: new Date(Date.now() - 30 * 60_000) }).where(eq(runs.id, old.id));
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, recent.id));
    await failAbandonedRuns(db);
    const a = (await db.query.runs.findFirst({ where: eq(runs.id, old.id) }))!;
    const b = (await db.query.runs.findFirst({ where: eq(runs.id, recent.id) }))!;
    expect(a.status).toBe("failed");
    expect(a.error).toMatch(/time limit/);
    expect(b.status).toBe("running");
  });

  it("gives runs on Netlify a 12 minute trial budget", () => {
    expect(runDeadline({ NETLIFY: "true" }, 0)).toBe(12 * 60_000);
    expect(runDeadline({ SILMAS_RUN_BUDGET_MS: "1000" }, 5)).toBe(1005);
    expect(runDeadline({}, 0)).toBeUndefined();
  });
});

describe("failed runs on GitHub", () => {
  it("closes the check run as neutral with the error", async () => {
    const { reportFailureToGitHub } = await import("../src/github");
    const updates: { repo: string; id: number; body: any }[] = [];
    const app = {
      installation: async () => ({ updateCheckRun: async (repo: string, id: number, body: unknown) => void updates.push({ repo, id, body }) }),
    } as never;
    const run = {
      id: "run_x",
      summary: { github: { installationId: 1, repo: "acme/api", checkRunId: 42, headSha: "abc" } },
    } as never;
    const r = await reportFailureToGitHub(app, run, "ingest: ENOENT", "https://trysilmas.tech/");
    expect(r.posted).toBe(true);
    expect(updates[0]!.id).toBe(42);
    expect(updates[0]!.body.status).toBe("completed");
    expect(updates[0]!.body.conclusion).toBe("neutral");
    expect(updates[0]!.body.details_url).toBe("https://trysilmas.tech/runs/run_x");
    expect(updates[0]!.body.output.summary).toContain("ingest: ENOENT");
  });

  it("does nothing for runs without a check", async () => {
    const { reportFailureToGitHub } = await import("../src/github");
    expect((await reportFailureToGitHub({} as never, { id: "r", summary: {} } as never, "x")).posted).toBe(false);
  });
});

describe("scheduled baselines (M5)", () => {
  it("starts one baseline when the schedule falls due, and none again until the next time", async () => {
    const { project } = await seedProject(db);
    await db.update(projects).set({ repo: "acme/sched", settings: { schedule: "0 2 * * *" } }).where(eq(projects.id, project.id));
    const sent: string[] = [];
    const dispatch = async (id: string) => void sent.push(id);
    const mine = async () => db.select().from(runs).where(eq(runs.projectId, project.id));

    const at = Date.parse("2026-03-01T02:05:00Z");
    await scheduleRuns(db, { now: at, dispatch, env: {} });
    let rows = await mine();
    const scheduled = rows.filter((r) => r.trigger === "schedule");
    expect(scheduled).toHaveLength(1);
    const count = 1;
    expect(scheduled.every((r) => r.kind === "baseline" && r.ref === "main")).toBe(true);
    expect(sent).toContain(scheduled.at(-1)!.id);

    // ten minutes later nothing new starts: a run exists since the due time
    await scheduleRuns(db, { now: at + 10 * 60_000, dispatch, env: {} });
    rows = await mine();
    expect(rows.filter((r) => r.trigger === "schedule")).toHaveLength(count);

    // the hosted service only schedules when the operator opts in
    expect(await scheduleRuns(db, { now: at + 86_400_000, dispatch, env: { SILMAS_HOSTED: "1" } })).toEqual({ started: 0, skipped: 0 });
  });
});

describe("data retention (M11)", () => {
  it("deletes transcripts and recorded traffic older than the retention period, keeping the verdicts", async () => {
    const { orgId, project } = await seedProject(db);
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 1 });
    const blobs = new MemoryBlobStore();
    const id = `tri_${Math.random().toString(36).slice(2)}`;
    await blobs.put(`transcripts/${id}.json`, "{}");
    await blobs.put(`traffic/${id}/000.json`, "{}");
    await db.insert(trials).values({
      id,
      runId: run.id,
      orgId,
      taskId: "t",
      profileId: "p",
      repeat: 0,
      verdict: "PASS",
      transcriptKey: `transcripts/${id}.json`,
      createdAt: new Date(Date.now() - 100 * 86_400_000),
    } as never);
    expect(await pruneOldTranscripts(db, blobs, { env: {} })).toEqual({ pruned: 0 });
    const r = await pruneOldTranscripts(db, blobs, { env: { SILMAS_RETENTION_DAYS: "90" }, batch: 1000 });
    expect(r.pruned).toBeGreaterThanOrEqual(1);
    expect(blobs.data.has(`transcripts/${id}.json`)).toBe(false);
    expect(blobs.data.has(`traffic/${id}/000.json`)).toBe(false);
    const row = await db.query.trials.findFirst({ where: eq(trials.id, id) });
    expect(row!.transcriptKey).toBeNull();
    expect(row!.verdict).toBe("PASS");
  });
});
