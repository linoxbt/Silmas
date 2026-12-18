import { hashToken } from "@silmas/core";
import { apiTokens, createDb, eq } from "@silmas/db";

/**
 * Checks that the models a project's profiles name can be reached from Netlify (through the AI
 * Gateway or your own keys), with one tiny request each. Needs a Silmas API token.
 * GET /api/ai-check?models=anthropic/claude-sonnet-5-5,openai/gpt-5.5
 */
export default async (req: Request) => {
  const m = /^Bearer (slm_[A-Za-z0-9_-]+)$/.exec(req.headers.get("authorization") ?? "");
  if (!m) return Response.json({ error: "send a Silmas API token as Authorization: Bearer slm_…" }, { status: 401 });
  const db = createDb();
  try {
    const token = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(m[1]!)) });
    if (!token) return Response.json({ error: "unknown token" }, { status: 401 });
  } finally {
    await db.$client.end({ timeout: 2 });
  }
  const models = (new URL(req.url).searchParams.get("models") ?? "anthropic/claude-sonnet-5-5,openai/gpt-5.5")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 4);
  const gateway = {
    anthropic: !!process.env.ANTHROPIC_BASE_URL,
    openai: !!process.env.OPENAI_BASE_URL,
    netlify_gateway: !!process.env.NETLIFY_AI_GATEWAY_BASE_URL,
    offline_agents: process.env.SILMAS_OFFLINE_AGENTS === "1",
  };
  const { checkModels } = await import("@silmas/worker");
  const results = await checkModels(models);
  return Response.json({ gateway, results });
};

export const config = { path: "/api/ai-check" };
