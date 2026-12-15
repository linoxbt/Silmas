/** Verdict classes (spec 6.5), in the order the classifier applies them. */
export const VERDICTS = [
  "ENV_ERROR",
  "DISCOVERY_FAILURE",
  "RUNTIME_ERROR",
  "AUTH_FAILURE",
  "CONTRACT_VIOLATION",
  "SEMANTIC_FAILURE",
  "PASS",
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** ENV_ERROR is excluded from pass rates; everything but PASS is a failure. */
export const countsInPassRate = (v: Verdict) => v !== "ENV_ERROR";
export const isPass = (v: Verdict) => v === "PASS";

export const VIOLATION_TYPES = [
  "unknown_path",
  "method_not_allowed",
  "unknown_param",
  "missing_required",
  "type_mismatch",
  "enum_violation",
  "wrong_content_type",
  "auth_scheme_mismatch",
  "invalid_body_encoding",
  "schema_violation",
] as const;
export type ViolationType = (typeof VIOLATION_TYPES)[number];

export type EnvErrorCause =
  | "provider_error"
  | "timeout"
  | "upstream_5xx"
  | "sandbox_error"
  | "proxy_probe_failed"
  | "proxy_bypass";

export const REGRESSION_STATUSES = [
  "gating",
  "model_specific",
  "watch",
  "unstable",
  "failing_baseline",
  "improvement",
  "new_failure_mode",
  "unchanged",
] as const;
export type RegressionStatus = (typeof REGRESSION_STATUSES)[number];

export type FindingScope = "docs" | "model" | "single_model";
export type CheckConclusion = "success" | "failure" | "neutral";
