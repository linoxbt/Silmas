import { countsInPassRate, isPass, type CheckConclusion, type FindingScope, type RegressionStatus, type Verdict } from "@silmas/core";
import { dropPoints, dropsAtLeast, fisherLower, fisherUpper } from "./fisher";

/** One trial as the regression engine sees it. */
export interface TrialOutcome {
  taskId: string;
  /** the model the profile runs (cross-model rule counts distinct models) */
  model: string;
  verdict: Verdict;
  /** A6 failure signature; null for PASS and ENV_ERROR */
  signature: string | null;
}

export interface GatingOptions {
  alpha: number;
  min_drop_pct: number;
  model_specific_gates: boolean;
  fail_on: "regression" | "any-failure" | "never";
}

export const DEFAULT_GATING: GatingOptions = { alpha: 0.1, min_drop_pct: 20, model_specific_gates: false, fail_on: "regression" };

export interface Counts {
  pass: number;
  n: number;
}

export interface SignatureStat {
  signature: string;
  /** per model: trials showing the signature / non-ENV_ERROR head repeats */
  perModel: Record<string, { count: number; n: number }>;
  /** A6: at least min(2, M) models show it in >= 40% of their repeats */
  docsAttributed: boolean;
  /** never seen in the baseline of this task (6.7 "new failure modes") */
  isNew: boolean;
}

export interface TaskComparison {
  taskId: string;
  status: RegressionStatus;
  scope: FindingScope | null;
  baseline: Counts | null;
  head: Counts;
  perModel: { model: string; baseline: Counts | null; head: Counts }[];
  /** one-sided p for a drop (or a rise, for improvements) */
  p: number | null;
  dropPct: number | null;
  signatures: SignatureStat[];
  newFailureModes: string[];
  /** A3/A5 band of the pooled baseline */
  baselineBand: "stable" | "unstable" | "failing" | "none";
  /** head trials were reused from the baseline (6.8) */
  reused: boolean;
  /** a gate demoted to "watch" by the false discovery control across tasks */
  fdrAdjusted?: boolean;
}

export interface RunComparison {
  tasks: TaskComparison[];
  conclusion: CheckConclusion;
  models: string[];
  /** A6: one model, docs problems and model quirks were not separated */
  singleModel: boolean;
  summary: Record<RegressionStatus, number>;
}

const counts = (ts: TrialOutcome[]): Counts => {
  const valid = ts.filter((t) => countsInPassRate(t.verdict));
  return { pass: valid.filter((t) => isPass(t.verdict)).length, n: valid.length };
};

const groupBy = <T>(xs: T[], key: (x: T) => string) => {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(x);
  }
  return m;
};

/** A5, integer form: unstable iff base_n < 5 * base_pass < 4 * base_n; failing iff 5 * base_pass <= base_n. */
export function baselineBand(c: Counts | null): TaskComparison["baselineBand"] {
  if (!c || c.n === 0) return "none";
  if (5 * c.pass <= c.n) return "failing";
  if (5 * c.pass < 4 * c.n) return "unstable";
  return "stable";
}

/** A6 signature stats for one task's head trials. */
export function signatureStats(head: TrialOutcome[], baseline: TrialOutcome[], models: string[]): SignatureStat[] {
  const valid = head.filter((t) => countsInPassRate(t.verdict));
  const nByModel = new Map<string, number>();
  for (const t of valid) nByModel.set(t.model, (nByModel.get(t.model) ?? 0) + 1);
  const baseSigs = new Set(baseline.map((t) => t.signature).filter(Boolean));
  const need = Math.min(2, models.length);
  const out: SignatureStat[] = [];
  for (const [sig, ts] of groupBy(valid.filter((t) => t.signature && !isPass(t.verdict)), (t) => t.signature!)) {
    const perModel: SignatureStat["perModel"] = {};
    for (const t of ts) {
      perModel[t.model] ??= { count: 0, n: nByModel.get(t.model) ?? 0 };
      perModel[t.model]!.count++;
    }
    // >= 40% of a model's non-ENV_ERROR repeats, in integers: count * 5 >= n * 2
    const strong = Object.values(perModel).filter((c) => c.n > 0 && c.count * 5 >= c.n * 2).length;
    out.push({ signature: sig, perModel, docsAttributed: models.length > 1 && strong >= need, isNew: baseline.length > 0 && !baseSigs.has(sig) });
  }
  return out.sort((a, b) => total(b) - total(a) || a.signature.localeCompare(b.signature));
}
const total = (s: SignatureStat) => Object.values(s.perModel).reduce((a, c) => a + c.count, 0);

