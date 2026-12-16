"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

export interface NavItem {
  href: string;
  label: string;
  /** shown in mono after the label, e.g. a count */
  meta?: string;
}
export interface NavGroup {
  title: string;
  items: NavItem[];
}

const DESKTOP = "(min-width: 1100px)";
const KEY = "silmas.nav";

/**
 * The app frame: a slim top bar with the menu button, and a sidebar holding
 * every page. On wide screens the sidebar sits beside the page and the button
 * folds it away (remembered per browser); on narrow ones it slides over the
 * page and closes after each choice.
 */
export function AppFrame({
  brand,
  org,
  groups,
  footer,
  children,
}: {
  brand: ReactNode;
  org: string;
  groups: NavGroup[];
  footer: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [desktop, setDesktop] = useState<boolean | null>(null);
  const [pinned, setPinned] = useState(true);
  const [overlay, setOverlay] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(DESKTOP);
    const sync = () => setDesktop(mq.matches);
    sync();
    setPinned(localStorage.getItem(KEY) !== "folded");
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  // a choice in the overlay closes it
  useEffect(() => setOverlay(false), [pathname]);

  useEffect(() => {
    if (!overlay) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOverlay(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlay]);

  const open = desktop ? pinned : overlay;
  const toggle = () => {
    if (desktop) {
      const next = !pinned;
      setPinned(next);
      localStorage.setItem(KEY, next ? "open" : "folded");
    } else setOverlay((o) => !o);
  };

  // exact match, except detail pages (/projects/x, /runs/x) also cover the pages under them
  const isCurrent = (href: string) => {
    if (href.includes("#") || href.startsWith("http")) return false;
    if (pathname === href) return true;
    return href.split("/").length > 2 && pathname.startsWith(href + "/");
  };

  // before hydration, wide screens show the sidebar (CSS), narrow ones hide it
  const state = desktop === null ? "auto" : open ? "open" : "closed";

  return (
    <div className="app" data-nav={state}>
      <header className="topbar">
        <button
          type="button"
          className="menu-button"
          aria-label={open ? "Close menu" : "Open menu"}
          aria-expanded={open}
          aria-controls="sidebar"
          onClick={toggle}
        >
          <span />
          <span />
          <span />
        </button>
        <Link href="/projects" className="topbar-brand">
          {brand}
        </Link>
        <span className="topbar-org">{org}</span>
        <Link href="/projects/new" className="topbar-cta">
          New project
        </Link>
      </header>

      <aside id="sidebar" className="sidebar" aria-label="Pages" inert={desktop === false && !overlay ? true : undefined}>
        <div className="sidebar-scroll">
          <Link href="/projects/new" className="sidebar-new" aria-current={pathname === "/projects/new" ? "page" : undefined}>
            <span aria-hidden="true">+</span> New project
          </Link>
          {groups.map((g) => (
            <nav key={g.title} aria-label={g.title} className="sidebar-group">
              <p>{g.title}</p>
              <ul>
                {g.items.map((it) => {
                  const current = isCurrent(it.href);
                  return (
                    <li key={it.href}>
                      <Link href={it.href} aria-current={current ? "page" : undefined}>
                        <span className="cursor" aria-hidden="true" />
                        <span className="label">{it.label}</span>
                        {it.meta && <span className="meta">{it.meta}</span>}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </nav>
          ))}
        </div>
        <div className="sidebar-foot">{footer}</div>
      </aside>
      <button type="button" className="scrim" aria-label="Close menu" tabIndex={-1} onClick={() => setOverlay(false)} />

      <main key={pathname}>{children}</main>
    </div>
  );
}
