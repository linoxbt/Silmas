import {
  pgTable, text, integer, bigint, boolean, timestamp, jsonb, doublePrecision, primaryKey, index, uniqueIndex, vector, real,
} from "drizzle-orm/pg-core";

/** Embedding width. Chunks are embedded at this size by every embedder (spec 6.1). */
export const EMBEDDING_DIMS = 1536;

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const created = () => ts("created_at").notNull().defaultNow();
const orgId = () => text("org_id").notNull().references(() => orgs.id, { onDelete: "cascade" });

// ---------- tenancy ----------
export const orgs = pgTable("orgs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  plan: text("plan").notNull().default("free"),
  createdAt: created(),
});

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  githubId: bigint("github_id", { mode: "number" }).unique(),
  login: text("login").notNull(),
  email: text("email"),
  createdAt: created(),
});

export const memberships = pgTable(
  "memberships",
  {
    orgId: orgId(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

export const githubInstallations = pgTable("github_installations", {
  installationId: bigint("installation_id", { mode: "number" }).primaryKey(),
  orgId: orgId(),
  accountLogin: text("account_login").notNull(),
  /** the GitHub user who installed the App: they own the org when the account is a GitHub organization */
  installerGithubId: bigint("installer_github_id", { mode: "number" }),
  repos: jsonb("repos").$type<string[]>().notNull().default([]),
  createdAt: created(),
});

// ---------- projects and sources ----------
export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    slug: text("slug").notNull(),
    repo: text("repo"),
    defaultBranch: text("default_branch").notNull().default("main"),
    configPath: text("config_path").notNull().default(".silmas/silmas.yaml"),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [uniqueIndex("projects_org_slug").on(t.orgId, t.slug)],
);

export const sources = pgTable("sources", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // spec | repo | llms_txt | crawl
  locator: text("locator").notNull(),
  options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
});

// ---------- snapshots ----------
export const snapshots = pgTable(
  "snapshots",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    commitSha: text("commit_sha"),
    specHash: text("spec_hash").notNull(),
    manifestKey: text("manifest_key").notNull(),
    /** hash of the whole manifest; identical inputs reuse the snapshot */
    contentHash: text("content_hash").notNull(),
    createdAt: created(),
  },
  (t) => [index("snapshots_project_hash").on(t.projectId, t.contentHash)],
);

/** One row per chunk version: the stable chunk id plus the content hash of that version. */
export const chunks = pgTable(
  "chunks",
  {
    orgId: orgId(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    contentHash: text("content_hash").notNull(),
    headingPath: jsonb("heading_path").$type<string[]>().notNull(),
    title: text("title").notNull(),
    url: text("url"),
    filePath: text("file_path"),
    lineStart: integer("line_start"),
    lineEnd: integer("line_end"),
    tokens: integer("tokens").notNull(),
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: EMBEDDING_DIMS }),
    createdAt: created(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.id, t.contentHash] }),
    index("chunks_embedding_hnsw").using("hnsw", t.embedding.op("vector_cosine_ops")),
  ],
);

export const snapshotChunks = pgTable(
  "snapshot_chunks",
  {
    snapshotId: text("snapshot_id").notNull().references(() => snapshots.id, { onDelete: "cascade" }),
    chunkId: text("chunk_id").notNull(),
    contentHash: text("content_hash").notNull(),
    ordinal: integer("ordinal").notNull(),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.chunkId] })],
);

export const operations = pgTable(
  "operations",
  {
    snapshotId: text("snapshot_id").notNull().references(() => snapshots.id, { onDelete: "cascade" }),
    operationId: text("operation_id").notNull(),
    method: text("method").notNull(),
    pathTemplate: text("path_template").notNull(),
    specPointer: text("spec_pointer").notNull(),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.operationId] })],
);

// ---------- suites, tasks, profiles ----------
export const suites = pgTable(
  "suites",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    version: text("version").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("suites_project_version").on(t.projectId, t.version)],
);

export const tasks = pgTable(
  "tasks",
  {
    suiteId: text("suite_id").notNull().references(() => suites.id, { onDelete: "cascade" }),
    orgId: orgId(),
    taskId: text("task_id").notNull(),
    yaml: text("yaml").notNull(),
    hash: text("hash").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    alwaysRun: boolean("always_run").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.suiteId, t.taskId] })],
);

export const profiles = pgTable("profiles", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  key: text("key").notNull(), // profile id from silmas.yaml
  modelId: text("model_id").notNull(), // pinned provider/model
  mode: text("mode").notNull(),
  retrieval: text("retrieval").notNull(),
  params: jsonb("params").$type<Record<string, unknown>>().notNull().default({}),
});

