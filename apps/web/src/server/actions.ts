"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { appDeps } from "./deps";
import { deleteSecret, putSecret, recordFeedback, viewerForToken } from "./dashboard";
import { requireViewer, SESSION_COOKIE } from "./session";
import { deleteSession, SESSION_PREFIX, switchSessionOrg } from "@silmas/github";
import { admitAndCreateRun, and, apiTokens, eq, projects, runs } from "@silmas/db";
import { newId, TOKEN_DEFAULT_DAYS, type RunKind, type Scope } from "@silmas/core";
import { issueApiToken } from "./api";
import { canAdmin, canRun, coverageProblem, repoCoverage } from "./github";

export async function login(_prev: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  const token = String(form.get("token") ?? "").trim();
  if (token.startsWith(SESSION_PREFIX) || !(await viewerForToken(appDeps().db, token))) return { error: "That token is not valid." };
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 14 });
  redirect("/projects");
}

export async function logout() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token?.startsWith(SESSION_PREFIX)) await deleteSession(appDeps().db, token);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}

export async function sendFeedback(form: FormData) {
  const viewer = await requireViewer();
  if (!canRun(viewer)) return;
  const findingId = String(form.get("finding") ?? "");
  const verdict = form.get("verdict") === "wrong" ? "wrong" : "useful";
  await recordFeedback(appDeps().db, viewer, findingId, verdict, String(form.get("note") ?? "") || undefined);
  revalidatePath(`/runs/${String(form.get("run") ?? "")}`);
}

export async function saveSecret(_prev: { error?: string; ok?: string } | undefined, form: FormData): Promise<{ error?: string; ok?: string }> {
  const viewer = await requireViewer();
  if (!canAdmin(viewer)) return { error: "Only organization owners and admins can change secrets." };
  const deps = appDeps();
  if (!deps.kms) return { error: "Secret storage is not configured (set SILMAS_MASTER_KEY)." };
  const projectId = String(form.get("project") ?? "");
  const name = String(form.get("name") ?? "").trim();
  const err = await putSecret(deps.db, deps.kms, viewer, projectId, name, String(form.get("value") ?? ""));
  if (err) return { error: err };
  revalidatePath(`/projects/${String(form.get("slug") ?? "")}`);
  return { ok: `Saved ${name}.` };
}

export async function removeSecret(form: FormData) {
  const viewer = await requireViewer();
  if (!canAdmin(viewer)) return;
  await deleteSecret(appDeps().db, viewer, String(form.get("project") ?? ""), String(form.get("name") ?? ""));
  revalidatePath(`/projects/${String(form.get("slug") ?? "")}`);
}

export async function createToken(_prev: { error?: string; token?: string; name?: string } | undefined, form: FormData): Promise<{ error?: string; token?: string; name?: string }> {
  const viewer = await requireViewer();
  if (!canAdmin(viewer)) return { error: "Only organization owners and admins can create tokens." };
  const db = appDeps().db;
  const name = String(form.get("name") ?? "").trim().slice(0, 60) || "token";
  const access = String(form.get("access") ?? "run");
  const scopes: Scope[] = access === "admin" ? ["read", "run", "admin"] : access === "read" ? ["read"] : ["read", "run"];
  const days = String(form.get("expires") ?? String(TOKEN_DEFAULT_DAYS));
  const expiresInDays = days === "never" ? null : Number(days) || TOKEN_DEFAULT_DAYS;
  const projectId = String(form.get("project") ?? "") || undefined;
  if (projectId && !(await db.query.projects.findFirst({ where: and(eq(projects.id, projectId), eq(projects.orgId, viewer.orgId)) })))
    return { error: "That project is not in this organization." };
  const token = await issueApiToken(db, viewer.orgId, { projectId, name, scopes, expiresInDays });
  revalidatePath("/settings");
  return { token, name };
}

export async function revokeToken(form: FormData) {
  const viewer = await requireViewer();
  if (!canAdmin(viewer)) return;
  await appDeps().db.delete(apiTokens).where(and(eq(apiTokens.id, String(form.get("id") ?? "")), eq(apiTokens.orgId, viewer.orgId)));
  revalidatePath("/settings");
}

export async function switchOrg(form: FormData) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) await switchSessionOrg(appDeps().db, token, String(form.get("org") ?? ""));
  redirect("/projects");
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^[\w./-]{1,200}$/;

export interface ProjectFormState {
  error?: string;
  field?: "slug" | "repo" | "branch" | "config";
}

