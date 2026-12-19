import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LocalKms, newId } from "@silmas/core";
import { and, closeDb, eq, githubAppConfig, githubInstallations, memberships, orgs, sessions, testDb, users } from "@silmas/db";
import {
  appManifest,
  authorizeUrl,
  clearGitHubAppConfigCache,
  convertManifestCode,
  createSession,
  deleteSession,
  ensureInstallationOrg,
  fetchGitHubIdentity,
  installUrl,
  loadGitHubAppConfig,
  saveGitHubAppConfig,
  sessionForToken,
  switchSessionOrg,
  upsertGitHubUser,
  type ManifestConversion,
} from "../src";

const db = testDb();
const kms = new LocalKms("test-master-key");
const noEnv = {} as NodeJS.ProcessEnv;
const rand = () => 1_000_000 + Math.floor(Math.random() * 1e9);

afterAll(async () => {
  await db.delete(githubAppConfig).where(eq(githubAppConfig.id, "default"));
  clearGitHubAppConfigCache();
  await closeDb(db);
});

beforeEach(async () => {
  await db.delete(githubAppConfig).where(eq(githubAppConfig.id, "default"));
  clearGitHubAppConfigCache();
});

const conversion = (ownerId: number): ManifestConversion => ({
  id: 4242,
  slug: "silmas-test",
  name: "Silmas test",
  html_url: "https://github.com/apps/silmas-test",
  client_id: "Iv23testclient",
  client_secret: "client-secret-value",
  webhook_secret: "webhook-secret-value",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n",
  owner: { login: "lino", id: ownerId },
});

