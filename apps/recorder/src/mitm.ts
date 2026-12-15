import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";

const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;

/**
 * Per-run certificate authority for Code-mode HTTPS interception (spec 6.4). Generated programs
 * trust it through NODE_EXTRA_CA_CERTS; the key never leaves the recorder process. Leaf certificates
 * are minted on first CONNECT to a host and cached. Uses the openssl CLI (no extra dependencies).
 */
export class MitmCa {
  readonly dir: string;
  readonly caPem: string;
  readonly caPath: string;
  private keyPath: string;
  private leaves = new Map<string, SecureContext>();

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "silmas-ca-"));
    this.caPath = join(this.dir, "ca.pem");
    this.keyPath = join(this.dir, "ca.key");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", this.keyPath, "-out", this.caPath, "-days", "2",
      "-subj", "/CN=Silmas egress recorder (per-run)",
      "-addext", "basicConstraints=critical,CA:TRUE",
      "-addext", "keyUsage=critical,keyCertSign,cRLSign",
    ], { stdio: "pipe" });
    this.caPem = readFileSync(this.caPath, "utf8");
  }

  contextFor(host: string): SecureContext {
    if (!HOST_RE.test(host)) throw new Error(`refusing certificate for host ${JSON.stringify(host)}`);
    let ctx = this.leaves.get(host);
    if (!ctx) {
      const key = join(this.dir, `${host}.key`);
      const cert = join(this.dir, `${host}.pem`);
      const ext = join(this.dir, `${host}.ext`);
      const san = /^\d+\.\d+\.\d+\.\d+$/.test(host) ? `IP:${host}` : `DNS:${host}`;
      writeFileSync(ext, `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
      execFileSync("openssl", [
        "req", "-x509", "-CA", this.caPath, "-CAkey", this.keyPath,
        "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-keyout", key, "-out", cert, "-days", "2", "-subj", `/CN=${host}`,
        "-addext", `subjectAltName=${san}`, "-addext", "basicConstraints=CA:FALSE", "-addext", "extendedKeyUsage=serverAuth",
      ], { stdio: "pipe" });
      ctx = createSecureContext({ key: readFileSync(key), cert: readFileSync(cert) });
      this.leaves.set(host, ctx);
    }
    return ctx;
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
