import { newId, parseConfig, verifyHmacSha256, type SilmasConfig } from "@silmas/core";
import { admitAndCreateRun, and, eq, githubInstallations, inboundDeliveries, memberships, ne, projects, runs, sql, users, type Db } from "@silmas/db";
import type { GitHubApp, InstallationClient } from "./client";
import { ensureInstallationOrg, type GitHubAppConfig } from "./app-config";
import { CHECK_RUN_NAME } from "./checks";

export interface GitHubWebhookDeps {
  db: Db;
  app: GitHubApp;
  secret: string;
  enqueueRun: (runId: string) => Promise<void>;
  /** public report URL for check-run details links */
  appUrl?: string;
  /** lets the App owner's installation join the org that registered the App */
  appConfig?: Pick<GitHubAppConfig, "ownerGithubId" | "registeredByOrgId"> | null;
}

export interface WebhookResult {
  status: number;
  action: string;
  runId?: string;
}

/** Glob to RegExp for trigger paths: `**` crosses directories, `*` and `?` do not. */
export function globToRegExp(glob: string) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
        i += glob[i + 2] === "/" ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export const matchesAny = (file: string, globs: string[]) => globs.some((g) => globToRegExp(g).test(file));

export interface GitHubRunContext {
  installationId: number;
  repo: string;
  checkRunId?: number;
  headSha: string;
  baseSha?: string;
}

/**
 * Handle one GitHub webhook delivery (spec 7.1): verify `X-Hub-Signature-256`, reject anything unsigned,
 * deduplicate on the delivery ID, then route pull_request, push, check_run and installation events.
 */
export async function handleGitHubWebhook(deps: GitHubWebhookDeps, headers: Headers, rawBody: string): Promise<WebhookResult> {
  if (!verifyHmacSha256(deps.secret, rawBody, headers.get("x-hub-signature-256"))) return { status: 401, action: "bad_signature" };
  const delivery = headers.get("x-github-delivery");
  const event = headers.get("x-github-event") ?? "";
  if (!delivery) return { status: 400, action: "missing_delivery_id" };
  let payload: any;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { status: 400, action: "invalid_json" };
  }
  const inserted = await deps.db
    .insert(inboundDeliveries)
    .values({ deliveryId: delivery, source: "github", event, action: payload.action ?? null })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) {
    // a redelivery of one that failed runs again; anything else is a duplicate
    const retried = await deps.db
      .update(inboundDeliveries)
      .set({ status: "received", processedAt: null })
      .where(and(eq(inboundDeliveries.deliveryId, delivery), sql`${inboundDeliveries.status} like 'failed%'`))
      .returning();
    if (!retried.length) return { status: 200, action: "duplicate" };
  }

  let result: WebhookResult;
  try {
    result = await route(deps, event, payload, delivery);
  } catch (e) {
    // kept as failed with the reason; a redelivery from GitHub runs it again
    const message = e instanceof Error ? e.message : String(e);
    await deps.db
      .update(inboundDeliveries)
      .set({ status: `failed: ${message}`.slice(0, 500), processedAt: new Date() })
      .where(eq(inboundDeliveries.deliveryId, delivery));
    throw e;
  }
  await deps.db.update(inboundDeliveries).set({ status: result.action, processedAt: new Date() }).where(eq(inboundDeliveries.deliveryId, delivery));
  return result;
}

