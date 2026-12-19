export * from "./plan-schema";
export * from "./prompts";
export * from "./docs-tools";
export * from "./models";
export * from "./types";
export * from "./ai-runner";
export * from "./reference-agent";

import { AiSdkPlanAgent } from "./ai-runner";
import { isReferenceModel } from "./models";
import { ReferencePlanAgent } from "./reference-agent";
import type { PlanAgent } from "./types";

/** Pick the plan agent for a profile's model string. */
export function planAgentFor(model: string): PlanAgent {
  return isReferenceModel(model) ? new ReferencePlanAgent() : new AiSdkPlanAgent();
}
export * from "./code-agent";
export * from "./suggest";
