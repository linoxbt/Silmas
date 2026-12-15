import { randomBytes } from "node:crypto";
import type { BlobStore } from "@silmas/core";
import { PrismManager, RecorderClient, startMockServer } from "@silmas/exec";
import type { BuiltSnapshot } from "@silmas/ingest";
import { createRecorderServer, listen, MitmCa, Recorder } from "@silmas/recorder";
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
  opts: {
    credentialEnv: string;
    blobs?: BlobStore;
    prism?: boolean;
    prismManager?: PrismManager;
    /** a customer sandbox instead of a mock: requests go upstream with the real test credential */
    sandbox?: { baseUrl: string; credential: string };
  } = { credentialEnv: "API_KEY" },
): Promise<LocalExecution> {
  const signingKey = randomBytes(16).toString("hex");
  const ca = new MitmCa();
  const server = createRecorderServer(new Recorder(signingKey, opts.blobs), { ca });
  const recorderUrl = await listen(server);
  let upstream: string;
  let stopTarget: () => Promise<void>;
  if (opts.sandbox) {
    upstream = opts.sandbox.baseUrl;
    stopTarget = async () => {};
  } else if (opts.prism) {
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
    target: {
      upstream,
      real: !!opts.sandbox,
      credentialEnv: opts.credentialEnv,
      credentialValue: opts.sandbox?.credential ?? "sk_test_local_mock_key",
      caPath: ca.caPath,
    },
    close: async () => {
      await stopTarget();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      ca.dispose();
    },
  };
}

async function snapshotSpecText(s: BuiltSnapshot) {
  return s.spec.text;
}
