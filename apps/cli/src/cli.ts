import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { loadProjectDir, MemoryBlobStore } from "@silmas/core";
import { buildSnapshot, HashingEmbedder, suggestTasks } from "@silmas/ingest";
import { runLocal } from "@silmas/worker/local-run";
import { exitFor, formatRun, waitForRun } from "./client";

/** `silmas` command line (spec 9.2). Every command returns an exit code; nothing calls process.exit here. */
export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const HELP = `silmas: agent integration tests for API docs

Usage:
  silmas init [dir]                       write .silmas/silmas.yaml and an example task
  silmas validate [dir]                   check config, tasks and the OpenAPI spec
  silmas tasks suggest [dir] [--limit n] [--write] [--ai --project <id>]
                                          propose tasks for operations no task covers; with --ai the
                                          project's model writes them, multi-step flows included
  silmas tasks pull [dir] --project <id>  write the project's draft tasks (PUT /v1/tasks) into the tasks folder
  silmas run --local [dir] [--base <ref>] [--repeats n] [--offline] [--profile id] [--json]
                                          run the suite in-process; with --base, compare against that git ref
  silmas run --project <id> [--ref <ref>] [--base <ref>] [--mode pr|full] [--wait] [--json]
                                          start a hosted run (SILMAS_TOKEN, SILMAS_API_URL)
  silmas open <run-id>                    print the dashboard URL for a run

Exit codes: 0 pass, 1 failed per gating.fail_on, 2 usage or configuration error, 3 run error.`;

const CONFIG_TEMPLATE = `version: 1
project: my-api
sources:
  spec:
    path: openapi.yaml
  docs:
    - type: repo
      path: docs/
      include: ["**/*.md", "**/*.mdx"]
triggers:
  pull_request:
    paths: ["docs/**", "openapi.yaml", ".silmas/**"]
profiles:
  - id: claude-plan
    model: anthropic/claude-sonnet-5-5
    mode: plan
    retrieval: docs+spec
  - id: gpt-plan
    model: openai/gpt-5.5
    mode: plan
    retrieval: docs+spec
repeats: { pull_request: 5, baseline: 10 }
target:
  type: mock
  credential_env: API_KEY
gating:
  fail_on: regression
  alpha: 0.10
  min_drop_pct: 20
tasks: .silmas/tasks/
`;

const TASK_TEMPLATE = `id: example-task
title: Describe one thing an integrator does with your API
prompt: |
  Using the API, do the thing. The API key is in API_KEY.
tags: [example]
difficulty: easy
expect:
  steps:
    - operation: replaceWithAnOperationId
  max_requests: 3
`;

export async function main(argv: string[], io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "init":
        return init(rest, io);
      case "validate":
        return await validate(rest, io);
      case "tasks":
        if (rest[0] === "suggest") return await suggest(rest.slice(1), io);
        if (rest[0] === "pull") return await pullTasks(rest.slice(1), io);
        break;
      case "run":
        return rest.includes("--local") ? await runLocalCmd(rest, io) : await runRemote(rest, io);
      case "open":
        return open(rest, io);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        io.out(HELP);
        return cmd ? 0 : 2;
    }
    io.err(`unknown command: ${argv.join(" ")}\n\n${HELP}`);
    return 2;
  } catch (e) {
    io.err(`error: ${(e as Error).message}`);
    return e instanceof UsageError ? 2 : 3;
  }
}

class UsageError extends Error {}

function init(args: string[], io: CliIo) {
  const root = resolve(io.cwd, args[0] ?? ".");
  const config = join(root, ".silmas/silmas.yaml");
  if (existsSync(config)) throw new UsageError(`${config} already exists`);
  mkdirSync(join(root, ".silmas/tasks"), { recursive: true });
  writeFileSync(config, CONFIG_TEMPLATE);
  writeFileSync(join(root, ".silmas/tasks/example-task.yaml"), TASK_TEMPLATE);
  io.out(`wrote .silmas/silmas.yaml and .silmas/tasks/example-task.yaml\nnext: edit the spec path, then run \`silmas tasks suggest --write\` and \`silmas validate\``);
  return 0;
}

async function loadAndIndex(root: string) {
  const project = await loadProjectDir(root);
  const snapshot = await buildSnapshot({ root, config: project.config, blobs: new MemoryBlobStore(), embedder: new HashingEmbedder(64) });
  return { project, snapshot };
}

