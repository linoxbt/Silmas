import { afterAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { loadProjectDir, MemoryBlobStore } from "@silmas/core";
import { closeDb, seedProject, testDb, snapshotChunks, eq } from "@silmas/db";
import { GOLDEN_ROOT, materializeGolden } from "@silmas/golden-api";
import {
  buildOperationIndex, buildSnapshot, chunkMarkdown, diffDocs, diffOperations, HashingEmbedder, loadSpec,
  matchPath, openSnapshot, persistSnapshot, SnapshotSearch, SpecError,
} from "../src";

const db = testDb();
afterAll(() => closeDb(db));

async function snap(defect?: string, blobs = new MemoryBlobStore()) {
  const root = defect ? await materializeGolden(defect) : GOLDEN_ROOT;
  const project = await loadProjectDir(root);
  return { built: await buildSnapshot({ root, config: project.config, blobs }), blobs, root };
}

describe("spec loading and operation index", () => {
  it("builds the index and prefers literal segments over parameters", async () => {
    const spec = await loadSpec(await readFile(join(GOLDEN_ROOT, "openapi/acme.yaml"), "utf8"));
    const idx = buildOperationIndex(spec.doc);
    expect(idx.operations).toHaveLength(12);
    expect(idx.byId.get("createCustomer")!.specPointer).toBe("#/paths/~1v1~1customers/post");
    const m = matchPath(idx, "/v1/customers/search");
    expect(m[0]!.op.operationId).toBe("searchCustomers");
    const byId = matchPath(idx, "/v1/customers/cus_1").find((x) => x.op.method === "GET")!;
    expect(byId.op.operationId).toBe("getCustomer");
    expect(byId.pathParams).toEqual({ customer_id: "cus_1" });
    expect(idx.byId.get("createCharge")!.security[0]![0]!.scheme).toMatchObject({ type: "http", scheme: "bearer" });
  });

  it("synthesises METHOD /path when operationId is missing and rejects invalid specs", async () => {
    const spec = await loadSpec(`openapi: 3.0.3\ninfo: {title: t, version: "1"}\npaths:\n  /a:\n    get:\n      responses: {"200": {description: ok}}\n`);
    expect(buildOperationIndex(spec.doc).operations[0]!.operationId).toBe("GET /a");
    await expect(loadSpec("openapi: 3.1.0\ninfo: {}\npaths: 5")).rejects.toBeInstanceOf(SpecError);
  });
});

describe("chunking", () => {
  it("splits on headings, keeps line ranges and exact source text", async () => {
    const src = await readFile(join(GOLDEN_ROOT, "docs/guides/customers.md"), "utf8");
    const chunks = chunkMarkdown(src, { filePath: "docs/guides/customers.md" });
    const create = chunks.find((c) => c.title === "Create a customer")!;
    expect(create.headingPath).toEqual(["Customers", "Create a customer"]);
    expect(create.text).toContain("```ts");
    expect(src.split("\n").slice(create.lineStart - 1, create.lineEnd).join("\n")).toContain("customer_name");
    // IDs are stable across edits; content hash is not
    const edited = chunkMarkdown(src.replace("Ada Lovelace", "Ada King"), { filePath: "docs/guides/customers.md" });
    const e = edited.find((c) => c.title === "Create a customer")!;
    expect(e.id).toBe(create.id);
    expect(e.contentHash).not.toBe(create.contentHash);
  });

  it("never splits inside a code block when splitting long sections", () => {
    const code = "```ts\n" + Array.from({ length: 200 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n```";
    const para = Array.from({ length: 30 }, () => "Lorem ipsum dolor sit amet consectetur.").join(" ");
    const md = `# T\n\n${para}\n\n${code}\n\n${para}\n\n${para}\n`;
    const chunks = chunkMarkdown(md, { filePath: "x.md" });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect((c.text.match(/```/g) ?? []).length % 2).toBe(0);
  });
});

describe("snapshots and diffs", () => {
  it("is content-hashed: identical inputs give the same snapshot, and it reopens from storage", async () => {
    const blobs = new MemoryBlobStore();
    const a = await snap(undefined, blobs);
    const b = await snap(undefined, blobs);
    expect(a.built.manifest.contentHash).toBe(b.built.manifest.contentHash);
    const reopened = await openSnapshot(blobs, a.built.manifestKey);
    expect(reopened.chunks.map((c) => c.id)).toEqual(a.built.chunks.map((c) => c.id));
    expect(reopened.embeddings.size).toBe(new Set(a.built.chunks.map((c) => c.contentHash)).size);
  });

  it("classifies the seeded customers-guide edit as a modified chunk", async () => {
    const blobs = new MemoryBlobStore();
    const base = (await snap(undefined, blobs)).built;
    const head = (await snap("renamed-field-in-prose", blobs)).built;
    const d = diffDocs(base, head);
    const modified = d.entries.filter((e) => e.change === "modified");
    expect(modified.map((e) => e.headingPath.at(-1))).toContain("Create a customer");
    expect(modified.every((e) => e.filePath === "docs/guides/customers.md")).toBe(true);
    expect(d.entries.filter((e) => e.change === "unchanged").length).toBeGreaterThan(20);
  });

  it("diffs specs at operation level", async () => {
    const text = await readFile(join(GOLDEN_ROOT, "openapi/acme.yaml"), "utf8");
    const base = buildOperationIndex((await loadSpec(text)).doc);
    const changedText = text.replace("minimum: 50, description", "minimum: 100, description");
    const head = buildOperationIndex((await loadSpec(changedText)).doc);
    expect(diffOperations(base, head).changedOperationIds).toEqual(["createCharge"]);
  });

  it("persists to Postgres with pgvector and reuses identical snapshots", async () => {
    const { orgId, project } = await seedProject(db);
    const { built } = await snap();
    const first = await persistSnapshot(db, { orgId, projectId: project.id, built });
    const again = await persistSnapshot(db, { orgId, projectId: project.id, built });
    expect(first.reused).toBe(false);
    expect(again).toEqual({ snapshotId: first.snapshotId, reused: true });
    const rows = await db.select().from(snapshotChunks).where(eq(snapshotChunks.snapshotId, first.snapshotId));
    expect(rows).toHaveLength(built.chunks.length);
  });
});

describe("hybrid search", () => {
  it("finds the passage for a task-like query", async () => {
    const { built } = await snap();
    const s = new SnapshotSearch(built.chunks, built.embeddings, new HashingEmbedder());
    const hits = await s.search("how do I create a customer with a name and email", 3);
    expect(hits[0]!.title).toBe("Create a customer");
    const pag = await s.search("next page cursor invoices", 3);
    expect(pag[0]!.title).toBe("Fetching the next page");
  });
});

describe("untrusted repository paths", () => {
  it("skips symlinks and refuses docs paths outside the checkout", async () => {
    const { mkdtemp, mkdir, symlink, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { loadRepoDocs } = await import("../src");
    const root = await mkdtemp(join(tmpdir(), "silmas-ingest-"));
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs/ok.md"), "# OK\n");
    await symlink("/etc/hostname", join(root, "docs/leak.md"));
    const docs = await loadRepoDocs(root, { type: "repo", path: "docs/", include: ["**/*.md"] } as never);
    expect(docs.map((d) => d.filePath)).toEqual(["docs/ok.md"]);
    await expect(loadRepoDocs(root, { type: "repo", path: "../../etc", include: ["**/*"] } as never)).rejects.toThrow(/leaves the repository/);
  });
});

describe("audit B18: repeated headings", () => {
  it("keeps both sections when a page repeats a heading", async () => {
    const { chunkMarkdown } = await import("../src");
    const md = "# Customers\n\n## Example\n\nCreate a customer with customer_name.\n\n## Notes\n\nSome notes.\n\n## Example\n\nDelete a customer by id.\n";
    const chunks = chunkMarkdown(md, { filePath: "docs/customers.md", mdx: false });
    const ids = chunks.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(chunks.filter((c) => c.title === "Example")).toHaveLength(2);
  });
});
