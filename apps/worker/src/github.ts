import { and, eq, findings, projects, type Db } from "@silmas/db";
import { LocalKms, type Kms } from "@silmas/core";
import { appFromConfig, completeCheckRun, GitHubApp, GitHubTarballSource, loadGitHubAppConfig, suggestionComment, type GitHubRunContext } from "@silmas/github";
import type { RunRow } from "./pipeline/context";
import type { RunReport, SourceProvider } from "./pipeline/stages";
import { runtimeHooks } from "./runtime";

const ctxOf = (run: RunRow) => (run.summary as { github?: GitHubRunContext } | null)?.github;

/** Source provider for GitHub-triggered runs: tarball of the head or base SHA. */
export function githubSource(app: GitHubApp, fallback?: SourceProvider): SourceProvider {
  const tarballs = new GitHubTarballSource(app, process.env.SILMAS_CHECKOUT_DIR);
  return {
    async checkout(run, which) {
      const gh = ctxOf(run);
      if (!gh) {
        if (fallback) return fallback.checkout(run, which);
        throw new Error(`run ${run.id} has no GitHub context and no fallback source`);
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
    runtimeHooks.source = githubSource(app, runtimeHooks.source);
    const prev = runtimeHooks.onReport;
    runtimeHooks.onReport = async (run, report) => {
      await prev?.(run, report);
      await reportToGitHub(app, db, run, report, env.SILMAS_APP_URL);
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
