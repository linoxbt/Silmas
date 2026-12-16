import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtempSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hmacSha256, MemoryBlobStore } from "@silmas/core";
import { closeDb, eq, inboundDeliveries, runs, testDb } from "@silmas/db";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import { appJwt, GitHubApp, globToRegExp, handleGitHubWebhook, matchesAny } from "@silmas/github";
import { createStageHandlers, executeRun, githubSource, reportToGitHub } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

function tarballOf(dir: string) {
  const stage = mkdtempSync(join(tmpdir(), "gh-tar-"));
  cpSync(dir, join(stage, "acme-golden-abc123"), { recursive: true });
  return execFileSync("tar", ["-czf", "-", "-C", stage, "acme-golden-abc123"]);
}

const INST = 100_000 + Math.floor(Math.random() * 1e9);

describe("phase 8: GitHub App", () => {
  it("globs match trigger paths", () => {
    expect(matchesAny("docs/guides/customers.md", ["docs/**"])).toBe(true);
    expect(matchesAny("src/index.ts", ["docs/**", "openapi/**"])).toBe(false);
    expect(globToRegExp("**/*.md").test("a/b/c.md")).toBe(true);
    expect(globToRegExp("*.md").test("a/c.md")).toBe(false);
  });

  it("app JWTs are RS256 and verify with the app's public key", () => {
    const jwt = appJwt("12345", privateKey, 1_765_800_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toMatchObject({ iss: "12345", iat: 1_765_799_940, exp: 1_765_800_480 });
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url"))).toBe(true);
  });

  it("a signed pull_request webhook starts a run, and the run completes the check run with annotations", async () => {
    const head = await materializeGolden("renamed-field-in-prose");
    const tarballs: Record<string, Buffer> = { headsha1: tarballOf(head), basesha1: tarballOf(GOLDEN_ROOT) };
    const calls: { method: string; path: string; body?: any }[] = [];
    const fetchFn = (async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ method, path: u.pathname, body });
      const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (u.pathname === `/app/installations/${INST}/access_tokens`) return ok({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }, 201);
      if (u.pathname.startsWith("/repos/acme/golden/contents/")) {
        const p = decodeURIComponent(u.pathname.replace("/repos/acme/golden/contents/", ""));
        return new Response(new Uint8Array(readFileSync(join(head, p))), { headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } });
      }
      if (u.pathname === "/repos/acme/golden/pulls/9/files") return ok([{ filename: "docs/guides/customers.md", status: "modified" }]);
      if (u.pathname === "/repos/acme/golden/check-runs" && method === "POST") return ok({ id: 555 }, 201);
      if (u.pathname === "/repos/acme/golden/check-runs/555") return ok({ id: 555 });
      const tb = /^\/repos\/acme\/golden\/tarball\/(\w+)$/.exec(u.pathname);
      if (tb) return new Response(new Uint8Array(tarballs[tb[1]!]!), { headers: { "content-type": "application/x-gzip" } });
      return ok({ message: "not found" }, 404);
    }) as unknown as typeof fetch;
    const app = new GitHubApp({ appId: "1", privateKey, fetchFn });
    const queued: string[] = [];
    const deps = { db, app, secret: "whsec", enqueueRun: async (id: string) => void queued.push(id) };
    const send = (event: string, payload: unknown, delivery: string, secret = "whsec") => {
      const raw = JSON.stringify(payload);
      return handleGitHubWebhook(deps, new Headers({ "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": hmacSha256(secret, raw) }), raw);
    };

    const tag = Date.now().toString(36);
    expect((await send("ping", {}, `d0-${tag}`, "wrong")).status).toBe(401);
    expect((await send("installation", { action: "created", installation: { id: INST, account: { login: "acme" } }, repositories: [{ full_name: "acme/golden" }] }, `d1-${tag}`)).action).toBe("installed");

    const pr = {
      action: "opened",
      installation: { id: INST },
      repository: { full_name: "acme/golden", default_branch: "main" },
      pull_request: { number: 9, head: { sha: "headsha1" }, base: { sha: "basesha1" } },
    };
    const started = await send("pull_request", pr, `d2-${tag}`);
    expect(started).toMatchObject({ status: 202, action: "run_started" });
    expect((await send("pull_request", pr, `d2-${tag}`)).action).toBe("duplicate");
    expect(queued).toEqual([started.runId]);
    expect(calls.find((c) => c.path.endsWith("/check-runs") && c.method === "POST")!.body).toMatchObject({ name: "Silmas / agent integrations", head_sha: "headsha1", status: "in_progress" });
    expect((await db.query.inboundDeliveries.findFirst({ where: eq(inboundDeliveries.deliveryId, `d2-${tag}`) }))!.status).toBe("run_started");

    // the worker runs it, checking out head and base from tarballs, and reports back
    const run = (await db.query.runs.findFirst({ where: eq(runs.id, started.runId!) }))!;
    expect(run).toMatchObject({ kind: "pr", repeats: 5, prNumber: 9, githubCheckRunId: 555 });
    await db.update(runs).set({ repeats: 2 }).where(eq(runs.id, run.id));
    const handlers = createStageHandlers({
      source: githubSource(app),
      modelOverride: { "claude-plan": "reference/alpha", "gpt-plan": "reference/beta" },
      onReport: async (r, report) => void (await reportToGitHub(app, db, r, report, "https://app.silmas.test")),
    });
    const done = await executeRun(run.id, { db, blobs: new MemoryBlobStore() }, handlers);
    expect(done.conclusion).toBe("failure");

    const patch = calls.find((c) => c.method === "PATCH" && c.path === "/repos/acme/golden/check-runs/555")!;
    expect(patch.body).toMatchObject({ status: "completed", conclusion: "failure", details_url: `https://app.silmas.test/runs/${run.id}` });
    expect(patch.body.output.title).toBe("Documentation regression detected");
    expect(patch.body.output.summary).toContain("create-customer");
    expect(patch.body.output.annotations[0]).toMatchObject({ path: "docs/guides/customers.md", annotation_level: "failure" });
    expect(calls.filter((c) => c.path.includes("/tarball/")).map((c) => c.path.split("/").at(-1)).sort()).toEqual(["basesha1", "headsha1"]);
  }, 240_000);
});
