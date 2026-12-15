import type { ChunkMeta, SnapshotManifest } from "./snapshot";
import type { Chunk } from "./chunk";

export type ChunkChange = "added" | "removed" | "modified" | "unchanged";

export interface ChunkDiffEntry {
  change: ChunkChange;
  chunkId: string;
  /** for modified chunks matched by similarity, the base chunk's ID */
  baseChunkId?: string;
  headingPath: string[];
  filePath?: string;
  url?: string;
}

export interface DocsDiff {
  entries: ChunkDiffEntry[];
  added: string[];
  removed: string[];
  modified: string[];
  /** base chunk IDs whose content changed or disappeared (for impact selection) */
  changedBaseChunkIds: string[];
}

const shingles = (s: string) => {
  const w = s.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + 2 < w.length + 1; i++) out.add(w.slice(i, i + 3).join(" "));
  return out;
};

export function jaccard(a: string, b: string) {
  const A = shingles(a);
  const B = shingles(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

/**
 * Classify each chunk as added, removed, modified or unchanged: match by chunk ID first, then pair
 * leftover added/removed chunks by heading path plus text similarity (spec 6.1).
 */
export function diffDocs(
  base: { manifest: SnapshotManifest; chunks: Chunk[] },
  head: { manifest: SnapshotManifest; chunks: Chunk[] },
  similarity = 0.35,
): DocsDiff {
  const baseById = new Map(base.chunks.map((c) => [c.id, c]));
  const headById = new Map(head.chunks.map((c) => [c.id, c]));
  const entries: ChunkDiffEntry[] = [];
  const meta = (c: ChunkMeta) => ({ headingPath: c.headingPath, filePath: c.filePath, url: c.url });

  const addedCands: Chunk[] = [];
  for (const h of head.chunks) {
    const b = baseById.get(h.id);
    if (!b) addedCands.push(h);
    else entries.push({ change: b.contentHash === h.contentHash ? "unchanged" : "modified", chunkId: h.id, baseChunkId: b.id, ...meta(h) });
  }
  const removedCands = base.chunks.filter((b) => !headById.has(b.id));
  const usedRemoved = new Set<string>();
  for (const a of addedCands) {
    let best: { c: Chunk; s: number } | undefined;
    for (const r of removedCands) {
      if (usedRemoved.has(r.id)) continue;
      const samePath = r.headingPath.join(">") === a.headingPath.join(">") && r.filePath === a.filePath;
      const s = jaccard(r.text, a.text) + (samePath ? 0.5 : 0);
      if (s >= similarity && (!best || s > best.s)) best = { c: r, s };
    }
    if (best) {
      usedRemoved.add(best.c.id);
      entries.push({ change: "modified", chunkId: a.id, baseChunkId: best.c.id, ...meta(a) });
    } else entries.push({ change: "added", chunkId: a.id, ...meta(a) });
  }
  for (const r of removedCands) if (!usedRemoved.has(r.id)) entries.push({ change: "removed", chunkId: r.id, baseChunkId: r.id, ...meta(r) });

  const pick = (c: ChunkChange) => entries.filter((e) => e.change === c).map((e) => e.chunkId);
  return {
    entries,
    added: pick("added"),
    removed: pick("removed"),
    modified: pick("modified"),
    changedBaseChunkIds: entries
      .filter((e) => e.change === "modified" || e.change === "removed")
      .map((e) => e.baseChunkId!)
      .filter(Boolean),
  };
}
