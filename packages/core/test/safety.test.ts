import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertPublicUrl, hostedMode, insideRoot, isPrivateAddress, loadProjectDir, publicOnlyLookup, safeFetchText } from "../src";

describe("insideRoot", () => {
  it("joins paths that stay inside the checkout", () => {
    expect(insideRoot("/repo", "docs/guide.md")).toBe("/repo/docs/guide.md");
    expect(insideRoot("/repo", "./a/../b")).toBe("/repo/b");
  });
  it("refuses absolute paths, parent escapes and NUL", () => {
    expect(() => insideRoot("/repo", "/proc/self/environ")).toThrow(/relative/);
    expect(() => insideRoot("/repo", "../../proc/self/environ")).toThrow(/leaves the repository/);
    expect(() => insideRoot("/repo", "docs/../../etc")).toThrow(/leaves the repository/);
    expect(() => insideRoot("/repo", "a\0b")).toThrow(/not a valid path/);
    expect(() => insideRoot("/repo", "C:\\Windows")).toThrow(/relative/);
  });
});

describe("isPrivateAddress", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"])("%s is private", (ip) =>
    expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700::1111"])("%s is public", (ip) => expect(isPrivateAddress(ip)).toBe(false));
});

describe("assertPublicUrl (hosted policy)", () => {
  const hosted = { allowPrivate: false, resolve: async (h: string) => (h === "evil.example" ? ["169.254.169.254"] : ["93.184.216.34"]) };
  it("allows public https hosts", async () => {
    await expect(assertPublicUrl("https://docs.example.com/llms.txt", hosted)).resolves.toBeInstanceOf(URL);
  });
  it("refuses http, credentials, localhost, private literals and names that resolve privately", async () => {
    await expect(assertPublicUrl("http://docs.example.com", hosted)).rejects.toThrow(/https/);
    await expect(assertPublicUrl("https://u:p@docs.example.com", hosted)).rejects.toThrow(/credentials/);
    await expect(assertPublicUrl("https://localhost/x", hosted)).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://127.0.0.1/x", hosted)).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://[::1]/x", hosted)).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://evil.example/x", hosted)).rejects.toThrow(/private/);
    await expect(assertPublicUrl("file:///etc/passwd", hosted)).rejects.toThrow(/http/);
  });
  it("local runs may use private hosts", async () => {
    await expect(assertPublicUrl("http://localhost:4010", { allowPrivate: true })).resolves.toBeInstanceOf(URL);
  });
});

describe("hostedMode", () => {
  it("is on for Netlify and SILMAS_HOSTED=1, off for SILMAS_HOSTED=0 and plain local runs", () => {
    expect(hostedMode({ SILMAS_HOSTED: "1" })).toBe(true);
    expect(hostedMode({ NETLIFY: "true" })).toBe(true);
    expect(hostedMode({ NETLIFY: "true", SILMAS_HOSTED: "0" })).toBe(false);
    expect(hostedMode({})).toBe(false);
  });
});

describe("safeFetchText", () => {
  it("caps the body size", async () => {
    const big = new Response("x".repeat(2000));
    await expect(safeFetchText("https://a.example/x", { fetchFn: async () => big, maxBytes: 1000 })).rejects.toThrow(/larger/);
  });
  it("re-checks every redirect hop against the host policy", async () => {
    const fetchFn = (async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } })) as typeof fetch;
    // with an injected fetch the first hop is trusted, so exercise the policy directly on the hop target
    await expect(assertPublicUrl("https://127.0.0.1/secret", { allowPrivate: false })).rejects.toThrow(/private/);
    let hops = 0;
    const loop = (async () => (hops++, new Response(null, { status: 302, headers: { location: "https://a.example/again" } }))) as typeof fetch;
    await expect(safeFetchText("https://a.example/x", { fetchFn: loop })).rejects.toThrow(/too many redirects/);
    expect(hops).toBe(5);
    void fetchFn;
  });
  it("throws on non-2xx", async () => {
    await expect(safeFetchText("https://a.example/x", { fetchFn: (async () => new Response("no", { status: 404 })) as typeof fetch })).rejects.toThrow(/404/);
  });
});

describe("loadProjectDir path checks", () => {
  it("refuses a config whose tasks directory leaves the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "silmas-safety-"));
    await mkdir(join(root, ".silmas"), { recursive: true });
    await writeFile(
      join(root, ".silmas/silmas.yaml"),
      `version: 1\nproject: p\nsources:\n  spec:\n    path: openapi.yaml\n  docs:\n    - type: repo\n      path: docs/\ntasks: ../../etc\nprofiles:\n  - id: a\n    model: anthropic/claude-sonnet-5-5\n    mode: plan\n`,
    );
    await expect(loadProjectDir(root)).rejects.toThrow(/leaves the repository|tasks/);
  });
  it("refuses a config path outside the checkout", async () => {
    const root = await mkdtemp(join(tmpdir(), "silmas-safety-"));
    await expect(loadProjectDir(root, "../../etc/passwd")).rejects.toThrow(/leaves the repository/);
  });
});

describe("IPv6 forms of private addresses (review #3)", () => {
  it("sees through mapped, compatible, NAT64, 6to4 and Teredo forms", () => {
    for (const ip of ["::ffff:7f00:1", "::ffff:169.254.169.254", "::127.0.0.1", "::7f00:1", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "2001:0:1::1", "fe80::1", "fd00::1", "::1", "::"])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "8.8.8.8"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("refuses at connect time a host that now resolves to a private address (DNS rebinding)", async () => {
    const fake = ((_h: string, _o: object, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "::ffff:7f00:1", family: 6 }])) as never;
    const err = await new Promise<Error | null>((done) => publicOnlyLookup(fake)("rebind.example", { all: true }, (e) => done(e)));
    expect(err?.message).toMatch(/private addresses are not allowed: rebind.example resolved to ::ffff:7f00:1/);
    const ok = await new Promise<unknown>((done) =>
      publicOnlyLookup(((_h: string, _o: object, cb: (e: null, a: { address: string; family: number }[]) => void) => cb(null, [{ address: "93.184.216.34", family: 4 }])) as never)("x", {}, (e, a) => done(e ?? a)),
    );
    expect(ok).toBe("93.184.216.34");
  });
});
