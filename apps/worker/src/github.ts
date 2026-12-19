import { and, eq, findings, githubInstallations, projects, runs, type Db } from "@silmas/db";
import { LocalKms, type Kms } from "@silmas/core";
import { appFromConfig, completeCheckRun, GitHubApp, GitHubTarballSource, loadGitHubAppConfig, suggestionComment, type GitHubRunContext } from "@silmas/github";
import type { RunRow } from "./pipeline/context";
import type { RunReport, SourceProvider } from "./pipeline/stages";
import { runtimeHooks } from "./runtime";

const ctxOf = (run: RunRow) => (run.summary as { github?: GitHubRunContext } | null)?.github;

/**
 * GitHub context for a run started from the API or CLI rather than a webhook: the installation that
 * covers the project's repository, and the commits its ref and default branch point at.
 */
export async function contextFromProject(app: GitHubApp, db: Db, run: RunRow): Promise<GitHubRunContext | undefined> {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, run.projectId) });
  if (!project?.repo) return undefined;
  const repo = project.repo;
  const insts = await db.select().from(githubInstallations).where(eq(githubInstallations.orgId, run.orgId));
  const inst = insts.find((i) => i.repos.some((r) => r.toLowerCase() === repo.toLowerCase())) ?? (insts.length === 1 ? insts[0] : undefined);
  if (!inst) return undefined;
  const client = await app.installation(inst.installationId);
  const baseRef = (run.summary as { baseRef?: string | null } | null)?.baseRef || project.defaultBranch;
  const headSha = run.headSha ?? (await client.commitSha(repo, run.ref ?? project.defaultBranch));
  const baseSha = run.baseSha ?? (await client.commitSha(repo, baseRef));
  // pin the commits: a run resumed by a fresh worker must test the same code even if the branch moved
  if (!run.headSha || !run.baseSha) await db.update(runs).set({ headSha, baseSha }).where(eq(runs.id, run.id));
  return { installationId: inst.installationId, repo, headSha, baseSha };
}

/** Why a run started from the API, CLI or dashboard has no GitHub context, in words the user can act on. */
export async function missingContext(db: Db, run: RunRow): Promise<string> {
  const project = await db.query.projects.findFirst({ where: eq(projects.id, run.projectId) });
  if (!project?.repo) return "the project has no repository. Set one on the project page.";
  const insts = await db.select().from(githubInstallations).where(eq(githubInstallations.orgId, run.orgId));
  if (!insts.length) return `the Silmas GitHub App is not installed for this organization. Install it on ${project.repo}, or fix the repository name on the project page.`;
  return `the Silmas GitHub App is not installed on ${project.repo}. Check the repository name on the project page, or add it to the app on GitHub.`;
}

/**
 * Source provider for runs on GitHub repositories: tarball of the head or base SHA. Webhook runs carry
 * their GitHub context; API and CLI runs get it from the project's repository when `db` is given.
 */
export function githubSource(app: GitHubApp, fallback?: SourceProvider, db?: Db): SourceProvider {
  const tarballs = new GitHubTarballSource(app, process.env.SILMAS_CHECKOUT_DIR);
  const derived = new Map<string, Promise<GitHubRunContext | undefined>>();
  return {
    async checkout(run, which) {
      let gh = ctxOf(run);
      if (!gh && db) {
        if (!derived.has(run.id)) derived.set(run.id, contextFromProject(app, db, run));
        gh = await derived.get(run.id)!.catch((e) => {
          derived.delete(run.id);
          throw e;
        });
        // nothing found yet (the App was not installed): ask again next time instead of caching the miss
        if (!gh) derived.delete(run.id);
      }
      if (!gh) {
        if (fallback) return fallback.checkout(run, which);
        throw new Error(`cannot download the repository: ${db ? await missingContext(db, run) : "give the project a repository the GitHub App is installed on"}`);
      }
      const sha = which === "base" ? gh.baseSha : gh.headSha;
      if (!sha) throw new Error(`run ${run.id} has no ${which} SHA`);
      return { root: await tarballs.checkout(gh.installationId, gh.repo, sha), sha };
    },
  };
}

