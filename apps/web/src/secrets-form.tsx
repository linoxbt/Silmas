"use client";

import { useActionState } from "react";
import { saveSecret } from "@/server/actions";

export function SecretForm({ projectId, slug }: { projectId: string; slug: string }) {
  const [state, action, pending] = useActionState(saveSecret, undefined);
  return (
    <form action={action} className="secret-form">
      <input type="hidden" name="project" value={projectId} />
      <input type="hidden" name="slug" value={slug} />
      <input name="name" placeholder="SANDBOX_KEY" required pattern="[A-Za-z_][A-Za-z0-9_]{0,63}" />
      <input name="value" type="password" placeholder="value (write-only)" required autoComplete="off" />
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "Saving…" : "Save secret"}
      </button>
      {state?.error && <span className="error">{state.error}</span>}
      {state?.ok && <span className="s-pass">{state.ok}</span>}
    </form>
  );
}
