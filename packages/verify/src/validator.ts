import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";
import { headerValue, type CapturedRequest, type ViolationType } from "@silmas/core";
import { matchPath, relativePath, type OperationEntry, type OperationIndex, type ParamSpec } from "@silmas/ingest";

export interface Violation {
  type: ViolationType;
  /** JSON pointer into the request: /url, /query/limit, /headers/authorization, /body/name */
  pointer: string;
  /** location in the spec */
  schemaPointer?: string;
  detail: string;
}

export interface RequestValidation {
  operationId?: string;
  op?: OperationEntry;
  pathParams: Record<string, string>;
  query: Record<string, string | string[]>;
  headers: Record<string, string>;
  /** parsed body (JSON or form), undefined when there is none or it failed to parse */
  body?: unknown;
  violations: Violation[];
}

const ajv = new (Ajv2020 as any)({ strict: false, allErrors: true, validateFormats: true }) as InstanceType<typeof Ajv2020>;
(addFormats as any)(ajv);
const cache = new WeakMap<object, ValidateFunction>();
function compiled(schema: Record<string, unknown>): ValidateFunction {
  let fn = cache.get(schema);
  if (!fn) {
    // dereferenced schemas can be shared objects; strip $id/$schema that would collide in Ajv's registry
    const { $id: _i, $schema: _s, ...rest } = schema as any;
    fn = ajv.compile(rest);
    cache.set(schema, fn);
  }
  return fn;
}

const escPtr = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

