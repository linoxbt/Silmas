import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { loadProjectDir, MemoryBlobStore, type ProfileConfig } from "@silmas/core";
import { buildSnapshot, diffDocs, HashingEmbedder } from "@silmas/ingest";
import { GOLDEN_ROOT, listDefects, materializeGolden } from "@silmas/golden-api";
import { attributeFailure, clusterFindings, compareRuns, HeuristicExplainer, renderCheckRun, type Attribution, type TrialOutcome } from "@silmas/analysis";
import { evidenceFromTrial, runPlanTrial, startLocalExecution, type TrialResult } from "../src";

const profiles: ProfileConfig[] = [
  { id: "ref-alpha", model: "reference/alpha", mode: "plan", retrieval: "docs-only", max_tool_steps: 20 },
  { id: "ref-beta", model: "reference/beta", mode: "plan", retrieval: "docs-only", max_tool_steps: 20 },
];

async function run(root: string, repeats: number) {
  const project = await loadProjectDir(root);
  const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore() });
  const exec = await startLocalExecution(snapshot, { credentialEnv: "ACME_API_KEY" });
  const results: { r: TrialResult; model: string }[] = [];
  try {
    for (const task of project.tasks)
      for (const p of profiles)
        for (let repeat = 0; repeat < repeats; repeat++)
          results.push({ r: await runPlanTrial({ task, profile: p, repeat, snapshot, recorder: exec.recorder, target: exec.target, embedder: new HashingEmbedder() }), model: p.model });
  } finally {
    await exec.close();
  }
  return { project, snapshot, results };
}
const outcomes = (rs: { r: TrialResult; model: string }[]): TrialOutcome[] =>
  rs.map(({ r, model }) => ({ taskId: r.taskId, model, verdict: r.classification.verdict, signature: r.classification.signature }));

describe("phase 6: attribution on the golden suite", () => {
  it("attributes each seeded defect to its passage, with a verified quote", async () => {
    const base = await run(GOLDEN_ROOT, 3);
    const embedder = new HashingEmbedder();
    for (const defect of listDefects()) {
      const expected = parse(await readFile(join(GOLDEN_ROOT, "defects", defect, "expected.yaml"), "utf8"));
      const head = await run(await materializeGolden(defect), 2);
      const cmp = compareRuns(outcomes(head.results), outcomes(base.results));
      const gating = new Set(cmp.tasks.filter((t) => t.status === "gating").map((t) => t.taskId));
      const diff = diffDocs(base.snapshot, head.snapshot);
      const changed = new Set([...diff.added, ...diff.modified]);
      const attributions: Attribution[] = [];
      for (const { r, model } of head.results) {
        if (!gating.has(r.taskId)) continue;
        const ev = evidenceFromTrial(r, head.project.tasks.find((t) => t.id === r.taskId)!, model);
        if (!ev) continue;
        attributions.push(
          await attributeFailure({ evidence: ev, chunks: head.snapshot.chunks, index: head.snapshot.index, changedChunkIds: changed, explainer: new HeuristicExplainer(), embedder, embeddings: head.snapshot.embeddings }),
        );
      }
      const totals = new Map<string, Map<string, number>>();
      for (const t of cmp.tasks) totals.set(t.taskId, new Map(t.perModel.map((m) => [m.model, m.head.n])));
      const clusters = clusterFindings(attributions, totals, (sig, task) => (cmp.tasks.find((t) => t.taskId === task)?.signatures.find((s) => s.signature === sig)?.docsAttributed ? "docs" : "model"));
      if (process.env.SILMAS_DEBUG) console.log(defect, JSON.stringify(clusters.map((c) => [c.signature, c.taskIds, c.attribution?.chunk?.filePath, c.attribution?.candidates.slice(0, 3).map((x) => [head.snapshot.chunks.find((k) => k.id === x.chunkId)?.title, x.score, x.parts])])));
      const top = clusters[0]!;
      const a = top.attribution!;
      expect(a, defect).toBeTruthy();
      expect(top.scope, defect).toBe("docs");
      expect(a.chunk!.filePath, defect).toBe(expected.passage.file);
      expect(a.chunk!.headingPath.at(-1), defect).toBe(expected.passage.heading);
      expect(a.explanation!.quote, defect).toContain(expected.passage.quote_contains);
      expect(head.snapshot.chunks.find((c) => c.id === a.chunk!.id)!.text).toContain(a.explanation!.quote);
      if (process.env.SILMAS_DEBUG && defect === "renamed-field-in-prose")
        console.log(renderCheckRun({ runId: "run_x", comparison: cmp, findings: clusters, repeats: 2, reusedTasks: [] }).summary);
    }
  }, 240_000);
});
