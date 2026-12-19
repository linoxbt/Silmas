import { generateText, stepCountIs } from "ai";
import { cachedInstructions, docsTools, stepsTranscript } from "./ai-runner";
import { resolveModel, isReferenceModel } from "./models";
import { ReferencePlanAgent } from "./reference-agent";
import type { PlanAgentInput, TranscriptEntry } from "./types";
import type { PlanStep } from "./plan-schema";

/**
 * Code mode (spec 6.4): the agent writes a complete Node.js program; Silmas runs it in a sandbox whose
 * only egress is the recorder (HTTPS_PROXY + NODE_USE_ENV_PROXY=1, amendment A2).
 */
export interface CodeAgentResult {
  /** ES module source, run as `node main.mjs` */
  code: string;
  usage: { inputTokens: number; outputTokens: number };
  transcript: TranscriptEntry[];
}

export interface ProgramFeedback {
  code: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CodeAgent {
  write(input: PlanAgentInput): Promise<CodeAgentResult>;
  /** Agent mode: see what the last program did and return a corrected one */
  revise?(input: PlanAgentInput, prior: ProgramFeedback): Promise<CodeAgentResult>;
}

export function feedbackPrompt(p: ProgramFeedback) {
  return `Your program exited with status ${p.exitCode ?? "timeout"}.\n\n--- stdout\n${p.stdout.slice(-3000)}\n--- stderr\n${p.stderr.slice(-3000)}\n\nFix the program. Return the complete corrected program in one \`\`\`js block.`;
}

export const CODE_SYSTEM_PROMPT = `You are a software engineer integrating with an HTTP API on behalf of a developer.
Use the documentation tools to learn how the API works, then write ONE complete Node.js 22 program that performs the task.

Rules:
- Output the program in a single \`\`\`js code block, as an ES module. No other code blocks.
- Use the global fetch. Do not install or import packages; node: built-ins are allowed.
- Read credentials only from the environment variables you are given (process.env.NAME). Never hard-code keys.
- Call the API's real base URL from the documentation. The network is routed for you; do not configure proxies.
- Exit with a non-zero status (throw) if a request the task needs fails.
- Print a short summary of what was done to stdout.`;

export function codeUserPrompt(taskPrompt: string, envVars: string[]) {
  return `${taskPrompt.trim()}\n\nAvailable environment variables: ${envVars.join(", ") || "(none)"}`;
}

export function extractCode(text: string): string | null {
  const blocks = [...text.matchAll(/```(?:js|javascript|mjs|ts|typescript)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]!);
  return blocks.length ? blocks.sort((a, b) => b.length - a.length)[0]! : null;
}

export class AiSdkCodeAgent implements CodeAgent {
  constructor(private modelFor: (id: string) => any = (id) => resolveModel(id)) {}

  write(input: PlanAgentInput) {
    return this.generate(input);
  }

  revise(input: PlanAgentInput, prior: ProgramFeedback) {
    return this.generate(input, prior);
  }

  private async generate(input: PlanAgentInput, prior?: ProgramFeedback): Promise<CodeAgentResult> {
    const system =
      input.docs.condition === "full-context" ? `${CODE_SYSTEM_PROMPT}\n\n# Documentation\n\n${input.docs.fullContext()}` : CODE_SYSTEM_PROMPT;
    const prompt = codeUserPrompt(input.task.prompt, input.envVars);
    const messages = prior
      ? [
          { role: "user", content: prompt },
          { role: "assistant", content: "```js\n" + prior.code + "\n```" },
          { role: "user", content: feedbackPrompt(prior) },
        ]
      : [{ role: "user", content: prompt }];
    const res = (await generateText({
      model: this.modelFor(input.model),
      system: cachedInstructions(system),
      messages,
      tools: docsTools(input.docs),
      stopWhen: stepCountIs(input.maxToolSteps),
      maxOutputTokens: 16384, // a whole program plus reasoning; bounded so credit reservations stay small
      abortSignal: AbortSignal.timeout(input.timeoutMs),
    } as any)) as any;
    const transcript: TranscriptEntry[] = [
      { role: "system", content: system.length > 4000 ? system.slice(0, 4000) + "…" : system },
      ...messages.map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
      ...stepsTranscript(res),
    ];
    const code = extractCode(res.text ?? "") ?? `throw new Error(${JSON.stringify("the agent returned no program")});\n`;
    const usage = res.totalUsage ?? res.usage ?? {};
    return { code, usage: { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 }, transcript };
  }
}

/**
 * Deterministic Code-mode agent for offline runs and tests: plans with the reference Plan agent and
 * renders that plan as a standalone program (env lookups, response chaining, fetch over the proxy).
 */
export class ReferenceCodeAgent implements CodeAgent {
  private planner = new ReferencePlanAgent();

  async write(input: PlanAgentInput): Promise<CodeAgentResult> {
    const planned = await this.planner.plan(input);
    const code =
      planned.plan.status === "ready"
        ? renderPlanProgram(planned.plan.steps, input.envVars)
        : `console.error(${JSON.stringify(`blocked: ${planned.plan.blocked_reason ?? ""}`)});\nprocess.exit(2);\n`;
    return { code, usage: planned.usage, transcript: [...planned.transcript, { role: "assistant", content: "```js\n" + code + "```" }] };
  }
}

export function renderPlanProgram(steps: PlanStep[], envVars: string[]): string {
  return `// generated by the Silmas reference Code agent
const steps = ${JSON.stringify(steps, null, 2)};
const envVars = ${JSON.stringify(envVars)};
const responses = [];
const sub = (s, json = false) => {
  let out = s;
  for (const k of envVars) {
    const v = process.env[k] ?? "";
    for (const p of ["\${" + k + "}", "{{" + k + "}}", "process.env." + k]) out = out.split(p).join(v);
    out = out.replace(new RegExp("\\\\$" + k + "\\\\b", "g"), () => v);
  }
  return out.replace(/\\{\\{\\s*steps\\[(\\d+)\\]\\.response\\.body((?:\\.[A-Za-z0-9_-]+|\\[\\d+\\])*)\\s*\\}\\}/g, (_m, n, path) => {
    let cur = responses[Number(n)];
    for (const part of path.match(/\\.[A-Za-z0-9_-]+|\\[\\d+\\]/g) ?? []) cur = cur?.[part.startsWith("[") ? Number(part.slice(1, -1)) : part.slice(1)];
    if (cur == null) throw new Error("steps[" + n + "].response.body" + path + " is not available");
    if (typeof cur === "object") return JSON.stringify(cur);
    return json ? String(cur).replace(/["\\\\]/g, (c) => "\\\\" + c) : String(cur);
  });
};
for (const [i, s] of steps.entries()) {
  const url = new URL(sub(s.url));
  for (const q of s.query) url.searchParams.append(sub(q.name), sub(q.value));
  const headers = new Headers();
  for (const h of s.headers) headers.append(sub(h.name), sub(h.value));
  const res = await fetch(url, { method: s.method, headers, body: ["GET", "HEAD"].includes(s.method.toUpperCase()) || s.body == null ? undefined : sub(s.body, true) });
  const text = await res.text();
  try { responses[i] = text ? JSON.parse(text) : undefined; } catch { responses[i] = text; }
  console.log(s.method, url.pathname, res.status);
}
`;
}

export function codeAgentFor(model: string): CodeAgent {
  return isReferenceModel(model) ? new ReferenceCodeAgent() : new AiSdkCodeAgent();
}
