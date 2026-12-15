import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { CapturedRequest } from "@silmas/core";
import type { Recorder } from "./recorder";
import type { MitmCa } from "./mitm";

interface Tunnel {
  host: string;
  port: number;
  trialId?: string;
}
const tunnels = new WeakMap<object, Tunnel>();

function trialFromProxyAuth(auth: string | string[] | undefined) {
  const m = typeof auth === "string" ? /^Basic\s+(.+)$/i.exec(auth) : null;
  return m ? decodeURIComponent(Buffer.from(m[1]!, "base64").toString("utf8").split(":")[0]!) : undefined;
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
}

function rawHeaders(req: IncomingMessage): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) out.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!]);
  return out;
}

/**
 * HTTP front of the recorder:
 * - /control/...           signed control API used by the orchestrator
 * - /t/:trial/:step/:scheme/:host/...   Plan-mode gateway route
 * - absolute-form proxy requests (http://host/path) with the trial ID as proxy credentials (Code mode)
 * - HTTPS CONNECT tunnels (Code mode), terminated with a per-run CA when `ca` is given
 */
export function createRecorderServer(recorder: Recorder, opts: { ca?: MitmCa } = {}): Server {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: string, type = "text/plain") => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    try {
      const rawUrl = req.url ?? "/";
      const method = (req.method ?? "GET").toUpperCase();
      const body = await readBody(req);

      if (rawUrl.startsWith("/control/")) {
        const path = rawUrl.slice("/control".length);
        if (!recorder.verifyControl(method, path, body, req.headers["x-silmas-signature"] as string | undefined))
          return send(401, "bad signature");
        const m = /^\/trials(?:\/([^/]+)(?:\/(exchanges|probes))?)?$/.exec(path);
        if (!m) return send(404, "not found");
        const id = m[1] && decodeURIComponent(m[1]);
        if (method === "POST" && !id) {
          recorder.register(JSON.parse(body));
          return send(201, "{}", "application/json");
        }
        if (method === "GET" && id && m[2] === "exchanges") return send(200, JSON.stringify(recorder.exchanges(id)), "application/json");
        if (method === "GET" && id && m[2] === "probes") return send(200, JSON.stringify(recorder.probes(id)), "application/json");
        if (method === "DELETE" && id) {
          recorder.release(id);
          return send(204, "");
        }
        return send(405, "method not allowed");
      }

      if (rawUrl === "/healthz") return send(200, "ok");

      let trialId: string | undefined;
      let step: number | undefined;
      let target: string;
      const gw = /^\/t\/([^/]+)\/(\d+)\/(https?)\/([^/]+)(\/.*)?$/.exec(rawUrl);
      if (gw) {
        trialId = decodeURIComponent(gw[1]!);
        step = Number(gw[2]);
        target = `${gw[3]}://${gw[4]}${gw[5] ?? "/"}`;
      } else if (tunnels.has(req.socket)) {
        const t = tunnels.get(req.socket)!;
        trialId = t.trialId;
        target = `https://${t.host}${t.port === 443 ? "" : `:${t.port}`}${rawUrl}`;
      } else if (/^https?:\/\//.test(rawUrl)) {
        trialId = trialFromProxyAuth(req.headers["proxy-authorization"]);
        target = rawUrl;
      } else return send(404, "not found");
      if (!trialId || !recorder.has(trialId)) return send(407, "proxy authentication required");

      const headers = rawHeaders(req).filter(([k]) => !/^(host|proxy-authorization|proxy-connection|connection|content-length)$/i.test(k));
      const capReq: CapturedRequest = { method, url: target, headers, body: body || null };
      const out = await recorder.handle(trialId, capReq, step);
      res.writeHead(out.status, Object.fromEntries(out.headers.filter(([k]) => !/^(content-length|content-encoding)$/i.test(k))));
      res.end(out.body ?? undefined);
    } catch (e) {
      send(500, `recorder error: ${e instanceof Error ? e.message : e}`);
    }
  });

  server.on("connect", (req, socket: Socket) => {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(req.url ?? "");
    const trialId = trialFromProxyAuth(req.headers["proxy-authorization"]);
    if (!m || !opts.ca) {
      socket.end("HTTP/1.1 501 Not Implemented\r\n\r\n");
      return;
    }
    if (!trialId || !recorder.has(trialId)) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="silmas"\r\n\r\n');
      return;
    }
    let secureContext;
    try {
      secureContext = opts.ca.contextFor(m[1]!);
    } catch {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const tls = new TLSSocket(socket, { isServer: true, secureContext });
    tunnels.set(tls, { host: m[1]!, port: Number(m[2]), trialId });
    tls.on("error", () => socket.destroy());
    server.emit("connection", tls);
  });
  return server;
}

export async function listen(server: Server, port = 0, host = "127.0.0.1") {
  await new Promise<void>((r) => server.listen(port, host, r));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}
