import { createSign } from "node:crypto";

/**
 * Minimal GitHub App client over the REST API (spec 7.1). Uses `fetch` directly so it is easy to point at
 * a fake in tests; only the endpoints Silmas needs are wrapped.
 */
export interface GitHubAppOptions {
  appId: string;
  privateKey: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  now?: () => number;
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** App JWT (RS256), valid for at most 10 minutes; backdated 60 s for clock drift. */
export function appJwt(appId: string, privateKey: string, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000) - 60;
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: appId }));
  const sig = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey.replace(/\\n/g, "\n"));
  return `${header}.${payload}.${b64url(sig)}`;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
  ) {
    super(`GitHub ${status} on ${path}: ${message}`);
  }
}

export class GitHubApp {
  readonly apiUrl: string;
  private fetchFn: typeof fetch;
  private tokens = new Map<number, { token: string; expiresAt: number }>();
  constructor(private opts: GitHubAppOptions) {
    this.apiUrl = (opts.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  static fromEnv(env = process.env) {
    if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
    return new GitHubApp({ appId: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY, apiUrl: env.GITHUB_API_URL });
  }

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  async request<T = any>(method: string, path: string, auth: string, body?: unknown, accept = "application/vnd.github+json"): Promise<T> {
    const res = await this.fetchFn(`${this.apiUrl}${path}`, {
      method,
      headers: {
        accept,
        authorization: auth,
        "x-github-api-version": "2022-11-28",
        "user-agent": "silmas-app",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new GitHubError(res.status, path, (await res.text()).slice(0, 500));
    if (res.status === 204) return undefined as T;
    // raw file contents come back labelled application/vnd.github.raw+json but are not JSON
    const ct = res.headers.get("content-type") ?? "";
    const raw = accept.includes(".raw") || ct.includes(".raw");
    return (!raw && ct.includes("json") ? await res.json() : await res.arrayBuffer()) as T;
  }

  /** Installation access token, cached until five minutes before it expires. */
  async installationToken(installationId: number) {
    const hit = this.tokens.get(installationId);
    if (hit && hit.expiresAt - 300_000 > this.now()) return hit.token;
    const r = await this.request<{ token: string; expires_at: string }>(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      `Bearer ${appJwt(this.opts.appId, this.opts.privateKey, this.now())}`,
    );
    this.tokens.set(installationId, { token: r.token, expiresAt: Date.parse(r.expires_at) });
    return r.token;
  }

  async installation(installationId: number) {
    const token = await this.installationToken(installationId);
    return new InstallationClient(this, `token ${token}`);
  }
}

export interface CheckRunOutputPayload {
  title: string;
  summary: string;
  text?: string;
  annotations?: {
    path: string;
    start_line: number;
    end_line: number;
    annotation_level: "notice" | "warning" | "failure";
    title?: string;
    message: string;
    raw_details?: string;
  }[];
}

/** Calls made as one installation. */
export class InstallationClient {
  constructor(
    private app: GitHubApp,
    private auth: string,
  ) {}
  private r<T = any>(method: string, path: string, body?: unknown, accept?: string) {
    return this.app.request<T>(method, path, this.auth, body, accept);
  }

  createCheckRun(repo: string, p: { name: string; head_sha: string; status?: "queued" | "in_progress" | "completed"; conclusion?: "neutral" | "skipped"; details_url?: string; external_id?: string; output?: CheckRunOutputPayload }) {
    return this.r<{ id: number }>("POST", `/repos/${repo}/check-runs`, { status: "in_progress", started_at: new Date().toISOString(), ...p });
  }
  updateCheckRun(repo: string, id: number, p: Record<string, unknown>) {
    return this.r<{ id: number }>("PATCH", `/repos/${repo}/check-runs/${id}`, p);
  }
  listPullFiles(repo: string, n: number) {
    return this.r<{ filename: string; status: string }[]>("GET", `/repos/${repo}/pulls/${n}/files?per_page=100`);
  }
  async fileText(repo: string, path: string, ref: string): Promise<string | null> {
    try {
      const buf = await this.r<ArrayBuffer>("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`, undefined, "application/vnd.github.raw+json");
      return Buffer.from(buf as ArrayBuffer).toString("utf8");
    } catch (e) {
      if (e instanceof GitHubError && e.status === 404) return null;
      throw e;
    }
  }
  /** The commit SHA a branch, tag or SHA points at. */
  async commitSha(repo: string, ref: string): Promise<string> {
    const c = await this.r<{ sha: string }>("GET", `/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return c.sha;
  }
  tarball(repo: string, ref: string) {
    return this.r<ArrayBuffer>("GET", `/repos/${repo}/tarball/${encodeURIComponent(ref)}`, undefined, "application/vnd.github+json");
  }
  createReviewComment(repo: string, n: number, p: { body: string; commit_id: string; path: string; line: number; side?: "RIGHT" }) {
    return this.r("POST", `/repos/${repo}/pulls/${n}/comments`, { side: "RIGHT", ...p });
  }
}
