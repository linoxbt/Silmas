import { afterAll, describe, expect, it } from "vitest";
import { hmacSha256, newId } from "@silmas/core";
import { and, closeDb, eq, githubInstallations, memberships, testDb, users } from "@silmas/db";
import { createSession, handleGitHubWebhook, sessionForToken, upsertGitHubUser } from "../src";

const db = testDb();
afterAll(() => closeDb(db));
const rand = () => 1_000_000 + Math.floor(Math.random() * 1e9);

function deliver(event: string, payload: unknown) {
  const raw = JSON.stringify(payload);
  const headers = new Headers({ "x-github-event": event, "x-github-delivery": newId("dlv"), "x-hub-signature-256": hmacSha256("whsec", raw) });
  return handleGitHubWebhook({ db, app: {} as never, secret: "whsec", enqueueRun: async () => {} }, headers, raw);
}

describe("organization access follows GitHub (S5, S6)", () => {
  it("makes the person who installed the App on a GitHub organization its owner", async () => {
    const installer = rand();
    const instId = rand();
    // they signed in before installing
    const u = await upsertGitHubUser(db, { user: { id: installer, login: "ada", email: null }, installations: [] }, null);
    const out = await deliver("installation", {
      action: "created",
      installation: { id: instId, account: { login: "acme-org", id: rand(), type: "Organization" } },
      repositories: [{ full_name: "acme-org/api" }],
      sender: { id: installer, login: "ada" },
    });
    expect(out.action).toBe("installed");
    const inst = await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, instId) });
    expect(inst!.installerGithubId).toBe(installer);
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, inst!.orgId), eq(memberships.userId, u.userId)) })).toMatchObject({ role: "owner" });

    // a colleague who can see the installation joins as a member, and the installer stays owner on later sign-ins
    const colleague = await upsertGitHubUser(db, { user: { id: rand(), login: "bob", email: null }, installations: [{ id: instId, account: { login: "acme-org", id: 1 } }] }, null);
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, inst!.orgId), eq(memberships.userId, colleague.userId)) })).toMatchObject({ role: "member" });
    await upsertGitHubUser(db, { user: { id: installer, login: "ada", email: null }, installations: [{ id: instId, account: { login: "acme-org", id: 1 } }] }, null);
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, inst!.orgId), eq(memberships.userId, u.userId)) })).toMatchObject({ role: "owner" });

    // uninstalling removes everyone but owners, at once: the colleague's session stops working
    const s = await createSession(db, colleague.userId, inst!.orgId);
    expect(await sessionForToken(db, s.token)).not.toBeNull();
    expect((await deliver("installation", { action: "deleted", installation: { id: instId, account: { login: "acme-org" } }, sender: { id: installer } })).action).toBe("uninstalled");
    expect(await sessionForToken(db, s.token)).toBeNull();
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, inst!.orgId), eq(memberships.userId, u.userId)) })).toMatchObject({ role: "owner" });
    expect(await db.query.users.findFirst({ where: eq(users.id, colleague.userId) })).toBeTruthy();
  });
});
