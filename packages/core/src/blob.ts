import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Object storage (spec 5: snapshots, transcripts, traffic). Keys are slash-separated paths. */
export interface BlobStore {
  put(key: string, body: string | Uint8Array): Promise<void>;
  get(key: string): Promise<string | null>;
  has(key: string): Promise<boolean>;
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
}
