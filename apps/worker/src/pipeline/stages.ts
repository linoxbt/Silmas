import { access, readFile } from "node:fs/promises";
import { agentsWithEnv, hasModelKey, MODEL_KEY_NAMES, modelEnvFor } from "../model-keys";
import { join } from "node:path";
import {
  assertPublicUrl,
  preflightSandbox,
  insideRoot,
  loadProjectDir,
  newId,
  parseConfig,
  openSecret,
  type Kms,
  providerOf,
  sha256,
  stableStringify,
  suiteVersion,
  taskHash,
  type LoadedProject,
  type ProfileConfig,
  type SilmasConfig,
  type TaskSpec,
} from "@silmas/core";
import {
  and,
  desc,
  eq,
  httpExchanges,
  inArray,
  lt,
  regressions,
  retrievalEvents,
  runs,
  sql,
  suites,
  taskResults,
  tasks as tasksT,
  trials as trialsT,
  secrets as secretsT,
  projects as projectsT,
  profiles as profilesT,
  sources as sourcesT,
  usageEvents,
  violations as violationsT,
  findings as findingsT,
  snapshots,
  orgSpendLast24h,
  runLimitsFromEnv,
  type RunLimits,
} from "@silmas/db";
import { buildSnapshot, diffDocs, diffSpecs, HashingEmbedder, openSnapshot, persistSnapshot, type BuiltSnapshot, type Embedder } from "@silmas/ingest";
import {
  AiSdkExplainer,
  attributeFailure,
  clusterFindings,
  FallbackExplainer,
  compareRuns,
  HeuristicExplainer,
  renderCheckRun,
  selectImpactedTasks,
  type Attribution,
  type CheckRunOutput,
  type Explainer,
  type FailureEvidence,
  type RunComparison,
  type TrialOutcome,
} from "@silmas/analysis";
import { AiSdkCodeAgent, isReferenceModel, resolveModel, type PlanAgent } from "@silmas/agents";
import { evidenceFromTrial } from "../attribute";
import { startLocalExecution, type LocalExecution } from "../local";
import { type TrialResult } from "../trial";
import { isHardProviderFailure } from "../agent-errors";
import { assertCodeModeAllowed, runTrial } from "../code-trial";
import { ContinueLater, executeRun, MAX_CONTINUATIONS } from "./execute";
import { handlersFrom, type PipelineDeps, type RunRow, type StageContext, type StageHandlers } from "./context";

/** Where a ref's files come from: a local directory, a git checkout or a GitHub tarball. */
export interface SourceProvider {
  checkout(run: RunRow, which: "head" | "base"): Promise<{ root: string; sha?: string }>;
}

export interface RunServices {
  source: SourceProvider;
  embedder?: Embedder;
  explainer?: Explainer;
  /** start the execution plane for a snapshot (default: in-process recorder plus mock target) */
  execution?: (snapshot: BuiltSnapshot, config: SilmasConfig) => Promise<LocalExecution>;
  /** opens sealed project secrets (sandbox target credentials) */
  kms?: Kms;
  /** override the agent per model (tests, offline runs) */
  agentFor?: (model: string) => PlanAgent | undefined;
  /** run with these models instead of the configured ones, keyed by profile id (offline dry runs) */
  modelOverride?: Record<string, string>;
  /** replace every profile's model with the deterministic reference agents (no model keys needed) */
  offlineAgents?: boolean;
  /** trials in flight per provider, overriding concurrencyPerProvider (e.g. { openai: 2 }) */
  concurrencyByProvider?: Record<string, number>;
  /** first retry wait for a trial a provider refused; later waits triple. Default 1000 (3s, 9s, 27s). */
  retryBaseMs?: number;
  /** Trials in a row a profile may fail for good (no credit, bad key) before its other trials are skipped. */
  hardFailureLimit?: number;
  /** epoch ms after which no new trial starts (hosts that stop long runs, such as Netlify's 15 minutes) */
  deadlineAt?: number;
  /** max concurrent trials per provider (spec 11.1 queues) */
  concurrencyPerProvider?: number;
  /** called when the report is ready (GitHub check run, emails, webhooks) */
  onReport?: (run: RunRow, report: RunReport) => Promise<void>;
  /** price per 1M tokens, by model id or provider (see priceOf) */
  prices?: Record<string, { input: number; output: number }>;
  /** spending limits; defaults from the environment (see runLimitsFromEnv) */
  limits?: RunLimits;
}

export interface RunReport {
  check: CheckRunOutput;
  comparison: RunComparison;
  findings: number;
}

/**
 * USD per million tokens. Keys are full model ids or provider names; the most specific match wins,
 * and a model id is also tried without a trailing version (anthropic/claude-haiku-5-5 → claude-haiku).
 * Override with SILMAS_PRICES_JSON, e.g. {"anthropic/claude-haiku-5-5":{"input":1,"output":5}}.
 */
const DEFAULT_PRICES: Record<string, { input: number; output: number }> = {
  anthropic: { input: 3, output: 15 },
  "anthropic/claude-haiku": { input: 1, output: 5 },
  "anthropic/claude-opus": { input: 15, output: 75 },
  openai: { input: 2.5, output: 10 },
  "openai/gpt-5.5-mini": { input: 0.25, output: 2 },
  google: { input: 1.25, output: 10 },
  openrouter: { input: 2.5, output: 10 },
  reference: { input: 0, output: 0 },
};

export function priceOf(model: string, prices: Record<string, { input: number; output: number }> | undefined, usage: { inputTokens: number; outputTokens: number }): number {
  const table = { ...DEFAULT_PRICES, ...envPrices(), ...prices };
  const name = model.startsWith("openrouter/") ? model.slice("openrouter/".length) : model;
  const family = name.replace(/-\d+(?:[-.]\d+)*$/, "");
  const p = table[name] ?? table[family] ?? table[providerOf(model)] ?? { input: 0, output: 0 };
  return (usage.inputTokens * p.input + usage.outputTokens * p.output) / 1e6;
}

function envPrices(): Record<string, { input: number; output: number }> {
  try {
    return process.env.SILMAS_PRICES_JSON ? JSON.parse(process.env.SILMAS_PRICES_JSON) : {};
  } catch {
    return {};
  }
}

type Ctx = StageContext & { services: RunServices };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ helpers shared by stages ------------------------------ */

interface LoadedRun {
  project: LoadedProject;
  config: SilmasConfig;
  profiles: ProfileConfig[];
  snapshot: BuiltSnapshot;
  /** where the config came from: a PR's own head is untrusted and never sees project secrets */
  configFrom: "head" | "base";
  configPath: string;
}

/**
 * The config a run may trust. Baselines and manual runs read their own ref. A pull request is
 * written by whoever opened it (forks included), so its runs use the base branch's config: target,
 * secrets, profiles, repeats and paths. Docs and tasks still come from the PR's head, under the base
 * config's paths. A PR that adds Silmas has no base config; it runs its own on the mock target only.
 */
