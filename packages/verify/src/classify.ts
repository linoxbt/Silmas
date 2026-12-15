import type { EnvErrorCause, TaskSpec, Verdict } from "@silmas/core";
import { normalisePathForSignature } from "@silmas/ingest";
import { evaluateAssertions, type AssertionFailure, type AssertionResult, type VerifiedExchange } from "./assertions";
import type { Violation } from "./validator";

export interface TrialOutcomeInput {
  task: TaskSpec;
  mode: "plan" | "code" | "agent";
  /** Plan mode: the model said the docs do not contain what it needs */
  blocked?: boolean;
  blockedReason?: string | null;
  /** infrastructure failure: provider error, sandbox error, timeout, proxy probe */
  envError?: { cause: EnvErrorCause; detail: string };
  /** Code mode: the script crashed */
  runtimeError?: { kind: string; detail: string };
  exchanges: VerifiedExchange[];
  /** sandbox targets: upstream 5xx counts as ENV_ERROR */
  upstreamIsReal?: boolean;
}

export interface Classification {
  verdict: Verdict;
  primaryCause: string;
  /** A6 failure signature: verdict | operation | violation or assertion | offending token */
  signature: string | null;
  envErrorCause?: EnvErrorCause;
  violations: (Violation & { step: number; operationId?: string })[];
  assertions?: AssertionResult;
}

const VIOLATION_PRIORITY: Violation["type"][] = [
  "unknown_path",
  "method_not_allowed",
  "unknown_param",
  "missing_required",
  "wrong_content_type",
  "invalid_body_encoding",
  "type_mismatch",
  "enum_violation",
  "schema_violation",
];

/** Normalise an offending token: lower-case, IDs and numbers replaced by placeholders. */
export function normaliseToken(t: string): string {
  // method names stay upper case (A6 example: "POST /v1/charges/{id}/refund")
  const m = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (.*)$/.exec(t.trim());
  if (m) return `${m[1]} ${normaliseToken(m[2]!)}`;
  return t
    .toLowerCase()
    .replace(/\b[a-z]{2,5}_(?=[a-z0-9]*\d)[a-z0-9]{3,}\b/g, "{id}")
    .replace(/\b\d+\b/g, "{n}")
    .trim();
}

const sig = (v: Verdict, op: string | undefined, what: string, token: string) =>
  `${v}|${op ?? "-"}|${what}|${normaliseToken(token || "-")}`;

/**
 * Exactly one verdict per trial, by the first rule that applies (spec 6.5):
 * ENV_ERROR, DISCOVERY_FAILURE, RUNTIME_ERROR, AUTH_FAILURE, CONTRACT_VIOLATION, SEMANTIC_FAILURE, PASS.
 */
