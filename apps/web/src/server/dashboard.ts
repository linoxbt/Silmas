import { docsHeatmap } from "@silmas/analysis";
import { hashToken } from "@silmas/core";
import {
  and,
  apiTokens,
  desc,
  eq,
  findings,
  inArray,
  projects,
  regressions,
  retrievalEvents,
  runs,
  runStages,
  taskResults,
  trials,
  type Db,
} from "@silmas/db";

/** Read models for the dashboard (spec 9.3). Every query is scoped to the viewer's org. */
export interface Viewer {
  orgId: string;
  projectId: string | null;
}

export async function viewerForToken(db: Db, token: string | undefined): Promise<Viewer | null> {
  if (!token) return null;
  const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(token)) });
  return row ? { orgId: row.orgId, projectId: row.projectId } : null;
}

const visible = (v: Viewer, p: { orgId: string; id?: string; projectId?: string }) =>
  p.orgId === v.orgId && (!v.projectId || v.projectId === (p.projectId ?? p.id));

export async function listProjects(db: Db, v: Viewer) {
  const rows = await db.select().from(projects).where(eq(projects.orgId, v.orgId)).orderBy(projects.slug);
  const out = [];
  for (const p of rows.filter((p) => visible(v, p))) {
    const [last] = await db.select().from(runs).where(eq(runs.projectId, p.id)).orderBy(desc(runs.createdAt)).limit(1);
    out.push({ project: p, lastRun: last ?? null });
  }
  return out;
}

export async function projectPage(db: Db, v: Viewer, idOrSlug: string) {
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.orgId, v.orgId), idOrSlug.startsWith("prj_") ? eq(projects.id, idOrSlug) : eq(projects.slug, idOrSlug)),
  });
  if (!project || !visible(v, project)) return null;
  const recent = await db.select().from(runs).where(eq(runs.projectId, project.id)).orderBy(desc(runs.createdAt)).limit(50);
  const baseline = recent.find((r) => r.kind === "baseline" && r.status === "completed") ?? null;
  // docs heatmap over the most recent completed run: which chunks failing trials read
  const latest = recent.find((r) => r.status === "completed");
  let heatmap: { chunkId: string; failing: number; total: number; rate: number }[] = [];
  if (latest) {
    const ts = await db.select({ id: trials.id, verdict: trials.verdict }).from(trials).where(eq(trials.runId, latest.id));
    const ids = ts.map((t) => t.id);
    const events = ids.length ? await db.select().from(retrievalEvents).where(inArray(retrievalEvents.trialId, ids)) : [];
    const byTrial = new Map<string, string[]>();
    for (const e of events) byTrial.set(e.trialId, [...(byTrial.get(e.trialId) ?? []), ...e.chunkIds]);
    const m = docsHeatmap(ts.filter((t) => t.verdict !== "ENV_ERROR").map((t) => ({ failing: t.verdict !== "PASS", chunkIds: byTrial.get(t.id) ?? [] })));
    heatmap = [...m]
      .map(([chunkId, e]) => ({ chunkId, ...e, rate: e.total ? e.failing / e.total : 0 }))
      .sort((a, b) => b.failing - a.failing || b.rate - a.rate)
      .slice(0, 25);
  }
  return { project, runs: recent, baseline, heatmap, heatmapRunId: latest?.id ?? null };
}

export async function runPage(db: Db, v: Viewer, id: string) {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, id) });
  if (!run || !visible(v, run)) return null;
  const project = (await db.query.projects.findFirst({ where: eq(projects.id, run.projectId) }))!;
  const [stages, results, regs, fs] = await Promise.all([
    db.select().from(runStages).where(eq(runStages.runId, id)),
    db.select().from(taskResults).where(eq(taskResults.runId, id)),
    db.select().from(regressions).where(eq(regressions.runId, id)),
    db.select().from(findings).where(eq(findings.runId, id)).orderBy(findings.number),
  ]);
  const baselineResults = run.baselineRunId ? await db.select().from(taskResults).where(eq(taskResults.runId, run.baselineRunId)) : [];
  const profiles = [...new Set(results.map((r) => r.profileId))].sort();
  const tasks = [...new Set(results.map((r) => r.taskId))].sort().map((taskId) => {
    const reg = regs.find((r) => r.taskId === taskId);
    const per = profiles.map((p) => {
      const h = results.find((r) => r.taskId === taskId && r.profileId === p);
      const b = baselineResults.find((r) => r.taskId === taskId && r.profileId === p);
      return {
        profileId: p,
        head: h ? { pass: h.passes, n: h.passes + h.fails } : null,
        base: b ? { pass: b.passes, n: b.passes + b.fails } : null,
        reused: h?.reused ?? false,
      };
    });
    return { taskId, status: reg?.status ?? (per.some((x) => x.reused) ? "reused" : "pass"), pValue: reg?.pValue ?? null, per };
  });
  const order = ["gating", "model_specific", "new_failure_mode", "watch", "unstable", "failing_baseline", "improvement", "unchanged", "pass", "reused"];
  const rank = (s: string) => (order.includes(s) ? order.indexOf(s) : order.length);
  tasks.sort((a, b) => rank(a.status) - rank(b.status) || a.taskId.localeCompare(b.taskId));
  return { run, project, stages, tasks, profiles, findings: fs, summary: (run.summary ?? {}) as Record<string, any> };
}

export async function trialPage(db: Db, v: Viewer, runId: string, trialId: string) {
  const trial = await db.query.trials.findFirst({ where: and(eq(trials.id, trialId), eq(trials.runId, runId)) });
  if (!trial || !visible(v, { orgId: trial.orgId })) return null;
  const run = (await db.query.runs.findFirst({ where: eq(runs.id, runId) }))!;
  if (!visible(v, run)) return null;
  const siblings = await db
    .select({ id: trials.id, profileId: trials.profileId, repeat: trials.repeat, verdict: trials.verdict })
    .from(trials)
    .where(and(eq(trials.runId, runId), eq(trials.taskId, trial.taskId)))
    .orderBy(trials.profileId, trials.repeat);
  return { trial, run, siblings };
}

export const pct = (pass: number, n: number) => (n ? `${Math.round((pass / n) * 100)}%` : "–");
