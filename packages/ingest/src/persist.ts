import { and, eq, chunks as chunksT, operations as opsT, snapshotChunks, snapshots, type Db } from "@silmas/db";
import { newId } from "@silmas/core";
import type { BuiltSnapshot } from "./snapshot";

/** Write a snapshot to Postgres. Reuses the existing row when the project already has identical content. */
export async function persistSnapshot(
  db: Db,
  input: { orgId: string; projectId: string; built: BuiltSnapshot },
): Promise<{ snapshotId: string; reused: boolean }> {
  const { orgId, projectId, built } = input;
  const existing = await db.query.snapshots.findFirst({
    where: and(eq(snapshots.projectId, projectId), eq(snapshots.contentHash, built.manifest.contentHash)),
  });
  if (existing) return { snapshotId: existing.id, reused: true };

  const snapshotId = newId("snap");
  await db.transaction(async (tx) => {
    await tx.insert(snapshots).values({
      id: snapshotId,
      orgId,
      projectId,
      commitSha: built.manifest.commitSha,
      specHash: built.manifest.spec.hash,
      manifestKey: built.manifestKey,
      contentHash: built.manifest.contentHash,
    });
    const rows = built.chunks.map((c) => ({
      orgId,
      projectId,
      id: c.id,
      contentHash: c.contentHash,
      headingPath: c.headingPath,
      title: c.title,
      url: c.url,
      filePath: c.filePath,
      lineStart: c.lineStart,
      lineEnd: c.lineEnd,
      tokens: c.tokens,
      text: c.text,
      embedding: built.embeddings.get(c.contentHash) ?? null,
    }));
    for (let i = 0; i < rows.length; i += 200) await tx.insert(chunksT).values(rows.slice(i, i + 200)).onConflictDoNothing();
    if (built.chunks.length)
      await tx.insert(snapshotChunks).values(
        built.chunks.map((c, ordinal) => ({ snapshotId, chunkId: c.id, contentHash: c.contentHash, ordinal })),
      );
    if (built.manifest.operations.length)
      await tx.insert(opsT).values(built.manifest.operations.map((o) => ({ snapshotId, ...o })));
  });
  return { snapshotId, reused: false };
}
