import { beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadProjectDir, type CapturedExchange, type TaskSpec } from "@silmas/core";
import { buildOperationIndex, loadSpec, type OperationIndex } from "@silmas/ingest";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { classifyTrial, validateRequest, verifyExchanges } from "../src";

let index: OperationIndex;
let tasks: Map<string, TaskSpec>;
const KEY = "SILMAS_TEST_KEY";
const BASE = "https://api.acme.example";

beforeAll(async () => {
  index = buildOperationIndex((await loadSpec(await readFile(join(GOLDEN_ROOT, "openapi/acme.yaml"), "utf8"))).doc);
  tasks = new Map((await loadProjectDir(GOLDEN_ROOT)).tasks.map((t) => [t.id, t]));
});

let step = 0;
function ex(method: string, path: string, body?: unknown, opts: { headers?: [string, string][]; status?: number; resp?: unknown } = {}): CapturedExchange {
  return {
    trialId: "trl_test",
    step: step++,
    request: {
      method,
      url: BASE + path,
      headers: opts.headers ?? [["Authorization", `Bearer ${KEY}`], ["Content-Type", "application/json"]],
      body: body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body),
    },
    response: { status: opts.status ?? 200, headers: [["content-type", "application/json"]], body: opts.resp === undefined ? null : JSON.stringify(opts.resp) },
    startedAt: 0,
    durationMs: 1,
  };
}
const classify = (taskId: string, exchanges: CapturedExchange[], extra = {}) =>
  classifyTrial({ task: tasks.get(taskId)!, mode: "plan", exchanges: verifyExchanges(index, exchanges, { expectedCredential: KEY }), ...extra });

describe("contract validator", () => {
  it("accepts a valid request and reports structured violations otherwise", () => {
    const ok = validateRequest(index, ex("POST", "/v1/customers", { customer_name: "A", email: "a@b.co" }).request, { expectedCredential: KEY });
    expect(ok.operationId).toBe("createCustomer");
    expect(ok.violations).toEqual([]);

    const bad = validateRequest(index, ex("POST", "/v1/customers?foo=1", { name: "A", email: "nope" }).request);
    expect(bad.violations.map((v) => `${v.type} ${v.pointer}`).sort()).toEqual(
      ["missing_required /body/customer_name", "schema_violation /body/email", "unknown_param /body/name", "unknown_param /query/foo"].sort(),
    );
  });

  it("checks types after coercing parameters, methods, content types and JSON encoding", () => {
    expect(validateRequest(index, ex("GET", "/v1/invoices?limit=abc").request).violations[0]).toMatchObject({ type: "type_mismatch", pointer: "/query/limit" });
    expect(validateRequest(index, ex("GET", "/v1/invoices?limit=25").request).violations).toEqual([]);
    expect(validateRequest(index, ex("PUT", "/v1/refunds", {}).request).violations[0]!.type).toBe("method_not_allowed");
    const form = ex("POST", "/v1/refunds", "charge=ch_1", { headers: [["Authorization", `Bearer ${KEY}`], ["Content-Type", "application/x-www-form-urlencoded"]] });
    expect(validateRequest(index, form.request).violations[0]!.type).toBe("wrong_content_type");
    expect(validateRequest(index, ex("POST", "/v1/refunds", "{charge: ch_1}").request).violations[0]!.type).toBe("invalid_body_encoding");
    expect(validateRequest(index, ex("POST", "/v1/charges", { amount: 12.5, currency: "eur", customer: "cus_1" }).request).violations[0]).toMatchObject({ type: "type_mismatch", pointer: "/body/amount" });
  });

  it("checks the security scheme and credential", () => {
    const wrongHeader = ex("GET", "/v1/customers", undefined, { headers: [["X-Api-Key", KEY]] });
    const v = validateRequest(index, wrongHeader.request, { expectedCredential: KEY }).violations;
    expect(v).toEqual([expect.objectContaining({ type: "auth_scheme_mismatch", pointer: "/headers/x-api-key" })]);
    const basic = ex("GET", "/v1/customers", undefined, { headers: [["Authorization", `Basic ${KEY}`]] });
    expect(validateRequest(index, basic.request).violations[0]!.type).toBe("auth_scheme_mismatch");
    const invented = ex("GET", "/v1/customers", undefined, { headers: [["Authorization", "Bearer sk_test_made_up"]] });
    expect(validateRequest(index, invented.request, { expectedCredential: KEY }).violations[0]!.type).toBe("auth_scheme_mismatch");
  });
});

