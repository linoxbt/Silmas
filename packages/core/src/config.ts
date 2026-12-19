import { parseCron } from "./cron";
import { z } from "zod";
import { parse as parseYaml } from "yaml";

/** `.silmas/silmas.yaml` (spec 7.3, amendments A3, A4, A6). */
/** Hard caps on what one config can ask for: each trial costs real model tokens. */
export const LIMITS = { profiles: 4, tasks: 100 } as const;

export const RetrievalCondition = z.enum(["docs-only", "spec-only", "docs+spec", "full-context"]);
export type RetrievalCondition = z.infer<typeof RetrievalCondition>;

export const AgentMode = z.enum(["plan", "code", "agent"]);
export type AgentMode = z.infer<typeof AgentMode>;

export const ProfileConfig = z.object({
  id: z.string().min(1),
  /** provider/model, for example anthropic/claude-sonnet-5-5 */
  model: z.string().regex(/^[a-z0-9-]+\/.+$/, "model must be provider/model-id"),
  mode: AgentMode.default("plan"),
  retrieval: RetrievalCondition.default("docs+spec"),
  max_tool_steps: z.number().int().positive().max(100).default(20),
  timeout_s: z.number().int().positive().max(600).optional(),
});
export type ProfileConfig = z.infer<typeof ProfileConfig>;

export const DocsSource = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("repo"),
    path: z.string(),
    include: z.array(z.string()).default(["**/*.md", "**/*.mdx"]),
  }),
  z.object({
    type: z.literal("llms_txt"),
    url: z.string().url(),
    on_pr: z.enum(["preview", "live"]).default("preview"),
  }),
  z.object({
    type: z.literal("crawl"),
    url: z.string().url(),
    include_paths: z.array(z.string()).default([]),
    limit: z.number().int().positive().default(500),
  }),
]);
export type DocsSource = z.infer<typeof DocsSource>;

export const SilmasConfig = z.object({
  version: z.literal(1),
  project: z.string().min(1),
  sources: z.object({
    spec: z.union([z.object({ path: z.string() }), z.object({ url: z.string().url() })]),
    docs: z.array(DocsSource).default([]),
  }),
  triggers: z
    .object({
      pull_request: z.object({ paths: z.array(z.string()) }).optional(),
      /** five-field UTC cron, or @nightly / @daily / @weekly: a baseline run of the default branch */
      schedule: z
        .string()
        .refine((v) => {
          try {
            parseCron(v);
            return true;
          } catch {
            return false;
          }
        }, "schedule must be a five-field cron expression (UTC) or @nightly, @daily, @weekly")
        .optional(),
    })
    .default({}),
  profiles: z.array(ProfileConfig).min(1).max(LIMITS.profiles, `at most ${LIMITS.profiles} profiles`),
  repeats: z
    .object({
      pull_request: z.number().int().min(1).max(10).default(5),
      baseline: z.number().int().min(1).max(20).default(10),
    })
    .default({ pull_request: 5, baseline: 10 }),
  target: z
    .object({
      type: z.enum(["mock", "sandbox"]).default("mock"),
      sandbox: z.object({ base_url: z.string().url(), credential: z.string() }).optional(),
      /** env var name the agent sees holding the placeholder credential */
      credential_env: z.string().default("API_KEY"),
    })
    .default({ type: "mock", credential_env: "API_KEY" }),
  gating: z
    .object({
      fail_on: z.enum(["regression", "any-failure", "never"]).default("regression"),
      alpha: z.number().gt(0).lt(1).default(0.1),
      min_drop_pct: z.number().min(0).max(100).default(20),
      model_specific_gates: z.boolean().default(false),
    })
    .default({ fail_on: "regression", alpha: 0.1, min_drop_pct: 20, model_specific_gates: false }),
  tasks: z.string().default(".silmas/tasks/"),
});
export type SilmasConfig = z.infer<typeof SilmasConfig>;

export function parseConfig(text: string): SilmasConfig {
  return SilmasConfig.parse(parseYaml(text));
}

/** Provider part of a profile's model string. */
export const providerOf = (model: string) => model.split("/")[0]!;
