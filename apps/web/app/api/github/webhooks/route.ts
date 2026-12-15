import { GitHubApp, handleGitHubWebhook } from "@silmas/github";
import { appDeps } from "@/server/deps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GitHub App webhook endpoint (spec 7.1). The raw body is needed for the signature check. */
export async function POST(req: Request) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const app = GitHubApp.fromEnv();
  if (!secret || !app) return Response.json({ error: "GitHub App is not configured" }, { status: 503 });
  const deps = appDeps();
  const raw = await req.text();
  const out = await handleGitHubWebhook({ db: deps.db, app, secret, enqueueRun: deps.enqueueRun, appUrl: deps.baseUrl }, req.headers, raw);
  return Response.json(out, { status: out.status });
}
