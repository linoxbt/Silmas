import { describe, expect, it } from "vitest";
import { loadProjectDir, MemoryBlobStore, type ProfileConfig } from "@silmas/core";
import { buildSnapshot, HashingEmbedder } from "@silmas/ingest";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import type { CodeAgent } from "@silmas/agents";
import { runCodeTrial, startLocalExecution } from "../src";

const profile: ProfileConfig = { id: "ref-code", model: "reference/alpha", mode: "code", retrieval: "docs-only", max_tool_steps: 20 };

async function setup(root: string) {
  const project = await loadProjectDir(root);
  const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore() });
  const exec = await startLocalExecution(snapshot, { credentialEnv: "ACME_API_KEY" });
  return { project, snapshot, exec };
}

const fixed = (code: string): CodeAgent => ({ write: async () => ({ code, usage: { inputTokens: 0, outputTokens: 0 }, transcript: [] }) });

describe("phase 9: Code mode through the recorder", () => {
  it("generated programs reach the API only via the HTTPS-intercepting recorder and pass", async () => {
    const { project, snapshot, exec } = await setup(GOLDEN_ROOT);
    try {
      const tasks = project.tasks.filter((t) => ["charge-customer", "charge-then-refund", "auth-smoke"].includes(t.id));
      for (const task of tasks) {
        const r = await runCodeTrial({ task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target, embedder: new HashingEmbedder() });
        expect(r.classification.verdict, `${task.id}: ${r.classification.primaryCause}\n${r.transcript.at(-1)?.content}`).toBe("PASS");
        expect(r.exchanges.length).toBeGreaterThan(0);
        expect(r.exchanges[0]!.exchange.request.url).toMatch(/^https:\/\//);
      }
    } finally {
      await exec.close();
    }
  }, 60_000);

  it("a regressed doc gives a CONTRACT_VIOLATION in Code mode too", async () => {
    const { project, snapshot, exec } = await setup(await materializeGolden("outdated-endpoint"));
    try {
      const task = project.tasks.find((t) => t.id === "refund-charge")!;
      const r = await runCodeTrial({ task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target });
      expect(r.classification.verdict).toBe("CONTRACT_VIOLATION");
    } finally {
      await exec.close();
    }
  }, 60_000);

  it("crashes are RUNTIME_ERROR and proxy bypass is ENV_ERROR (A2)", async () => {
    const { project, snapshot, exec } = await setup(GOLDEN_ROOT);
    try {
      const task = project.tasks[0]!;
      const crash = await runCodeTrial({ task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target, agent: fixed("const x = undefined; x.boom();\n") });
      expect(crash.classification.verdict).toBe("RUNTIME_ERROR");
      expect(crash.classification.signature).toMatch(/type_error/);
      const bypass = await runCodeTrial({
        task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target,
        agent: fixed(`import https from "node:https";\nawait new Promise((res, rej) => https.get("https://api.acme.test/v1/customers", { agent: false }, res).on("error", rej));\n`),
      });
      expect(bypass.classification.verdict).toBe("ENV_ERROR");
      expect(bypass.classification.envErrorCause).toBe("proxy_bypass");
      const leak = await runCodeTrial({ task, profile, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target, agent: fixed(`if (process.env.DATABASE_URL || process.env.SILMAS_MASTER_KEY) throw new Error("leak");\n`) });
      expect(leak.classification.verdict).toBe("DISCOVERY_FAILURE");
    } finally {
      await exec.close();
    }
  }, 60_000);

  it("Agent mode feeds the failure back and the revised program passes", async () => {
    const { project, snapshot, exec } = await setup(GOLDEN_ROOT);
    try {
      const task = project.tasks.find((t) => t.id === "auth-smoke")!;
      const { ReferenceCodeAgent } = await import("@silmas/agents");
      const ref = new ReferenceCodeAgent();
      let seen = "";
      const agent: CodeAgent = {
        write: async () => ({ code: "throw new Error('first try: wrong field');\n", usage: { inputTokens: 1, outputTokens: 1 }, transcript: [] }),
        revise: async (input, prior) => {
          seen = prior.stderr;
          return ref.write(input);
        },
      };
      const r = await runCodeTrial({ task, profile: { ...profile, mode: "agent" }, repeat: 0, snapshot, recorder: exec.recorder, target: exec.target, agent });
      expect(seen).toMatch(/first try/);
      expect(r.classification.verdict).toBe("PASS");
      expect(r.transcript.filter((t) => t.tool === "sandbox")).toHaveLength(2);
    } finally {
      await exec.close();
    }
  }, 60_000);
});
