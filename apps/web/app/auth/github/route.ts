import { NextResponse } from "next/server";
import { authorizeUrl } from "@silmas/github";
import { appDeps } from "@/server/deps";
import { cookieOptions, githubConfig, newState, STATE_COOKIE, STATE_MAX_AGE } from "@/server/github";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Start "Continue with GitHub": send the browser to GitHub's authorize page with a fresh state. */
export async function GET() {
  const base = appDeps().baseUrl;
  const cfg = await githubConfig();
  if (!cfg?.clientId || !cfg.clientSecret) return NextResponse.redirect(new URL("/login?error=github_not_configured", base));
  const state = newState("signin");
  const res = NextResponse.redirect(authorizeUrl(cfg.clientId, new URL("/auth/github/callback", base).toString(), state));
  res.cookies.set(STATE_COOKIE, state, cookieOptions(STATE_MAX_AGE));
  return res;
}
