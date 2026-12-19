import { z } from "zod";
import type { Verdict } from "@silmas/core";
import { cosine, type Chunk, type Embedder, type OperationEntry, type OperationIndex } from "@silmas/ingest";

/** Everything attribution needs about one failing trial (spec 6.6 step 1). */
export interface FailureEvidence {
  trialId: string;
  taskId: string;
  taskPrompt: string;
  model: string;
  verdict: Verdict;
  signature: string;
  /** the failing request, if one was sent */
  request?: { method: string; url: string; body: string | null };
  /** violations on the failing request (missing_required tells what the API expects) */
  violations: { type: string; pointer: string; detail: string; operationId?: string }[];
  /** retrieval log, in order */
  retrieval: { seq: number; tool: string; chunkIds: string[] }[];
  /** the operation the task expected at the failing step */
  expectedOperationId?: string;
}

export const ATTRIBUTION_CATEGORIES = ["incorrect", "missing", "ambiguous", "outdated", "conflicting"] as const;
export type AttributionCategory = (typeof ATTRIBUTION_CATEGORIES)[number];

export interface Candidate {
  chunk: Chunk;
  score: number;
  parts: { read: number; lexical: number; semantic: number; changed: number };
}

/** Structured output of the explain step (spec 6.6 step 3). Strict: every field required. */
export const ExplanationSchema = z
  .object({
    chunk_id: z.string(),
    quote: z.string(),
    interpretation: z.string(),
    why_wrong: z.string(),
    category: z.enum(ATTRIBUTION_CATEGORIES),
    suggested_fix: z.string(),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type Explanation = z.infer<typeof ExplanationSchema>;

export interface ExplainInput {
  evidence: FailureEvidence;
  candidates: Candidate[];
  expectedOperation?: OperationEntry;
  token: string;
  /** feedback from a rejected first attempt */
  retryReason?: string;
}

export interface Explainer {
  readonly id: string;
  explain(input: ExplainInput): Promise<Explanation>;
  /** Tokens spent so far by a model-backed explainer, so the run can be billed for them. */
  readonly usage?: { inputTokens: number; outputTokens: number };
}

export interface Attribution {
  trialId: string;
  taskId: string;
  model: string;
  signature: string;
  candidates: { chunkId: string; score: number; parts: Candidate["parts"] }[];
  /** null when the explanation failed verification twice: the finding shows evidence but is unattributed */
  explanation: Explanation | null;
  chunk: { id: string; filePath?: string; url?: string; headingPath: string[]; lineStart: number; lineEnd: number } | null;
  /** 1-based line of the quote inside the source file, when known */
  quoteLine?: number;
  attempts: number;
  rejected: string[];
}

export const WEIGHTS = { read: 0.45, lexical: 0.25, semantic: 0.2, changed: 0.1 };

/** Signature parts (A6): verdict | operation | violation or assertion | token. */
export function parseSignature(sig: string) {
  const [verdict, operationId, kind, ...rest] = sig.split("|");
  return { verdict: verdict!, operationId: operationId === "-" ? undefined : operationId, kind: kind!, token: rest.join("|") };
}

const normTemplates = (s: string) => s.replace(/\{[^}]+\}/g, "{id}");

/** Terms that identify the offending token in docs text. */
export function tokenTerms(kind: string, token: string): string[] {
  if (!token) return [];
  if (/^(GET|POST|PUT|PATCH|DELETE) \//.test(token)) {
    const path = token.split(" ")[1]!;
    const segs = path.split("/").filter((x) => x && !/^v\d+$/.test(x) && !x.startsWith("{"));
    return [normTemplates(path), ...segs, ...segs.map((s) => s.replace(/_/g, " ")), ...segs.map((s) => s.replace(/_/g, " ").replace(/s$/, ""))];
  }
  if (token.startsWith("/")) return [token.split("/").filter(Boolean).at(-1)!];
  if (kind === "missing_step" || kind === "value_mismatch") return token.split(/[^a-z0-9]+/i).filter((w) => w.length > 2);
  return [token];
}

/**
 * A missing step has no offending token: the passage is where the step should have been explained. For
 * paginated operations that is wherever the docs talk about the next page; otherwise the operation's path.
 */
export function missingStepTerms(op: OperationEntry): string[] {
  if (op.params.some((p) => /cursor|page_token|starting_after|offset/.test(p.name)))
    return ["next page", "pagination", ...op.params.filter((p) => /cursor|page/.test(p.name)).map((p) => p.name)];
  const segs = op.pathTemplate.split("/").filter((x) => x && !/^v\d+$/.test(x) && !x.startsWith("{"));
  return [`${op.method} ${op.pathTemplate}`.replace(/\{[^}]+\}/g, "{id}"), ...segs];
}

