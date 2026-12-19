import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { insideRoot, safeFetchText, type DocsSource } from "@silmas/core";

export interface DocPage {
  /** repo-relative file path, for repo docs */
  filePath?: string;
  /** page URL, for fetched docs */
  url?: string;
  mdx: boolean;
  content: string;
}

/** Convert a simple glob (`**`, `*`, `?`) to a regex over forward-slash paths. */
export function globToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    // symbolic links could point outside the checkout
    if (e.name.startsWith(".") || e.name === "node_modules" || e.isSymbolicLink()) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

export async function loadRepoDocs(root: string, src: Extract<DocsSource, { type: "repo" }>): Promise<DocPage[]> {
  const base = insideRoot(root, src.path, "docs path");
  const res = src.include.map(globToRegex);
  const files = (await walk(base)).sort();
  const pages: DocPage[] = [];
  for (const f of files) {
    const rel = relative(base, f).split("\\").join("/");
    if (!res.some((r) => r.test(rel))) continue;
    pages.push({
      filePath: relative(root, f).split("\\").join("/"),
      mdx: f.endsWith(".mdx"),
      content: await readFile(f, "utf8"),
    });
  }
  return pages;
}

type Fetch = typeof fetch;

/**
 * llms.txt: fetch the index and follow its linked pages (spec 6.1).
 *  - An `llms-full.txt` URL is the whole documentation in one file, used as is.
 *  - Links to .md/.mdx are fetched directly. A link on the docs' own host without that extension is
 *    tried with ".md" appended (the llms.txt convention for a page's Markdown twin), else as plain text.
 *  - An index that links to no pages falls back to the sibling llms-full.txt, when there is one.
 */
export async function loadLlmsTxt(url: string, fetchFn?: Fetch, limit = 300): Promise<DocPage[]> {
  // the URL comes from repository config: public https hosts only, with timeouts and size caps
  const index = await safeFetchText(url, { fetchFn });
  if (/llms-full\.txt($|[?#])/.test(url)) return [{ url, mdx: false, content: index }];
  const host = new URL(url).host;
  const links = [...index.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)]
    .map((m) => {
      try {
        return new URL(m[1]!, url);
      } catch {
        return null;
      }
    })
    .filter((u): u is URL => !!u && /^https?:$/.test(u.protocol))
    .filter((u) => /\.mdx?$/.test(u.pathname) || (u.host === host && !/\.[a-z0-9]{2,5}$/i.test(u.pathname)));
  const pages: DocPage[] = [{ url, mdx: false, content: index }];
  let total = index.length;
  const seen = new Set<string>();
  for (const u of links) {
    if (pages.length > limit || total > 20_000_000) break;
    u.hash = "";
    const key = u.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const direct = /\.mdx?$/.test(u.pathname);
    const candidates = direct ? [key] : [`${key.replace(/\/$/, "")}.md`, key];
    for (const c of candidates) {
      try {
        const content = await safeFetchText(c, { fetchFn, maxBytes: 2_000_000 });
        // an HTML page is not documentation text; the Markdown twin is what agents read
        if (!direct && /^\s*<(!doctype|html)/i.test(content)) continue;
        total += content.length;
        pages.push({ url: c, mdx: c.endsWith(".mdx"), content });
        break;
      } catch {
        // a broken or refused link is left out
      }
    }
  }
  if (pages.length === 1) {
    try {
      const fullUrl = new URL("llms-full.txt", url).toString();
      const full = await safeFetchText(fullUrl, { fetchFn });
      pages.push({ url: fullUrl, mdx: false, content: full });
    } catch {
      // no llms-full.txt: the index alone is the documentation
    }
  }
  return pages;
}

/** Hosted docs through Firecrawl /v2/crawl (spec 6.1). Polls until the crawl completes. */
export async function crawlWithFirecrawl(
  src: Extract<DocsSource, { type: "crawl" }>,
  apiKey = process.env.FIRECRAWL_API_KEY,
  fetchFn: Fetch = fetch,
): Promise<DocPage[]> {
  if (!apiKey) throw new Error("FIRECRAWL_API_KEY is required for crawl sources");
  const headers = { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
  const start = await fetchFn("https://api.firecrawl.dev/v2/crawl", {
    method: "POST",
    headers,
    body: JSON.stringify({
      url: src.url,
      limit: src.limit,
      includePaths: src.include_paths.length ? src.include_paths : undefined,
      scrapeOptions: { formats: ["markdown"], onlyMainContent: true },
    }),
  });
  if (!start.ok) throw new Error(`firecrawl crawl failed: ${start.status}`);
  const { id } = (await start.json()) as { id: string };
  // at most five minutes: a run has a time budget of its own
  for (let i = 0; i < 150; i++) {
    const res = await fetchFn(`https://api.firecrawl.dev/v2/crawl/${id}`, { headers });
    const body = (await res.json()) as { status: string; data?: { markdown?: string; metadata?: { sourceURL?: string } }[] };
    if (body.status === "completed") {
      return (body.data ?? [])
        .filter((d) => d.markdown)
        .map((d) => ({ url: d.metadata?.sourceURL ?? src.url, mdx: false, content: d.markdown! }));
    }
    if (body.status === "failed") throw new Error("firecrawl crawl failed");
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("firecrawl crawl timed out");
}
