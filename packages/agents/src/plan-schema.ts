import { z } from "zod";

/** Plan-mode output contract (amendment A1): closed objects, every property required, nullable optionals. */
const NameValue = z.object({ name: z.string(), value: z.string() });

export const PlanStepSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: z.string(),
  headers: z.array(NameValue),
  query: z.array(NameValue),
  /** raw request body, exactly as it would go on the wire */
  body: z.string().nullable(),
});

export const RequestPlanSchema = z.object({
  status: z.enum(["ready", "blocked"]),
  blocked_reason: z.string().nullable(),
  steps: z.array(PlanStepSchema),
  notes: z.string(),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;
export type RequestPlan = z.infer<typeof RequestPlanSchema>;

/** The same contract as JSON Schema, for providers driven without zod and for docs. */
export const REQUEST_PLAN_JSON_SCHEMA = z.toJSONSchema(RequestPlanSchema);
