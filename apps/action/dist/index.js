// src/main.ts
import { appendFileSync, readFileSync } from "node:fs";

// ../cli/src/client.ts
function exitFor(failOn, conclusion, anyFailure) {
  if (failOn === "never") return 0;
  if (failOn === "any-failure") return anyFailure || conclusion === "failure" ? 1 : 0;
  return conclusion === "failure" ? 1 : 0;
}
async function waitForRun(c, id, timeoutMinutes, io) {
  const deadline = Date.now() + timeoutMinutes * 6e4;
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let stage = "";
  for (let delay = 2e3; ; delay = Math.min(delay * 1.5, 15e3)) {
    const { data } = await c.call("GET", `/v1/runs/${id}`);
    if (data.stage && data.stage !== stage) io.err(`  ${stage = data.stage}\u2026`);
    if (["succeeded", "failed", "cancelled"].includes(data.status)) return data;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${data.status} after ${timeoutMinutes} minutes`);
    await sleep(delay);
  }
}
function formatRun(run, findings, url) {
  const lines = [`${run.title ?? `Silmas run ${run.id}`}`, `conclusion: ${run.conclusion ?? run.status}`];
  if (run.tasks?.run != null) lines.push(`tasks: ${run.tasks.run} run, ${run.tasks.reused ?? 0} reused from baseline`);
  for (const f of findings) lines.push(`
[${f.id}] ${f.title ?? f.kind}`, `  ${f.file ?? ""}${f.heading ? ` > ${f.heading}` : ""}`, f.quote ? `  "${f.quote}"` : "", f.explanation ? `  ${f.explanation}` : "");
  lines.push(`
${url}`);
  return lines.filter((l) => l !== "").join("\n");
}

// src/main.ts
var input = (env, name) => (env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
function setOutput(env, name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value.replace(/\n/g, " ")}
`);
}
function eventRefs(env) {
  let ref = env.GITHUB_SHA ?? "";
  let base;
  let mode = "full";
  try {
    const ev = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : null;
    if (ev?.pull_request) {
      ref = ev.pull_request.head.sha;
      base = ev.pull_request.base.sha;
      mode = "pr";
    }
  } catch {
  }
  return { ref, base, mode };
}
async function runAction(a) {
  const { env } = a;
  const log = a.log ?? ((s) => process.stdout.write(s + "\n"));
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
  const call = async (method, path, body) => {
    const res = await f(`${apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "silmas-action" },
      body: body ? JSON.stringify(body) : void 0
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data?.error?.message ?? ""}`);
    return data;
  };
  try {
    const { ref, base, mode } = eventRefs(env);
    const { data: run } = await call("POST", "/v1/runs", { project, ref, base_ref: base, mode, docs_url: input(env, "docs-url") || void 0 });
    const url = `${apiUrl}/runs/${run.id}`;
    setOutput(env, "run-id", run.id);
    setOutput(env, "report-url", url);
    log(`Silmas run ${run.id}: ${url}`);
    const result = await waitForRun({ call }, run.id, Number(input(env, "timeout-minutes") || 30), { err: log, sleep: a.sleep });
    const findings = (await call("GET", `/v1/runs/${run.id}/findings`)).data ?? [];
    setOutput(env, "conclusion", result.conclusion ?? result.status);
    const text = formatRun(result, findings, url);
    log(text);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `## Silmas / agent integrations

\`\`\`
${text}
\`\`\`
`);
    if (result.status !== "succeeded") {
      log(`::error::Silmas run ${result.status}${result.error ? `: ${result.error}` : ""}`);
      return 3;
    }
    const code = exitFor(failOn, result.conclusion, (result.counts?.failed ?? 0) > 0);
    if (code) log(`::error::Silmas found documentation regressions (${findings.length} findings)`);
    return code;
  } catch (e) {
    log(`::error::${e.message}`);
    return 3;
  }
}

// src/index.ts
process.exitCode = await runAction({ env: process.env });
