import { timingSafeEqual } from "node:crypto";
import type { BlobStore, CapturedExchange, CapturedRequest } from "@silmas/core";
import { sign, type TrialRegistration } from "@silmas/exec";

export const REDACTED = "[REDACTED]";

interface TrialState {
  reg: TrialRegistration;
  exchanges: CapturedExchange[];
  probes: string[];
  nextStep: number;
}

const DEFAULT_REDACT = ["authorization", "x-api-key", "api-key", "cookie", "set-cookie", "proxy-authorization"];
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"]);

/**
 * The egress recorder (spec 6.4): tags each request with its trial and step, enforces the per-trial
 * allowlist, swaps the placeholder credential for the real one at egress, and stores redacted
 * request/response pairs. Real keys never appear in what is persisted.
 */
export class Recorder {
  private trials = new Map<string, TrialState>();
  constructor(
    private signingKey: string,
    private blobs?: BlobStore,
    private fetchFn: typeof fetch = fetch,
  ) {}

  verifyControl(method: string, path: string, body: string, signature: string | undefined): boolean {
    if (!signature) return false;
    const want = Buffer.from(sign(this.signingKey, `${method} ${path}\n${body}`));
    const got = Buffer.from(signature);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  register(reg: TrialRegistration) {
    this.trials.set(reg.trialId, { reg, exchanges: [], probes: [], nextStep: 0 });
  }
  has(trialId: string) {
    return this.trials.has(trialId);
  }
  exchanges(trialId: string) {
    return this.trials.get(trialId)?.exchanges ?? [];
  }
  probes(trialId: string) {
    return this.trials.get(trialId)?.probes ?? [];
  }
  release(trialId: string) {
    this.trials.delete(trialId);
  }

  private redactHeaders(h: [string, string][], st: TrialState): [string, string][] {
    const names = new Set([...DEFAULT_REDACT, ...(st.reg.redact ?? [])].map((x) => x.toLowerCase()));
    return h.map(([k, v]) => {
      let val = this.scrub(v, st);
      if (names.has(k.toLowerCase())) {
        // keep the scheme and whether the placeholder was used, drop the secret
        const m = /^(\w+)\s+(.*)$/.exec(val);
        const keep = (s: string) => (s.includes(st.reg.credential?.placeholder ?? "\u0000") ? s : REDACTED);
        val = m && k.toLowerCase() === "authorization" ? `${m[1]} ${keep(m[2]!)}` : keep(val);
      }
      return [k, val];
    });
  }

  /** Replace the real credential (if it ever appears) and configured JSON keys. */
  private scrub(s: string, st: TrialState): string {
    let out = s;
    const real = st.reg.credential?.value;
    if (real) out = out.split(real).join(REDACTED);
    return out;
  }

  private redactBody(body: string | null, st: TrialState): string | null {
    if (body == null) return null;
    let out = this.scrub(body, st);
    const keys = (st.reg.redact ?? []).filter((k) => !k.includes("-"));
    if (keys.length) {
      try {
        const walk = (v: any): any =>
          Array.isArray(v) ? v.map(walk) : v && typeof v === "object"
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keys.includes(k) ? REDACTED : walk(x)]))
            : v;
        out = JSON.stringify(walk(JSON.parse(out)));
      } catch {
        /* not JSON */
      }
    }
    return out;
  }

  private swap(s: string, st: TrialState) {
    const c = st.reg.credential;
    return c ? s.split(c.placeholder).join(c.value) : s;
  }

  /** Handle one request for a trial. Returns the response to give the agent. */
  async handle(trialId: string, req: CapturedRequest, step?: number): Promise<{ status: number; headers: [string, string][]; body: string | null }> {
    const st = this.trials.get(trialId);
    if (!st) return { status: 407, headers: [["content-type", "text/plain"]], body: "unknown trial" };
    const url = new URL(req.url);
    const startedAt = Date.now();

    if (url.pathname.startsWith("/__silmas_probe/")) {
      st.probes.push(url.pathname.slice("/__silmas_probe/".length));
      return { status: 200, headers: [["content-type", "text/plain"]], body: "ok" };
    }

    const stepNo = step ?? st.nextStep;
    st.nextStep = Math.max(st.nextStep, stepNo + 1);
    const record = async (ex: Omit<CapturedExchange, "trialId" | "step" | "startedAt" | "durationMs">) => {
      const captured: CapturedExchange = {
        trialId,
        step: stepNo,
        startedAt,
        durationMs: Date.now() - startedAt,
        refused: ex.refused,
        request: { ...ex.request, headers: this.redactHeaders(ex.request.headers, st), body: this.redactBody(ex.request.body, st) },
        response: ex.response && { ...ex.response, headers: this.redactHeaders(ex.response.headers, st), body: this.redactBody(ex.response.body, st) },
      };
      st.exchanges.push(captured);
      st.exchanges.sort((a, b) => a.step - b.step);
      await this.blobs?.put(`traffic/${trialId}/${String(stepNo).padStart(3, "0")}.json`, JSON.stringify(captured));
    };

    const upstream = st.reg.allowHosts.includes(url.host) ? st.reg.upstreams[url.host] : undefined;
    if (!upstream) {
      const response = { status: 403, headers: [["content-type", "text/plain"]] as [string, string][], body: `egress to ${url.host} is not allowed` };
      await record({ request: req, response, refused: `host ${url.host} not allowlisted` });
      return response;
    }

    const target = new URL(url.pathname + url.search, upstream.endsWith("/") ? upstream : upstream + "/");
    target.pathname = (new URL(upstream).pathname.replace(/\/$/, "") + url.pathname).replace(/\/{2,}/g, "/");
    target.search = this.swap(url.search, st);
    const headers = new Headers();
    for (const [k, v] of req.headers) if (!HOP_HEADERS.has(k.toLowerCase())) headers.append(k, this.swap(v, st));
    headers.set("x-silmas-trial", trialId);
    headers.set("x-silmas-step", String(stepNo));
    let response: { status: number; headers: [string, string][]; body: string | null };
    try {
      const res = await this.fetchFn(target, {
        method: req.method,
        headers,
        body: req.body == null || ["GET", "HEAD"].includes(req.method.toUpperCase()) ? undefined : this.swap(req.body, st),
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      response = { status: res.status, headers: [...res.headers.entries()].filter(([k]) => !HOP_HEADERS.has(k)), body: text || null };
    } catch (e) {
      response = { status: 502, headers: [["content-type", "text/plain"]], body: `upstream error: ${e instanceof Error ? e.message : e}` };
    }
    await record({ request: req, response });
    return { ...response, headers: response.headers.map(([k, v]) => [k, this.scrub(v, st)]), body: response.body && this.scrub(response.body, st) };
  }
}
