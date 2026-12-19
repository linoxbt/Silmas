import { docsHeatmap } from "@silmas/analysis";
import { hashToken, newId, normalizeScopes, roleForScopes, sealSecret, type Kms } from "@silmas/core";
import { SESSION_PREFIX, sessionForToken } from "@silmas/github";
import {
  and,
  apiTokens,
  chunks,
  desc,
  eq,
  feedback,
  findings,
  inArray,
  projects,
  regressions,
  retrievalEvents,
  runs,
  runStages,
  secrets,
  sql,
  taskResults,
  trials,
  type Db,
} from "@silmas/db";

/** Read models for the dashboard (spec 9.3). Every query is scoped to the viewer's org. */
export interface Viewer {
  orgId: string;
  projectId: string | null;
  /** set for people signed in with GitHub; API-token sessions have no user */
  userId?: string;
  /** owner, admin, member or viewer; a token sign-in acts with the role its scopes allow */
  role: string;
}

/** The cookie holds either a GitHub sign-in session (sls_…) or an org API token (slm_…). */
export async function viewerForToken(db: Db, token: string | undefined): Promise<Viewer | null> {
  if (!token) return null;
  if (token.startsWith(SESSION_PREFIX)) {
    const s = await sessionForToken(db, token);
    return s ? { orgId: s.orgId, projectId: null, userId: s.userId, role: s.role } : null;
  }
  const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(token)) });
  if (!row || (row.expiresAt && row.expiresAt <= new Date())) return null;
  return { orgId: row.orgId, projectId: row.projectId, role: roleForScopes(normalizeScopes(row.scopes)) };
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
  let heatmap: { chunkId: string; failing: number; total: number; rate: number; file: string | null; line: number | null; heading: string }[] = [];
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
      .slice(0, 25)
      .map((h) => ({ ...h, file: null as string | null, line: null as number | null, heading: "" }));
    // name each passage by file, line and heading, so people can find it
    if (heatmap.length) {
      const rows = await db
        .select({ id: chunks.id, filePath: chunks.filePath, lineStart: chunks.lineStart, headingPath: chunks.headingPath, title: chunks.title })
        .from(chunks)
        .where(and(eq(chunks.projectId, project.id), inArray(chunks.id, heatmap.map((h) => h.chunkId))));
      const byId = new Map(rows.map((r) => [r.id, r]));
      for (const h of heatmap) {
        const c = byId.get(h.chunkId);
        if (!c) continue;
        h.file = c.filePath;
        h.line = c.lineStart;
        h.heading = (c.headingPath.length ? c.headingPath : [c.title]).join(" › ");
      }
    }
  }
  // pass rate of the last 20 completed runs, oldest first, for the trend strip
  const done = recent.filter((r) => r.status === "completed").slice(0, 20).reverse();
  const totals = done.length
    ? await db
        .select({
          runId: taskResults.runId,
          passes: sql<number>`sum(${taskResults.passes})::int`,
          fails: sql<number>`sum(${taskResults.fails})::int`,
        })
        .from(taskResults)
        .where(inArray(taskResults.runId, done.map((r) => r.id)))
        .groupBy(taskResults.runId)
    : [];
  const byRun = new Map(totals.map((t) => [t.runId, t]));
  const trend = done
    .map((r) => {
      const t = byRun.get(r.id);
      const n = t ? t.passes + t.fails : 0;
      return { runId: r.id, kind: r.kind, ref: r.ref, createdAt: r.createdAt, passes: t?.passes ?? 0, n, rate: n ? (t!.passes / n) : null };
    })
    .filter((t) => t.rate !== null) as { runId: string; kind: string; ref: string | null; createdAt: Date; passes: number; n: number; rate: number }[];
  return { project, runs: recent, baseline, heatmap, heatmapRunId: latest?.id ?? null, trend };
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

/** One finding with every trial behind it, for its own page. */
export async function findingPage(db: Db, v: Viewer, runId: string, number: number) {
  const run = await db.query.runs.findFirst({ where: eq(runs.id, runId) });
  if (!run || !visible(v, run)) return null;
  const finding = await db.query.findings.findFirst({ where: and(eq(findings.runId, runId), eq(findings.number, number)) });
  if (!finding) return null;
  const project = (await db.query.projects.findFirst({ where: eq(projects.id, run.projectId) }))!;
  const ids = ((finding.evidence as { trialIds?: string[] }).trialIds ?? []).slice(0, 200);
  const evidence = ids.length
    ? await db
        .select({ id: trials.id, taskId: trials.taskId, profileId: trials.profileId, repeat: trials.repeat, verdict: trials.verdict, primaryCause: trials.primaryCause })
        .from(trials)
        .where(and(eq(trials.runId, runId), inArray(trials.id, ids)))
        .orderBy(trials.taskId, trials.profileId, trials.repeat)
    : [];
  return { run, project, finding, trials: evidence };
}

export const pct = (pass: number, n: number) => (n ? `${Math.round((pass / n) * 100)}%` : "–");

export async function recordFeedback(db: Db, v: Viewer, findingId: string, verdict: "useful" | "wrong", note?: string) {
  const f = await db.query.findings.findFirst({ where: eq(findings.id, findingId) });
  if (!f || f.orgId !== v.orgId) return false;
  const run = await db.query.runs.findFirst({ where: eq(runs.id, f.runId) });
  if (!run || !visible(v, run)) return false;
  await db.insert(feedback).values({ id: newId("fbk"), findingId, verdict, note: note?.slice(0, 2000) || null });
  return true;
}

export async function feedbackFor(db: Db, findingIds: string[]) {
  if (!findingIds.length) return new Map<string, { useful: number; wrong: number }>();
  const rows = await db.select().from(feedback).where(inArray(feedback.findingId, findingIds));
  const m = new Map<string, { useful: number; wrong: number }>();
  for (const r of rows) {
    const e = m.get(r.findingId) ?? { useful: 0, wrong: 0 };
    if (r.verdict === "useful") e.useful++;
    else e.wrong++;
    m.set(r.findingId, e);
  }
  return m;
}

export async function projectSecrets(db: Db, v: Viewer, projectId: string) {
  const p = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
  if (!p || !visible(v, p)) return null;
  return db.select({ name: secrets.name, createdAt: secrets.createdAt }).from(secrets).where(eq(secrets.projectId, projectId)).orderBy(secrets.name);
}

export async function putSecret(db: Db, kms: Kms, v: Viewer, projectId: string, name: string, value: string) {
  const p = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
  if (!p || !visible(v, p)) return "not found";
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) return "Names are letters, digits and underscores.";
  if (!value || value.length > 8192) return "The value must be 1 to 8192 characters.";
  const sealed = await sealSecret(kms, value);
  await db
    .insert(secrets)
    .values({ id: newId("sec"), orgId: p.orgId, projectId, name, ...sealed })
    .onConflictDoUpdate({ target: [secrets.projectId, secrets.name], set: { ciphertext: sealed.ciphertext, dekWrapped: sealed.dekWrapped, kmsKeyId: sealed.kmsKeyId, createdAt: new Date() } });
  return null;
}

export async function deleteSecret(db: Db, v: Viewer, projectId: string, name: string) {
  const p = await db.query.projects.findFirst({ where: eq(projects.id, projectId) });
  if (!p || !visible(v, p)) return;
  await db.delete(secrets).where(and(eq(secrets.projectId, projectId), eq(secrets.name, name)));
}