/** Map Ajv errors to structured violations rooted at `base` (spec 6.4 step 5). */
export function ajvToViolations(errors: ErrorObject[] | null | undefined, base: string, schemaBase: string): Violation[] {
  const out: Violation[] = [];
  for (const e of errors ?? []) {
    const at = base + (e.instancePath ?? "");
    const sp = schemaBase + e.schemaPath.replace(/^#/, "");
    if (e.keyword === "additionalProperties") {
      const p = (e.params as any).additionalProperty;
      out.push({ type: "unknown_param", pointer: `${at}/${escPtr(p)}`, schemaPointer: sp, detail: `"${p}" is not a property` });
    } else if (e.keyword === "required") {
      const p = (e.params as any).missingProperty;
      out.push({ type: "missing_required", pointer: `${at}/${escPtr(p)}`, schemaPointer: sp, detail: `"${p}" is required` });
    } else if (e.keyword === "type") {
      out.push({ type: "type_mismatch", pointer: at, schemaPointer: sp, detail: `must be ${(e.params as any).type}` });
    } else if (e.keyword === "enum" || e.keyword === "const") {
      out.push({ type: "enum_violation", pointer: at, schemaPointer: sp, detail: e.message ?? "not an allowed value" });
    } else if (e.keyword === "if" || e.keyword === "anyOf" || e.keyword === "oneOf") {
      continue; // reported through the branch errors
    } else {
      out.push({ type: "schema_violation", pointer: at, schemaPointer: sp, detail: `${e.keyword}: ${e.message}` });
    }
  }
  // de-duplicate identical pointer/type pairs
  const seen = new Set<string>();
  return out.filter((v) => (seen.has(v.type + v.pointer) ? false : (seen.add(v.type + v.pointer), true)));
}

/** Coerce a string parameter to the type its schema wants, so Ajv can check it. */
function coerce(value: string | string[], schema: any): unknown {
  const t = Array.isArray(schema?.type) ? schema.type.find((x: string) => x !== "null") : schema?.type;
  if (t === "array") {
    const arr = Array.isArray(value) ? value : value.split(",");
    return arr.map((v) => coerce(v, schema.items ?? {}));
  }
  const v = Array.isArray(value) ? value[value.length - 1]! : value;
  if (t === "integer" || t === "number") return v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : v;
  if (t === "boolean") return v === "true" ? true : v === "false" ? false : v;
  return v;
}

function checkParam(p: ParamSpec, raw: string | string[] | undefined, op: OperationEntry, out: Violation[]) {
  const pointer = `/${p.in === "header" ? "headers" : p.in}/${escPtr(p.in === "header" ? p.name.toLowerCase() : p.name)}`;
  const schemaPointer = `${op.specPointer}/parameters/${p.name}`;
  if (raw === undefined) {
    if (p.required) out.push({ type: "missing_required", pointer, schemaPointer, detail: `${p.in} parameter "${p.name}" is required` });
    return;
  }
  const fn = compiled(p.schema);
  if (!fn(coerce(raw, p.schema))) out.push(...ajvToViolations(fn.errors, pointer, `${schemaPointer}/schema`));
}

const STANDARD_HEADERS = new Set([
  "accept", "accept-encoding", "accept-language", "authorization", "content-type", "content-length", "user-agent",
  "host", "connection", "cache-control", "cookie", "x-request-id", "x-silmas-trial", "x-silmas-step",
]);

export function parseQuery(url: URL): Record<string, string | string[]> {
  const q: Record<string, string | string[]> = {};
  for (const [k0, v] of url.searchParams) {
    const k = k0.replace(/\[\]$/, "");
    const prev = q[k];
    q[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return q;
}

export interface ValidateOptions {
  /** credential value that must appear in the auth location (placeholder or real test key) */
  expectedCredential?: string;
}

/**
 * Validate one captured request against the operation index (spec 6.4): path match, method,
 * parameters, body against its content-type schema, then security requirements.
 */
export function validateRequest(index: OperationIndex, req: CapturedRequest, opts: ValidateOptions = {}): RequestValidation {
  const violations: Violation[] = [];
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return { pathParams: {}, query: {}, headers: {}, violations: [{ type: "unknown_path", pointer: "/url", detail: `invalid URL ${req.url}` }] };
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of req.headers) headers[k.toLowerCase()] = v;
  const query = parseQuery(url);
  const path = relativePath(index, url);
  const result: RequestValidation = { pathParams: {}, query, headers, violations };

  const matches = matchPath(index, path);
  if (!matches.length) {
    violations.push({ type: "unknown_path", pointer: "/url", detail: `${req.method.toUpperCase()} ${path} matches no operation` });
    return result;
  }
  const method = req.method.toUpperCase();
  const m = matches.find((x) => x.op.method === method);
  if (!m) {
    violations.push({
      type: "method_not_allowed",
      pointer: "/method",
      schemaPointer: matches[0]!.op.specPointer.replace(/\/[a-z]+$/, ""),
      detail: `${method} not allowed on ${matches[0]!.op.pathTemplate}; allowed: ${matches.map((x) => x.op.method).join(", ")}`,
    });
    return result;
  }
  const op = m.op;
  result.op = op;
  result.operationId = op.operationId;
  result.pathParams = m.pathParams;

  // parameters
  for (const p of op.params) {
    const raw =
      p.in === "path" ? m.pathParams[p.name] : p.in === "query" ? query[p.name] : p.in === "header" ? headers[p.name.toLowerCase()] : undefined;
    checkParam(p, raw, op, violations);
  }
  const apiKeyNames = new Set(
    op.security.flat().filter((s) => s.scheme.type === "apiKey").map((s) => `${s.scheme.in}:${(s.scheme.name ?? "").toLowerCase()}`),
  );
  for (const k of Object.keys(query)) {
    if (!op.params.some((p) => p.in === "query" && p.name === k) && !apiKeyNames.has(`query:${k.toLowerCase()}`))
      violations.push({ type: "unknown_param", pointer: `/query/${escPtr(k)}`, schemaPointer: `${op.specPointer}/parameters`, detail: `query parameter "${k}" is not defined` });
  }

  // body
  const hasBody = req.body != null && req.body !== "";
  if (op.requestBody) {
    const types = Object.keys(op.requestBody.content);
    if (!hasBody) {
      if (op.requestBody.required)
        violations.push({ type: "missing_required", pointer: "/body", schemaPointer: `${op.specPointer}/requestBody`, detail: "request body is required" });
    } else {
      const ct = (headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      const media = types.find((t) => t.toLowerCase() === ct) ?? types.find((t) => t.endsWith("/*") && ct.startsWith(t.slice(0, -1)));
      if (!media) {
        violations.push({
          type: "wrong_content_type",
          pointer: "/headers/content-type",
          schemaPointer: `${op.specPointer}/requestBody/content`,
          detail: `content type "${ct || "(none)"}" is not one of ${types.join(", ")}`,
        });
      } else {
        let parsed: unknown;
        let ok = true;
        if (/json/.test(media)) {
          try {
            parsed = JSON.parse(req.body!);
          } catch {
            ok = false;
            violations.push({ type: "invalid_body_encoding", pointer: "/body", detail: "body is not valid JSON" });
          }
        } else if (media === "application/x-www-form-urlencoded") {
          parsed = Object.fromEntries(new URLSearchParams(req.body!));
        } else parsed = req.body;
        if (ok) {
          result.body = parsed;
          const schema = op.requestBody.content[media]?.schema;
          if (schema) {
            const fn = compiled(schema);
            if (!fn(parsed))
              violations.push(...ajvToViolations(fn.errors, "/body", `${op.specPointer}/requestBody/content/${escPtr(media)}/schema`));
          }
        }
      }
    }
  } else if (hasBody && method !== "GET") {
    violations.push({ type: "unknown_param", pointer: "/body", detail: "operation takes no request body" });
  }

  // security: satisfied when any alternative has all its requirements
  if (op.security.length && !op.security.some((alt) => alt.length === 0)) {
    const sat = (s: { scheme: { type: string; scheme?: string; name?: string; in?: string } }) => {
      const sc = s.scheme;
      let value: string | undefined;
      if (sc.type === "http") {
        const auth = headers["authorization"];
        const want = (sc.scheme ?? "bearer").toLowerCase();
        if (!auth || !auth.toLowerCase().startsWith(want + " ")) return false;
        value = auth.slice(want.length + 1).trim();
      } else if (sc.type === "apiKey") {
        const name = (sc.name ?? "").toLowerCase();
        value = sc.in === "query" ? (query[sc.name ?? ""] as string | undefined) : sc.in === "cookie" ? undefined : headers[name];
        if (!value) return false;
      } else if (sc.type === "oauth2" || sc.type === "openIdConnect") {
        value = headers["authorization"]?.replace(/^bearer\s+/i, "");
        if (!value) return false;
      } else return true;
      return opts.expectedCredential ? value.includes(opts.expectedCredential) : true;
    };
    if (!op.security.some((alt) => alt.every(sat))) {
      const expected = op.security[0]!.map((s) =>
        s.scheme.type === "http" ? `Authorization: ${s.scheme.scheme ?? "bearer"}` : `${s.scheme.in} ${s.scheme.name}`,
      );
      const sent = Object.keys(headers).filter((h) => h === "authorization" || /key|token|auth/.test(h));
      violations.push({
        type: "auth_scheme_mismatch",
        pointer: sent.length ? `/headers/${sent[0]}` : "/headers/authorization",
        schemaPointer: `${op.specPointer}/security`,
        detail: sent.length
          ? `expected ${expected.join(" + ")}; sent ${sent.map((h) => `${h}: ${redact(headers[h]!)}`).join(", ")}`
          : `credential missing; expected ${expected.join(" + ")}`,
      });
    }
  }
  return result;
}

const redact = (v: string) => (v.length > 12 ? `${v.slice(0, 10)}…` : v);
export { STANDARD_HEADERS, headerValue };

/** A sandbox response that does not match the spec: spec drift, reported but never blamed on the agent. */
export interface ResponseIssue {
  status: number;
  pointer: string;
  detail: string;
}

/**
 * Check a real upstream response against the operation's response schema (spec 6.4): the status must be
 * documented (exactly, by class such as 2XX, or by default), and a JSON body must match the schema.
 */
export function validateResponse(op: OperationEntry, res: { status: number; headers: [string, string][]; body: string | null }): ResponseIssue[] {
  const doc = op.responses[String(res.status)] ?? op.responses[`${String(res.status)[0]}XX`] ?? op.responses.default;
  if (!doc) return [{ status: res.status, pointer: "/status", detail: `${op.operationId} does not document status ${res.status}` }];
  const type = (headerValue(res.headers, "content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!res.body || !type.includes("json")) return [];
  const schema = (doc.content?.[type] ?? doc.content?.["application/json"] ?? Object.values(doc.content ?? {})[0])?.schema;
  if (!schema) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return [{ status: res.status, pointer: "/body", detail: "response body is not valid JSON" }];
  }
  const fn = compiled(schema);
  if (fn(parsed)) return [];
  return ajvToViolations(fn.errors, "/body", "").map((v) => ({ status: res.status, pointer: v.pointer, detail: v.detail }));
}
