import type { RetrievalCondition } from "@silmas/core";
import { SnapshotSearch, type BuiltSnapshot, type Embedder, type OperationEntry } from "@silmas/ingest";

export interface RetrievalEvent {
  seq: number;
  tool: "search_docs" | "read_page" | "get_spec" | "full_context";
  query: string | null;
  chunkIds: string[];
}

/**
 * One search index per snapshot and embedder, shared by every trial of a run: building it tokenizes
 * every chunk, and a run has hundreds of trials over the same snapshot. The snapshot is immutable,
 * and the index goes when the snapshot does.
 */
const indexes = new WeakMap<BuiltSnapshot, Map<Embedder | undefined, SnapshotSearch>>();
function searchFor(snap: BuiltSnapshot, embedder?: Embedder): SnapshotSearch {
  let bySnap = indexes.get(snap);
  if (!bySnap) indexes.set(snap, (bySnap = new Map()));
  let s = bySnap.get(embedder);
  if (!s) bySnap.set(embedder, (s = new SnapshotSearch(snap.chunks, snap.embeddings, embedder)));
  return s;
}

/**
 * The docs tools agents get in every mode (spec 6.3). They serve only the immutable snapshot and log
 * every call with the chunk IDs returned: the retrieval log that attribution relies on.
 */
export class DocsToolset {
  readonly log: RetrievalEvent[] = [];
  private search: SnapshotSearch;

  constructor(private snap: BuiltSnapshot, readonly condition: RetrievalCondition, embedder?: Embedder) {
    this.search = searchFor(snap, embedder);
  }

  get allowsDocs() {
    return this.condition !== "spec-only";
  }
  get allowsSpec() {
    return this.condition !== "docs-only";
  }

  private record(tool: RetrievalEvent["tool"], query: string | null, chunkIds: string[]) {
    this.log.push({ seq: this.log.length, tool, query, chunkIds });
  }

  async searchDocs(query: string, limit = 5) {
    const hits = await this.search.search(query, Math.min(Math.max(limit, 1), 10));
    this.record("search_docs", query, hits.map((h) => h.chunkId));
    return hits.map((h) => ({ chunk_id: h.chunkId, title: h.headingPath.join(" > "), url: h.location, snippet: h.snippet }));
  }

  /** Full page by URL/file path or by any chunk ID on it; chunk IDs are embedded as comments. */
  readPage(ref: string) {
    const r = ref.trim().replace(/^\/+/, "");
    const byChunk = this.snap.chunks.find((c) => c.id === r);
    const file = byChunk?.filePath ?? byChunk?.url?.split("#")[0];
    const pageKey = (c: { filePath?: string; url?: string }) => c.filePath ?? c.url?.split("#")[0];
    const target =
      file ??
      this.snap.chunks.map(pageKey).find((k) => k && (k === r || k.endsWith("/" + r) || r.endsWith(k) || k.replace(/\.mdx?$/, "") === r.replace(/\.mdx?$/, "")));
    const page = this.snap.chunks.filter((c) => target && pageKey(c) === target).sort((a, b) => a.lineStart - b.lineStart);
    this.record("read_page", ref, page.map((c) => c.id));
    if (!page.length) return `No page found for "${ref}".`;
    return page.map((c) => `<!-- chunk:${c.id} -->\n${c.text}`).join("\n\n");
  }

  /** Slice of the OpenAPI document for an operation (by ID or search text). */
  getSpec(query?: string) {
    const ops = this.snap.index.operations;
    let picked: OperationEntry[];
    if (!query) picked = ops;
    else {
      const exact = ops.filter((o) => o.operationId === query);
      const q = query.toLowerCase().split(/\W+/).filter(Boolean);
      picked = exact.length
        ? exact
        : ops
            .map((o) => ({ o, s: q.filter((w) => `${o.operationId} ${o.method} ${o.pathTemplate} ${o.summary ?? ""}`.toLowerCase().includes(w)).length }))
            .filter((x) => x.s > 0)
            .sort((a, b) => b.s - a.s)
            .slice(0, 3)
            .map((x) => x.o);
    }
    this.record("get_spec", query ?? null, []);
    const servers = this.snap.index.servers;
    if (!query) return JSON.stringify({ servers, operations: picked.map((o) => ({ operationId: o.operationId, method: o.method, path: o.pathTemplate, summary: o.summary })) }, null, 1);
    return JSON.stringify(
      {
        servers,
        operations: picked.map((o) => ({
          operationId: o.operationId,
          method: o.method,
          path: o.pathTemplate,
          summary: o.summary,
          parameters: o.params,
          requestBody: o.requestBody,
          security: o.security.map((alt) => alt.map((s) => s.scheme)),
          responses: Object.fromEntries(Object.entries(o.responses).map(([c, r]) => [c, Object.fromEntries(Object.entries(r.content ?? {}).map(([t, m]) => [t, m.schema]))])),
        })),
      },
      null,
      1,
    );
  }

  /** full-context condition: every docs chunk goes in the prompt (stand-in for llms-full.txt). */
  fullContext() {
    this.record("full_context", null, this.snap.chunks.map((c) => c.id));
    return this.snap.chunks.map((c) => `<!-- chunk:${c.id} ${c.filePath ?? c.url ?? ""} -->\n${c.text}`).join("\n\n");
  }
}
