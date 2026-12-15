import { loadProjectDir, MemoryBlobStore, providerOf, type BlobStore, type ProfileConfig } from "@silmas/core";
import { buildSnapshot, diffDocs, HashingEmbedder, type BuiltSnapshot, type Embedder } from "@silmas/ingest";
import {
  attributeFailure,
  clusterFindings,
  compareRuns,
  HeuristicExplainer,
  renderCheckRun,
  type Attribution,
  type CheckRunOutput,
  type Explainer,
  type FindingCluster,
  type RunComparison,
  type TrialOutcome,
} from "@silmas/analysis";
import { isReferenceModel } from "@silmas/agents";
import { evidenceFromTrial } from "./attribute";
import { startLocalExecution } from "./local";
import { type TrialResult } from "./trial";
import { runTrial } from "./code-trial";

export interface LocalRunOptions {
  root: string;
  /** a checkout of the base ref: compare against it (otherwise report pass rates only) */
  baseRoot?: string;
  repeats?: number;
  baseRepeats?: number;
  /** use the deterministic reference agents instead of the configured models */
  offline?: boolean;
  /** only these profile ids */
  profiles?: string[];
  embedder?: Embedder;
  explainer?: Explainer;
  blobs?: BlobStore;
  onProgress?: (e: { phase: "base" | "head"; done: number; total: number; last?: TrialResult }) => void;
  /** stop with a clear message when a profile's provider key is missing */
  env?: NodeJS.ProcessEnv;
}

export interface LocalRunResult {
  comparison: RunComparison;
  findings: FindingCluster[];
  check: CheckRunOutput;
  head: TrialResult[];
  base: TrialResult[] | null;
}

const KEY_FOR: Record<string, string[]> = {
  anthropic: ["ANTHROPIC_API_KEY", "AI_GATEWAY_API_KEY"],
  openai: ["OPENAI_API_KEY", "AI_GATEWAY_API_KEY"],
  google: ["GEMINI_API_KEY", "AI_GATEWAY_API_KEY"],
};

export function missingKeys(profiles: ProfileConfig[], env: NodeJS.ProcessEnv = process.env) {
  return profiles.filter((p) => !isReferenceModel(p.model) && !(KEY_FOR[providerOf(p.model)] ?? []).some((k) => env[k])).map((p) => `${p.id} (${KEY_FOR[providerOf(p.model)]?.[0] ?? providerOf(p.model)})`);
}

/** `silmas run --local`: the whole pipeline in-process, without a database or queue (spec 9.2). */
export async function runLocal(o: LocalRunOptions): Promise<LocalRunResult> {
  const embedder = o.embedder ?? new HashingEmbedder();
  const blobs = o.blobs ?? new MemoryBlobStore();
  const headProject = await loadProjectDir(o.root);
  const offlineModels = ["reference/alpha", "reference/beta", "reference/quirky"];
  const profiles = headProject.config.profiles
    .filter((p) => !o.profiles?.length || o.profiles.includes(p.id))
    .map((p, i) => (o.offline ? { ...p, model: offlineModels[i % 2]! } : p));
  if (!profiles.length) throw new Error("no profiles selected");
  const missing = missingKeys(profiles, o.env);
  if (missing.length) throw new Error(`missing provider keys for: ${missing.join(", ")}. Set them, or pass --offline to use the reference agents.`);

  async function suite(root: string, repeats: number, phase: "base" | "head") {
    const project = await loadProjectDir(root);
    const snapshot = await buildSnapshot({ root, config: project.config, blobs, embedder });
    const exec = await startLocalExecution(snapshot, { credentialEnv: project.config.target.credential_env, blobs });
    const results: { r: TrialResult; model: string }[] = [];
    const total = project.tasks.length * profiles.length * repeats;
    try {
      for (const task of project.tasks)
        for (const profile of profiles)
          for (let repeat = 0; repeat < repeats; repeat++) {
            let r: TrialResult;
            let attempt = 0;
            do r = await runTrial({ task, profile, repeat, snapshot, recorder: exec.recorder, target: exec.target, embedder });
            while (r.classification.verdict === "ENV_ERROR" && ++attempt < 3);
            results.push({ r, model: profile.model });
            o.onProgress?.({ phase, done: results.length, total, last: r });
          }
    } finally {
      await exec.close();
    }
    return { project, snapshot, results };
  }

  const outcomes = (rs: { r: TrialResult; model: string }[]): TrialOutcome[] =>
    rs.map(({ r, model }) => ({ taskId: r.taskId, model, verdict: r.classification.verdict, signature: r.classification.signature }));

  const base = o.baseRoot ? await suite(o.baseRoot, o.baseRepeats ?? headProject.config.repeats.baseline, "base") : null;
  const head = await suite(o.root, o.repeats ?? headProject.config.repeats.pull_request, "head");
  const comparison = compareRuns(outcomes(head.results), base ? outcomes(base.results) : null, headProject.config.gating);

  const changed = base ? diffDocs(base.snapshot, head.snapshot) : null;
  const changedIds = new Set(changed ? [...changed.added, ...changed.modified] : []);
  const explain = comparison.tasks.filter((t) => ["gating", "model_specific", "new_failure_mode", "watch"].includes(t.status) || (!base && t.head.pass < t.head.n));
  const explainer = o.explainer ?? new HeuristicExplainer();
  const attributions: Attribution[] = [];
  const seen = new Map<string, number>();
  for (const { r, model } of head.results) {
    if (!explain.some((t) => t.taskId === r.taskId)) continue;
    const ev = evidenceFromTrial(r, head.project.tasks.find((t) => t.id === r.taskId)!, model);
    if (!ev) continue;
    const k = `${r.taskId}|${model}|${ev.signature}`;
    if ((seen.get(k) ?? 0) >= 2) continue;
    seen.set(k, (seen.get(k) ?? 0) + 1);
    attributions.push(await attributeFailure({ evidence: ev, chunks: head.snapshot.chunks, index: head.snapshot.index, changedChunkIds: changedIds, explainer, embedder, embeddings: head.snapshot.embeddings }));
  }
  const totals = new Map(comparison.tasks.map((t) => [t.taskId, new Map(t.perModel.map((m) => [m.model, m.head.n]))]));
  const findings = clusterFindings(attributions, totals, (sig, taskId) =>
    comparison.singleModel ? "single_model" : comparison.tasks.find((t) => t.taskId === taskId)?.signatures.find((s) => s.signature === sig)?.docsAttributed ? "docs" : "model",
  );
  const check = renderCheckRun({ runId: "local", comparison, findings, repeats: o.repeats ?? headProject.config.repeats.pull_request, reusedTasks: [] });
  return { comparison, findings, check, head: head.results.map((x) => x.r), base: base?.results.map((x) => x.r) ?? null };
}

export type { BuiltSnapshot };