async function trustedConfig(ctx: Ctx, configPath: string): Promise<SilmasConfig | undefined> {
  if (ctx.run.kind !== "pr") return undefined;
  try {
    const { root } = await ctx.services.source.checkout(ctx.run, "base");
    return parseConfig(await readFile(insideRoot(root, configPath, "config path"), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Loaded snapshots per run. A run that fails or is handed to a fresh worker never reaches the report
 * stage that clears its entry, so only the most recent few are kept in a long-lived process.
 */
const loaded = new Map<string, Promise<LoadedRun>>();
const LOADED_MAX = 4;

async function loadRun(ctx: Ctx): Promise<LoadedRun> {
  const key = `${ctx.run.id}`;
  if (loaded.has(key)) {
    // keep the most recently used run last, so eviction drops the oldest
    const hit = loaded.get(key)!;
    loaded.delete(key);
    loaded.set(key, hit);
  }
  while (!loaded.has(key) && loaded.size >= LOADED_MAX) loaded.delete(loaded.keys().next().value!);
  if (!loaded.has(key))
    loaded.set(
      key,
      (async () => {
        const row = await ctx.db.query.projects.findFirst({
          where: eq(projectsT.id, ctx.run.projectId),
        });
        const configPath = row?.configPath ?? ".silmas/silmas.yaml";
        const trusted = await trustedConfig(ctx, configPath);
        const { root } = await ctx.services.source.checkout(ctx.run, "head");
        const project = await loadProjectDir(root, configPath, trusted);
        const configFrom = ctx.run.kind === "pr" && !trusted ? "head" : "base";
        const docsUrl = (ctx.run.summary as { docsUrl?: string } | null)?.docsUrl ?? undefined;
        const ing = ctx.outputs.ingest as { manifestKey: string } | undefined;
        const snapshot = ing
          ? await openSnapshot(ctx.blobs, ing.manifestKey)
          : await buildSnapshot({
              root,
              config: project.config,
              blobs: ctx.blobs,
              embedder: ctx.services.embedder,
              commitSha: ctx.run.headSha ?? undefined,
              docsUrl,
            });
        return {
          project,
          config: project.config,
          profiles: effectiveProfiles(project.config, ctx.services),
          snapshot,
          configFrom,
          configPath,
        };
      })(),
    );
  // a load that failed (a transient checkout or database error) must not fail every retry on this worker
  loaded.get(key)!.catch(() => loaded.delete(key));
  return loaded.get(key)!;
}

export const effectiveProfiles = (config: SilmasConfig, s: RunServices) =>
  config.profiles.map((p, i) => (s.modelOverride?.[p.id] ? { ...p, model: s.modelOverride[p.id]! } : s.offlineAgents ? { ...p, model: i % 2 ? "reference/beta" : "reference/alpha" } : p));

/** Baselines compare like with like (spec 6.7): same suite, profiles and model versions, and target. */
export const configKey = (config: SilmasConfig, profiles: ProfileConfig[], suite: string) =>
  sha256(
    stableStringify({
      suite,
      profiles: profiles.map((p) => [p.id, p.model, p.mode, p.retrieval]),
      target: {
        type: config.target.type,
        base: config.target.sandbox?.base_url ?? null,
      },
    }),
  ).slice(0, 16);

/**
 * The baseline a pull request is compared with (spec 6.7): a complete, conclusive baseline with the
 * same configuration, built on the PR's base commit, or on any commit whose docs and spec are
 * identical to the base's (the snapshot hash ignores the commit). Comparing with a baseline built on
 * older docs would blame this PR for changes it didn't make.
 */
async function findBaseline(ctx: Ctx, key: string, config: SilmasConfig, configPath: string) {
  const candidates = await ctx.db.query.runs.findMany({
    where: and(eq(runs.projectId, ctx.run.projectId), eq(runs.kind, "baseline"), eq(runs.status, "completed"), eq(runs.conclusion, "success"), sql`${runs.summary}->>'configKey' = ${key}`),
    orderBy: desc(runs.createdAt),
    limit: 20,
  });
  if (!candidates.length) return undefined;
  if (!ctx.run.baseSha) return candidates[0];
  const exact = candidates.find((c) => c.headSha === ctx.run.baseSha);
  if (exact) return exact;
  const hash = await baseDocsHash(ctx, config, configPath);
  if (!hash) return undefined;
  const snaps = await ctx.db.query.snapshots.findMany({
    where: and(eq(snapshots.projectId, ctx.run.projectId), eq(snapshots.contentHash, hash)),
  });
  const ids = new Set(snaps.map((s) => s.id));
  return candidates.find((c) => c.headSnapshotId && ids.has(c.headSnapshotId));
}

/** Content hash of the base checkout's docs and spec, built with the run's (trusted) config. */
async function baseDocsHash(ctx: Ctx, config: SilmasConfig, configPath: string): Promise<string | undefined> {
  try {
    const { root } = await ctx.services.source.checkout(ctx.run, "base");
    const base = await loadProjectDir(root, configPath, config);
    const built = await buildSnapshot({
      root,
      config: base.config,
      blobs: ctx.blobs,
      embedder: ctx.services.embedder,
      commitSha: ctx.run.baseSha ?? undefined,
    });
    return built.manifest.contentHash;
  } catch {
    return undefined;
  }
}

const limiter = (n: number) => {
  let active = 0;
  const q: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => q.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      q.shift()?.();
    }
  };
};

const trialRecordKey = (runId: string, trialId: string) => `runs/${runId}/trials/${trialId}.json`;

/* ------------------------------------- stages ------------------------------------- */

/** 1. ingest: head snapshot, suite, baseline lookup (building one first if none exists, spec 5.2 step 3). */
/**
 * A run of the default branch records what its config declares on the project: its profiles and
 * sources (shown by GET /v1/projects/:id) and its schedule (read by the scheduler). Pull requests never
 * change them.
 */
async function syncProjectFromConfig(ctx: Ctx, config: SilmasConfig) {
  if (ctx.run.kind !== "baseline") return;
  const project = await ctx.db.query.projects.findFirst({ where: eq(projectsT.id, ctx.run.projectId) });
  if (!project || (ctx.run.ref && ctx.run.ref !== project.defaultBranch)) return;
  const sourceRows = [
    { type: "spec", locator: "path" in config.sources.spec ? config.sources.spec.path : config.sources.spec.url },
    ...config.sources.docs.map((d) => ({ type: d.type, locator: "path" in d ? d.path : d.url })),
  ];
  await ctx.db.transaction(async (tx) => {
    await tx.delete(profilesT).where(eq(profilesT.projectId, project.id));
    await tx.delete(sourcesT).where(eq(sourcesT.projectId, project.id));
    await tx.insert(profilesT).values(
      config.profiles.map((p) => ({
        id: newId("prf"),
        orgId: project.orgId,
        projectId: project.id,
        key: p.id,
        modelId: p.model,
        mode: p.mode,
        retrieval: p.retrieval,
        params: { max_tool_steps: p.max_tool_steps, ...(p.timeout_s ? { timeout_s: p.timeout_s } : {}) },
      })),
    );
    await tx.insert(sourcesT).values(sourceRows.map((r) => ({ id: newId("src"), orgId: project.orgId, projectId: project.id, type: r.type, locator: r.locator })));
    await tx
      .update(projectsT)
      .set({ settings: { ...project.settings, schedule: config.triggers.schedule ?? null } })
      .where(eq(projectsT.id, project.id));
  });
}

async function ingest(ctx: Ctx, handlers: StageHandlers) {
  const { project, config, profiles, snapshot, configFrom, configPath } = await loadRun(ctx);
  assertCodeModeAllowed(profiles);
  await syncProjectFromConfig(ctx, config);
  const { snapshotId } = await persistSnapshot(ctx.db, {
    orgId: ctx.run.orgId,
    projectId: ctx.run.projectId,
    built: snapshot,
  });
  const version = suiteVersion(project.tasks);
  if (!project.tasks.length) throw new Error(`no tasks found in ${config.tasks}: add at least one task YAML file`);
  // two runs of one project can start together: insert-or-keep, in one transaction with its tasks
  const suite = await ctx.db.transaction(async (tx) => {
    const [created] = await tx
      .insert(suites)
      .values({ id: newId("ste"), orgId: ctx.run.orgId, projectId: ctx.run.projectId, version })
      .onConflictDoNothing()
      .returning();
    if (created)
      await tx
        .insert(tasksT)
        .values(project.tasks.map((t) => ({ suiteId: created.id, orgId: ctx.run.orgId, taskId: t.id, yaml: project.taskYaml[t.id] ?? "", hash: taskHash(t), tags: t.tags, alwaysRun: t.always_run })))
        .onConflictDoNothing();
    return created ?? (await tx.query.suites.findFirst({ where: and(eq(suites.projectId, ctx.run.projectId), eq(suites.version, version)) }))!;
  });
  const key = configKey(config, profiles, version);
  let baselineRunId: string | null = null;
  let baseSnapshotId: string | null = null;
  let noBaseline: string | undefined;
  if (ctx.run.kind === "pr") {
    let baseline = await findBaseline(ctx, key, config, configPath);
    // a pull request that adds Silmas has nothing to compare against: run the head on its own
    if (!baseline && !(await hasConfig(ctx.services.source, ctx.run, "base", configPath))) {
      ctx.log?.("base has no Silmas config; running without a baseline", {
        runId: ctx.run.id,
      });
      noBaseline = "the base branch has no .silmas/silmas.yaml yet";
    } else if (!baseline) {
      // no comparable baseline: build the base snapshot and run the full suite on it first. A baseline
      // this run started before running out of time is resumed, not started again.
      const pending = await ctx.db.query.runs.findFirst({
        where: and(eq(runs.projectId, ctx.run.projectId), eq(runs.kind, "baseline"), inArray(runs.status, ["queued", "running"]), sql`${runs.summary}->>'forRunId' = ${ctx.run.id}`),
      });
      const [b] = pending
        ? [pending]
        : await ctx.db
            .insert(runs)
            .values({
              id: newId("run"),
              orgId: ctx.run.orgId,
              projectId: ctx.run.projectId,
              trigger: ctx.run.trigger,
              kind: "baseline",
              repeats: config.repeats.baseline,
              ref: "base",
              headSha: ctx.run.baseSha,
              summary: { forRunId: ctx.run.id },
            })
            .returning();
      ctx.log?.("building baseline", {
        runId: ctx.run.id,
        baselineRunId: b!.id,
      });
      // the baseline runs inside this worker; if time runs out it pauses with this run, which resumes it
      await executeRun(
        b!.id,
        {
          ...ctx,
          continueRun: ctx.continueRun ? async () => {} : undefined,
          services: {
            ...ctx.services,
            source: baseSourceOf(ctx.services.source, ctx.run),
          },
        },
        handlers,
      );
      baseline = (await ctx.db.query.runs.findFirst({
        where: eq(runs.id, b!.id),
      }))!;
      if (baseline.status === "queued" || baseline.status === "running") throw new ContinueLater("the baseline is still being built");
      if (baseline.status !== "completed") throw new Error(`the baseline run ${baseline.id} ${baseline.status}${baseline.error ? `: ${baseline.error}` : ""}`);
      if (baseline.summary?.configKey !== key) throw new Error("baseline was built with a different configuration");
    }
    if (baseline) {
      baselineRunId = baseline.id;
      baseSnapshotId = baseline.headSnapshotId;
    }
  }
  await ctx.db
    .update(runs)
    .set({
      suiteId: suite!.id,
      headSnapshotId: snapshotId,
      baseSnapshotId,
      baselineRunId,
      summary: {
        ...(ctx.run.summary ?? {}),
        configKey: key,
        configFrom,
        ...(noBaseline ? { noBaseline } : {}),
      },
    })
    .where(eq(runs.id, ctx.run.id));
  return {
    snapshotId,
    manifestKey: snapshot.manifestKey,
    suiteVersion: version,
    configKey: key,
    baselineRunId,
    baseSnapshotId,
    tasks: project.tasks.length,
  };
}

async function hasConfig(source: SourceProvider, run: RunRow, which: "head" | "base", configPath = ".silmas/silmas.yaml") {
  try {
    const { root } = await source.checkout(run, which);
    await access(insideRoot(root, configPath, "config path"));
    return true;
  } catch {
    return false;
  }
}

/** A baseline built during a PR run checks out the PR's base instead of its head. */
const baseSourceOf = (src: SourceProvider, prRun: RunRow): SourceProvider => ({
  checkout: () => src.checkout(prRun, "base"),
});

/** 2. select: impacted tasks (spec 6.8); baselines and manual runs run everything. */
async function select(ctx: Ctx) {
  const { project, snapshot } = await loadRun(ctx);
  const ing = ctx.outputs.ingest as {
    baselineRunId: string | null;
    baseSnapshotId: string | null;
  };
  if (ctx.run.kind !== "pr" || !ing.baselineRunId || !ing.baseSnapshotId)
    return {
      selected: project.tasks.map((t) => ({
        taskId: t.id,
        reasons: [{ kind: "full_run" }],
      })),
      reused: [],
      changedChunkIds: [],
      changedOperationIds: [],
    };
  const baseRow = await ctx.db.query.snapshots.findFirst({
    where: eq(snapshots.id, ing.baseSnapshotId),
  });
  const base = await openSnapshot(ctx.blobs, baseRow!.manifestKey);
  const docs = diffDocs(base, snapshot);
  const spec = await diffSpecs(base.spec.text, snapshot.spec.text, base.index, snapshot.index);
  const reads = await ctx.db
    .select({ taskId: trialsT.taskId, chunkIds: retrievalEvents.chunkIds })
    .from(retrievalEvents)
    .innerJoin(trialsT, eq(trialsT.id, retrievalEvents.trialId))
    .where(eq(trialsT.runId, ing.baselineRunId));
  const baselineReads = new Map<string, Set<string>>();
  for (const r of reads) {
    if (!baselineReads.has(r.taskId)) baselineReads.set(r.taskId, new Set());
    for (const c of r.chunkIds) baselineReads.get(r.taskId)!.add(c);
  }
  const baseTasks = await ctx.db.select({ taskId: tasksT.taskId, hash: tasksT.hash }).from(tasksT).innerJoin(runs, eq(runs.suiteId, tasksT.suiteId)).where(eq(runs.id, ing.baselineRunId));
  const headChunks = new Map(snapshot.chunks.map((c) => [c.id, c]));
  const sel = await selectImpactedTasks({
    tasks: project.tasks,
    baselineReads,
    changedChunkIds: docs.changedBaseChunkIds,
    addedChunks: docs.added.map((id) => ({
      id,
      text: headChunks.get(id)!.text,
    })),
    changedOperationIds: spec.changedOperationIds,
    baselineTaskHashes: new Map(baseTasks.map((t) => [t.taskId, t.hash])),
    taskHash,
    embedder: ctx.services.embedder ?? new HashingEmbedder(),
  });
  return {
    ...sel,
    changedChunkIds: [...docs.added, ...docs.modified],
    changedOperationIds: spec.changedOperationIds,
    specDiffEngine: spec.engine,
  };
}

/**
 * Mock target by default; a customer sandbox when configured, with its credential opened from sealed
 * secrets. Only a trusted config (see trustedConfig) may name a sandbox: an untrusted one runs on the
 * mock. A sandbox credential can never be a model provider key, and its URL must be a public host.
 */
async function defaultExecution(ctx: Ctx, projectId: string, snapshot: BuiltSnapshot, config: SilmasConfig, configFrom: "head" | "base") {
  const base = {
    credentialEnv: config.target.credential_env,
    blobs: ctx.blobs,
  };
  if (config.target.type !== "sandbox" || configFrom === "head") return startLocalExecution(snapshot, base);
  const sb = config.target.sandbox;
  if (!sb) throw new Error("target.type is sandbox but target.sandbox is missing");
  if ((MODEL_KEY_NAMES as readonly string[]).includes(sb.credential))
    throw new Error(`target.sandbox.credential cannot be the model key ${sb.credential}; save the sandbox's test key under its own name`);
  await assertPublicUrl(sb.base_url);
  if (!ctx.services.kms) throw new Error("sandbox targets need secret storage (SILMAS_MASTER_KEY)");
  const row = await ctx.db.query.secrets.findFirst({
    where: and(eq(secretsT.projectId, projectId), eq(secretsT.name, sb.credential)),
  });
  if (!row) throw new Error(`secret ${sb.credential} is not set for this project (PUT /v1/secrets/${sb.credential})`);
  const sandbox = { baseUrl: sb.base_url, credential: await openSecret(ctx.services.kms, row) };
  await preflightSandbox(sandbox, projectId);
  return startLocalExecution(snapshot, { ...base, sandbox });
}

/** 3. trials: fan out task x profile x repeat with per-provider concurrency; ENV_ERROR retried twice. */
async function trials(ctx: Ctx) {
  const { project, config, profiles, snapshot, configFrom } = await loadRun(ctx);
  const sel = ctx.outputs.select as {
    selected: { taskId: string }[];
    reused: string[];
  };
  const selected = new Set(sel.selected.map((s) => s.taskId));
  const already = await ctx.db
    .select({
      taskId: trialsT.taskId,
      profileId: trialsT.profileId,
      repeat: trialsT.repeat,
      verdict: trialsT.verdict,
      detail: trialsT.primaryCause,
    })
    .from(trialsT)
    .where(eq(trialsT.runId, ctx.run.id));
  const done = new Set(already.map((t) => `${t.taskId}|${t.profileId}|${t.repeat}`));
  // A model that keeps failing for a reason retries can't fix (no credit, rejected key, unknown model) is
  // stopped after a few trials instead of spending the run's time on hundreds of doomed attempts. A resumed
  // run carries the count over: a profile whose saved trials are all hard failures stays stopped.
  const HARD_FAILURE_LIMIT = ctx.services.hardFailureLimit ?? 3;
  const hardFailures = new Map<string, number>();
  const unavailable = new Map<string, string>();
  for (const p of new Set(already.map((t) => t.profileId))) {
    const mine = already.filter((t) => t.profileId === p);
    if (mine.length >= HARD_FAILURE_LIMIT && mine.every((t) => t.verdict === "ENV_ERROR" && isHardProviderFailure(t.detail)))
      unavailable.set(p, mine[0]!.detail ?? "provider error");
  }
  let skippedUnavailable = 0;
  const exec = await (ctx.services.execution ?? ((s, c) => defaultExecution(ctx, ctx.run.projectId, s, c, configFrom)))(snapshot, config);
  const limits = new Map<string, ReturnType<typeof limiter>>();
  const lim = (model: string) => {
    const p = providerOf(model);
    if (!limits.has(p)) limits.set(p, limiter(ctx.services.concurrencyByProvider?.[p] ?? ctx.services.concurrencyPerProvider ?? 4));
    return limits.get(p)!;
  };
  const embedder = ctx.services.embedder ?? new HashingEmbedder();
  const modelEnv = ctx.services.agentFor ? undefined : await modelEnvFor(ctx.db, ctx.services.kms, ctx.run.projectId, ctx.run.orgId);
  if (modelEnv && profiles.some((p) => !isReferenceModel(p.model)) && !hasModelKey(modelEnv))
    throw new Error("no model provider key is available to this project: save OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY or OPENROUTER_API_KEY as a project secret");
  const agentFor = ctx.services.agentFor ?? agentsWithEnv(modelEnv!);
  const budget = ctx.services.limits ?? runLimitsFromEnv();
  // spend so far: this run's earlier attempts (a resumed run) and the organization's last 24 hours
  const prior =
    (
      await ctx.db.query.runs.findFirst({
        where: eq(runs.id, ctx.run.id),
        columns: { costUsd: true },
      })
    )?.costUsd ?? 0;
  const orgPrior = budget.orgDailyBudgetUsd ? await orgSpendLast24h(ctx.db, ctx.run.orgId) : 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cost = 0;
  let count = 0;
  let skippedForTime = 0;
  let skippedForBudget = 0;
  const overBudget = () => (budget.runBudgetUsd > 0 && prior + cost >= budget.runBudgetUsd) || (budget.orgDailyBudgetUsd > 0 && orgPrior + cost >= budget.orgDailyBudgetUsd);
  const deadline = ctx.services.deadlineAt;
  const timeLeft = () => (deadline ? deadline - Date.now() : Infinity);
  try {
    const jobs: Promise<void>[] = [];
    for (const task of project.tasks.filter((t) => selected.has(t.id)))
      for (const profile of profiles)
        for (let repeat = 0; repeat < ctx.run.repeats; repeat++) {
          if (done.has(`${task.id}|${profile.id}|${repeat}`)) continue;
          jobs.push(
            lim(profile.model)(async () => {
              // past the run's time budget no new trial starts, so the run can still report before the host stops it
              // a trial needs time to finish before the host stops the worker: none starts in the last 30 s
              if (timeLeft() <= 30_000) {
                skippedForTime++;
                return;
              }
              if (ctx.shouldStop?.()) return;
              if (overBudget()) {
                skippedForBudget++;
                return;
              }
              if (unavailable.has(profile.id)) {
                skippedUnavailable++;
                return;
              }
              let r: TrialResult | undefined;
              for (let attempt = 0; attempt < 4; attempt++) {
                // providers refuse bursts (rate limits, credit held for requests in flight): wait 3s, 9s, 27s
                const wait = attempt ? (ctx.services.retryBaseMs ?? 1000) * 3 ** attempt : 0;
                if (attempt && wait > timeLeft()) break;
                if (wait) await sleep(wait);
                // a trial in flight can't outlive the worker: cap its timeout to the time left
                const capS = Math.floor((timeLeft() - 15_000) / 1000);
                const bounded = capS < (profile.timeout_s ?? 120) ? { ...profile, timeout_s: Math.max(10, capS) } : profile;
                r = await runTrial({
                  task,
                  profile: bounded,
                  repeat,
                  snapshot,
                  recorder: exec.recorder,
                  target: exec.target,
                  embedder,
                  agent: agentFor(profile.model),
                  // Code and Agent mode use the project's model keys too, not only the server's
                  codeAgent: modelEnv && !isReferenceModel(profile.model) ? new AiSdkCodeAgent((id) => resolveModel(id, modelEnv)) : undefined,
                });
                if (r.classification.verdict !== "ENV_ERROR") break;
                // the provider refused for good: retrying the same trial only burns time
                if (isHardProviderFailure(r.classification.primaryCause)) break;
                if (unavailable.has(profile.id)) break;
              }
              if (r!.classification.verdict === "ENV_ERROR" && isHardProviderFailure(r!.classification.primaryCause)) {
                const n = (hardFailures.get(profile.id) ?? 0) + 1;
                hardFailures.set(profile.id, n);
                if (n >= HARD_FAILURE_LIMIT && !unavailable.has(profile.id)) unavailable.set(profile.id, r!.classification.primaryCause);
              } else if (r!.classification.verdict !== "ENV_ERROR") hardFailures.set(profile.id, 0);
              const trialCost = priceOf(profile.model, ctx.services.prices, r!.usage);
              // the trial, its spend and the run's running cost are written together, so a crash loses none
              if (!(await persistTrial(ctx, r!, task, profile, trialCost))) return;
              tokensIn += r!.usage.inputTokens;
              tokensOut += r!.usage.outputTokens;
              cost += trialCost;
              count++;
            }),
          );
        }
    // one failing trial (a database error, say) must not abandon the others mid-flight
    const settled = await Promise.allSettled(jobs);
    const failed = settled.find((x): x is PromiseRejectedResult => x.status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    await exec.close();
  }
  // out of time with trials left: hand the run to a fresh worker, which resumes where this one stopped
  if (skippedForTime && ctx.continueRun && ctx.run.continuations < MAX_CONTINUATIONS) throw new ContinueLater(`${skippedForTime} trials left when this worker's time ran out`);
  if (unavailable.size)
    await ctx.db
      .update(runs)
      .set({
        summary: sql`coalesce(${runs.summary}, '{}'::jsonb) || ${JSON.stringify({
          unavailableProfiles: Object.fromEntries([...unavailable].map(([id, why]) => [id, why.slice(0, 300)])),
          skippedUnavailable,
        })}::jsonb`,
      })
      .where(eq(runs.id, ctx.run.id));
  if (skippedForBudget)
    await ctx.db
      .update(runs)
      .set({
        summary: sql`coalesce(${runs.summary}, '{}'::jsonb) || ${JSON.stringify({ budgetReached: true, skippedForBudget })}::jsonb`,
      })
      .where(eq(runs.id, ctx.run.id));
  return {
    trials: count,
    resumedSkipped: done.size,
    skippedForTime,
    skippedForBudget,
    skippedUnavailable,
    tokensIn,
    tokensOut,
    costUsd: cost,
  };
}

async function persistTrial(ctx: Ctx, r: TrialResult, task: TaskSpec, profile: ProfileConfig, costUsd = 0) {
  const evidence = evidenceFromTrial(r, task, profile.model);
  const key = trialRecordKey(ctx.run.id, r.trialId);
  await ctx.blobs.put(
    key,
    JSON.stringify({
      transcript: r.transcript,
      exchanges: r.exchanges.map((x) => ({
        ...x.exchange,
        violations: x.validation.violations,
        operationId: x.validation.operationId,
        ...(x.responseIssues ? { responseIssues: x.responseIssues } : {}),
      })),
      classification: r.classification,
      evidence,
    }),
  );
  return ctx.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(trialsT)
      .values({
        id: r.trialId,
        orgId: ctx.run.orgId,
        runId: ctx.run.id,
        taskId: r.taskId,
        profileId: profile.id,
        repeat: r.repeat,
        status: "completed",
        verdict: r.classification.verdict,
        primaryCause: r.classification.primaryCause.slice(0, 2000),
        failureSignature: r.classification.signature,
        envErrorCause: r.classification.envErrorCause ?? null,
        tokensIn: r.usage.inputTokens,
        tokensOut: r.usage.outputTokens,
        latencyMs: r.latencyMs,
        transcriptKey: key,
      })
      // a worker that lost its lease may still finish a trial the new one already wrote: keep the first
      .onConflictDoNothing()
      .returning({ id: trialsT.id });
    if (!inserted.length) return false;
    if (costUsd || r.usage.inputTokens || r.usage.outputTokens) {
      await tx.insert(usageEvents).values({
        id: newId("use"),
        orgId: ctx.run.orgId,
        runId: ctx.run.id,
        trials: 1,
        tokens: r.usage.inputTokens + r.usage.outputTokens,
        costUsd,
      });
      await tx
        .update(runs)
        .set({ costUsd: sql`${runs.costUsd} + ${costUsd}` })
        .where(eq(runs.id, ctx.run.id));
    }
    if (r.retrieval.length)
      await tx.insert(retrievalEvents).values(
        r.retrieval.map((e) => ({
          trialId: r.trialId,
          seq: e.seq,
          tool: e.tool,
          query: e.query,
          chunkIds: e.chunkIds,
        })),
      );
    // two inserts per trial, not two per request
    const exchangeRows = r.exchanges.map((x) => ({
      id: newId("exc"),
      trialId: r.trialId,
      step: x.exchange.step,
      method: x.exchange.request.method,
      url: x.exchange.request.url,
      operationId: x.validation.operationId ?? null,
      responseStatus: x.exchange.response?.status ?? null,
    }));
    if (exchangeRows.length) await tx.insert(httpExchanges).values(exchangeRows);
    const violationRows = r.exchanges.flatMap((x, i) =>
      x.validation.violations.map((v) => ({
        id: newId("vio"),
        exchangeId: exchangeRows[i]!.id,
        type: v.type,
        pointer: v.pointer,
        schemaPointer: v.schemaPointer ?? null,
        detail: v.detail,
      })),
    );
    if (violationRows.length) await tx.insert(violationsT).values(violationRows);
    return true;
  });
}

/** 4. verify: aggregate per task and profile (verification itself ran inside each trial). */
async function verify(ctx: Ctx) {
  const ing = ctx.outputs.ingest as { baselineRunId: string | null };
  const sel = ctx.outputs.select as { reused: string[] };
  const rows = await ctx.db
    .select({
      taskId: trialsT.taskId,
      profileId: trialsT.profileId,
      passes: sql<number>`count(*) filter (where ${trialsT.verdict} = 'PASS')`.mapWith(Number),
      env: sql<number>`count(*) filter (where ${trialsT.verdict} = 'ENV_ERROR')`.mapWith(Number),
      total: sql<number>`count(*)`.mapWith(Number),
    })
    .from(trialsT)
    .where(eq(trialsT.runId, ctx.run.id))
    .groupBy(trialsT.taskId, trialsT.profileId);
  await ctx.db.delete(taskResults).where(eq(taskResults.runId, ctx.run.id));
  const values = rows.map((r) => ({
    runId: ctx.run.id,
    taskId: r.taskId,
    profileId: r.profileId,
    passes: r.passes,
    fails: r.total - r.passes - r.env,
    envErrors: r.env,
    reused: false,
  }));
  if (sel.reused.length && ing.baselineRunId) {
    const reused = await ctx.db
      .select()
      .from(taskResults)
      .where(and(eq(taskResults.runId, ing.baselineRunId), inArray(taskResults.taskId, sel.reused)));
    values.push(...reused.map((r) => ({ ...r, runId: ctx.run.id, reused: true })));
  }
  if (values.length) await ctx.db.insert(taskResults).values(values);
  return {
    taskResults: values.length,
    envErrors: rows.reduce((s, r) => s + r.env, 0),
  };
}

async function outcomesOf(ctx: Ctx, runId: string, profiles: ProfileConfig[]): Promise<TrialOutcome[]> {
  const model = new Map(profiles.map((p) => [p.id, p.model]));
  const rows = await ctx.db
    .select({
      taskId: trialsT.taskId,
      profileId: trialsT.profileId,
      verdict: trialsT.verdict,
      signature: trialsT.failureSignature,
    })
    .from(trialsT)
    .where(eq(trialsT.runId, runId));
  return rows.map((r) => ({
    taskId: r.taskId,
    model: model.get(r.profileId) ?? r.profileId,
    verdict: r.verdict as TrialOutcome["verdict"],
    signature: r.signature,
  }));
}

/** 5. regress: compare with the baseline (spec 6.7, A3 to A6). */
async function regress(ctx: Ctx) {
  const { config, profiles } = await loadRun(ctx);
  const ing = ctx.outputs.ingest as { baselineRunId: string | null };
  const sel = ctx.outputs.select as { reused: string[] };
  const head = await outcomesOf(ctx, ctx.run.id, profiles);
  const baseline = ing.baselineRunId ? await outcomesOf(ctx, ing.baselineRunId, profiles) : null;
  const cmp = compareRuns(head, baseline, config.gating, new Set(sel.reused));
  await ctx.db.delete(regressions).where(eq(regressions.runId, ctx.run.id));
  const rows = cmp.tasks.map((t) => ({
    runId: ctx.run.id,
    taskId: t.taskId,
    basePass: t.baseline?.pass ?? 0,
    baseN: t.baseline?.n ?? 0,
    headPass: t.head.pass,
    headN: t.head.n,
    pValue: t.p ?? 1,
    status: t.status,
    detail: {
      scope: t.scope,
      perModel: t.perModel,
      signatures: t.signatures,
      newFailureModes: t.newFailureModes,
      band: t.baselineBand,
      reused: t.reused,
      dropPct: t.dropPct,
    },
  }));
  if (rows.length) await ctx.db.insert(regressions).values(rows);
  return { comparison: cmp as unknown as Record<string, unknown> };
}

/**
 * With no explainer configured, attribution uses the project's own first real model (with the keys its
 * runs use), so findings get an AI explanation and a proposed fix. The heuristic covers runs with no
 * usable model and any call that fails.
 */
async function defaultExplainer(ctx: Ctx, profiles: { model: string }[]): Promise<Explainer> {
  const model = profiles.map((p) => p.model).find((m) => !isReferenceModel(m));
  if (!model || ctx.services.agentFor || ctx.services.offlineAgents) return new HeuristicExplainer();
  const env = await modelEnvFor(ctx.db, ctx.services.kms, ctx.run.projectId, ctx.run.orgId);
  if (!hasModelKey(env)) return new HeuristicExplainer();
  try {
    return new FallbackExplainer(new AiSdkExplainer(model, resolveModel(model, env)));
  } catch {
    return new HeuristicExplainer();
  }
}

/**
 * Tasks that regressed in the previous completed run of the same pull request and no longer do: what a
 * docs fix pushed to the PR repaired. Compared with the base branch such a task is simply "unchanged",
 * which hides that the push fixed it.
 */
async function fixedSincePreviousPush(ctx: Ctx, run: RunRow, cmp: RunComparison): Promise<string[]> {
  if (run.kind !== "pr" || run.prNumber == null) return [];
  const [prev] = await ctx.db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.projectId, run.projectId), eq(runs.prNumber, run.prNumber), eq(runs.status, "completed"), lt(runs.createdAt, run.createdAt)))
    .orderBy(desc(runs.createdAt))
    .limit(1);
  if (!prev) return [];
  const before = await ctx.db.select({ taskId: regressions.taskId, status: regressions.status }).from(regressions).where(eq(regressions.runId, prev.id));
  const regressed = new Set(before.filter((r) => ["gating", "model_specific", "watch"].includes(r.status)).map((r) => r.taskId));
  return cmp.tasks.filter((t) => regressed.has(t.taskId) && (t.status === "unchanged" || t.status === "improvement")).map((t) => t.taskId);
}