/**
 * Report back to GitHub (spec 7.1 step 8): complete the check run with conclusion, summary, text and
 * annotations, and, when the project opts in, add suggestion comments on the changed docs lines.
 */
export async function reportToGitHub(app: GitHubApp, db: Db, run: RunRow, report: RunReport, appUrl?: string) {
  const gh = ctxOf(run);
  if (!gh?.checkRunId) return { posted: false };
  const client = await app.installation(gh.installationId);
  const batches = await completeCheckRun(client, gh.repo, gh.checkRunId, report.check, appUrl ? `${appUrl.replace(/\/$/, "")}/runs/${run.id}` : undefined);
  let suggestions = 0;
  const project = await db.query.projects.findFirst({ where: eq(projects.id, run.projectId) });
  if (run.prNumber && (project?.settings as { suggestions?: boolean } | undefined)?.suggestions) {
    const rows = await db.select().from(findings).where(and(eq(findings.runId, run.id), eq(findings.gating, true), eq(findings.attributed, true)));
    for (const f of rows) {
      const ev = f.evidence as { chunk?: { filePath?: string }; quoteLine?: number; clusterId?: string };
      if (!ev.chunk?.filePath || !ev.quoteLine || !f.quote || !f.fix) continue;
      try {
        await client.createReviewComment(gh.repo, run.prNumber, {
          commit_id: gh.headSha,
          path: ev.chunk.filePath,
          line: ev.quoteLine,
          body: suggestionComment({ id: ev.clusterId ?? f.id, quote: f.quote, fix: f.fix, why: f.why ?? "", lineText: f.quote }),
        });
        suggestions++;
      } catch {
        // lines outside the PR diff cannot carry review comments; the annotation still shows the fix
      }
    }
  }
  return { posted: true, batches, suggestions };
}

/** Close the check run of a run that failed, as neutral, with the error, so it never stays "in progress". */
export async function reportFailureToGitHub(app: GitHubApp, run: RunRow, message: string, appUrl?: string) {
  const gh = ctxOf(run);
  if (!gh?.checkRunId) return { posted: false };
  const client = await app.installation(gh.installationId);
  const url = appUrl ? `${appUrl.replace(/\/$/, "")}/runs/${run.id}` : undefined;
  await completeCheckRun(
    client,
    gh.repo,
    gh.checkRunId,
    {
      conclusion: "neutral",
      title: "Silmas could not finish this run",
      summary: `The run stopped before it could test the docs, so it reports nothing about this change.\n\n\`\`\`\n${message.slice(0, 2000)}\n\`\`\`${url ? `\n\n[Open the run](${url})` : ""}`,
      text: "",
      annotations: [],
    },
    url,
  );
  return { posted: true };
}

let installed: Promise<boolean> | undefined;

function kmsOrUndefined(): Kms | undefined {
  try {
    return new LocalKms();
  } catch {
    return undefined;
  }
}

/**
 * Register the GitHub integration with the worker runtime when an App is configured, through
 * GITHUB_APP_* variables or the App registered from the dashboard. Installs once per process: the
 * hooks wrap each other, so installing twice would report every run to GitHub twice.
 */
export function installGitHubIntegration(db: Db, env = process.env, kms: Kms | undefined = kmsOrUndefined()): Promise<boolean> {
  installed ??= (async () => {
    const cfg = await loadGitHubAppConfig(db, kms, env);
    if (!cfg) return false;
    const app = appFromConfig(cfg, env);
    runtimeHooks.source = githubSource(app, runtimeHooks.source, db);
    const prev = runtimeHooks.onReport;
    runtimeHooks.onReport = async (run, report) => {
      await prev?.(run, report);
      await reportToGitHub(app, db, run, report, env.SILMAS_APP_URL);
    };
    const prevFailed = runtimeHooks.onFailed;
    runtimeHooks.onFailed = async (run, message) => {
      await prevFailed?.(run, message);
      await reportFailureToGitHub(app, run, message, env.SILMAS_APP_URL);
    };
    return true;
  })().catch((e: unknown) => {
    installed = undefined;
    throw e;
  });
  return installed;
}

/** Tests only: forget the installed integration. */
export function resetGitHubIntegration() {
  installed = undefined;
}
