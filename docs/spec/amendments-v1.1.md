# Silmas build specification: amendments for v1.1

| | |
|---|---|
| Base document | [`Silmas_Build_Spec_v1.0.pdf`](./Silmas_Build_Spec_v1.0.pdf) (15 December 2026) |
| Status | Accepted, binding for the build |
| Precedence | Where this file and v1.0 disagree, this file wins. Everything not mentioned here stands as written in v1.0. |

The v1.0 spec was reviewed before Phase 0. The review found seven problems. Each amendment below gives the
affected sections, the problem, the normative change and the reason. Section numbers refer to v1.0.

| # | Amendment | Sections | Blocks |
|---|---|---|---|
| A1 | Plan-mode output contract fits strict structured output | 6.3, 6.4 | Phase 1 |
| A2 | Code-mode traffic is forced through the egress recorder | 6.4, 6.5, 12 | Phase 4 |
| A3 | Repeat counts and the significance table use the real sample sizes | 6.3, 6.6, 6.7, 7.1, 7.3 | Phase 2 |
| A4 | A pooled drop gates only when the failure is documentation-attributed | 6.5, 6.7 | Phase 2 |
| A5 | The unstable band has exact bounds | 6.7 | Phase 2 |
| A6 | The cross-model rule is defined for one, two and three models | 6.5, 6.6 | Phase 2 |
| A7 | Data model gains run, delivery, webhook and signature columns | 8, 7.1, 9.1 | Phase 0 |

---

## A1. Plan-mode output contract

**Sections:** 6.3 (Plan-mode output contract), 6.4 (Contract validator).

### Problem

The v1.0 schema cannot be used with strict structured output on OpenAI or Anthropic:

- `headers` and `query` are free-form maps (`additionalProperties: { "type": "string" }`). Strict mode requires
  `additionalProperties: false` on every object, so a map with arbitrary keys cannot be expressed.
- `body` allows `"object"` and `"array"` with no shape. An open object breaks the same rule.
- `blocked_reason` is declared but not listed in `required`. OpenAI's strict mode requires every property to be
  required; optional values must be expressed as nullable.

### Change

Replace the schema in 6.3 with this one. Every object is closed, every property is required, and optional values
are nullable. The only keywords used are `type`, `enum`, `properties`, `required`, `items` and
`additionalProperties: false`. OpenAI and Anthropic accept these in strict mode; confirm Gemini's handling of
nullable type unions on the pinned `@ai-sdk/google` version at build time (section 16.4).

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["status", "blocked_reason", "steps", "notes"],
  "properties": {
    "status": { "type": "string", "enum": ["ready", "blocked"] },
    "blocked_reason": { "type": ["string", "null"] },
    "steps": {
      "type": "array",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["method", "url", "headers", "query", "body"],
        "properties": {
          "method": { "type": "string", "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"] },
          "url": { "type": "string" },
          "headers": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["name", "value"],
              "properties": {
                "name": { "type": "string" },
                "value": { "type": "string" }
              }
            }
          },
          "query": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": ["name", "value"],
              "properties": {
                "name": { "type": "string" },
                "value": { "type": "string" }
              }
            }
          },
          "body": { "type": ["string", "null"] }
        }
      }
    },
    "notes": { "type": "string" }
  }
}
```

The equivalent zod definition, which is the source of truth in `packages/agents` (the AI SDK converts it for each
provider):

```ts
const NameValue = z.object({ name: z.string(), value: z.string() });

