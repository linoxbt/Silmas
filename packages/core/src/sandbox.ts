import { hostedMode, safeFetchText } from "./safety";

/**
 * Credential prefixes that mark production keys (Stripe-style live keys and similar). Silmas runs agents
 * that make real requests, so a sandbox target must use a test key (spec 12).
 */
const LIVE_KEY = /^(sk|pk|rk|ak|api|key)?_?live[_-]|^live[_-]|_live_|^prod[_-]|^production[_-]/i;

export function looksLikeProductionKey(value: string): boolean {
  return LIVE_KEY.test(value.trim());
}

/** Where a sandbox proves a project may send agents to it. */
export const SANDBOX_PROOF_PATH = "/.well-known/silmas.txt";

/**
 * Before any trial runs against a customer sandbox:
 *  - its credential must not look like a production key;
 *  - on the hosted service, the sandbox must serve `/.well-known/silmas.txt` containing
 *    `silmas-project=<projectId>`, so nobody can point agents at a host they do not control;
 *  - it must answer at all (a pre-flight request), so an unreachable sandbox fails the run once with a
 *    clear reason instead of turning every trial into an environment error.
 */
export async function preflightSandbox(
  sandbox: { baseUrl: string; credential: string },
  projectId: string,
  o: { env?: NodeJS.ProcessEnv; fetchFn?: typeof fetch; timeoutMs?: number } = {},
): Promise<void> {
  if (looksLikeProductionKey(sandbox.credential))
    throw new Error("the sandbox credential looks like a production (live) key; Silmas only sends agents to test environments with test keys");
  const origin = new URL(sandbox.baseUrl).origin;
  if (hostedMode(o.env ?? process.env)) {
    let proof: string;
    try {
      proof = await safeFetchText(origin + SANDBOX_PROOF_PATH, { fetchFn: o.fetchFn, timeoutMs: o.timeoutMs ?? 10_000, maxBytes: 10_000 });
    } catch (e) {
      throw new Error(`could not verify the sandbox: serve ${origin}${SANDBOX_PROOF_PATH} containing silmas-project=${projectId} (${(e as Error).message})`);
    }
    if (!proof.split(/\s+/).includes(`silmas-project=${projectId}`))
      throw new Error(`${origin}${SANDBOX_PROOF_PATH} does not contain silmas-project=${projectId}`);
    return;
  }
  const f = o.fetchFn ?? fetch;
  try {
    await f(sandbox.baseUrl, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 10_000) });
  } catch (e) {
    throw new Error(`the sandbox at ${sandbox.baseUrl} did not answer: ${(e as Error).message}`);
  }
}
