import { randomBytes } from "node:crypto";
import { hashToken, newId } from "@silmas/core";
import { and, eq, githubInstallations, gt, inArray, memberships, orgs, sessions, users, type Db } from "@silmas/db";
import { ensureInstallationOrg, type GitHubAppConfig } from "./app-config";

/**
 * Sign in with GitHub, through the GitHub App's own OAuth client (user-to-server tokens). The token is
 * used once, to learn who the user is and which of the App's installations they can reach; it is not stored.
 */
export const SESSION_PREFIX = "sls_";
export const SESSION_DAYS = 14;

export function authorizeUrl(clientId: string, redirectUri: string, state: string, webUrl = "https://github.com") {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, state, allow_signup: "true" });
  return `${webUrl}/login/oauth/authorize?${q}`;
}

export interface GitHubUser {
  id: number;
  login: string;
  email: string | null;
}

export interface UserInstallation {
  id: number;
  account: { login: string; id: number; type?: string };
}

export interface OAuthClientOptions {
  fetchFn?: typeof fetch;
  apiUrl?: string;
  webUrl?: string;
}

async function gh<T>(fetchFn: typeof fetch, url: string, init: RequestInit): Promise<T> {
  const res = await fetchFn(url, { ...init, headers: { accept: "application/json", "user-agent": "silmas-app", "x-github-api-version": "2022-11-28", ...init.headers } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${new URL(url).pathname}`);
  return (await res.json()) as T;
}

/** Trade the OAuth code for a user token, then read the user and the installations they can access. */
export async function fetchGitHubIdentity(cfg: Pick<GitHubAppConfig, "clientId" | "clientSecret">, code: string, redirectUri: string, o: OAuthClientOptions = {}) {
  const fetchFn = o.fetchFn ?? fetch;
  const api = (o.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  const web = (o.webUrl ?? "https://github.com").replace(/\/$/, "");
  if (!cfg.clientId || !cfg.clientSecret) throw new Error("the GitHub App has no OAuth client configured");
  const tok = await gh<{ access_token?: string; error?: string; error_description?: string }>(fetchFn, `${web}/login/oauth/access_token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: redirectUri }),
  });
  if (!tok.access_token) throw new Error(`GitHub refused the sign-in: ${tok.error_description ?? tok.error ?? "no access token"}`);
  const auth = { authorization: `Bearer ${tok.access_token}` };
  const user = await gh<GitHubUser>(fetchFn, `${api}/user`, { headers: auth });
  const installations: UserInstallation[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await gh<{ installations: UserInstallation[] }>(fetchFn, `${api}/user/installations?per_page=100&page=${page}`, { headers: auth });
    installations.push(...r.installations);
    if (r.installations.length < 100) break;
  }
  return { user: { id: user.id, login: user.login, email: user.email ?? null }, installations };
}

/**
 * Record the user and bring their memberships in line with GitHub:
 *  - one per App installation they can access now (GitHub decides access); owner when the installation
 *    is their own account or they are the person who installed it, member otherwise;
 *  - memberships of installation orgs they can no longer reach are removed, unless they own the org;
 *  - the App owner also joins the org that registered the App, as owner.
 * A user with no org gets a personal one. Returns the org to open first: the last one they used if still
 * a member, else one with an installation.
 */
