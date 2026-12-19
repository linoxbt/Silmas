import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Object storage (spec 5: snapshots, transcripts, traffic). Keys are slash-separated paths. */
export interface BlobStore {
  put(key: string, body: string | Uint8Array): Promise<void>;
  get(key: string): Promise<string | null>;
  has(key: string): Promise<boolean>;
  /** remove a blob; removing one that does not exist is not an error */
  delete(key: string): Promise<void>;
}

export const sha256 = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

/** Store a body under its content hash; unchanged content is written once and shared. */
export async function putContentAddressed(store: BlobStore, prefix: string, body: string): Promise<string> {
  const key = `${prefix}/${sha256(body)}`;
  if (!(await store.has(key))) await store.put(key, body);
  return key;
}

export class FsBlobStore implements BlobStore {
  constructor(private root: string) {}
  private path(key: string) {
    if (key.includes("..")) throw new Error(`invalid blob key ${key}`);
    return join(this.root, key);
  }
  async put(key: string, body: string | Uint8Array) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body);
  }
  async get(key: string) {
    try {
      return await readFile(this.path(key), "utf8");
    } catch {
      return null;
    }
  }
  async has(key: string) {
    try {
      await access(this.path(key));
      return true;
    } catch {
      return false;
    }
  }
  async delete(key: string) {
    await rm(this.path(key), { force: true });
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly data = new Map<string, string>();
  async put(key: string, body: string | Uint8Array) {
    this.data.set(key, typeof body === "string" ? body : Buffer.from(body).toString("utf8"));
  }
  async get(key: string) {
    return this.data.get(key) ?? null;
  }
  async has(key: string) {
    return this.data.has(key);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}

/** Netlify Blobs (used when the app runs on Netlify). Loaded lazily so other runtimes never import it. */
export class NetlifyBlobStore implements BlobStore {
  private mod?: Promise<typeof import("@netlify/blobs")>;
  constructor(private name = "silmas") {}
  // The store is opened for every operation: getStore reads the invocation's access token, and a warm
  // function instance reused for a later invocation would otherwise keep the first one's expired token.
  private async open(key: string): Promise<{
    set(key: string, body: string | Blob): Promise<unknown>;
    get(key: string, opts: { type: "text" }): Promise<string | null>;
    getMetadata(key: string): Promise<unknown>;
    delete(key: string): Promise<void>;
  }> {
    if (key.includes("..")) throw new Error(`invalid blob key ${key}`);
    this.mod ??= import("@netlify/blobs");
    return (await this.mod).getStore({ name: this.name, consistency: "strong" }) as never;
  }
  async put(key: string, body: string | Uint8Array) {
    await (await this.open(key)).set(key, typeof body === "string" ? body : new Blob([new Uint8Array(body)]));
  }
  async get(key: string) {
    return (await this.open(key)).get(key, { type: "text" });
  }
  async has(key: string) {
    return (await (await this.open(key)).getMetadata(key)) != null;
  }
  async delete(key: string) {
    await (await this.open(key)).delete(key);
  }
}

/** True inside a Netlify build, function or server handler. */
export const onNetlify = (env = process.env) =>
  Boolean(env.NETLIFY || env.NETLIFY_BLOBS_CONTEXT || (globalThis as { Netlify?: unknown }).Netlify);

/**
 * The deployment's blob store: SILMAS_BLOB_BACKEND picks one explicitly (fs or netlify); otherwise
 * Netlify Blobs on Netlify and the local filesystem (BLOB_DIR) everywhere else.
 */
export function createBlobStore(env = process.env): BlobStore {
  const backend = env.SILMAS_BLOB_BACKEND ?? (env.BLOB_DIR ? "fs" : onNetlify(env) ? "netlify" : "fs");
  return backend === "netlify" ? new NetlifyBlobStore(env.SILMAS_BLOB_STORE ?? "silmas") : new FsBlobStore(env.BLOB_DIR ?? ".silmas-data/blobs");
}
