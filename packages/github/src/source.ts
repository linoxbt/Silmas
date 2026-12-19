import { mkdtemp, mkdir, access, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import type { GitHubApp } from "./client";

/**
 * Check out a commit by downloading the repository tarball as the installation and extracting it to a
 * temporary directory (one directory per SHA, reused within the process).
 */
export class GitHubTarballSource {
  private dirs = new Map<string, Promise<string>>();
  private usedAt = new Map<string, number>();
  constructor(
    private app: GitHubApp,
    private root?: string,
    /** Temporary checkouts kept on disk; older ones are deleted so a warm worker's disk doesn't fill up. */
    private keep = 4,
  ) {}

  async checkout(installationId: number, repo: string, sha: string): Promise<string> {
    const key = `${repo}@${sha}`;
    this.usedAt.set(key, Date.now());
    if (!this.dirs.has(key)) {
      this.evict();
      this.dirs.set(
        key,
        (async () => {
          const base = this.root ?? (await mkdtemp(join(tmpdir(), "silmas-src-")));
          const dir = join(base, `${repo.replace("/", "__")}-${sha.slice(0, 12)}`);
          try {
            await access(join(dir, ".silmas-complete"));
            return dir;
          } catch {}
          await mkdir(dir, { recursive: true });
          const gh = await this.app.installation(installationId);
          const tgz = Buffer.from(await gh.tarball(repo, sha));
          if (tgz.length > MAX_TARBALL_BYTES)
            throw new Error(`${repo} is ${Math.round(tgz.length / 1e6)} MB compressed; Silmas checks out repositories up to ${MAX_TARBALL_BYTES / 1e6} MB`);
          await extract(tgz, dir);
          await writeFile(join(dir, ".silmas-complete"), "");
          return dir;
        })(),
      );
      // a failed checkout must not stay cached
      this.dirs.get(key)!.catch(() => this.dirs.delete(key));
    }
    return this.dirs.get(key)!;
  }

  /**
   * Drop the least recently used temporary checkouts over the limit. A checkout used in the last
   * half hour may still be read by a run in this process, so it is never deleted; the limit can be
   * exceeded briefly instead. Checkouts under a fixed root (SILMAS_CHECKOUT_DIR) are shared between
   * processes and left on disk.
   */
  private evict() {
    const busySince = Date.now() - 30 * 60_000;
    const idle = [...this.dirs.keys()].filter((k) => (this.usedAt.get(k) ?? 0) < busySince).sort((a, b) => this.usedAt.get(a)! - this.usedAt.get(b)!);
    while (this.dirs.size >= this.keep && idle.length) {
      const k = idle.shift()!;
      const dir = this.dirs.get(k)!;
      this.dirs.delete(k);
      this.usedAt.delete(k);
      if (!this.root) void dir.then((d) => rm(dirname(d), { recursive: true, force: true })).catch(() => {});
    }
  }
}

/**
 * Extract a gzipped tarball, dropping GitHub's top-level `owner-repo-sha/` directory. Done in Node,
 * not with the tar command, which serverless runtimes may not have. Handles ustar prefixes, pax and
 * GNU long names; skips links and anything that would land outside `dir`.
 */
const MAX_TARBALL_BYTES = Number(process.env.SILMAS_MAX_REPO_MB ?? 50) * 1e6;
/**
 * Unpacked size limit, so a small archive can't expand into gigabytes in memory or fill /tmp (512 MB
 * on Netlify functions).
 */
const MAX_UNPACKED_BYTES = Math.min(MAX_TARBALL_BYTES * 8, Number(process.env.SILMAS_MAX_UNPACKED_MB ?? 300) * 1e6);

export async function extract(tgz: Buffer, dir: string): Promise<void> {
  let buf: Buffer;
  try {
    buf = gunzipSync(tgz, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE")
      throw new Error(`the repository unpacks to more than ${MAX_UNPACKED_BYTES / 1e6} MB, which is over Silmas's limit`);
    throw e;
  }
  const root = resolve(dir);
  const text = (b: Buffer) => {
    const end = b.indexOf(0);
    return b.subarray(0, end === -1 ? b.length : end).toString("utf8");
  };
  let off = 0;
  let nextName: string | undefined;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(text(h.subarray(124, 136)).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "g") continue;
    if (type === "x") {
      const path = paxPath(body);
      if (path) nextName = path;
      continue;
    }
    if (type === "L") {
      nextName = text(body);
      continue;
    }
    const prefix = text(h.subarray(345, 500));
    const name = nextName ?? (prefix ? `${prefix}/${text(h.subarray(0, 100))}` : text(h.subarray(0, 100)));
    nextName = undefined;
    const rel = name.split("/").slice(1).join("/");
    if (!rel) continue;
    const target = resolve(root, rel);
    if (!target.startsWith(root + sep)) continue;
    if (type === "5") await mkdir(target, { recursive: true });
    else if (type === "0" || type === "7") {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, body);
    }
  }
}

/** The `path` record of a pax extended header ("<len> path=<value>\n" records). */
function paxPath(body: Buffer): string | undefined {
  let i = 0;
  while (i < body.length) {
    const space = body.indexOf(0x20, i);
    if (space === -1) break;
    const len = parseInt(body.subarray(i, space).toString("utf8"), 10);
    if (!len) break;
    const record = body.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (record.slice(0, eq) === "path") return record.slice(eq + 1);
    i += len;
  }
  return undefined;
}
