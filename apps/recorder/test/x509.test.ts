import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { request } from "node:https";
import { createServer } from "node:https";
import { afterAll, describe, expect, it } from "vitest";
import { MitmCa } from "../src/mitm";

const ca = new MitmCa();
afterAll(() => ca.dispose());

describe("recorder certificates issued without openssl", () => {
  it("the CA is a valid self-signed CA certificate", () => {
    const c = new X509Certificate(ca.caPem);
    expect(c.ca).toBe(true);
    expect(c.verify(c.publicKey)).toBe(true);
  });

  it("a TLS client that trusts the CA accepts a leaf it minted", async () => {
    const server = createServer({ SNICallback: (host, cb) => cb(null, ca.contextFor(host)) }, (_req, res) => res.end("ok"));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const body = await new Promise<string>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, servername: "api.acme.test", headers: { host: "api.acme.test" }, ca: ca.caPem, path: "/" }, (res) => {
        let s = "";
        res.on("data", (d) => (s += d)).on("end", () => resolve(s));
      });
      req.on("error", reject).end();
    });
    server.close();
    expect(body).toBe("ok");
  });
});
