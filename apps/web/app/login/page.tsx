"use client";

import { useActionState } from "react";
import { login } from "@/server/actions";

export default function LoginPage() {
  const [state, action, pending] = useActionState(login, undefined);
  return (
    <form action={action} className="login panel">
      <h1>Sign in to Silmas</h1>
      <p className="sub">Paste an API token for your organization. It is kept in an httpOnly cookie.</p>
      <input name="token" type="password" placeholder="slm_…" autoComplete="off" required />
      {state?.error && <p className="error">{state.error}</p>}
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "Checking…" : "Sign in"}
      </button>
    </form>
  );
}
