"use client";

import { useActionState } from "react";
import { login } from "@/server/actions";

export function TokenLogin({ open }: { open: boolean }) {
  const [state, action, pending] = useActionState(login, undefined);
  return (
    <details className="token-login" open={open || !!state?.error}>
      <summary>Sign in with an API token</summary>
      <form action={action}>
        <p className="hint">For organizations set up without GitHub. Owners create tokens in Settings.</p>
        <input name="token" type="password" placeholder="slm_…" autoComplete="off" required aria-label="API token" />
        {state?.error && <p className="error">{state.error}</p>}
        <button className="quiet" type="submit" disabled={pending}>
          {pending ? "Checking…" : "Sign in with token"}
        </button>
      </form>
    </details>
  );
}
