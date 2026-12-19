import { spawn } from "node:child_process";
import { agentErrorKind, usageFromError } from "./agent-errors";
import { hostedMode, type ProfileConfig } from "@silmas/core";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type CapturedExchange } from "@silmas/core";
import { codeAgentFor, DocsToolset, type CodeAgent, type TranscriptEntry } from "@silmas/agents";
import { classifyTrial, verifyExchanges, type VerifiedExchange } from "@silmas/verify";
import { PLACEHOLDER, runPlanTrial, type TrialInput, type TrialResult } from "./trial";

export interface CodeTrialInput extends Omit<TrialInput, "agent"> {
  agent?: CodeAgent;
  /** wall-clock limit for the generated program */
  execTimeoutMs?: number;
}

export const MAX_AGENT_ATTEMPTS = 3;

export interface ProgramRun {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Code and Agent mode run AI-written programs. The docs that steer the model come from pull requests,
 * so on the hosted service those programs are untrusted code, and this deployment has no isolated
 * sandbox for them. They only run where SILMAS_ALLOW_UNSANDBOXED_CODE=1 says the operator accepts that
 * (a self-hosted worker that only runs its owner's repositories), or outside hosted mode (the CLI).
 */
export function assertCodeModeAllowed(profiles?: Pick<ProfileConfig, "id" | "mode">[], env: NodeJS.ProcessEnv = process.env) {
  if (!hostedMode(env) || env.SILMAS_ALLOW_UNSANDBOXED_CODE === "1") return;
  const offending = profiles ? profiles.filter((p) => p.mode !== "plan") : [{ id: "?", mode: "code" as const }];
  if (!offending.length) return;
  throw new Error(
    `profile${offending.length > 1 ? "s" : ""} ${offending.map((p) => `${p.id} (mode: ${p.mode})`).join(", ")}: Code and Agent mode run AI-written programs, which needs an isolated sandbox this Silmas deployment does not have. Use mode: plan, or run them locally with the CLI (silmas run --local).`,
  );
}

/**
 * Run a generated program with the recorder as its only route out (amendment A2): HTTP(S)_PROXY with
 * the trial ID as proxy credentials, NODE_USE_ENV_PROXY=1 so the global fetch honours it, and the
 * per-run CA in NODE_EXTRA_CA_CERTS. The environment is built from scratch: no worker secrets leak in.
 *
 * This is a plain child process, not a sandbox: it shares the host's user, file system and network
 * (only fetch honours the proxy). That is acceptable on the user's own machine (the CLI) and nowhere
 * else, so the hosted service refuses to run it (see assertCodeModeAllowed).
 */
export async function runProgram(code: string, o: { proxyUrl: string; caPath?: string; env: Record<string, string>; timeoutMs: number }): Promise<ProgramRun> {
  assertCodeModeAllowed();
  const dir = await mkdtemp(join(tmpdir(), "silmas-code-"));
  try {
    await writeFile(join(dir, "main.mjs"), code);
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      HTTPS_PROXY: o.proxyUrl,
      HTTP_PROXY: o.proxyUrl,
      https_proxy: o.proxyUrl,
      http_proxy: o.proxyUrl,
      NO_PROXY: "",
      NODE_USE_ENV_PROXY: "1",
      ...(o.caPath ? { NODE_EXTRA_CA_CERTS: o.caPath } : {}),
      ...o.env,
    };
    return await new Promise<ProgramRun>((resolve) => {
      const child = spawn(process.execPath, ["main.mjs"], { cwd: dir, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const cap = (s: string, d: Buffer) => (s.length > 64_000 ? s : s + d.toString("utf8"));
      child.stdout.on("data", (d: Buffer) => (stdout = cap(stdout, d)));
      child.stderr.on("data", (d: Buffer) => (stderr = cap(stderr, d)));
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, o.timeoutMs);
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({ exitCode, timedOut, stdout, stderr });
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Classify how a program failed, for the RUNTIME_ERROR signature. */
export function runtimeErrorOf(run: ProgramRun): { kind: string; detail: string } | undefined {
  if (run.timedOut) return { kind: "timeout", detail: "program exceeded its time limit" };
  if (run.exitCode === 0) return undefined;
  const err = run.stderr;
  const name = /^(SyntaxError|TypeError|ReferenceError|RangeError|Error)\b[^\n]*/m.exec(err);
  const kind = /SyntaxError/.test(err)
    ? "syntax_error"
    : /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/.test(err)
      ? "missing_module"
      : /TypeError/.test(err)
        ? "type_error"
        : /ReferenceError/.test(err)
          ? "reference_error"
          : "exit_nonzero";
  return { kind, detail: (name?.[0] ?? err.trim().split("\n").pop() ?? `exit ${run.exitCode}`).slice(0, 500) };
}

/** Requests that never reached the recorder (A2): the program tried the network some other way. */
export function bypassedProxy(run: ProgramRun, captured: number) {
  return captured === 0 && /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|fetch failed|getaddrinfo/.test(run.stderr);
}

/** One Code-mode trial: write a program, run it through the recorder, verify, classify (spec 6.4). */
export async function runCodeTrial(input: CodeTrialInput): Promise<TrialResult> {
  const trialId = input.trialId ?? newId("trl");
  const started = Date.now();
  const { snapshot, profile, task, recorder, target } = input;
  const hosts = snapshot.index.servers.map((s) => new URL(s).host);
  await recorder.registerTrial({
    trialId,
    allowHosts: hosts,
    upstreams: Object.fromEntries(hosts.map((h) => [h, target.upstream])),
    credential: { placeholder: PLACEHOLDER, value: target.credentialValue },
  });
  const docs = new DocsToolset(snapshot, profile.retrieval, input.embedder);
  const agent = input.agent ?? codeAgentFor(profile.model);
  let transcript: TranscriptEntry[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let verified: VerifiedExchange[] = [];
  const finish = (classification: ReturnType<typeof classifyTrial>): TrialResult => ({
    trialId,
    taskId: task.id,
    profileId: profile.id,
    repeat: input.repeat,
    classification,
    exchanges: verified,
    retrieval: docs.log,
    transcript,
    usage,
    latencyMs: Date.now() - started,
  });
  try {
    let written;
    try {
      written = await agent.write({
        task,
        model: profile.model,
        docs,
        envVars: [target.credentialEnv],
        maxToolSteps: profile.max_tool_steps,
        timeoutMs: (profile.timeout_s ?? 300) * 1000,
        seed: `${trialId}:${input.repeat}`,
      });
    } catch (e) {
      usage = usageFromError(e);
      const k = agentErrorKind(e);
      return finish(
        k.kind === "env"
          ? classifyTrial({ task, mode: "code", exchanges: [], envError: { cause: k.cause, detail: k.detail } })
          : classifyTrial({ task, mode: "code", exchanges: [], blocked: true, blockedReason: `no program written: ${k.detail}` }),
      );
    }
    transcript = written.transcript;
    usage = written.usage;
    const proxy = new URL(recorder.baseUrl);
    proxy.username = encodeURIComponent(trialId);
    proxy.password = "x";
    const agentInput = {
      task,
      model: profile.model,
      docs,
      envVars: [target.credentialEnv],
      maxToolSteps: profile.max_tool_steps,
      timeoutMs: (profile.timeout_s ?? 300) * 1000,
      seed: `${trialId}:${input.repeat}`,
    };
    // Agent mode: up to MAX_AGENT_ATTEMPTS programs, each seeing the previous one's output
    const attempts = profile.mode === "agent" && agent.revise ? MAX_AGENT_ATTEMPTS : 1;
    let code = written.code;
    let run!: ProgramRun;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      run = await runProgram(code, {
        proxyUrl: proxy.toString().replace(/\/$/, ""),
        caPath: target.caPath,
        env: { [target.credentialEnv]: PLACEHOLDER },
        timeoutMs: input.execTimeoutMs ?? 300_000, // spec: 300 s per program
      });
      transcript.push({ role: "tool", tool: "sandbox", content: `attempt ${attempt}: exit ${run.timedOut ? "timeout" : run.exitCode}\n--- stdout\n${run.stdout.slice(0, 4000)}\n--- stderr\n${run.stderr.slice(0, 4000)}` });
      if (run.exitCode === 0 || attempt === attempts) break;
      try {
        const next = await agent.revise!(agentInput, { code, exitCode: run.timedOut ? null : run.exitCode, stdout: run.stdout, stderr: run.stderr });
        transcript.push(...next.transcript.slice(-2));
        usage = { inputTokens: usage.inputTokens + next.usage.inputTokens, outputTokens: usage.outputTokens + next.usage.outputTokens };
        code = next.code;
      } catch {
        break;
      }
    }
    const captured: CapturedExchange[] = await recorder.exchanges(trialId);
    verified = verifyExchanges(snapshot.index, captured, { expectedCredential: PLACEHOLDER, checkResponses: target.real });
    if (bypassedProxy(run, captured.length))
      return finish(classifyTrial({ task, mode: "code", exchanges: verified, envError: { cause: "proxy_bypass", detail: "the program's requests did not reach the recorder" } }));
    return finish(classifyTrial({ task, mode: "code", exchanges: verified, runtimeError: runtimeErrorOf(run), upstreamIsReal: target.real }));
  } finally {
    await recorder.release(trialId).catch(() => {});
  }
}

/** Dispatch one trial by the profile's mode. Agent mode uses the Code-mode runner, with retries on failure (see runCodeTrial). */
export async function runTrial(input: TrialInput & { codeAgent?: CodeAgent }): Promise<TrialResult> {
  if (input.profile.mode === "plan") return runPlanTrial(input);
  return runCodeTrial({ ...input, agent: input.codeAgent });
}
