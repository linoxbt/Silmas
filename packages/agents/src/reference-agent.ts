import { createHash } from "node:crypto";
import { isMatcher, type ExpectStep, type FieldMatchers, type Matcher } from "@silmas/core";
import type { PlanStep, RequestPlan } from "./plan-schema";
import type { PlanAgent, PlanAgentInput, PlanAgentResult, TranscriptEntry } from "./types";

/**
 * Reference agents: deterministic, offline stand-ins for a model, used for the golden suite, tests and
 * local runs without provider keys. They are NOT a model and never replace one in customer runs.
 *
 * They understand the task the way a careful reader would (the values in the prompt and which
 * operations are needed) but learn every API detail ONLY from the docs tools: base URL, paths, field
 * names, auth header, units and pagination parameters. A docs defect therefore misleads them the same
 * way it would mislead a model, and every read goes through the logged tools, so attribution works.
 *
 * Variants: `reference/alpha`, `reference/beta` (searches differently), and `reference/quirky` which
 * always sends amounts as strings, to exercise model-specific findings.
 */
export class ReferencePlanAgent implements PlanAgent {
  async plan(input: PlanAgentInput): Promise<PlanAgentResult> {
    const variant = input.model.split("/")[1] ?? "alpha";
    const { docs, task } = input;
    const transcript: TranscriptEntry[] = [{ role: "user", content: task.prompt }];
    const pages = new Map<string, string>(); // chunk id -> text
    let knowledge = "";
    const learn = (pageText: string) => {
      for (const part of pageText.split(/<!-- chunk:(\S+)[^>]*-->\n/).slice(1).reduce<[string, string][]>((acc, x, i, arr) => (i % 2 === 0 ? [...acc, [x, arr[i + 1]!]] : acc), [])) {
        pages.set(part[0], part[1]);
      }
      knowledge += "\n" + pageText;
    };
    const search = async (q: string) => {
      const hits = await docs.searchDocs(q, 5);
      transcript.push({ role: "tool", tool: "search_docs", args: { query: q }, content: JSON.stringify(hits.map((h) => h.title)) });
      return hits;
    };
    const read = (ref: string) => {
      const text = docs.readPage(ref);
      transcript.push({ role: "tool", tool: "read_page", args: { ref }, content: `${text.length} chars` });
      learn(text);
      return text;
    };

    if (docs.condition === "full-context") learn(docs.fullContext());
    else if (!docs.allowsDocs) {
      return { plan: blocked("reference agents need documentation access"), usage: { inputTokens: 0, outputTokens: 0 }, transcript };
    } else {
      // the task itself, then authentication
      const first = await search(variant === "beta" ? task.title : task.prompt);
      if (first[0]) read(first[0].chunk_id);
      const auth = await search("authentication API key header");
      if (auth[0]) read(auth[0].chunk_id);
    }

    const baseUrl = /https:\/\/api\.[a-z0-9.-]+/i.exec(knowledge)?.[0];
    if (!baseUrl) return { plan: blocked("documentation does not give the API base URL"), usage: tok(knowledge), transcript };
    const envVar = input.envVars[0] ?? "API_KEY";
    const authHeader = detectAuth(knowledge, envVar);

    const steps: PlanStep[] = [];
    const planIndex: number[] = []; // expected step -> plan step
    for (const [i, exp] of task.expect.steps.entries()) {
      const words = splitWords(exp.operation);
      let section = "";
      if (docs.condition !== "full-context") {
        const hits = await search(`${words.join(" ")} ${variant === "beta" ? "" : task.title}`.trim());
        for (const hit of hits.slice(0, 2)) {
          if (!pages.has(hit.chunk_id)) read(hit.chunk_id);
          section += "\n" + (pages.get(hit.chunk_id) ?? "");
        }
      }
      const pageText = knowledge;
      const endpoint = findEndpoint(words, exp, section, pageText);
      const req = buildRequest({ exp, endpoint, baseUrl, authHeader, knowledge: pageText, section, prompt: task.prompt, planIndex, variant });
      if (!req) {
        planIndex.push(-1);
        continue; // the docs do not say how; the agent stops here (e.g. pagination without a cursor)
      }
      planIndex.push(steps.length);
      steps.push(req);
      void i;
    }
    if (!steps.length) return { plan: blocked("could not find the needed endpoints in the documentation"), usage: tok(knowledge), transcript };
    const plan: RequestPlan = { status: "ready", blocked_reason: null, steps, notes: `reference agent ${variant}` };
    transcript.push({ role: "assistant", content: JSON.stringify(plan) });
    return { plan, usage: tok(knowledge), transcript };
  }
}

const tok = (k: string) => ({ inputTokens: Math.ceil(k.length / 4), outputTokens: 200 });
const blocked = (reason: string): RequestPlan => ({ status: "blocked", blocked_reason: reason, steps: [], notes: "" });

