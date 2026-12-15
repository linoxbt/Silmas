import type { TaskSpec } from "@silmas/core";
import type { DocsToolset } from "./docs-tools";
import type { RequestPlan } from "./plan-schema";

export interface TranscriptEntry {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool?: string;
  args?: unknown;
  chunkIds?: string[];
}

export interface PlanAgentInput {
  task: TaskSpec;
  model: string;
  docs: DocsToolset;
  /** env var names the agent may reference, e.g. ["ACME_API_KEY"] */
  envVars: string[];
  maxToolSteps: number;
  timeoutMs: number;
  /** distinguishes repeats; used to seed reference agents */
  seed: string;
}

export interface PlanAgentResult {
  plan: RequestPlan;
  usage: { inputTokens: number; outputTokens: number };
  transcript: TranscriptEntry[];
}

export interface PlanAgent {
  plan(input: PlanAgentInput): Promise<PlanAgentResult>;
}
