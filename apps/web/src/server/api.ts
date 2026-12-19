import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  assertPublicUrl,
  hashToken,
  normalizeScopes,
  purposeKey,
  tokenExpiry,
  newId,
  parseTask,
  sealSecret,
  taskHash,
  type BlobStore,
  type Kms,
  type RunKind,
  type Scope,
  type TaskSpec,
} from "@silmas/core";
import {
  admitRun,
  and,
  cancelRun,
  lt,
  retryRun,
  apiTokens,
  asc,
  desc,
  eq,
  feedback,
  findings,
  projects,
  runs,
  snapshots,
  suites,
  tasks as tasksT,
  trials,
  webhookEndpoints,
  secrets,
  type Db,
} from "@silmas/db";
import { openSnapshot, suggestTask } from "@silmas/ingest";

/**
 * REST API v1 (spec 9.1). Framework-agnostic: Web `Request` in, `Response` out, so Next.js route
 * handlers, the CLI's local server and tests all mount the same code.
 */
export interface ApiDeps {
  db: Db;
  blobs: BlobStore;
  kms?: Kms;
  /** start a run asynchronously (Trigger.dev in production) */
  enqueueRun: (runId: string) => Promise<void>;
  /** secret for signed blob URLs */
  urlSigningKey: string;
  /** public origin used in signed URLs */
  baseUrl: string;
  now?: () => number;
  /** model-written task suggestions (POST /v1/tasks/suggest with ai: true); null when the project has no usable model */
  suggestTasks?: (
    project: { id: string; orgId: string },
    input: { operations: { operationId: string; method: string; pathTemplate: string; summary?: string }[]; uncovered: Set<string>; existingIds: Set<string>; server?: string; limit: number },
  ) => Promise<{ operation: string; operations: string[]; yaml: string }[] | null>;
}

interface Principal {
  tokenId: string;
  orgId: string;
  projectId: string | null;
  scopes: Scope[];
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json; charset=utf-8" } });

async function body<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "request body must be JSON");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new HttpError(422, "invalid_request", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
}

/** lastUsedAt is written at most this often per token, not on every request */
const LAST_USED_EVERY_MS = 5 * 60_000;

async function authenticate(req: Request, db: Db, now = new Date()): Promise<Principal> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) throw new HttpError(401, "unauthorized", "missing bearer token");
  const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(m[1]!)) });
  if (!row) throw new HttpError(401, "unauthorized", "invalid token");
  if (row.expiresAt && row.expiresAt <= now) throw new HttpError(401, "token_expired", "this token has expired; create a new one in Settings");
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_EVERY_MS)
    await db.update(apiTokens).set({ lastUsedAt: now }).where(eq(apiTokens.id, row.id));
  return { tokenId: row.id, orgId: row.orgId, projectId: row.projectId, scopes: normalizeScopes(row.scopes) };
}

/** The scope a request needs: reads need read; changing projects, secrets and webhooks needs admin; the rest needs run. */
export function scopeFor(method: string, path: string): Scope {
  if (method === "GET" && !/^\/v1\/secrets$/.test(path)) return "read";
  if (/^\/v1\/(secrets|webhooks)(\/|$)/.test(path) || (method === "POST" && path === "/v1/projects")) return "admin";
  return "run";
}

/** Tenancy check (spec 12): every resource belongs to the token's org, and to its project if scoped. */
function allow(p: Principal, res: { orgId: string; projectId?: string | null } | undefined | null, what: string) {
  if (!res || res.orgId !== p.orgId || (p.projectId && res.projectId && res.projectId !== p.projectId)) throw new HttpError(404, "not_found", `${what} not found`);
}

async function projectFor(deps: ApiDeps, p: Principal, ref: string) {
  const row = await deps.db.query.projects.findFirst({
    where: ref.startsWith("prj_") ? eq(projects.id, ref) : and(eq(projects.orgId, p.orgId), eq(projects.slug, ref)),
  });
  allow(p, row && { orgId: row.orgId, projectId: row.id }, "project");
  return row!;
}

async function latestSnapshot(deps: ApiDeps, projectId: string) {
  const row = await deps.db.query.snapshots.findFirst({ where: eq(snapshots.projectId, projectId), orderBy: desc(snapshots.createdAt) });
  if (!row) throw new HttpError(409, "no_snapshot", "the project has no snapshot yet; start a run first");
  return openSnapshot(deps.blobs, row.manifestKey);
}