/** Compare one task (spec 6.7 with A3 to A6). */
export function compareTask(
  taskId: string,
  head: TrialOutcome[],
  baseline: TrialOutcome[] | null,
  models: string[],
  opts: GatingOptions = DEFAULT_GATING,
  reused = false,
): TaskComparison {
  const h = counts(head);
  const b = baseline ? counts(baseline) : null;
  const perModel = models.map((model) => ({
    model,
    head: counts(head.filter((t) => t.model === model)),
    baseline: baseline ? counts(baseline.filter((t) => t.model === model)) : null,
  }));
  const signatures = signatureStats(head, baseline ?? [], models);
  const newFailureModes = signatures.filter((s) => s.isNew).map((s) => s.signature);
  const band = baselineBand(b);
  const base: Omit<TaskComparison, "status" | "scope" | "p" | "dropPct"> = {
    taskId, baseline: b, head: h, perModel, signatures, newFailureModes, baselineBand: band, reused,
  };
  const singleModel = models.length === 1;
  const withNew = (status: RegressionStatus, extra: Partial<TaskComparison> = {}): TaskComparison => ({
    ...base,
    status,
    scope: null,
    p: null,
    dropPct: null,
    ...extra,
  });

  if (!b || b.n === 0 || h.n === 0) return withNew(newFailureModes.length ? "new_failure_mode" : "unchanged");

  const lower = h.pass * b.n < b.pass * h.n; // condition 1, exact
  const pDrop = fisherLower(b.pass, b.n, h.pass, h.n);
  const drop = dropPoints(b.pass, b.n, h.pass, h.n);
  const bigDrop = dropsAtLeast(b.pass, b.n, h.pass, h.n, opts.min_drop_pct);

  // significant increases are reported as fixes, from any baseline band (6.7)
  const pRise = fisherUpper(b.pass, b.n, h.pass, h.n);
  if (h.pass * b.n > b.pass * h.n && pRise < opts.alpha && dropsAtLeast(h.pass, h.n, b.pass, b.n, opts.min_drop_pct))
    return withNew("improvement", { p: pRise, dropPct: drop });

  if (band === "failing") return withNew("failing_baseline", { p: pDrop, dropPct: drop });
  // a flaky baseline hides small drops, but not a collapse: twice the usual drop, and significant, still gates
  const collapse = lower && pDrop < opts.alpha && dropsAtLeast(b.pass, b.n, h.pass, h.n, Math.min(100, 2 * opts.min_drop_pct));
  if (band === "unstable" && !collapse) return withNew("unstable", { p: pDrop, dropPct: drop });

  if (lower && pDrop < opts.alpha && bigDrop) {
    // condition 4 (A4): at least one documentation-attributed signature; waived with one model (A6)
    if (singleModel) return withNew("gating", { scope: "single_model", p: pDrop, dropPct: drop });
    const docs = signatures.some((s) => s.docsAttributed);
    return withNew(docs ? "gating" : "model_specific", { scope: docs ? "docs" : "model", p: pDrop, dropPct: drop });
  }
  if (lower && (pDrop < opts.alpha || bigDrop)) return withNew("watch", { p: pDrop, dropPct: drop });

  if (newFailureModes.length) return withNew("new_failure_mode", { p: pDrop, dropPct: drop });
  return withNew("unchanged", { p: pDrop, dropPct: drop });
}

/** Compare a head run against its baseline, task by task, and derive the check conclusion. */
export function compareRuns(
  head: TrialOutcome[],
  baseline: TrialOutcome[] | null,
  opts: GatingOptions = DEFAULT_GATING,
  reusedTasks: Set<string> = new Set(),
): RunComparison {
  const models = [...new Set([...head, ...(baseline ?? [])].map((t) => t.model))].sort();
  const headBy = groupBy(head, (t) => t.taskId);
  const baseBy = baseline ? groupBy(baseline, (t) => t.taskId) : new Map<string, TrialOutcome[]>();
  const ids = [...new Set([...headBy.keys(), ...reusedTasks])].sort();
  const tasks = controlFalseDiscoveries(
    ids.map((id) =>
      reusedTasks.has(id) && !headBy.has(id)
        ? compareTask(id, baseBy.get(id) ?? [], baseBy.get(id) ?? [], models, opts, true)
        : compareTask(id, headBy.get(id) ?? [], baseline ? (baseBy.get(id) ?? null) : null, models, opts),
    ),
    opts.alpha,
  );
  const summary = Object.fromEntries(
    (["gating", "model_specific", "watch", "unstable", "failing_baseline", "improvement", "new_failure_mode", "unchanged"] as const).map((s) => [
      s,
      tasks.filter((t) => t.status === s).length,
    ]),
  ) as Record<RegressionStatus, number>;
  return { tasks, models, singleModel: models.length === 1, summary, conclusion: conclusionFor(tasks, opts) };
}

/**
 * Many tasks are tested at once, so some would cross alpha by chance: with 50 healthy tasks at
 * alpha 0.1, a false gate on most pull requests. The Benjamini-Hochberg procedure over the tasks
 * that ran keeps the expected share of false gates at alpha; gates that don't survive become
 * "watch". Collapses (tiny p-values) pass untouched.
 */
export function controlFalseDiscoveries(tasks: TaskComparison[], alpha: number): TaskComparison[] {
  const tested = tasks.filter((t) => !t.reused && t.p !== null && t.baseline && t.baseline.n > 0);
  const m = tested.length;
  if (m <= 1) return tasks;
  const ps = tested.map((t) => t.p!).sort((a, b) => a - b);
  let cutoff = -1;
  ps.forEach((p, i) => {
    if (p <= ((i + 1) / m) * alpha) cutoff = p;
  });
  return tasks.map((t) =>
    (t.status === "gating" || t.status === "model_specific") && t.p !== null && t.p > cutoff ? { ...t, status: "watch", scope: null, fdrAdjusted: true } : t,
  );
}

/** Check conclusion (6.7 as amended by A4). */
export function conclusionFor(tasks: TaskComparison[], opts: GatingOptions): CheckConclusion {
  if (opts.fail_on === "never") return tasks.some((t) => t.status !== "unchanged" && t.status !== "improvement") ? "neutral" : "success";
  const gates = tasks.some((t) => t.status === "gating" || (t.status === "model_specific" && opts.model_specific_gates));
  if (gates) return "failure";
  if (opts.fail_on === "any-failure" && tasks.some((t) => !t.reused && t.head.pass < t.head.n)) return "failure";
  const notable = tasks.some((t) => ["watch", "model_specific", "new_failure_mode"].includes(t.status) || t.newFailureModes.length > 0);
  return notable ? "neutral" : "success";
}
