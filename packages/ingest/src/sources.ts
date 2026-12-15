import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { DocsSource } from "@silmas/core";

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
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

export async function loadRepoDocs(root: string, src: Extract<DocsSource, { type: "repo" }>): Promise<DocPage[]> {
  const base = join(root, src.path);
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

/** llms.txt: fetch the index and follow linked Markdown pages (spec 6.1). */
export async function loadLlmsTxt(url: string, fetchFn: Fetch = fetch, limit = 300): Promise<DocPage[]> {
  const index = await (await fetchFn(url)).text();
  const links = [...index.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)]
    .map((m) => new URL(m[1]!, url).toString())
    .filter((u) => /\.mdx?($|[?#])/.test(u));
  const pages: DocPage[] = [{ url, mdx: false, content: index }];
  for (const link of [...new Set(links)].slice(0, limit)) {
    const res = await fetchFn(link);
    if (res.ok) pages.push({ url: link, mdx: link.endsWith(".mdx"), content: await res.text() });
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
  for (let i = 0; i < 600; i++) {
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
