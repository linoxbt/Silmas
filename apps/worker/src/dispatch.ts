import { and, eq, inArray, lt, not, runs, type Db } from "@silmas/db";
import { executeRun } from "./pipeline/execute";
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

/** Runs one queued run with the production services. Setup errors fail the run instead of stranding it. */
export async function executeQueuedRun(runId: string) {
  const deps = await productionDeps();
  let handlers;
  try {
    await installGitHubIntegration(deps.db);
    await failAbandonedRuns(deps.db, runId);
    handlers = await productionHandlers(deps);
  } catch (e) {
    await failRunSetup(deps.db, runId, e);
    await reportFailure(deps.db, runId);
    throw e;
  }
  try {
    return await executeRun(runId, deps, handlers);
  } catch (e) {
    await reportFailure(deps.db, runId);
    throw e;
  }
}

/**
 * Runs the host stopped mid-way (Netlify ends background functions after 15 minutes) would otherwise
 * read "running" forever, on the dashboard and on GitHub. Any still unfinished 20 minutes after it
 * was created is marked failed and reported, whenever the next run starts.
 */
export async function failAbandonedRuns(db: Db, exceptRunId?: string, now = Date.now()) {
  const cutoff = new Date(now - 20 * 60_000);
  const stale = await db
    .update(runs)
    .set({ status: "failed", error: "the run was stopped before it finished (the host's time limit for one run is 15 minutes)", finishedAt: new Date(now) })
    .where(and(inArray(runs.status, ["queued", "running"]), lt(runs.createdAt, cutoff), exceptRunId ? not(eq(runs.id, exceptRunId)) : undefined))
    .returning({ id: runs.id });
  for (const r of stale) await reportFailure(db, r.id);
  return stale.length;
}

/** Tell GitHub (and any other hook) that the run failed; reporting problems never hide the run's own error. */
async function reportFailure(db: Db, runId: string) {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (!run || run.status !== "failed" || !runtimeHooks.onFailed) return;
  try {
    await runtimeHooks.onFailed(run, run.error ?? "unknown error");
  } catch (e) {
    console.error(`could not report failed run ${runId}`, e);
  }
}
