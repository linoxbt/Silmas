import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "./client";
import { runs } from "./schema";

/** Cancel a queued or running run. A running worker notices at its next heartbeat and stops starting trials. */
export async function cancelRun(db: Db, runId: string) {
  const [row] = await db
    .update(runs)
    .set({ status: "cancelled", finishedAt: new Date(), error: "cancelled" })
    .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"])))
    .returning();
  return row;
}

/** Put a failed run back in the queue; it resumes from the stage that failed, keeping completed ones. */
export async function retryRun(db: Db, runId: string) {
  const [row] = await db
    .update(runs)
    .set({ status: "queued", error: null, finishedAt: null, conclusion: null, leaseOwner: null, leaseUntil: null, heartbeatAt: new Date() })
    .where(and(eq(runs.id, runId), eq(runs.status, "failed")))
    .returning();
  return row;
}

