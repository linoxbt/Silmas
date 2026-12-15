import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { loadProjectDir, MemoryBlobStore, type ProfileConfig } from "@silmas/core";
import { buildSnapshot, HashingEmbedder } from "@silmas/ingest";
import { GOLDEN_ROOT, listDefects, materializeGolden } from "@silmas/golden-api";
import { compareRuns, type TrialOutcome } from "@silmas/analysis";
import { runPlanTrial, startLocalExecution } from "../src";

const profiles: ProfileConfig[] = [
  { id: "ref-alpha", model: "reference/alpha", mode: "plan", retrieval: "docs-only", max_tool_steps: 20 },
  { id: "ref-beta", model: "reference/beta", mode: "plan", retrieval: "docs-only", max_tool_steps: 20 },
];

async function outcomes(root: string, repeats: number, only?: Set<string>): Promise<TrialOutcome[]> {
  const project = await loadProjectDir(root);
  const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore() });
  const exec = await startLocalExecution(snapshot, { credentialEnv: "ACME_API_KEY" });
  const out: TrialOutcome[] = [];
  try {
    for (const task of project.tasks.filter((t) => !only || only.has(t.id)))
      for (const profile of profiles)
        for (let repeat = 0; repeat < repeats; repeat++) {
          const r = await runPlanTrial({ task, profile, repeat, snapshot, recorder: exec.recorder, target: exec.target, embedder: new HashingEmbedder() });
          out.push({ taskId: task.id, model: profile.model, verdict: r.classification.verdict, signature: r.classification.signature ?? null });
        }
  } finally {
    await exec.close();
  }
  return out;
}

describe("phase 5: regression engine on the golden suite", () => {
  it("each seeded defect gates exactly its regressed tasks as documentation-attributed", async () => {
    const baseline = await outcomes(GOLDEN_ROOT, 3);
    const clean = compareRuns(await outcomes(GOLDEN_ROOT, 2), baseline);
    expect(clean.conclusion).toBe("success");
    for (const defect of listDefects()) {
      const expected = parse(await readFile(join(GOLDEN_ROOT, "defects", defect, "expected.yaml"), "utf8"));
      const run = compareRuns(await outcomes(await materializeGolden(defect), 2), baseline);
      const gating = run.tasks.filter((t) => t.status === "gating").map((t) => t.taskId).sort();
      if (process.env.SILMAS_DEBUG) console.log(defect, JSON.stringify(run.tasks.filter((t) => t.status !== "unchanged").map((t) => [t.taskId, t.status, t.signatures.map((s) => [s.signature, s.perModel])])));
      if (expected.affects_all) expect(gating, defect).toEqual(run.tasks.map((t) => t.taskId).sort());
      else expect(gating, defect).toEqual([...expected.regressed_tasks].sort());
      expect(run.tasks.filter((t) => t.status === "gating").every((t) => t.scope === "docs"), defect).toBe(true);
      expect(run.conclusion, defect).toBe("failure");
    }
  }, 180_000);
});
