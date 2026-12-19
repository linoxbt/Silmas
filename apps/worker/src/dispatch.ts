import { hostedMode, lastDue, LocalKms, newId, onNetlify, signDispatch, type BlobStore, type Kms } from "@silmas/core";
import { deliverRunWebhooks } from "./notify";
import { admitRun, and, eq, gt, gte, httpExchanges, inArray, isNotNull, isNull, lt, not, or, projects, runs, sql, trials, type Db } from "@silmas/db";
import { executeRun, MAX_CONTINUATIONS } from "./pipeline/execute";
import { productionDeps, productionHandlers, runtimeHooks } from "./runtime";
import { installGitHubIntegration } from "./github";

/** Marks a run that never got going as failed, so it doesn't sit in "queued" forever. */
export async function failRunSetup(db: Db, runId: string, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  await db
    .update(runs)
    .set({ status: "failed", error: `setup: ${message}`, finishedAt: new Date() })
    .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"])));
}

/**
 * Start (or resume) a queued run in a fresh worker: a Trigger.dev task when TRIGGER_SECRET_KEY is
 * set, the execute-run background function on Netlify, otherwise in this process.
 */
export async function dispatchRun(runId: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.TRIGGER_SECRET_KEY) {
    const { tasks } = await import("@trigger.dev/sdk");
    await tasks.trigger("execute-run", { runId });
    return;
  }
  if (onNetlify(env) && env.SILMAS_URL_SIGNING_KEY) {
    const base = env.SILMAS_APP_URL ?? env.URL;
    if (!base) throw new Error("SILMAS_APP_URL is not set, so runs cannot be dispatched");
    const res = await fetch(`${base.replace(/\/$/, "")}/.netlify/functions/execute-run-background`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(signDispatch(env.SILMAS_URL_SIGNING_KEY, runId)),
    });
    if (!res.ok) throw new Error(`could not start run ${runId}: background function answered ${res.status}`);
    return;
  }
  void executeQueuedRun(runId).catch((e: unknown) => console.error(`run ${runId} failed`, e));
}

/** Runs one queued run with the production services. Setup errors fail the run instead of stranding it. */
export async function executeQueuedRun(runId: string) {
  const deps = await productionDeps();
  let handlers;
  try {
    await installGitHubIntegration(deps.db);
    handlers = await productionHandlers(deps);
  } catch (e) {
    await failRunSetup(deps.db, runId, e);
    await reportFailure(deps.db, runId);
    throw e;
  }
  try {
    return await executeRun(runId, { ...deps, continueRun: (id) => dispatchRun(id) }, handlers);
  } catch (e) {
    await reportFailure(deps.db, runId);
    throw e;
  } finally {
    // every worker start is also a chance to recover runs whose worker died
    await sweepRuns(deps.db, { dispatch: (id) => dispatchRun(id), exceptRunId: runId }).catch((e) => console.error("sweep failed", e));
  }
}

/** A running run whose lease lapsed this long ago lost its worker (the host stopped or crashed it). */
const ABANDONED_AFTER_MS = 3 * 60_000;
/** A queued run nobody picked up after this long is dispatched again... */
const REDISPATCH_AFTER_MS = 2 * 60_000;
/** ...and failed when still not started after this long. */
const NEVER_STARTED_MS = 60 * 60_000;

export interface SweepOptions {
  dispatch?: (runId: string) => Promise<void>;
  exceptRunId?: string;
  now?: number;
}

/**
 * Recover runs that lost their worker. A running run whose lease lapsed resumes in a fresh worker
 * (its finished trials are kept) until it has been handed on MAX_CONTINUATIONS times; after that,
 * or with no way to dispatch, it is failed and reported. Queued runs that were never picked up are
 * dispatched again, and failed after an hour. Called on every worker start and by the scheduled
 * sweep-runs function.
 */
