import { newId, type CapturedExchange, type ProfileConfig, type TaskSpec } from "@silmas/core";
import { DocsToolset, planAgentFor, type PlanAgent, type RetrievalEvent, type TranscriptEntry } from "@silmas/agents";
import { executePlan, type RecorderClient } from "@silmas/exec";
import type { BuiltSnapshot, Embedder } from "@silmas/ingest";
import { classifyTrial, verifyExchanges, type Classification, type VerifiedExchange } from "@silmas/verify";
import { agentErrorKind, usageFromError } from "./agent-errors";

export interface TrialTarget {
  /** upstream base URL serving the API host (mock or sandbox proxy) */
  upstream: string;
  /** true for customer sandboxes: upstream 5xx becomes ENV_ERROR */
  real: boolean;
  credentialEnv: string;
  /** real test credential, swapped in at egress (never shown to the agent) */
  credentialValue: string;
  /** CA the recorder uses to terminate Code-mode HTTPS tunnels */
  caPath?: string;
}

export interface TrialInput {
  trialId?: string;
  task: TaskSpec;
  profile: ProfileConfig;
  repeat: number;
  snapshot: BuiltSnapshot;
  recorder: RecorderClient;
  target: TrialTarget;
  embedder?: Embedder;
  agent?: PlanAgent;
}

export interface TrialResult {
  trialId: string;
  taskId: string;
  profileId: string;
  repeat: number;
  classification: Classification;
  exchanges: VerifiedExchange[];
  retrieval: RetrievalEvent[];
  transcript: TranscriptEntry[];
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
}

export const PLACEHOLDER = "SILMAS_TEST_KEY";

/** One task x one profile x one repeat on one snapshot (spec 4): plan, execute, verify, classify. */
export async function runPlanTrial(input: TrialInput): Promise<TrialResult> {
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
  const agent = input.agent ?? planAgentFor(profile.model);
  let transcript: TranscriptEntry[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let verified: VerifiedExchange[] = [];
  const finish = (classification: Classification): TrialResult => ({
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
    let planned;
    try {
      planned = await agent.plan({
        task,
        model: profile.model,
        docs,
        envVars: [target.credentialEnv],
        maxToolSteps: profile.max_tool_steps,
        timeoutMs: (profile.timeout_s ?? 120) * 1000,
        seed: `${trialId}:${input.repeat}`,
      });
    } catch (e) {
      usage = usageFromError(e);
      const k = agentErrorKind(e);
      transcript = [{ role: "assistant", content: `error: ${k.detail}` }];
      return finish(
        k.kind === "env"
          ? classifyTrial({ task, mode: "plan", exchanges: [], envError: { cause: k.cause, detail: k.detail } })
          : classifyTrial({ task, mode: "plan", exchanges: [], blocked: true, blockedReason: `no valid plan: ${k.detail}` }),
      );
    }
    transcript = planned.transcript;
    usage = planned.usage;
    if (planned.plan.status === "ready") {
      await executePlan(planned.plan.steps, { recorder, trialId, env: { [target.credentialEnv]: PLACEHOLDER } });
    }
    const captured: CapturedExchange[] = await recorder.exchanges(trialId);
    verified = verifyExchanges(snapshot.index, captured, { expectedCredential: PLACEHOLDER, checkResponses: target.real });
    return finish(
      classifyTrial({
        task,
        mode: "plan",
        blocked: planned.plan.status === "blocked",
        blockedReason: planned.plan.blocked_reason,
        exchanges: verified,
        upstreamIsReal: target.real,
      }),
    );
  } finally {
    await recorder.release(trialId).catch(() => {});
  }
}
