import { appFromConfig, handleGitHubWebhook } from "@silmas/github";
import { appDeps } from "@/server/deps";
import { githubConfig } from "@/server/github";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GitHub App webhook endpoint (spec 7.1). The raw body is needed for the signature check. */
export async function POST(req: Request) {
  const cfg = await githubConfig();
  if (!cfg?.webhookSecret) return Response.json({ error: "GitHub App is not configured" }, { status: 503 });
  const deps = appDeps();
  const raw = await req.text();
  try {
    const out = await handleGitHubWebhook(
      { db: deps.db, app: appFromConfig(cfg), secret: cfg.webhookSecret, enqueueRun: deps.enqueueRun, appUrl: deps.baseUrl, appConfig: cfg },
      req.headers,
      raw,
    );
    return Response.json(out, { status: out.status });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`github webhook ${req.headers.get("x-github-event")} ${req.headers.get("x-github-delivery")} failed: ${message}`);
    // GitHub shows this body in the App's delivery log; it carries no secrets
    return Response.json({ error: "webhook failed", detail: message.slice(0, 300) }, { status: 500 });
  }
}
