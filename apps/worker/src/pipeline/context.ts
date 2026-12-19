import type { Db } from "@silmas/db";
import type { BlobStore, Stage } from "@silmas/core";
import type { runs } from "@silmas/db";

export type RunRow = typeof runs.$inferSelect;

/** Everything a stage needs. Stage-specific services are added by later phases. */
export interface PipelineDeps {
  db: Db;
  blobs: BlobStore;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /** hand a run that ran out of time to a fresh worker (re-dispatch); absent where there is no time limit */
  continueRun?: (runId: string) => Promise<void>;
  /** Extra services, filled in as stages gain real implementations. */
  services?: Record<string, unknown>;
}

export interface StageContext extends PipelineDeps {
  run: RunRow;
  /** true once the run was cancelled or another worker took it: stop starting work */
  shouldStop?: () => boolean;
  /** Outputs of the stages already completed in this run, keyed by stage. */
  outputs: Partial<Record<Stage, Record<string, unknown>>>;
}

export type StageHandler = (ctx: StageContext) => Promise<Record<string, unknown>>;
export type StageHandlers = Record<Stage, StageHandler>;

/** Build a full handler map from one function per stage. */
export function handlersFrom(make: (stage: import("@silmas/core").Stage) => StageHandler): StageHandlers {
  const out = {} as StageHandlers;
  for (const s of (["ingest", "select", "trials", "verify", "regress", "attribute", "report"] as const)) out[s] = make(s);
  return out;
}
