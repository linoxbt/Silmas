import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import type { Chunk, OperationIndex } from "@silmas/ingest";
import { AiSdkExplainer, annotationBatches, attributeFailure, FallbackExplainer, type Explainer, type Explanation, type FailureEvidence } from "../src";

const chunk = (id: string, text: string, filePath = "docs/guides/customers.md"): Chunk =>
  ({ id, contentHash: `h_${id}`, headingPath: ["Customers", "Create a customer"], title: "Customers > Create a customer", filePath, lineStart: 5, lineEnd: 9, tokens: 20, text }) as Chunk;
const chunks = [
  chunk("chk_a", "## Create a customer\n\nCreate a customer by sending their name and email to /v1/customers."),
  chunk("chk_b", "## Delete a customer\n\n`DELETE /v1/customers/{customer_id}` deletes a customer."),
];
const index = { operations: [] } as unknown as OperationIndex;
const evidence: FailureEvidence = {
  trialId: "tri_1", taskId: "create-customer", taskPrompt: "create a customer", model: "a/x", verdict: "CONTRACT_VIOLATION",
  signature: "CONTRACT_VIOLATION|createCustomer|unknown_param|/body/name",
  request: { method: "POST", url: "https://api.acme.example/v1/customers", body: '{"name":"Ada"}' },
  violations: [{ type: "unknown_param", pointer: "/body/name", detail: "" }, { type: "missing_required", pointer: "/body/customer_name", detail: "" }],
  retrieval: [{ seq: 0, tool: "read_page", chunkIds: ["chk_a"] }],
};
const good: Explanation = { chunk_id: "chk_a", quote: "sending their name and email", interpretation: "i", why_wrong: "w", category: "incorrect", suggested_fix: "f", confidence: 0.9 };

const scripted = (...answers: Explanation[]): Explainer & { calls: number; reasons: (string | undefined)[] } => ({
  id: "test", calls: 0, reasons: [],
  async explain(input) {
    this.reasons.push(input.retryReason);
    return answers[this.calls++]!;
  },
});

describe("attribution verify step (6.6 step 4)", () => {
  it("ranks the chunk the agent read that names the token first", async () => {
    const a = await attributeFailure({ evidence, chunks, index, changedChunkIds: new Set(["chk_a"]), explainer: scripted(good) });
    expect(a.candidates[0]!.chunkId).toBe("chk_a");
    expect(a.candidates[0]!.parts).toMatchObject({ read: 1, lexical: 1, changed: 1 });
    expect(a.explanation).toEqual(good);
    expect(a.quoteLine).toBe(7);
  });
  it("rejects a quote that is not an exact substring, retries once with the reason", async () => {
    const ex = scripted({ ...good, quote: "send the name" }, good);
    const a = await attributeFailure({ evidence, chunks, index, changedChunkIds: new Set(), explainer: ex });
    expect(a.attempts).toBe(2);
    expect(ex.reasons[1]).toMatch(/not an exact substring/);
    expect(a.explanation?.quote).toBe(good.quote);
  });
  it("marks the finding unattributed after two failures", async () => {
    const a = await attributeFailure({ evidence, chunks, index, changedChunkIds: new Set(), explainer: scripted({ ...good, chunk_id: "chk_zzz" }, { ...good, quote: "nope" }) });
    expect(a.explanation).toBeNull();
    expect(a.chunk).toBeNull();
    expect(a.rejected).toHaveLength(2);
  });
  it("the AI SDK explainer returns structured output that passes verification", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: "text", text: JSON.stringify(good) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      } as any,
    });
    const explainer = new AiSdkExplainer("anthropic/mock", model);
    const a = await attributeFailure({ evidence, chunks, index, changedChunkIds: new Set(), explainer });
    expect(a.explanation).toEqual(good);
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("chk_a");
    // tokens are counted so the run is billed for them (B15), also through the fallback wrapper
    expect(explainer.usage).toEqual({ inputTokens: 1, outputTokens: 1 });
    expect(new FallbackExplainer(explainer).usage).toBe(explainer.usage);
  });
  it("annotations go in batches of 50", () => {
    const xs = Array.from({ length: 120 }, (_, i) => ({ path: "a.md", start_line: i, end_line: i, annotation_level: "warning" as const, title: "t", message: "m" }));
    expect(annotationBatches(xs).map((b) => b.length)).toEqual([50, 50, 20]);
  });
});

describe("explainer fallback (M3)", () => {
  it("answers with the heuristic when the model call fails, and stops calling after two failures", async () => {
    let calls = 0;
    const broken = { id: "anthropic/x", explain: async () => (calls++, Promise.reject(new Error("402 credits"))) };
    const fb = new FallbackExplainer(broken as never);
    for (let i = 0; i < 3; i++) {
      const a = await attributeFailure({ evidence, chunks, index, changedChunkIds: new Set(), explainer: fb });
      expect(a.rejected.length + (a.explanation ? 1 : 0)).toBeGreaterThan(0);
    }
    expect(calls).toBe(2);
    expect(fb.id).toBe("anthropic/x");
  });
});
