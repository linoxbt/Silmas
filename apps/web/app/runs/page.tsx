import Link from "next/link";
import { and, desc, eq, projects, runs } from "@silmas/db";
import { Badge, Shell, ago } from "@/components";
import { appDeps } from "@/server/deps";
import { requireViewer } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function RunsPage() {
  const viewer = await requireViewer();
  const rows = await appDeps()
    .db.select({ run: runs, slug: projects.slug })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(viewer.projectId ? and(eq(runs.orgId, viewer.orgId), eq(runs.projectId, viewer.projectId)) : eq(runs.orgId, viewer.orgId))
    .orderBy(desc(runs.createdAt))
    .limit(50);

  return (
    <Shell>
      <h1>Runs</h1>
      <p className="sub">The latest 50 runs across every project.</p>
      <div className="panel">
        {rows.length === 0 ? (
          <div className="empty">
            <p>No runs yet. Open a pull request that changes the docs, or start one from a project.</p>
            <Link href="/projects" className="button-link">
              Go to projects
            </Link>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th>Run</th>
                <th>Trigger</th>
                <th>Status</th>
                <th>Summary</th>
                <th className="num">Started</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ run: r, slug }) => {
                const s = (r.summary ?? {}) as { check?: { title?: string } };
                return (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/projects/${slug}`}>{slug}</Link>
                    </td>
                    <td>
                      <Link href={`/runs/${r.id}`} className="mono">
                        {r.id.slice(0, 14)}
                      </Link>
                    </td>
                    <td>{r.prNumber ? `PR #${r.prNumber}` : `${r.kind} · ${r.trigger}`}</td>
                    <td>
                      <Badge value={r.status === "completed" ? r.conclusion : r.status} />
                    </td>
                    <td className="summary-cell">{s.check?.title ?? r.error ?? (r.stage ? `${r.stage}…` : "")}</td>
                    <td className="num">{ago(r.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </Shell>
  );
}
