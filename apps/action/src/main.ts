import { appendFileSync, readFileSync } from "node:fs";
import { exitFor, formatRun, waitForRun } from "@silmas/cli/client";

/** GitHub Action entry (spec 9.2): start a hosted run for this commit, wait, summarise, gate. */
export interface ActionEnv {
  env: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
}

const input = (env: NodeJS.ProcessEnv, name: string) => (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();

function setOutput(env: NodeJS.ProcessEnv, name: string, value: string) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value.replace(/\n/g, " ")}\n`);
}

export function eventRefs(env: NodeJS.ProcessEnv) {
  let ref = env.GITHUB_SHA ?? "";
  let base: string | undefined;
  let mode: "pr" | "full" = "full";
  try {
    const ev = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : null;
    if (ev?.pull_request) {
      ref = ev.pull_request.head.sha;
      base = ev.pull_request.base.sha;
      mode = "pr";
    }
  } catch {
    /* no event payload: run the full suite on GITHUB_SHA */
  }
  return { ref, base, mode };
}

export async function runAction(a: ActionEnv): Promise<number> {
  const { env } = a;
  const log = a.log ?? ((s: string) => process.stdout.write(s + "\n"));
  const project = input(env, "project");
  const token = input(env, "token");
  const failOn = input(env, "fail-on") || "regression";
  const apiUrl = (input(env, "api-url") || "https://app.silmas.dev").replace(/\/$/, "");
  if (!project || !token) {
    log("::error::inputs `project` and `token` are required");
    return 2;
  }
  if (!["regression", "any-failure", "never"].includes(failOn)) {
    log(`::error::fail-on must be regression, any-failure or never (got ${failOn})`);
    return 2;
  }
  log(`::add-mask::${token}`);
  const f = a.fetchFn ?? fetch;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await f(`${apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "silmas-action" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data?.error?.message ?? ""}`);
    return data;
  };
  try {
    const { ref, base, mode } = eventRefs(env);
    const { data: run } = await call("POST", "/v1/runs", { project, ref, base_ref: base, mode, docs_url: input(env, "docs-url") || undefined });
    const url = `${apiUrl}/runs/${run.id}`;
    setOutput(env, "run-id", run.id);
    setOutput(env, "report-url", url);
    log(`Silmas run ${run.id}: ${url}`);
    const result = await waitForRun({ call }, run.id, Number(input(env, "timeout-minutes") || 30), { err: log, sleep: a.sleep });
    const findings = (await call("GET", `/v1/runs/${run.id}/findings`)).data ?? [];
    setOutput(env, "conclusion", result.conclusion ?? result.status);
    const text = formatRun(result, findings, url);
    log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `## Silmas / agent integrations\n\n\`\`\`\n${text}\n\`\`\`\n`);
    if (result.status !== "completed") {
      log(`::error::Silmas run ${result.status}${result.error ? `: ${result.error}` : ""}`);
      return 3;
    }
    const code = exitFor(failOn, result.conclusion, (result.counts?.failed ?? 0) > 0);
    if (code) log(`::error::Silmas found documentation regressions (${findings.length} findings)`);
    return code;
  } catch (e) {
    log(`::error::${(e as Error).message}`);
    return 3;
  }
}
