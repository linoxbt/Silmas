import { createHmac } from "node:crypto";

/** Proof that a background-run request came from this app (checked by the Netlify function). */
export const runDispatchSignature = (key: string, runId: string) =>
  createHmac("sha256", key).update(`execute-run\n${runId}`).digest("hex");