async function route(deps: GitHubWebhookDeps, event: string, p: any, deliveryId?: string): Promise<WebhookResult> {
  switch (event) {
    case "ping":
      return { status: 200, action: "pong" };
    case "installation":
    case "installation_repositories":
      return installation(deps, p);
    case "pull_request":
      if (!["opened", "synchronize", "reopened"].includes(p.action)) return { status: 200, action: "ignored" };
      return startRun(deps, {
        installationId: p.installation.id,
        repo: p.repository.full_name,
        defaultBranch: p.repository.default_branch,
        headSha: p.pull_request.head.sha,
        baseSha: p.pull_request.base.sha,
        prNumber: p.pull_request.number,
        kind: "pr",
        fork: !!p.pull_request.head?.repo && p.pull_request.head.repo.full_name !== p.repository.full_name,
        deliveryId,
      });
    case "push": {
      const branch = String(p.ref ?? "").replace(/^refs\/heads\//, "");
      if (branch !== p.repository.default_branch || p.deleted) return { status: 200, action: "ignored" };
      return startRun(deps, { installationId: p.installation.id, repo: p.repository.full_name, defaultBranch: branch, headSha: p.after, kind: "baseline", deliveryId });
    }
    case "check_run": {
      if (p.action !== "rerequested" || p.check_run?.name !== CHECK_RUN_NAME) return { status: 200, action: "ignored" };
      // A re-run repeats the run that made this check, with that run's kind, PR and fork flag. Nothing
      // in the payload decides it: GitHub leaves pull_requests empty for forks, and a fork can name its
      // branch after the default branch, so trusting either would let a fork's commit become a baseline.
      const original = p.check_run.external_id
        ? await deps.db.query.runs.findFirst({ where: eq(runs.id, String(p.check_run.external_id)) })
        : undefined;
      const ctx = original?.summary as { github?: GitHubRunContext; fork?: boolean } | null | undefined;
      if (
        !original ||
        original.kind !== "pr" ||
        original.prNumber == null ||
        ctx?.github?.repo !== p.repository.full_name ||
        ctx?.github?.installationId !== p.installation.id ||
        original.headSha !== p.check_run.head_sha
      )
        return { status: 200, action: "ignored_unknown_check_run" };
      return startRun(deps, {
        installationId: p.installation.id,
        repo: p.repository.full_name,
        defaultBranch: p.repository.default_branch,
        headSha: original.headSha!,
        baseSha: original.baseSha ?? undefined,
        prNumber: original.prNumber,
        kind: "pr",
        fork: !!ctx?.fork,
        force: true,
        deliveryId,
      });
    }
    default:
      return { status: 200, action: "ignored" };
  }
}

async function installation(deps: GitHubWebhookDeps, p: any): Promise<WebhookResult> {
  const id = p.installation.id as number;
  if (p.action === "deleted") {
    const row = await deps.db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, id) });
    await deps.db.delete(githubInstallations).where(eq(githubInstallations.installationId, id));
    // with no installation left, the org's data stays but only its owners keep access
    if (row) {
      const others = await deps.db.query.githubInstallations.findFirst({ where: eq(githubInstallations.orgId, row.orgId) });
      if (!others) await deps.db.delete(memberships).where(and(eq(memberships.orgId, row.orgId), ne(memberships.role, "owner")));
    }
    return { status: 200, action: "uninstalled" };
  }
  if (p.action === "created" && typeof p.sender?.id === "number") await recordInstaller(deps, id, p);
  const existing = await deps.db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, id) });
  const added: string[] = (p.repositories ?? p.repositories_added ?? []).map((r: any) => r.full_name);
  const removed = new Set<string>((p.repositories_removed ?? []).map((r: any) => r.full_name));
  if (!existing) {
    await ensureInstallationOrg(
      deps.db,
      { installationId: id, accountLogin: p.installation.account?.login ?? "", accountId: p.installation.account?.id, repos: added },
      deps.appConfig,
    );
    if (typeof p.sender?.id === "number") await recordInstaller(deps, id, p);
  } else {
    const repos = [...new Set([...existing.repos, ...added])].filter((r) => !removed.has(r));
    await deps.db.update(githubInstallations).set({ repos }).where(eq(githubInstallations.installationId, id));
  }
  return { status: 200, action: existing ? "repositories_updated" : "installed" };
}

interface StartInput {
  installationId: number;
  repo: string;
  defaultBranch: string;
  headSha: string;
  baseSha?: string;
  prNumber?: number;
  kind: "pr" | "baseline";
  force?: boolean;
  /** the pull request comes from a fork */
  fork?: boolean;
  /** GitHub delivery ID: a redelivery reuses the run it already created */
  deliveryId?: string;
}

/** Find or create the project for a repo that carries a Silmas config. */
async function projectForRepo(deps: GitHubWebhookDeps, gh: InstallationClient, s: StartInput) {
  const inst = await deps.db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, s.installationId) });
  if (!inst) return { error: "unknown_installation" as const };
  let project = await deps.db.query.projects.findFirst({ where: and(eq(projects.orgId, inst.orgId), eq(projects.repo, s.repo)) });
  const path = project?.configPath ?? ".silmas/silmas.yaml";
  // A pull request's own config is untrusted (anyone can open one, forks included): trigger paths,
  // repeats and everything else come from its base commit. Only a PR that adds Silmas has none there.
  let configText = s.kind === "pr" && s.baseSha ? await gh.fileText(s.repo, path, s.baseSha) : null;
  configText ??= await gh.fileText(s.repo, path, s.headSha);
  if (!configText) return { error: "no_config" as const };
  let config: SilmasConfig;
  try {
    config = parseConfig(configText);
  } catch {
    return { error: "invalid_config" as const };
  }
  if (!project) {
    // the config's project name may already belong to another repository in this org: never attach
    // this repository's runs to it; fall back to a name derived from the repository instead
    const repoName = s.repo.split("/").pop()!.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    for (const slug of [config.project, `${config.project}-${repoName}`, `${repoName}-${newId("x").slice(-6).toLowerCase()}`]) {
      [project] = await deps.db
        .insert(projects)
        .values({ id: newId("prj"), orgId: inst.orgId, slug, repo: s.repo, defaultBranch: s.defaultBranch })
        .onConflictDoNothing()
        .returning();
      // a concurrent delivery may have created it for this same repository
      project ??= await deps.db.query.projects.findFirst({ where: and(eq(projects.orgId, inst.orgId), eq(projects.repo, s.repo)) });
      if (project) break;
    }
    if (!project) return { error: "project_name_taken" as const };
  }
  return { project, config };
}

