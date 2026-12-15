import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFECTS_DIR, GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import { main, type CliIo } from "../src";

function io(cwd: string, extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: {}, cwd, sleep: async () => {}, ...extra } as CliIo };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

describe("phase 8: silmas CLI", () => {
  it("init writes a config that validate then checks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "silmas-init-"));
    const t = io(dir);
    expect(await main(["init"], t.io)).toBe(0);
    expect(existsSync(join(dir, ".silmas/silmas.yaml"))).toBe(true);
    expect(await main(["init"], io(dir).io)).toBe(2);
  });

  it("validate passes the golden project and catches unknown operations", async () => {
    const root = await materializeGolden();
    const ok = io(root);
    expect(await main(["validate"], ok.io)).toBe(0);
    expect(ok.out.join("\n")).toMatch(/20 tasks/);
    await writeFile(join(root, ".silmas/tasks/bad.yaml"), "id: bad\ntitle: bad\nprompt: x\nexpect:\n  steps:\n    - operation: noSuchOp\n");
    const bad = io(root);
    expect(await main(["validate"], bad.io)).toBe(2);
    expect(bad.out.join("\n")).toMatch(/unknown operation noSuchOp/);
  });

  it("tasks suggest proposes drafts for uncovered operations", async () => {
    const root = await materializeGolden();
    const covered = new Set<string>();
    for (const f of await readdir(join(root, ".silmas/tasks"))) {
      const text = await readFile(join(root, ".silmas/tasks", f), "utf8");
      for (const m of text.matchAll(/operation: (\w+)/g)) covered.add(m[1]!);
    }
    const t = io(root);
    expect(await main(["tasks", "suggest", "--write", "--limit", "3"], t.io)).toBe(0);
    const msg = t.out.join("\n");
    if (/every operation is covered/.test(msg)) return;
    const files = await readdir(join(root, ".silmas/tasks/suggested"));
    expect(files.length).toBeGreaterThan(0);
  });

  it("run --local --base gates a docs regression and exits 1", async () => {
    const root = await materializeGolden();
    git(root, "init", "-q");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    await cp(join(DEFECTS_DIR, "outdated-endpoint", "overlay"), root, { recursive: true });
    const t = io(root);
    const code = await main(["run", "--local", "--base", "HEAD", "--offline", "--repeats", "2", "--base-repeats", "3", "--quiet"], t.io);
    const out = t.out.join("\n");
    expect(code, out + t.err.join("\n")).toBe(1);
    expect(out).toMatch(/refund/i);
    expect(out).toMatch(/docs\/guides\/refunds\.md/);
  }, 120_000);

  it("run --local without keys explains --offline", async () => {
    const t = io(GOLDEN_ROOT);
    expect(await main(["run", "--local", "--repeats", "1"], t.io)).toBe(3);
    expect(t.err.join("\n")).toMatch(/--offline/);
  });

  it("remote run polls the API and maps the conclusion to an exit code", async () => {
    const calls: string[] = [];
    let polls = 0;
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${new URL(url).pathname}`);
      const p = new URL(url).pathname;
      if (init.method === "POST") return Response.json({ id: "run_1", status: "queued" }, { status: 202 });
      if (p.endsWith("/findings")) return Response.json({ data: [{ id: "fnd_1", number: "F-0001", class: "CONTRACT_VIOLATION", gating: true, operation: "refundCharge", passage: { filePath: "docs/guides/refunds.md", headingPath: ["Refunds"], quote: "POST /v1/charges/{id}/refund" } }] });
      polls++;
      return Response.json(polls < 3 ? { id: "run_1", status: "running", stage: "trials" } : { id: "run_1", status: "completed", conclusion: "failure", title: "1 regression", counts: { failed: 3 } });
    }) as unknown as typeof fetch;
    const t = io("/", { env: { SILMAS_TOKEN: "slm_x", SILMAS_API_URL: "https://silmas.test" }, fetchFn });
    expect(await main(["run", "--project", "prj_1", "--ref", "abc"], t.io)).toBe(1);
    expect(calls[0]).toBe("POST /v1/runs");
    expect(t.out.join("\n")).toMatch(/F-0001\] GATING CONTRACT VIOLATION in refundCharge/);
    expect(t.out.join("\n")).toMatch(/docs\/guides\/refunds.md > Refunds/);
    const never = io("/", { env: { SILMAS_TOKEN: "slm_x", SILMAS_API_URL: "https://silmas.test" }, fetchFn });
    polls = 10;
    expect(await main(["run", "--project", "prj_1", "--ref", "abc", "--fail-on", "never"], never.io)).toBe(0);
  });
});