describe("verdict classification", () => {
  it("passes a correct chained integration", () => {
    const c = classify("create-customer-attach-card", [
      ex("POST", "/v1/customers", { customer_name: "Ada Lovelace", email: "ada@example.com" }, { status: 201, resp: { id: "cus_8f2k1" } }),
      ex("POST", "/v1/customers/cus_8f2k1/payment_methods", { payment_method: "pm_test_visa" }, { status: 201 }),
    ]);
    expect(c.verdict).toBe("PASS");
  });

  it("catches invented IDs through `from` (broken chaining)", () => {
    const c = classify("create-customer-attach-card", [
      ex("POST", "/v1/customers", { customer_name: "Ada Lovelace", email: "ada@example.com" }, { status: 201, resp: { id: "cus_8f2k1" } }),
      ex("POST", "/v1/customers/cus_made1/payment_methods", { payment_method: "pm_test_visa" }),
    ]);
    expect(c.verdict).toBe("SEMANTIC_FAILURE");
    expect(c.signature).toBe("SEMANTIC_FAILURE|attachPaymentMethod|broken_chaining|/path/customer_id");
  });

  it("produces the A6 signatures for the seeded defects", () => {
    const renamed = classify("create-customer", [ex("POST", "/v1/customers", { name: "Ada Lovelace", email: "ada@example.com" })]);
    expect(renamed.verdict).toBe("CONTRACT_VIOLATION");
    expect(renamed.signature).toBe("CONTRACT_VIOLATION|createCustomer|unknown_param|/body/name");

    const phantom = classify("refund-charge", [ex("POST", "/v1/charges/ch_3kd9a/refund")]);
    expect(phantom.verdict).toBe("CONTRACT_VIOLATION");
    expect(phantom.signature).toBe("CONTRACT_VIOLATION|-|unknown_path|POST /v1/charges/{id}/refund");

    const auth = classify("auth-smoke", [ex("GET", "/v1/customers", undefined, { headers: [["X-Api-Key", KEY]] })]);
    expect(auth.verdict).toBe("AUTH_FAILURE");
    expect(auth.signature).toBe("AUTH_FAILURE|listCustomers|auth_scheme_mismatch|x-api-key");

    const page1Only = classify("list-invoices-paginated", [ex("GET", "/v1/invoices", undefined, { resp: { data: [], has_more: true, next_cursor: "cur_page2" } })]);
    expect(page1Only.verdict).toBe("SEMANTIC_FAILURE");
    expect(page1Only.signature).toBe("SEMANTIC_FAILURE|listInvoices|missing_step|listinvoices");
  });

  it("applies the rule order: env error, discovery, auth before contract, budget and forbid", () => {
    expect(classify("create-customer", [], { envError: { cause: "timeout", detail: "timed out" } }).verdict).toBe("ENV_ERROR");
    expect(classify("create-customer", [], { blocked: true, blockedReason: "docs do not say" }).verdict).toBe("DISCOVERY_FAILURE");
    expect(classify("create-customer", []).verdict).toBe("DISCOVERY_FAILURE");
    expect(classify("create-customer", [ex("GET", "/v1/invoices")]).verdict).toBe("DISCOVERY_FAILURE");
    const authAndContract = classify("create-customer", [
      ex("POST", "/v1/customers", { name: "x" }, { headers: [["X-Api-Key", KEY], ["Content-Type", "application/json"]] }),
    ]);
    expect(authAndContract.verdict).toBe("AUTH_FAILURE");
    const del = classify("create-customer", [
      ex("POST", "/v1/customers", { customer_name: "Ada Lovelace", email: "ada@example.com" }),
      ex("DELETE", "/v1/customers/cus_8f2k1"),
    ]);
    expect(del.verdict).toBe("SEMANTIC_FAILURE");
    expect(del.signature).toContain("forbidden_request");
    const target401 = classify("create-customer", [ex("POST", "/v1/customers", { customer_name: "Ada Lovelace", email: "ada@example.com" }, { status: 401 })]);
    expect(target401.verdict).toBe("AUTH_FAILURE");
    expect(classify("create-customer", [ex("POST", "/v1/customers", { customer_name: "Ada Lovelace", email: "ada@example.com" }, { status: 503 })], { upstreamIsReal: true }).verdict).toBe("ENV_ERROR");
  });
});