export async function sweepRuns(db: Db, o: SweepOptions = {}) {
  const now = o.now ?? Date.now();
  const except = o.exceptRunId ? not(eq(runs.id, o.exceptRunId)) : undefined;
  const lapsed = and(eq(runs.status, "running"), or(lt(runs.leaseUntil, new Date(now - ABANDONED_AFTER_MS)), and(isNull(runs.leaseUntil), lt(runs.createdAt, new Date(now - 20 * 60_000)))), except);
  const resumed = o.dispatch
    ? await db
        .update(runs)
        .set({ status: "queued", leaseOwner: null, leaseUntil: null, heartbeatAt: new Date(now), continuations: sql`${runs.continuations} + 1` })
        .where(and(lapsed, lt(runs.continuations, MAX_CONTINUATIONS)))
        .returning({ id: runs.id })
    : [];
  // A queued run's clock starts when it was last queued or worked on (heartbeatAt is set on every
  // hand-off, resume and retry), not when it was created: a long run that is handed on several times
  // stays alive, and one that just resumed above is not failed in the same pass.
  const lastActive = sql`coalesce(${runs.heartbeatAt}, ${runs.createdAt})`;
  const failed = await db
    .update(runs)
    .set({ status: "failed", error: "the run's worker stopped before it finished (the host's time limit for one worker is 15 minutes)", finishedAt: new Date(now), leaseOwner: null, leaseUntil: null })
    .where(or(lapsed, and(eq(runs.status, "queued"), sql`${lastActive} < ${new Date(now - NEVER_STARTED_MS).toISOString()}::timestamptz`, except)))
    .returning({ id: runs.id });
  for (const r of failed) await reportFailure(db, r.id);
  const waiting = o.dispatch
    ? await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.status, "queued"),
            isNull(runs.leaseOwner),
            sql`${lastActive} < ${new Date(now - REDISPATCH_AFTER_MS).toISOString()}::timestamptz`,
            sql`${lastActive} > ${new Date(now - NEVER_STARTED_MS).toISOString()}::timestamptz`,
            except,
          ),
        )
    : [];
  const ids = [...new Set([...resumed.map((r) => r.id), ...waiting.map((r) => r.id)])];
  for (const id of ids) await o.dispatch!(id).catch((e) => console.error(`could not dispatch run ${id}`, e));
  return { resumed: resumed.length, failed: failed.length, redispatched: ids.length };
}

/**
 * Scheduled baselines (`triggers.schedule`, recorded on the project by its last default-branch run).
 * Called from the 10-minute sweeper: a project whose schedule fell due in the last day and that has no
 * scheduled run since then gets one. Spend limits apply as for any run. On the hosted service the
 * operator turns this on with SILMAS_SCHEDULED_RUNS=1, since every run costs model calls.
 */
export async function scheduleRuns(db: Db, o: { now?: number; dispatch: (runId: string) => Promise<void>; env?: NodeJS.ProcessEnv }) {
  const env = o.env ?? process.env;
  if (hostedMode(env) ? env.SILMAS_SCHEDULED_RUNS !== "1" : env.SILMAS_SCHEDULED_RUNS === "0") return { started: 0, skipped: 0 };
  const now = new Date(o.now ?? Date.now());
  const rows = await db.select().from(projects).where(and(isNotNull(projects.repo), sql`${projects.settings}->>'schedule' is not null`));
  let started = 0;
  let skipped = 0;
  for (const p of rows) {
    const schedule = (p.settings as { schedule?: string }).schedule!;
    let due: Date | null;
    try {
      due = lastDue(schedule, now, 86_400_000);
    } catch {
      continue;
    }
    if (!due) continue;
    const already = await db.query.runs.findFirst({ where: and(eq(runs.projectId, p.id), eq(runs.trigger, "schedule"), gte(runs.createdAt, due)) });
    if (already) continue;
    const admitted = await admitRun(db, p.orgId);
    // record the skip as a failed run, so the schedule does not retry every 10 minutes and the dashboard says why
    const [run] = await db
      .insert(runs)
      .values({
        id: newId("run"),
        orgId: p.orgId,
        projectId: p.id,
        trigger: "schedule",
        kind: "baseline",
        repeats: 10,
        ref: p.defaultBranch,
        summary: { docsUrl: null, baseRef: p.defaultBranch, schedule },
        ...(admitted.ok ? {} : { status: "failed", error: `scheduled run skipped: ${admitted.reason}`, finishedAt: now }),
      })
      .returning({ id: runs.id });
    if (!admitted.ok) {
      skipped++;
      continue;
    }
    await o.dispatch(run!.id).catch((e) => console.error(`could not dispatch scheduled run ${run!.id}`, e));
    started++;
  }
  return { started, skipped };
}

