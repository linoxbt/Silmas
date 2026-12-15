import { FsBlobStore } from "@silmas/core";
import { Recorder } from "./recorder";
import { createRecorderServer, listen } from "./server";
import { MitmCa } from "./mitm";

const key = process.env.RECORDER_SIGNING_KEY;
if (!key) throw new Error("RECORDER_SIGNING_KEY is required");
const recorder = new Recorder(key, new FsBlobStore(process.env.BLOB_DIR ?? ".silmas-data/blobs"));
const ca = new MitmCa();
const url = await listen(createRecorderServer(recorder, { ca }), Number(process.env.PORT ?? 8787), process.env.HOST ?? "0.0.0.0");
console.log(`silmas recorder listening on ${url}\nCode-mode sandboxes must trust ${ca.caPath} (NODE_EXTRA_CA_CERTS)`);