const containsTerm = (text: string, term: string) =>
  term.includes("/") || term.includes("{")
    ? normTemplates(text).toLowerCase().includes(term.toLowerCase())
    : new RegExp(`(^|[^a-z0-9_])${term.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}([^a-z0-9_]|$)`, "i").test(text);

/** Steps 1 and 2: gather candidate chunks and score them. */
export async function rankCandidates(a: {
  evidence: FailureEvidence;
  chunks: Chunk[];
  changedChunkIds: Set<string>;
  embedder?: Embedder;
  embeddings?: Map<string, number[]>;
  expectedOperation?: OperationEntry;
  limit?: number;
}): Promise<Candidate[]> {
  const { evidence } = a;
  const sig = parseSignature(evidence.signature);
  let terms = sig.kind === "missing_step" && a.expectedOperation ? missingStepTerms(a.expectedOperation) : tokenTerms(sig.kind, sig.token);
  // a field-level token is only meaningful next to its operation: `amount` on the charges page, not refunds
  if (sig.token.startsWith("/") && a.expectedOperation) terms = [...terms, `${a.expectedOperation.method} ${a.expectedOperation.pathTemplate}`.replace(/\{[^}]+\}/g, "{id}")];
  // later reads weigh a little more: they are closer to the decision
  const reads = new Map<string, number>();
  const total = evidence.retrieval.length || 1;
  for (const ev of evidence.retrieval) {
    if (ev.tool === "get_spec") continue;
    for (const id of ev.chunkIds) reads.set(id, Math.max(reads.get(id) ?? 0, 0.8 + (0.2 * (ev.seq + 1)) / total));
  }
  let sem = new Map<string, number>();
  if (a.embedder) {
    const q = [
      evidence.request ? `${evidence.request.method} ${evidence.request.url} ${evidence.request.body ?? ""}` : evidence.taskPrompt,
      a.expectedOperation ? `${a.expectedOperation.method} ${a.expectedOperation.pathTemplate} ${a.expectedOperation.summary ?? ""}` : "",
      sig.token,
    ].join("\n");
    const [qv] = await a.embedder.embed([q]);
    const vecs = a.embeddings && a.embeddings.size ? a.embeddings : new Map((await a.embedder.embed(a.chunks.map((c) => c.text))).map((v, i) => [a.chunks[i]!.contentHash, v]));
    sem = new Map(a.chunks.map((c) => [c.id, Math.max(0, cosine(qv!, vecs.get(c.contentHash) ?? vecs.get(c.id) ?? []))]));
  }
  const out: Candidate[] = a.chunks.map((chunk) => {
    const read = reads.get(chunk.id) ?? 0;
    const hits = terms.filter((t) => containsTerm(chunk.text, t)).length;
    const lexical = terms.length ? Math.min(1, hits / Math.min(terms.length, 2)) : 0;
    const semantic = sem.get(chunk.id) ?? 0;
    const changed = a.changedChunkIds.has(chunk.id) ? 1 : 0;
    const score = WEIGHTS.read * read + WEIGHTS.lexical * lexical + WEIGHTS.semantic * semantic + WEIGHTS.changed * changed;
    return { chunk, score, parts: { read, lexical, semantic, changed } };
  });
  return out
    .filter((c) => c.score > 0)
    .sort((x, y) => y.score - x.score || x.chunk.id.localeCompare(y.chunk.id))
    .slice(0, a.limit ?? 5);
}

/** Step 4: the quote must be an exact substring of the chosen chunk, which must be a candidate. */
export function verifyExplanation(e: Explanation, candidates: Candidate[]): string | null {
  const c = candidates.find((x) => x.chunk.id === e.chunk_id);
  if (!c) return `chunk ${e.chunk_id} is not one of the candidates`;
  if (!e.quote.trim()) return "empty quote";
  if (!c.chunk.text.includes(e.quote)) return `quote is not an exact substring of chunk ${e.chunk_id}`;
  return null;
}

