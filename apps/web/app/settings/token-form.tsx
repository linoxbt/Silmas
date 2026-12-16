"use client";

import { useActionState } from "react";
import { createToken } from "@/server/actions";

export function TokenForm({ projects }: { projects: { id: string; slug: string }[] }) {
  const [state, action, pending] = useActionState(createToken, undefined);
  return (
    <form action={action} className="token-form">
      <input name="name" placeholder="Token name, e.g. github-action" maxLength={60} aria-label="Token name" />
      <select name="project" aria-label="Access" defaultValue="">
        <option value="">Whole organization</option>
        {projects.map((p) => (
          <option key={p.id} value={p.id}>
            Only {p.slug}
          </option>
        ))}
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
