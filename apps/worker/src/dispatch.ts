import { and, eq, inArray, runs, type Db } from "@silmas/db";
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
