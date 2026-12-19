import { describe, expect, it } from "vitest";
import { loadLlmsTxt } from "../src";

function site(pages: Record<string, string>) {
  const asked: string[] = [];
  const fetchFn = (async (u: string) => {
    asked.push(u);
    const body = pages[u];
    return body === undefined ? new Response("missing", { status: 404 }) : new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  return { fetchFn, asked };
}

describe("llms.txt formats (M15)", () => {
  it("follows .md links and extensionless links through their Markdown twin", async () => {
    const { fetchFn } = site({
      "https://docs.acme.dev/llms.txt": "# Acme\n- [Customers](https://docs.acme.dev/guides/customers.md)\n- [Refunds](/guides/refunds)\n- [Logo](/logo.png)\n- [Elsewhere](https://other.dev/x)",
      "https://docs.acme.dev/guides/customers.md": "# Customers",
      "https://docs.acme.dev/guides/refunds.md": "# Refunds",
    });
    const pages = await loadLlmsTxt("https://docs.acme.dev/llms.txt", fetchFn);
    expect(pages.map((p) => p.url)).toEqual(["https://docs.acme.dev/llms.txt", "https://docs.acme.dev/guides/customers.md", "https://docs.acme.dev/guides/refunds.md"]);
  });

  it("skips an HTML page with no Markdown twin", async () => {
    const { fetchFn } = site({
      "https://docs.acme.dev/llms.txt": "- [Home](/home)",
      "https://docs.acme.dev/home": "<!doctype html><html></html>",
    });
    const pages = await loadLlmsTxt("https://docs.acme.dev/llms.txt", fetchFn);
    expect(pages.map((p) => p.url)).toEqual(["https://docs.acme.dev/llms.txt"]);
  });

  it("reads llms-full.txt as one document, and falls back to it from an index with no pages", async () => {
    const { fetchFn } = site({ "https://docs.acme.dev/llms-full.txt": "# All of it", "https://docs.acme.dev/llms.txt": "# Acme API\nNo links here." });
    expect((await loadLlmsTxt("https://docs.acme.dev/llms-full.txt", fetchFn)).map((p) => p.content)).toEqual(["# All of it"]);
    expect((await loadLlmsTxt("https://docs.acme.dev/llms.txt", fetchFn)).map((p) => p.url)).toEqual(["https://docs.acme.dev/llms.txt", "https://docs.acme.dev/llms-full.txt"]);
  });
});
