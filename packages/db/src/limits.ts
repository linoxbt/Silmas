import { hostedMode } from "@silmas/core";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db } from "./client";
import { runs, usageEvents } from "./schema";

/**
 * Spending and rate limits. Every trial spends real model tokens, so the hosted service caps what
 * one organization can start and spend. 0 means no limit; local runs have none unless set.
 */
export interface RunLimits {
  /** queued or running runs one organization may have at once */
  maxActiveRuns: number;
  /** model spend per organization over the last 24 hours, in USD */
  orgDailyBudgetUsd: number;
  /** model spend per run, in USD */
  runBudgetUsd: number;
}

const num = (v: string | undefined, fallback: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : fallback);

export function runLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RunLimits {
  const hosted = hostedMode(env);
  return {
    maxActiveRuns: num(env.SILMAS_MAX_ACTIVE_RUNS, hosted ? 3 : 0),
    orgDailyBudgetUsd: num(env.SILMAS_ORG_DAILY_BUDGET_USD, hosted ? 50 : 0),
    runBudgetUsd: num(env.SILMAS_RUN_BUDGET_USD, hosted ? 25 : 0),
  };
}

/** Model spend recorded for an organization in the last 24 hours. */
export async function orgSpendLast24h(db: Db, orgId: string): Promise<number> {
  const [r] = await db
    .select({ total: sql<number>`coalesce(sum(${usageEvents.costUsd}), 0)`.mapWith(Number) })
    .from(usageEvents)
    .where(and(eq(usageEvents.orgId, orgId), gt(usageEvents.createdAt, sql`now() - interval '24 hours'`)));
  return r?.total ?? 0;
}

export type Admission = { ok: true } | { ok: false; reason: string };

/** May this organization start another run now? */
export async function admitRun(db: Db, orgId: string, limits: RunLimits = runLimitsFromEnv()): Promise<Admission> {
  if (limits.maxActiveRuns) {
    const [r] = await db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(runs)
      .where(and(eq(runs.orgId, orgId), inArray(runs.status, ["queued", "running"])));
    const n = r?.n ?? 0;
    if (n >= limits.maxActiveRuns) return { ok: false, reason: `this organization already has ${n} runs queued or running (limit ${limits.maxActiveRuns}); try again when one finishes` };
  }
  if (limits.orgDailyBudgetUsd) {
    const spent = await orgSpendLast24h(db, orgId);
    if (spent >= limits.orgDailyBudgetUsd)
      return { ok: false, reason: `this organization spent $${spent.toFixed(2)} on model calls in the last 24 hours (limit $${limits.orgDailyBudgetUsd}); try again later` };
  }
  return { ok: true };
}

/**
 * Check the limits and create the run in one step. Concurrent requests for one organization are
 * serialized by a transaction-scoped advisory lock, so two of them can't both see room for one more run.
 */
export async function admitAndCreateRun(
  db: Db,
  values: typeof runs.$inferInsert,
  limits: RunLimits = runLimitsFromEnv(),
): Promise<{ ok: true; run: typeof runs.$inferSelect } | { ok: false; reason: string }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"silmas-admit:" + values.orgId}))`);
    const admit = await admitRun(tx as unknown as Db, values.orgId, limits);
    if (!admit.ok) return admit;
    const [run] = await tx.insert(runs).values(values).returning();
    return { ok: true as const, run: run! };
  });
}
