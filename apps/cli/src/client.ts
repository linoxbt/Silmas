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
    const { data } = await c.call("GET", `/v1/runs/${id}`);
    if (data.stage && data.stage !== stage) io.err(`  ${(stage = data.stage)}…`);
    if (["completed", "failed", "cancelled"].includes(data.status)) return data;
    if (Date.now() > deadline) throw new Error(`run ${id} still ${data.status} after ${timeoutMinutes} minutes`);
    await sleep(delay);
  }
}

export function formatRun(run: any, findings: any[], url: string) {
  const lines = [`${run.title ?? `Silmas run ${run.id}`}`, `conclusion: ${run.conclusion ?? run.status}`];
  if (run.tasks?.run != null) lines.push(`tasks: ${run.tasks.run} run, ${run.tasks.reused ?? 0} reused from baseline`);
  for (const f of findings) lines.push(`\n[${f.id}] ${f.title ?? f.kind}`, `  ${f.file ?? ""}${f.heading ? ` > ${f.heading}` : ""}`, f.quote ? `  "${f.quote}"` : "", f.explanation ? `  ${f.explanation}` : "");
  lines.push(`\n${url}`);
  return lines.filter((l) => l !== "").join("\n");
}