export function splitWords(operationId: string) {
  return operationId.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/\s+/);
}

function detectAuth(text: string, envVar: string): [string, string] {
  // the authentication page is authoritative; incidental code samples elsewhere are only a fallback
  const sections = text.split(/\n#+ /);
  const sending =
    sections.find((s) => /^(sending|authenticat|api key)/i.test(s) && /header/i.test(s)) ??
    sections.find((s) => /^(sending|authenticat)/i.test(s)) ??
    sections.find((s) => /header/i.test(s.slice(0, 200))) ??
    text;
  const hdr = /`(X-[A-Za-z-]+|Api-Key|Authorization)`/i.exec(sending)?.[1] ?? /\b(X-[A-Za-z]+-[A-Za-z-]+):/i.exec(sending)?.[1];
  if (hdr && hdr.toLowerCase() !== "authorization") return [hdr, `\${${envVar}}`];
  const scheme = /Authorization:\s*(Bearer|Basic|Token)/i.exec(sending)?.[1] ?? /Authorization:\s*(Bearer|Basic|Token)/i.exec(text)?.[1] ?? "Bearer";
  return ["Authorization", `${scheme} \${${envVar}}`];
}

const VERB_METHOD: Record<string, PlanStep["method"]> = {
  create: "POST", attach: "POST", register: "POST", refund: "POST", charge: "POST", add: "POST",
  get: "GET", list: "GET", search: "GET", find: "GET", retrieve: "GET",
  update: "PATCH", change: "PATCH", delete: "DELETE", remove: "DELETE",
};

interface Endpoint {
  method: PlanStep["method"];
  path: string;
  guessed: boolean;
}

/** Find `METHOD /path` mentions (prose, http blocks and fetch calls) and pick the best for the operation. */
function findEndpoint(words: string[], exp: ExpectStep, section: string, page: string): Endpoint {
  const method = VERB_METHOD[words[0]!] ?? "GET";
  const nouns = words.slice(1);
  const stem = nouns.map((n) => n.replace(/s$/, "")).join("_");
  const needsParam = !!exp.path && Object.keys(exp.path).length > 0;
  const mentions: { method: string; path: string; inSection: boolean }[] = [];
  const scan = (text: string, inSection: boolean) => {
    for (const m of text.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/v\d+\/[A-Za-z0-9_{}\/.-]*)/g)) mentions.push({ method: m[1]!, path: m[2]!, inSection });
    for (const m of text.matchAll(/fetch\(\s*[`"']https?:\/\/[^/`"']+(\/[^`"'?\s]*)[^)]*?(?:method:\s*"(\w+)")?/gs)) {
      mentions.push({ method: (m[2] ?? "GET").toUpperCase(), path: m[1]!.replace(/\$\{(\w+)\}/g, "{$1}"), inSection });
    }
  };
  scan(section, true);
  scan(page, false);
  let best: { e: (typeof mentions)[0]; s: number } | undefined;
  for (const e of mentions) {
    let s = 0;
    if (e.method === method) s += 3;
    const nounHit = e.path.replace(/[{}]/g, "").includes(stem) || nouns.some((n) => e.path.split("/").some((seg) => seg.replace(/s$/, "") === n.replace(/s$/, "")));
    if (!nounHit) continue; // an endpoint for a different resource is never the answer
    s += 2;
    if (needsParam === e.path.includes("{")) s += 1;
    if (words.includes("search") !== e.path.includes("search")) s -= 2;
    if (e.inSection) s += 1;
    if (!best || s > best.s) best = { e, s };
  }
  if (best && best.s >= 5) return { method: best.e.method as PlanStep["method"], path: best.e.path.replace(/\/$/, ""), guessed: false };
  // no usable mention: guess a RESTful path from the operation name (this is how phantom endpoints happen)
  const plural = nouns.join("_").replace(/([^s])$/, "$1s");
  return { method, path: `/v1/${plural}${needsParam ? "/{id}" : ""}`, guessed: true };
}

const mentions = (text: string, name: string) => new RegExp(`\\b${name.replace(/[-]/g, "[- ]?")}\\b`, "i").test(text);

function valueFor(m: Matcher, planIndex: number[]): unknown {
  if (m.from) {
    const r = /^steps\[(\d+)\]\.(.*)$/.exec(m.from);
    if (r) {
      const idx = planIndex[Number(r[1])];
      return idx === undefined || idx < 0 ? undefined : `{{steps[${idx}].${r[2]}}}`;
    }
  }
  if (m.equals !== undefined) return m.equals;
  if (m.oneOf) return m.oneOf[0];
  const items = (m.schema as any)?.items?.enum;
  if (Array.isArray(items)) return items;
  if (m.exists) return "4f1c2b7e-9d3a-4e8b-a1c5-0f6e2d9b8a71";
  return undefined;
}

const ID_FIELDS: [RegExp, string][] = [[/\bcus_\w+/, "cus_"], [/\bch_\w+/, "ch_"], [/\bpm_\w+/, "pm_"]];

function buildRequest(a: {
  exp: ExpectStep;
  endpoint: Endpoint;
  baseUrl: string;
  authHeader: [string, string];
  knowledge: string;
  section: string;
  prompt: string;
  planIndex: number[];
  variant: string;
}): PlanStep | null {
  const { exp, endpoint, knowledge } = a;
  // path parameters
  // fill {param} slots first with markers, so a filled template like {{steps[0]...}} is never re-matched
  const filled: string[] = [];
  let path = endpoint.path;
  for (const [, m] of Object.entries(exp.path ?? {})) {
    if (!isMatcher(m) || !/\{[^}]+\}/.test(path)) continue;
    const v = valueFor(m, a.planIndex);
    if (v === undefined) return null;
    path = path.replace(/\{[^}]+\}/, `\u0000${filled.push(String(v)) - 1}\u0000`);
  }
  if (/\{[^}]+\}/.test(path)) {
    const id = /\b(cus|ch|pm)_\w+/.exec(a.prompt)?.[0];
    if (!id) return null;
    path = path.replace(/\{[^}]+\}/, id);
  }
  path = path.replace(/\u0000(\d+)\u0000/g, (_x, i) => filled[Number(i)]!);

  const query: { name: string; value: string }[] = [];
  for (const [k, m] of Object.entries(exp.query ?? {})) {
    if (!isMatcher(m)) continue;
    const v = valueFor(m, a.planIndex);
    if (!mentions(knowledge, k)) {
      if (m.from) return null; // e.g. no documented cursor parameter: stop after page 1
      continue;
    }
    if (v !== undefined) query.push({ name: k, value: String(v) });
  }

  const headers: { name: string; value: string }[] = [{ name: a.authHeader[0], value: a.authHeader[1] }];
  for (const [k, m] of Object.entries(exp.headers ?? {})) {
    if (!isMatcher(m) || k.toLowerCase() === "authorization") continue;
    if (!mentions(knowledge, k)) continue;
    const v = valueFor(m, a.planIndex);
    if (v !== undefined) headers.push({ name: k.replace(/(^|-)(\w)/g, (_x, d, c) => d + c.toUpperCase()), value: String(v) });
  }

  let body: string | null = null;
  if (endpoint.method !== "GET" && endpoint.method !== "DELETE") {
    const obj: Record<string, unknown> = {};
    const fieldName = (k: string) => {
      if (mentions(knowledge, k)) return k;
      const alias = k.split("_").at(-1)!;
      return mentions(a.section || knowledge, alias) ? alias : k;
    };
    const fill = (ms: FieldMatchers, target: Record<string, unknown>) => {
      for (const [k, m] of Object.entries(ms)) {
        if (!isMatcher(m)) {
          target[fieldName(k)] = {};
          fill(m as FieldMatchers, target[fieldName(k)] as Record<string, unknown>);
          continue;
        }
        if (m.absent) continue;
        let v = valueFor(m, a.planIndex);
        if (v === undefined) continue;
        if (typeof v === "number" && /amount/.test(k)) {
          const desc = amountDescription(knowledge);
          if (desc === "major") v = v / 100;
          if (a.variant === "quirky") v = String(v);
        }
        target[fieldName(k)] = v;
      }
    };
    fill(exp.body ?? {}, obj);
    // details the user gave that a documented required field takes (e.g. an email address)
    const email = /[\w.+-]+@[\w-]+\.[\w.]+/.exec(a.prompt)?.[0];
    if (email && endpoint.path.endsWith("customers") && mentions(knowledge, "email") && !("email" in obj)) obj.email = email;
    // IDs named in the prompt go to the documented field that takes that kind of ID
    for (const [re, prefix] of ID_FIELDS) {
      const id = re.exec(a.prompt)?.[0];
      if (!id) continue;
      const line = knowledge.split("\n").find((l) => l.includes(`\`${prefix}`) && /^\|\s*`\w+`/.test(l.trim()));
      const field = line && /`(\w+)`/.exec(line)?.[1];
      if (field && !(field in obj) && !Object.values(obj).includes(id)) obj[field] = id;
    }
    body = JSON.stringify(obj);
    headers.push({ name: "Content-Type", value: "application/json" });
  }

  return { method: endpoint.method, url: `${a.baseUrl}${path}`, headers, query, body };
}

function amountDescription(text: string): "minor" | "major" {
  const line = text.split("\n").find((l) => /`amount`/.test(l) && /unit|cents|decimal/i.test(l)) ?? text;
  return /major unit|decimal/i.test(line) && !/smallest currency unit|cents/i.test(line) ? "major" : "minor";
}

export const seededRandom = (seed: string) => {
  let h = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => ((h = (Math.imul(h ^ (h >>> 15), 2246822507) + 0x6d2b79f5) >>> 0) / 2 ** 32);
};
