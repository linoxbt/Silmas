import { randomBytes } from "node:crypto";
import type { BlobStore } from "@silmas/core";
import { PrismManager, RecorderClient, startMockServer } from "@silmas/exec";
import type { BuiltSnapshot } from "@silmas/ingest";
import { createRecorderServer, listen, Recorder } from "@silmas/recorder";
import type { TrialTarget } from "./trial";

export interface LocalExecution {
  recorder: RecorderClient;
  target: TrialTarget;
  close: () => Promise<void>;
}

/**
 * In-process execution plane for local runs, tests and the golden suite: an egress recorder plus a
 * mock target for the snapshot's spec. `prism: true` uses Stoplight Prism; otherwise the built-in mock.
 */
export async function startLocalExecution(
  snapshot: BuiltSnapshot,
  opts: { credentialEnv: string; blobs?: BlobStore; prism?: boolean; prismManager?: PrismManager } = { credentialEnv: "API_KEY" },
): Promise<LocalExecution> {
  const signingKey = randomBytes(16).toString("hex");
  const server = createRecorderServer(new Recorder(signingKey, opts.blobs));
  const recorderUrl = await listen(server);
  let upstream: string;
  let stopTarget: () => Promise<void>;
  if (opts.prism) {
    const pm = opts.prismManager ?? new PrismManager();
    const inst = await pm.start(snapshot.manifest.spec.hash, (await snapshotSpecText(snapshot))!);
    upstream = inst.url;
    stopTarget = async () => {
      if (!opts.prismManager) pm.stopAll();
    };
  } else {
    const mock = await startMockServer(snapshot.index);
    upstream = mock.url;
    stopTarget = mock.close;
  }
  return {
    recorder: new RecorderClient(recorderUrl, signingKey),
    target: { upstream, real: false, credentialEnv: opts.credentialEnv, credentialValue: "sk_test_local_mock_key" },
    close: async () => {
      await stopTarget();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function snapshotSpecText(s: BuiltSnapshot) {
  return s.spec.text;
}
