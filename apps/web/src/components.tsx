import type { ReactNode } from "react";
import Link from "next/link";
import { logout } from "@/server/actions";

export function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="top">
        <Link href="/" className="brand">
          Silmas
        </Link>
        <nav>
          <Link href="/">Projects</Link>
        </nav>
        <form action={logout}>
          <button type="submit">Sign out</button>
        </form>
      </header>
      <main>{children}</main>
    </>
  );
}

export function Badge({ value }: { value: string | null | undefined }) {
  const v = value ?? "pending";
  return <span className={`badge s-${v}`}>{v.replace(/_/g, " ")}</span>;
}

export function Rate({ pass, n }: { pass: number; n: number }) {
  return (
    <span className="mono">
      {pass}/{n}
    </span>
  );
}

export const ago = (d: Date | string | null) => {
  if (!d) return "–";
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(d).toISOString().slice(0, 10);
};
