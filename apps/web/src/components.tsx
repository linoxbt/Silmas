import type { ReactNode } from "react";
import { desc, eq, orgs, projects, runs } from "@silmas/db";
import { logout } from "@/server/actions";
import { appDeps } from "@/server/deps";
import { requireViewer } from "@/server/session";
import { canAdmin } from "@/server/github";
import { AppFrame, type NavGroup } from "@/nav/app-frame";
import { Logo } from "@/logo";

export { Logo };

const REPO_URL = "https://github.com/linoxbt/Silmas#readme";

/** Every signed-in page: the top bar, the sidebar with all pages, and the page itself. */
export async function Shell({ children }: { children: ReactNode }) {
  const viewer = await requireViewer();
  const db = appDeps().db;
  const [org, projectRows, [lastRun]] = await Promise.all([
    db.query.orgs.findFirst({ where: eq(orgs.id, viewer.orgId) }),
    db.select({ id: projects.id, slug: projects.slug }).from(projects).where(eq(projects.orgId, viewer.orgId)).orderBy(projects.slug),
    db.select({ id: runs.id }).from(runs).where(eq(runs.orgId, viewer.orgId)).orderBy(desc(runs.createdAt)).limit(1),
  ]);
  const visible = viewer.projectId ? projectRows.filter((p) => p.id === viewer.projectId) : projectRows;
  const admin = canAdmin(viewer);

  const groups: NavGroup[] = [
    {
      title: "Workspace",
      items: [
        { href: "/projects", label: "Projects", meta: String(visible.length) },
        { href: "/runs", label: "Runs" },
        ...(lastRun ? [{ href: `/runs/${lastRun.id}`, label: "Latest run" }] : []),
      ],
    },
    ...(visible.length
      ? [{ title: "Your projects", items: visible.slice(0, 8).map((p) => ({ href: `/projects/${p.slug}`, label: p.slug })) }]
      : []),
    {
      title: "Settings",
      items: [
        { href: "/settings", label: "Overview" },
        { href: "/settings#github", label: "GitHub App" },
        ...(admin ? [{ href: "/settings#tokens", label: "API tokens" }] : []),
        ...(viewer.userId ? [{ href: "/settings#orgs", label: "Organizations" }] : []),
      ],
    },
    {
      title: "Help",
      items: [
        { href: "/#setup", label: "Set-up guide" },
        { href: REPO_URL, label: "Documentation" },
      ],
    },
  ];

  return (
    <AppFrame
      brand={
        <>
          <Logo />
          <span>Silmas</span>
        </>
      }
      org={org?.name ?? "Organization"}
      groups={groups}
      footer={
        <form action={logout}>
          <button type="submit" className="sidebar-signout">
            Sign out
          </button>
        </form>
      }
    >
      {children}
    </AppFrame>
  );
}

export function Badge({ value }: { value: string | null | undefined }) {
  const v = value ?? "pending";
  return <span className={`badge s-${v}`}>{v.replace(/_/g, " ").toLowerCase()}</span>;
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