/** 6. attribute: explain gating, model-specific and new-failure-mode tasks (spec 6.6). */
async function attribute(ctx: Ctx) {
  const { snapshot, profiles } = await loadRun(ctx);
  const cmp = (ctx.outputs.regress as { comparison: RunComparison }).comparison;
  const sel = ctx.outputs.select as { changedChunkIds: string[] };
  const interesting = cmp.tasks.filter((t) => !t.reused && (["gating", "model_specific", "new_failure_mode", "watch"].includes(t.status) || t.newFailureModes.length));
  const failing = interesting.length
    ? await ctx.db
        .select({
          id: trialsT.id,
          taskId: trialsT.taskId,
          profileId: trialsT.profileId,
          signature: trialsT.failureSignature,
          key: trialsT.transcriptKey,
        })
        .from(trialsT)
        .where(
          and(
            eq(trialsT.runId, ctx.run.id),
            inArray(
              trialsT.taskId,
              interesting.map((t) => t.taskId),
            ),
          ),
        )
    : [];
  const explainer = ctx.services.explainer ?? (await defaultExplainer(ctx, profiles));
  const changed = new Set(sel.changedChunkIds);
  const attributions: Attribution[] = [];
  const perGroup = new Map<string, number>();
  for (const t of failing) {
    if (!t.signature || !t.key) continue;
    const group = `${t.taskId}|${t.profileId}|${t.signature}`;
    if ((perGroup.get(group) ?? 0) >= 2) continue; // two explained trials per group is enough evidence
    perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    const rec = JSON.parse((await ctx.blobs.get(t.key)) ?? "{}") as {
      evidence?: FailureEvidence;
    };
    if (!rec.evidence) continue;
    attributions.push(
      await attributeFailure({
        evidence: rec.evidence,
        chunks: snapshot.chunks,
        index: snapshot.index,
        changedChunkIds: changed,
        explainer,
        embedder: ctx.services.embedder ?? new HashingEmbedder(),
        embeddings: snapshot.embeddings,
      }),
    );
  }
  // bill the run for the explanations, like any other model call (B15)
  const spent = explainer.usage;
  if (spent && (spent.inputTokens || spent.outputTokens)) {
    const costUsd = priceOf(explainer.id, ctx.services.prices, spent);
    await ctx.db.transaction(async (tx) => {
      await tx.insert(usageEvents).values({
        id: newId("use"),
        orgId: ctx.run.orgId,
        runId: ctx.run.id,
        trials: 0,
        tokens: spent.inputTokens + spent.outputTokens,
        costUsd,
      });
      await tx.update(runs).set({ costUsd: sql`${runs.costUsd} + ${costUsd}` }).where(eq(runs.id, ctx.run.id));
    });
  }
  const totals = new Map(cmp.tasks.map((t) => [t.taskId, new Map(t.perModel.map((m) => [m.model, m.head.n]))]));
  // counts come from every failing trial, not just the two explained per group
  const modelOf = new Map(profiles.map((p) => [p.id, p.model]));
  const failingCounts = new Map<string, number>();
  for (const t of failing) {
    if (!t.signature) continue;
    const k = `${t.taskId}|${modelOf.get(t.profileId) ?? t.profileId}|${t.signature}`;
    failingCounts.set(k, (failingCounts.get(k) ?? 0) + 1);
  }
  const clusters = clusterFindings(
    attributions,
    totals,
    (sig, taskId) => {
      if (cmp.singleModel) return "single_model";
      return cmp.tasks.find((t) => t.taskId === taskId)?.signatures.find((s) => s.signature === sig)?.docsAttributed ? "docs" : "model";
    },
    failingCounts,
  );
  await ctx.db.delete(findingsT).where(eq(findingsT.runId, ctx.run.id));
  const gatingTasks = new Set(cmp.tasks.filter((t) => t.status === "gating").map((t) => t.taskId));
  if (clusters.length)
    await ctx.db.insert(findingsT).values(
      clusters.map((c, i) => {
        const e = c.attribution?.explanation;
        return {
          id: newId("fnd"),
          orgId: ctx.run.orgId,
          runId: ctx.run.id,
          number: i + 1,
          class: c.signature.split("|")[0]!,
          scope: c.scope,
          taskId: c.taskIds[0] ?? null,
          operationId: c.operationId ?? null,
          failureSignature: c.signature,
          chunkId: c.attribution?.chunk?.id ?? null,
          quote: e?.quote ?? null,
          why: e ? `${e.interpretation} ${e.why_wrong}` : null,
          fix: e?.suggested_fix ?? null,
          category: e?.category ?? null,
          confidence: e?.confidence ?? null,
          attributed: !!e,
          gating: c.scope !== "model" && c.taskIds.some((t) => gatingTasks.has(t)),
          counts: Object.fromEntries(Object.entries(c.models).map(([m, v]) => [m, { failed: v.failing, total: v.total }])),
          evidence: {
            clusterId: c.id,
            taskIds: c.taskIds,
            trialIds: c.trialIds,
            chunk: c.attribution?.chunk ?? null,
            quoteLine: c.attribution?.quoteLine ?? null,
            candidates: c.attribution?.candidates ?? [],
            explainer: explainer.id,
          },
        };
      }),
    );
  return {
    findings: clusters.length,
    clusters: clusters as unknown as Record<string, unknown>[],
  };
}

