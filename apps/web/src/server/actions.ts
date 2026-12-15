"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { appDeps } from "./deps";
import { deleteSecret, putSecret, recordFeedback, viewerForToken } from "./dashboard";
import { requireViewer, SESSION_COOKIE } from "./session";

export async function login(_prev: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  const token = String(form.get("token") ?? "").trim();
  if (!(await viewerForToken(appDeps().db, token))) return { error: "That token is not valid." };
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 14 });
  redirect("/projects");
}

export async function logout() {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}

export async function sendFeedback(form: FormData) {
  const viewer = await requireViewer();
  const findingId = String(form.get("finding") ?? "");
  const verdict = form.get("verdict") === "wrong" ? "wrong" : "useful";
  await recordFeedback(appDeps().db, viewer, findingId, verdict, String(form.get("note") ?? "") || undefined);
  revalidatePath(`/runs/${String(form.get("run") ?? "")}`);
}

export async function saveSecret(_prev: { error?: string; ok?: string } | undefined, form: FormData): Promise<{ error?: string; ok?: string }> {
  const viewer = await requireViewer();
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
  await deleteSecret(appDeps().db, viewer, String(form.get("project") ?? ""), String(form.get("name") ?? ""));
  revalidatePath(`/projects/${String(form.get("slug") ?? "")}`);
}
