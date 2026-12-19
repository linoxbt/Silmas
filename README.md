<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/silmas-logo-reverse.svg">
    <img src="brand/silmas-logo.svg" alt="Silmas" height="44">
  </picture>
</h1>

Continuous integration testing for AI-powered API integrations. When API documentation or specifications change,
Silmas reruns realistic integration tasks with AI agents, executes and validates their requests, and fails the pull
request when agents that used to succeed now fail, pointing to the exact passage to fix.

```
Documentation regression detected
conclusion: failure
tasks: 13 run, 7 reused from baseline

[F-0001] GATING CONTRACT VIOLATION
  docs/guides/refunds.md:7 > Refunds > Create a refund
  "Refund a charge with `POST /v1/charges/{charge_id}/refund`:"
  Agents called POST /v1/charges/{id}/refund. That endpoint does not exist; the operation is POST /v1/refunds.
  fix: Document POST /v1/refunds and remove the retired path.
```

## Specification

- [Build specification v1.0](docs/spec/Silmas_Build_Spec_v1.0.pdf)
- [Amendments for v1.1](docs/spec/amendments-v1.1.md): binding changes to v1.0. Where the two disagree, the
  amendments win.
- [Golden suite evaluation](docs/golden-eval.md): the latest score against the seeded defects, measured with the offline reference agents (a pipeline test, not a measurement of real models).
- [Demo video](docs/submission/silmas-demo.mp4) and [submission document](docs/submission/Silmas-submission.pdf).

## How a run works

1. **ingest**: snapshot the docs (chunked, embedded) and the OpenAPI spec; diff against the base.
2. **select**: pick the tasks the change can affect; reuse baseline results for the rest.
3. **trials**: each task × profile × repeat runs an agent. All egress goes through the recorder, which swaps the
   placeholder credential for the real one and records every exchange.
   - *Plan* mode: the model returns a structured request plan that Silmas executes.
   - *Code* mode: the model writes a Node.js program, run with the recorder as its only route out
     (`HTTPS_PROXY`, `NODE_USE_ENV_PROXY=1`, a per-run CA for HTTPS interception).
   - *Agent* mode: Code mode where the agent sees its program's output and revises it (up to 3 attempts).
4. **verify**: validate every request against the spec and the task's expectations, then classify the trial
   (ENV_ERROR → DISCOVERY → RUNTIME → AUTH → CONTRACT → SEMANTIC → PASS).
5. **regress**: compare with the baseline per task (one-sided Fisher exact test plus a minimum drop, A3/A4).
6. **attribute**: rank the doc passages the failing agents read, explain the failure, verify the quote.
7. **report**: GitHub check run with annotations, run summary, signed webhooks.

A run where most trials hit environment errors (missing keys, provider outage) is reported as neutral
("Could not evaluate"), never as "No regressions", and is never reused as a baseline.

## Layout

| Path | What it is |
|---|---|
| `packages/core` | config and task schemas, verdicts, blob store, envelope encryption |
| `packages/db` | Drizzle schema and migrations (Postgres + pgvector) |
| `packages/ingest` | docs sources, chunking, embeddings, snapshots, docs and spec diffs, task suggestions |
| `packages/agents` | Plan, Code and Agent mode agents (AI SDK) and deterministic reference agents |
| `packages/exec` | plan executor, recorder client, mock target, Prism manager |
| `packages/verify` | request validation, task assertions, trial classification |
| `packages/analysis` | Fisher test, regression engine, impact selection, attribution, reports |
| `packages/github` | GitHub App client, webhooks, check runs, tarball source |
| `apps/recorder` | egress recorder (gateway and proxy modes, HTTPS interception) |
| `apps/worker` | pipeline stages, Trigger.dev task, local runs, golden evaluation |
| `apps/web` | Next.js landing page (`/`), dashboard (`/projects`), REST API (`/v1`), GitHub webhook endpoint |
| `brand` | Logo files, app icons and usage guide |
| `apps/cli` | `silmas` command line |
| `apps/action` | GitHub Action |
| `fixtures/golden-api` | a small payments API with 20 tasks and 6 seeded documentation defects |

## Getting started

Requires Node 22.21+ (for `NODE_USE_ENV_PROXY`), pnpm 10, Postgres 16 with pgvector, and `openssl`.

```bash
pnpm install
```

```bash
cp .env.example .env
```

Set `DATABASE_URL` and `SILMAS_MASTER_KEY`, then create your organization and its first API token:

```bash
pnpm bootstrap --org "Acme"
```

### Try it without model keys

The reference agents are deterministic stand-ins for real models. They run the whole pipeline offline:

```bash
pnpm silmas run --local fixtures/golden-api --offline
```

```bash
pnpm golden:eval
```

### Run the app

```bash
pnpm --filter @silmas/web build
```

```bash
pnpm --filter @silmas/web start
```

Sign in at `/login` with the token from `pnpm bootstrap`. Without `TRIGGER_SECRET_KEY`, runs execute inside the web
process; with it, they are queued on Trigger.dev (`apps/worker/src/trigger`).

