import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, type SecureContext } from "node:tls";
import type { KeyObject } from "node:crypto";
import { issueCert } from "./x509";

const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
const CA_CN = "Silmas egress recorder (per-run)";

/**
 * Per-run certificate authority for Code-mode HTTPS interception (spec 6.4). Generated programs
 * trust it through NODE_EXTRA_CA_CERTS; the key never leaves the recorder process. Leaf certificates
 * are minted on first CONNECT to a host and cached. Certificates are issued with Node's crypto, so
 * no openssl binary is needed.
 */
export class MitmCa {
  readonly dir: string;
  readonly caPem: string;
  readonly caPath: string;
  private key: KeyObject;
  private leaves = new Map<string, SecureContext>();

  constructor() {
    this.dir = mkdtempSync(join(tmpdir(), "silmas-ca-"));
    this.caPath = join(this.dir, "ca.pem");
    const ca = issueCert({ cn: CA_CN, ca: true, days: 2 });
    this.key = ca.key;
    this.caPem = ca.certPem;
    writeFileSync(this.caPath, this.caPem);
  }

  contextFor(host: string): SecureContext {
    if (!HOST_RE.test(host)) throw new Error(`refusing certificate for host ${JSON.stringify(host)}`);
    let ctx = this.leaves.get(host);
    if (!ctx) {
      const leaf = issueCert({ cn: host, ca: false, san: host, issuer: { cn: CA_CN, key: this.key }, days: 2 });
      ctx = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
      this.leaves.set(host, ctx);
    }
    return ctx;
  }

  dispose() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
