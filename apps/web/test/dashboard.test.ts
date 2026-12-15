import { afterAll, describe, expect, it } from "vitest";
import { LocalKms, MemoryBlobStore, openSecret } from "@silmas/core";
import { closeDb, seedProject, testDb } from "@silmas/db";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import { createRun, createStageHandlers, directorySource, executeRun } from "@silmas/worker";
import { issueApiToken } from "../src/server/api";
import { deleteSecret, feedbackFor, listProjects, projectPage, projectSecrets, putSecret, recordFeedback, runPage, trialPage, viewerForToken } from "../src/server/dashboard";

const db = testDb();
afterAll(() => closeDb(db));

describe("phase 9: dashboard read models", () => {
  it("shows a gating PR run with its finding, ordered tasks and trials, scoped to the viewer's org", async () => {
    const { orgId, project } = await seedProject(db, "dash");
    const other = await seedProject(db, "other");
    const deps = { db, blobs: new MemoryBlobStore() };
    const head = await materializeGolden("outdated-endpoint");
    const handlers = createStageHandlers({ source: directorySource(head, GOLDEN_ROOT), offlineAgents: true });
    const run = await createRun(deps, { orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 2 });
    await executeRun(run.id, deps, handlers);

    const viewer = (await viewerForToken(db, await issueApiToken(db, orgId)))!;
    expect(await viewerForToken(db, "slm_nope")).toBeNull();
    expect((await listProjects(db, viewer)).map((p) => p.project.slug)).toEqual(["dash"]);

    const proj = (await projectPage(db, viewer, "dash"))!;
    expect(proj.runs.map((r) => r.kind).sort()).toEqual(["baseline", "pr"]);
    expect(proj.heatmap.length).toBeGreaterThan(0);

    const page = (await runPage(db, viewer, run.id))!;
    expect(page.run.conclusion).toBe("failure");
    expect(page.tasks[0]!.status).toBe("gating");
    expect(page.findings[0]!.quote).toMatch(/refund/);
    const trialId = (page.findings[0]!.evidence as any).trialIds[0];
    expect((await trialPage(db, viewer, run.id, trialId))!.trial.verdict).toBe("CONTRACT_VIOLATION");

    // another org's token sees none of it
    const outsider = (await viewerForToken(db, await issueApiToken(db, other.orgId)))!;
    expect(await runPage(db, outsider, run.id)).toBeNull();
    expect(await projectPage(db, outsider, "dash")).toBeNull();
    expect(await trialPage(db, outsider, run.id, trialId)).toBeNull();

    // feedback on findings, only from the owning org
    const fid = page.findings[0]!.id;
    expect(await recordFeedback(db, viewer, fid, "useful")).toBe(true);
    expect(await recordFeedback(db, outsider, fid, "wrong")).toBe(false);
    expect((await feedbackFor(db, [fid])).get(fid)).toEqual({ useful: 1, wrong: 0 });

    // secrets: sealed, listed by name only, tenancy-checked
    const kms = new LocalKms("test-master-key");
    expect(await putSecret(db, kms, viewer, project.id, "bad-name", "x")).toMatch(/letters/);
    expect(await putSecret(db, kms, outsider, project.id, "SANDBOX_KEY", "x")).toBe("not found");
    expect(await putSecret(db, kms, viewer, project.id, "SANDBOX_KEY", "sk_test_1")).toBeNull();
    expect(await putSecret(db, kms, viewer, project.id, "SANDBOX_KEY", "sk_test_2")).toBeNull();
    const listed = (await projectSecrets(db, viewer, project.id))!;
    expect(listed.map((x) => x.name)).toEqual(["SANDBOX_KEY"]);
    expect(JSON.stringify(listed)).not.toContain("sk_test");
    expect(await projectSecrets(db, outsider, project.id)).toBeNull();
    const row = await db.query.secrets.findFirst({ where: (t, { eq }) => eq(t.projectId, project.id) });
    expect(await openSecret(kms, row!)).toBe("sk_test_2");
    await deleteSecret(db, outsider, project.id, "SANDBOX_KEY");
    expect((await projectSecrets(db, viewer, project.id))!).toHaveLength(1);
    await deleteSecret(db, viewer, project.id, "SANDBOX_KEY");
    expect((await projectSecrets(db, viewer, project.id))!).toHaveLength(0);
  }, 120_000);
});
