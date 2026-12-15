"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { appDeps } from "./deps";
import { viewerForToken } from "./dashboard";
import { SESSION_COOKIE } from "./session";

export async function login(_prev: { error?: string } | undefined, form: FormData): Promise<{ error?: string }> {
  const token = String(form.get("token") ?? "").trim();
  if (!(await viewerForToken(appDeps().db, token))) return { error: "That token is not valid." };
  (await cookies()).set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 60 * 60 * 24 * 14 });
  redirect("/");
}

export async function logout() {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}
