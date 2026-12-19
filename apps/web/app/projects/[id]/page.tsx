import Link from "next/link";
import { notFound } from "next/navigation";
import { appDeps } from "@/server/deps";
import { projectPage, projectSecrets } from "@/server/dashboard";
import { removeSecret, startRun } from "@/server/actions";
import { SecretForm } from "@/secrets-form";
import { RepoForm } from "@/repo-form";
import { installUrl } from "@silmas/github";
import { githubConfig, repoCoverage } from "@/server/github";
import { requireViewer } from "@/server/session";
import { Badge, Shell, ago } from "@/components";

export const dynamic = "force-dynamic";

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const { id } = await params;
  const viewer = await requireViewer();
  const data = await projectPage(appDeps().db, viewer, id);
  if (!data) notFound();
  const { project, runs, baseline, heatmap, heatmapRunId, trend } = data;
  const secrets = (await projectSecrets(appDeps().db, viewer, project.id)) ?? [];
  const cov = await repoCoverage(viewer.orgId, project.repo ?? "");
  const cfg = await githubConfig();
  const install = cfg ? installUrl(cfg) : undefined;
  const runnable = !!project.repo && cov.covered;
  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>{project.slug}</h1>
          <p className="sub">
            <span className="mono">{project.repo ?? "no repository"}</span>
            {baseline && (
              <>
                {" · "}baseline <Link href={`/runs/${baseline.id}`}>{baseline.ref?.slice(0, 12)}</Link> ({ago(baseline.finishedAt)})
              </>
            )}
          </p>
        </div>
        {runnable && (
          <form action={startRun}>
            <input type="hidden" name="project" value={project.id} />
            <button type="submit" className="primary">
              Run on {project.defaultBranch}
            </button>
          </form>
        )}
      </div>

      {error && (
        <div className="notice error" role="alert">
          <p>{error}</p>
        </div>
      )}

      {!runnable && (
        <div className="notice error">
          <p>
            {!project.repo
              ? "This project has no repository yet, so Silmas has nothing to test."
              : cov.installed
                ? `Silmas can't open ${project.repo}: the GitHub App isn't installed on it. The name may be misspelled, or the repository isn't added to the app.`
                : `Silmas can't open ${project.repo}: the GitHub App isn't installed for this organization yet.`}{" "}
            {cov.repos.length ? "Pick a repository the app can reach:" : install ? <>Install the app on GitHub, then come back here. <a href={install}>Install the GitHub App</a></> : null}
          </p>
          <RepoForm projectId={project.id} current={project.repo} repos={cov.repos} />
        </div>
      )}

      {trend.length > 0 && (
        <>
          <h2>Pass rate</h2>
          <div className="panel trend">
            <p className="sub">
              Latest: <strong>{Math.round(trend[trend.length - 1]!.rate * 100)}%</strong> of attempts passed
              {trend.length > 1 && <> across the last {trend.length} completed runs, oldest on the left</>}.
            </p>
            <div className="trend-bars" role="list" aria-label="Pass rate per completed run">
              {trend.map((t) => {
                const label = `${t.kind} ${t.ref?.slice(0, 12) ?? ""}: ${Math.round(t.rate * 100)}% passed (${t.passes} of ${t.n})`;
                return (
                  <Link key={t.runId} href={`/runs/${t.runId}`} role="listitem" title={label} aria-label={label} className="trend-bar">
                    <i style={{ height: `${Math.max(4, Math.round(t.rate * 100))}%` }} />
                  </Link>
                );
              })}
            </div>
          </div>
        </>
      )}

      <h2>Runs</h2>
      <div className="panel">
        {runs.length === 0 ? (
          <div className="empty">
            {project.repo ? (
              <>
                No runs yet. Use <b>Run on {project.defaultBranch}</b> to record a baseline, or open a pull request that changes the docs.
              </>
            ) : (
              "No runs yet. Add a repository to this project to run it."
            )}
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Kind</th>
                <th>Trigger</th>
                <th>Ref</th>
                <th>Status</th>
                <th>Summary</th>
                <th className="num">Cost</th>
                <th className="num">Started</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => {
                const s = (r.summary ?? {}) as Record<string, any>;
                return (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/runs/${r.id}`} className="mono">
                        {r.id.slice(0, 14)}
                      </Link>
                    </td>
                    <td>{r.kind}</td>
                    <td>{r.prNumber ? `PR #${r.prNumber}` : r.trigger}</td>
                    <td className="mono">{r.ref?.slice(0, 12)}</td>
                    <td>
                      <Badge value={r.status === "completed" ? r.conclusion : r.status} />
                    </td>
                    <td className="summary-cell">{s.check?.title ?? r.error ?? (r.stage ? `${r.stage}…` : "")}</td>
                    <td className="num">${r.costUsd.toFixed(2)}</td>
                    <td className="num">{ago(r.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <h2>Docs heatmap</h2>
      <p className="sub">
        Passages read by failing trials in the latest completed run{heatmapRunId && <> (<Link href={`/runs/${heatmapRunId}`}>{heatmapRunId.slice(0, 14)}</Link>)</>}.
      </p>
      <div className="panel">
        {heatmap.length === 0 ? (
          <div className="empty">Nothing to show yet.</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Passage</th>
                <th className="num">Failing reads</th>
                <th className="num">All reads</th>
                <th>Failure share</th>
              </tr>
            </thead>
            <tbody>
              {heatmap.map((h) => (
                <tr key={h.chunkId}>
                  <td>
                    {h.file ? (
                      <>
                        <span className="mono">
                          {h.file}
                          {h.line ? `:${h.line}` : ""}
                        </span>
                        {h.heading && <span className="passage-heading">{h.heading}</span>}
                      </>
                    ) : (
                      <span className="mono">{h.chunkId}</span>
                    )}
                  </td>
                  <td className="num">{h.failing}</td>
                  <td className="num">{h.total}</td>
                  <td>
                    <div className="bar">
                      <i style={{ width: `${Math.round(h.rate * 100)}%` }} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <h2>Secrets</h2>
      <p className="sub">
        Sandbox credentials, sealed with envelope encryption. Values are write-only: agents see a placeholder and the recorder swaps in the real
        value on the way out.
      </p>
      <p className="sub">
        Model keys go here too: save <span className="mono">OPENROUTER_API_KEY</span>, <span className="mono">OPENAI_API_KEY</span> or{" "}
        <span className="mono">ANTHROPIC_API_KEY</span> and this project&apos;s agents run on it. A model with no key of its own goes through
        OpenRouter.
      </p>
      <div className="panel">
        {secrets.length > 0 && (
          <table>
            <tbody>
              {secrets.map((s) => (
                <tr key={s.name}>
                  <td className="mono">{s.name}</td>
                  <td className="sub">updated {ago(s.createdAt)}</td>
                  <td className="num">
                    <form action={removeSecret}>
                      <input type="hidden" name="project" value={project.id} />
                      <input type="hidden" name="slug" value={project.slug} />
                      <input type="hidden" name="name" value={s.name} />
                      <button type="submit" className="link-button">
                        Delete
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <SecretForm projectId={project.id} slug={project.slug} />
      </div>
    </Shell>
  );
}
