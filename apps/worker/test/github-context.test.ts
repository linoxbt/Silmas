import { afterAll, describe, expect, it } from "vitest";
import { closeDb, eq, githubInstallations, projects, runs, seedProject, testDb } from "@silmas/db";
import { createRun, contextFromProject } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

const app = {
  installation: async (id: number) => ({ commitSha: async (repo: string, ref: string) => `${id}:${repo}@${ref}` }),
} as never;

describe("GitHub context for runs started from the API", () => {
  it("uses the installation that covers the project's repository and resolves its refs", async () => {
    const { orgId, project } = await seedProject(db);
    await db.update(projects).set({ repo: "acme/Docs-Site" }).where(eq(projects.id, project.id));
    const id = Math.floor(Math.random() * 1e9);
    await db.insert(githubInstallations).values({ installationId: id, orgId, accountLogin: "acme", repos: ["acme/docs-site"] });
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1, ref: "feature/x" });
    const ctx = await contextFromProject(app, db, run);
    expect(ctx).toEqual({ installationId: id, repo: "acme/Docs-Site", headSha: `${id}:acme/Docs-Site@feature/x`, baseSha: `${id}:acme/Docs-Site@main` });
  });

  it("compares with the requested base branch and pins both commits on the run (audit B7)", async () => {
    const { orgId, project } = await seedProject(db);
    await db.update(projects).set({ repo: "acme/api" }).where(eq(projects.id, project.id));
    const id = Math.floor(Math.random() * 1e9);
    await db.insert(githubInstallations).values({ installationId: id, orgId, accountLogin: "acme", repos: ["acme/api"] });
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1, ref: "feature/y" });
    await db.update(runs).set({ summary: { baseRef: "release/2" } }).where(eq(runs.id, run.id));
    const fresh = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    const ctx = await contextFromProject(app, db, fresh);
    expect(ctx!.baseSha).toBe(`${id}:acme/api@release/2`);
    const pinned = (await db.query.runs.findFirst({ where: eq(runs.id, run.id) }))!;
    expect(pinned.headSha).toBe(`${id}:acme/api@feature/y`);
    expect(pinned.baseSha).toBe(`${id}:acme/api@release/2`);
  });

  it("has none when the project has no repository", async () => {
    const { orgId, project } = await seedProject(db);
    await db.update(projects).set({ repo: null }).where(eq(projects.id, project.id));
    const run = await createRun({ db, blobs: undefined as never }, { orgId, projectId: project.id, trigger: "api", kind: "manual", repeats: 1 });
    expect(await contextFromProject(app, db, run)).toBeUndefined();
  });
});
