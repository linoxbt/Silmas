import { createHmac } from "node:crypto";
import type { CapturedExchange } from "@silmas/core";

/** Per-trial recorder configuration (spec 6.4, egress recorder). */
export interface TrialRegistration {
  trialId: string;
  /** hosts the agent may reach; everything else is refused and logged */
  allowHosts: string[];
  /** where each allowed host is actually served: Prism mock, Prism proxy or a sandbox */
  upstreams: Record<string, string>;
  /** placeholder the agent sees, swapped for the real credential at egress */
  credential?: { placeholder: string; value: string };
  /** header names and JSON body keys to redact before persisting */
  redact?: string[];
}

export const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

export class RecorderClient {
  constructor(readonly baseUrl: string, private signingKey: string, private fetchFn: typeof fetch = fetch) {}

  private async control(method: string, path: string, body?: unknown) {
    const text = body === undefined ? "" : JSON.stringify(body);
    const res = await this.fetchFn(`${this.baseUrl}/control${path}`, {
      method,
      headers: { "content-type": "application/json", "x-silmas-signature": sign(this.signingKey, `${method} ${path}\n${text}`) },
      body: body === undefined ? undefined : text,
    });
    if (!res.ok) throw new Error(`recorder ${method} ${path} failed: ${res.status} ${await res.text()}`);
    return res;
  }

  async registerTrial(reg: TrialRegistration) {
    await this.control("POST", "/trials", reg);
  }

  async exchanges(trialId: string): Promise<CapturedExchange[]> {
    return (await (await this.control("GET", `/trials/${encodeURIComponent(trialId)}/exchanges`)).json()) as CapturedExchange[];
  }

  async probes(trialId: string): Promise<string[]> {
    return (await (await this.control("GET", `/trials/${encodeURIComponent(trialId)}/probes`)).json()) as string[];
  }

  async release(trialId: string) {
    await this.control("DELETE", `/trials/${encodeURIComponent(trialId)}`);
  }

  /** Plan mode: send a planned request through the recorder's gateway route. */
  gatewayUrl(trialId: string, step: number, target: string): string {
    const u = new URL(target);
    return `${this.baseUrl}/t/${encodeURIComponent(trialId)}/${step}/${u.protocol.replace(":", "")}/${u.host}${u.pathname}${u.search}`;
  }

  /** Code mode: HTTPS_PROXY value carrying the trial ID as proxy credentials. */
  proxyUrl(trialId: string, token: string): string {
    const u = new URL(this.baseUrl);
    u.username = encodeURIComponent(trialId);
    u.password = encodeURIComponent(token);
    return u.toString().replace(/\/$/, "");
  }
}