### Deploy on Netlify

`netlify.toml` builds `apps/web` with the Next.js runtime. On Netlify:

- **Database:** any Postgres 16+ with the pgvector extension (Neon, Supabase, RDS and others), given as
  `DATABASE_URL` with the Builds and Functions scopes. Each build applies pending migrations to it first.
- **Storage:** snapshots, transcripts and traffic go to Netlify Blobs (store `silmas`).
- **Runs:** queued runs go to the `execute-run-background` function, which has up to 15 minutes per run. Requests to
  it are signed with `SILMAS_URL_SIGNING_KEY`.

Set these in the Netlify UI (Project configuration > Environment variables), then redeploy. Mark them as secret and limit their scopes where your plan allows (the Free plan does not):

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string. Without it the landing page works but the dashboard and API do not. |
| `SILMAS_MASTER_KEY` | Encrypts stored secrets. Any long random string; keep it stable. |
| `SILMAS_URL_SIGNING_KEY` | Signs blob download links and background-run requests. |
| `SILMAS_BOOTSTRAP_SECRET` | Allows the one-time bootstrap below. Delete it afterwards. |
| `SILMAS_APP_URL` | The site's URL, for links in check runs and webhooks. |
| Model keys | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, as `silmas.yml` needs. |
| GitHub App | Optional: `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`. Leave them unset to register the App from Settings instead (below). |

`pnpm bootstrap` cannot reach a hosted database, so create the first organization and token over HTTP instead:

```bash
curl -X POST "$SILMAS_APP_URL/api/bootstrap" -H "authorization: Bearer $SILMAS_BOOTSTRAP_SECRET" -H "content-type: application/json" -d '{"org":"My organization"}'
```

It answers once, while no organization exists. Sign in at `/login` with the returned token.

### Register the GitHub App and turn on GitHub sign-in

Signed in with that token, open **Settings** and choose **Register on GitHub**. GitHub shows the App it is about to
create (name, permissions, webhook and callback URLs, all pointing at `SILMAS_APP_URL`); click **Create GitHub App**.
GitHub hands the App's private key, webhook secret and OAuth client secret back to Silmas, which stores them encrypted
with `SILMAS_MASTER_KEY`. Variables set in the environment take precedence over the stored App.

From then on:

- **Continue with GitHub** on `/login` signs people in. Each person joins the organizations whose repositories have the
  App installed (GitHub decides who can see an installation); someone with none gets a personal organization.
- **Install on repositories** in Settings adds the App to repositories. The App owner's own installation joins the
  organization that registered it.
- Owners create API tokens for the CLI and the Action in Settings. Tokens are shown once.

### Add Silmas to an API repository

```bash
pnpm silmas init
```

```bash
pnpm silmas tasks suggest --write
```

```bash
pnpm silmas validate
```

Then either install the GitHub App (webhook URL: `/api/github/webhooks`) or add the Action:

```yaml
- uses: linoxbt/silmas/apps/action@main
  with:
    project: prj_...
    token: ${{ secrets.SILMAS_TOKEN }}
```

### Sandbox targets

By default trials hit a mock built from your OpenAPI spec. To use a real test environment instead, set
`target.type: sandbox` with `sandbox.base_url` and `sandbox.credential` (a secret name), then store the credential:

```bash
curl -X PUT "$SILMAS_APP_URL/v1/secrets/SANDBOX_KEY" -H "authorization: Bearer $SILMAS_TOKEN" -H "content-type: application/json" -d '{"project":"my-api","value":"sk_test_..."}'
```

Secrets are sealed with envelope encryption and are write-only through the API. Agents only ever see a placeholder;
the recorder swaps in the real key on the way out.

## Development

```bash
pnpm typecheck
```

```bash
pnpm test
```

Tests need Postgres (`DATABASE_URL`, database `silmas_test` for the API and pipeline suites).

## Not built yet

- Hosted sandboxes for Code mode (Vercel Sandbox / E2B): programs currently run as local child processes with a
  scrubbed environment and the recorder as proxy, which is not a network-level isolation boundary.
- S3-compatible blob storage (`BLOB_DIR` on disk only), billing, Sentry/PostHog/Resend.
- Inviting people who are not on a GitHub installation, and removing members from the dashboard.
- Row-level security in Postgres. Tenancy is enforced in the application layer: every query is scoped to
  the caller's organization, and the API checks token scopes and project limits.
- Bundled Prism and oasdiff. Hosted runs use Silmas's built-in mock target and its own spec diff.
- Semantic embeddings by default. Doc search uses BM25 plus a hashing embedder unless
  `SILMAS_EMBEDDING_MODEL` is set.
- Stopping repeats early once a result is settled. The regression test assumes a fixed number of attempts,
  so every attempt runs.
- A task editor in the dashboard. Tasks live as YAML in the repository; the API and `silmas tasks` CLI
  suggest, list, pull and delete drafts.
- A live golden evaluation on real models. The 6/6 score in `docs/golden-eval.md` comes from the offline
  reference agents; real Claude and GPT agents have been checked live on one of the six defects.
