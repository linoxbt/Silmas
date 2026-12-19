import type { EnvErrorCause } from "@silmas/core";

/**
 * Sort an exception from a model call (spec 4.1). Only the environment's fault becomes ENV_ERROR,
 * which is retried and left out of pass rates: timeouts, network failures, rejected keys, rate
 * limits and provider outages. Anything else (no valid plan, schema mismatch, step limit reached)
 * is the agent failing to work out the task from the docs: a DISCOVERY_FAILURE that counts.
 */
export function agentErrorKind(e: unknown): { kind: "env"; cause: EnvErrorCause; detail: string } | { kind: "agent"; detail: string } {
  const err = e as { name?: string; message?: string; statusCode?: number; status?: number; cause?: unknown; lastError?: unknown } | undefined;
  const detail = (err?.message ?? String(e)).slice(0, 2000);
  const name = err?.name ?? "";
  if (/abort|timeout/i.test(name) || /\b(aborted|timed? ?out|timeout)\b/i.test(detail)) return { kind: "env", cause: "timeout", detail };
  const status = err?.statusCode ?? err?.status ?? (err?.lastError as { statusCode?: number } | undefined)?.statusCode;
  if (typeof status === "number" && (status === 401 || status === 402 || status === 403 || status === 408 || status === 409 || status === 429 || status >= 500)) return { kind: "env", cause: "provider_error", detail };
  if (/APICallError|RetryError|LoadAPIKeyError|NoSuchModelError/.test(name)) return { kind: "env", cause: "provider_error", detail };
  if (/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|network|rate.?limit|overloaded|credits?|quota|api key|unauthori[sz]ed/i.test(detail)) return { kind: "env", cause: "provider_error", detail };
  return { kind: "agent", detail };
}

/** Token usage an AI SDK error carries (NoObjectGeneratedError does), so failed calls are still billed. */
export function usageFromError(e: unknown): { inputTokens: number; outputTokens: number } {
  const u = (e as { usage?: { inputTokens?: number; outputTokens?: number } } | undefined)?.usage;
  return { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0 };
}

/**
 * An environment error that retrying will not fix soon: the account is out of credit or quota, the key is
 * rejected, or the model does not exist. Rate limits, timeouts and outages are transient and do not count.
 */
export function isHardProviderFailure(detail: string | null | undefined): boolean {
  if (!detail) return false;
  if (/rate.?limit|too many requests|overloaded|timed? ?out|timeout/i.test(detail)) return false;
  return /credits?\b|quota|insufficient|billing|payment required|api key|unauthori[sz]ed|forbidden|invalid.{0,20}key|no such model|model.{0,30}(not found|does not exist)|\b40[123]\b/i.test(detail);
}
