import type { RecorderClient } from "./recorder-client";

export interface PlanStepLike {
  method: string;
  url: string;
  headers: { name: string; value: string }[];
  query: { name: string; value: string }[];
  body: string | null;
}

export interface ExecutedStep {
  step: number;
  status: number | null;
  responseBody: unknown;
  error?: string;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replace ${VAR}, $VAR, {{VAR}} and process.env.VAR references with the values the agent may see. */
export function substituteEnv(s: string, env: Record<string, string>): string {
  let out = s;
  for (const [k, v] of Object.entries(env)) {
    const patterns = ["${" + k + "}", "{{" + k + "}}", "process.env." + k];
    for (const p of patterns) out = out.split(p).join(v);
    out = out.replace(new RegExp("\\$" + escapeRe(k) + "\\b", "g"), () => v);
  }
  return out;
}

export class TemplateError extends Error {}

/** Resolve {{steps[N].response.body.a.b}} against earlier responses. */
export function substituteTemplates(s: string, responses: unknown[], jsonContext = false): string {
  return s.replace(/\{\{\s*steps\[(\d+)\]\.response\.body((?:\.[A-Za-z0-9_-]+|\[\d+\])*)\s*\}\}/g, (_m, n: string, path: string) => {
    let cur: any = responses[Number(n)];
    for (const part of path.match(/\.[A-Za-z0-9_-]+|\[\d+\]/g) ?? []) {
      if (cur == null) break;
      cur = cur[part.startsWith("[") ? Number(part.slice(1, -1)) : part.slice(1)];
    }
    if (cur === undefined || cur === null) throw new TemplateError(`steps[${n}].response.body${path} is not available`);
    if (typeof cur === "object") return JSON.stringify(cur);
    return jsonContext ? String(cur).replace(/["\\]/g, (c) => "\\" + c) : String(cur);
  });
}

/**
 * Execute a Plan-mode plan step by step through the recorder (spec 6.3), so Plan and Code modes
 * produce identical evidence. Values from earlier responses are substituted before each request.
 */
export async function executePlan(
  steps: PlanStepLike[],
  opts: { recorder: RecorderClient; trialId: string; env: Record<string, string>; fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<ExecutedStep[]> {
  const responses: unknown[] = [];
  const out: ExecutedStep[] = [];
  const f = opts.fetchFn ?? fetch;
  for (const [i, s] of steps.entries()) {
    try {
      const sub = (x: string, json = false) => substituteTemplates(substituteEnv(x, opts.env), responses, json);
      const url = new URL(sub(s.url));
      for (const q of s.query) url.searchParams.append(sub(q.name), sub(q.value));
      const headers = new Headers();
      for (const h of s.headers) headers.append(sub(h.name), sub(h.value));
      const body = s.body == null ? undefined : sub(s.body, true);
      const res = await f(opts.recorder.gatewayUrl(opts.trialId, i, url.toString()), {
        method: s.method,
        headers,
        body: ["GET", "HEAD"].includes(s.method.toUpperCase()) ? undefined : body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
      const text = await res.text();
      let parsed: unknown = undefined;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      responses[i] = parsed;
      out.push({ step: i, status: res.status, responseBody: parsed });
    } catch (e) {
      // a missing template value means the plan cannot continue: later steps depend on it
      out.push({ step: i, status: null, responseBody: undefined, error: e instanceof Error ? e.message : String(e) });
      responses[i] = undefined;
      if (e instanceof TemplateError) break;
    }
  }
  return out;
}
