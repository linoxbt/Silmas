import type { ResponseIssue } from "./validator";
import Ajv2020 from "ajv/dist/2020.js";
import { isMatcher, stableStringify, type CapturedExchange, type FieldMatchers, type Matcher, type TaskSpec } from "@silmas/core";
import type { RequestValidation } from "./validator";

/** A captured exchange together with its validation result. */
export interface VerifiedExchange {
  exchange: CapturedExchange;
  validation: RequestValidation;
  /** parsed JSON response body, if any */
  responseBody?: unknown;
  /** where a real upstream's response disagrees with the spec (sandbox targets only) */
  responseIssues?: ResponseIssue[];
}

export type AssertionKind =
  | "missing_step"
  | "value_mismatch"
  | "field_missing"
  | "field_present"
  | "pattern_mismatch"
  | "schema_mismatch"
  | "broken_chaining"
  | "forbidden_request"
  | "budget_exceeded"
  | "order";

export interface AssertionFailure {
  kind: AssertionKind;
  /** index of the expected step, if any */
  step?: number;
  operationId?: string;
  /** /body/email, /query/cursor, ... */
  path?: string;
  expected?: unknown;
  actual?: unknown;
  detail: string;
}

export interface AssertionResult {
  passed: boolean;
  failures: AssertionFailure[];
  /** exchange index matched to each expected step (-1 when missing) */
  matched: number[];
}

const ajv = new (Ajv2020 as any)({ strict: false, allErrors: true });

export function parseJson(s: string | null | undefined): unknown {
  if (s == null || s === "") return undefined;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Equality after JSON normalisation; strings compare equal to numbers/booleans with the same text. */
export function looseEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && (typeof b === "number" || typeof b === "boolean")) return a === String(b);
  if (typeof b === "string" && (typeof a === "number" || typeof a === "boolean")) return b === String(a);
  return stableStringify(a) === stableStringify(b);
}