describe("GitHub App registration (manifest flow)", () => {
  it("builds a manifest pointing at this deployment", () => {
    const m = appManifest("https://trysilmas.tech/", "Silmas");
    expect(m.hook_attributes.url).toBe("https://trysilmas.tech/api/github/webhooks");
    expect(m.redirect_url).toBe("https://trysilmas.tech/api/github/app/created");
    expect(m.callback_urls).toEqual(["https://trysilmas.tech/auth/github/callback"]);
    expect(m.default_permissions).toMatchObject({ checks: "write", contents: "read", pull_requests: "write" });
    expect(m.request_oauth_on_install).toBe(true);
  });

  it("converts the code and refuses malformed codes", async () => {
    let called = "";
    const fake = (async (url: string, init: RequestInit) => {
      called = `${init.method} ${url}`;
      return new Response(JSON.stringify(conversion(1)), { status: 201, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const conv = await convertManifestCode("abc123", fake);
    expect(called).toBe("POST https://api.github.com/app-manifests/abc123/conversions");
    expect(conv.slug).toBe("silmas-test");
    await expect(convertManifestCode("../x", fake)).rejects.toThrow(/invalid/);
  });

  it("stores the secrets sealed, loads them back, and only once", async () => {
    const orgId = newId("org");
    await db.insert(orgs).values({ id: orgId, name: "registering org" });
    expect(await saveGitHubAppConfig(db, kms, conversion(77), orgId)).toBe(true);
    const row = await db.query.githubAppConfig.findFirst({ where: eq(githubAppConfig.id, "default") });
    expect(row!.secretsCiphertext).not.toContain("client-secret-value");
    expect(row!.secretsCiphertext).not.toContain("PRIVATE KEY");

    const cfg = await loadGitHubAppConfig(db, kms, noEnv);
    expect(cfg).toMatchObject({ appId: "4242", clientId: "Iv23testclient", clientSecret: "client-secret-value", webhookSecret: "webhook-secret-value", registeredByOrgId: orgId, source: "database" });
    expect(cfg!.privateKey).toContain("BEGIN RSA PRIVATE KEY");
    expect(installUrl(cfg!)).toBe("https://github.com/apps/silmas-test/installations/new");

    expect(await saveGitHubAppConfig(db, kms, { ...conversion(77), id: 9999 }, orgId)).toBe(false);
    expect((await loadGitHubAppConfig(db, kms, noEnv))!.appId).toBe("4242");
  });

  it("prefers GITHUB_APP_* variables over the stored App", async () => {
    await saveGitHubAppConfig(db, kms, conversion(5), null);
    const cfg = await loadGitHubAppConfig(db, kms, { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "k", GITHUB_WEBHOOK_SECRET: "w" } as NodeJS.ProcessEnv);
    expect(cfg).toMatchObject({ appId: "1", source: "env", webhookSecret: "w" });
  });
});

describe("Sign in with GitHub", () => {
  it("builds the authorize URL with state", () => {
    const u = new URL(authorizeUrl("cid", "https://trysilmas.tech/auth/github/callback", "st.mac"));
    expect(u.origin + u.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("state")).toBe("st.mac");
    expect(u.searchParams.get("redirect_uri")).toBe("https://trysilmas.tech/auth/github/callback");
  });

  it("trades the code and reads the user and their installations", async () => {
    const seen: string[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push(`${init.method ?? "GET"} ${new URL(url).pathname} ${(init.headers as Record<string, string>).authorization ?? ""}`);
      const path = new URL(url).pathname;
      const body =
        path === "/login/oauth/access_token" ? { access_token: "ghu_x" } : path === "/user" ? { id: 7, login: "lino", email: null } : { installations: [{ id: 55, account: { login: "lino", id: 7 } }] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const id = await fetchGitHubIdentity({ clientId: "c", clientSecret: "s" }, "code1", "https://x/cb", { fetchFn: fake });
    expect(id.user).toEqual({ id: 7, login: "lino", email: null });
    expect(id.installations).toHaveLength(1);
    expect(seen[0]).toBe("POST /login/oauth/access_token ");
    expect(seen[1]).toBe("GET /user Bearer ghu_x");
  });

  it("surfaces a refused code", async () => {
    const fake = (async () => new Response(JSON.stringify({ error: "bad_verification_code" }), { status: 200 })) as unknown as typeof fetch;
    await expect(fetchGitHubIdentity({ clientId: "c", clientSecret: "s" }, "x", "https://x/cb", { fetchFn: fake })).rejects.toThrow(/bad_verification_code/);
  });

  it("joins installation orgs, puts the App owner in the registering org, and remembers the last org", async () => {
    const ghId = rand();
    const regOrg = newId("org");
    await db.insert(orgs).values({ id: regOrg, name: "Silmas" });
    const cfg = { ownerGithubId: ghId, registeredByOrgId: regOrg };
    const ownInst = rand();
    const otherInst = rand();

    const first = await upsertGitHubUser(
      db,
      { user: { id: ghId, login: "lino", email: "l@example.com" }, installations: [{ id: ownInst, account: { login: "lino", id: ghId } }, { id: otherInst, account: { login: "acme", id: rand() } }] },
      cfg,
    );
    // the owner's own installation lands in the org that registered the App
    expect((await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, ownInst) }))!.orgId).toBe(regOrg);
    const acmeOrg = (await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, otherInst) }))!.orgId;
    expect(acmeOrg).not.toBe(regOrg);
    const roles = await db.select().from(memberships).where(eq(memberships.userId, first.userId));
    expect(Object.fromEntries(roles.map((r) => [r.orgId, r.role]))).toEqual({ [regOrg]: "owner", [acmeOrg]: "member" });

    const s = await createSession(db, first.userId, acmeOrg);
    const acme = { id: otherInst, account: { login: "acme", id: rand() } };
    const again = await upsertGitHubUser(db, { user: { id: ghId, login: "lino-renamed", email: null }, installations: [acme] }, cfg);
    expect(again.userId).toBe(first.userId);
    expect(again.orgId).toBe(acmeOrg);
    expect((await db.query.users.findFirst({ where: eq(users.id, first.userId) }))!.login).toBe("lino-renamed");

    // S5: GitHub no longer lets them reach acme's installation, so that membership goes; the session for it stops working
    const later = await upsertGitHubUser(db, { user: { id: ghId, login: "lino", email: null }, installations: [] }, cfg);
    expect(later.orgId).toBe(regOrg);
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, acmeOrg), eq(memberships.userId, first.userId)) })).toBeUndefined();
    expect(await sessionForToken(db, s.token)).toBeNull();
    // the App owner keeps the registering org
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, regOrg), eq(memberships.userId, first.userId)) })).toMatchObject({ role: "owner" });
    await deleteSession(db, s.token);
  });

  it("gives a user with no installations a personal org", async () => {
    const r = await upsertGitHubUser(db, { user: { id: rand(), login: "newcomer", email: null }, installations: [] }, null);
    const org = await db.query.orgs.findFirst({ where: eq(orgs.id, r.orgId) });
    expect(org!.name).toBe("newcomer");
    expect(await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, r.orgId), eq(memberships.userId, r.userId)) })).toMatchObject({ role: "owner" });
  });

  it("resolves the installation org once when webhook and sign-in race", async () => {
    const inst = rand();
    const [a, b] = await Promise.all([
      ensureInstallationOrg(db, { installationId: inst, accountLogin: "race", accountId: rand() }),
      ensureInstallationOrg(db, { installationId: inst, accountLogin: "race", accountId: rand() }),
    ]);
    expect(a).toBe(b);
  });

  it("sessions check expiry and membership, and switch only to the user's orgs", async () => {
    const r = await upsertGitHubUser(db, { user: { id: rand(), login: "sess", email: null }, installations: [] }, null);
    const s = await createSession(db, r.userId, r.orgId);
    expect(s.token.startsWith("sls_")).toBe(true);
    expect(await sessionForToken(db, s.token)).toMatchObject({ userId: r.userId, orgId: r.orgId, role: "owner" });
    expect(await sessionForToken(db, s.token, new Date(Date.now() + 15 * 86_400_000))).toBeNull();
    expect(await sessionForToken(db, "slm_not_a_session")).toBeNull();

    const stranger = newId("org");
    await db.insert(orgs).values({ id: stranger, name: "not mine" });
    expect(await switchSessionOrg(db, s.token, stranger)).toBe(false);

    await db.delete(memberships).where(and(eq(memberships.orgId, r.orgId), eq(memberships.userId, r.userId)));
    expect(await sessionForToken(db, s.token)).toBeNull();
    await deleteSession(db, s.token);
    expect(await db.query.sessions.findFirst({ where: eq(sessions.userId, r.userId) })).toBeUndefined();
  });
});
