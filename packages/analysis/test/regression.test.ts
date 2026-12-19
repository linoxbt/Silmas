import { describe, expect, it } from "vitest";
import type { Verdict } from "@silmas/core";
import { HashingEmbedder } from "@silmas/ingest";
import { parseTask } from "@silmas/core";
import {
  baselineBand,
  compareRuns,
  compareTask,
  dropsAtLeast,
  fisherLower,
  selectImpactedTasks,
  type TrialOutcome,
} from "../src";

const gates = (bp: number, bn: number, hp: number, hn: number) =>
  hp * bn < bp * hn && fisherLower(bp, bn, hp, hn) < 0.1 && dropsAtLeast(bp, bn, hp, hn, 20);

describe("Fisher and the A3 tables", () => {
  // [basePass, baseN, headPass, headN, p, gates]
  const three: [number, number, number, number, number, boolean][] = [
    [30, 30, 13, 15, 0.106, false], [30, 30, 12, 15, 0.032, true], [30, 30, 11, 15, 0.009, true],
    [29, 30, 12, 15, 0.101, false], [29, 30, 11, 15, 0.036, true], [27, 30, 11, 15, 0.154, false],
    [27, 30, 10, 15, 0.068, true], [24, 30, 9, 15, 0.142, false], [24, 30, 8, 15, 0.067, true],
  ];
  const two: typeof three = [
    [20, 20, 9, 10, 0.333, false], [20, 20, 8, 10, 0.103, false], [20, 20, 7, 10, 0.03, true],
    [19, 20, 8, 10, 0.251, false], [19, 20, 7, 10, 0.095, true], [18, 20, 7, 10, 0.191, false],
    [18, 20, 6, 10, 0.076, true], [16, 20, 6, 10, 0.23, false], [16, 20, 5, 10, 0.104, false],
    [16, 20, 4, 10, 0.039, true],
  ];
  for (const [bp, bn, hp, hn, p, g] of [...three, ...two]) {
    it(`${bp}/${bn} -> ${hp}/${hn}: p=${p}, gates=${g}`, () => {
      expect(fisherLower(bp, bn, hp, hn)).toBeCloseTo(p, 3);
      expect(gates(bp, bn, hp, hn)).toBe(g);
    });
  }
  it("v1.0 5-vs-5 table values", () => {
    expect(fisherLower(5, 5, 0, 5)).toBeCloseTo(0.004, 3);
    expect(fisherLower(5, 5, 2, 5)).toBeCloseTo(0.083, 3);
    expect(fisherLower(4, 5, 1, 5)).toBeCloseTo(0.103, 3);
  });
  it("an exact 20-point drop meets the threshold in integer arithmetic", () => {
    expect(dropsAtLeast(30, 30, 12, 15, 20)).toBe(true);
    expect(dropsAtLeast(30, 30, 13, 15, 20)).toBe(false);
  });
  it("A5 bands use exclusive bounds", () => {
    expect(baselineBand({ pass: 24, n: 30 })).toBe("stable"); // exactly 80%
    expect(baselineBand({ pass: 23, n: 30 })).toBe("unstable");
    expect(baselineBand({ pass: 7, n: 30 })).toBe("unstable");
    expect(baselineBand({ pass: 6, n: 30 })).toBe("failing"); // exactly 20%
  });
});

const trials = (taskId: string, model: string, pass: number, fail: number, signature = "CONTRACT_VIOLATION|createCustomer|unknown_param|/body/name", verdict: Verdict = "CONTRACT_VIOLATION"): TrialOutcome[] => [
  ...Array.from({ length: pass }, () => ({ taskId, model, verdict: "PASS" as Verdict, signature: null })),
  ...Array.from({ length: fail }, () => ({ taskId, model, verdict, signature })),
];

