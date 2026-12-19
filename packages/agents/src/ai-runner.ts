import { generateText, Output, stepCountIs, tool } from "ai";
import { z } from "zod";
import { planUserPrompt, PLAN_SYSTEM_PROMPT } from "./prompts";
import { RequestPlanSchema } from "./plan-schema";
import { resolveModel } from "./models";

/** Output budget per model call while planning. */
export const PLAN_MAX_OUTPUT_TOKENS = 8192;
import type { DocsToolset } from "./docs-tools";
import type { PlanAgent, PlanAgentInput, PlanAgentResult, TranscriptEntry } from "./types";

/**
 * Plan mode through the Vercel AI SDK (spec 6.3): one tool definition and one output schema for every
 * provider. The model may call the docs tools, then must return a RequestPlan.
 */
export class AiSdkPlanAgent implements PlanAgent {
  constructor(private modelFor: (id: string) => any = (id) => resolveModel(id)) {}

  async plan(input: PlanAgentInput): Promise<PlanAgentResult> {
    const { docs } = input;
    const tools = docsTools(docs);
    const system =
      docs.condition === "full-context"
        ? `${PLAN_SYSTEM_PROMPT}\n\n# Documentation\n\n${docs.fullContext()}`
        : PLAN_SYSTEM_PROMPT;
    const prompt = planUserPrompt(input.task.prompt, input.envVars);

    const res = await generateText({
      model: this.modelFor(input.model),
      system: cachedInstructions(system),
      prompt,
      tools,
      stopWhen: stepCountIs(input.maxToolSteps),
      // A plan is a few hundred tokens; the cap leaves room for reasoning and keeps providers that
      // reserve credit for the longest possible answer (OpenRouter) from refusing parallel trials.
      maxOutputTokens: PLAN_MAX_OUTPUT_TOKENS,
      output: Output.object({ schema: RequestPlanSchema }),
      abortSignal: AbortSignal.timeout(input.timeoutMs),
    } as any);

    const transcript: TranscriptEntry[] = [
      { role: "system", content: system.length > 4000 ? system.slice(0, 4000) + "…" : system },
      { role: "user", content: prompt },
    ];
    transcript.push(...stepsTranscript(res));
    const plan = RequestPlanSchema.parse((res as any).output);
    transcript.push({ role: "assistant", content: JSON.stringify(plan) });
    const usage = (res as any).totalUsage ?? (res as any).usage ?? {};
    return { plan, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 }, transcript };
  }
}

/**
 * The system prompt, marked for provider prompt caching. Every attempt of every task in a run sends the
 * same instructions (and, in full-context runs, the whole docs set), so Claude can serve them from its
 * cache at a tenth of the input price. OpenAI models (direct or through OpenRouter) cache long
 * prefixes on their own; other providers ignore the hint.
 */
export function cachedInstructions(system: string) {
  return { role: "system" as const, content: system, providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } } };
}

/** The docs tools a profile's retrieval condition allows (shared by Plan and Code mode). */
export function docsTools(docs: DocsToolset) {
  const tools: Record<string, any> = {};
  if (docs.allowsDocs && docs.condition !== "full-context") {
    tools.search_docs = tool({
      description: "Search the API documentation. Returns matching passages with chunk IDs.",
      inputSchema: z.object({ query: z.string(), limit: z.number().optional() }),
      execute: async (a: { query: string; limit?: number }) => docs.searchDocs(a.query, a.limit),
    });
    tools.read_page = tool({
      description: "Read one documentation page in full, by URL, file path or chunk ID.",
      inputSchema: z.object({ ref: z.string() }),
      execute: async (a: { ref: string }) => docs.readPage(a.ref),
    });
  }
  if (docs.allowsSpec) {
    tools.get_spec = tool({
      description: "Get the OpenAPI definition of an operation, by operationId or search text. Omit the query to list operations.",
      inputSchema: z.object({ query: z.string().optional() }),
      execute: async (a: { query?: string }) => docs.getSpec(a.query),
    });
  }
  return tools;
}

export function stepsTranscript(res: any): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const step of res.steps ?? []) {
    for (const call of step.toolCalls ?? []) out.push({ role: "assistant", content: `call ${call.toolName}`, tool: call.toolName, args: call.input });
    for (const r of step.toolResults ?? []) out.push({ role: "tool", tool: r.toolName, content: typeof r.output === "string" ? r.output : JSON.stringify(r.output) });
    if (step.text) out.push({ role: "assistant", content: step.text });
  }
  return out;
}