/* ------------------------------------------ signed URLs ------------------------------------------ */

export function signBlobUrl(deps: Pick<ApiDeps, "urlSigningKey" | "baseUrl" | "now">, key: string, ttlSeconds = 900) {
  const exp = Math.floor((deps.now?.() ?? Date.now()) / 1000) + ttlSeconds;
  const sig = createHmac("sha256", purposeKey(deps.urlSigningKey, "blob")).update(`${key}\n${exp}`).digest("hex");
  return `${deps.baseUrl.replace(/\/$/, "")}/v1/blobs/${key.split("/").map(encodeURIComponent).join("/")}?exp=${exp}&sig=${sig}`;
}

function verifyBlobSignature(deps: ApiDeps, key: string, exp: string | null, sig: string | null) {
  if (!exp || !sig || Number(exp) * 1000 < (deps.now?.() ?? Date.now())) return false;
  const want = Buffer.from(createHmac("sha256", purposeKey(deps.urlSigningKey, "blob")).update(`${key}\n${exp}`).digest("hex"));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/* -------------------------------------------- schemas -------------------------------------------- */

const CreateProject = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/),
  repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional(),
  default_branch: z.string().default("main"),
  config_path: z.string().default(".silmas/silmas.yaml"),
});
const CreateRun = z.object({
  project: z.string(),
  ref: z.string().min(1),
  docs_url: z.string().url().optional(),
  mode: z.enum(["pr", "full"]).default("pr"),
  base_ref: z.string().optional(),
  repeats: z.number().int().min(1).max(20).optional(),
});
const PutTask = z.object({ project: z.string(), yaml: z.string().min(1) });
const Feedback = z.object({ verdict: z.enum(["useful", "wrong"]), note: z.string().max(2000).optional() });
const CreateWebhook = z.object({
  project: z.string(),
  url: z
    .string()
    .url()
    .max(2000)
    .refine((u) => u.startsWith("https://") || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(u), "webhook URLs must use https"),
  events: z.array(z.enum(["run.completed", "run.failed"])).default(["run.completed"]),
  secret: z.string().min(16).optional(),
});
const PutSecret = z.object({ project: z.string(), value: z.string().min(1).max(8192) });
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const Suggest = z.object({ project: z.string(), limit: z.number().int().min(1).max(50).default(10), ai: z.boolean().default(false) });

/* --------------------------------------------- routes --------------------------------------------- */

type Handler = (req: Request, p: Principal, params: string[], url: URL) => Promise<Response>;

