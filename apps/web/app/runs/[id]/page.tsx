import Link from "next/link";
import { notFound } from "next/navigation";
import { appDeps } from "@/server/deps";
import { feedbackFor, pct, runPage } from "@/server/dashboard";
import { sendFeedback } from "@/server/actions";
import { requireViewer } from "@/server/session";
import { Badge, Rate, Shell, ago } from "@/components";

export const dynamic = "force-dynamic";

const STAGES = ["ingest", "select", "trials", "verify", "regress", "attribute", "report"];

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const viewer = await requireViewer();
  const data = await runPage(appDeps().db, viewer, id);
  if (!data) notFound();
  const { run, project, stages, tasks, profiles, findings, summary } = data;
  const stageStatus = new Map(stages.map((s) => [s.stage, s.status]));
  const counts = (summary.counts ?? {}) as Record<string, number>;
  const live = run.status === "queued" || run.status === "running";
  const votes = await feedbackFor(appDeps().db, findings.map((f) => f.id));
  return (
    <Shell>
      {live && <meta httpEquiv="refresh" content="5" />}
      <p className="sub">
        <Link href={`/projects/${project.slug}`}>{project.slug}</Link> / run <span className="mono">{run.id}</span>
      </p>
      <h1>
        {summary.check?.title ?? `${run.kind} run`} <Badge value={run.status === "completed" ? run.conclusion : run.status} />
      </h1>
      <p className="sub">
        {run.prNumber ? `PR #${run.prNumber} · ` : ""}
        <span className="mono">{run.ref}</span> · {run.repeats} repeats · started {ago(run.createdAt)}
        {run.baselineRunId && (
          <>
            {" · "}baseline <Link href={`/runs/${run.baselineRunId}`}>{run.baselineRunId.slice(0, 14)}</Link>
          </>
        )}
        {summary.gatingDisabledReason && <> · <em>not gating: {summary.gatingDisabledReason}</em></>}
      </p>
      <div className="stages">
        {STAGES.map((s) => (
          <span key={s} className={`s-${stageStatus.get(s) ?? "pending"}`}>
            {s}
          </span>
        ))}
      </div>
      {run.error && <p className="error mono">{run.error}</p>}
      {run.status === "completed" && run.conclusion === "neutral" && summary.check?.summary && (
        // a run that could not judge the docs says why (out of credit, no keys, out of time) and what to do
        <div className="notice">
          {String(summary.check.summary)
            .split(/\n\n+/)
            .slice(0, 4)
            .map((para: string, i: number) => (
              <p key={i}>{para}</p>
            ))}
        </div>
      )}

      <div className="stats">
        <div className="panel stat">
          <b>{summary.tasksRun ?? "–"}</b>
          <span>tasks run</span>
        </div>
        <div className="panel stat">
          <b>{summary.tasksReused ?? 0}</b>
          <span>reused from baseline</span>
        </div>
        <div className="panel stat">
          <b className="s-gating">{counts.gating ?? 0}</b>
          <span>gating regressions</span>
        </div>
        <div className="panel stat">
          <b>{findings.length}</b>
          <span>findings</span>
        </div>
        <div className="panel stat">
          <b>${run.costUsd.toFixed(2)}</b>
          <span>model cost</span>
        </div>
      </div>

      <h2>Findings</h2>
      {findings.length === 0 ? (
        <div className="panel empty">No findings.</div>
      ) : (
        findings.map((f) => {
          const ev = f.evidence as Record<string, any>;
          const chunk = ev.chunk as { filePath?: string; headingPath?: string[]; lineStart?: number } | null;
          return (
            <div key={f.id} className="panel finding" id={`F-${String(f.number).padStart(4, "0")}`}>
              <div>
                <Link href={`/runs/${run.id}/findings/${f.number}`} className="mono"><b>F-{String(f.number).padStart(4, "0")}</b></Link> <Badge value={f.gating ? "gating" : f.scope === "docs" ? "watch" : f.scope} />{" "}
                <span className="mono">{f.class.replace(/_/g, " ").toLowerCase()}</span> {f.operationId && <span className="mono">· {f.operationId}</span>}
              </div>
              {chunk && (
                <div className="where">
                  {chunk.filePath}
                  {ev.quoteLine ? `:${ev.quoteLine}` : chunk.lineStart ? `:${chunk.lineStart}` : ""} › {chunk.headingPath?.join(" › ")}
                </div>
              )}
              {f.quote && <blockquote>{f.quote}</blockquote>}
              {f.why && <p>{f.why}</p>}
              {f.fix && <blockquote className="fix">{f.fix}</blockquote>}
              <div className="where">
                {Object.entries(f.counts).map(([m, c]) => `${m}: ${c.failed}/${c.total} failed`).join(" · ")}
                {f.confidence != null && ` · confidence ${Math.round(f.confidence * 100)}%`}
                {" · "}
                {(ev.trialIds as string[] | undefined)?.length ? <Link href={`/runs/${run.id}/findings/${f.number}`} style={{ marginRight: 8 }}>all {(ev.trialIds as string[]).length} trials</Link> : null}
                {(ev.trialIds as string[] | undefined)?.slice(0, 3).map((t) => (
                  <Link key={t} href={`/runs/${run.id}/trials/${t}`} style={{ marginRight: 8 }}>
                    trial {t.slice(-6)}
                  </Link>
                ))}
              </div>
              <form action={sendFeedback} className="feedback">
                <input type="hidden" name="finding" value={f.id} />
                <input type="hidden" name="run" value={run.id} />
                <span className="sub">Was this finding right?</span>
                <button type="submit" name="verdict" value="useful">
                  Useful{votes.get(f.id)?.useful ? ` · ${votes.get(f.id)!.useful}` : ""}
                </button>
                <button type="submit" name="verdict" value="wrong">
                  Wrong{votes.get(f.id)?.wrong ? ` · ${votes.get(f.id)!.wrong}` : ""}
                </button>
              </form>
            </div>
          );
        })
      )}

      <h2>Tasks</h2>
      <div className="panel">
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Status</th>
              {profiles.map((p) => (
                <th key={p} className="num">
                  {p}
                </th>
              ))}
              <th className="num">p</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.taskId}>
                <td className="mono">{t.taskId}</td>
                <td>
                  <Badge value={t.status} />
                </td>
                {t.per.map((x) => (
                  <td key={x.profileId} className="num" title={x.head ? `head ${pct(x.head.pass, x.head.n)}` : ""}>
                    {x.head ? <Rate pass={x.head.pass} n={x.head.n} /> : "–"}
                    {x.base && <span className="sub"> vs {x.base.pass}/{x.base.n}</span>}
                    {x.reused && <span className="sub"> (reused)</span>}
                  </td>
                ))}
                <td className="num mono">{t.pValue != null ? t.pValue.toFixed(3) : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Shell>
  );
}
