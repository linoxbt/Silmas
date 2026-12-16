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
