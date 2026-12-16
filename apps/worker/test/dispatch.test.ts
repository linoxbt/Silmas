import { afterAll, describe, expect, it } from "vitest";
import { closeDb, eq, runs, seedProject, testDb } from "@silmas/db";
import { createRun, failRunSetup } from "../src";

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
