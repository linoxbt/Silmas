import { NextResponse, type NextRequest } from "next/server";
import { createSession, fetchGitHubIdentity, SESSION_DAYS, upsertGitHubUser } from "@silmas/github";
import { appDeps } from "@/server/deps";
import { checkState, cookieOptions, githubConfig, STATE_COOKIE } from "@/server/github";
import { SESSION_COOKIE } from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GitHub sends the browser back here after sign-in, and after someone installs the App (the App asks
 * for authorization on install). Only a callback carrying the state this browser was given signs in;
 * one without state (the install flow) starts a fresh sign-in, which GitHub approves straight away.
 */
export async function GET(req: NextRequest) {
  const deps = appDeps();
  const base = deps.baseUrl;
  const fail = (reason: string) => NextResponse.redirect(new URL(`/login?error=${reason}`, base));
  const url = req.nextUrl;
  if (url.searchParams.get("error")) return fail("github_denied");
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state) return NextResponse.redirect(new URL("/auth/github", base));
  if (!code || !checkState(state, req.cookies.get(STATE_COOKIE)?.value, "signin")) return fail("state");

  const cfg = await githubConfig();
  if (!cfg) return fail("github_not_configured");
  try {
    const identity = await fetchGitHubIdentity(cfg, code, new URL("/auth/github/callback", base).toString(), { apiUrl: process.env.GITHUB_API_URL });
    const { userId, orgId } = await upsertGitHubUser(deps.db, identity, cfg);
    const { token } = await createSession(deps.db, userId, orgId);
    const res = NextResponse.redirect(new URL("/projects", base));
    res.cookies.set(SESSION_COOKIE, token, cookieOptions(SESSION_DAYS * 86_400));
    res.cookies.delete(STATE_COOKIE);
    return res;
  } catch (e) {
    console.error("GitHub sign-in failed", e);
    return fail("github_failed");
  }
}
