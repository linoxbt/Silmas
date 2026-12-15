import { timingSafeEqual } from "node:crypto";
import { newId } from "@silmas/core";
import { orgs } from "@silmas/db";
import { issueApiToken } from "@/server/api";
import { appDeps } from "@/server/deps";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * First-run setup for hosted deployments, where `pnpm bootstrap` cannot reach the database:
 * creates the first organization and returns its API token (shown once). It only works while
 * SILMAS_BOOTSTRAP_SECRET is set and no organization exists yet.
 */
export async function POST(req: Request) {
  const secret = process.env.SILMAS_BOOTSTRAP_SECRET;
  if (!secret) return Response.json({ error: "not found" }, { status: 404 });
  const given = Buffer.from((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const { db } = appDeps();
  if ((await db.select({ id: orgs.id }).from(orgs).limit(1)).length) {
    return Response.json({ error: "already bootstrapped: an organization exists" }, { status: 409 });
  }
  const body = (await req.json().catch(() => ({}))) as { org?: unknown };
  const name = typeof body.org === "string" && body.org.trim() ? body.org.trim().slice(0, 100) : "My organization";
  const orgId = newId("org");
  await db.insert(orgs).values({ id: orgId, name });
  const token = await issueApiToken(db, orgId, { name: "bootstrap" });
  return Response.json({ org: orgId, token }, { status: 201 });
}
