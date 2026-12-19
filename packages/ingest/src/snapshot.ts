import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { insideRoot, putContentAddressed, safeFetchText, sha256, stableStringify, type BlobStore, type SilmasConfig } from "@silmas/core";
import { chunkMarkdown, type Chunk } from "./chunk";
import { HashingEmbedder, type Embedder } from "./embed";
import { buildOperationIndex, type OperationIndex } from "./operations";
import { crawlWithFirecrawl, loadLlmsTxt, loadRepoDocs, type DocPage } from "./sources";
import { loadSpec, type LoadedSpec } from "./spec";

export type ChunkMeta = Omit<Chunk, "text">;

/** Immutable, content-hashed capture of all sources (spec 4, 6.1). Chunk bodies live content-addressed. */
export interface SnapshotManifest {
  version: 1;
  commitSha?: string;
  spec: { key: string; hash: string; locator: string };
  sources: { type: string; locator: string }[];
  chunks: ChunkMeta[];
  operations: { operationId: string; method: string; pathTemplate: string; specPointer: string }[];
  embedder: string;
  contentHash: string;
}

export interface BuildSnapshotInput {
  root: string;
  config: SilmasConfig;
  blobs: BlobStore;
  embedder?: Embedder;
  commitSha?: string;
  /** For PR runs: deploy-preview URL that replaces llms_txt sources with on_pr: preview */
  docsUrl?: string;
  fetchFn?: typeof fetch;
}

export interface BuiltSnapshot {
  manifest: SnapshotManifest;
  manifestKey: string;
  chunks: Chunk[];
  embeddings: Map<string, number[]>;
  spec: LoadedSpec;
  index: OperationIndex;
}

const chunkKey = (hash: string) => `chunks/${hash}`;
const embeddingKey = (embedder: string, hash: string) => `embeddings/${embedder.replace(/\//g, "_")}/${hash}`;

export async function buildSnapshot(input: BuildSnapshotInput): Promise<BuiltSnapshot> {
  const { root, config, blobs } = input;
  const embedder = input.embedder ?? new HashingEmbedder();

  const specSrc = config.sources.spec;
  const specText =
    "path" in specSrc
      ? await readFile(insideRoot(root, specSrc.path, "spec path"), "utf8")
      : await safeFetchText(specSrc.url, { fetchFn: input.fetchFn });
  const spec = await loadSpec(specText);
  const specKey = await putContentAddressed(blobs, "specs", specText);
  const index = buildOperationIndex(spec.doc);

  const pages: DocPage[] = [];
  const sources: SnapshotManifest["sources"] = [];
  for (const src of config.sources.docs) {
    if (src.type === "repo") {
      pages.push(...(await loadRepoDocs(root, src)));
      sources.push({ type: "repo", locator: src.path });
    } else if (src.type === "llms_txt") {
      const url = src.on_pr === "preview" && input.docsUrl ? new URL("/llms.txt", input.docsUrl).toString() : src.url;
      pages.push(...(await loadLlmsTxt(url, input.fetchFn)));
      sources.push({ type: "llms_txt", locator: url });
    } else {
      pages.push(...(await crawlWithFirecrawl(src)));
      sources.push({ type: "crawl", locator: src.url });
    }
  }

  const chunks: Chunk[] = [];
  const seen = new Set<string>();
  for (const page of pages) {
    for (const c of chunkMarkdown(page.content, { filePath: page.filePath, url: page.url, mdx: page.mdx })) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      chunks.push(c);
    }
  }

  // content-addressed bodies and embeddings: unchanged chunks are shared across snapshots
  const embeddings = new Map<string, number[]>();
  const missing: Chunk[] = [];
  // blob stores are remote on Netlify: overlap the round trips, a few at a time
  await eachLimited(chunks, 16, async (c) => {
    await putContentAddressed(blobs, "chunks", c.text);
    const cached = await blobs.get(embeddingKey(embedder.id, c.contentHash));
    if (cached) embeddings.set(c.contentHash, JSON.parse(cached));
    else missing.push(c);
  });
  // keep the order embeddings are computed in stable, whatever order the lookups finished in
  missing.sort((a, b) => chunks.indexOf(a) - chunks.indexOf(b));
  if (missing.length) {
    const vecs = await embedder.embed(missing.map((c) => `${c.headingPath.join(" > ")}\n${c.text}`));
    missing.forEach((c, i) => embeddings.set(c.contentHash, vecs[i]!));
    await eachLimited(missing, 16, (c, i) => blobs.put(embeddingKey(embedder.id, c.contentHash), JSON.stringify(vecs[i])));
  }

  const body = {
    version: 1 as const,
    commitSha: input.commitSha,
    spec: { key: specKey, hash: spec.hash, locator: "path" in specSrc ? specSrc.path : specSrc.url },
    sources,
    chunks: chunks.map(({ text: _t, ...meta }) => meta),
    operations: index.operations.map((o) => ({
      operationId: o.operationId,
      method: o.method,
      pathTemplate: o.pathTemplate,
      specPointer: o.specPointer,
    })),
    embedder: embedder.id,
  };
  // the snapshot identity ignores the commit SHA so identical content reuses one snapshot
  const contentHash = sha256(stableStringify({ ...body, commitSha: undefined }));
  const manifest: SnapshotManifest = { ...body, contentHash };
  const manifestKey = `manifests/${contentHash}`;
  await blobs.put(manifestKey, JSON.stringify(manifest));
  return { manifest, manifestKey, chunks, embeddings, spec, index };
}

/** Load a snapshot back from object storage: everything an agent or the verifier needs. */
export async function openSnapshot(blobs: BlobStore, manifestKey: string): Promise<BuiltSnapshot> {
  const raw = await blobs.get(manifestKey);
  if (!raw) throw new Error(`snapshot manifest ${manifestKey} not found`);
  const manifest = JSON.parse(raw) as SnapshotManifest;
  const specText = await blobs.get(manifest.spec.key);
  if (!specText) throw new Error(`spec ${manifest.spec.key} missing`);
  const spec = await loadSpec(specText);
  const index = buildOperationIndex(spec.doc);
  const chunks: Chunk[] = [];
  const embeddings = new Map<string, number[]>();
  for (const m of manifest.chunks) {
    const text = await blobs.get(chunkKey(m.contentHash));
    if (text == null) throw new Error(`chunk body ${m.contentHash} missing`);
    chunks.push({ ...m, text });
    const e = await blobs.get(embeddingKey(manifest.embedder, m.contentHash));
    if (e) embeddings.set(m.contentHash, JSON.parse(e));
  }
  return { manifest, manifestKey, chunks, embeddings, spec, index };
}

/** Run `fn` over `items`, at most `limit` at once. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<unknown>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
}
