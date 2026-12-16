/** Dependency-free helpers shared by the CLI and the GitHub Action. */

export function exitFor(failOn: string, conclusion: string | null, anyFailure: boolean) {
  if (failOn === "never") return 0;
  if (failOn === "any-failure") return anyFailure || conclusion === "failure" ? 1 : 0;
  return conclusion === "failure" ? 1 : 0;
}

export async function waitForRun(c: { call: (m: string, p: string) => Promise<any> }, id: string, timeoutMinutes: number, io: { err: (s: string) => void; sleep?: (ms: number) => Promise<void> }) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  const sleep = io.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let stage = "";
  for (let delay = 2000; ; delay = Math.min(delay * 1.5, 15_000)) {
    const data = await c.call("GET", `/v1/runs/${id}`);
    if (data.stage && data.stage !== stage) io.err(`  ${(stage = data.stage)}…`);
    if (["completed", "failed", "cancelled"].includes(data.status)) return data;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${data.status} after ${timeoutMinutes} minutes`);
    await sleep(delay);
  }
}

export function formatRun(run: any, findings: any[], url: string) {
  const lines = [`${run.title ?? `Silmas run ${run.id}`}`, `conclusion: ${run.conclusion ?? run.status}`];
  if (run.error) lines.push(`error: ${run.error}`);
  if (run.tasks?.run != null) lines.push(`tasks: ${run.tasks.run} run, ${run.tasks.reused ?? 0} reused from baseline`);
  for (const f of findings) {
    const p = f.passage ?? {};
    const where = p.filePath ? `${p.filePath}${p.line ? `:${p.line}` : ""}${p.headingPath?.length ? ` > ${p.headingPath.join(" > ")}` : ""}` : "";
    lines.push(`\n[${f.number ?? f.id}] ${f.gating ? "GATING " : ""}${(f.class ?? "").replace(/_/g, " ")}${f.operation ? ` in ${f.operation}` : ""}`);
    if (where) lines.push(`  ${where}`);
    if (p.quote) lines.push(`  "${p.quote}"`);
    if (f.why) lines.push(`  ${f.why}`);
    if (f.fix) lines.push(`  fix: ${f.fix}`);
  }
  lines.push(`\n${url}`);
  return lines.join("\n");
}
