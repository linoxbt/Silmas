import { randomBytes } from "node:crypto";
import { createBlobStore, hostedMode, LocalKms, onNetlify, type Kms } from "@silmas/core";
import { createDb, type Db } from "@silmas/db";
import { createApi, type ApiDeps } from "./api";
import { signDispatch } from "./dispatch";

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
      body: JSON.stringify(signDispatch(process.env.SILMAS_URL_SIGNING_KEY, runId)),
    });
    if (!res.ok) throw new Error(`could not start run ${runId}: background function answered ${res.status}`);
    return;
  }
  const worker = await import("@silmas/worker");
  void worker
    .executeQueuedRun(runId)
    .catch((e: unknown) => console.error(`run ${runId} failed`, e));
}

/**
 * The key that signs blob links and worker dispatches. A hosted deployment must set it: a random key
 * would differ between function instances, so links and dispatches signed by one would fail on another.
 */
function urlSigningKey() {
  const key = process.env.SILMAS_URL_SIGNING_KEY;
  if (key) return key;
  if (hostedMode()) throw new Error("SILMAS_URL_SIGNING_KEY must be set on a hosted deployment");
  return randomBytes(32).toString("hex");
}

export function appDeps(): AppDeps {
  g.__silmas ??= {
    db: createDb(),
    blobs: createBlobStore(),
    kms: kms(),
    enqueueRun,
    urlSigningKey: urlSigningKey(),
    baseUrl: baseUrl(),
    suggestTasks: async (project, input) => {
      const worker = await import("@silmas/worker");
      return worker.suggestTasksForProject(g.__silmas!.db, g.__silmas!.kms, project, input);
    },
  };
  return g.__silmas;
}

export function api() {
  g.__silmasApi ??= createApi(appDeps());
  return g.__silmasApi;
}
