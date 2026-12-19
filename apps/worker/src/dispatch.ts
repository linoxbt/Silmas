import { LocalKms, onNetlify, signDispatch, type Kms } from "@silmas/core";
import { deliverRunWebhooks } from "./notify";
import { and, eq, gt, inArray, isNull, lt, not, or, runs, sql, type Db } from "@silmas/db";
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
        .set({ status: "queued", leaseOwner: null, leaseUntil: null, continuations: sql`${runs.continuations} + 1` })
        .where(and(lapsed, lt(runs.continuations, MAX_CONTINUATIONS)))
        .returning({ id: runs.id })
    : [];
  const failed = await db
    .update(runs)
    .set({ status: "failed", error: "the run's worker stopped before it finished (the host's time limit for one worker is 15 minutes)", finishedAt: new Date(now), leaseOwner: null, leaseUntil: null })
    .where(or(lapsed, and(eq(runs.status, "queued"), lt(runs.createdAt, new Date(now - NEVER_STARTED_MS)), except)))
    .returning({ id: runs.id });
  for (const r of failed) await reportFailure(db, r.id);
  const waiting = o.dispatch
    ? await db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.status, "queued"), isNull(runs.leaseOwner), lt(runs.createdAt, new Date(now - REDISPATCH_AFTER_MS)), gt(runs.createdAt, new Date(now - NEVER_STARTED_MS)), except))
    : [];
  const ids = [...new Set([...resumed.map((r) => r.id), ...waiting.map((r) => r.id)])];
  for (const id of ids) await o.dispatch!(id).catch((e) => console.error(`could not dispatch run ${id}`, e));
  return { resumed: resumed.length, failed: failed.length, redispatched: ids.length };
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
