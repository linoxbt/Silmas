import { embedMany } from "ai";
import { EMBEDDING_DIMS_DEFAULT } from "./constants";

export interface Embedder {
  readonly id: string;
  readonly dims: number;
  embed(texts: string[]): Promise<number[][]>;
}

const tokenize = (s: string) => s.toLowerCase().match(/[a-z0-9_]+/g) ?? [];

function fnv1a(s: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic local embedder (feature hashing of unigrams and bigrams). Used in tests, offline runs
 * and when no embedding provider is configured. Not as good as a model embedding, but stable.
 */
export class HashingEmbedder implements Embedder {
  readonly id = "local/hashing-v1";
  constructor(readonly dims = EMBEDDING_DIMS_DEFAULT) {}
  async embed(texts: string[]) {
    return texts.map((t) => {
      const v = new Array<number>(this.dims).fill(0);
      const toks = tokenize(t);
      const feats = [...toks, ...toks.slice(1).map((w, i) => `${toks[i]}_${w}`)];
      for (const f of feats) {
        const h = fnv1a(f);
        v[h % this.dims]! += h & 0x80000000 ? -1 : 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

/** Provider embedding through the AI SDK, for example openai.embedding("text-embedding-3-small"). */
export class AiSdkEmbedder implements Embedder {
  constructor(readonly id: string, private model: any, readonly dims = EMBEDDING_DIMS_DEFAULT) {}
  async embed(texts: string[]) {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += 96) {
      const { embeddings } = await embedMany({ model: this.model, values: texts.slice(i, i + 96) });
      out.push(...embeddings);
    }
    return out;
  }
}

export function cosine(a: number[], b: number[]) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}
