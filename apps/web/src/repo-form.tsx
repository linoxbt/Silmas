"use client";

import { useActionState } from "react";
import { changeProjectRepo } from "@/server/actions";

/** Point a project at a repository the GitHub App can reach. */
export function RepoForm({ projectId, current, repos }: { projectId: string; current: string | null; repos: string[] }) {
  const [state, action, pending] = useActionState(changeProjectRepo, undefined);
  return (
    <form action={action} className="secret-form">
      <input type="hidden" name="project" value={projectId} />
      {repos.length ? (
        <select name="repo" defaultValue={repos[0]} required>
          {repos.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      ) : (
        <input name="repo" placeholder="owner/name" defaultValue={current ?? ""} required />
      )}
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "Saving…" : "Use this repository"}
      </button>
      {state?.error && <span className="error">{state.error}</span>}
    </form>
  );
}
