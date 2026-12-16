import { mkdtemp, mkdir, access, writeFile } from "node:fs/promises";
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
  constructor(
    private app: GitHubApp,
    private root?: string,
  ) {}

  async checkout(installationId: number, repo: string, sha: string): Promise<string> {
    const key = `${repo}@${sha}`;
    if (!this.dirs.has(key))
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
          await extract(tgz, dir);
          await writeFile(join(dir, ".silmas-complete"), "");
          return dir;
        })(),
      );
    return this.dirs.get(key)!;
  }
}

/**
 * Extract a gzipped tarball, dropping GitHub's top-level `owner-repo-sha/` directory. Done in Node,
 * not with the tar command, which serverless runtimes may not have. Handles ustar prefixes, pax and
 * GNU long names; skips links and anything that would land outside `dir`.
 */
export async function extract(tgz: Buffer, dir: string): Promise<void> {
  const buf = gunzipSync(tgz);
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