/**
 * Data retention (spec 12): trial transcripts and the recorded traffic behind them hold agent output and
 * API responses, so they are deleted after SILMAS_RETENTION_DAYS (90 on the hosted service; kept forever
 * locally unless set). Verdicts, counts and findings stay. Works in small batches from the sweeper.
 */
export async function pruneOldTranscripts(db: Db, blobs: BlobStore, o: { now?: number; env?: NodeJS.ProcessEnv; batch?: number } = {}) {
  const env = o.env ?? process.env;
  const days = Number(env.SILMAS_RETENTION_DAYS ?? (hostedMode(env) ? 90 : 0));
  if (!(days > 0)) return { pruned: 0 };
  const cutoff = new Date((o.now ?? Date.now()) - days * 86_400_000);
  const old = await db
    .select({ id: trials.id, key: trials.transcriptKey })
    .from(trials)
    .where(and(isNotNull(trials.transcriptKey), lt(trials.createdAt, cutoff)))
    .limit(o.batch ?? 20);
  // the recorded steps of each trial, so every traffic blob is found (a trial may take up to 100 steps)
  const steps = old.length
    ? await db
        .select({ trialId: httpExchanges.trialId, step: httpExchanges.step })
        .from(httpExchanges)
        .where(inArray(httpExchanges.trialId, old.map((t) => t.id)))
    : [];
  // Each trial is cleared as soon as its blobs are gone, and its deletes run in parallel: the scheduled
  // function has 30 seconds, and a timeout must not leave the same trials to be retried forever.
  for (const t of old) {
    const keys = new Set([t.key!]);
    const recorded = steps.filter((x) => x.trialId === t.id).map((x) => x.step ?? 0);
    const last = Math.max(24, ...recorded);
    for (let step = 0; step <= last; step++) keys.add(`traffic/${t.id}/${String(step).padStart(3, "0")}.json`);
    await Promise.all([...keys].map((k) => blobs.delete(k)));
    await db.update(trials).set({ transcriptKey: null }).where(eq(trials.id, t.id));
  }
  return { pruned: old.length };
}

/** Runs left behind by a stopped worker, failed and reported (no resume). Kept for callers without a dispatcher. */
export async function failAbandonedRuns(db: Db, exceptRunId?: string, now = Date.now()) {
  return (await sweepRuns(db, { exceptRunId, now })).failed;
}

/** Tell GitHub, and the project's webhooks, that the run failed; reporting problems never hide the run's own error. */
async function reportFailure(db: Db, runId: string) {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (!run || run.status !== "failed") return;
  try {
    await runtimeHooks.onFailed?.(run, run.error ?? "unknown error");
  } catch (e) {
    console.error(`could not report failed run ${runId} to GitHub`, e);
  }
  const kms = kmsOrUndefined();
  if (kms) await deliverRunWebhooks(db, kms, run).catch((e) => console.error(`could not deliver run.failed for ${runId}`, e));
}

function kmsOrUndefined(): Kms | undefined {
  try {
    return new LocalKms();
  } catch {
    return undefined;
  }
}
