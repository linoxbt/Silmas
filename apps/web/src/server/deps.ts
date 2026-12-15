import { randomBytes } from "node:crypto";
import { FsBlobStore, LocalKms, type Kms } from "@silmas/core";
import { createDb, type Db } from "@silmas/db";
import { createApi, type ApiDeps } from "./api";

/**
 * Process-wide dependencies for the Next.js app (spec 14). Runs are queued on Trigger.dev when
 * TRIGGER_SECRET_KEY is set; otherwise they execute in this process (self-hosted / local dev).
 */
export interface AppDeps extends ApiDeps {
  db: Db;
}

const g = globalThis as unknown as { __silmas?: AppDeps; __silmasApi?: (r: Request) => Promise<Response> };

function kms(): Kms | undefined {
  try {
    return new LocalKms();
  } catch {
    return undefined;
  }
}

async function enqueueRun(runId: string) {
  if (process.env.TRIGGER_SECRET_KEY) {
    const { tasks } = await import("@trigger.dev/sdk");
    await tasks.trigger("execute-run", { runId });
    return;
  }
  const worker = await import("@silmas/worker");
  const deps = await worker.productionDeps();
  worker.installGitHubIntegration(deps.db);
  void worker
    .executeRun(runId, deps, await worker.productionHandlers(deps))
    .catch((e: unknown) => console.error(`run ${runId} failed`, e));
}

export function appDeps(): AppDeps {
  g.__silmas ??= {
    db: createDb(),
    blobs: new FsBlobStore(process.env.BLOB_DIR ?? ".silmas-data/blobs"),
    kms: kms(),
    enqueueRun,
    urlSigningKey: process.env.SILMAS_URL_SIGNING_KEY ?? randomBytes(32).toString("hex"),
    baseUrl: process.env.SILMAS_APP_URL ?? "http://localhost:3000",
  };
  return g.__silmas;
}

export function api() {
  g.__silmasApi ??= createApi(appDeps());
  return g.__silmasApi;
}