export const RequestPlanSchema = z.object({
  status: z.enum(["ready", "blocked"]),
  blocked_reason: z.string().nullable(),
  steps: z.array(
    z.object({
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
      url: z.string(),
      headers: z.array(NameValue),
      query: z.array(NameValue),
      body: z.string().nullable(), // raw request body, exactly as it would go on the wire
    }),
  ),
  notes: z.string(),
});
```

### Execution rules for the new shape

1. **Headers and query** are sent in array order. Repeated names are allowed, which also lets the model express
   repeated query parameters such as `expand[]=a&expand[]=b`.
2. **Body** is the raw body string, sent unchanged. The system prompt tells the model to write JSON bodies as a
   JSON string. Silmas does not add a `Content-Type` header; whatever the model planned is what is sent.
3. **Body parsing for validation:** when the request's `Content-Type` is JSON (`application/json` or `+json`),
   the validator parses the body. A parse failure is a new structured violation, `invalid_body_encoding`, and the
   trial's verdict is CONTRACT_VIOLATION. Form-encoded bodies are parsed as `application/x-www-form-urlencoded`.
4. **Templates** of the form `{{steps[N].response.body.<path>}}` may appear in `url`, header values, query
   values and the body string. They are substituted before sending. A reference to a missing step or path leaves
   the request unsent and counts as broken chaining (SEMANTIC_FAILURE).
5. **Consistency checks after parsing** (Silmas validates again on the server, as v1.0 already requires):
   - `status: "blocked"` → the trial is DISCOVERY_FAILURE and any `steps` are ignored.
   - `status: "ready"` with an empty `steps` array → DISCOVERY_FAILURE ("made no request").
   - `blocked_reason` is stored, never executed.

**Add to 6.4, step 5:** `invalid_body_encoding` joins the list of structured violations.

### Reason

Strict structured output is the only way to get the same, parseable plan from all three providers without a
repair loop. Raw-string bodies are also closer to what a real integration sends, so the validator sees encoding
mistakes that a pre-parsed object would hide.

---

## A2. Code-mode egress through the recorder

**Sections:** 6.4 (Egress recorder, Code-mode execution sketch), 6.5 (ENV_ERROR), 12 (Untrusted generated code).

### Problem

v1.0 relies on `HTTPS_PROXY` to send Code-mode traffic through the recorder. Node's built-in `fetch` and the
`http`/`https` modules ignore `HTTPS_PROXY` unless proxy support is turned on with `NODE_USE_ENV_PROXY=1` or
`--use-env-proxy`. The Node.js networking guide lists that support from v22.21.0 and v24.5.0, and the API docs
still mark it as in active development. Without it, generated code connects straight to the target, the sandbox's
deny-all policy refuses the connection, and a correct integration is recorded as ENV_ERROR or RUNTIME_ERROR.

### Change

**1. Sandbox environment.** Every Code-mode trial runs with all of these set:

| Variable | Value | For |
|---|---|---|
| `HTTPS_PROXY`, `HTTP_PROXY` (and lowercase forms) | recorder URL for this trial | every client |
| `NO_PROXY`, `no_proxy` | empty string | stops inherited bypass lists |
| `NODE_USE_ENV_PROXY` | `1` | Node `fetch`, `http`, `https` |
| `NODE_EXTRA_CA_CERTS` | path to recorder CA | Node TLS |
| `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` | path to a bundle of system CAs plus recorder CA | Python `httpx`, `requests`, `urllib` |
| `<SPEC_KEY_VAR>` | `SILMAS_TEST_KEY` | placeholder, swapped at egress (unchanged from v1.0) |

**2. Pinned runtime.** The sandbox image pins Node at 24.5 or later (or 22.21 or later) and Python at 3.12 or
later, by digest. Confirm `NODE_USE_ENV_PROXY` behaviour on the pinned Node version at build time; it is listed
in v1.0 section 16.4 territory and is not yet a stable API.

**3. Pre-flight probe.** Before the generated code runs, Silmas runs a fixed probe in the same sandbox with the
same environment. The probe makes one request with `fetch` and one with `node:https` (and one with `httpx` when
the task language is Python) to `https://<target-host>/__silmas_probe/<nonce>`. The recorder answers probe
requests itself and never forwards them. If the recorder does not see all probe requests with the right nonce,
the trial is ENV_ERROR with cause `proxy_probe_failed`, the generated code is not run, and the normal ENV_ERROR
retry applies.

**4. Classifying bypass.** If the probe passed, the script then fails with a connection error (`ECONNREFUSED`,
`ENOTFOUND`, `EAI_AGAIN`, `ETIMEDOUT` or the Python equivalents), and the recorder captured no request from the
script, the trial is ENV_ERROR with cause `proxy_bypass`. It is excluded from the pass rate like every ENV_ERROR,
because a client that ignores proxy settings would work in a real deployment. Silmas tracks the `proxy_bypass`
rate per profile and alerts when it exceeds 5% over a day, since that means the harness is hiding results.

**5. Revised execution sketch** (replaces the one in 6.4):

