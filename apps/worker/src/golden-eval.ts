import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { runLocal, type LocalRunOptions } from "./local-run";

/**
 * Golden-suite evaluation (spec 13): run Silmas on the clean golden API and on each seeded defect,
 * and score detection (gating tasks vs expected), attribution (file, heading, quote) and false
 * positives. This is the acceptance gate for changes to agents, verification and attribution.
 */
export interface DefectScore {
  defect: string;
  description: string;
  conclusion: string;
  expectedTasks: string[];
  gatingTasks: string[];
  missed: string[];
  unexpected: string[];
  detected: boolean;
  verdictOk: boolean;
  attribution: { file: boolean; heading: boolean; quote: boolean; got?: string };
}

export interface GoldenReport {
  clean: { conclusion: string; gating: string[]; findings: number };
  defects: DefectScore[];
  totals: { detected: number; attributed: number; defects: number; falsePositiveTasks: number; taskRecall: number; taskPrecision: number };
  durationMs: number;
}

interface Expected {
  description: string;
  regressed_tasks: string[];
  verdict: string;
  affects_all?: boolean;
  passage: { file: string; heading?: string; quote_contains?: string };
}

export async function evaluateGolden(o: {
  goldenRoot: string;
  defects: string[];
  materialize: (defect?: string) => Promise<string>;
  repeats?: number;
  baseRepeats?: number;
  run?: Partial<LocalRunOptions>;
}): Promise<GoldenReport> {
  const started = Date.now();
  const common = { offline: true, repeats: o.repeats ?? 3, baseRepeats: o.baseRepeats ?? 5, ...o.run };
  const clean = await runLocal({ root: await o.materialize(), baseRoot: o.goldenRoot, ...common });
  const cleanGating = clean.comparison.tasks.filter((t) => t.status === "gating").map((t) => t.taskId);
  const defects: DefectScore[] = [];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const defect of o.defects) {
    const exp = parse(await readFile(join(o.goldenRoot, "defects", defect, "expected.yaml"), "utf8")) as Expected;
    const res = await runLocal({ root: await o.materialize(defect), baseRoot: o.goldenRoot, ...common });
    const gating = res.comparison.tasks.filter((t) => t.status === "gating").map((t) => t.taskId).sort();
    const expected = [...exp.regressed_tasks].sort();
    const missed = expected.filter((t) => !gating.includes(t));
    // a defect that breaks every task (affects_all) has no unexpected tasks
    const unexpected = exp.affects_all ? [] : gating.filter((t) => !expected.includes(t));
    tp += expected.length - missed.length;
    fn += missed.length;
    fp += unexpected.length;
    const docs = res.findings.filter((f) => f.attribution?.explanation && expected.some((t) => f.taskIds.includes(t)));
    const best = docs.find((f) => f.attribution!.chunk?.filePath === exp.passage.file) ?? docs[0];
    const a = best?.attribution;
    const heading = a?.chunk?.headingPath ?? [];
    defects.push({
      defect,
      description: exp.description,
      conclusion: res.check.conclusion,
      expectedTasks: expected,
      gatingTasks: gating,
      missed,
      unexpected,
      detected: res.check.conclusion === "failure" && missed.length < expected.length,
      verdictOk: res.comparison.tasks.some((t) => expected.includes(t.taskId) && t.signatures.some((s) => s.signature.startsWith(`${exp.verdict}|`))),
      attribution: {
        file: a?.chunk?.filePath === exp.passage.file,
        heading: !exp.passage.heading || heading.at(-1) === exp.passage.heading,
        quote: !exp.passage.quote_contains || (a?.explanation?.quote ?? "").includes(exp.passage.quote_contains),
        got: a?.chunk ? `${a.chunk.filePath}${a.quoteLine ? `:${a.quoteLine}` : ""} > ${heading.join(" > ")}` : undefined,
      },
    });
  }
  fp += cleanGating.length;
  const attributed = defects.filter((d) => d.attribution.file && d.attribution.heading && d.attribution.quote).length;
  return {
    clean: { conclusion: clean.check.conclusion, gating: cleanGating, findings: clean.findings.length },
    defects,
    totals: {
      defects: defects.length,
      detected: defects.filter((d) => d.detected).length,
      attributed,
      falsePositiveTasks: fp,
      taskRecall: tp + fn ? tp / (tp + fn) : 1,
      taskPrecision: tp + fp ? tp / (tp + fp) : 1,
    },
    durationMs: Date.now() - started,
  };
}

export function goldenMarkdown(r: GoldenReport) {
  const yes = (b: boolean) => (b ? "yes" : "**no**");
  const t = r.totals;
  const lines = [
    "# Golden suite evaluation",
    "",
    "> **What this measures.** These numbers come from Silmas's offline reference agents: scripted stand-ins that",
    "> read the docs and act on what they say, so every run is free and repeatable. They test the pipeline (ingest,",
    "> verification, statistics, attribution and reporting) end to end. They are not a measurement of how often real",
    "> models trip over these defects. On real Claude and GPT agents, Silmas has been checked live on one of them",
    "> (the renamed `customer_name` field), not yet on all six.",
    "",
    `Detected ${t.detected}/${t.defects} defects, attributed ${t.attributed}/${t.defects} to the right passage. Task recall ${(t.taskRecall * 100).toFixed(0)}%, precision ${(t.taskPrecision * 100).toFixed(0)}%, ${t.falsePositiveTasks} false-positive gating tasks. Clean run: ${r.clean.conclusion}${r.clean.gating.length ? ` (gating: ${r.clean.gating.join(", ")})` : ""}.`,
    "",
    "| Defect | Detected | Verdict | Missed tasks | Extra tasks | File | Heading | Quote | Attributed to |",
    "|---|---|---|---|---|---|---|---|---|",
    ...r.defects.map(
      (d) =>
        `| ${d.defect} | ${yes(d.detected)} | ${yes(d.verdictOk)} | ${d.missed.join(", ") || "–"} | ${d.unexpected.join(", ") || "–"} | ${yes(d.attribution.file)} | ${yes(d.attribution.heading)} | ${yes(d.attribution.quote)} | ${d.attribution.got ?? "–"} |`,
    ),
    "",
    `Offline reference agents; ${Math.round(r.durationMs / 1000)}s.`,
  ];
  return lines.join("\n") + "\n";
}
