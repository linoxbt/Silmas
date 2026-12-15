import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAction } from "../src/main";

describe("phase 8: GitHub Action", () => {
  it("starts a PR run, writes outputs and the job summary, and fails on regression", async () => {
    const dir = await mkdtemp(join(tmpdir(), "silmas-action-"));
    const event = join(dir, "event.json");
    await writeFile(event, JSON.stringify({ pull_request: { head: { sha: "head1" }, base: { sha: "base1" } } }));
    const env = {
      INPUT_PROJECT: "prj_1",
      INPUT_TOKEN: "slm_secret",
      "INPUT_FAIL-ON": "regression",
      "INPUT_API-URL": "https://silmas.test",
      GITHUB_EVENT_PATH: event,
      GITHUB_SHA: "merge1",
      GITHUB_OUTPUT: join(dir, "out"),
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
    };
    let posted: any;
    const fetchFn = (async (url: string, init: RequestInit) => {
      expect((init.headers as any).authorization).toBe("Bearer slm_secret");
      if (init.method === "POST") {
        posted = JSON.parse(init.body as string);
        return Response.json({ data: { id: "run_9" } }, { status: 202 });
      }
      if (url.endsWith("/findings")) return Response.json({ data: [] });
      return Response.json({ data: { id: "run_9", status: "succeeded", conclusion: "failure", title: "Silmas: 2 regressions" } });
    }) as unknown as typeof fetch;
    const log: string[] = [];
    expect(await runAction({ env, fetchFn, sleep: async () => {}, log: (s) => log.push(s) })).toBe(1);
    expect(posted).toMatchObject({ project: "prj_1", ref: "head1", base_ref: "base1", mode: "pr" });
    expect(log).toContain("::add-mask::slm_secret");
    expect(await readFile(env.GITHUB_OUTPUT, "utf8")).toMatch(/run-id=run_9[\s\S]*conclusion=failure/);
    expect(await readFile(env.GITHUB_STEP_SUMMARY, "utf8")).toMatch(/Silmas: 2 regressions/);
  });

  it("rejects missing inputs", async () => {
    expect(await runAction({ env: {}, log: () => {} })).toBe(2);
  });
});
