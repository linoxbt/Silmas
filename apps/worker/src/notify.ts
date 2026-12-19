import { assertPublicUrl, hmacSha256, newId, openSecret, publicFetch, type Kms } from "@silmas/core";
import { and, eq, webhookAttempts, webhookEndpoints, type Db } from "@silmas/db";
import type { RunRow } from "./pipeline/context";

export interface WebhookPayload {
  event: "run.completed" | "run.failed";
  run: { id: string; project: string; kind: string; status: string; conclusion: string | null; title?: string | null; counts?: unknown; error?: string | null; cost_usd: number };
  sent_at: string;
}

export function runEventPayload(run: RunRow): WebhookPayload {
  const s = (run.summary ?? {}) as Record<string, any>;
  return {
    event: run.status === "failed" ? "run.failed" : "run.completed",
    // sent from the report stage, before the run row flips to completed: report the outcome, not "running"
    run: {
      id: run.id,
      project: run.projectId,
      kind: run.kind,
      status: run.status === "failed" ? "failed" : "completed",
      conclusion: run.conclusion,
      title: s.check?.title ?? null,
      counts: s.counts ?? null,
      ...(run.status === "failed" ? { error: run.error } : {}),
      cost_usd: run.costUsd,
    },
    sent_at: new Date().toISOString(),
  };
}

/**
 * Deliver a run event to the project's registered webhooks (spec 9.1): JSON body signed with
 * HMAC-SHA256 in `X-Silmas-Signature`, up to `maxAttempts` tries with backoff, every attempt recorded.
 */
export async function deliverRunWebhooks(
  db: Db,
  kms: Kms,
  run: RunRow,
  opts: { fetchFn?: typeof fetch; maxAttempts?: number; backoffMs?: number; timeoutMs?: number } = {},
) {
  const payload = runEventPayload(run);
  const endpoints = await db.select().from(webhookEndpoints).where(and(eq(webhookEndpoints.projectId, run.projectId), eq(webhookEndpoints.active, true)));
  const results: { endpointId: string; ok: boolean; attempts: number; status?: number }[] = [];
  for (const ep of endpoints) {
    if (!ep.events.includes(payload.event)) continue;
    const secret = await openSecret(kms, { ciphertext: ep.secretCiphertext, dekWrapped: ep.dekWrapped });
    const body = JSON.stringify(payload);
    // checked at delivery too: DNS can change after the endpoint was registered
    if (!opts.fetchFn) {
      const safe = await assertPublicUrl(ep.url).then(
        () => true,
        () => false,
      );
      if (!safe) {
        await db.insert(webhookAttempts).values({ id: newId("wha"), endpointId: ep.id, runId: run.id, event: payload.event, attempt: 1, statusCode: null, nextRetryAt: null });
        results.push({ endpointId: ep.id, ok: false, attempts: 1 });
        continue;
      }
    }
    const max = opts.maxAttempts ?? 3;
    let ok = false;
    let status: number | undefined;
    let attempt = 0;
    while (!ok && attempt < max) {
      attempt++;
      const ts = Math.floor(Date.now() / 1000);
      try {
        const res = await (opts.fetchFn ?? publicFetch)(ep.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "Silmas-Webhooks/1",
            "x-silmas-event": payload.event,
            "x-silmas-delivery": newId("dlv"),
            "x-silmas-signature": hmacSha256(secret, body),
            // replay protection: sign the timestamp with the body; receivers reject old timestamps
            "x-silmas-timestamp": String(ts),
            "x-silmas-signature-v2": hmacSha256(secret, `${ts}.${body}`),
          },
          body,
          signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
          redirect: "manual",
        });
        status = res.status;
        ok = res.status >= 200 && res.status < 300;
      } catch {
        status = undefined;
      }
      const retry = !ok && attempt < max;
      await db.insert(webhookAttempts).values({
        id: newId("wha"),
        endpointId: ep.id,
        runId: run.id,
        event: payload.event,
        attempt,
        statusCode: status ?? null,
        nextRetryAt: retry ? new Date(Date.now() + (opts.backoffMs ?? 2000) * 2 ** (attempt - 1)) : null,
      });
      if (retry) await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 2000) * 2 ** (attempt - 1)));
    }
    results.push({ endpointId: ep.id, ok, attempts: attempt, status });
  }
  return results;
}
