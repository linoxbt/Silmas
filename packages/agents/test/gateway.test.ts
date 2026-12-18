import { describe, expect, it } from "vitest";
import { anthropicBaseUrl, geminiBaseUrl, openaiBaseUrl, openrouterBaseUrl, resolveModel } from "../src/models";

describe("AI Gateway base URLs", () => {
  it("adds the /v1 the AI SDK expects to an Anthropic SDK base URL", () => {
    expect(anthropicBaseUrl({ ANTHROPIC_BASE_URL: "https://site.netlify.app/.netlify/ai/anthropic" })).toBe(
      "https://site.netlify.app/.netlify/ai/anthropic/v1",
    );
    expect(anthropicBaseUrl({ ANTHROPIC_BASE_URL: "https://api.anthropic.com/v1/" })).toBe("https://api.anthropic.com/v1");
    expect(anthropicBaseUrl({})).toBeUndefined();
  });
  it("keeps OpenAI and Gemini base URLs in the form their SDKs use", () => {
    expect(openaiBaseUrl({ OPENAI_BASE_URL: "https://gw.example/openai/v1/" })).toBe("https://gw.example/openai/v1");
    expect(openaiBaseUrl({})).toBeUndefined();
    expect(geminiBaseUrl({ GOOGLE_GEMINI_BASE_URL: "https://gw.example/gemini" })).toBe("https://gw.example/gemini/v1beta");
  });
  it("sends openrouter/ models to OpenRouter under OpenRouter's model name", () => {
    expect(openrouterBaseUrl({})).toBe("https://openrouter.ai/api/v1");
    const m = resolveModel("openrouter/openai/gpt-5.5", { OPENROUTER_API_KEY: "sk-or-test" });
    expect(m.modelId).toBe("openai/gpt-5.5");
    expect(m.provider).toContain("openrouter");
    expect(() => resolveModel("openrouter/openai/gpt-5.5", {})).toThrow(/OPENROUTER_API_KEY/);
  });
  it("falls back to OpenRouter when only an OpenRouter key is set", () => {
    const env = { OPENROUTER_API_KEY: "sk-or-test" };
    expect(resolveModel("openai/gpt-5.5", env).modelId).toBe("openai/gpt-5.5");
    expect(resolveModel("anthropic/claude-sonnet-5-5", env).modelId).toBe("anthropic/claude-sonnet-5.5");
    expect(resolveModel("openai/gpt-5.5", { ...env, OPENAI_API_KEY: "sk-test" }).modelId).toBe("gpt-5.5");
  });
});
