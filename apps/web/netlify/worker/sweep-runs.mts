/**
 * Scheduled every 10 minutes (netlify.toml). Recovers runs whose worker died: resumes them in a
 * fresh background function, re-dispatches queued runs nobody picked up, and fails what can't be
 * saved, so no run sits on "running" forever; and starts baselines whose `triggers.schedule` fell due.
 * Scheduled functions get 30 s, so this only dispatches.
 */
export default async () => {
  const worker = await import("@silmas/worker");
  const { createDb } = await import("@silmas/db");
  const db = createDb();
  try {
    await worker.installGitHubIntegration(db);
    const r = await worker.sweepRuns(db, { dispatch: (id) => worker.dispatchRun(id) });
    const scheduled = await worker.scheduleRuns(db, { dispatch: (id) => worker.dispatchRun(id) });
    const { createBlobStore } = await import("@silmas/core");
    const retention = await worker.pruneOldTranscripts(db, createBlobStore());
    console.log("sweep-runs", r, "scheduled", scheduled, "retention", retention);
  } finally {
    await db.$client.end({ timeout: 5 }).catch(() => {});
  }
};
