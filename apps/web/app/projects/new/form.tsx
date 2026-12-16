"use client";

import { useActionState, useState } from "react";
import { createProject, type ProjectFormState } from "@/server/actions";

const toSlug = (repo: string) =>
  (repo.split("/").pop() ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);

export function NewProjectForm({ repos, limited }: { repos: { name: string; taken: boolean }[]; limited: boolean }) {
  const [state, action, pending] = useActionState<ProjectFormState | undefined, FormData>(createProject, undefined);
  const firstFree = repos.find((r) => !r.taken)?.name ?? "";
  const [repo, setRepo] = useState(firstFree);
  const [slug, setSlug] = useState(toSlug(firstFree));
  const [slugEdited, setSlugEdited] = useState(false);
  const [typed, setTyped] = useState(repos.length === 0);
  const [filter, setFilter] = useState("");
  const shown = filter ? repos.filter((r) => r.name.toLowerCase().includes(filter.trim().toLowerCase())) : repos;

  const pickRepo = (r: string) => {
    setRepo(r);
    if (!slugEdited) setSlug(toSlug(r));
  };
  const err = (f: ProjectFormState["field"]) => (state?.field === f ? state?.error : undefined);

  if (limited) return <p className="notice error">This sign-in is limited to one project and cannot create others.</p>;

  return (
    <form action={action} className="project-form panel" noValidate>
      <fieldset>
        <legend>Repository</legend>
        {repos.length > 0 && !typed ? (
          <div className="repo-picker">
            {repos.length > 6 && (
              <input
                type="search"
                className="field repo-filter"
                placeholder={`Search ${repos.length} repositories`}
                aria-label="Search repositories"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            )}
            {repo && !shown.some((r) => r.name === repo) && <input type="hidden" name="repo" value={repo} />}
            <div className="repo-list" role="radiogroup" aria-label="Repository">
            {shown.length === 0 && <p className="repo-none">No repository matches “{filter}”.</p>}
            {shown.map((r) => (
              <label key={r.name} className={repo === r.name ? "repo selected" : "repo"}>
                <input type="radio" name="repo" value={r.name} checked={repo === r.name} onChange={() => pickRepo(r.name)} />
                <span className="mono">{r.name}</span>
                {r.taken && <span className="repo-note">has a project</span>}
              </label>
            ))}
            </div>
            <button type="button" className="link-quiet" onClick={() => setTyped(true)}>
              Type a repository instead
            </button>
          </div>
        ) : (
          <>
            <input
              name="repo"
              className="field"
              placeholder="owner/name"
              autoComplete="off"
              spellCheck={false}
              value={repo}
              aria-invalid={!!err("repo")}
              onChange={(e) => pickRepo(e.target.value.trim())}
            />
            {repos.length > 0 && (
              <button type="button" className="link-quiet" onClick={() => setTyped(false)}>
                Pick from installed repositories
              </button>
            )}
          </>
        )}
        {err("repo") && <p className="field-error">{err("repo")}</p>}
      </fieldset>

      <label>
        <span>Project name</span>
        <input
          name="slug"
          className="field"
          required
          autoComplete="off"
          spellCheck={false}
          value={slug}
          aria-invalid={!!err("slug")}
          onChange={(e) => {
            setSlug(e.target.value.toLowerCase());
            setSlugEdited(true);
          }}
        />
        <small>Lowercase letters, digits and dashes. It appears in URLs and the CLI.</small>
        {err("slug") && <p className="field-error">{err("slug")}</p>}
      </label>

      <div className="form-row">
        <label>
          <span>Default branch</span>
          <input name="branch" className="field" defaultValue="main" spellCheck={false} aria-invalid={!!err("branch")} />
          {err("branch") && <p className="field-error">{err("branch")}</p>}
        </label>
        <label>
          <span>Config file</span>
          <input name="config" className="field" defaultValue=".silmas/silmas.yaml" spellCheck={false} aria-invalid={!!err("config")} />
          {err("config") && <p className="field-error">{err("config")}</p>}
        </label>
      </div>

      <label className="check">
        <input type="checkbox" name="run" defaultChecked disabled={!repo} />
        <span>Run Silmas on the default branch now, to record the baseline</span>
      </label>

      {state?.error && !state.field && <p className="field-error">{state.error}</p>}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={pending || !slug}>
          {pending ? "Creating…" : "Create project"}
        </button>
      </div>
    </form>
  );
}
