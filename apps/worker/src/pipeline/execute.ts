import { and, eq, runs, runStages } from "@silmas/db";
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
 * Move a run through the seven stages. Each stage's output is written to run_stages before the next
 * stage starts, so a re-invocation after a crash skips completed stages and resumes (spec 5).
 */
export async function executeRun(runId: string, deps: PipelineDeps, handlers: StageHandlers) {
  const { db } = deps;
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.status === "completed" || run.status === "cancelled") return run;

  await db.update(runs).set({ status: "running", error: null }).where(eq(runs.id, runId));
  const done = await db.select().from(runStages).where(eq(runStages.runId, runId));
  const outputs: StageContext["outputs"] = {};
  for (const s of done) if (s.status === "completed") outputs[s.stage as Stage] = s.output ?? {};

  for (const stage of STAGES) {
    if (outputs[stage]) continue;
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
      const fresh = (await db.query.runs.findFirst({ where: eq(runs.id, runId) }))!;
      const output = await handlers[stage]({ ...deps, run: fresh, outputs });
      outputs[stage] = output;
      await db
        .update(runStages)
        .set({ status: "completed", output, finishedAt: new Date() })
        .where(and(eq(runStages.runId, runId), eq(runStages.stage, stage)));
      deps.log?.(`stage ${stage} completed`, { runId });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .update(runStages)
        .set({ status: "failed", error: message, finishedAt: new Date() })
        .where(and(eq(runStages.runId, runId), eq(runStages.stage, stage)));
      await db.update(runs).set({ status: "failed", error: `${stage}: ${message}`, finishedAt: new Date() }).where(eq(runs.id, runId));
      throw err;
    }
  }
  const [final] = await db
    .update(runs)
    .set({ status: "completed", stage: null, finishedAt: new Date() })
    .where(eq(runs.id, runId))
    .returning();
  return final!;
}

/** Placeholder handlers: every stage completes with an empty output (Phase 0 exit criterion). */
export const emptyHandlers: StageHandlers = handlersFrom((s) => async () => ({ stage: s, empty: true }));
