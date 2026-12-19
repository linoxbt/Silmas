import { createBlobStore, LocalKms, onNetlify, type Kms } from "@silmas/core";
import { createDb } from "@silmas/db";
import { AiSdkEmbedder, HashingEmbedder, type Embedder } from "@silmas/ingest";
import { AiSdkExplainer, FallbackExplainer, type Explainer } from "@silmas/analysis";
import { resolveEmbeddingModel, resolveModel } from "@silmas/agents";
import type { PipelineDeps, StageHandlers } from "./pipeline/context";
import { createStageHandlers, directorySource, type RunServices, type SourceProvider } from "./pipeline/stages";
import { deliverRunWebhooks } from "./notify";

let deps: PipelineDeps | undefined;

/** Production dependencies from the environment (spec 14). */
export async function productionDeps(): Promise<PipelineDeps> {
  deps ??= {
    db: createDb(),
    blobs: createBlobStore(),
    log: (msg, data) => console.log(msg, data ?? {}),
  };
  return deps;
}

/** Hooks other modules register (the GitHub App adds its source provider and check-run reporter). */
export const runtimeHooks: {
  source?: SourceProvider;
  onReport?: RunServices["onReport"];
  /** called once when a run fails, so GitHub never shows a check stuck on "in progress" */
  onFailed?: (run: import("./pipeline/context").RunRow, message: string) => Promise<void>;
} = {};

function kmsFromEnv(): Kms | undefined {
  try {
    return new LocalKms();
  } catch {
    return undefined;
  }
}

/**
 * When no new trial may start. Netlify stops a background function after 15 minutes, so runs there
 * keep 12 for trials and leave the rest for analysis and the report. SILMAS_RUN_BUDGET_MS overrides.
 */
export function runDeadline(env: NodeJS.ProcessEnv = process.env, now = Date.now()): number | undefined {
  const budget = Number(env.SILMAS_RUN_BUDGET_MS ?? (onNetlify(env) ? 12 * 60_000 : 0));
  return budget > 0 ? now + budget : undefined;
}

/** SILMAS_CONCURRENCY_OPENAI=2 and the like: trials in flight for one provider. */
export function providerConcurrency(env: NodeJS.ProcessEnv): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(env)) {
    const m = /^SILMAS_CONCURRENCY_([A-Z0-9]+)$/.exec(k);
    if (m && Number(v) > 0) out[m[1]!.toLowerCase()] = Number(v);
  }
  return out;
}

/** Model-backed services when keys are configured; deterministic local ones otherwise. */
export function servicesFromEnv(): Omit<RunServices, "source"> {
  const embedModel = process.env.SILMAS_EMBEDDING_MODEL; // e.g. openai/text-embedding-3-small
  const explainModel = process.env.SILMAS_EXPLAIN_MODEL; // e.g. anthropic/claude-sonnet-5-5
  const embedder: Embedder = embedModel ? new AiSdkEmbedder(embedModel, resolveEmbeddingModel(embedModel)) : new HashingEmbedder();
  // with no SILMAS_EXPLAIN_MODEL, attribution uses each project's own first model (see the attribute stage)
  const explainer: Explainer | undefined = explainModel ? new FallbackExplainer(new AiSdkExplainer(explainModel, resolveModel(explainModel))) : undefined;
  return {
    embedder,
    explainer,
    // one function runs every trial, so keep the default modest; raise it with SILMAS_PROVIDER_CONCURRENCY
    concurrencyPerProvider: Number(process.env.SILMAS_PROVIDER_CONCURRENCY ?? 6),
    concurrencyByProvider: providerConcurrency(process.env),
    offlineAgents: process.env.SILMAS_OFFLINE_AGENTS === "1",
  };
}

export async function productionHandlers(d: PipelineDeps): Promise<StageHandlers> {
  const source = runtimeHooks.source ?? (process.env.SILMAS_SOURCE_DIR ? directorySource(process.env.SILMAS_SOURCE_DIR, process.env.SILMAS_BASE_DIR) : undefined);
  if (!source) throw new Error("no source provider: install the GitHub App integration or set SILMAS_SOURCE_DIR");
  const kms = kmsFromEnv();
  return createStageHandlers({
    ...servicesFromEnv(),
    deadlineAt: runDeadline(),
    kms,
    source,
    onReport: async (run, report) => {
      await runtimeHooks.onReport?.(run, report);
      if (kms) await deliverRunWebhooks(d.db, kms, run);
    },
  });
}
