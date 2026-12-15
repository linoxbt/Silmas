import { spawn } from "node:child_process";
import { mkdtemp, mkdir, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
          await new Promise<void>((res, rej) => {
            const p = spawn("touch", [join(dir, ".silmas-complete")]);
            p.on("exit", (c) => (c === 0 ? res() : rej(new Error("touch failed"))));
          });
          return dir;
        })(),
      );
    return this.dirs.get(key)!;
  }
}

/** Extract a gzipped tarball, dropping GitHub's top-level `owner-repo-sha/` directory. */
export function extract(tgz: Buffer, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn("tar", ["-xzf", "-", "-C", dir, "--strip-components=1", "--no-same-owner"], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar failed: ${err.slice(0, 300)}`))));
    p.stdin.end(tgz);
  });
}
