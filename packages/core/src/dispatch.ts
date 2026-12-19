import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * One secret, several uses: each use gets its own key derived from the secret, so a value signed
 * for one purpose (a download link, say) can never be replayed as another (starting a run).
 */
export const purposeKey = (secret: string, purpose: string) => createHmac("sha256", secret).update(`silmas:${purpose}`).digest();

/** How long a dispatch request stays valid. */
export const DISPATCH_TTL_S = 10 * 60;

/** Proof that a background-run request came from this app, valid until `exp` (unix seconds). */
export const runDispatchSignature = (secret: string, runId: string, exp: number) =>
  createHmac("sha256", purposeKey(secret, "dispatch")).update(`execute-run\n${runId}\n${exp}`).digest("hex");

export function signDispatch(secret: string, runId: string, now = Date.now()) {
  const exp = Math.floor(now / 1000) + DISPATCH_TTL_S;
  return { runId, exp, sig: runDispatchSignature(secret, runId, exp) };
}

/** True when the body is a current, correctly signed dispatch for its run. */
export function verifyDispatch(secret: string, body: unknown, now = Date.now()): body is { runId: string; exp: number; sig: string } {
  const b = body as { runId?: unknown; exp?: unknown; sig?: unknown } | null;
  if (!b || typeof b.runId !== "string" || typeof b.exp !== "number" || typeof b.sig !== "string") return false;
  if (b.exp < Math.floor(now / 1000) || b.exp > Math.floor(now / 1000) + DISPATCH_TTL_S + 60) return false;
  const want = Buffer.from(runDispatchSignature(secret, b.runId, b.exp));
  const got = Buffer.from(b.sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