async function validate(args: string[], io: CliIo) {
  const root = resolve(io.cwd, args.find((a) => !a.startsWith("-")) ?? ".");
  let loaded;
  try {
    loaded = await loadAndIndex(root);
  } catch (e) {
    io.err(`invalid: ${(e as Error).message}`);
    return 2;
  }
  const { project, snapshot } = loaded;
  const ops = new Set(snapshot.index.operations.map((o) => o.operationId));
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const t of project.tasks) {
    if (ids.has(t.id)) problems.push(`duplicate task id ${t.id}`);
    ids.add(t.id);
    for (const s of t.expect.steps) if (!ops.has(s.operation)) problems.push(`${t.id}: unknown operation ${s.operation}`);
  }
  const providers = new Set(project.config.profiles.map((p) => p.model.split("/")[0]));
  const warn = providers.size < 2 ? ["only one provider configured: findings are labelled single-model and the GitHub App will not gate (A6)"] : [];
  io.out(`${project.config.project}: ${project.tasks.length} tasks, ${snapshot.index.operations.length} operations, ${snapshot.chunks.length} doc chunks, ${project.config.profiles.length} profiles`);
  for (const w of warn) io.out(`warning: ${w}`);
  const hard = problems;
  for (const p of problems) io.out(`error: ${p}`);
  if (!hard.length) io.out("ok");
  return hard.length ? 2 : 0;
}

async function suggest(args: string[], io: CliIo) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { limit: { type: "string" }, write: { type: "boolean" }, ai: { type: "boolean" }, project: { type: "string" } },
  });
  const root = resolve(io.cwd, positionals[0] ?? ".");
  const { project, snapshot } = await loadAndIndex(root);
  const covered = new Set(project.tasks.flatMap((t) => t.expect.steps.map((s) => s.operation)));
  let out: { operation: string; method: string; path: string; yaml: string }[];
  if (values.ai) {
    if (!values.project) throw new UsageError("--ai needs --project <id>: the hosted project's model writes the tasks");
    const res = await api(io).call("POST", "/v1/tasks/suggest", { project: values.project, limit: Number(values.limit ?? 10), ai: true });
    const ops = new Map(snapshot.index.operations.map((o) => [o.operationId, o]));
    out = (res.data as { operation: string; yaml: string }[]).map((d) => ({ operation: d.operation, method: ops.get(d.operation)?.method ?? "", path: ops.get(d.operation)?.pathTemplate ?? "", yaml: d.yaml }));
  } else out = suggestTasks(snapshot.index.operations, covered, snapshot.index.servers[0], Number(values.limit ?? 10));
  if (!out.length) {
    io.out("every operation is covered by a task");
    return 0;
  }
  if (values.write) {
    const dir = join(root, project.config.tasks, "suggested");
    mkdirSync(dir, { recursive: true });
    for (const s of out) writeFileSync(join(dir, `${taskFileName(s.yaml, s.operation)}.yaml`), s.yaml);
    io.out(`wrote ${out.length} draft tasks to ${join(project.config.tasks, "suggested")}/. Review the prompts and expectations before committing.`);
  } else for (const s of out) io.out(`# ${s.method.toUpperCase()} ${s.path} (${s.operation})\n${s.yaml}`);
  return 0;
}

const slug = (op: string) => op.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();

/** A task's file is named after its id; ids are kebab-case, so the name never leaves the folder. */
function taskFileName(yaml: string, fallback: string) {
  const id = /^id:\s*["']?([a-z0-9][a-z0-9-]*)/m.exec(yaml)?.[1];
  return id ?? slug(fallback);
}

async function pullTasks(args: string[], io: CliIo) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" } } });
  if (!values.project) throw new UsageError("tasks pull needs --project <id>");
  const root = resolve(io.cwd, positionals[0] ?? ".");
  const project = await loadProjectDir(root);
  const res = await api(io).call("GET", `/v1/tasks?project=${encodeURIComponent(values.project)}`);
  const drafts = res.data as { id: string; yaml: string }[];
  if (!drafts.length) {
    io.out("the project has no draft tasks");
    return 0;
  }
  const dir = join(root, project.config.tasks);
  mkdirSync(dir, { recursive: true });
  for (const d of drafts) writeFileSync(join(dir, `${taskFileName(d.yaml, d.id)}.yaml`), d.yaml);
  io.out(`wrote ${drafts.length} tasks to ${project.config.tasks}/. Commit them to run them.`);
  return 0;
}