// ---------- runs and trials ----------
export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    trigger: text("trigger").notNull(),
    kind: text("kind").notNull(), // pr | baseline | manual (A7)
    repeats: integer("repeats").notNull(), // A3, A7
    ref: text("ref"),
    headSha: text("head_sha"),
    baseSha: text("base_sha"),
    prNumber: integer("pr_number"),
    githubCheckRunId: bigint("github_check_run_id", { mode: "number" }),
    suiteId: text("suite_id").references(() => suites.id),
    headSnapshotId: text("head_snapshot_id").references(() => snapshots.id),
    baseSnapshotId: text("base_snapshot_id").references(() => snapshots.id),
    baselineRunId: text("baseline_run_id"),
    status: text("status").notNull().default("queued"),
    stage: text("stage"),
    conclusion: text("conclusion"),
    summary: jsonb("summary").$type<Record<string, unknown>>(),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    error: text("error"),
    createdAt: created(),
    finishedAt: ts("finished_at"),
    /** the worker invocation executing the run; only it may run stages until leaseUntil passes */
    leaseOwner: text("lease_owner"),
    leaseUntil: ts("lease_until"),
    /** last sign of life from the worker; runs with none for a while are abandoned */
    heartbeatAt: ts("heartbeat_at"),
    /** times the run was handed to a fresh worker after hitting the host's time limit */
    continuations: integer("continuations").notNull().default(0),
  },
  (t) => [index("runs_project_created").on(t.projectId, t.createdAt), index("runs_org_status").on(t.orgId, t.status), index("runs_status_heartbeat").on(t.status, t.heartbeatAt)],
);

/** Durable stage log: every stage records start, finish and output so it can be retried or replayed. */
export const runStages = pgTable(
  "run_stages",
  {
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    stage: text("stage").notNull(),
    status: text("status").notNull(), // running | completed | failed
    attempt: integer("attempt").notNull().default(1),
    output: jsonb("output").$type<Record<string, unknown>>(),
    error: text("error"),
    startedAt: ts("started_at").notNull().defaultNow(),
    finishedAt: ts("finished_at"),
  },
  (t) => [primaryKey({ columns: [t.runId, t.stage] })],
);

export const trials = pgTable(
  "trials",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    profileId: text("profile_id").notNull(),
    repeat: integer("repeat").notNull(),
    status: text("status").notNull().default("pending"),
    verdict: text("verdict"),
    primaryCause: text("primary_cause"),
    failureSignature: text("failure_signature"), // A6, A7
    envErrorCause: text("env_error_cause"), // A2, A7
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    latencyMs: integer("latency_ms"),
    transcriptKey: text("transcript_key"),
    reusedFromTrialId: text("reused_from_trial_id"),
    createdAt: created(),
  },
  (t) => [index("trials_run_task_profile").on(t.runId, t.taskId, t.profileId), uniqueIndex("trials_run_task_profile_repeat").on(t.runId, t.taskId, t.profileId, t.repeat)],
);

export const retrievalEvents = pgTable(
  "retrieval_events",
  {
    trialId: text("trial_id").notNull().references(() => trials.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    tool: text("tool").notNull(),
    query: text("query"),
    chunkIds: jsonb("chunk_ids").$type<string[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.trialId, t.seq] })],
);

export const httpExchanges = pgTable("http_exchanges", {
  id: text("id").primaryKey(),
  trialId: text("trial_id").notNull().references(() => trials.id, { onDelete: "cascade" }),
  step: integer("step").notNull(),
  method: text("method").notNull(),
  url: text("url").notNull(),
  operationId: text("operation_id"),
  requestKey: text("request_key"),
  responseStatus: integer("response_status"),
  responseKey: text("response_key"),
});

export const violations = pgTable("violations", {
  id: text("id").primaryKey(),
  exchangeId: text("exchange_id").notNull().references(() => httpExchanges.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  pointer: text("pointer").notNull(),
  schemaPointer: text("schema_pointer"),
  detail: text("detail").notNull(),
});

export const taskResults = pgTable(
  "task_results",
  {
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    profileId: text("profile_id").notNull(),
    passes: integer("passes").notNull(),
    fails: integer("fails").notNull(),
    envErrors: integer("env_errors").notNull(),
    reused: boolean("reused").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.runId, t.taskId, t.profileId] })],
);

