import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { matchPath, relativePath, type OperationIndex } from "@silmas/ingest";

/** Build an example value from a JSON schema (examples first, then generated). */
export function exampleFor(schema: any, depth = 0): unknown {
  if (!schema || depth > 8) return null;
  if (schema.example !== undefined) return schema.example;
  if (Array.isArray(schema.examples) && schema.examples.length) return schema.examples[0];
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.default !== undefined) return schema.default;
  const alt = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(alt) && alt.length) return exampleFor(alt[0], depth + 1);
  if (Array.isArray(schema.allOf)) return Object.assign({}, ...schema.allOf.map((s: any) => exampleFor(s, depth + 1)));
  const type = Array.isArray(schema.type) ? schema.type.find((t: string) => t !== "null") : schema.type;
  switch (type) {
    case "object":
    case undefined:
      if (!schema.properties) return type === "object" ? {} : null;
      return Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, exampleFor(s, depth + 1)]));
    case "array":
      return [exampleFor(schema.items ?? {}, depth + 1)];
    case "integer":
      return schema.minimum ?? 1;
    case "number":
      return schema.minimum ?? 1.5;
    case "boolean":
      return true;
    case "string":
      if (schema.format === "email") return "user@example.com";
      if (schema.format === "uri") return "https://example.com";
      if (schema.format === "date-time") return "2026-01-01T00:00:00Z";
      return "string";
    default:
      return null;
  }
}

export interface MockRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}
export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

const json = (status: number, body: unknown): MockResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: body === undefined ? null : JSON.stringify(body),
});

/**
 * Built-in mock target with Prism-like behaviour: stateless, returns the first 2xx response's example,
 * 404/405 for unknown paths and methods, 401 when no credential is sent. Request validation is left to
 * Silmas's own validator, which runs on every captured exchange in every mode.
 */
export function createMockHandler(index: OperationIndex) {
  return (req: MockRequest): MockResponse => {
    const url = new URL(req.url, "http://mock.local");
    const matches = matchPath(index, relativePath(index, url));
    if (!matches.length) return json(404, { error: { type: "not_found", message: "No such route" } });
    const m = matches.find((x) => x.op.method === req.method.toUpperCase());
    if (!m) return json(405, { error: { type: "method_not_allowed", message: "Method not allowed" } });
    const hasCredential = Object.keys(req.headers).some((h) => /^(authorization|x-api-key|api-key)$/i.test(h)) || /[?&](api_key|key|token)=/.test(url.search);
    if (m.op.security.length && !m.op.security.some((a) => a.length === 0) && !hasCredential)
      return json(401, { error: { type: "unauthorized", message: "No valid API key provided" } });
    const codes = Object.keys(m.op.responses).filter((c) => /^2/.test(c)).sort();
    const code = codes[0] ?? "200";
    const resp = m.op.responses[code];
    const media = resp?.content?.["application/json"] ?? Object.values(resp?.content ?? {})[0];
    if (!media) return { status: Number(code) || 200, headers: {}, body: null };
    const body = media.example !== undefined ? media.example : exampleFor(media.schema);
    return json(Number(code) || 200, body);
  };
}

export async function startMockServer(index: OperationIndex, port = 0): Promise<{ url: string; close: () => Promise<void>; server: Server }> {
  const handle = createMockHandler(index);
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const out = handle({ method: req.method ?? "GET", url: req.url ?? "/", headers, body: chunks.length ? Buffer.concat(chunks).toString("utf8") : null });
    res.writeHead(out.status, out.headers);
    res.end(out.body ?? undefined);
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const { port: p } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${p}`, server, close: () => new Promise((r) => server.close(() => r())) };
}