function gitExport(root: string, ref: string) {
  const dir = mkdtempSync(join(tmpdir(), "silmas-base-"));
  const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim();
  const prefix = execFileSync("git", ["rev-parse", "--show-prefix"], { cwd: root, encoding: "utf8" }).trim();
  const tar = execFileSync("git", ["archive", "--format=tar", ref], { cwd: top, maxBuffer: 512 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", dir], { input: tar });
  return { dir, root: join(dir, prefix) };
}

async function runLocalCmd(args: string[], io: CliIo) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      local: { type: "boolean" },
      base: { type: "string" },
      repeats: { type: "string" },
      "base-repeats": { type: "string" },
      offline: { type: "boolean" },
      profile: { type: "string", multiple: true },
      json: { type: "boolean" },
      quiet: { type: "boolean" },
    },
  });
  const root = resolve(io.cwd, positionals[0] ?? ".");
  const base = values.base ? gitExport(root, values.base) : null;
  try {
    let lastPct = -1;
    const res = await runLocal({
      root,
      baseRoot: base?.root,
      repeats: values.repeats ? Number(values.repeats) : undefined,
      baseRepeats: values["base-repeats"] ? Number(values["base-repeats"]) : undefined,
      offline: values.offline,
      profiles: values.profile,
      env: io.env,
      onProgress: ({ phase, done, total }) => {
        const pct = Math.floor((done / total) * 10) * 10;
        if (!values.quiet && !values.json && pct !== lastPct) io.err(`${phase}: ${done}/${total} trials`);
        lastPct = pct;
      },
    });
    const project = await loadProjectDir(root);
    if (values.json) io.out(JSON.stringify({ conclusion: res.check.conclusion, summary: res.comparison.summary, findings: res.findings, tasks: res.comparison.tasks }, null, 2));
    else io.out(`${res.check.summary}\n\n${res.check.text}`);
    return exitFor(project.config.gating.fail_on, res.check.conclusion, res.comparison.tasks.some((t) => t.head.pass < t.head.n));
  } finally {
    if (base) rmSync(base.dir, { recursive: true, force: true });
  }
}


function api(io: CliIo) {
  const url = (io.env.SILMAS_API_URL ?? "https://trysilmas.tech").replace(/\/$/, "");
  const token = io.env.SILMAS_TOKEN;
  if (!token) throw new UsageError("SILMAS_TOKEN is not set");
  const f = io.fetchFn ?? fetch;
  return {
    url,
    async call(method: string, path: string, body?: unknown) {
      const res = await f(`${url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "user-agent": "silmas-cli" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data?.error?.message ?? data?.error ?? ""}`);
      return data;
    },
  };
}

function currentRef(cwd: string) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return undefined;
  }
}

async function runRemote(args: string[], io: CliIo) {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: "string" },
      ref: { type: "string" },
      base: { type: "string" },
      mode: { type: "string" },
      repeats: { type: "string" },
      "docs-url": { type: "string" },
      wait: { type: "boolean", default: true },
      "no-wait": { type: "boolean" },
      "timeout-minutes": { type: "string" },
      "fail-on": { type: "string" },
      json: { type: "boolean" },
    },
  });
  const project = values.project ?? io.env.SILMAS_PROJECT;
  if (!project) throw new UsageError("--project (or SILMAS_PROJECT) is required; for an in-process run use --local");
  const ref = values.ref ?? currentRef(io.cwd);
  if (!ref) throw new UsageError("--ref is required outside a git checkout");
  const c = api(io);
  const run = await c.call("POST", "/v1/runs", {
    project,
    ref,
    base_ref: values.base,
    mode: values.mode ?? "pr",
    repeats: values.repeats ? Number(values.repeats) : undefined,
    docs_url: values["docs-url"],
  });
  io.err(`run ${run.id} started: ${c.url}/runs/${run.id}`);
  if (values["no-wait"]) {
    io.out(values.json ? JSON.stringify(run) : run.id);
    return 0;
  }
  const result = await waitForRun(c, run.id, Number(values["timeout-minutes"] ?? 30), io);
  const findings = (await c.call("GET", `/v1/runs/${run.id}/findings`)).data ?? [];
  if (values.json) io.out(JSON.stringify({ run: result, findings }, null, 2));
  else io.out(formatRun(result, findings, `${c.url}/runs/${run.id}`));
  if (result.status !== "completed") return 3;
  return exitFor(values["fail-on"] ?? "regression", result.conclusion, (result.failures?.tasks ?? 0) > 0);
}



function open(args: string[], io: CliIo) {
  if (!args[0]) throw new UsageError("usage: silmas open <run-id>");
  const url = `${(io.env.SILMAS_API_URL ?? "https://trysilmas.tech").replace(/\/$/, "")}/runs/${args[0]}`;
  io.out(url);
  return 0;
}