```ts
import { Sandbox } from "@vercel/sandbox";

const sbx = await Sandbox.create({ timeout: 300_000 });
try {
  await sbx.writeFiles([
    { path: "/vercel/sandbox/main.ts", content: Buffer.from(generatedCode) },
    { path: "/vercel/sandbox/probe.ts", content: Buffer.from(probeCode(nonce)) },
    { path: "/vercel/sandbox/ca.pem", content: Buffer.from(recorderCaPem) },
    { path: "/vercel/sandbox/ca-bundle.pem", content: Buffer.from(systemCas + recorderCaPem) },
  ]);
  const proxy = recorderUrl(trialId);
  const env = {
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
    NO_PROXY: "", no_proxy: "",
    NODE_USE_ENV_PROXY: "1",
    NODE_EXTRA_CA_CERTS: "/vercel/sandbox/ca.pem",
    SSL_CERT_FILE: "/vercel/sandbox/ca-bundle.pem",
    REQUESTS_CA_BUNDLE: "/vercel/sandbox/ca-bundle.pem",
    ACME_API_KEY: "SILMAS_TEST_KEY", // placeholder, swapped at egress
  };
  const probe = await sbx.runCommand({ cmd: "node", args: ["--experimental-strip-types", "probe.ts"], env });
  if (!(await recorder.sawProbe(trialId, nonce))) return { envError: "proxy_probe_failed" };

  const run = await sbx.runCommand({ cmd: "node", args: ["--experimental-strip-types", "main.ts"], env });
  return { exitCode: run.exitCode, stdout: await run.stdout(), stderr: await run.stderr() };
} finally {
  await sbx.stop();
}
```

**Later option (Phase 4, verify first):** if Vercel Sandbox or E2B offers transparent interception at the network
layer, route all sandbox egress to the recorder without relying on client proxy support. That removes the
`proxy_bypass` case entirely.

### Reason

Plan mode and Code mode must produce the same evidence. A harness that drops traffic silently would show agents
failing for reasons that have nothing to do with the docs.

---

## A3. Repeat counts and the significance table

**Sections:** 6.3 (Models and repeats), 6.6 (finding example), 6.7 (Gating rule table), 7.1 (check-run summary
example), 7.3 (`repeats`).

### Problem

The config sets 10 repeats per baseline and 5 per PR, but the 6.7 table assumes 5 against 5, and the examples
show baselines such as `15/15` for three models. With 10 baseline repeats the p-values in v1.0 do not apply.

### Change

1. **Repeats.** Keep `repeats: { pull_request: 5, baseline: 10 }`. Every run that can become a baseline uses
   `repeats.baseline`: nightly runs, runs on merge to the default branch, and the first-time baseline built during
   a PR (5.2, step 3). PR runs use `repeats.pull_request`.
2. **Statistics use real counts.** The regression engine always uses the actual pass and fail counts of each side
   (ENV_ERROR trials excluded), never an assumed repeat count. Store the repeat count on the run (see A7).
3. **Exact arithmetic for the drop.** Compute the minimum-drop condition with integers:
   `(base_pass * head_n - head_pass * base_n) * 100 >= min_drop_pct * base_n * head_n`.
   Floating point puts an exact 20-point drop such as 30/30 against 12/15 at 19.999…, which would wrongly fail
   the threshold.
