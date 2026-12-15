import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { stableStringify } from "@silmas/core";
import type { OperationEntry, OperationIndex } from "./operations";

export interface SpecChange {
  operationId: string;
  kind: "added" | "removed" | "changed";
  breaking: boolean;
  detail: string;
}

export interface SpecDiff {
  changes: SpecChange[];
  changedOperationIds: string[];
  engine: "oasdiff" | "builtin";
}

const contract = (o: OperationEntry) => ({
  params: o.params,
  requestBody: o.requestBody,
  responses: o.responses,
  security: o.security.map((alt) => alt.map((s) => ({ name: s.name, scheme: s.scheme }))),
});

/** Built-in operation-level diff, used when the oasdiff binary is not available. */
export function diffOperations(base: OperationIndex, head: OperationIndex): SpecDiff {
  const changes: SpecChange[] = [];
  const key = (o: OperationEntry) => `${o.method} ${o.pathTemplate}`;
  const baseByKey = new Map(base.operations.map((o) => [key(o), o]));
  const headByKey = new Map(head.operations.map((o) => [key(o), o]));
  for (const [k, h] of headByKey) {
    const b = baseByKey.get(k);
    if (!b) changes.push({ operationId: h.operationId, kind: "added", breaking: false, detail: `added ${k}` });
    else if (stableStringify(contract(b)) !== stableStringify(contract(h))) {
      const removedRequired =
        b.params.some((p) => !h.params.find((q) => q.name === p.name && q.in === p.in)) ||
        h.params.some((p) => p.required && !b.params.find((q) => q.name === p.name && q.in === p.in && q.required));
      changes.push({ operationId: h.operationId, kind: "changed", breaking: removedRequired, detail: `changed ${k}` });
    }
  }
  for (const [k, b] of baseByKey)
    if (!headByKey.has(k)) changes.push({ operationId: b.operationId, kind: "removed", breaking: true, detail: `removed ${k}` });
  return { changes, changedOperationIds: [...new Set(changes.map((c) => c.operationId))], engine: "builtin" };
}

const run = promisify(execFile);

/**
 * Run `oasdiff changelog` and `oasdiff breaking` with JSON output and map each change to operation IDs
 * (spec 6.1). Falls back to the built-in diff when oasdiff is not installed.
 */
export async function diffSpecs(
  baseText: string,
  headText: string,
  base: OperationIndex,
  head: OperationIndex,
  bin = process.env.OASDIFF_BIN ?? "oasdiff",
): Promise<SpecDiff> {
  const dir = await mkdtemp(join(tmpdir(), "oasdiff-"));
  const a = join(dir, "base.yaml");
  const b = join(dir, "head.yaml");
  await writeFile(a, baseText);
  await writeFile(b, headText);
  try {
    const [changelog, breaking] = await Promise.all([
      run(bin, ["changelog", a, b, "--format", "json"], { maxBuffer: 32 << 20 }),
      run(bin, ["breaking", a, b, "--format", "json"], { maxBuffer: 32 << 20 }),
    ]);
    const parse = (s: string) => (s.trim() ? (JSON.parse(s) as any[]) : []);
    const breakingIds = new Set(parse(breaking.stdout).map((c) => c.operationId ?? c.id));
    const changes: SpecChange[] = parse(changelog.stdout).map((c) => {
      const op =
        c.operationId ??
        head.operations.find((o) => o.method === String(c.operation).toUpperCase() && o.pathTemplate === c.path)?.operationId ??
        `${String(c.operation).toUpperCase()} ${c.path}`;
      return { operationId: op, kind: "changed", breaking: breakingIds.has(c.operationId ?? c.id) || c.level === 3, detail: c.text ?? c.id };
    });
    return { changes, changedOperationIds: [...new Set(changes.map((c) => c.operationId))], engine: "oasdiff" };
  } catch (e: any) {
    if (e?.code === "ENOENT") return diffOperations(base, head);
    throw e;
  }
}