/** Resolve `steps[0].response.body.id` against matched exchanges. */
export function resolveRef(ref: string, steps: (VerifiedExchange | undefined)[]): { ok: boolean; value?: unknown } {
  const m = /^steps\[(\d+)\]\.(request|response)\.(body|query|headers|path)((?:\.[^.\s]+|\[\d+\])*)$/.exec(ref.trim());
  if (!m) return { ok: false };
  const s = steps[Number(m[1])];
  if (!s) return { ok: false };
  let cur: unknown;
  if (m[2] === "response") {
    if (m[3] === "body") cur = s.responseBody;
    else if (m[3] === "headers") cur = Object.fromEntries((s.exchange.response?.headers ?? []).map(([k, v]) => [k.toLowerCase(), v]));
    else return { ok: false };
  } else {
    const v = s.validation;
    cur = m[3] === "body" ? v.body : m[3] === "query" ? v.query : m[3] === "headers" ? v.headers : v.pathParams;
  }
  for (const part of m[4]!.match(/\.[^.[\s]+|\[\d+\]/g) ?? []) {
    if (cur == null || typeof cur !== "object") return { ok: false };
    const key = part.startsWith("[") ? Number(part.slice(1, -1)) : part.slice(1);
    cur = (cur as any)[key];
  }
  return cur === undefined ? { ok: false } : { ok: true, value: cur };
}

function getAt(obj: unknown, keys: string[]): { present: boolean; value?: unknown } {
  let cur = obj;
  for (const k of keys) {
    if (cur == null || typeof cur !== "object" || !(k in (cur as object))) return { present: false };
    cur = (cur as any)[k];
  }
  return { present: true, value: cur };
}

function checkMatcher(
  m: Matcher,
  field: { present: boolean; value?: unknown },
  path: string,
  steps: (VerifiedExchange | undefined)[],
): AssertionFailure | undefined {
  if (m.absent) return field.present ? { kind: "field_present", path, actual: field.value, detail: `${path} must be absent` } : undefined;
  if (!field.present) {
    return { kind: m.from ? "broken_chaining" : "field_missing", path, detail: `${path} is missing` };
  }
  const v = field.value;
  if (m.equals !== undefined && !looseEqual(v, m.equals))
    return { kind: "value_mismatch", path, expected: m.equals, actual: v, detail: `${path} should equal ${JSON.stringify(m.equals)}` };
  if (m.oneOf && !m.oneOf.some((x) => looseEqual(v, x)))
    return { kind: "value_mismatch", path, expected: m.oneOf, actual: v, detail: `${path} should be one of ${JSON.stringify(m.oneOf)}` };
  if (m.matches !== undefined && !(typeof v === "string" && new RegExp(m.matches).test(v)))
    return { kind: "pattern_mismatch", path, expected: m.matches, actual: v, detail: `${path} should match /${m.matches}/` };
  if (m.from) {
    const r = resolveRef(m.from, steps);
    if (!r.ok || !looseEqual(v, r.value))
      return { kind: "broken_chaining", path, expected: r.value, actual: v, detail: `${path} should come from ${m.from}` };
  }
  if (m.schema) {
    const fn = ajv.compile(m.schema);
    if (!fn(v)) return { kind: "schema_mismatch", path, actual: v, detail: `${path}: ${ajv.errorsText(fn.errors)}` };
  }
  return undefined;
}

function checkFields(
  location: "path" | "query" | "headers" | "body",
  matchers: FieldMatchers | undefined,
  ex: VerifiedExchange,
  steps: (VerifiedExchange | undefined)[],
): AssertionFailure[] {
  if (!matchers) return [];
  const v = ex.validation;
  const root = location === "path" ? v.pathParams : location === "query" ? v.query : location === "headers" ? v.headers : v.body;
  const out: AssertionFailure[] = [];
  const walk = (ms: FieldMatchers, keys: string[]) => {
    for (const [k, m] of Object.entries(ms)) {
      const key = location === "headers" ? k.toLowerCase() : k;
      const next = [...keys, key];
      if (isMatcher(m)) {
        const f = checkMatcher(m, getAt(root, next), `/${location}/${next.join("/")}`, steps);
        if (f) out.push(f);
      } else walk(m as FieldMatchers, next);
    }
  };
  walk(matchers, []);
  return out;
}

/**
 * Evaluate a task's assertions against the captured, validated exchanges (spec 6.2). Expected steps are
 * matched to exchanges in order (strict) or in any order; `from` references resolve against the
 * exchanges matched to earlier expected steps.
 */
export function evaluateAssertions(task: TaskSpec, exchanges: VerifiedExchange[]): AssertionResult {
  const { expect: exp } = task;
  const failures: AssertionFailure[] = [];
  const matched: number[] = [];
  const steps: (VerifiedExchange | undefined)[] = [];
  const used = new Set<number>();
  let cursor = 0;

  exp.steps.forEach((s, i) => {
    const candidates = exchanges
      .map((ex, idx) => ({ ex, idx }))
      .filter(({ ex, idx }) => ex.validation.operationId === s.operation && !used.has(idx) && (exp.order === "any" || idx >= cursor));
    let best: { idx: number; fails: AssertionFailure[] } | undefined;
    for (const { ex, idx } of candidates) {
      const fails = (["path", "query", "headers", "body"] as const).flatMap((loc) => checkFields(loc, s[loc], ex, steps));
      if (!best || fails.length < best.fails.length) best = { idx, fails };
      if (!fails.length) break;
    }
    if (!best) {
      const anywhere = exchanges.some((ex, idx) => ex.validation.operationId === s.operation && !used.has(idx));
      failures.push({
        kind: anywhere ? "order" : "missing_step",
        step: i,
        operationId: s.operation,
        detail: anywhere ? `${s.operation} was called out of order` : `${s.operation} was never called`,
      });
      matched.push(-1);
      steps.push(undefined);
      return;
    }
    used.add(best.idx);
    cursor = best.idx + 1;
    matched.push(best.idx);
    steps.push(exchanges[best.idx]);
    for (const f of best.fails) failures.push({ ...f, step: i, operationId: s.operation });
  });

  for (const ex of exchanges) {
    const req = ex.exchange.request;
    let host = "";
    try {
      host = new URL(req.url).host;
    } catch {
      /* invalid URL is a contract violation elsewhere */
    }
    for (const rule of exp.forbid) {
      const hit =
        (!rule.method || rule.method.toUpperCase() === req.method.toUpperCase()) &&
        (!rule.operation || rule.operation === ex.validation.operationId) &&
        (!rule.host || rule.host === host);
      if (hit)
        failures.push({
          kind: "forbidden_request",
          operationId: ex.validation.operationId,
          detail: `forbidden request ${req.method} ${req.url}`,
        });
    }
  }
  if (exchanges.length > exp.max_requests)
    failures.push({ kind: "budget_exceeded", expected: exp.max_requests, actual: exchanges.length, detail: `${exchanges.length} requests exceed the budget of ${exp.max_requests}` });

  return { passed: failures.length === 0, failures, matched };
}
