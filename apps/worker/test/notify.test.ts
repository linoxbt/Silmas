import { afterAll, describe, expect, it } from "vitest";
import { LocalKms, newId, sealSecret, verifyHmacSha256 } from "@silmas/core";
import { closeDb, eq, runs, seedProject, testDb, webhookAttempts, webhookEndpoints } from "@silmas/db";
import { deliverRunWebhooks } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

describe("outbound run webhooks", () => {
  it("signs the body with HMAC-SHA256, retries failures and records each attempt", async () => {
    const { orgId, project } = await seedProject(db);
    const kms = new LocalKms("k");
    const sealed = await sealSecret(kms, "whsec_test_secret_value");
    const [ep] = await db.insert(webhookEndpoints).values({ id: newId("whk"), orgId, projectId: project.id, url: "https://hooks.example.com/x", secretCiphertext: sealed.ciphertext, dekWrapped: sealed.dekWrapped }).returning();
    const [run] = await db.insert(runs).values({ id: newId("run"), orgId, projectId: project.id, trigger: "api", kind: "pr", repeats: 5, status: "completed", conclusion: "failure", summary: { check: { title: "Documentation regression detected" } } }).returning();
    const seen: { sig: string; body: string }[] = [];
    let calls = 0;
    const fetchFn = (async (_url: string, init: RequestInit) => {
      calls++;
      seen.push({ sig: (init.headers as Record<string, string>)["x-silmas-signature"]!, body: init.body as string });
      return new Response(null, { status: calls === 1 ? 503 : 204 });
    }) as unknown as typeof fetch;
    const res = await deliverRunWebhooks(db, kms, run!, { fetchFn, backoffMs: 1 });
    expect(res).toEqual([{ endpointId: ep!.id, ok: true, attempts: 2, status: 204 }]);
    expect(verifyHmacSha256("whsec_test_secret_value", seen[1]!.body, seen[1]!.sig)).toBe(true);
    expect(JSON.parse(seen[1]!.body)).toMatchObject({ event: "run.completed", run: { id: run!.id, conclusion: "failure", title: "Documentation regression detected" } });
    const attempts = await db.select().from(webhookAttempts).where(eq(webhookAttempts.endpointId, ep!.id));
    expect(attempts.map((a) => a.statusCode).sort()).toEqual([204, 503]);
  });
});
