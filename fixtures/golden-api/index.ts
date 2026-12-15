import { fileURLToPath } from "node:url";
import { readdirSync } from "node:fs";
import { join } from "node:path";

export const GOLDEN_ROOT = fileURLToPath(new URL(".", import.meta.url));
export const DEFECTS_DIR = join(GOLDEN_ROOT, "defects");
export const listDefects = () => readdirSync(DEFECTS_DIR).sort();

import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";

/** Copy the golden API to a temp dir, optionally with one seeded defect applied. */
export async function materializeGolden(defect?: string): Promise<string> {
  const dest = await mkdtemp(join(tmpdir(), `golden-${defect ?? "clean"}-`));
  for (const part of ["openapi", "docs", ".silmas"]) {
    await cp(join(GOLDEN_ROOT, part), join(dest, part), { recursive: true });
  }
  if (defect) await cp(join(DEFECTS_DIR, defect, "overlay"), dest, { recursive: true });
  return dest;
}
