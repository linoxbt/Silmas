import type { TaskSpec } from "@silmas/core";
import { cosine, type Embedder } from "@silmas/ingest";

export type SelectionReason =
  | { kind: "read_changed_chunk"; chunkIds: string[] }
  | { kind: "operation_changed"; operationIds: string[] }
  | { kind: "near_added_chunk"; chunkId: string; similarity: number }
  | { kind: "always_run" }
  | { kind: "no_baseline" }
  | { kind: "task_changed" }
  | { kind: "full_run" };

export interface SelectionInput {
  tasks: TaskSpec[];
  /** chunk IDs each task's baseline trials read (from retrieval logs); missing = task has no baseline */
  baselineReads: Map<string, Set<string>>;
  /** base chunk IDs modified or removed in this PR (DocsDiff.changedBaseChunkIds) */
  changedChunkIds: string[];
  /** added chunks (ID and text) */
  addedChunks: { id: string; text: string }[];
  /** operation IDs oasdiff reports as changed */
  changedOperationIds: string[];
  /** task hashes in the baseline, to detect edited tasks */
  baselineTaskHashes?: Map<string, string>;
  taskHash?: (t: TaskSpec) => string;
  embedder?: Embedder;
  /** top-k tasks per added chunk (6.8) */
  topK?: number;
  minSimilarity?: number;
  /** run everything (merge to default branch, nightly) */
  full?: boolean;
}

export interface Selection {
  selected: { taskId: string; reasons: SelectionReason[] }[];
  /** not selected: the report reuses their baseline results, clearly labelled */
  reused: string[];
}

/** The operations a task touches: the ones its expectations name. */
export const taskOperations = (t: TaskSpec) => new Set(t.expect.steps.map((s) => s.operation));

/** Impacted-task selection (spec 6.8): test-impact analysis for documentation. */
export async function selectImpactedTasks(input: SelectionInput): Promise<Selection> {
  const reasons = new Map<string, SelectionReason[]>();
  const add = (id: string, r: SelectionReason) => {
    if (!reasons.has(id)) reasons.set(id, []);
    reasons.get(id)!.push(r);
  };
  const changed = new Set(input.changedChunkIds);
  const ops = new Set(input.changedOperationIds);

  for (const t of input.tasks) {
    if (input.full) add(t.id, { kind: "full_run" });
    if (t.always_run) add(t.id, { kind: "always_run" });
    const reads = input.baselineReads.get(t.id);
    if (!reads) add(t.id, { kind: "no_baseline" });
    else {
      const hit = [...reads].filter((c) => changed.has(c));
      if (hit.length) add(t.id, { kind: "read_changed_chunk", chunkIds: hit.sort() });
    }
    const touched = [...taskOperations(t)].filter((o) => ops.has(o));
    if (touched.length) add(t.id, { kind: "operation_changed", operationIds: touched.sort() });
    if (input.baselineTaskHashes && input.taskHash) {
      const prev = input.baselineTaskHashes.get(t.id);
      if (prev && prev !== input.taskHash(t)) add(t.id, { kind: "task_changed" });
    }
  }

  // tasks whose prompts are semantically close to new text, which can attract agents
  if (input.addedChunks.length && input.embedder && input.tasks.length) {
    const k = input.topK ?? 3;
    const min = input.minSimilarity ?? 0.15;
    const [taskVecs, chunkVecs] = await Promise.all([
      input.embedder.embed(input.tasks.map((t) => `${t.title}\n${t.prompt}`)),
      input.embedder.embed(input.addedChunks.map((c) => c.text)),
    ]);
    input.addedChunks.forEach((c, ci) => {
      input.tasks
        .map((t, ti) => ({ t, s: cosine(taskVecs[ti]!, chunkVecs[ci]!) }))
        .filter((x) => x.s >= min)
        .sort((a, b) => b.s - a.s)
        .slice(0, k)
        .forEach((x) => add(x.t.id, { kind: "near_added_chunk", chunkId: c.id, similarity: Math.round(x.s * 1000) / 1000 }));
    });
  }

  const selected = input.tasks.filter((t) => reasons.has(t.id)).map((t) => ({ taskId: t.id, reasons: reasons.get(t.id)! }));
  return { selected, reused: input.tasks.filter((t) => !reasons.has(t.id)).map((t) => t.id) };
}
