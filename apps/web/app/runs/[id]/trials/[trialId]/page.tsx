import Link from "next/link";
import { notFound } from "next/navigation";
import { appDeps } from "@/server/deps";
import { trialPage } from "@/server/dashboard";
import { requireViewer } from "@/server/session";
import { Badge, Shell } from "@/components";

export const dynamic = "force-dynamic";

interface StoredTrial {
  transcript: { role: string; content: string; tool?: string; args?: unknown }[];
  exchanges: { step?: number; request: { method: string; url: string; headers: [string, string][]; body: string | null }; response?: { status: number; body: string | null }; violations: { type: string; pointer?: string; detail: string }[]; operationId?: string; responseIssues?: { status: number; pointer: string; detail: string }[] }[];
  classification: { verdict: string; primaryCause?: string; signature?: string | null };
}

export default async function TrialPage({ params }: { params: Promise<{ id: string; trialId: string }> }) {
  const { id, trialId } = await params;
  const viewer = await requireViewer();
  const deps = appDeps();
  const data = await trialPage(deps.db, viewer, id, trialId);
  if (!data) notFound();
  const { trial, siblings } = data;
  const raw = trial.transcriptKey ? await deps.blobs.get(trial.transcriptKey) : null;
  const stored = raw ? (JSON.parse(raw) as StoredTrial) : null;
  return (
    <Shell>
      <p className="sub">
        <Link href={`/runs/${id}`}>run {id.slice(0, 14)}</Link> / <span className="mono">{trial.taskId}</span>
      </p>
      <h1>
        {trial.profileId} · repeat {trial.repeat} <Badge value={trial.verdict} />
      </h1>
      <p className="sub">
        {trial.primaryCause}
        {trial.failureSignature && (
          <>
            {" · "}
            <code>{trial.failureSignature}</code>
          </>
        )}
        {" · "}
        {trial.tokensIn + trial.tokensOut} tokens · {((trial.latencyMs ?? 0) / 1000).toFixed(1)}s
      </p>
      <div className="stages">
        {siblings.map((s) => (
          <Link key={s.id} href={`/runs/${id}/trials/${s.id}`}>
            <span className={`s-${s.verdict}`} style={s.id === trial.id ? { fontWeight: 700 } : undefined}>
              {s.profileId}#{s.repeat}
            </span>
          </Link>
        ))}
      </div>

      <h2>Requests</h2>
      <div className="panel">
        {!stored?.exchanges.length ? (
          <div className="empty">No requests were made.</div>
        ) : (
          stored.exchanges.map((x, i) => (
            <div key={i} className="entry">
              <div className="role">
                {x.operationId ?? "unmatched"} · {x.response ? `HTTP ${x.response.status}` : "refused"}
              </div>
              <pre>
                {x.request.method} {x.request.url}
                {"\n"}
                {x.request.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}
                {x.request.body ? `\n\n${x.request.body}` : ""}
              </pre>
              {x.response?.body && <pre style={{ color: "var(--muted)" }}>{x.response.body.slice(0, 2000)}</pre>}
              {x.violations.map((v, j) => (
                <p key={j} className="error mono">
                  {v.type} {v.pointer ?? ""}: {v.detail}
                </p>
              ))}
              {x.responseIssues?.map((v, j) => (
                <p key={`r${j}`} className="mono" style={{ color: "var(--muted)" }}>
                  The sandbox's response differs from the spec at {v.pointer}: {v.detail}
                </p>
              ))}
            </div>
          ))
        )}
      </div>

      <h2>Transcript</h2>
      <div className="panel">
        {!stored ? (
          <div className="empty">Transcript not available.</div>
        ) : (
          stored.transcript.map((e, i) => (
            <div key={i} className="entry">
              <div className="role">
                {e.role}
                {e.tool ? ` · ${e.tool}` : ""}
              </div>
              <pre>{e.args ? JSON.stringify(e.args) : e.content.length > 6000 ? e.content.slice(0, 6000) + "…" : e.content}</pre>
            </div>
          ))
        )}
      </div>
    </Shell>
  );
}