4. **Replace the 6.7 table** with these, computed with a one-sided Fisher exact test, `alpha = 0.10`,
   `min_drop_pct = 20`, all models pooled:

   **Three models (baseline n = 30, head n = 15)**

   | Baseline passes | Head passes | Drop (points) | One-sided p | Gates? |
   |---|---|---|---|---|
   | 30/30 | 13/15 | 13.3 | 0.106 | No |
   | 30/30 | 12/15 | 20.0 | 0.032 | Yes |
   | 30/30 | 11/15 | 26.7 | 0.009 | Yes |
   | 29/30 | 12/15 | 16.7 | 0.101 | No |
   | 29/30 | 11/15 | 23.3 | 0.036 | Yes |
   | 27/30 | 11/15 | 16.7 | 0.154 | No |
   | 27/30 | 10/15 | 23.3 | 0.068 | Yes |
   | 24/30 | 9/15 | 20.0 | 0.142 | No |
   | 24/30 | 8/15 | 26.7 | 0.067 | Yes |

   **Two models, Phases 1 to 3 (baseline n = 20, head n = 10)**

   | Baseline passes | Head passes | Drop (points) | One-sided p | Gates? |
   |---|---|---|---|---|
   | 20/20 | 9/10 | 10.0 | 0.333 | No |
   | 20/20 | 8/10 | 20.0 | 0.103 | No |
   | 20/20 | 7/10 | 30.0 | 0.030 | Yes |
   | 19/20 | 8/10 | 15.0 | 0.251 | No |
   | 19/20 | 7/10 | 25.0 | 0.095 | Yes |
   | 18/20 | 7/10 | 20.0 | 0.191 | No |
   | 18/20 | 6/10 | 30.0 | 0.076 | Yes |
   | 16/20 | 6/10 | 20.0 | 0.230 | No |
   | 16/20 | 5/10 | 30.0 | 0.104 | No |
   | 16/20 | 4/10 | 40.0 | 0.039 | Yes |

   "Gates?" covers conditions 1 to 3 only. A4 adds a fourth condition.

   With a perfect baseline, a PR gates once three of 15 pooled trials fail (three models) or three of 10 fail
   (two models). These numbers replace the "15 trials per side" statement after the v1.0 table.
5. **Corrected examples.** In 7.1 the summary lines become:

   ```
   x create-customer-attach-card    baseline 30/30 -> head 8/15   p<0.001
   x list-invoices-paginated        baseline 28/30 -> head 6/15   p<0.001
   ```

   In 6.6 the model line becomes `claude-sonnet 4/5  gpt 3/5  gemini 1/5  (baseline: 0/30 failing)`.
   Per-model breakdowns show each model against its own baseline, for example `claude 4/5 (baseline 10/10)`.

### Reason

The thresholds are the product's promise that a red check means something. They have to be stated for the
sample sizes the system actually collects.

---

## A4. Pooled gating against model-specific failures

**Sections:** 6.5 (Docs problem or model quirk?), 6.7 (Gating rule).

### Problem

6.7 gates on the pooled pass rate, while 6.5 says model-specific findings never gate by default. These conflict.
If one model drops from 10/10 to 0/5 and the others stay perfect, the pooled rate falls from 30/30 to 10/15: a
33-point drop with p = 0.0025, which gates under 6.7 even though 6.5 calls it a model quirk.

### Change

A task is a **gating regression** when all four hold:

1. The pooled head pass rate is lower than the pooled baseline pass rate.
2. A one-sided Fisher exact test on pooled counts gives p < `alpha` (default 0.10).
3. The pooled drop is at least `min_drop_pct` (default 20), computed as in A3.
4. **New:** at least one failure signature among the task's head failures is **documentation-attributed** under
   the cross-model rule (A6).

When 1 to 3 hold but 4 does not, the task is a **model-specific regression**. It appears in the model-specific
section of the report and the check-run summary, and it gates only when `gating.model_specific_gates: true`.

Watch items, unstable tasks, new failure modes and improvements keep their v1.0 meaning. The check conclusion
becomes: `failure` if any gating regression exists (subject to `fail_on`); `neutral` if there are only watch items,
model-specific regressions or new failure modes; `success` otherwise.

### Reason

Pooling gives the statistical power; the cross-model rule decides whether the cause is the docs. Requiring both
keeps one provider's bad day from failing a docs PR, which is the separation of causes promised in 3.2.

---

## A5. Bounds of the unstable band

**Section:** 6.7 (Other outcomes).

### Problem

"A baseline pass rate between 20% and 80%" does not say whether the ends are included. 80% is a common value
(24/30, 16/20, 8/10).

### Change

- A task is **unstable** when its pooled baseline pass rate `r` satisfies `0.20 < r < 0.80`, both bounds
  exclusive. Compute with integers: `base_n < 5 * base_pass < 4 * base_n`.
- A task with `r <= 0.20` is **failing at baseline**. It cannot meaningfully regress. It is reported under
  baseline health with a prompt to fix the task or the docs, and it never gates.
- A task with `r >= 0.80` is stable and can gate.
- Unstable and failing-at-baseline tasks still report new failure modes (6.7).

### Reason

