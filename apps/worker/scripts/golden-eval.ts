import { writeFile } from "node:fs/promises";
import { evaluateGolden, goldenMarkdown } from "../src/golden-eval";
import { GOLDEN_ROOT, listDefects, materializeGolden } from "@silmas/golden-api";

/** pnpm golden:eval [--out docs/golden-eval.md]: score the pipeline against every seeded defect. */
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : undefined;
const report = await evaluateGolden({ goldenRoot: GOLDEN_ROOT, defects: listDefects(), materialize: materializeGolden });
const md = goldenMarkdown(report);
if (out) await writeFile(out, md);
process.stdout.write(md);
process.exitCode = report.totals.detected === report.totals.defects && report.clean.gating.length === 0 ? 0 : 1;
