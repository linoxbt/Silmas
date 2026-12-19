import { z } from "zod";
import { stringify as toYaml } from "yaml";
import { parseTask } from "@silmas/core";

/** An operation as the suggester sees it. */
export interface SuggestOperation {
  operationId: string;
  method: string;
  pathTemplate: string;
  summary?: string;
}

const Suggested = z.object({
  tasks: z
    .array(
      z.object({
        id: z.string().describe("kebab-case id, unique"),
        title: z.string(),
        prompt: z.string().describe("what a developer would ask a coding assistant to do, in their words; never names endpoints or fields"),
        difficulty: z.enum(["easy", "medium", "hard"]),
        operations: z.array(z.string()).min(1).max(5).describe("operationIds the task needs, in order"),
      }),
    )
    .max(20),
});

export interface ModelSuggestion {
  operation: string;
  operations: string[];
  yaml: string;
}

/**
 * Task suggestions written by a model (spec 6.2): realistic developer requests, including multi-step
 * flows (create then fetch, list then page), aimed at operations no task covers yet. Every suggestion is
 * checked against the operation index and the task schema; anything that fails is dropped. The owner
 * reviews them before committing.
 */
export async function suggestTasksWithModel(
  model: unknown,
  o: {
    operations: SuggestOperation[];
    uncovered: Set<string>;
    existingIds: Set<string>;
    docsExcerpt?: string;
    server?: string;
    limit: number;
    /** tokens the call used, so the caller can bill them */
    onUsage?: (u: { inputTokens: number; outputTokens: number }) => Promise<void> | void;
  },
): Promise<ModelSuggestion[]> {
  const { generateText, Output } = await import("ai");
  const ops = o.operations.slice(0, 120);
  const prompt = [
    "Operations (operationId: METHOD path — summary):",
    ...ops.map((op) => `${op.operationId}: ${op.method} ${op.pathTemplate}${op.summary ? ` — ${op.summary}` : ""}${o.uncovered.has(op.operationId) ? "  [no task yet]" : ""}`),
    o.docsExcerpt ? `\nFrom the docs:\n${o.docsExcerpt.slice(0, 6000)}` : "",
    `\nWrite up to ${o.limit} tasks. Prefer operations marked [no task yet]. Include some multi-step tasks where a real integration chains calls. Do not reuse these ids: ${[...o.existingIds].join(", ") || "none"}.`,
  ].join("\n");
  const res = (await generateText({
    model: model as any,
    system:
      "You write evaluation tasks for an API. Each task is a request a developer would give an AI coding assistant. The prompt must describe the goal, never the endpoint, field names or HTTP method, so the task tests whether the docs teach them. Mention that the API key is in API_KEY.",
    prompt,
    output: Output.object({ schema: Suggested }),
  } as any)) as unknown as { output: z.infer<typeof Suggested>; totalUsage?: { inputTokens?: number; outputTokens?: number }; usage?: { inputTokens?: number; outputTokens?: number } };
  const u = res.totalUsage ?? res.usage ?? {};
  await o.onUsage?.({ inputTokens: u.inputTokens ?? 0, outputTokens: u.outputTokens ?? 0 });

  const known = new Map(ops.map((op) => [op.operationId, op]));
  const out: ModelSuggestion[] = [];
  const ids = new Set(o.existingIds);
  for (const t of res.output?.tasks ?? []) {
    const id = t.id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id || ids.has(id) || !t.operations.every((op) => known.has(op))) continue;
    const spec = {
      id,
      title: t.title,
      prompt: t.prompt,
      tags: ["suggested", ...(t.operations.length > 1 ? ["multi-step"] : [])],
      difficulty: t.difficulty,
      expect: { steps: t.operations.map((operation) => ({ operation })), max_requests: Math.max(4, t.operations.length * 3) },
    };
    const yaml = toYaml(spec);
    try {
      parseTask(yaml);
    } catch {
      continue;
    }
    ids.add(id);
    out.push({ operation: t.operations[0]!, operations: t.operations, yaml });
    if (out.length >= o.limit) break;
  }
  return out;
}
