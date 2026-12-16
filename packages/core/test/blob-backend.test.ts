import { describe, expect, it } from "vitest";
import { createBlobStore, FsBlobStore, NetlifyBlobStore } from "../src";

describe("createBlobStore", () => {
  it("uses the filesystem by default and whenever BLOB_DIR is set", () => {
    expect(createBlobStore({})).toBeInstanceOf(FsBlobStore);
    expect(createBlobStore({ NETLIFY: "true", BLOB_DIR: "/tmp/x" })).toBeInstanceOf(FsBlobStore);
  });
  it("uses Netlify Blobs on Netlify or when asked", () => {
    expect(createBlobStore({ NETLIFY: "true" })).toBeInstanceOf(NetlifyBlobStore);
    expect(createBlobStore({ SILMAS_BLOB_BACKEND: "netlify" })).toBeInstanceOf(NetlifyBlobStore);
  });
  it("rejects keys that climb out of the store", async () => {
    await expect(new NetlifyBlobStore().get("../secret")).rejects.toThrow(/invalid blob key/);
  });
});