export function classifyTrial(input: TrialOutcomeInput): Classification {
  const { task, exchanges } = input;
  const violations = exchanges.flatMap((ex) =>
    ex.validation.violations.map((v) => ({ ...v, step: ex.exchange.step, operationId: ex.validation.operationId })),
  );
  const base = { violations };

  // 1. ENV_ERROR
  if (input.envError)
    return { ...base, verdict: "ENV_ERROR", primaryCause: input.envError.detail, signature: null, envErrorCause: input.envError.cause };
  const upstream5xx = exchanges.find((e) => input.upstreamIsReal && (e.exchange.response?.status ?? 0) >= 500);
  if (upstream5xx)
    return { ...base, verdict: "ENV_ERROR", primaryCause: `upstream returned ${upstream5xx.exchange.response!.status}`, signature: null, envErrorCause: "upstream_5xx" };

  // 2. DISCOVERY_FAILURE
  const needed = new Set(task.expect.steps.map((s) => s.operation));
  if (input.blocked)
    return { ...base, verdict: "DISCOVERY_FAILURE", primaryCause: `agent blocked: ${input.blockedReason ?? "no reason"}`, signature: sig("DISCOVERY_FAILURE", undefined, "blocked", "-") };
  const sent = exchanges.filter((e) => !e.exchange.refused);
  if (!input.runtimeError && sent.length === 0)
    return { ...base, verdict: "DISCOVERY_FAILURE", primaryCause: "agent made no request", signature: sig("DISCOVERY_FAILURE", undefined, "no_request", "-") };

  // 3. RUNTIME_ERROR (Code mode: crashed before sending a valid request)
  const anyValid = sent.some((e) => e.validation.violations.length === 0);
  if (input.runtimeError && !anyValid)
    return { ...base, verdict: "RUNTIME_ERROR", primaryCause: input.runtimeError.detail, signature: sig("RUNTIME_ERROR", undefined, input.runtimeError.kind, "-") };

  // DISCOVERY_FAILURE also covers requests that reach none of the needed operations and no phantom path
  const touchedNeeded = sent.some((e) => e.validation.operationId && needed.has(e.validation.operationId));
  const phantom = violations.some((v) => v.type === "unknown_path" || v.type === "method_not_allowed");
  if (!touchedNeeded && !phantom && !violations.some((v) => v.type === "auth_scheme_mismatch"))
    return { ...base, verdict: "DISCOVERY_FAILURE", primaryCause: "no request to any operation the task needs", signature: sig("DISCOVERY_FAILURE", undefined, "wrong_operation", [...new Set(sent.map((e) => e.validation.operationId ?? "-"))].join(",")) };

  // 4. AUTH_FAILURE
  const auth = violations.find((v) => v.type === "auth_scheme_mismatch");
  const authStatus = sent.find((e) => [401, 403].includes(e.exchange.response?.status ?? 0));
  if (auth || authStatus) {
    const token = auth ? auth.pointer.replace(/^\/headers\//, "") : `status ${authStatus!.exchange.response!.status}`;
    return {
      ...base,
      verdict: "AUTH_FAILURE",
      primaryCause: auth?.detail ?? `target returned ${authStatus!.exchange.response!.status}`,
      signature: sig("AUTH_FAILURE", auth?.operationId ?? authStatus?.validation.operationId, "auth_scheme_mismatch", token),
    };
  }

  // 5. CONTRACT_VIOLATION
  if (violations.length) {
    const v = [...violations].sort((a, b) => VIOLATION_PRIORITY.indexOf(a.type) - VIOLATION_PRIORITY.indexOf(b.type))[0]!;
    let token = v.pointer;
    if (v.type === "unknown_path" || v.type === "method_not_allowed") {
      const ex = sent.find((e) => e.exchange.step === v.step)!;
      let p = ex.exchange.request.url;
      try {
        p = new URL(p).pathname;
      } catch {
        /* keep raw */
      }
      token = `${ex.exchange.request.method.toUpperCase()} ${normalisePathForSignature(p)}`;
    }
    return { ...base, verdict: "CONTRACT_VIOLATION", primaryCause: `${v.type} at ${v.pointer}: ${v.detail}`, signature: sig("CONTRACT_VIOLATION", v.operationId, v.type, token) };
  }

  // 6. SEMANTIC_FAILURE
  const assertions = evaluateAssertions(task, sent);
  if (!assertions.passed) {
    const f = pickPrimary(assertions.failures);
    return {
      ...base,
      assertions,
      verdict: "SEMANTIC_FAILURE",
      primaryCause: f.detail,
      signature: sig("SEMANTIC_FAILURE", f.operationId, f.kind, f.path ?? f.operationId ?? "-"),
    };
  }

  // 7. PASS
  return { ...base, assertions, verdict: "PASS", primaryCause: "all assertions satisfied", signature: null };
}

const KIND_PRIORITY: AssertionFailure["kind"][] = [
  "forbidden_request", "missing_step", "broken_chaining", "value_mismatch", "field_missing", "field_present",
  "pattern_mismatch", "schema_mismatch", "order", "budget_exceeded",
];
const pickPrimary = (fs: AssertionFailure[]) =>
  [...fs].sort((a, b) => KIND_PRIORITY.indexOf(a.kind) - KIND_PRIORITY.indexOf(b.kind))[0]!;
