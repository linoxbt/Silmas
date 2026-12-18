import { describe, expect, it } from "vitest";
import { anthropicBaseUrl, geminiBaseUrl, openaiBaseUrl } from "../src/models";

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
});
