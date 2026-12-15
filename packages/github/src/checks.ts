import type { InstallationClient } from "./client";

export const CHECK_RUN_NAME = "Silmas / agent integrations";

export interface CompletedCheck {
  conclusion: "success" | "failure" | "neutral";
  title: string;
  summary: string;
  text: string;
  annotations: {
    path: string;
    start_line: number;
    end_line: number;
    annotation_level: "notice" | "warning" | "failure";
    title?: string;
    message: string;
    raw_details?: string;
  }[];
}

/**
 * Complete a check run (spec 7.1): conclusion, summary and detail text, and line annotations. GitHub
 * accepts at most 50 annotations per request; further batches go in additional updates, which append.
 */
export async function completeCheckRun(gh: InstallationClient, repo: string, checkRunId: number, c: CompletedCheck, detailsUrl?: string) {
  const batches: CompletedCheck["annotations"][] = [];
  for (let i = 0; i < c.annotations.length; i += 50) batches.push(c.annotations.slice(i, i + 50));
  const output = (annotations: CompletedCheck["annotations"]) => ({ title: c.title, summary: c.summary, text: c.text, annotations });
  await gh.updateCheckRun(repo, checkRunId, {
    status: "completed",
    conclusion: c.conclusion,
    completed_at: new Date().toISOString(),
    ...(detailsUrl ? { details_url: detailsUrl } : {}),
    output: output(batches[0] ?? []),
  });
  for (const b of batches.slice(1)) await gh.updateCheckRun(repo, checkRunId, { output: output(b) });
  return batches.length;
}

/**
 * A review comment with a GitHub suggestion block replacing the quoted line (spec 6.6). Only built when
 * the fix is a drop-in replacement for the passage (it reads as prose, not as an instruction).
 */
export function suggestionComment(f: { id: string; quote: string; fix: string; why: string; lineText: string }) {
  const replacement = f.lineText.includes(f.quote) ? f.lineText.replace(f.quote, f.fix) : f.fix;
  return [
    `**Silmas ${f.id}**: ${f.why}`,
    "",
    "```suggestion",
    replacement,
    "```",
    "",
    "_Suggested by Silmas from agent trials; review before committing._",
  ].join("\n");
}
