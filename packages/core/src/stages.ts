/** The seven orchestrator stages (spec 5). */
export const STAGES = ["ingest", "select", "trials", "verify", "regress", "attribute", "report"] as const;
export type Stage = (typeof STAGES)[number];

export type RunTrigger = "pull_request" | "push" | "schedule" | "manual" | "api";
export type RunKind = "pr" | "baseline" | "manual";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
