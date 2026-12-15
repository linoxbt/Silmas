import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
import { loadProjectDir, suiteVersion, taskHash } from "../src";
import { GOLDEN_ROOT, listDefects, materializeGolden } from "@silmas/golden-api";

describe("golden fixture API", () => {
  it("has a valid config and 20 valid tasks", async () => {
    const p = await loadProjectDir(GOLDEN_ROOT);
    expect(p.config.project).toBe("acme-payments");
    expect(p.config.profiles.map((x) => x.id)).toEqual(["claude-plan", "gpt-plan"]);
    expect(p.tasks).toHaveLength(20);
    expect(new Set(p.tasks.map(taskHash)).size).toBe(20);
    expect(suiteVersion(p.tasks)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("has six seeded defects whose expected tasks exist", async () => {
    const p = await loadProjectDir(GOLDEN_ROOT);
    const ids = new Set(p.tasks.map((t) => t.id));
    expect(listDefects()).toHaveLength(6);
    for (const d of listDefects()) {
      const exp = parse(await readFile(join(GOLDEN_ROOT, "defects", d, "expected.yaml"), "utf8"));
      for (const t of exp.regressed_tasks) expect(ids.has(t), `${d}: ${t}`).toBe(true);
      const dir = await materializeGolden(d);
      const changed = await readFile(join(dir, exp.passage.file), "utf8");
      expect(changed).toContain(exp.passage.quote_contains);
    }
  });
});
