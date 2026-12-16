import Link from "next/link";
import { eq, githubInstallations, projects } from "@silmas/db";
import { installUrl } from "@silmas/github";
import { Shell } from "@/components";
import { appDeps } from "@/server/deps";
import { githubConfig } from "@/server/github";
import { requireViewer } from "@/server/session";
import { NewProjectForm } from "./form";

export const dynamic = "force-dynamic";

const SAMPLE = `version: 1
project: payments-api
sources:
  spec:
    path: openapi/api.yaml
  docs:
    - type: repo
      path: docs/
triggers:
  pull_request:
    paths: ["docs/**", "openapi/**", ".silmas/**"]
tasks: .silmas/tasks/`;

export default async function NewProjectPage() {
  const viewer = await requireViewer();
  const db = appDeps().db;
  const [installs, existing, cfg] = await Promise.all([
    db.select().from(githubInstallations).where(eq(githubInstallations.orgId, viewer.orgId)),
    db.select({ repo: projects.repo }).from(projects).where(eq(projects.orgId, viewer.orgId)),
    githubConfig(),
  ]);
  const taken = new Set(existing.map((p) => p.repo?.toLowerCase()));
  const repos = [...new Set(installs.flatMap((i) => i.repos))].sort().map((r) => ({ name: r, taken: taken.has(r.toLowerCase()) }));
  const install = cfg ? installUrl(cfg) : undefined;

  return (
    <Shell>
      <h1>New project</h1>
      <p className="sub">A project is one API whose docs Silmas tests. It points at the repository that holds them.</p>

      <div className="new-project">
        <NewProjectForm repos={repos} limited={!!viewer.projectId} />

        <aside className="new-project-help">
          <h2>What Silmas needs</h2>
          <ol className="steps">
            <li>
              <b>The GitHub App on the repository.</b>{" "}
              {repos.length ? (
                <>It is installed on {repos.length === 1 ? "1 repository" : `${repos.length} repositories`} for this organization.</>
              ) : install ? (
                <>
                  It is not installed on any repository yet. <a href={install}>Install it</a>, then come back.
                </>
              ) : (
                <>
                  Register it first in <Link href="/settings#github">Settings</Link>.
                </>
              )}
            </li>
            <li>
              <b>A config file in the repository</b>, at <code>.silmas/silmas.yaml</code>. It names the OpenAPI spec, the docs folder and the agents to run;
              tasks go in <code>.silmas/tasks/</code>.
            </li>
            <li>
              <b>A first run on the default branch.</b> It becomes the baseline that pull requests are compared against.
            </li>
          </ol>
          <pre className="terminal config-sample">
            <span className="dim"># .silmas/silmas.yaml</span>
            {"\n" + SAMPLE}
          </pre>
        </aside>
      </div>
    </Shell>
  );
}