describe("gating rule (A4, A6)", () => {
  const models3 = ["a/x", "b/y", "c/z"];
  const base3 = models3.flatMap((m) => trials("t", m, 10, 0));

  it("a failure two of three models share is a documentation-attributed gating regression", () => {
    const head = [...trials("t", "a/x", 1, 4), ...trials("t", "b/y", 2, 3), ...trials("t", "c/z", 5, 0)];
    const c = compareTask("t", head, base3, models3);
    expect(c.status).toBe("gating");
    expect(c.scope).toBe("docs");
    expect(c.signatures[0]!.docsAttributed).toBe(true);
    expect(c.newFailureModes).toHaveLength(1);
  });

  it("one model collapsing is model-specific, not gating (A4 example)", () => {
    const head = [...trials("t", "a/x", 0, 5), ...trials("t", "b/y", 5, 0), ...trials("t", "c/z", 5, 0)];
    const c = compareTask("t", head, base3, models3);
    expect(c.p!).toBeCloseTo(0.0025, 3);
    expect(c.status).toBe("model_specific");
    expect(compareRuns(head, base3).conclusion).toBe("neutral");
    expect(compareRuns(head, base3, { alpha: 0.1, min_drop_pct: 20, fail_on: "regression", model_specific_gates: true }).conclusion).toBe("failure");
  });

  it("two models must both fail the same way (M = 2)", () => {
    const models = ["a/x", "b/y"];
    const base = models.flatMap((m) => trials("t", m, 10, 0));
    const differ = [...trials("t", "a/x", 1, 4, "SIG|A"), ...trials("t", "b/y", 2, 3, "SIG|B")];
    expect(compareTask("t", differ, base, models).status).toBe("model_specific");
    const same = [...trials("t", "a/x", 1, 4, "SIG|A"), ...trials("t", "b/y", 2, 3, "SIG|A")];
    expect(compareTask("t", same, base, models).status).toBe("gating");
  });

  it("one model waives condition 4 and labels the finding single_model", () => {
    const c = compareTask("t", trials("t", "a/x", 1, 4), trials("t", "a/x", 10, 0), ["a/x"]);
    expect(c.status).toBe("gating");
    expect(c.scope).toBe("single_model");
  });

  it("ENV_ERROR trials are excluded from the counts", () => {
    const head = [...trials("t", "a/x", 5, 0), ...trials("t", "a/x", 0, 5, "ENV", "ENV_ERROR")];
    const c = compareTask("t", head, trials("t", "a/x", 10, 0), ["a/x"]);
    expect(c.head).toEqual({ pass: 5, n: 5 });
    expect(c.status).toBe("unchanged");
  });

  it("watch items, unstable and failing baselines, and improvements", () => {
    const m = ["a/x"];
    expect(compareTask("t", trials("t", "a/x", 3, 2), trials("t", "a/x", 5, 0), m).status).toBe("watch");
    expect(compareTask("t", trials("t", "a/x", 2, 3), trials("t", "a/x", 5, 5), m).status).toBe("unstable");
    // audit B17: a collapse on a flaky baseline (50% -> 0%) still gates
    expect(compareTask("t", trials("t", "a/x", 0, 10), trials("t", "a/x", 10, 10), m).status).toBe("gating");
    expect(compareTask("t", trials("t", "a/x", 0, 5), trials("t", "a/x", 1, 9), m).status).toBe("failing_baseline");
    expect(compareTask("t", trials("t", "a/x", 5, 0), trials("t", "a/x", 3, 7, "OLD"), m).status).toBe("improvement");
  });

  it("a new failure mode below the threshold is still reported and makes the check neutral", () => {
    const sig = "CONTRACT_VIOLATION|-|unknown_path|POST /v1/charges/{id}/refund";
    const run = compareRuns(trials("t", "a/x", 9, 1, sig), trials("t", "a/x", 10, 0));
    expect(run.tasks[0]!.status).toBe("new_failure_mode");
    expect(run.tasks[0]!.newFailureModes).toEqual([sig]);
    expect(run.conclusion).toBe("neutral");
    // a watch item still lists its new failure modes
    const watch = compareRuns(trials("t", "a/x", 4, 1, sig), trials("t", "a/x", 10, 0));
    expect(watch.tasks[0]!.status).toBe("watch");
    expect(watch.tasks[0]!.newFailureModes).toEqual([sig]);
  });

  it("fail_on never never fails; no regressions succeed", () => {
    const head = [...trials("t", "a/x", 0, 5)];
    expect(compareRuns(head, trials("t", "a/x", 10, 0), { alpha: 0.1, min_drop_pct: 20, model_specific_gates: false, fail_on: "never" }).conclusion).toBe("neutral");
    expect(compareRuns(trials("t", "a/x", 5, 0), trials("t", "a/x", 10, 0)).conclusion).toBe("success");
  });
});

describe("impacted-task selection (6.8)", () => {
  const task = (id: string, op: string, prompt: string, always = false) =>
    parseTask(`id: ${id}\ntitle: ${id}\nprompt: ${JSON.stringify(prompt)}\nalways_run: ${always}\nexpect:\n  steps:\n    - operation: ${op}\n`);
  const tasks = [
    task("a", "createCustomer", "create a customer named Ada"),
    task("b", "createRefund", "refund a charge in full"),
    task("c", "listInvoices", "list every invoice for the month"),
    task("d", "getCustomer", "smoke", true),
  ];
  it("selects by read chunks, changed operations, nearby new text and always_run", async () => {
    const s = await selectImpactedTasks({
      tasks,
      baselineReads: new Map([["a", new Set(["chk_1"])], ["b", new Set(["chk_2"])], ["c", new Set(["chk_3"])], ["d", new Set()]]),
      changedChunkIds: ["chk_1"],
      changedOperationIds: ["createRefund"],
      addedChunks: [{ id: "chk_new", text: "Invoices: list every invoice for a month with GET /v1/invoices" }],
      embedder: new HashingEmbedder(),
      topK: 1,
    });
    const by = Object.fromEntries(s.selected.map((x) => [x.taskId, x.reasons.map((r) => r.kind)]));
    expect(by).toEqual({
      a: ["read_changed_chunk"],
      b: ["operation_changed"],
      c: ["near_added_chunk"],
      d: ["always_run"],
    });
    expect(s.reused).toEqual([]);
  });
  it("unaffected tasks reuse their baseline", async () => {
    const s = await selectImpactedTasks({
      tasks,
      baselineReads: new Map(tasks.map((t) => [t.id, new Set(["chk_x"])])),
      changedChunkIds: [],
      changedOperationIds: [],
      addedChunks: [],
    });
    expect(s.selected.map((x) => x.taskId)).toEqual(["d"]);
    expect(s.reused).toEqual(["a", "b", "c"]);
  });
});

describe("audit B17: false discovery control across tasks", () => {
  it("demotes a borderline gate among many healthy tasks, keeps a collapse", () => {
    const head: TrialOutcome[] = [];
    const base: TrialOutcome[] = [];
    for (let i = 0; i < 30; i++) {
      head.push(...trials(`ok${i}`, "a/x", 9, 1));
      base.push(...trials(`ok${i}`, "a/x", 19, 1));
    }
    head.push(...trials("borderline", "a/x", 6, 4), ...trials("collapse", "a/x", 0, 10));
    base.push(...trials("borderline", "a/x", 19, 1), ...trials("collapse", "a/x", 20, 0));
    const run = compareRuns(head, base);
    const by = (id: string) => run.tasks.find((t) => t.taskId === id)!;
    expect(by("collapse").status).toBe("gating");
    expect(by("borderline").status).toBe("watch");
    expect(by("borderline").fdrAdjusted).toBe(true);
  });
});
