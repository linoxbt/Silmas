import { afterAll, describe, expect, it } from "vitest";
import { eq } from "@silmas/db";
import { MemoryBlobStore, STAGES } from "@silmas/core";
import { closeDb, runStages, runs, seedProject, testDb } from "@silmas/db";
import { createRun, executeRun, handlersFrom, retryRun } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

describe("phase 0 exit: run moves through empty stages", () => {
  it("creates a run and completes all seven stages in order", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "manual", kind: "manual", repeats: 5 });
    expect(run.status).toBe("queued");

    const order: string[] = [];
    const handlers = handlersFrom((s) => async () => (order.push(s), { stage: s }));
    const done = await executeRun(run.id, deps, handlers);

    expect(done.status).toBe("completed");
    expect(order).toEqual([...STAGES]);
    const stages = await db.select().from(runStages).where(eq(runStages.runId, run.id));
    expect(stages).toHaveLength(7);
    expect(stages.every((s) => s.status === "completed")).toBe(true);
  });

  it("resumes after a failed stage without re-running completed stages", async () => {
    const { orgId, project } = await seedProject(db);
    const deps = { db, blobs: new MemoryBlobStore() };
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "manual", kind: "manual", repeats: 5 });
    const calls: Record<string, number> = {};
    let failOnce = true;
    const handlers = handlersFrom((s) => async () => {
          calls[s] = (calls[s] ?? 0) + 1;
          if (s === "verify" && failOnce) {
            failOnce = false;
            throw new Error("transient");
          }
          return { ok: true };
        });

    await expect(executeRun(run.id, deps, handlers)).rejects.toThrow("transient");
    const failed = await db.query.runs.findFirst({ where: eq(runs.id, run.id) });
    expect(failed!.status).toBe("failed");
    expect(failed!.error).toBe("verify: transient");

    // a failed run is not re-executed by accident; retrying it resumes from the failed stage
    expect((await executeRun(run.id, deps, handlers)).status).toBe("failed");
    expect((await retryRun(db, run.id))!.finishedAt).toBeNull();
    const done = await executeRun(run.id, deps, handlers);
    expect(done.status).toBe("completed");
    expect(calls).toMatchObject({ ingest: 1, select: 1, trials: 1, verify: 2, report: 1 });
  });
});
