"use client";

import { useActionState } from "react";
import { createToken } from "@/server/actions";

export function TokenForm({ projects }: { projects: { id: string; slug: string }[] }) {
  const [state, action, pending] = useActionState(createToken, undefined);
  return (
    <form action={action} className="token-form">
      <input name="name" placeholder="Token name, e.g. github-action" maxLength={60} aria-label="Token name" />
      <select name="project" aria-label="Which projects" defaultValue="">
        <option value="">Whole organization</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            Only {p.slug}
          </option>
        ))}
      </select>
      <select name="access" aria-label="What it can do" defaultValue="run">
        <option value="read">Read runs and findings</option>
        <option value="run">Read and start runs</option>
        <option value="admin">Full access, including secrets</option>
      </select>
      <select name="expires" aria-label="Expires" defaultValue="90">
        <option value="30">Expires in 30 days</option>
        <option value="90">Expires in 90 days</option>
        <option value="365">Expires in 1 year</option>
        <option value="never">Never expires</option>
      </select>
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "Creating…" : "Create token"}
      </button>
      {state?.error && <p className="error">{state.error}</p>}
      {state?.token && (
        <div className="new-token">
          <p>Copy {state.name ? <strong>{state.name}</strong> : "it"} now. It will not be shown again.</p>
          <input readOnly value={state.token} onFocus={(e) => e.currentTarget.select()} aria-label="New token" />
        </div>
      )}
    </form>
  );
}