/** Steps 3 and 4: explain, verify, retry once, else unattributed. */
export async function attributeFailure(a: {
  evidence: FailureEvidence;
  chunks: Chunk[];
  index: OperationIndex;
  changedChunkIds: Set<string>;
  explainer: Explainer;
  embedder?: Embedder;
  embeddings?: Map<string, number[]>;
}): Promise<Attribution> {
  const sig = parseSignature(a.evidence.signature);
  const expectedOperation = a.index.operations.find((o) => o.operationId === (a.evidence.expectedOperationId ?? sig.operationId));
  const candidates = await rankCandidates({ ...a, expectedOperation });
  const base: Attribution = {
    trialId: a.evidence.trialId,
    taskId: a.evidence.taskId,
    model: a.evidence.model,
    signature: a.evidence.signature,
    candidates: candidates.map((c) => ({ chunkId: c.chunk.id, score: round(c.score), parts: c.parts })),
    explanation: null,
    chunk: null,
    attempts: 0,
    rejected: [],
  };
  if (!candidates.length) return base;
  let retryReason: string | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    base.attempts = attempt;
    let e: Explanation;
    try {
      e = ExplanationSchema.parse(await a.explainer.explain({ evidence: a.evidence, candidates, expectedOperation, token: sig.token, retryReason }));
    } catch (err) {
      retryReason = `invalid output: ${(err as Error).message.slice(0, 200)}`;
      base.rejected.push(retryReason);
      continue;
    }
    const problem = verifyExplanation(e, candidates);
    if (!problem) {
      const c = candidates.find((x) => x.chunk.id === e.chunk_id)!.chunk;
      const before = c.text.slice(0, c.text.indexOf(e.quote));
      return {
        ...base,
        explanation: e,
        chunk: { id: c.id, filePath: c.filePath, url: c.url, headingPath: c.headingPath, lineStart: c.lineStart, lineEnd: c.lineEnd },
        quoteLine: c.lineStart + (before.match(/\n/g)?.length ?? 0),
      };
    }
    retryReason = problem;
    base.rejected.push(problem);
  }
  return base;
}

const round = (x: number) => Math.round(x * 1000) / 1000;

/* ------------------------------------------------------------------------------------------------ */

/** Required body fields the request did not send: what the API expected instead. */
const expectedFields = (ev: FailureEvidence) =>
  ev.violations.filter((v) => v.type === "missing_required").map((v) => v.pointer.split("/").at(-1)!);

function authScheme(op?: OperationEntry) {
  const s = op?.security[0]?.[0]?.scheme as any;
  if (!s) return "the documented scheme";
  if (s.type === "http") return `Authorization: ${String(s.scheme).replace(/^\w/, (c: string) => c.toUpperCase())} <key>`;
  if (s.type === "apiKey") return `${s.name} header`;
  return s.type;
}

function bodyType(op: OperationEntry | undefined, field: string) {
  const schema = op?.requestBody?.content?.["application/json"]?.schema as any;
  return schema?.properties?.[field]?.type as string | undefined;
}

/**
 * Deterministic explainer used offline, in tests and as the fallback when no model key is configured.
 * It quotes the line of the best candidate that carries the offending token (or, when the failure is a
 * missing step, the line closest to the expected operation), and phrases why and the fix from the spec.
 */
