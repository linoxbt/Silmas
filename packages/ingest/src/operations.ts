import type { OpenApiDoc } from "./spec";

export const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

export interface ParamSpec {
  name: string;
  in: "path" | "query" | "header" | "cookie";
  required: boolean;
  schema: Record<string, unknown>;
  description?: string;
}

export interface SecurityScheme {
  type: string;
  scheme?: string;
  name?: string;
  in?: string;
}

export interface OperationEntry {
  operationId: string;
  method: string; // upper case
  pathTemplate: string;
  specPointer: string;
  servers: string[];
  summary?: string;
  description?: string;
  params: ParamSpec[];
  requestBody?: { required: boolean; content: Record<string, { schema?: Record<string, unknown> }> };
  responses: Record<string, { content?: Record<string, { schema?: Record<string, unknown>; example?: unknown }> }>;
  /** alternatives (OR) of requirements (AND) */
  security: { name: string; scheme: SecurityScheme }[][];
  /** anchored regex for the path; literal segments win over parameters when sorted */
  regex: RegExp;
  paramNames: string[];
  specificity: number[];
}

export interface OperationIndex {
  operations: OperationEntry[];
  servers: string[];
  byId: Map<string, OperationEntry>;
}

const escPointer = (s: string) => s.replace(/~/g, "~0").replace(/\//g, "~1");

export function compilePathTemplate(template: string) {
  const paramNames: string[] = [];
  const segs = template.split("/").filter(Boolean);
  const specificity = segs.map((s) => (/^\{[^}]+\}$/.test(s) ? 0 : 1));
  const pattern = segs
    .map((s) =>
      s.replace(/\{([^}]+)\}|([^{]+)/g, (_m, p: string, lit: string) => {
        if (p) {
          paramNames.push(p);
          return "([^/]+)";
        }
        return lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }),
    )
    .join("/");
  return { regex: new RegExp(`^/${pattern}/?$`), paramNames, specificity };
}

/** Lexicographic: literal segments before parameters, then longer paths first. */
function compareSpecificity(a: OperationEntry, b: OperationEntry) {
  const n = Math.max(a.specificity.length, b.specificity.length);
  for (let i = 0; i < n; i++) {
    const x = a.specificity[i] ?? -1;
    const y = b.specificity[i] ?? -1;
    if (x !== y) return y - x;
  }
  return 0;
}

/** Build the operation index used by the validator and assertion engine (spec 6.1). */
export function buildOperationIndex(doc: OpenApiDoc): OperationIndex {
  const globalServers = (doc.servers ?? []).map((s) => s.url.replace(/\/$/, ""));
  const schemes: Record<string, SecurityScheme> = doc.components?.securitySchemes ?? {};
  const ops: OperationEntry[] = [];
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    const pathParams: any[] = item.parameters ?? [];
    for (const m of HTTP_METHODS) {
      const op = item[m];
      if (!op) continue;
      const method = m.toUpperCase();
      const merged = new Map<string, any>();
      for (const p of [...pathParams, ...(op.parameters ?? [])]) merged.set(`${p.in}:${p.name}`, p);
      const params: ParamSpec[] = [...merged.values()].map((p) => ({
        name: p.name,
        in: p.in,
        required: p.in === "path" ? true : !!p.required,
        schema: p.schema ?? {},
        description: p.description,
      }));
      const secReqs: Record<string, string[]>[] = op.security ?? doc.security ?? [];
      const security = secReqs.map((req) =>
        Object.keys(req).map((name) => ({ name, scheme: schemes[name] ?? { type: "unknown" } })),
      );
      const servers = (op.servers ?? item.servers)?.map((s: any) => s.url.replace(/\/$/, "")) ?? globalServers;
      const compiled = compilePathTemplate(path);
      ops.push({
        operationId: op.operationId ?? `${method} ${path}`,
        method,
        pathTemplate: path,
        specPointer: `#/paths/${escPointer(path)}/${m}`,
        servers,
        summary: op.summary,
        description: op.description,
        params,
        requestBody: op.requestBody
          ? { required: !!op.requestBody.required, content: op.requestBody.content ?? {} }
          : undefined,
        responses: op.responses ?? {},
        security,
        ...compiled,
      });
    }
  }
  ops.sort(compareSpecificity);
  return { operations: ops, servers: globalServers, byId: new Map(ops.map((o) => [o.operationId, o])) };
}

export interface PathMatch {
  op: OperationEntry;
  pathParams: Record<string, string>;
}

/** Strip a known server base (with its path prefix) from a URL path. */
export function relativePath(index: OperationIndex, url: URL): string {
  for (const s of index.servers) {
    try {
      const base = new URL(s);
      const prefix = base.pathname.replace(/\/$/, "");
      if (prefix && url.pathname.startsWith(prefix)) return url.pathname.slice(prefix.length) || "/";
    } catch {
      /* relative server url */
    }
  }
  return url.pathname;
}

/** All operations whose path template matches, most specific first. */
export function matchPath(index: OperationIndex, path: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const op of index.operations) {
    const m = op.regex.exec(path);
    if (!m) continue;
    const pathParams: Record<string, string> = {};
    op.paramNames.forEach((n, i) => (pathParams[n] = decodeURIComponent(m[i + 1]!)));
    out.push({ op, pathParams });
  }
  return out;
}

/** Normalise a concrete path to a template-like shape for signatures: IDs become {id}. */
export function normalisePathForSignature(path: string): string {
  return path
    .split("/")
    .map((s) => (/^[a-z]{2,5}_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]+$|^\d+$|^[0-9a-f-]{16,}$/i.test(s) || /^\{.+\}$/.test(s) ? "{id}" : s))
    .join("/");
}
