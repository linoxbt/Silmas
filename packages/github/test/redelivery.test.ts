import { afterAll, describe, expect, it } from "vitest";
import { hmacSha256 } from "@silmas/core";
import { closeDb, eq, inboundDeliveries, testDb } from "@silmas/db";
import { handleGitHubWebhook } from "../src";

const db = testDb();
afterAll(() => closeDb(db));

describe("webhook deliveries that fail", () => {
  it("are kept as failed with the reason, and GitHub's redelivery runs them again", async () => {
    let fail = true;
    const app = {
      installation: async () => {
        if (fail) throw new Error("GitHub said 403: Resource not accessible by integration");
        return {};
      },
    } as never;
    const deps = { db, app, secret: "whsec", enqueueRun: async () => {} };
    const payload = { action: "opened", installation: { id: 424242 }, repository: { full_name: "acme/x", default_branch: "main" }, pull_request: { number: 1, head: { sha: "h" }, base: { sha: "b" } } };
    const raw = JSON.stringify(payload);
    const delivery = `redeliver-${Date.now().toString(36)}`;
    const headers = new Headers({ "x-github-event": "pull_request", "x-github-delivery": delivery, "x-hub-signature-256": hmacSha256("whsec", raw) });

    await expect(handleGitHubWebhook(deps, headers, raw)).rejects.toThrow(/403/);
    const row = await db.query.inboundDeliveries.findFirst({ where: eq(inboundDeliveries.deliveryId, delivery) });
    expect(row!.status).toBe("failed: GitHub said 403: Resource not accessible by integration");

    fail = false;
    expect((await handleGitHubWebhook(deps, headers, raw)).action).toBe("unknown_installation");
    expect((await handleGitHubWebhook(deps, headers, raw)).action).toBe("duplicate");
  });
});

describe("re-running the Silmas check", () => {
  it("ignores a check it did not create, even on a branch named after the default branch", async () => {
    let called = false;
    const app = { installation: async () => ((called = true), {}) } as never;
    const deps = { db, app, secret: "whsec", enqueueRun: async () => {} };
    // a fork PR: GitHub sends no pull_requests, and the fork's branch is called "main"
    const payload = {
      action: "rerequested",
      installation: { id: 424242 },
      repository: { full_name: "acme/x", default_branch: "main" },
      check_run: { name: "Silmas / agent integrations", head_sha: "f0rk", external_id: "run_doesnotexist", pull_requests: [], check_suite: { head_branch: "main" } },
    };
    const raw = JSON.stringify(payload);
    const headers = new Headers({ "x-github-event": "check_run", "x-github-delivery": `rerun-${Date.now().toString(36)}`, "x-hub-signature-256": hmacSha256("whsec", raw) });
    expect((await handleGitHubWebhook(deps, headers, raw)).action).toBe("ignored_unknown_check_run");
    expect(called).toBe(false);
  });
});
