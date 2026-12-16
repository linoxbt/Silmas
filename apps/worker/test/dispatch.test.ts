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