async function startRun(deps: GitHubWebhookDeps, s: StartInput): Promise<WebhookResult> {
  // a redelivery of a delivery that already created its run continues that run instead of a second one
  if (s.deliveryId) {
    const prior = await deps.db.query.runs.findFirst({ where: sql`${runs.summary}->>'deliveryId' = ${s.deliveryId}` });
    if (prior) {
      if (prior.status === "queued") await deps.enqueueRun(prior.id);
      return { status: 202, action: "run_started", runId: prior.id };
    }
  }
  const gh = await deps.app.installation(s.installationId);
  const found = await projectForRepo(deps, gh, s);
  if ("error" in found) return { status: 200, action: found.error! };
  const { project, config } = found;

  // PRs only run when they touch the configured paths (re-runs always run)
  if (s.kind === "pr" && !s.force && s.prNumber && config.triggers.pull_request?.paths?.length) {
    const files = await gh.listPullFiles(s.repo, s.prNumber);
    if (!files.some((f) => matchesAny(f.filename, config.triggers.pull_request!.paths))) return { status: 200, action: "no_matching_paths" };
  }
  // spending and concurrency limits: a PR still gets a visible, neutral check saying why it was skipped
  const runId = newId("run");
  const github: GitHubRunContext = { installationId: s.installationId, repo: s.repo, headSha: s.headSha, baseSha: s.baseSha };
  // the run row comes first, keyed to the delivery, so a failure below never orphans a check run;
  // the limits are checked and the row created under one lock, so concurrent pushes can't overshoot
  const admit = await admitAndCreateRun(deps.db, {
    id: runId,
    orgId: project.orgId,
    projectId: project.id,
    trigger: s.kind === "pr" ? "pull_request" : "push",
    kind: s.kind,
    repeats: s.kind === "pr" ? config.repeats.pull_request : config.repeats.baseline,
    ref: s.kind === "pr" ? `pull/${s.prNumber}` : s.defaultBranch,
    headSha: s.headSha,
    baseSha: s.baseSha ?? null,
    prNumber: s.prNumber ?? null,
    summary: { github, ...(s.deliveryId ? { deliveryId: s.deliveryId } : {}), ...(s.fork ? { fork: true } : {}) },
  });
  if (!admit.ok) {
    if (s.kind === "pr")
      await gh.createCheckRun(s.repo, {
        name: CHECK_RUN_NAME,
        head_sha: s.headSha,
        status: "completed",
        conclusion: "neutral",
        output: { title: "Skipped: usage limit reached", summary: `Silmas did not run on this commit: ${admit.reason}. Re-run this check later.` },
      });
    return { status: 200, action: "limit_reached" };
  }
  if (s.kind === "pr") {
    let check: { id: number };
    try {
      check = await gh.createCheckRun(s.repo, {
        name: CHECK_RUN_NAME,
        head_sha: s.headSha,
        status: "in_progress",
        external_id: runId,
        details_url: deps.appUrl ? `${deps.appUrl.replace(/\/$/, "")}/runs/${runId}` : undefined,
        output: { title: "Running agent trials", summary: "Silmas is snapshotting the docs and running the impacted tasks." },
      });
    } catch (e) {
      // without a check run, a PR run would spend its budget with nowhere to report: don't run it
      await deps.db
        .update(runs)
        .set({ status: "failed", error: `could not create the GitHub check: ${e instanceof Error ? e.message : String(e)}`, finishedAt: new Date() })
        .where(eq(runs.id, runId));
      throw e;
    }
    github.checkRunId = check.id;
    await deps.db
      .update(runs)
      .set({ githubCheckRunId: check.id, summary: sql`jsonb_set(${runs.summary}, '{github}', ${JSON.stringify(github)}::jsonb)` })
      .where(eq(runs.id, runId));
  }
  await deps.enqueueRun(runId);
  return { status: 202, action: "run_started", runId };
}

/** Remember who installed the App, and make them an owner of its org if they have signed in before. */
async function recordInstaller(deps: GitHubWebhookDeps, installationId: number, p: any) {
  const inst = await deps.db.query.githubInstallations.findFirst({ where: eq(githubInstallations.installationId, installationId) });
  if (!inst) return;
  await deps.db.update(githubInstallations).set({ installerGithubId: p.sender.id }).where(eq(githubInstallations.installationId, installationId));
  const user = await deps.db.query.users.findFirst({ where: eq(users.githubId, p.sender.id) });
  if (user)
    await deps.db
      .insert(memberships)
      .values({ orgId: inst.orgId, userId: user.id, role: "owner" })
      .onConflictDoUpdate({ target: [memberships.orgId, memberships.userId], set: { role: "owner" } });
}