export async function upsertGitHubUser(
  db: Db,
  identity: { user: GitHubUser; installations: UserInstallation[] },
  cfg?: Pick<GitHubAppConfig, "ownerGithubId" | "registeredByOrgId"> | null,
) {
  const { user, installations } = identity;
  const existing = await db.query.users.findFirst({ where: eq(users.githubId, user.id) });
  const userId = existing?.id ?? newId("usr");
  if (existing) await db.update(users).set({ login: user.login, email: user.email }).where(eq(users.id, userId));
  else await db.insert(users).values({ id: userId, githubId: user.id, login: user.login, email: user.email }).onConflictDoNothing();

  // owner is never taken away here; a member found to be an owner is promoted
  const join = async (orgId: string, role: "owner" | "member") => {
    const insert = db.insert(memberships).values({ orgId, userId, role });
    await (role === "owner" ? insert.onConflictDoUpdate({ target: [memberships.orgId, memberships.userId], set: { role: "owner" } }) : insert.onConflictDoNothing());
  };

  const installOrgs: string[] = [];
  for (const inst of installations) {
    const orgId = await ensureInstallationOrg(db, { installationId: inst.id, accountLogin: inst.account.login, accountId: inst.account.id }, cfg);
    const row = await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, inst.id) });
    const owns = inst.account.id === user.id || (row?.installerGithubId != null && row.installerGithubId === user.id);
    await join(orgId, owns ? "owner" : "member");
    installOrgs.push(orgId);
  }
  if (cfg?.registeredByOrgId && cfg.ownerGithubId === user.id) {
    await join(cfg.registeredByOrgId, "owner");
    installOrgs.push(cfg.registeredByOrgId);
  }

  // drop memberships GitHub no longer backs: orgs that exist through an installation the user cannot reach
  const viaInstall = await db.selectDistinct({ orgId: githubInstallations.orgId }).from(githubInstallations);
  const installed = new Set(viaInstall.map((r) => r.orgId));
  const reachable = new Set(installOrgs);
  const current = await db.select().from(memberships).where(eq(memberships.userId, userId));
  const stale = current.filter((m) => installed.has(m.orgId) && !reachable.has(m.orgId) && m.role !== "owner").map((m) => m.orgId);
  if (stale.length) await db.delete(memberships).where(and(eq(memberships.userId, userId), inArray(memberships.orgId, stale)));

  const mine = await db.select({ orgId: memberships.orgId }).from(memberships).where(eq(memberships.userId, userId));
  if (!mine.length) {
    const orgId = newId("org");
    await db.insert(orgs).values({ id: orgId, name: user.login });
    await join(orgId, "owner");
    return { userId, orgId };
  }
  const last = await db.query.sessions.findFirst({ where: eq(sessions.userId, userId), orderBy: (s, { desc }) => desc(s.createdAt) });
  const ids = new Set(mine.map((m) => m.orgId));
  const orgId = last && ids.has(last.orgId) ? last.orgId : (installOrgs.find((o) => ids.has(o)) ?? mine[0]!.orgId);
  return { userId, orgId };
}

export async function createSession(db: Db, userId: string, orgId: string, now = new Date()) {
  const token = SESSION_PREFIX + randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
  await db.insert(sessions).values({ id: newId("ses"), hash: hashToken(token), userId, orgId, expiresAt });
  return { token, expiresAt };
}

export async function sessionForToken(db: Db, token: string, now = new Date()) {
  if (!token.startsWith(SESSION_PREFIX)) return null;
  const row = await db.query.sessions.findFirst({ where: and(eq(sessions.hash, hashToken(token)), gt(sessions.expiresAt, now)) });
  if (!row) return null;
  // membership is checked on every request, so removing someone from an org takes effect at once
  const m = await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, row.orgId), eq(memberships.userId, row.userId)) });
  return m ? { sessionId: row.id, userId: row.userId, orgId: row.orgId, role: m.role } : null;
}

export async function deleteSession(db: Db, token: string) {
  await db.delete(sessions).where(eq(sessions.hash, hashToken(token)));
}

/** Sign a user out everywhere (used when their access is removed). */
export async function deleteUserSessions(db: Db, userId: string) {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

/** Point a session at another org the user belongs to. */
export async function switchSessionOrg(db: Db, token: string, orgId: string) {
  const s = await sessionForToken(db, token);
  if (!s) return false;
  const m = await db.query.memberships.findFirst({ where: and(eq(memberships.orgId, orgId), eq(memberships.userId, s.userId)) });
  if (!m) return false;
  await db.update(sessions).set({ orgId }).where(eq(sessions.id, s.sessionId));
  return true;
}

export async function orgsForUser(db: Db, userId: string) {
  return db
    .select({ id: orgs.id, name: orgs.name, role: memberships.role })
    .from(memberships)
    .innerJoin(orgs, eq(orgs.id, memberships.orgId))
    .where(eq(memberships.userId, userId));
}
