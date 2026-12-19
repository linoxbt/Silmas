import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { createHash } from "node:crypto";

/** Matchers of the assertion engine (spec 6.2). */
export const Matcher = z
  .object({
    equals: z.unknown().optional(),
    oneOf: z.array(z.unknown()).optional(),
    matches: z.string().optional(),
    exists: z.literal(true).optional(),
    absent: z.literal(true).optional(),
    from: z.string().optional(),
    schema: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .refine((m) => Object.values(m).some((v) => v !== undefined), "matcher must set at least one rule");
export type Matcher = z.infer<typeof Matcher>;

/** Nested field paths map to matchers: { email: { equals: "x" } } or { address: { city: { equals: "x" } } }. */
export type FieldMatchers = { [k: string]: Matcher | FieldMatchers };
const MATCHER_KEYS = new Set(["equals", "oneOf", "matches", "exists", "absent", "from", "schema"]);
export const isMatcher = (v: unknown): v is Matcher =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 &&
  Object.keys(v).every((k) => MATCHER_KEYS.has(k));

const FieldMatchersSchema: z.ZodType<FieldMatchers> = z.lazy(() =>
  z.record(z.string(), z.union([Matcher, FieldMatchersSchema])),
);

export const ExpectStep = z.object({
  operation: z.string(),
  path: FieldMatchersSchema.optional(),
  query: FieldMatchersSchema.optional(),
  headers: FieldMatchersSchema.optional(),
  body: FieldMatchersSchema.optional(),
});
export type ExpectStep = z.infer<typeof ExpectStep>;

export const ForbidRule = z
  .object({ method: z.string().optional(), operation: z.string().optional(), host: z.string().optional() })
  .refine((r) => r.method || r.operation || r.host, "forbid rule needs method, operation or host");

export const TaskSpec = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  title: z.string(),
  prompt: z.string().min(1),
  tags: z.array(z.string()).default([]),
  difficulty: z.enum(["easy", "medium", "hard"]).default("medium"),
  /** Code and Agent mode programs are JavaScript/TypeScript; Python tasks are refused until a Python sandbox exists */
  language: z.literal("typescript", { message: "only typescript tasks are supported (Code mode runs JavaScript/TypeScript)" }).default("typescript"),
  always_run: z.boolean().default(false),
  expect: z.object({
    order: z.enum(["strict", "any"]).default("strict"),
    steps: z.array(ExpectStep).min(1),
    forbid: z.array(ForbidRule).default([]),
    max_requests: z.number().int().positive().default(10),
    // not checked by any run yet: refuse it rather than let a task look stricter than it is
    final_state: z
      .unknown()
      .optional()
      .refine((v) => v === undefined, "expect.final_state is not supported yet: describe the outcome with expect.steps"),
  }),
});
export type TaskSpec = z.infer<typeof TaskSpec>;

export function parseTask(text: string): TaskSpec {
  return TaskSpec.parse(parseYaml(text));
}

/** Content hash of a task, used for suite versions and result reuse. */
export function taskHash(task: TaskSpec): string {
  return createHash("sha256").update(stableStringify(task)).digest("hex").slice(0, 16);
}

export function suiteVersion(tasks: TaskSpec[]): string {
  const h = createHash("sha256");
  for (const t of [...tasks].sort((a, b) => a.id.localeCompare(b.id))) h.update(`${t.id}:${taskHash(t)}\n`);
  return h.digest("hex").slice(0, 16);
}

export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(",")}}`;
}
