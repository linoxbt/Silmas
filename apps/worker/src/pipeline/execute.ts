import { and, eq, inArray, isNull, lt, or, runs, runStages, sql, type Db } from "@silmas/db";
export { cancelRun, retryRun } from "@silmas/db";
import { STAGES, newId, type RunKind, type RunTrigger, type Stage } from "@silmas/core";

import { handlersFrom, type PipelineDeps, type StageHandlers, type StageContext } from "./context";

export interface CreateRunInput {
  orgId: string;
  projectId: string;
  trigger: RunTrigger;
  kind: RunKind;
  repeats: number;
  ref?: string;
  headSha?: string;
  baseSha?: string;
  prNumber?: number;
}

export async function createRun(deps: PipelineDeps, input: CreateRunInput) {
  const [row] = await deps.db
    .insert(runs)
    .values({ id: newId("run"), status: "queued", ...input })
    .returning();
  return row!;
}

/**
 * Thrown by a stage that ran out of time on this worker but can carry on in a fresh one (the trials
 * stage on a host with a time limit). The run goes back to "queued" and is handed on.
 */
export class ContinueLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContinueLater";
  }
}

/** A run may be handed to a fresh worker this many times before it reports what it has. */
export const MAX_CONTINUATIONS = 6;
const LEASE_MS = 2 * 60_000;
const HEARTBEAT_MS = 30_000;

/**
 * Take the run for this worker. Succeeds only when the run is queued or running and nobody else
 * holds a live lease, so a duplicated dispatch (a retried webhook, a replayed request, the sweeper
 * racing a slow start) never executes the same run twice at once.
 */
export async function claimRun(db: Db, runId: string, owner: string, now = new Date()) {
  const [row] = await db
    .update(runs)
    .set({ status: "running", error: null, leaseOwner: owner, leaseUntil: new Date(now.getTime() + LEASE_MS), heartbeatAt: now })
    .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"]), or(isNull(runs.leaseUntil), lt(runs.leaseUntil, now), eq(runs.leaseOwner, owner))))
    .returning();
  return row;
}

export interface ExecuteOptions {
  /** identifies this worker invocation in the lease; defaults to a fresh id */
  owner?: string;
}

/**
 * Move a run through the seven stages. Each stage's output is written to run_stages before the next
 * stage starts, so a re-invocation after a crash skips completed stages and resumes (spec 5). The
 * worker holds a lease on the run, renewed by a heartbeat, for as long as it works on it.
 */
export async function executeRun(runId: string, deps: PipelineDeps, handlers: StageHandlers, opts: ExecuteOptions = {}) {
  const { db } = deps;
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.status !== "queued" && run.status !== "running") return run;

  const owner = opts.owner ?? newId("wrk");
  const claimed = await claimRun(db, runId, owner);
  if (!claimed) {
    deps.log?.("run is held by another worker", { runId });
    return (await db.query.runs.findFirst({ where: eq(runs.id, runId) }))!;
  }
  let lost = false;
  const beat = setInterval(() => {
    const now = new Date();
    db.update(runs)
      .set({ heartbeatAt: now, leaseUntil: new Date(now.getTime() + LEASE_MS) })
      .where(and(eq(runs.id, runId), eq(runs.leaseOwner, owner), eq(runs.status, "running")))
      .returning({ id: runs.id })
      .then((r) => {
        if (!r.length) lost = true;
      })
      .catch(() => {});
  }, HEARTBEAT_MS);
  beat.unref?.();
  const release = { leaseOwner: null, leaseUntil: null } as const;

  try {
    const done = await db.select().from(runStages).where(eq(runStages.runId, runId));
    const outputs: StageContext["outputs"] = {};
    for (const s of done) if (s.status === "completed") outputs[s.stage as Stage] = s.output ?? {};

    for (const stage of STAGES) {
      if (outputs[stage]) continue;
      if (lost) {
        const now = await fresh(db, runId);
        if (now.status === "cancelled") return now;
        throw new Error("another worker took over this run");
      }
      const prev = done.find((d) => d.stage === stage);
      const attempt = (prev?.attempt ?? 0) + 1;
      await db
        .insert(runStages)
        .values({ runId, stage, status: "running", attempt })
        .onConflictDoUpdate({
          target: [runStages.runId, runStages.stage],
          set: { status: "running", attempt, error: null, startedAt: new Date(), finishedAt: null },
        });
      await db.update(runs).set({ stage }).where(eq(runs.id, runId));
      deps.log?.(`stage ${stage} started`, { runId, attempt });
      try {
        const current = await fresh(db, runId);
        const output = await handlers[stage]({ ...deps, run: current, outputs, shouldStop: () => lost });
        outputs[stage] = output;
        await db
          .update(runStages)
          .set({ status: "completed", output, finishedAt: new Date() })
          .where(and(eq(runStages.runId, runId), eq(runStages.stage, stage)));
        deps.log?.(`stage ${stage} completed`, { runId });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof ContinueLater) {
          await db
            .update(runStages)
            .set({ status: "interrupted", error: message, finishedAt: new Date() })
            .where(and(eq(runStages.runId, runId), eq(runStages.stage, stage)));
          const [queued] = await db
            .update(runs)
            .set({ status: "queued", continuations: sql`${runs.continuations} + 1`, heartbeatAt: new Date(), ...release })
            .where(and(eq(runs.id, runId), eq(runs.leaseOwner, owner)))
            .returning();
          deps.log?.("run handed to a fresh worker", { runId, stage });
          if (queued && deps.continueRun) await deps.continueRun(runId);
          return queued ?? fresh(db, runId);
        }
        await db
          .update(runStages)
          .set({ status: "failed", error: message, finishedAt: new Date() })
          .where(and(eq(runStages.runId, runId), eq(runStages.stage, stage)));
        const [failed] = await db
          .update(runs)
          .set({ status: "failed", error: `${stage}: ${message}`, finishedAt: new Date(), ...release })
          .where(and(eq(runs.id, runId), eq(runs.status, "running")))
          .returning();
        if (!failed) return fresh(db, runId); // cancelled meanwhile: not a failure
        throw err;
      }
    }
    const [final] = await db
      .update(runs)
      .set({ status: "completed", stage: null, finishedAt: new Date(), ...release })
      .where(and(eq(runs.id, runId), eq(runs.status, "running")))
      .returning();
    return final ?? fresh(db, runId);
  } finally {
    clearInterval(beat);
  }
}

/**
 * Put a failed run back in the queue to resume from the stage that failed (completed stages are
 * kept). Clears the error and finish time so the dashboard shows it running again.
 */
const fresh = async (db: Db, runId: string) => (await db.query.runs.findFirst({ where: eq(runs.id, runId) }))!;

/** Placeholder handlers: every stage completes with an empty output (Phase 0 exit criterion). */
export const emptyHandlers: StageHandlers = handlersFrom((s) => async () => ({ stage: s, empty: true }));