/** 7. report: check-run output, run summary and conclusion, then notify. */
async function report(ctx: Ctx) {
  const { config, profiles } = await loadRun(ctx);
  const cmp = (ctx.outputs.regress as { comparison: RunComparison }).comparison;
  const clusters = (ctx.outputs.attribute as { clusters: never[] }).clusters as unknown as Parameters<typeof renderCheckRun>[0]["findings"];
  const sel = ctx.outputs.select as { reused: string[]; selected: unknown[] };
  const run = (await ctx.db.query.runs.findFirst({
    where: eq(runs.id, ctx.run.id),
  }))!;
  // A6: the requirement is on the project's configured profiles (an offline override only simulates them)
  const providers = new Set(config.profiles.map((p) => providerOf(p.model)));
  void profiles;
  const check = renderCheckRun({
    runId: run.id,
    comparison: cmp,
    findings: clusters,
    repeats: run.repeats,
    reusedTasks: sel.reused,
    costUsd: run.costUsd,
    reportUrl: process.env.SILMAS_APP_URL ? `${process.env.SILMAS_APP_URL.replace(/\/$/, "")}/runs/${run.id}` : undefined,
    gatingDisabledReason:
      run.trigger === "pull_request" && providers.size < 2 ? "the GitHub App needs at least two profiles on different providers before it can fail a pull request (A6)." : undefined,
  });
  // Runs that could not observe the agents (missing keys, provider outages, broken sandbox) must never read
  // as "no regressions": when above half of any one profile's trials are ENV_ERROR the run is neutral (a
  // model that could not be reached says nothing about the docs), and such a baseline is never reused.
  const env = await ctx.db
    .select({
      verdict: trialsT.verdict,
      cause: trialsT.envErrorCause,
      detail: trialsT.primaryCause,
      profileId: trialsT.profileId,
    })
    .from(trialsT)
    .where(eq(trialsT.runId, run.id));
  const envErrors = env.filter((t) => t.verdict === "ENV_ERROR");
  const byProfile = new Map<string, { all: number; env: number }>();
  for (const t of env) {
    const c = byProfile.get(t.profileId) ?? { all: 0, env: 0 };
    c.all++;
    if (t.verdict === "ENV_ERROR") c.env++;
    byProfile.set(t.profileId, c);
  }
  const timing = (ctx.outputs.trials as { skippedForTime?: number; trials?: number } | undefined) ?? {};
  const skippedForTime = timing.skippedForTime ?? 0;
  const timedOut = skippedForTime > 0 && skippedForTime >= (timing.trials ?? 0);
  const inconclusive = timedOut || [...byProfile.values()].some((c) => c.env / c.all > 0.5);
  if (timedOut) {
    check.conclusion = "neutral";
    check.title = `Could not evaluate: ${skippedForTime} trials did not start within the run's time limit`;
    check.summary = `Silmas ran out of time before most trials could start (providers were slow or refusing requests), so it reports nothing about the docs.`;
    check.annotations = [];
  } else if (inconclusive) {
    const top = [...envErrors.reduce((m, t) => m.set(t.detail ?? t.cause ?? "unknown", (m.get(t.detail ?? t.cause ?? "unknown") ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1])[0]!;
    check.conclusion = "neutral";
    check.title = `Could not evaluate: ${envErrors.length}/${env.length} trials hit environment errors`;
    const unavailableProfiles = (run.summary as { unavailableProfiles?: Record<string, string> } | null)?.unavailableProfiles ?? {};
    const stopped = Object.keys(unavailableProfiles);
    check.summary = `Silmas could not observe the agents for this change, so it reports nothing about the docs.\n\nMost common cause (${top[1]} trials): ${top[0]}${
      stopped.length ? `\n\nStopped early for ${stopped.join(", ")}: the provider refused for a reason retrying won't fix (credit, key or model), so the remaining trials for ${stopped.length === 1 ? "that profile" : "those profiles"} were skipped.` : ""
    }`;
    check.annotations = [];
  }
  const noBaseline = (run.summary as { noBaseline?: string } | null)?.noBaseline;
  if (noBaseline && !inconclusive) {
    if (check.conclusion === "failure") check.conclusion = "neutral";
    check.summary = `No baseline yet: ${noBaseline}. This run records how agents do with these docs; once it merges, later pull requests are compared with the default branch.\n\n${check.summary}`;
  }
  if (skippedForTime && !timedOut) {
    check.summary = `Stopped early: ${skippedForTime} trials did not start within the run's time limit, so this report covers the trials that ran.\n\n${check.summary}`;
  }
  const fixed = inconclusive ? [] : await fixedSincePreviousPush(ctx, run, cmp);
  if (fixed.length) {
    if (check.conclusion !== "failure") check.title = `${check.title}; ${fixed.length} ${fixed.length === 1 ? "task" : "tasks"} fixed since the last push`;
    check.summary = `Fixed since the last push: ${fixed.join(", ")} regressed in the previous run of this pull request and now pass as on the base branch.\n\n${check.summary}`;
  }
  const budgetReached = !!(run.summary as { budgetReached?: boolean } | null)?.budgetReached;
  if (budgetReached) check.summary = `Stopped early: the spending limit was reached, so this report covers the trials that ran.\n\n${check.summary}`;
  // a baseline is only reusable ("success") when every trial ran: a partial one would make later PRs look worse or better
  const complete = !inconclusive && !skippedForTime && !budgetReached;
  const conclusion = inconclusive ? "neutral" : run.kind === "baseline" ? (complete ? "success" : "neutral") : check.conclusion;
  const summary = {
    ...(run.summary ?? {}),
    counts: cmp.summary,
    tasksRun: sel.selected.length,
    tasksReused: sel.reused.length,
    models: cmp.models,
    singleModel: cmp.singleModel,
    findings: clusters.length,
    check: {
      title: check.title,
      summary: check.summary,
      text: check.text,
      annotations: check.annotations.length,
    },
    gating: config.gating,
    envErrorShare: env.length ? Math.round((envErrors.length / env.length) * 1000) / 1000 : 0,
    inconclusive,
    skippedForTime,
    failures: await failureCounts(ctx, run.id),
    fixedSinceLastPush: fixed,
  };
  const reportedAt = (run.summary as { reportedAt?: string } | null)?.reportedAt;
  const [updated] = await ctx.db
    .update(runs)
    .set({ conclusion, summary: { ...summary, ...(reportedAt ? { reportedAt } : {}) } })
    .where(eq(runs.id, run.id))
    .returning();
  // a retried report stage must not post to GitHub or webhooks twice
  if (!reportedAt) {
    await ctx.services.onReport?.(updated!, { check: { ...check, conclusion }, comparison: cmp, findings: clusters.length });
    await ctx.db
      .update(runs)
      .set({ summary: sql`coalesce(${runs.summary}, '{}'::jsonb) || ${JSON.stringify({ reportedAt: new Date().toISOString() })}::jsonb` })
      .where(eq(runs.id, run.id));
  }
  loaded.delete(ctx.run.id);
  return { conclusion, title: check.title };
}

/** Tasks (per profile) and trials that failed in this run, reused baseline results included. */
async function failureCounts(ctx: Ctx, runId: string) {
  const rows = await ctx.db.select().from(taskResults).where(eq(taskResults.runId, runId));
  return {
    tasks: rows.filter((r) => r.fails > 0).length,
    trials: rows.reduce((a, r) => a + r.fails, 0),
  };
}

/** Stage handlers bound to a set of services. */
export function createStageHandlers(services: RunServices): StageHandlers {
  const handlers: StageHandlers = handlersFrom((stage) => async (ctx) => {
    // a nested run (the baseline built for a PR) passes its own services through the deps
    const own = ctx.services as Partial<RunServices> | undefined;
    const c = {
      ...ctx,
      services: own?.source ? (own as RunServices) : services,
    } as Ctx;
    switch (stage) {
      case "ingest":
        return ingest(c, handlers);
      case "select":
        return select(c);
      case "trials":
        return trials(c);
      case "verify":
        return verify(c);
      case "regress":
        return regress(c);
      case "attribute":
        return attribute(c);
      case "report":
        return report(c);
    }
  });
  return handlers;
}

/** Drop cached snapshots for a run (after completion). */
export const forgetRun = (runId: string) => loaded.delete(runId);

/** For local runs: serve the head (and base) from directories. */
export const directorySource = (head: string, base?: string): SourceProvider => ({
  checkout: async (_run, which) => ({
    root: which === "base" ? (base ?? head) : head,
  }),
});

export type { PipelineDeps };
