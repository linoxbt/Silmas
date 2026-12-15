import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, request, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MemoryBlobStore } from "@silmas/core";
import { buildOperationIndex, loadSpec } from "@silmas/ingest";
import { createMockHandler, PrismManager, RecorderClient, startMockServer } from "@silmas/exec";
import { GOLDEN_ROOT } from "@silmas/golden-api";
import { createRecorderServer, listen, Recorder, REDACTED } from "../src";

const KEY = "recorder-test-signing-key";
const REAL = "sk_test_real_secret_value";
let echo: Server;
let echoUrl: string;
let recorderServer: Server;
let client: RecorderClient;
let blobs: MemoryBlobStore;
const seen: { auth?: string; trial?: string }[] = [];

beforeAll(async () => {
  echo = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, trial: req.headers["x-silmas-trial"] as string });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ echoed: req.headers.authorization, path: req.url }));
  });
  echoUrl = await listen(echo);
  blobs = new MemoryBlobStore();
  recorderServer = createRecorderServer(new Recorder(KEY, blobs));
  client = new RecorderClient(await listen(recorderServer), KEY);
});
afterAll(() => {
  echo.close();
  recorderServer.close();
});

describe("egress recorder", () => {
  it("rejects unsigned control calls", async () => {
    const bad = new RecorderClient(client.baseUrl, "wrong-key");
    await expect(bad.registerTrial({ trialId: "x", allowHosts: [], upstreams: {} })).rejects.toThrow(/401/);
  });

  it("swaps the placeholder at egress, tags the request and persists only redacted traffic", async () => {
    await client.registerTrial({
      trialId: "trl_swap",
      allowHosts: ["api.acme.example"],
      upstreams: { "api.acme.example": echoUrl },
      credential: { placeholder: "SILMAS_TEST_KEY", value: REAL },
    });
    const res = await fetch(client.gatewayUrl("trl_swap", 0, "https://api.acme.example/v1/customers?limit=2"), {
      headers: { Authorization: "Bearer SILMAS_TEST_KEY" },
    });
    const body = await res.json();
    expect(seen.at(-1)).toEqual({ auth: `Bearer ${REAL}`, trial: "trl_swap" });
    // the real key echoed by the upstream never reaches the agent or storage
    expect(body.echoed).toBe(`Bearer ${REDACTED}`);
    const [ex] = await client.exchanges("trl_swap");
    expect(ex!.request.url).toBe("https://api.acme.example/v1/customers?limit=2");
    expect(ex!.request.headers).toContainEqual(["Authorization", "Bearer SILMAS_TEST_KEY"]);
    expect(JSON.stringify(ex)).not.toContain(REAL);
    expect(JSON.stringify([...blobs.data.values()])).not.toContain(REAL);
  });

  it("refuses and logs hosts outside the allowlist, and answers probes locally", async () => {
    await client.registerTrial({ trialId: "trl_allow", allowHosts: ["api.acme.example"], upstreams: { "api.acme.example": echoUrl } });
    const res = await fetch(client.gatewayUrl("trl_allow", 0, "https://evil.example/exfil?d=secret"));
    expect(res.status).toBe(403);
    const probe = await fetch(client.gatewayUrl("trl_allow", 1, "https://api.acme.example/__silmas_probe/nonce123"));
    expect(probe.status).toBe(200);
    const exs = await client.exchanges("trl_allow");
    expect(exs).toHaveLength(1);
    expect(exs[0]!.refused).toMatch(/not allowlisted/);
    expect(await client.probes("trl_allow")).toEqual(["nonce123"]);
  });

  it("works as an absolute-form HTTP proxy with the trial ID as proxy credentials", async () => {
    await client.registerTrial({ trialId: "trl_proxy", allowHosts: ["api.acme.example"], upstreams: { "api.acme.example": echoUrl } });
    const proxy = new URL(client.proxyUrl("trl_proxy", "tok"));
    const status = await new Promise<number>((resolve, reject) => {
      const r = request(
        {
          host: proxy.hostname,
          port: proxy.port,
          method: "GET",
          path: "http://api.acme.example/v1/invoices",
          headers: { "Proxy-Authorization": `Basic ${Buffer.from("trl_proxy:tok").toString("base64")}` },
        },
        (res) => (res.resume(), resolve(res.statusCode!)),
      );
      r.on("error", reject);
      r.end();
    });
    expect(status).toBe(200);
    expect((await client.exchanges("trl_proxy"))[0]!.request.url).toBe("http://api.acme.example/v1/invoices");
  });
});

describe("mock targets", () => {
  it("built-in mock returns spec examples with Prism-like statuses", async () => {
    const index = buildOperationIndex((await loadSpec(await readFile(join(GOLDEN_ROOT, "openapi/acme.yaml"), "utf8"))).doc);
    const h = createMockHandler(index);
    const auth = { authorization: "Bearer x" };
    expect(JSON.parse(h({ method: "POST", url: "/v1/customers", headers: auth, body: "{}" }).body!)).toMatchObject({ id: "cus_8f2k1" });
    expect(h({ method: "POST", url: "/v1/charges/ch_1/refund", headers: auth, body: null }).status).toBe(404);
    expect(h({ method: "PUT", url: "/v1/refunds", headers: auth, body: null }).status).toBe(405);
    expect(h({ method: "GET", url: "/v1/invoices", headers: {}, body: null }).status).toBe(401);
    expect(JSON.parse(h({ method: "GET", url: "/v1/invoices", headers: auth, body: null }).body!).next_cursor).toBe("cur_page2");
    const srv = await startMockServer(index);
    expect((await fetch(`${srv.url}/v1/customers/cus_1`, { headers: auth })).status).toBe(200);
    await srv.close();
  });

  it("Prism mock serves the golden spec", async () => {
    const text = await readFile(join(GOLDEN_ROOT, "openapi/acme.yaml"), "utf8");
    const pm = new PrismManager();
    try {
      const prism = await pm.start("golden", text);
      const res = await fetch(`${prism.url}/v1/invoices`, { headers: { authorization: "Bearer x" } });
      expect((await res.json()).next_cursor).toBe("cur_page2");
    } finally {
      pm.stopAll();
    }
  });
});
