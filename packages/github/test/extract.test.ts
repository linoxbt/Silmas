import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extract } from "../src/source";

const long = "docs/" + "a-very-long-directory-name/".repeat(5) + "guide.md";

async function tarball(format: string) {
  const src = await mkdtemp(join(tmpdir(), "silmas-tar-src-"));
  const top = join(src, "acme-api-0123abc");
  await mkdir(join(top, ".silmas"), { recursive: true });
  await writeFile(join(top, ".silmas", "silmas.yaml"), "version: 1\n");
  await mkdir(join(top, long, ".."), { recursive: true });
  await writeFile(join(top, long), "# Guide\n");
  return execFileSync("tar", ["-czf", "-", `--format=${format}`, "-C", src, "acme-api-0123abc"]);
}

describe("tarball extraction in Node", () => {
  for (const format of ["pax", "gnu", "ustar"]) {
    it(`unpacks a ${format} tarball without its top-level folder, long paths included`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "silmas-tar-out-"));
      await extract(await tarball(format), dir);
      expect(await readFile(join(dir, ".silmas", "silmas.yaml"), "utf8")).toBe("version: 1\n");
      expect(await readFile(join(dir, long), "utf8")).toBe("# Guide\n");
    });
  }
});