export function createApi(deps: ApiDeps) {
  const { db } = deps;
  const routes: [string, RegExp, Handler][] = [
    [
      "POST",
      /^\/v1\/projects$/,
      async (req, p) => {
        if (p.projectId) throw new HttpError(403, "forbidden", "a project-scoped token cannot create projects");
        const b = await body(req, CreateProject);
        const [row] = await db
          .insert(projects)
          .values({ id: newId("prj"), orgId: p.orgId, slug: b.slug, repo: b.repo, defaultBranch: b.default_branch, configPath: b.config_path })
          .onConflictDoNothing()
          .returning();
        if (!row) throw new HttpError(409, "conflict", `project ${b.slug} already exists`);
        return json(201, projectView(row));
      },
    ],
    [
      "GET",
      /^\/v1\/projects\/([^/]+)$/,
      async (_req, p, [id]) => {
        const row = await projectFor(deps, p, id!);
        const baseline = await db.query.runs.findFirst({
          where: and(eq(runs.projectId, row.id), eq(runs.kind, "baseline"), eq(runs.status, "completed")),
          orderBy: desc(runs.createdAt),
        });
        const srcs = await db.query.sources.findMany({ where: (s, { eq: e }) => e(s.projectId, row.id) });
        const profs = await db.query.profiles.findMany({ where: (s, { eq: e }) => e(s.projectId, row.id) });
        return json(200, {
          ...projectView(row),
          sources: srcs.map((s) => ({ id: s.id, type: s.type, locator: s.locator })),
          profiles: profs.map((x) => ({ id: x.key, model: x.modelId, mode: x.mode, retrieval: x.retrieval })),
          latest_baseline: baseline ? runView(baseline) : null,
        });
      },
    ],
    [
      "POST",
      /^\/v1\/runs$/,
      async (req, p) => {
        const b = await body(req, CreateRun);
        const project = await projectFor(deps, p, b.project);
        const kind: RunKind = b.mode === "pr" ? "pr" : b.ref === project.defaultBranch ? "baseline" : "manual";
        const admit = await admitRun(db, project.orgId);
        if (!admit.ok) throw new HttpError(429, "limit_reached", admit.reason);
        const [row] = await db
          .insert(runs)
          .values({
            id: newId("run"),
            orgId: project.orgId,
            projectId: project.id,
            trigger: "api",
            kind,
            repeats: b.repeats ?? (kind === "pr" ? 5 : 10),
            ref: b.ref,
            summary: { docsUrl: b.docs_url ?? null, baseRef: b.base_ref ?? project.defaultBranch },
          })
          .returning();
        await deps.enqueueRun(row!.id);
        return json(202, runView(row!));
      },
    ],
    [
      "GET",
      /^\/v1\/runs\/([^/]+)$/,
      async (_req, p, [id]) => json(200, runView(await runFor(p, id!))),
    ],
    [
      "GET",
      /^\/v1\/runs$/,
      async (_req, p, _m, url) => {
        const ref = url.searchParams.get("project") ?? p.projectId;
        if (!ref) throw new HttpError(422, "invalid_request", "project is required");
        const project = await projectFor(deps, p, ref);
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 20) || 20));
        const before = url.searchParams.get("before");
        const rows = await db
          .select()
          .from(runs)
          .where(and(eq(runs.projectId, project.id), before ? lt(runs.createdAt, new Date(before)) : undefined))
          .orderBy(desc(runs.createdAt))
          .limit(limit);
        return json(200, { data: rows.map(runView), next_before: rows.length === limit ? rows.at(-1)!.createdAt.toISOString() : null });
      },
    ],
    [
      "POST",
      /^\/v1\/runs\/([^/]+)\/cancel$/,
      async (_req, p, [id]) => {
        const run = await runFor(p, id!);
        const row = await cancelRun(db, run.id);
        if (!row) throw new HttpError(409, "not_cancellable", `run is ${run.status}`);
        return json(200, runView(row));
      },
    ],
    [
      "POST",
      /^\/v1\/runs\/([^/]+)\/retry$/,
      async (_req, p, [id]) => {
        const run = await runFor(p, id!);
        const admit = await admitRun(db, run.orgId);
        if (!admit.ok) throw new HttpError(429, "limit_reached", admit.reason);
        const row = await retryRun(db, run.id);
        if (!row) throw new HttpError(409, "not_retryable", `only failed runs can be retried; this one is ${run.status}`);
        await deps.enqueueRun(row.id);
        return json(202, runView(row));
      },
    ],
    [
      "GET",
      /^\/v1\/runs\/([^/]+)\/findings$/,
      async (_req, p, [id]) => {
        const run = await runFor(p, id!);
        const rows = await db.select().from(findings).where(eq(findings.runId, run.id)).orderBy(asc(findings.number));
        return json(200, {
          data: rows.map((f) => ({
            id: f.id,
            number: `F-${String(f.number).padStart(4, "0")}`,
            class: f.class,
            scope: f.scope,
            gating: f.gating,
            task: f.taskId,
            operation: f.operationId,
            signature: f.failureSignature,
            attributed: f.attributed,
            passage: f.chunkId ? { chunk_id: f.chunkId, quote: f.quote, ...(f.evidence as any)?.chunk, line: (f.evidence as any)?.quoteLine } : null,
            why: f.why,
            fix: f.fix,
            category: f.category,
            confidence: f.confidence,
            counts: f.counts,
          })),
        });
      },
    ],
    [
      "GET",
      /^\/v1\/runs\/([^/]+)\/trials$/,
      async (_req, p, [id], url) => {
        const run = await runFor(p, id!);
        const conds = [eq(trials.runId, run.id)];
        if (url.searchParams.get("task")) conds.push(eq(trials.taskId, url.searchParams.get("task")!));
        if (url.searchParams.get("profile")) conds.push(eq(trials.profileId, url.searchParams.get("profile")!));
        const rows = await db.select().from(trials).where(and(...conds)).orderBy(asc(trials.taskId), asc(trials.profileId), asc(trials.repeat));
        return json(200, {
          data: rows.map((t) => ({
            id: t.id,
            task: t.taskId,
            profile: t.profileId,
            repeat: t.repeat,
            verdict: t.verdict,
            cause: t.primaryCause,
            signature: t.failureSignature,
            tokens: { input: t.tokensIn, output: t.tokensOut },
            latency_ms: t.latencyMs,
            transcript: `${deps.baseUrl.replace(/\/$/, "")}/v1/trials/${t.id}/transcript`,
          })),
        });
      },
    ],
    [
      "GET",
      /^\/v1\/trials\/([^/]+)\/transcript$/,
      async (_req, p, [id]) => {
        const t = await db.query.trials.findFirst({ where: eq(trials.id, id!) });
        const run = t && (await db.query.runs.findFirst({ where: eq(runs.id, t.runId) }));
        allow(p, run && { orgId: t!.orgId, projectId: run.projectId }, "trial");
        if (!t!.transcriptKey) throw new HttpError(404, "not_found", "no transcript stored for this trial");
        return json(200, { url: signBlobUrl(deps, t!.transcriptKey), expires_in: 900 });
      },
    ],
    [
      "POST",
      /^\/v1\/tasks\/suggest$/,
      async (req, p) => {
        const b = await body(req, Suggest);
        const project = await projectFor(deps, p, b.project);
        const snap = await latestSnapshot(deps, project.id);
        const covered = new Set<string>();
        const suite = await db.query.suites.findFirst({ where: eq(suites.projectId, project.id), orderBy: desc(suites.createdAt) });
        if (suite)
          for (const t of await db.select().from(tasksT).where(eq(tasksT.suiteId, suite.id)))
            for (const s of parseTask(t.yaml).expect.steps) covered.add(s.operation);
        const uncovered = snap.index.operations.filter((o) => !covered.has(o.operationId));
        if (b.ai) {
          if (!deps.suggestTasks) throw new HttpError(501, "not_available", "model-written suggestions are not available on this server");
          const existingIds = new Set<string>();
          if (suite) for (const t of await db.select({ id: tasksT.taskId }).from(tasksT).where(eq(tasksT.suiteId, suite.id))) existingIds.add(t.id);
          let written: Awaited<ReturnType<NonNullable<ApiDeps["suggestTasks"]>>>;
          try {
            written = await deps.suggestTasks(project, {
              operations: snap.index.operations,
              uncovered: new Set(uncovered.map((o) => o.operationId)),
              existingIds,
              server: snap.index.servers[0],
              limit: b.limit,
            });
          } catch (e) {
            throw new HttpError(502, "model_failed", `the model could not write suggestions: ${(e as Error).message.slice(0, 300)}`);
          }
          if (!written) throw new HttpError(409, "no_model", "the project has no model with a key yet: run a baseline first, or add a model key as a project secret");
          return json(200, { data: written.map((w) => ({ operation: w.operation, operations: w.operations, yaml: w.yaml, source: "model" })) });
        }
        const suggestions = uncovered.slice(0, b.limit).map((o) => ({ ...suggestTask(o, snap.index.servers[0]), source: "template" }));
        return json(200, { data: suggestions });
      },
    ],
    [
      "PUT",
      /^\/v1\/tasks\/([^/]+)$/,
      async (req, p, [id]) => {
        const b = await body(req, PutTask);
        const project = await projectFor(deps, p, b.project);
        let task: TaskSpec;
        try {
          task = parseTask(b.yaml);
        } catch (e) {
          throw new HttpError(422, "invalid_task", (e as Error).message.slice(0, 2000));
        }
        if (task.id !== id) throw new HttpError(422, "invalid_task", `task id ${task.id} does not match the URL (${id})`);
        const snap = await latestSnapshot(deps, project.id);
        const known = new Set(snap.index.operations.map((o) => o.operationId));
        const unknown = task.expect.steps.map((s) => s.operation).filter((o) => !known.has(o));
        if (unknown.length) throw new HttpError(422, "unknown_operation", `not in the operation index: ${unknown.join(", ")}`);
        // API-managed tasks live in the project's draft suite until they are committed to the repo
        let draft = await db.query.suites.findFirst({ where: and(eq(suites.projectId, project.id), eq(suites.version, "draft")) });
        draft ??= (await db.insert(suites).values({ id: newId("ste"), orgId: project.orgId, projectId: project.id, version: "draft" }).returning())[0]!;
        await db
          .insert(tasksT)
          .values({ suiteId: draft.id, orgId: project.orgId, taskId: task.id, yaml: b.yaml, hash: taskHash(task), tags: task.tags, alwaysRun: task.always_run })
          .onConflictDoUpdate({ target: [tasksT.suiteId, tasksT.taskId], set: { yaml: b.yaml, hash: taskHash(task), tags: task.tags, alwaysRun: task.always_run } });
        return json(200, { id: task.id, hash: taskHash(task), suite: "draft", note: "draft tasks run once committed to the repo: use silmas tasks pull" });
      },
    ],
    [
      "GET",
      /^\/v1\/tasks$/,
      async (_req, p, _m, url) => {
        // draft tasks (written with PUT /v1/tasks/:id) are not run until they are committed to the repo;
        // `silmas tasks pull` writes them into the tasks folder for review and commit
        const project = await projectFor(deps, p, url.searchParams.get("project") ?? "");
        const draft = await db.query.suites.findFirst({ where: and(eq(suites.projectId, project.id), eq(suites.version, "draft")) });
        const rows = draft ? await db.select().from(tasksT).where(eq(tasksT.suiteId, draft.id)) : [];
        return json(200, { suite: "draft", data: rows.map((t) => ({ id: t.taskId, hash: t.hash, yaml: t.yaml })) });
      },
    ],
    [
      "DELETE",
      /^\/v1\/tasks\/([^/]+)$/,
      async (_req, p, [id], url) => {
        const project = await projectFor(deps, p, url.searchParams.get("project") ?? "");
        const draft = await db.query.suites.findFirst({ where: and(eq(suites.projectId, project.id), eq(suites.version, "draft")) });
        if (draft) await db.delete(tasksT).where(and(eq(tasksT.suiteId, draft.id), eq(tasksT.taskId, id!)));
        return new Response(null, { status: 204 });
      },
    ],
    [
      "POST",
      /^\/v1\/findings\/([^/]+)\/feedback$/,
      async (req, p, [id]) => {
        const b = await body(req, Feedback);
        const f = await db.query.findings.findFirst({ where: eq(findings.id, id!) });
        const run = f && (await db.query.runs.findFirst({ where: eq(runs.id, f.runId) }));
        allow(p, run && { orgId: f!.orgId, projectId: run.projectId }, "finding");
        const [row] = await db.insert(feedback).values({ id: newId("fbk"), findingId: f!.id, verdict: b.verdict, note: b.note }).returning();
        return json(201, { id: row!.id, finding: f!.id, verdict: row!.verdict });
      },
    ],
    [
      "POST",
      /^\/v1\/webhooks$/,
      async (req, p) => {
        const b = await body(req, CreateWebhook);
        const project = await projectFor(deps, p, b.project);
        if (!deps.kms) throw new HttpError(503, "kms_unavailable", "secret storage is not configured");
        // https to a public host only on the hosted service; checked again at every delivery
        await assertPublicUrl(b.url).catch((e: Error) => {
          throw new HttpError(422, "invalid_webhook_url", e.message);
        });
        const secret = b.secret ?? `whsec_${newId("x").slice(2)}${newId("y").slice(2)}`;
        const sealed = await sealSecret(deps.kms, secret);
        const [row] = await db
          .insert(webhookEndpoints)
          .values({ id: newId("whk"), orgId: project.orgId, projectId: project.id, url: b.url, secretCiphertext: sealed.ciphertext, dekWrapped: sealed.dekWrapped, events: b.events })
          .returning();
        // the secret is returned once, only when Silmas generated it
        return json(201, { id: row!.id, url: row!.url, events: row!.events, ...(b.secret ? {} : { secret }) });
      },
    ],
    [
      "PUT",
      /^\/v1\/secrets\/([^/]+)$/,
      async (req, p, [name]) => {
        if (!SECRET_NAME.test(name!)) throw new HttpError(422, "invalid_name", "secret names are letters, digits and underscores");
        const b = await body(req, PutSecret);
        const project = await projectFor(deps, p, b.project);
        if (!deps.kms) throw new HttpError(503, "kms_unavailable", "secret storage is not configured");
        const sealed = await sealSecret(deps.kms, b.value);
        await db
          .insert(secrets)
          .values({ id: newId("sec"), orgId: project.orgId, projectId: project.id, name: name!, ...sealed })
          .onConflictDoUpdate({ target: [secrets.projectId, secrets.name], set: { ciphertext: sealed.ciphertext, dekWrapped: sealed.dekWrapped, kmsKeyId: sealed.kmsKeyId, createdAt: new Date() } });
        // values are write-only: never returned
        return json(200, { name, project: project.id });
      },
    ],
    [
      "GET",
      /^\/v1\/secrets$/,
      async (_req, p, _m, url) => {
        const project = await projectFor(deps, p, url.searchParams.get("project") ?? "");
        const rows = await db.select({ name: secrets.name, createdAt: secrets.createdAt }).from(secrets).where(eq(secrets.projectId, project.id));
        return json(200, { data: rows.map((r) => ({ name: r.name, updated_at: r.createdAt })) });
      },
    ],
    [
      "DELETE",
      /^\/v1\/secrets\/([^/]+)$/,
      async (_req, p, [name], url) => {
        const project = await projectFor(deps, p, url.searchParams.get("project") ?? "");
        await db.delete(secrets).where(and(eq(secrets.projectId, project.id), eq(secrets.name, name!)));
        return new Response(null, { status: 204 });
      },
    ],
  ];

  async function runFor(p: Principal, id: string) {
    const run = await db.query.runs.findFirst({ where: eq(runs.id, id) });
    allow(p, run, "run");
    return run!;
  }

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    try {
      // signed blob downloads authenticate by signature, not bearer token
      const blob = /^\/v1\/blobs\/(.+)$/.exec(url.pathname);
      if (blob && req.method === "GET") {
        const key = blob[1]!.split("/").map(decodeURIComponent).join("/");
        if (!verifyBlobSignature(deps, key, url.searchParams.get("exp"), url.searchParams.get("sig"))) throw new HttpError(403, "forbidden", "invalid or expired signature");
        const data = await deps.blobs.get(key);
        if (data === null) throw new HttpError(404, "not_found", "blob not found");
        return new Response(data, { headers: { "content-type": key.endsWith(".json") ? "application/json" : "application/octet-stream" } });
      }
      const route = routes.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!route) {
        const any = routes.some(([, re]) => re.test(url.pathname));
        throw new HttpError(any ? 405 : 404, any ? "method_not_allowed" : "not_found", `${req.method} ${url.pathname}`);
      }
      const principal = await authenticate(req, db, deps.now ? new Date(deps.now()) : new Date());
      const need = scopeFor(req.method, url.pathname);
      if (!principal.scopes.includes(need)) throw new HttpError(403, "insufficient_scope", `this token cannot do that: it needs the ${need} scope`);
      return await route[2](req, principal, route[1].exec(url.pathname)!.slice(1), url);
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: { code: e.code, message: e.message } });
      console.error(e);
      return json(500, { error: { code: "internal", message: "internal error" } });
    }
  };
}

