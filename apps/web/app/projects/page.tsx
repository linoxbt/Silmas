import Link from "next/link";
import { appDeps } from "@/server/deps";
import { listProjects } from "@/server/dashboard";
import { requireViewer } from "@/server/session";
import { Badge, Shell, ago } from "@/components";

export const dynamic = "force-dynamic";

export default async function ProjectsPage() {
  const viewer = await requireViewer();
  const rows = await listProjects(appDeps().db, viewer);
  return (
    <Shell>
      <div className="page-head">
        <div>
          <h1>Projects</h1>
          <p className="sub">One project per API whose docs Silmas tests.</p>
        </div>
        <Link href="/projects/new" className="button-link">
          New project
        </Link>
      </div>
      <div className="panel">
        {rows.length === 0 ? (
          <div className="empty empty-start">
            <h2>Start with one API</h2>
            <p>Point Silmas at the repository that holds your API docs. It runs agents against them on every pull request and reports which sentence misled them.</p>
            <Link href="/projects/new" className="button-link">
              Create a project
            </Link>
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th>Repository</th>
                <th>Last run</th>
                <th>Result</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ project, lastRun }) => (
                <tr key={project.id}>
                  <td>
                    <Link href={`/projects/${project.slug}`}>{project.slug}</Link>
                  </td>
                  <td className="mono">{project.repo ?? "–"}</td>
                  <td>{lastRun ? <Link href={`/runs/${lastRun.id}`}>{lastRun.kind} · {ago(lastRun.createdAt)}</Link> : "–"}</td>
                  <td>{lastRun ? <Badge value={lastRun.status === "completed" ? lastRun.conclusion : lastRun.status} /> : null}</td>
                  <td className="num mono">{lastRun?.ref?.slice(0, 12) ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Shell>
  );
}
