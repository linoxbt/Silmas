import { afterAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { loadProjectDir, MemoryBlobStore, type ProfileConfig } from "@silmas/core";
import { buildSnapshot, HashingEmbedder } from "@silmas/ingest";
import { GOLDEN_ROOT, listDefects, materializeGolden } from "@silmas/golden-api";
import { runPlanTrial, startLocalExecution, type LocalExecution, type TrialResult } from "../src";

const alpha: ProfileConfig = { id: "ref-alpha", model: "reference/alpha", mode: "plan", retrieval: "docs-only", max_tool_steps: 20 };
const beta: ProfileConfig = { ...alpha, id: "ref-beta", model: "reference/beta" };
const open: LocalExecution[] = [];
afterAll(async () => {
  for (const e of open) await e.close();
});

async function runSuite(defect: string | undefined, profiles: ProfileConfig[]) {
  const root = defect ? await materializeGolden(defect) : GOLDEN_ROOT;
  const project = await loadProjectDir(root);
  const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore() });
  const exec = await startLocalExecution(snapshot, { credentialEnv: "ACME_API_KEY" });
  open.push(exec);
  const results: TrialResult[] = [];
  for (const task of project.tasks)
    for (const profile of profiles)
      results.push(await runPlanTrial({ task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target, embedder: new HashingEmbedder() }));
  return results;
}

describe("phase 4: Plan-mode trials on the golden API", () => {
  it("passes at least 90% of trials on the correct docs", async () => {
    const results = await runSuite(undefined, [alpha, beta]);
    const failed = results.filter((r) => r.classification.verdict !== "PASS");
    const rate = 1 - failed.length / results.length;
    if (failed.length) console.log(failed.map((r) => `${r.taskId}/${r.profileId}: ${r.classification.verdict} ${r.classification.primaryCause}\n` + (process.env.SILMAS_DEBUG ? r.exchanges.map((x: any) => `   ${x.exchange.request.method} ${x.exchange.request.url} ${x.exchange.request.body ?? ""} -> ${x.exchange.response?.status} ${JSON.stringify(x.responseBody ?? "").slice(0, 100)}`).join("\n") : "")).join("\n"));
    expect(rate).toBeGreaterThanOrEqual(0.9);
    // every trial logged its docs reads
    expect(results.every((r) => r.retrieval.length > 0)).toBe(true);
  });

  for (const defect of listDefects()) {
    it(`seeded defect ${defect} produces the expected verdict class`, async () => {
      const expected = parse(await readFile(join(GOLDEN_ROOT, "defects", defect, "expected.yaml"), "utf8"));
      const results = await runSuite(defect, [alpha]);
      for (const taskId of expected.regressed_tasks as string[]) {
        const r = results.find((x) => x.taskId === taskId)!;
        expect(r.classification.verdict, `${taskId}: ${r.classification.primaryCause}`).toBe(expected.verdict);
        if (expected.violation) {
          const want = [expected.violation].flat();
          expect(r.classification.signature!.split("|")[2], taskId).toBeOneOf(want);
        }
      }
    });
  }
});
