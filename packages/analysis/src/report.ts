import type { CheckConclusion } from "@silmas/core";
import type { FindingCluster } from "./attribution";
import type { RunComparison, TaskComparison } from "./regression";

export interface ReportInput {
  runId: string;
  comparison: RunComparison;
  findings: FindingCluster[];
  repeats: number;
  reusedTasks: string[];
  reportUrl?: string;
  costUsd?: number;
  /** short model names for display, e.g. { "anthropic/claude-sonnet-5-5": "claude-sonnet" } */
  modelLabels?: Record<string, string>;
  /** the project has not enabled gating (fewer than two providers, A6) */
  gatingDisabledReason?: string;
}

export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: "notice" | "warning" | "failure";
  title: string;
  message: string;
  raw_details?: string;
}

export interface CheckRunOutput {
  name: string;
  conclusion: CheckConclusion;
  title: string;
  summary: string;
  text: string;
  annotations: CheckAnnotation[];
}

export const CHECK_RUN_NAME = "Silmas / agent integrations";
const MAX_SUMMARY = 65_000; // GitHub limits summary and text to 65535 characters

const rate = (c: { pass: number; n: number } | null) => (c ? `${c.pass}/${c.n}` : "-");
const fmtP = (p: number | null) => (p === null ? "" : p < 0.001 ? "p<0.001" : `p=${p.toFixed(3)}`);
const label = (m: string, labels?: Record<string, string>) => labels?.[m] ?? m.split("/").at(-1)!;

function headline(c: RunComparison, conclusion: CheckConclusion) {
  if (conclusion === "failure") return "Documentation regression detected";
  if (c.summary.model_specific) return "Model-specific regressions (not gating)";
  if (c.summary.new_failure_mode || c.summary.watch) return "Watch items found";
  if (c.summary.improvement) return "No regressions; some tasks improved";
  return "No regressions";
}

function findingLine(f: FindingCluster): string {
  const e = f.attribution?.explanation;
  if (!e) return `Unattributed: ${f.violation} ${f.token}`;
  return `${e.interpretation} ${e.why_wrong}`.replace(/\s+/g, " ").trim();
}

function where(f: FindingCluster) {
  const a = f.attribution;
  if (!a?.chunk) return null;
  const loc = a.chunk.filePath ? `${a.chunk.filePath}:${a.quoteLine ?? a.chunk.lineStart}` : (a.chunk.url ?? a.chunk.id);
  return `${loc} -> suggested fix attached`;
}

/** The check-run summary (spec 7.1, with the A3 example corrections). */
export function renderCheckRun(r: ReportInput): CheckRunOutput {
  const c = r.comparison;
  let conclusion = c.conclusion;
  if (r.gatingDisabledReason && conclusion === "failure") conclusion = "neutral";
  const ran = c.tasks.filter((t) => !t.reused);
  const trials = ran.reduce((s, t) => s + t.head.n, 0);
  const lines: string[] = [];
  lines.push(`**${headline(c, conclusion)}**`, "");
  lines.push(
    "```",
    `${ran.length} impacted tasks x ${c.models.length} model${c.models.length === 1 ? "" : "s"} x ${r.repeats} repeats = ${trials} trials` +
      (r.reusedTasks.length ? `    (${r.reusedTasks.length} tasks reused from baseline)` : ""),
  );
  const passed = ran.filter((t) => ["unchanged", "improvement"].includes(t.status)).length;
  lines.push(`  Passed            ${passed} tasks`);
  if (c.summary.gating) lines.push(`  Regressed         ${c.summary.gating} task${c.summary.gating === 1 ? "" : "s"}   (${c.singleModel ? "single model" : "documentation-attributed"})`);
  if (c.summary.model_specific) lines.push(`  Model-specific    ${c.summary.model_specific} task${c.summary.model_specific === 1 ? "" : "s"}   (not gating)`);
  if (c.summary.watch) lines.push(`  Watch             ${c.summary.watch}`);
  if (c.summary.new_failure_mode) lines.push(`  New failure mode  ${c.summary.new_failure_mode}`);
  if (c.summary.unstable || c.summary.failing_baseline) lines.push(`  Baseline health   ${c.summary.unstable} unstable, ${c.summary.failing_baseline} failing at baseline`);
  if (c.summary.improvement) lines.push(`  Improved          ${c.summary.improvement}`);
  lines.push("");

  const byTask = new Map<string, FindingCluster[]>();
  for (const f of r.findings) for (const t of f.taskIds) byTask.set(t, [...(byTask.get(t) ?? []), f]);
  const row = (mark: string, t: TaskComparison, extra: string) => `${mark} ${t.taskId.padEnd(32)} ${extra}`;
  for (const t of c.tasks.filter((x) => x.status === "gating" || x.status === "model_specific")) {
    lines.push(row(t.status === "gating" ? "x" : "~", t, `baseline ${rate(t.baseline)} -> head ${rate(t.head)}   ${fmtP(t.p)}`));
    const fs = byTask.get(t.taskId) ?? [];
    const f = fs.find((x) => x.scope === "docs") ?? fs[0];
    if (f) {
      lines.push(`    ${findingLine(f)}`);
      const w = where(f);
      if (w) lines.push(`    ${w}`);
    }
    lines.push(`    ${t.perModel.map((m) => `${label(m.model, r.modelLabels)} ${rate(m.head)} (baseline ${rate(m.baseline)})`).join("   ")}`);
  }
  for (const t of c.tasks.filter((x) => x.newFailureModes.length && x.status !== "gating" && x.status !== "model_specific")) {
    for (const sig of t.newFailureModes) {
      const f = r.findings.find((x) => x.signature === sig);
      const n = f ? Object.values(f.models).filter((m) => m.failing > 0).length : 0;
      const [, , kind, token] = sig.split("|");
      lines.push(row("!", t, `new ${kind === "unknown_path" ? "phantom" : kind}: ${token}${n ? ` (${n} model${n === 1 ? "" : "s"})` : ""}`));
    }
  }
  for (const t of c.tasks.filter((x) => x.status === "watch")) lines.push(row("?", t, `baseline ${rate(t.baseline)} -> head ${rate(t.head)}   ${fmtP(t.p)} (watch)`));
  for (const t of c.tasks.filter((x) => x.status === "improvement")) lines.push(row("+", t, `baseline ${rate(t.baseline)} -> head ${rate(t.head)}   fixed`));
  lines.push("```");
  if (c.singleModel) lines.push("", "_One model was tested, so documentation problems and model quirks were not separated (findings are labelled single-model)._");
  if (r.gatingDisabledReason) lines.push("", `_Gating is off: ${r.gatingDisabledReason}_`);
  if (r.costUsd !== undefined) lines.push("", `Cost: $${r.costUsd.toFixed(2)}`);
  if (r.reportUrl) lines.push("", `Full report: ${r.reportUrl}`);

  const text = renderFindingsMarkdown(r.findings, r.modelLabels);
  return {
    name: CHECK_RUN_NAME,
    conclusion,
    title: headline(c, conclusion),
    summary: lines.join("\n").slice(0, MAX_SUMMARY),
    text: text.slice(0, MAX_SUMMARY),
    annotations: annotationsFor(r.findings),
  };
}

