import { randomBytes } from "node:crypto";
import { createBlobStore, LocalKms, onNetlify, type Kms } from "@silmas/core";
import { createDb, type Db } from "@silmas/db";
import { createApi, type ApiDeps } from "./api";
import { runDispatchSignature } from "./dispatch";

/**
 * Process-wide dependencies for the Next.js app (spec 14). Runs are queued on Trigger.dev when
 * TRIGGER_SECRET_KEY is set, handed to the execute-run background function on Netlify, and
 * otherwise executed in this process (self-hosted / local dev).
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


const baseUrl = () => process.env.SILMAS_APP_URL ?? process.env.URL ?? "http://localhost:3000";

async function enqueueRun(runId: string) {
  if (process.env.TRIGGER_SECRET_KEY) {
    const { tasks } = await import("@trigger.dev/sdk");
    await tasks.trigger("execute-run", { runId });
    return;
  }
  if (onNetlify() && process.env.SILMAS_URL_SIGNING_KEY) {
    // background functions answer 202 at once and keep running for up to 15 minutes
    const res = await fetch(`${baseUrl()}/.netlify/functions/execute-run-background`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId, sig: runDispatchSignature(process.env.SILMAS_URL_SIGNING_KEY, runId) }),
    });
    if (!res.ok) throw new Error(`could not start run ${runId}: background function answered ${res.status}`);
    return;
  }
  const worker = await import("@silmas/worker");
  const deps = await worker.productionDeps();
  await worker.installGitHubIntegration(deps.db);
  void worker
    .executeRun(runId, deps, await worker.productionHandlers(deps))
    .catch((e: unknown) => console.error(`run ${runId} failed`, e));
}

export function appDeps(): AppDeps {
  g.__silmas ??= {
    db: createDb(),
    blobs: createBlobStore(),
    kms: kms(),
    enqueueRun,
    urlSigningKey: process.env.SILMAS_URL_SIGNING_KEY ?? randomBytes(32).toString("hex"),
    baseUrl: baseUrl(),
  };
  return g.__silmas;
}

export function api() {
  g.__silmasApi ??= createApi(appDeps());
  return g.__silmasApi;
}
