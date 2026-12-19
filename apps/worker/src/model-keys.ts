import { hostedMode, newId, openSecret, type Kms } from "@silmas/core";
import { admitRun, and, eq, inArray, orgs, profiles as profilesT, runLimitsFromEnv, secrets, usageEvents, type Db } from "@silmas/db";
import { AiSdkPlanAgent, isReferenceModel, resolveModel, suggestTasksWithModel, type ModelSuggestion, type PlanAgent } from "@silmas/agents";

/** Project secrets with these names are model provider keys: used by the worker, never by agents. */
export const MODEL_KEY_NAMES = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] as const;

/** Base URL overrides that go with each provider key (Netlify's AI Gateway injects these). */
const BASE_URLS: Record<(typeof MODEL_KEY_NAMES)[number], string> = {
  OPENROUTER_API_KEY: "OPENROUTER_BASE_URL",
  OPENAI_API_KEY: "OPENAI_BASE_URL",
  ANTHROPIC_API_KEY: "ANTHROPIC_BASE_URL",
  GEMINI_API_KEY: "GOOGLE_GEMINI_BASE_URL",
};
export const SERVER_MODEL_ENV = [...MODEL_KEY_NAMES, ...Object.values(BASE_URLS), "AI_GATEWAY_API_KEY"];

/**
 * May this organization's runs spend the server's own model keys? Always on local runs. On the
 * hosted service only the organizations named in SILMAS_SHARED_KEY_ORGS (ids or names, or `*`) may;
 * everyone else saves their own provider keys as project secrets.
 */
export async function serverKeysAllowed(db: Db, orgId: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!hostedMode(env)) return true;
  const list = (env.SILMAS_SHARED_KEY_ORGS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (list.includes("*")) return true;
  if (!list.length) return false;
  const org = await db.query.orgs.findFirst({ where: eq(orgs.id, orgId) });
  return !!org && (list.includes(org.id.toLowerCase()) || list.includes(org.name.toLowerCase()));
}

/**
 * The environment models are resolved against for a project. The server's own keys are included
 * only for organizations allowed to use them; provider keys saved as the project's secrets win over
 * the server's, and a project key always goes straight to its provider (no gateway, no base URL
 * override from the server's environment).
 */
export async function modelEnvFor(db: Db, kms: Kms | undefined, projectId: string, orgId: string, base: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...base };
  if (!(await serverKeysAllowed(db, orgId, base))) for (const k of SERVER_MODEL_ENV) delete env[k];
  if (!kms) return env;
  const rows = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.projectId, projectId), inArray(secrets.name, [...MODEL_KEY_NAMES])));
  for (const r of rows) {
    env[r.name] = await openSecret(kms, r);
    delete env[BASE_URLS[r.name as keyof typeof BASE_URLS]];
    delete env.AI_GATEWAY_API_KEY;
  }
  return env;
}

/** True when `env` can reach at least one model provider. */
export const hasModelKey = (env: NodeJS.ProcessEnv) => !!env.AI_GATEWAY_API_KEY || MODEL_KEY_NAMES.some((k) => !!env[k]);

/** Plan agents that resolve models against `env`, or undefined to keep the default. */
export function agentsWithEnv(env: NodeJS.ProcessEnv): (model: string) => PlanAgent | undefined {
  return (model) => (isReferenceModel(model) ? undefined : new AiSdkPlanAgent((id) => resolveModel(id, env)));
}

/**
 * Model-written task suggestions for a project, with the model and keys its runs use: the first
 * non-reference profile recorded from its config. Returns null when the project has no usable model.
 */
export async function suggestTasksForProject(
  db: Db,
  kms: Kms | undefined,
  project: { id: string; orgId: string },
  input: Parameters<typeof suggestTasksWithModel>[1],
): Promise<ModelSuggestion[] | null> {
  const rows = await db.select().from(profilesT).where(eq(profilesT.projectId, project.id));
  const model = rows.map((r) => r.modelId).find((m) => !isReferenceModel(m));
  if (!model) return null;
  const env = await modelEnvFor(db, kms, project.id, project.orgId);
  if (!hasModelKey(env)) return null;
  // held to the organization's daily budget, and billed to it, like a run
  const admit = await admitRun(db, project.orgId, { ...runLimitsFromEnv(), maxActiveRuns: 0 });
  if (!admit.ok) throw new Error(admit.reason);
  return suggestTasksWithModel(resolveModel(model, env), {
    ...input,
    onUsage: async (u) => {
      const { priceOf } = await import("./pipeline/stages");
      await db
        .insert(usageEvents)
        .values({ id: newId("use"), orgId: project.orgId, runId: null, trials: 0, tokens: u.inputTokens + u.outputTokens, costUsd: priceOf(model, undefined, u) })
        .catch((e) => console.error("could not record suggestion usage", e));
    },
  });
}
