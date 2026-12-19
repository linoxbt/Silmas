import { verifyDispatch } from "@silmas/core";

/**
 * Executes one pipeline run on Netlify (spec 14). The app posts a signed { runId, exp, sig } here
 * when a run is queued; background functions answer 202 straight away and may keep working for 15
 * minutes. The run's lease makes a repeated request harmless; the expiry stops old ones replaying.
 */
export default async (req: Request) => {
  const key = process.env.SILMAS_URL_SIGNING_KEY;
  if (req.method !== "POST" || !key) return new Response("not found", { status: 404 });
  const body = await req.json().catch(() => null);
  if (!verifyDispatch(key, body)) return new Response("forbidden", { status: 403 });

  const worker = await import("@silmas/worker");
  try {
    await worker.executeQueuedRun(body.runId);
  } catch (e) {
    console.error(`run ${body.runId} failed`, e);
  }
};
