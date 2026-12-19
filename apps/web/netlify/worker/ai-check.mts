import { hashToken, LocalKms, normalizeScopes } from "@silmas/core";
import { and, apiTokens, createDb, eq, projects } from "@silmas/db";

/**
 * Checks that the models a project's profiles name can be reached from Netlify (through the AI
 * Gateway or your own keys), with one tiny request each. Needs an unexpired Silmas API token with
 * the admin scope, since each check spends a little on the org's model keys.
 * GET /api/ai-check?models=anthropic/claude-sonnet-5-5,openai/gpt-5.5[&project=slug]
 * With a project, model keys saved as that project's secrets are used as its runs would use them.
 */
export default async (req: Request) => {
  const m = /^Bearer (slm_[A-Za-z0-9_-]+)$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return Response.json({ error: "send a Silmas API token as Authorization: Bearer slm_…" }, { status: 401 });
  const db = createDb();
  const slug = new URL(req.url).searchParams.get("project");
  let env: NodeJS.ProcessEnv;
  const { checkModels, modelEnvFor, SERVER_MODEL_ENV, serverKeysAllowed } = await import("@silmas/worker");
  try {
    const token = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(m[1]!)) });
    if (!token || (token.expiresAt && token.expiresAt <= new Date())) return Response.json({ error: "invalid or expired token" }, { status: 401 });
    if (!normalizeScopes(token.scopes).includes("admin")) return Response.json({ error: "this check needs a token with the admin scope" }, { status: 403 });
    if (slug) {
      const project = await db.query.projects.findFirst({ where: and(eq(projects.orgId, token.orgId), eq(projects.slug, slug)) });
      if (!project || (token.projectId && token.projectId !== project.id)) return Response.json({ error: `no project ${slug}` }, { status: 404 });
      env = await modelEnvFor(db, process.env.SILMAS_MASTER_KEY ? new LocalKms() : undefined, project.id, token.orgId);
    } else {
      env = { ...process.env };
      // an org the operator has not opted in never reaches the server's own model keys
      if (!(await serverKeysAllowed(db, token.orgId))) for (const k of SERVER_MODEL_ENV) delete env[k];
    }
  } finally {
    await db.$client.end({ timeout: 2 });
  }
  const models = (new URL(req.url).searchParams.get("models") ?? "anthropic/claude-sonnet-5-5,openai/gpt-5.5")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 2);
  const gateway = {
    anthropic: !!env.ANTHROPIC_BASE_URL,
    openai: !!env.OPENAI_BASE_URL,
    netlify_gateway: !!process.env.NETLIFY_AI_GATEWAY_BASE_URL,
    offline_agents: process.env.SILMAS_OFFLINE_AGENTS === "1",
    keys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"].filter((k) => !!env[k]),
  };
  const results = await checkModels(models, env);
  return Response.json({ gateway, results });
};

export const config = { path: "/api/ai-check" };
