import type { TaskSpec } from "@silmas/core";
import type { FailureEvidence } from "@silmas/analysis";
import type { TrialResult } from "./trial";

/** Turn a failing trial into attribution evidence (spec 6.6 step 1). Returns null for PASS and ENV_ERROR. */
export function evidenceFromTrial(r: TrialResult, task: TaskSpec, model: string): FailureEvidence | null {
  const c = r.classification;
  if (!c.signature || c.verdict === "PASS" || c.verdict === "ENV_ERROR") return null;
  const [, sigOp, kind] = c.signature.split("|");
  // the failing request: the first exchange carrying a violation of the signature's kind, else the last one
  const idx = r.exchanges.findIndex((x) => x.validation.violations.some((v) => v.type === kind));
  const failing = idx >= 0 ? r.exchanges[idx] : c.verdict === "SEMANTIC_FAILURE" || c.verdict === "DISCOVERY_FAILURE" ? undefined : r.exchanges.at(-1);
  const stepOps = task.expect.steps.map((s) => s.operation);
  const expectedOperationId =
    sigOp && sigOp !== "-" ? sigOp : idx >= 0 ? stepOps[Math.min(idx, stepOps.length - 1)] : stepOps[0];
  return {
    trialId: r.trialId,
    taskId: r.taskId,
    taskPrompt: task.prompt,
    model,
    verdict: c.verdict,
    signature: c.signature,
    request: failing
      ? { method: failing.exchange.request.method, url: failing.exchange.request.url, body: failing.exchange.request.body ?? null }
      : undefined,
    violations: (failing?.validation.violations ?? c.violations).map((v) => ({ type: v.type, pointer: v.pointer, detail: v.detail })),
    retrieval: r.retrieval.map((e) => ({ seq: e.seq, tool: e.tool, chunkIds: e.chunkIds })),
    expectedOperationId,
  };
}
