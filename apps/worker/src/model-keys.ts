import { openSecret, type Kms } from "@silmas/core";
import { and, eq, inArray, secrets, type Db } from "@silmas/db";
import { AiSdkPlanAgent, isReferenceModel, resolveModel, type PlanAgent } from "@silmas/agents";

/** Project secrets with these names are model provider keys: used by the worker, never by agents. */
export const MODEL_KEY_NAMES = ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"] as const;

/**
 * The environment models are resolved against for a project: the server's own, plus any provider
 * keys saved as the project's secrets, which win over the server's. A provider with no key of its
 * own goes through OpenRouter when an OpenRouter key is set (see resolveModel).
 */
export async function modelEnvFor(db: Db, kms: Kms | undefined, projectId: string, base: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  if (!kms) return base;
  const rows = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.projectId, projectId), inArray(secrets.name, [...MODEL_KEY_NAMES])));
  if (!rows.length) return base;
  const env: NodeJS.ProcessEnv = { ...base };
  for (const r of rows) env[r.name] = await openSecret(kms, r);
  return env;
}

/** Plan agents that resolve models against `env`, or undefined to keep the default. */
export function agentsWithEnv(env: NodeJS.ProcessEnv): (model: string) => PlanAgent | undefined {
  return (model) => (isReferenceModel(model) ? undefined : new AiSdkPlanAgent((id) => resolveModel(id, env)));
}
