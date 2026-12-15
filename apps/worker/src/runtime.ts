import { FsBlobStore } from "@silmas/core";
import { createDb } from "@silmas/db";
import type { PipelineDeps, StageHandlers } from "./pipeline/context";
import { emptyHandlers } from "./pipeline/execute";

let deps: PipelineDeps | undefined;

/** Production dependencies from the environment (spec 14). */
export async function productionDeps(): Promise<PipelineDeps> {
  deps ??= {
    db: createDb(),
    blobs: new FsBlobStore(process.env.BLOB_DIR ?? ".silmas-data/blobs"),
    log: (msg, data) => console.log(msg, data ?? {}),
  };
  return deps;
}

export async function productionHandlers(_deps: PipelineDeps): Promise<StageHandlers> {
  return emptyHandlers;
}
