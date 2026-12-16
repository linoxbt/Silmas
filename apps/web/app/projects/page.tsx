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
      <h1>Projects</h1>
      <p className="sub">Agent integration suites, one per API.</p>
      <div className="panel">
        {rows.length === 0 ? (
          <div className="empty">
            No projects yet. Add <code>.silmas/silmas.yaml</code> to a repository and install the GitHub App on it from <Link href="/settings">Settings</Link>, or create one with <code>POST /v1/projects</code>.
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
