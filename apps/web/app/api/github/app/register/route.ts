import { NextResponse, type NextRequest } from "next/server";
import { appManifest } from "@silmas/github";
import { viewerForToken } from "@/server/dashboard";
import { appDeps } from "@/server/deps";
import { canAdmin, cookieOptions, githubConfig, newState, STATE_COOKIE, STATE_MAX_AGE } from "@/server/github";
import { SESSION_COOKIE } from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Register the GitHub App (GitHub's app manifest flow). Posts the manifest to GitHub, where the person
 * reviews it and clicks "Create GitHub App"; GitHub then returns to /api/github/app/created.
 * Allowed once, by an org admin, while no App is configured.
 */
export async function POST(req: NextRequest) {
  const deps = appDeps();
  const base = deps.baseUrl;
  const back = (q: string) => NextResponse.redirect(new URL(`/settings?${q}`, base), 303);
  const viewer = await viewerForToken(deps.db, req.cookies.get(SESSION_COOKIE)?.value);
  if (!viewer) return NextResponse.redirect(new URL("/login", base), 303);
  if (!canAdmin(viewer)) return back("error=not_admin");
  if (!deps.kms) return back("error=no_kms");
  if (await githubConfig()) return back("error=app_exists");

  const form = await req.formData();
  const name = String(form.get("name") ?? "").trim() || "Silmas";
  const owner = String(form.get("owner") ?? "").trim();
  if (name.length > 34 || !/^[A-Za-z0-9 ._-]+$/.test(name)) return back("error=bad_name");
  if (owner && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) return back("error=bad_owner");

  const state = newState("register", viewer.orgId);
  const target = owner
    ? `https://github.com/organizations/${owner}/settings/apps/new?state=${encodeURIComponent(state)}`
    : `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
  const manifest = JSON.stringify(appManifest(base, name));
  // GitHub only accepts the manifest as a form POST from the browser, so hand the browser a form that sends itself
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Opening GitHub…</title>
<meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="font:15px system-ui;padding:40px;background:#eeebe4;color:#22221f">
<form id="f" method="post" action="${esc(target)}"><input type="hidden" name="manifest" value="${esc(manifest)}">
<p>Opening GitHub to create the app…</p><button type="submit">Continue to GitHub</button></form>
<script>document.getElementById("f").submit()</script></body></html>`;
  const res = new NextResponse(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  res.cookies.set(STATE_COOKIE, state, cookieOptions(STATE_MAX_AGE));
  return res;
}