/** Attributed finding cards (spec 6.6, "What an attributed finding looks like"). */
export function renderFindingsMarkdown(findings: FindingCluster[], labels?: Record<string, string>) {
  const out: string[] = [];
  for (const f of findings) {
    const a = f.attribution;
    const e = a?.explanation;
    const scope = f.scope === "docs" ? "documentation-attributed" : f.scope === "model" ? "model-specific" : "single model";
    const conf = e ? (e.confidence >= 0.75 ? "high" : e.confidence >= 0.5 ? "medium" : "low") + " confidence" : "unattributed";
    out.push(`### ${f.id}  ${f.signature.split("|")[0]}  (${scope}, ${conf})`, "");
    out.push(`- **Tasks:** ${f.taskIds.join(", ")}${f.operationId ? ` -> ${f.operationId}` : ""}`);
    out.push(`- **Models:** ${Object.entries(f.models).map(([m, c]) => `${label(m, labels)} ${c.failing}/${c.total}`).join("   ")}`);
    out.push(`- **Signature:** \`${f.signature}\``);
    if (e && a?.chunk) {
      const loc = a.chunk.filePath ? `${a.chunk.filePath} lines ${a.chunk.lineStart}-${a.chunk.lineEnd}` : (a.chunk.url ?? a.chunk.id);
      out.push(`- **Passage:** ${loc} (${a.chunk.headingPath.join(" > ")})`, "", `  > ${e.quote}`, "");
      out.push(`- **Agent read it as:** ${e.interpretation}`);
      out.push(`- **Why it is wrong:** ${e.why_wrong} (${e.category})`);
      out.push(`- **Fix:** ${e.suggested_fix}`);
    } else out.push("- Evidence only: no passage could be verified for this failure.");
    out.push("");
  }
  return out.join("\n");
}

/** Line annotations for repo-backed docs (spec 6.6), at most one per finding. */
export function annotationsFor(findings: FindingCluster[]): CheckAnnotation[] {
  const out: CheckAnnotation[] = [];
  for (const f of findings) {
    const a = f.attribution;
    if (!a?.chunk?.filePath || !a.explanation) continue;
    const line = a.quoteLine ?? a.chunk.lineStart;
    out.push({
      path: a.chunk.filePath,
      start_line: line,
      end_line: line,
      annotation_level: f.scope === "docs" ? "failure" : "warning",
      title: `${f.id}: ${f.signature.split("|")[0]} (${f.taskIds.length} task${f.taskIds.length === 1 ? "" : "s"})`,
      message: `${a.explanation.why_wrong}\nFix: ${a.explanation.suggested_fix}`,
      raw_details: a.explanation.quote,
    });
  }
  return out;
}

/** Batches of at most 50 annotations per API request (spec 7.1). */
export const annotationBatches = (a: CheckAnnotation[], size = 50) =>
  Array.from({ length: Math.ceil(a.length / size) }, (_, i) => a.slice(i * size, i * size + size));

/** Docs heatmap (6.9): how many failing trials read each chunk. */
export function docsHeatmap(trials: { failing: boolean; chunkIds: string[] }[]) {
  const m = new Map<string, { failing: number; total: number }>();
  for (const t of trials)
    for (const id of new Set(t.chunkIds)) {
      const e = m.get(id) ?? { failing: 0, total: 0 };
      e.total++;
      if (t.failing) e.failing++;
      m.set(id, e);
    }
  return m;
}
