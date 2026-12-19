import { afterAll, describe, expect, it } from "vitest";
import { hashToken, LocalKms, MemoryBlobStore, openSecret } from "@silmas/core";
import { apiTokens, closeDb, eq, seedProject, testDb, webhookEndpoints } from "@silmas/db";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { createRun, createStageHandlers, directorySource, executeRun } from "@silmas/worker";
import { createApi, issueApiToken, scopeFor } from "../src/server/api";

const db = testDb();
afterAll(() => closeDb(db));

describe("phase 7: REST API v1", () => {
  it("serves projects, runs, findings, trials, transcripts, tasks, feedback and webhooks with tenancy checks", async () => {
    const { orgId, project } = await seedProject(db, "golden");
    const blobs = new MemoryBlobStore();
    const kms = new LocalKms("test-master-key");
    const queued: string[] = [];
    const api = createApi({ db, blobs, kms, enqueueRun: async (id) => void queued.push(id), urlSigningKey: "k", baseUrl: "https://silmas.test" });
    const token = await issueApiToken(db, orgId, { scopes: ["read", "run", "admin"] });
    const call = (method: string, path: string, body?: unknown, tok = token) =>
      api(new Request(`https://silmas.test${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));

    expect((await api(new Request("https://silmas.test/v1/runs/x"))).status).toBe(401);
    expect((await call("GET", "/v1/nope")).status).toBe(404);

    // create a project
    const created = await call("POST", "/v1/projects", { slug: "second", repo: "acme/docs" });
    expect(created.status).toBe(201);
    expect((await call("POST", "/v1/projects", { slug: "second" })).status).toBe(409);
    expect((await call("POST", "/v1/projects", { slug: "Bad Slug" })).status).toBe(422);

    // start a run: queued for the worker
    const started = await call("POST", "/v1/runs", { project: "golden", ref: "main", mode: "full" });
    expect(started.status).toBe(202);
    const run = await started.json();
    expect(run).toMatchObject({ status: "queued", kind: "baseline", repeats: 10 });
    expect(queued).toEqual([run.id]);

    // the worker executes it (offline reference agents, 1 repeat to keep the test fast)
    await db.update((await import("@silmas/db")).runs).set({ repeats: 1 }).where(eq((await import("@silmas/db")).runs.id, run.id));
    await executeRun(run.id, { db, blobs }, createStageHandlers({ source: directorySource(GOLDEN_ROOT), modelOverride: { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" } }));

    const got = await (await call("GET", `/v1/runs/${run.id}`)).json();
    expect(got).toMatchObject({ status: "completed", conclusion: "success" });
    expect(got.tasks.run).toBe(20);

    const project1 = await (await call("GET", `/v1/projects/golden`)).json();
    expect(project1.latest_baseline.id).toBe(run.id);

    const ts = await (await call("GET", `/v1/runs/${run.id}/trials?task=create-customer`)).json();
    expect(ts.data).toHaveLength(2);
    const tr = await (await call("GET", `/v1/trials/${ts.data[0].id}/transcript`)).json();
    const blob = await api(new Request(tr.url));
    expect(blob.status).toBe(200);
    expect((await blob.json()).transcript.length).toBeGreaterThan(0);
    expect((await api(new Request(tr.url.replace(/sig=\w+/, "sig=" + "0".repeat(64))))).status).toBe(403);

    expect((await (await call("GET", `/v1/runs/${run.id}/findings`)).json()).data).toEqual([]);

    // secrets are write-only and sealed with the KMS
    expect((await call("PUT", "/v1/secrets/SANDBOX_KEY", { project: "golden", value: "sk_live_sandbox_123" })).status).toBe(200);
    expect((await call("PUT", "/v1/secrets/bad-name", { project: "golden", value: "x" })).status).toBe(422);
    const listed = await (await call("GET", "/v1/secrets?project=golden")).json();
    expect(listed.data.map((s: any) => s.name)).toEqual(["SANDBOX_KEY"]);
    expect(JSON.stringify(listed)).not.toContain("sk_live");
    const stored = await db.query.secrets.findFirst({ where: eq((await import("@silmas/db")).secrets.name, "SANDBOX_KEY") });
    expect(stored!.ciphertext).not.toContain("sk_live");
    expect(await openSecret(kms, stored!)).toBe("sk_live_sandbox_123");
    expect((await call("DELETE", "/v1/secrets/SANDBOX_KEY?project=golden")).status).toBe(204);

    // tasks: suggest for uncovered operations, then validate against the operation index
    const sug = await (await call("POST", "/v1/tasks/suggest", { project: "golden" })).json();
    expect(Array.isArray(sug.data)).toBe(true);
    const good = "id: smoke\ntitle: Smoke\nprompt: list customers\nexpect:\n  steps:\n    - operation: listCustomers\n";
    expect((await call("PUT", "/v1/tasks/smoke", { project: "golden", yaml: good })).status).toBe(200);
    const bad = await call("PUT", "/v1/tasks/smoke", { project: "golden", yaml: good.replace("listCustomers", "listWidgets") });
    expect(bad.status).toBe(422);
    expect((await bad.json()).error.code).toBe("unknown_operation");
    // drafts can be listed for `silmas tasks pull`, and removed
    const drafts = await (await call("GET", "/v1/tasks?project=golden")).json();
    expect(drafts.data.map((d: { id: string }) => d.id)).toEqual(["smoke"]);
    expect((await call("DELETE", "/v1/tasks/smoke?project=golden")).status).toBe(204);
    expect((await (await call("GET", "/v1/tasks?project=golden")).json()).data).toEqual([]);
    // this server has no model suggester wired
    expect((await call("POST", "/v1/tasks/suggest", { project: "golden", ai: true })).status).toBe(501);

    // webhooks: the secret is sealed with envelope encryption and returned once
    const wh = await call("POST", "/v1/webhooks", { project: "golden", url: "https://hooks.example.com/silmas" });
    expect(wh.status).toBe(201);
    const whBody = await wh.json();
    expect(whBody.secret).toMatch(/^whsec_/);
    const row = (await db.query.webhookEndpoints.findFirst({ where: eq(webhookEndpoints.id, whBody.id) }))!;
    expect(row.secretCiphertext).not.toContain(whBody.secret);
    expect(await openSecret(kms, { ciphertext: row.secretCiphertext, dekWrapped: row.dekWrapped })).toBe(whBody.secret);
    expect((await call("POST", "/v1/webhooks", { project: "golden", url: "http://insecure.example.com" })).status).toBe(422);

    // tenancy: another org's token sees nothing; a token scoped to another project neither
    const other = await seedProject(db, "other");
    const otherToken = await issueApiToken(db, other.orgId);
    expect((await call("GET", `/v1/runs/${run.id}`, undefined, otherToken)).status).toBe(404);
    const scoped = await issueApiToken(db, orgId, { projectId: (await created.json()).id });
    expect((await call("GET", `/v1/runs/${run.id}`, undefined, scoped)).status).toBe(404);
    expect((await call("POST", "/v1/projects", { slug: "third" }, scoped)).status).toBe(403);
    void project;
  }, 120_000);
});

describe("audit M17: listing, cancelling and retrying runs", () => {
  it("lists a project's runs newest first, cancels queued runs and retries failed ones", async () => {
    const { orgId } = await seedProject(db, "control");
    const { runs } = await import("@silmas/db");
    const queued: string[] = [];
    const api = createApi({ db, blobs: new MemoryBlobStore(), enqueueRun: async (id) => void queued.push(id), urlSigningKey: "k", baseUrl: "https://silmas.test" });
    const token = await issueApiToken(db, orgId);
    const call = (method: string, path: string, body?: unknown) =>
      api(new Request(`https://silmas.test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));

    const a = await (await call("POST", "/v1/runs", { project: "control", ref: "main" })).json();
    const b = await (await call("POST", "/v1/runs", { project: "control", ref: "feature" })).json();
    const list = await (await call("GET", "/v1/runs?project=control&limit=1")).json();
    expect(list.data.map((r: { id: string }) => r.id)).toEqual([b.id]);
    expect(list.next_before).toBeTruthy();

    const cancelled = await call("POST", `/v1/runs/${a.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).status).toBe("cancelled");
    expect((await call("POST", `/v1/runs/${a.id}/cancel`)).status).toBe(409);

    expect((await call("POST", `/v1/runs/${b.id}/retry`)).status).toBe(409);
    await db.update(runs).set({ status: "failed", error: "trials: boom", finishedAt: new Date() }).where(eq(runs.id, b.id));
    const retried = await call("POST", `/v1/runs/${b.id}/retry`);
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({ status: "queued" });
    expect(queued.at(-1)).toBe(b.id);
  });

  it("checks token scopes and expiry (S7)", async () => {
    const { orgId } = await seedProject(db, "scoped");
    const api = createApi({ db, blobs: new MemoryBlobStore(), kms: new LocalKms("test-master-key"), enqueueRun: async () => {}, urlSigningKey: "k", baseUrl: "https://silmas.test" });
    const call = (tok: string, method: string, path: string, body?: unknown) =>
      api(new Request(`https://silmas.test${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }));
    const reader = await issueApiToken(db, orgId, { scopes: ["read"] });
    const runner = await issueApiToken(db, orgId);
    const admin = await issueApiToken(db, orgId, { scopes: ["admin"] });

    expect((await call(reader, "GET", "/v1/runs?project=scoped")).status).toBe(200);
    expect((await call(reader, "POST", "/v1/runs", { project: "scoped" })).status).toBe(403);
    expect((await call(runner, "POST", "/v1/projects", { slug: "made-by-runner" })).status).toBe(403);
    expect((await call(runner, "GET", "/v1/secrets?project=scoped")).status).toBe(403);
    expect((await call(admin, "GET", "/v1/secrets?project=scoped")).status).toBe(200);

    // an expired token is refused with its own code
    await db.update(apiTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiTokens.hash, hashToken(runner)));
    const expired = await call(runner, "GET", "/v1/runs?project=scoped");
    expect(expired.status).toBe(401);
    expect(((await expired.json()) as any).error.code).toBe("token_expired");

    // new tokens expire in 90 days unless asked otherwise
    const row = await db.query.apiTokens.findFirst({ where: eq(apiTokens.hash, hashToken(reader)) });
    expect(Math.round((row!.expiresAt!.getTime() - Date.now()) / 86_400_000)).toBe(90);
    expect(scopeFor("GET", "/v1/runs")).toBe("read");
    expect(scopeFor("DELETE", "/v1/secrets/X")).toBe("admin");
    expect(scopeFor("POST", "/v1/runs/run_1/cancel")).toBe("run");
  });
});