function projectView(p: typeof projects.$inferSelect) {
  return { id: p.id, slug: p.slug, repo: p.repo, default_branch: p.defaultBranch, config_path: p.configPath, created_at: p.createdAt };
}

export function runView(r: typeof runs.$inferSelect) {
  const s = (r.summary ?? {}) as Record<string, any>;
  return {
    id: r.id,
    project: r.projectId,
    kind: r.kind,
    trigger: r.trigger,
    status: r.status,
    stage: r.stage,
    conclusion: r.conclusion,
    ref: r.ref,
    head_sha: r.headSha,
    pr_number: r.prNumber,
    repeats: r.repeats,
    baseline_run: r.baselineRunId,
    counts: s.counts ?? null,
    failures: s.failures ?? null,
    tasks: { run: s.tasksRun ?? null, reused: s.tasksReused ?? null },
    findings: s.findings ?? null,
    title: s.check?.title ?? null,
    cost_usd: Math.round(r.costUsd * 10000) / 10000,
    error: r.error,
    created_at: r.createdAt,
    finished_at: r.finishedAt,
  };
}

/** Create an API token for an org (and optionally one project). Returns the plaintext once. */
export async function issueApiToken(
  db: Db,
  orgId: string,
  opts: { projectId?: string; name?: string; scopes?: Scope[]; expiresInDays?: number | null } = {},
) {
  const { newApiToken } = await import("@silmas/core");
  const token = newApiToken();
  const scopes = normalizeScopes(opts.scopes ?? ["read", "run"]);
  await db.insert(apiTokens).values({
    id: newId("tok"),
    orgId,
    projectId: opts.projectId ?? null,
    name: opts.name ?? "token",
    hash: hashToken(token),
    scopes: scopes.length ? scopes : ["read"],
    expiresAt: tokenExpiry(opts.expiresInDays),
  });
  return token;
}
