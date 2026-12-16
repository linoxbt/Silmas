import { NextResponse, type NextRequest } from "next/server";
import { convertManifestCode, saveGitHubAppConfig } from "@silmas/github";
import { viewerForToken } from "@/server/dashboard";
import { appDeps } from "@/server/deps";
import { canAdmin, checkState, githubConfig, STATE_COOKIE } from "@/server/github";
import { SESSION_COOKIE } from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GitHub returns here once the App exists: trade the one-time code for its credentials and keep them sealed. */
export async function GET(req: NextRequest) {
  const deps = appDeps();
  const base = deps.baseUrl;
  const back = (q: string) => NextResponse.redirect(new URL(`/settings?${q}`, base));
  const viewer = await viewerForToken(deps.db, req.cookies.get(SESSION_COOKIE)?.value);
  if (!viewer) return NextResponse.redirect(new URL("/login", base));
  if (!canAdmin(viewer)) return back("error=not_admin");
  const code = req.nextUrl.searchParams.get("code");
  if (!code || !checkState(req.nextUrl.searchParams.get("state"), req.cookies.get(STATE_COOKIE)?.value, "register", viewer.orgId)) return back("error=state");
  if (!deps.kms) return back("error=no_kms");
  if (await githubConfig()) return back("error=app_exists");
  try {
    const conv = await convertManifestCode(code, fetch, process.env.GITHUB_API_URL);
    const saved = await saveGitHubAppConfig(deps.db, deps.kms, conv, viewer.orgId);
    const res = back(saved ? "registered=1" : "error=app_exists");
    res.cookies.delete(STATE_COOKIE);
    return res;
  } catch (e) {
    console.error("GitHub App registration failed", e);
    return back("error=register_failed");
  }
}
