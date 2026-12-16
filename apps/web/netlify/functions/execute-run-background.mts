import { timingSafeEqual } from "node:crypto";
import { runDispatchSignature } from "../../src/server/dispatch";

/**
 * Executes one pipeline run on Netlify (spec 14). The app posts { runId, sig } here when a run is
 * queued; background functions answer 202 straight away and may keep working for 15 minutes.
 */
export default async (req: Request) => {
  const key = process.env.SILMAS_URL_SIGNING_KEY;
  if (req.method !== "POST" || !key) return new Response("not found", { status: 404 });
  const { runId, sig } = (await req.json().catch(() => ({}))) as { runId?: string; sig?: string };
  if (typeof runId !== "string" || typeof sig !== "string") return new Response("bad request", { status: 400 });
  const want = Buffer.from(runDispatchSignature(key, runId));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return new Response("forbidden", { status: 403 });

  const worker = await import("@silmas/worker");
  const deps = await worker.productionDeps();
  await worker.installGitHubIntegration(deps.db);
  try {
    await worker.executeRun(runId, deps, await worker.productionHandlers(deps));
  } catch (e) {
    console.error(`run ${runId} failed`, e);
  }
};
