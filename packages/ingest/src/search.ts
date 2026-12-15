import type { Chunk } from "./chunk";
import { cosine, type Embedder } from "./embed";

const tokenize = (s: string) => (s.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t) => t.length > 1);

export interface SearchHit {
  chunkId: string;
  title: string;
  headingPath: string[];
  location: string;
  snippet: string;
  score: number;
}

/**
 * Hybrid search over one snapshot: BM25 over chunk text (heading path counted twice) fused with
 * vector similarity by reciprocal rank fusion (spec 6.3, search_docs).
 */
export class SnapshotSearch {
  private docs: { chunk: Chunk; tf: Map<string, number>; len: number }[];
  private df = new Map<string, number>();
  private avgLen: number;

  constructor(private chunks: Chunk[], private embeddings: Map<string, number[]>, private embedder?: Embedder) {
    this.docs = chunks.map((chunk) => {
      const toks = [...tokenize(chunk.headingPath.join(" ")), ...tokenize(chunk.headingPath.join(" ")), ...tokenize(chunk.text)];
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      return { chunk, tf, len: toks.length };
    });
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / Math.max(1, this.docs.length);
  }

  bm25(query: string): Map<string, number> {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    const k1 = 1.2, b = 0.75;
    const out = new Map<string, number>();
    for (const d of this.docs) {
      let s = 0;
      for (const t of q) {
        const f = d.tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - (this.df.get(t) ?? 0) + 0.5) / ((this.df.get(t) ?? 0) + 0.5));
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / this.avgLen)));
      }
      if (s > 0) out.set(d.chunk.id, s);
    }
    return out;
  }

  async vector(query: string): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!this.embedder) return out;
    const [qv] = await this.embedder.embed([query]);
    for (const c of this.chunks) {
      const e = this.embeddings.get(c.contentHash);
      if (e) out.set(c.id, cosine(qv!, e));
    }
    return out;
  }

  async search(query: string, limit = 5): Promise<SearchHit[]> {
    const lex = this.bm25(query);
    const vec = await this.vector(query);
    const rank = (m: Map<string, number>) =>
      new Map([...m.entries()].sort((a, b) => b[1] - a[1]).map(([id], i) => [id, i + 1]));
    const lr = rank(lex);
    const vr = rank(new Map([...vec].filter(([, s]) => s > 0.05)));
    const fused = new Map<string, number>();
    for (const [id, r] of lr) fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + r));
    for (const [id, r] of vr) fused.set(id, (fused.get(id) ?? 0) + 0.5 / (60 + r));
    const byId = new Map(this.chunks.map((c) => [c.id, c]));
    return [...fused.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id, score]) => {
        const c = byId.get(id)!;
        return {
          chunkId: id,
          title: c.title,
          headingPath: c.headingPath,
          location: c.filePath ? `${c.filePath}:${c.lineStart}` : c.url ?? "",
          snippet: snippet(c.text, query),
          score,
        };
      });
  }
}

function snippet(text: string, query: string, width = 240) {
  const q = tokenize(query);
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of q) {
    at = lower.indexOf(t);
    if (at >= 0) break;
  }
  const start = Math.max(0, at - 60);
  return (start > 0 ? "…" : "") + text.slice(start, start + width).replace(/\s+/g, " ") + (start + width < text.length ? "…" : "");
}
