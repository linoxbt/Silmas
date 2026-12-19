import Link from "next/link";
import { notFound } from "next/navigation";
import { appDeps } from "@/server/deps";
import { findingPage } from "@/server/dashboard";
import { requireViewer } from "@/server/session";
import { Badge, Shell } from "@/components";

export const dynamic = "force-dynamic";

const label = (n: number) => `F-${String(n).padStart(4, "0")}`;

export default async function FindingPage({ params }: { params: Promise<{ id: string; number: string }> }) {
  const { id, number } = await params;
  const n = Number(number.replace(/^F-?/i, ""));
  if (!Number.isInteger(n) || n < 1) notFound();
  const viewer = await requireViewer();
  const data = await findingPage(appDeps().db, viewer, id, n);
  if (!data) notFound();
  const { run, project, finding: f, trials } = data;
  const ev = f.evidence as Record<string, any>;
  const chunk = ev.chunk as { filePath?: string; headingPath?: string[]; lineStart?: number } | null;
  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>{label(f.number)}</h1>
          <p className="sub">
            <Link href={`/projects/${project.slug}`}>{project.slug}</Link> › <Link href={`/runs/${run.id}`}>run {run.id.slice(0, 14)}</Link>
          </p>
        </div>
      </div>
      <div className="panel finding">
        <div>
          <Badge value={f.gating ? "gating" : f.scope === "docs" ? "watch" : f.scope} /> <span className="mono">{f.class.replace(/_/g, " ").toLowerCase()}</span>
          {f.operationId && <span className="mono"> · {f.operationId}</span>}
          {f.taskId && <span className="mono"> · task {f.taskId}</span>}
        </div>
        {chunk && (
          <div className="where">
            {chunk.filePath}
            {ev.quoteLine ? `:${ev.quoteLine}` : chunk.lineStart ? `:${chunk.lineStart}` : ""} › {chunk.headingPath?.join(" › ")}
          </div>
        )}
        {f.quote && (
          <>
            <h3>What the docs say</h3>
            <blockquote>{f.quote}</blockquote>
          </>
        )}
        {f.why && (
          <>
            <h3>Why agents failed</h3>
            <p>{f.why}</p>
          </>
        )}
        {f.fix && (
          <>
            <h3>Suggested fix</h3>
            <blockquote className="fix">{f.fix}</blockquote>
          </>
        )}
        <div className="where">
          {Object.entries(f.counts)
            .map(([m, c]) => `${m}: ${c.failed}/${c.total} failed`)
            .join(" · ")}
          {f.confidence != null && ` · confidence ${Math.round(f.confidence * 100)}%`}
          {f.failureSignature && ` · signature ${f.failureSignature}`}
        </div>
      </div>

      <h2>Trials behind this finding</h2>
      <div className="panel">
        {trials.length === 0 ? (
          <p className="empty">This finding lists no trials.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Task</th>
                <th>Model</th>
                <th>Attempt</th>
                <th>Verdict</th>
                <th>Cause</th>
              </tr>
            </thead>
            <tbody>
              {trials.map((t) => (
                <tr key={t.id}>
                  <td className="mono">{t.taskId}</td>
                  <td className="mono">{t.profileId}</td>
                  <td>
                    <Link href={`/runs/${run.id}/trials/${t.id}`}>#{t.repeat}</Link>
                  </td>
                  <td>{t.verdict ? <Badge value={t.verdict} /> : "–"}</td>
                  <td className="mono">{t.primaryCause ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Shell>
  );
}
