import { describe, expect, it } from "vitest";
import { MockLanguageModelV4 } from "ai/test";
import { parseTask } from "@silmas/core";
import { suggestTasksWithModel } from "../src";

const reply = (tasks: unknown) =>
  new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: JSON.stringify({ tasks }) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    } as any,
  });

const operations = [
  { operationId: "createCustomer", method: "post", pathTemplate: "/customers" },
  { operationId: "getCustomer", method: "get", pathTemplate: "/customers/{id}" },
];

describe("model-written task suggestions (M7)", () => {
  it("keeps valid multi-step tasks and drops ones naming unknown operations or taken ids", async () => {
    const model = reply([
      { id: "Onboard Customer", title: "Onboard", prompt: "Add Ada as a customer and show her record. The API key is in API_KEY.", difficulty: "medium", operations: ["createCustomer", "getCustomer"] },
      { id: "delete-it", title: "Delete", prompt: "Remove a customer.", difficulty: "easy", operations: ["deleteCustomer"] },
      { id: "taken", title: "Again", prompt: "Create one.", difficulty: "easy", operations: ["createCustomer"] },
    ]);
    const out = await suggestTasksWithModel(model, { operations, uncovered: new Set(["getCustomer"]), existingIds: new Set(["taken"]), limit: 5 });
    expect(out).toHaveLength(1);
    const task = parseTask(out[0]!.yaml);
    expect(task.id).toBe("onboard-customer");
    expect(task.expect.steps.map((s) => s.operation)).toEqual(["createCustomer", "getCustomer"]);
    expect(task.tags).toContain("multi-step");
    expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("getCustomer: get /customers/{id}  [no task yet]");
  });
});
