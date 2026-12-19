import { scopesForRole } from "@silmas/core";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { eq, githubInstallations } from "@silmas/db";
import { loadGitHubAppConfig } from "@silmas/github";
import type { Viewer } from "./dashboard";
import { appDeps } from "./deps";

/** The configured GitHub App (env variables, else the one registered from the dashboard), or null. */
export async function githubConfig() {
  const deps = appDeps();
  return loadGitHubAppConfig(deps.db, deps.kms);
}

export const STATE_COOKIE = "silmas_oauth_state";
export const STATE_MAX_AGE = 600;

/**
 * CSRF state for GitHub redirects: a random nonce kept in an httpOnly cookie and echoed through
 * GitHub, bound to a purpose (and to an org for App registration) by an HMAC so it cannot be reused.
 */
export function newState(purpose: string, subject = "") {
  const nonce = randomBytes(18).toString("base64url");
  return `${nonce}.${sign(purpose, subject, nonce)}`;
}

export function checkState(returned: string | null, cookie: string | undefined, purpose: string, subject = "") {
  if (!returned || !cookie || returned !== cookie) return false;
  const [nonce, mac] = returned.split(".");
  if (!nonce || !mac) return false;
  const want = Buffer.from(sign(purpose, subject, nonce));
  const got = Buffer.from(mac);
  return want.length === got.length && timingSafeEqual(want, got);
}

function sign(purpose: string, subject: string, nonce: string) {
  return createHmac("sha256", appDeps().urlSigningKey).update(`${purpose}\n${subject}\n${nonce}`).digest("base64url");
}

export const cookieOptions = (maxAge: number) => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
  maxAge,
});


/** Org-wide access with the admin ability (owners and admins, or an admin-scoped token): needed to change settings. */
export const canAdmin = (v: Viewer) => v.projectId === null && scopesForRole(v.role).includes("admin");

/** Starting runs and giving feedback: owners, admins and members, or a token with the run scope. */
export const canRun = (v: Viewer) => scopesForRole(v.role).includes("run");

/** Whether one of the organization's GitHub App installations covers a repository, and which repositories they cover. */
export async function repoCoverage(orgId: string, repo: string) {
  const insts = await appDeps().db.select().from(githubInstallations).where(eq(githubInstallations.orgId, orgId));
  const repos = [...new Set(insts.flatMap((i) => i.repos))].sort();
  const match = repos.find((r) => r.toLowerCase() === repo.toLowerCase());
  return { covered: !!match, name: match ?? repo, installed: insts.length > 0, repos };
}

/** Why a repository cannot be used, in words for the person setting up the project. */
export function coverageProblem(cov: { installed: boolean }, repo: string) {
  return cov.installed
    ? `The Silmas GitHub App is not installed on ${repo}. Check the name, or add that repository to the app on GitHub.`
    : `The Silmas GitHub App is not installed on any repository in this organization yet. Install it on ${repo}, then try again.`;
}