export class HeuristicExplainer implements Explainer {
  readonly id = "heuristic/v1";
  async explain({ evidence, candidates, expectedOperation: op, token }: ExplainInput): Promise<Explanation> {
    const sig = parseSignature(evidence.signature);
    const terms = sig.kind === "missing_step" && op ? missingStepTerms(op) : tokenTerms(sig.kind, token);
    const opTerms = op
      ? [...op.params.map((p) => p.name), ...(op.summary?.split(/\W+/) ?? []), "page", "next", "pagination", ...op.pathTemplate.split("/")].filter((w) => w && w.length > 2)
      : [];
    const scoreLine = (l: string) => {
      const lexical = terms.filter((t) => containsTerm(l, t)).length * 3 + terms.filter((t) => l.includes(`\`${t}\``)).length;
      const near = opTerms.filter((t) => containsTerm(l, t)).length;
      const prose = /^(```|const |await |\s*[{}])/.test(l) ? -2 : 0;
      return lexical + near + prose;
    };
    let best: { chunk: Candidate["chunk"]; line: string; s: number } | undefined;
    for (const [rank, c] of candidates.entries()) {
      for (const raw of c.chunk.text.split("\n")) {
        const line = raw.trim();
        if (!line || /^#+ /.test(line) || /^\|[-| ]+\|$/.test(line)) continue;
        // the ranking already weighed the evidence: stay on the top candidate unless another is far better
        const s = scoreLine(line) - rank * 2;
        if (!best || s > best.s) best = { chunk: c.chunk, line, s };
      }
    }
    const pick = best ?? { chunk: candidates[0]!.chunk, line: candidates[0]!.chunk.text.split("\n").find((l) => l.trim())!.trim(), s: 0 };
    const field = token.startsWith("/") ? token.split("/").at(-1)! : token;
    const wanted = expectedFields(evidence);
    const changed = candidates.find((c) => c.chunk.id === pick.chunk.id)?.parts.changed === 1;

    let category: AttributionCategory = "incorrect";
    let interpretation = `The agent read "${pick.line.slice(0, 120)}" and acted on it.`;
    let why = "The request does not match the API contract.";
    let fix = pick.line;
    switch (sig.kind) {
      case "unknown_param":
        interpretation = `Agents sent "${field}".`;
        why = wanted.length ? `The API has no "${field}" field; it expects "${wanted.join('", "')}".` : `The API has no "${field}" field.`;
        fix = wanted.length ? `Name the field explicitly: send \`${wanted[0]}\` (not "${field}"), and show a request body example.` : `Remove the reference to "${field}".`;
        category = changed ? "incorrect" : "ambiguous";
        break;
      case "unknown_path":
      case "method_not_allowed":
        interpretation = `Agents called ${token}.`;
        why = op ? `That endpoint does not exist; the operation is ${op.method} ${op.pathTemplate}.` : "That endpoint does not exist in the spec.";
        fix = op ? `Document ${op.method} ${op.pathTemplate} and remove the retired path.` : "Remove the retired path.";
        category = /\{|\//.test(pick.line) && containsTerm(pick.line, terms[0] ?? "") ? "outdated" : "missing";
        break;
      case "auth_scheme_mismatch":
        interpretation = `Agents authenticated with ${token}.`;
        why = `The API authenticates with ${authScheme(op)}.`;
        fix = `Send the key as ${authScheme(op)}.`;
        category = "incorrect";
        break;
      case "type_mismatch":
      case "schema_violation":
      case "enum_violation": {
        const t = bodyType(op, field);
        interpretation = `Agents sent "${field}" in the form this passage describes.`;
        why = t ? `The spec defines "${field}" as ${t}${t === "integer" ? " (minor units, such as cents)" : ""}.` : `The value of "${field}" does not satisfy the spec.`;
        fix = t === "integer" ? `\`${field}\`: integer, in the currency's smallest unit (2500 means $25.00).` : `Describe \`${field}\` as the spec defines it.`;
        category = "conflicting";
        break;
      }
      case "missing_step":
        interpretation = `Agents did not call ${op?.operationId ?? sig.operationId ?? "the expected operation"}.`;
        why = op?.params.some((p) => p.name === "cursor")
          ? `The docs do not say which parameter fetches the next page; the API uses \`cursor\` with the previous page's \`next_cursor\`.`
          : "The docs do not say how to perform this step.";
        fix = op?.params.some((p) => p.name === "cursor")
          ? "Pass the previous page's `next_cursor` as the `cursor` query parameter until `has_more` is false."
          : `Document ${op ? `${op.method} ${op.pathTemplate}` : "the operation"} with an example.`;
        category = "ambiguous";
        break;
      default:
        category = changed ? "incorrect" : "ambiguous";
    }
    const conf = Math.min(0.95, 0.5 + (best ? Math.min(best.s, 6) / 15 : 0) + (changed ? 0.1 : 0));
    return {
      chunk_id: pick.chunk.id,
      quote: pick.line,
      interpretation,
      why_wrong: why,
      category,
      suggested_fix: fix,
      confidence: Math.round(conf * 100) / 100,
    };
  }
}

/** The LLM explainer (spec 6.6 step 3): one structured-output call through the AI SDK. */
/** Tries the model first; if the call fails (credits, rate limits, timeouts) the heuristic answers instead. */
export class FallbackExplainer implements Explainer {
  readonly id: string;
  failures = 0;
  constructor(
    private primary: Explainer,
    private fallback: Explainer = new HeuristicExplainer(),
  ) {
    this.id = primary.id;
  }
  get usage() {
    return this.primary.usage;
  }
  async explain(input: ExplainInput): Promise<Explanation> {
    // after two failed calls in a run, stop paying for more attempts
    if (this.failures < 2) {
      try {
        return await this.primary.explain(input);
      } catch (e) {
        this.failures++;
        console.warn(`explainer ${this.primary.id} failed, using the heuristic: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return this.fallback.explain(input);
  }
}

export class AiSdkExplainer implements Explainer {
  readonly usage = { inputTokens: 0, outputTokens: 0 };
  constructor(
    readonly id: string,
    private model: unknown,
  ) {}
  async explain(input: ExplainInput): Promise<Explanation> {
    const { generateText, Output } = await import("ai");
    const { evidence, candidates, expectedOperation: op } = input;
    const prompt = [
      `Task: ${evidence.taskPrompt}`,
      `Failure: ${evidence.verdict} (${evidence.signature})`,
      evidence.request ? `Agent request: ${evidence.request.method} ${evidence.request.url}\n${evidence.request.body ?? ""}` : "Agent made no matching request.",
      `Violations: ${evidence.violations.map((v) => `${v.type} at ${v.pointer}: ${v.detail}`).join("; ") || "none"}`,
      op ? `Expected operation: ${op.method} ${op.pathTemplate}\n${JSON.stringify({ params: op.params, requestBody: op.requestBody, security: op.security })}` : "",
      "Candidate passages:",
      ...candidates.map((c) => `<chunk id="${c.chunk.id}" file="${c.chunk.filePath ?? c.chunk.url ?? ""}" heading="${c.chunk.headingPath.join(" > ")}">\n${c.chunk.text}\n</chunk>`),
      input.retryReason ? `Your previous answer was rejected: ${input.retryReason}. The quote must be copied exactly from one chunk.` : "",
    ].join("\n\n");
    const res = await generateText({
      model: this.model as any,
      system:
        "You explain why AI agents misread API documentation. Pick the passage the agent relied on, quote it exactly (a contiguous substring of that chunk), and propose replacement text that would prevent the mistake.",
      prompt,
      output: Output.object({ schema: ExplanationSchema }),
    } as any);
    const u = (res as any).totalUsage ?? (res as any).usage ?? {};
    this.usage.inputTokens += u.inputTokens ?? 0;
    this.usage.outputTokens += u.outputTokens ?? 0;
    return (res as any).output as Explanation;
  }
}

/* ------------------------------------------------------------------------------------------------ */

export interface FindingCluster {
  /** stable within a run: F-<n> */
  id: string;
  signature: string;
  operationId?: string;
  violation: string;
  token: string;
  chunkId: string | null;
  scope: "docs" | "model" | "single_model";
  taskIds: string[];
  /** per model: failing trials with this signature / head repeats */
  models: Record<string, { failing: number; total: number }>;
  attribution: Attribution | null;
  trialIds: string[];
}

/**
 * Step 5: group findings by failure signature, then by attributed chunk (A6). The representative
 * attribution is the most confident verified one.
 */
export function clusterFindings(
  attributions: Attribution[],
  totals: Map<string, Map<string, number>>, // taskId -> model -> head repeats (non-ENV_ERROR)
  scopeOf: (signature: string, taskId: string) => FindingCluster["scope"],
  /** every failing trial, by `${taskId}|${model}|${signature}`: only a sample of them is explained */
  failingCounts?: Map<string, number>,
): FindingCluster[] {
  const groups = new Map<string, Attribution[]>();
  for (const a of attributions) {
    const key = `${a.signature}#${a.chunk?.id ?? "-"}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(a);
  }
  const out: FindingCluster[] = [];
  for (const [, as] of [...groups].sort(([x], [y]) => x.localeCompare(y))) {
    const sig = parseSignature(as[0]!.signature);
    const taskIds = [...new Set(as.map((a) => a.taskId))].sort();
    const models: FindingCluster["models"] = {};
    for (const a of as) {
      models[a.model] ??= { failing: 0, total: 0 };
      models[a.model]!.failing++;
    }
    for (const m of Object.keys(models)) {
      models[m]!.total = taskIds.reduce((s, t) => s + (totals.get(t)?.get(m) ?? 0), 0);
      if (failingCounts) {
        const all = taskIds.reduce((s, t) => s + (failingCounts.get(`${t}|${m}|${as[0]!.signature}`) ?? 0), 0);
        models[m]!.failing = Math.max(models[m]!.failing, all);
      }
    }
    const best = [...as].sort((x, y) => (y.explanation?.confidence ?? -1) - (x.explanation?.confidence ?? -1))[0]!;
    out.push({
      id: "",
      signature: as[0]!.signature,
      operationId: sig.operationId,
      violation: sig.kind,
      token: sig.token,
      chunkId: as[0]!.chunk?.id ?? null,
      scope: scopeOf(as[0]!.signature, taskIds[0]!),
      taskIds,
      models,
      attribution: best.explanation ? best : null,
      trialIds: as.map((a) => a.trialId),
    });
  }
  out.sort((a, b) => (a.scope === "docs" ? 0 : 1) - (b.scope === "docs" ? 0 : 1) || sum(b) - sum(a));
  out.forEach((c, i) => (c.id = `F-${String(i + 1).padStart(4, "0")}`));
  return out;
}
const sum = (c: FindingCluster) => Object.values(c.models).reduce((s, m) => s + m.failing, 0);
