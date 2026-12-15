import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as any).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

export function prismBinary(): string | undefined {
  if (process.env.PRISM_BIN) return process.env.PRISM_BIN;
  try {
    const req = createRequire(import.meta.url);
    return join(dirname(req.resolve("@stoplight/prism-cli/package.json")), "dist", "index.js");
  } catch {
    return undefined;
  }
}

export interface PrismInstance {
  url: string;
  mode: "mock" | "proxy";
  stop: () => void;
}

/**
 * Manage Prism processes (spec 6.4): `prism mock spec.yaml` per snapshot, or
 * `prism proxy spec.yaml <upstream> --errors` for customer sandbox targets. One process per spec hash.
 */
export class PrismManager {
  private running = new Map<string, { proc: ChildProcess; inst: Promise<PrismInstance> }>();

  async start(specHash: string, specText: string, opts: { upstream?: string } = {}): Promise<PrismInstance> {
    const key = `${specHash}:${opts.upstream ?? "mock"}`;
    const existing = this.running.get(key);
    if (existing) return existing.inst;
    const bin = prismBinary();
    if (!bin) throw new Error("Prism is not installed (@stoplight/prism-cli)");
    const dir = await mkdtemp(join(tmpdir(), "prism-"));
    const specPath = join(dir, "spec.yaml");
    await writeFile(specPath, specText);
    const port = await freePort();
    const args = opts.upstream
      ? [bin, "proxy", specPath, opts.upstream, "--errors", "-p", String(port), "-h", "127.0.0.1"]
      : [bin, "mock", specPath, "-p", String(port), "-h", "127.0.0.1"];
    const proc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const inst = new Promise<PrismInstance>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Prism did not start within 60s")), 60_000);
      const onData = (b: Buffer) => {
        if (/Prism is listening|listening on/i.test(b.toString())) {
          clearTimeout(timer);
          resolve({ url: `http://127.0.0.1:${port}`, mode: opts.upstream ? "proxy" : "mock", stop: () => proc.kill() });
        }
      };
      proc.stdout!.on("data", onData);
      proc.stderr!.on("data", onData);
      proc.on("exit", (code) => {
        clearTimeout(timer);
        this.running.delete(key);
        reject(new Error(`Prism exited with ${code}`));
      });
    });
    this.running.set(key, { proc, inst });
    inst.catch(() => this.running.delete(key));
    return inst;
  }

  stopAll() {
    for (const { proc } of this.running.values()) proc.kill();
    this.running.clear();
  }
}
