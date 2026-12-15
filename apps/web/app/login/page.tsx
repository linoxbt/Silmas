"use client";

import { useActionState } from "react";
import Link from "next/link";
import { login } from "@/server/actions";
import { Logo } from "@/logo";

export default function LoginPage() {
  const [state, action, pending] = useActionState(login, undefined);
  return (
    <div className="login-page">
    <form action={action} className="login panel">
      <Link href="/" aria-label="Silmas home"><Logo size={30} /></Link>
      <h1 style={{ marginTop: 28 }}>Sign in to Silmas</h1>
      <p className="sub">Paste an API token for your organization. It is kept in an httpOnly cookie.</p>
      <input name="token" type="password" placeholder="slm_…" autoComplete="off" required />
      {state?.error && <p className="error">{state.error}</p>}
      <button className="primary" type="submit" disabled={pending}>
        {pending ? "Checking…" : "Sign in"}
      </button>
    </form>
    </div>
  );
}