/** Create a project from the dashboard (same rules as POST /v1/projects), optionally starting its first run. */
export async function createProject(_prev: ProjectFormState | undefined, form: FormData): Promise<ProjectFormState> {
  const viewer = await requireViewer();
  if (viewer.projectId) return { error: "This sign-in is limited to one project and cannot create others." };
  if (!canAdmin(viewer)) return { error: "Only organization owners and admins can create projects." };
  const slug = String(form.get("slug") ?? "").trim().toLowerCase();
  const repo = String(form.get("repo") ?? "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
  const branch = String(form.get("branch") ?? "").trim() || "main";
  const config = String(form.get("config") ?? "").trim() || ".silmas/silmas.yaml";
  if (!SLUG.test(slug)) return { field: "slug", error: "Use 2 to 63 lowercase letters, digits or dashes, starting with a letter or digit." };
  if (repo && !REPO.test(repo)) return { field: "repo", error: "Write the repository as owner/name, for example acme/payments-api." };
  if (!BRANCH.test(branch)) return { field: "branch", error: "That is not a valid branch name." };
  if (config.startsWith("/") || config.includes("..")) return { field: "config", error: "The config path is relative to the repository root." };
  let repoName = repo;
  if (repo) {
    const cov = await repoCoverage(viewer.orgId, repo);
    if (!cov.covered) return { field: "repo", error: coverageProblem(cov, repo) };
    repoName = cov.name;
  }
  const db = appDeps().db;
  const [row] = await db
    .insert(projects)
    .values({ id: newId("prj"), orgId: viewer.orgId, slug, repo: repoName || null, defaultBranch: branch, configPath: config })
    .onConflictDoNothing()
    .returning();
  if (!row) return { field: "slug", error: `A project called ${slug} already exists in this organization.` };
  if (repo && form.get("run") === "on") {
    const q = await queueRun(viewer.orgId, row.id, branch, "baseline");
    redirect("runId" in q ? `/runs/${q.runId}` : `/projects/${slug}?error=${encodeURIComponent(q.error)}`);
  }
  revalidatePath("/projects");
  redirect(`/projects/${slug}`);
}

async function queueRun(orgId: string, projectId: string, ref: string, kind: RunKind) {
  const deps = appDeps();
  // the dashboard is held to the same concurrency and spending limits as the API and webhooks
  const created = await admitAndCreateRun(deps.db, { id: newId("run"), orgId, projectId, trigger: "manual", kind, repeats: 10, ref, summary: { docsUrl: null, baseRef: ref } });
  if (!created.ok) return { error: `Silmas did not start the run: ${created.reason}.` };
  const run = created.run;
  try {
    await deps.enqueueRun(run!.id);
  } catch (e) {
    await deps.db
      .update(runs)
      .set({ status: "failed", error: `setup: ${e instanceof Error ? e.message : String(e)}`, finishedAt: new Date() })
      .where(eq(runs.id, run!.id));
  }
  return { runId: run!.id };
}

/** Point a project at another repository, from the notice on its page. */
export async function changeProjectRepo(_prev: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  const viewer = await requireViewer();
  if (viewer.projectId || !canAdmin(viewer)) return { error: "Only organization owners and admins can change the project." };
  const db = appDeps().db;
  const project = await db.query.projects.findFirst({
    where: and(eq(projects.id, String(form.get("project") ?? "")), eq(projects.orgId, viewer.orgId)),
  });
  if (!project) return { error: "That project no longer exists." };
  const repo = String(form.get("repo") ?? "").trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").replace(/\/$/, "");
  if (!REPO.test(repo)) return { error: "Write the repository as owner/name, for example acme/payments-api." };
  const cov = await repoCoverage(viewer.orgId, repo);
  if (!cov.covered) return { error: coverageProblem(cov, repo) };
  await db.update(projects).set({ repo: cov.name }).where(eq(projects.id, project.id));
  revalidatePath(`/projects/${project.slug}`);
  redirect(`/projects/${project.slug}`);
}

/** "Run now" on a project page: a full run of the default branch. */
export async function startRun(form: FormData) {
  const viewer = await requireViewer();
  const project = await appDeps().db.query.projects.findFirst({
    where: and(eq(projects.id, String(form.get("project") ?? "")), eq(projects.orgId, viewer.orgId)),
  });
  if (!project || (viewer.projectId && viewer.projectId !== project.id) || !canRun(viewer)) return;
  const q = await queueRun(viewer.orgId, project.id, project.defaultBranch, "baseline");
  redirect("runId" in q ? `/runs/${q.runId}` : `/projects/${project.slug}?error=${encodeURIComponent(q.error)}`);
}