This matches the v1.0 table, which treats a 4-of-5 (80%) baseline as able to gate when pooled and a 3-of-5 (60%)
baseline as unstable.

---

## A6. The cross-model rule for any number of models

**Sections:** 6.5 (Docs problem or model quirk?), 6.6 (Cluster step).

### Problem

"At least two of the tested models" means both models in Phases 1 to 3, when only two providers run. With one
model, as in `npx silmas run --local` with a single key, the rule can never be met. "Fail the same assertion in
the same way" is also not defined precisely enough to implement.

### Change

1. **Failure signature.** Each failing trial gets one signature, stored on the trial (A7):
   `verdict class | operation_id or "-" | violation type or failed assertion path | offending token`.
   The offending token is the unknown or wrong field name, the phantom path template, the wrong header name or
   scheme, or the wrong value, normalised (lower-cased, IDs and numbers replaced by placeholders). Examples:
   `CONTRACT_VIOLATION|createCustomer|unknown_param|/body/name` and
   `CONTRACT_VIOLATION|-|unknown_path|POST /v1/charges/{id}/refund`.
2. **Documentation-attributed.** With `M` models tested, a signature is documentation-attributed when at least
   `min(2, M)` models each show that signature in at least 40% of their non-ENV_ERROR head repeats. With five
   repeats, 40% is two of five.
   - `M = 3`: two of the three models.
   - `M = 2` (Phases 1 to 3): both models. This is deliberate and stricter: with two providers, a failure only
     one of them makes is treated as a model quirk.
   - `M = 1`: the rule cannot separate causes. Condition 4 of A4 is waived, every finding is labelled
     `single_model`, and the summary states that docs problems and model quirks were not separated. Single-model
     runs are allowed for the CLI's local mode. The GitHub App requires at least two profiles on different
     providers before a project can enable gating.
3. **Clustering** (6.6 step 5) groups findings by failure signature, then by attributed chunk.

### Reason

A precise signature makes the cross-model rule, the clustering and the A4 gate all use the same definition, and
makes them testable against the golden suite.

---

## A7. Data model additions

**Sections:** 8 (Data model), 7.1 (Webhook security, Re-run), 9.1 (`POST /v1/webhooks`).

### Problem

v1.0 says to deduplicate webhooks on the delivery ID and to update check runs, but has nowhere to store either.
`POST /v1/webhooks` has no table. The statistics need the repeat count of each run (A3), and the gate needs failure
signatures (A6) and a regression status (A4, A5).

### Change

Add these columns:

| Table | New columns | Notes |
|---|---|---|
| `runs` | `kind` (`pr` \| `baseline` \| `manual`), `repeats`, `head_sha`, `base_sha`, `pr_number`, `github_check_run_id` | `github_check_run_id` is set when the check run is created and used for every later update and annotation batch. |
| `trials` | `failure_signature`, `env_error_cause` | Signature from A6. Cause values include `proxy_probe_failed` and `proxy_bypass` (A2). |
| `regressions` | `status` (`gating` \| `model_specific` \| `watch` \| `unstable` \| `failing_baseline` \| `improvement` \| `new_failure_mode`), `base_n`, `head_n` | Replaces the boolean `gating`. |
| `findings` | `scope` gains `single_model`; add `failure_signature` | Scope is `docs`, `model` or `single_model`. |

Add these tables:

| Table | Key columns | Notes |
|---|---|---|
| `inbound_deliveries` | `delivery_id` (primary key), `source` (`github`), `event`, `action`, `received_at`, `processed_at`, `status` | `delivery_id` is the `X-GitHub-Delivery` header. Insert first with `ON CONFLICT DO NOTHING`; if no row was inserted, the delivery is a replay and is dropped. Verify the signature before inserting. |
| `webhook_endpoints` | `id`, `org_id`, `project_id`, `url`, `secret_ciphertext`, `dek_wrapped`, `events[]`, `active` | Created by `POST /v1/webhooks`. Secret is envelope-encrypted like `secrets`. Tenant-scoped by `org_id`. |
| `webhook_attempts` | `id`, `endpoint_id`, `run_id`, `event`, `attempt`, `status_code`, `sent_at`, `next_retry_at` | Outbound deliveries, signed with HMAC-SHA256 (9.1). |

### Reason

These are needed in Phase 0 so the schema does not change under the first working pipeline.
