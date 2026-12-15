import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { loadProjectDir, MemoryBlobStore } from "@silmas/core";
import { buildSnapshot, HashingEmbedder } from "@silmas/ingest";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { AiSdkPlanAgent, DocsToolset, REQUEST_PLAN_JSON_SCHEMA } from "@silmas/agents";

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 50, text: 50, reasoning: 0 },
};
const finish = (unified: "stop" | "tool-calls") => ({ unified, raw: unified });

describe("AI SDK plan agent", () => {
  it("calls the docs tools, logs retrieval, and returns a schema-valid plan", async () => {
    const root = GOLDEN_ROOT;
    const project = await loadProjectDir(root);
    const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore() });
    const docs = new DocsToolset(snapshot, "docs-only", new HashingEmbedder());
    const plan = {
      status: "ready",
      blocked_reason: null,
      steps: [
        {
          method: "GET",
          url: "https://api.acme.example/v1/customers",
          headers: [{ name: "Authorization", value: "Bearer ${ACME_API_KEY}" }],
          query: [{ name: "limit", value: "25" }],
          body: null,
        },
      ],
      notes: "",
    };
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: "tool-call", toolCallId: "c1", toolName: "search_docs", input: JSON.stringify({ query: "list customers" }) }],
          finishReason: finish("tool-calls"),
          usage,
          warnings: [],
        },
        { content: [{ type: "text", text: JSON.stringify(plan) }], finishReason: finish("stop"), usage, warnings: [] },
      ] as any,
    });
    const agent = new AiSdkPlanAgent(() => model);
    const task = project.tasks.find((t) => t.id === "list-customers-first-page")!;
    const res = await agent.plan({ task, model: "anthropic/mock", docs, envVars: ["ACME_API_KEY"], maxToolSteps: 5, timeoutMs: 10_000, seed: "x" });

    expect(res.plan).toEqual(plan);
    expect(docs.log.some((e) => e.tool === "search_docs")).toBe(true);
    expect(res.transcript.some((t) => t.tool === "search_docs")).toBe(true);
    expect(res.usage.inputTokens).toBe(200);
    // the structured-output schema handed to the provider is strict (A1)
    const call = model.doGenerateCalls[0] as any;
    expect(call.tools.map((t: any) => t.name).sort()).toEqual(["read_page", "search_docs"]);
    expect(call.responseFormat?.type).toBe("json");
  });

  it("the plan JSON schema closes every object and requires every property (A1)", () => {
    const walk = (s: any): void => {
      if (s && typeof s === "object") {
        if (s.type === "object") {
          expect(s.additionalProperties).toBe(false);
          expect([...(s.required ?? [])].sort()).toEqual(Object.keys(s.properties ?? {}).sort());
        }
        for (const v of Object.values(s)) walk(v);
      }
    };
    walk(REQUEST_PLAN_JSON_SCHEMA);
  });
});