export const regressions = pgTable(
  "regressions",
  {
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    basePass: integer("base_pass").notNull(),
    baseN: integer("base_n").notNull(),
    headPass: integer("head_pass").notNull(),
    headN: integer("head_n").notNull(),
    pValue: real("p_value").notNull(),
    status: text("status").notNull(), // A7
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [primaryKey({ columns: [t.runId, t.taskId] })],
);

export const findings = pgTable("findings", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  number: integer("number").notNull(),
  class: text("class").notNull(),
  scope: text("scope").notNull(), // docs | model | single_model
  taskId: text("task_id"),
  operationId: text("operation_id"),
  failureSignature: text("failure_signature"),
  chunkId: text("chunk_id"),
  quote: text("quote"),
  why: text("why"),
  fix: text("fix"),
  category: text("category"),
  confidence: real("confidence"),
  attributed: boolean("attributed").notNull().default(false),
  gating: boolean("gating").notNull().default(false),
  counts: jsonb("counts").$type<Record<string, { failed: number; total: number }>>().notNull().default({}),
  evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
}, (t) => [index("findings_run").on(t.runId)]);

export const feedback = pgTable("feedback", {
  id: text("id").primaryKey(),
  findingId: text("finding_id").notNull().references(() => findings.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  verdict: text("verdict").notNull(), // useful | wrong
  note: text("note"),
  createdAt: created(),
}, (t) => [index("feedback_finding").on(t.findingId)]);

// ---------- secrets, tokens, metering ----------
export const secrets = pgTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    orgId: orgId(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    ciphertext: text("ciphertext").notNull(),
    dekWrapped: text("dek_wrapped").notNull(),
    kmsKeyId: text("kms_key_id").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("secrets_project_name").on(t.projectId, t.name)],
);

export const apiTokens = pgTable("api_tokens", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull().default("token"),
  hash: text("hash").notNull().unique(),
  scopes: jsonb("scopes").$type<string[]>().notNull().default(["read", "run"]),
  expiresAt: ts("expires_at"),
  lastUsedAt: ts("last_used_at"),
  createdAt: created(),
});

export const usageEvents = pgTable("usage_events", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
  trials: integer("trials").notNull(),
  tokens: integer("tokens").notNull(),
  sandboxSeconds: doublePrecision("sandbox_seconds").notNull().default(0),
  costUsd: doublePrecision("cost_usd").notNull(),
  createdAt: created(),
}, (t) => [index("usage_org_created").on(t.orgId, t.createdAt)]);

// ---------- webhooks (A7) ----------
export const inboundDeliveries = pgTable("inbound_deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  source: text("source").notNull(),
  event: text("event").notNull(),
  action: text("action"),
  status: text("status").notNull().default("received"),
  receivedAt: ts("received_at").notNull().defaultNow(),
  processedAt: ts("processed_at"),
});

export const webhookEndpoints = pgTable("webhook_endpoints", {
  id: text("id").primaryKey(),
  orgId: orgId(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  url: text("url").notNull(),
  secretCiphertext: text("secret_ciphertext").notNull(),
  dekWrapped: text("dek_wrapped").notNull(),
  events: jsonb("events").$type<string[]>().notNull().default(["run.completed"]),
  active: boolean("active").notNull().default(true),
  createdAt: created(),
});

export const webhookAttempts = pgTable("webhook_attempts", {
  id: text("id").primaryKey(),
  endpointId: text("endpoint_id").notNull().references(() => webhookEndpoints.id, { onDelete: "cascade" }),
  runId: text("run_id"),
  event: text("event").notNull(),
  attempt: integer("attempt").notNull(),
  statusCode: integer("status_code"),
  sentAt: ts("sent_at").notNull().defaultNow(),
  nextRetryAt: ts("next_retry_at"),
});

// ---------- GitHub App registration and sign-in ----------
/**
 * The GitHub App this deployment runs as, when it was registered from the dashboard (manifest flow)
 * rather than configured through GITHUB_APP_* variables. One row, id "default". The private key,
 * webhook secret and OAuth client secret are sealed with the KMS (envelope encryption).
 */
export const githubAppConfig = pgTable("github_app_config", {
  id: text("id").primaryKey(),
  appId: text("app_id").notNull(),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  clientId: text("client_id").notNull(),
  htmlUrl: text("html_url").notNull(),
  ownerLogin: text("owner_login").notNull(),
  ownerGithubId: bigint("owner_github_id", { mode: "number" }).notNull(),
  /** The org whose member registered the app; the app owner joins it on first GitHub sign-in. */
  registeredByOrgId: text("registered_by_org_id").references(() => orgs.id, { onDelete: "set null" }),
  secretsCiphertext: text("secrets_ciphertext").notNull(),
  secretsDekWrapped: text("secrets_dek_wrapped").notNull(),
  createdAt: created(),
});

/** Dashboard sign-in sessions (GitHub OAuth). The cookie holds the plaintext; only its hash is stored. */
export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    hash: text("hash").notNull().unique(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    orgId: orgId(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: created(),
  },
  (t) => [index("sessions_user").on(t.userId)],
);
