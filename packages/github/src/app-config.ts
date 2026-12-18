import { newId, openSecret, sealSecret, type Kms } from "@silmas/core";
import { eq, githubAppConfig, githubInstallations, orgs, type Db } from "@silmas/db";
import { GitHubApp } from "./client";

/**
 * The GitHub App Silmas runs as. It comes from GITHUB_APP_* variables when they are set, otherwise from
 * the row the dashboard's registration flow (GitHub's app manifest flow) stored, with its secrets sealed.
 */
export interface GitHubAppConfig {
  appId: string;
  slug?: string;
  name?: string;
  htmlUrl?: string;
  privateKey: string;
  webhookSecret?: string;
  clientId?: string;
  clientSecret?: string;
  ownerGithubId?: number;
  registeredByOrgId?: string | null;
  source: "env" | "database";
}

interface SealedAppSecrets {
  privateKey: string;
  webhookSecret: string;
  clientSecret: string;
}

const CONFIG_ID = "default";
const CACHE_MS = 60_000;
// "no App yet" is cached briefly, so other server instances notice a new registration within seconds
const MISS_CACHE_MS = 5_000;
let cache: { at: number; value: GitHubAppConfig | null } | undefined;

export function clearGitHubAppConfigCache() {
  cache = undefined;
}

export function configFromEnv(env = process.env): GitHubAppConfig | null {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return null;
  return {
    appId: env.GITHUB_APP_ID,
    slug: env.GITHUB_APP_SLUG,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    webhookSecret: env.GITHUB_WEBHOOK_SECRET,
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: env.GITHUB_CLIENT_SECRET,
    source: "env",
  };
}

/** Env first, then the registered row (cached for a minute). Null when no App is configured. */
export async function loadGitHubAppConfig(db: Db, kms: Kms | undefined, env = process.env): Promise<GitHubAppConfig | null> {
  const fromEnv = configFromEnv(env);
  if (fromEnv) return fromEnv;
  if (cache && Date.now() - cache.at < (cache.value ? CACHE_MS : MISS_CACHE_MS)) return cache.value;
  const row = await db.query.githubAppConfig.findFirst({ where: eq(githubAppConfig.id, CONFIG_ID) });
  let value: GitHubAppConfig | null = null;
  if (row && kms) {
    const s = JSON.parse(await openSecret(kms, { ciphertext: row.secretsCiphertext, dekWrapped: row.secretsDekWrapped })) as SealedAppSecrets;
    value = {
      appId: row.appId,
      slug: row.slug,
      name: row.name,
      htmlUrl: row.htmlUrl,
      privateKey: s.privateKey,
      webhookSecret: s.webhookSecret,
      clientId: row.clientId,
      clientSecret: s.clientSecret,
      ownerGithubId: row.ownerGithubId,
      registeredByOrgId: row.registeredByOrgId,
      source: "database",
    };
  }
  cache = { at: Date.now(), value };
  return value;
}

export function appFromConfig(cfg: GitHubAppConfig, env = process.env) {
  return new GitHubApp({ appId: cfg.appId, privateKey: cfg.privateKey, apiUrl: env.GITHUB_API_URL });
}

/** Where users install the App. */
export const installUrl = (cfg: Pick<GitHubAppConfig, "slug" | "htmlUrl">) =>
  cfg.htmlUrl ? `${cfg.htmlUrl.replace(/\/$/, "")}/installations/new` : cfg.slug ? `https://github.com/apps/${cfg.slug}/installations/new` : undefined;

/**
 * App manifest for GitHub's registration flow (docs: "Registering a GitHub App from a manifest").
 * Permissions match what Silmas uses: check runs (write), PR review comments (write), repo contents (read).
 */
export function appManifest(baseUrl: string, name = "Silmas") {
  const base = baseUrl.replace(/\/$/, "");
  return {
    name,
    url: base,
    description: "Reruns your API integration tasks with AI agents when a pull request changes your docs, and traces any drop in pass rate to the sentence that caused it.",
    hook_attributes: { url: `${base}/api/github/webhooks`, active: true },
    redirect_url: `${base}/api/github/app/created`,
    callback_urls: [`${base}/auth/github/callback`],
    request_oauth_on_install: true,
    // private by default: anyone who installs a public App can start runs on this deployment
    public: process.env.SILMAS_APP_PUBLIC === "1",
    default_permissions: { checks: "write", contents: "read", pull_requests: "write", metadata: "read" },
    default_events: ["pull_request", "push", "check_run"],
  };
}

export interface ManifestConversion {
  id: number;
  slug: string;
  name: string;
  html_url: string;
  client_id: string;
  client_secret: string;
  webhook_secret: string;
  pem: string;
  owner: { login: string; id: number };
}

/** Exchange the temporary code GitHub returns after the user creates the App for its credentials. */
export async function convertManifestCode(code: string, fetchFn: typeof fetch = fetch, apiUrl = "https://api.github.com") {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(code)) throw new Error("invalid manifest code");
  const res = await fetchFn(`${apiUrl}/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "silmas-app" },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} converting the app manifest: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as ManifestConversion;
}

/** Store a freshly registered App. Refuses to replace one that is already stored. */
export async function saveGitHubAppConfig(db: Db, kms: Kms, conv: ManifestConversion, registeredByOrgId: string | null) {
  const sealed = await sealSecret(kms, JSON.stringify({ privateKey: conv.pem, webhookSecret: conv.webhook_secret, clientSecret: conv.client_secret } satisfies SealedAppSecrets));
  const inserted = await db
    .insert(githubAppConfig)
    .values({
      id: CONFIG_ID,
      appId: String(conv.id),
      slug: conv.slug,
      name: conv.name,
      clientId: conv.client_id,
      htmlUrl: conv.html_url,
      ownerLogin: conv.owner.login,
      ownerGithubId: conv.owner.id,
      registeredByOrgId,
      secretsCiphertext: sealed.ciphertext,
      secretsDekWrapped: sealed.dekWrapped,
    })
    .onConflictDoNothing()
    .returning({ id: githubAppConfig.id });
  clearGitHubAppConfigCache();
  return inserted.length === 1;
}

/**
 * The org an installation belongs to, creating it on first sight. The App owner's own installation joins
 * the org that registered the App, so the person who set Silmas up keeps one org. Safe to call from the
 * webhook and from sign-in at the same time: the installation row is the lock.
 */
export async function ensureInstallationOrg(
  db: Db,
  inst: { installationId: number; accountLogin: string; accountId?: number; repos?: string[] },
  cfg?: Pick<GitHubAppConfig, "ownerGithubId" | "registeredByOrgId"> | null,
) {
  const existing = await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, inst.installationId) });
  if (existing) return existing.orgId;
  const ownOrg = cfg?.registeredByOrgId && inst.accountId !== undefined && inst.accountId === cfg.ownerGithubId ? cfg.registeredByOrgId : null;
  const orgId = ownOrg ?? newId("org");
  if (!ownOrg) await db.insert(orgs).values({ id: orgId, name: inst.accountLogin || `installation ${inst.installationId}` });
  const won = await db
    .insert(githubInstallations)
    .values({ installationId: inst.installationId, orgId, accountLogin: inst.accountLogin, repos: inst.repos ?? [] })
    .onConflictDoNothing()
    .returning({ orgId: githubInstallations.orgId });
  if (won.length) return orgId;
  if (!ownOrg) await db.delete(orgs).where(eq(orgs.id, orgId));
  const row = await db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, inst.installationId) });
  return row!.orgId;
}
