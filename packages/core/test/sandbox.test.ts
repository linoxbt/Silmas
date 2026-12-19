import { describe, expect, it } from "vitest";
import { looksLikeProductionKey, preflightSandbox } from "../src";

const answer = (status: number, body = "") => (async () => new Response(body, { status })) as unknown as typeof fetch;
const sb = { baseUrl: "https://sandbox.acme.dev/v1", credential: "sk_test_123" };

describe("sandbox safeguards (M8, M11)", () => {
  it("recognises production keys", () => {
    for (const k of ["sk_live_abc", "pk_live_x", "rk_live_1", "live_abc", "prod-key-1", "acme_live_9"]) expect(looksLikeProductionKey(k)).toBe(true);
    for (const k of ["sk_test_abc", "test_123", "sandbox-key", "delivery_key"]) expect(looksLikeProductionKey(k)).toBe(false);
  });

  it("refuses a live key before any request", async () => {
    let called = false;
    const f = (async () => ((called = true), new Response("ok"))) as unknown as typeof fetch;
    await expect(preflightSandbox({ ...sb, credential: "sk_live_x" }, "prj_1", { env: {}, fetchFn: f })).rejects.toThrow(/production/);
    expect(called).toBe(false);
  });

  it("locally only checks that the sandbox answers", async () => {
    await expect(preflightSandbox(sb, "prj_1", { env: {}, fetchFn: answer(404) })).resolves.toBeUndefined();
    const down = (async () => Promise.reject(new Error("ECONNREFUSED"))) as unknown as typeof fetch;
    await expect(preflightSandbox(sb, "prj_1", { env: {}, fetchFn: down })).rejects.toThrow(/did not answer: ECONNREFUSED/);
  });

  it("on the hosted service needs the project's proof file", async () => {
    const hosted = { SILMAS_HOSTED: "1" };
    await expect(preflightSandbox(sb, "prj_1", { env: hosted, fetchFn: answer(200, "silmas-project=prj_1\n") })).resolves.toBeUndefined();
    await expect(preflightSandbox(sb, "prj_1", { env: hosted, fetchFn: answer(200, "silmas-project=prj_2") })).rejects.toThrow(/does not contain silmas-project=prj_1/);
    await expect(preflightSandbox(sb, "prj_1", { env: hosted, fetchFn: answer(404) })).rejects.toThrow(/could not verify/);
  });
});
