import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";

/**
 * Provider base URLs. Netlify's AI Gateway injects ANTHROPIC_BASE_URL and OPENAI_BASE_URL next to
 * the keys, in the form the providers' own SDKs read. The Anthropic SDK appends /v1/messages to its
 * base while the AI SDK appends /messages, so /v1 is added here; the OpenAI forms already match.
 */
export function anthropicBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const b = env.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, "");
  return b ? (/\/v1$/.test(b) ? b : `${b}/v1`) : undefined;
}
export function openaiBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OPENAI_BASE_URL?.trim().replace(/\/+$/, "") || undefined;
}
export function geminiBaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const b = env.GOOGLE_GEMINI_BASE_URL?.trim().replace(/\/+$/, "");
  return b ? (/\/v1(beta)?$/.test(b) ? b : `${b}/v1beta`) : undefined;
}

/**
 * Resolve a profile's `provider/model-id` to an AI SDK model. With AI_GATEWAY_API_KEY set, the string
 * is passed to the AI Gateway; otherwise the provider's own SDK is used with its key. Model IDs are
 * pinned per baseline in configuration (spec 6.3), never hard-coded here.
 */
export function resolveModel(model: string, env: NodeJS.ProcessEnv = process.env): any {
  const [provider, ...rest] = model.split("/");
  const id = rest.join("/");
  if (env.AI_GATEWAY_API_KEY) return model;
  switch (provider) {
    case "anthropic":
      return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY, baseURL: anthropicBaseUrl(env) })(id);
    case "openai":
      return createOpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: openaiBaseUrl(env) }).responses(id);
    case "google":
      return createGoogleGenerativeAI({ apiKey: env.GEMINI_API_KEY, baseURL: geminiBaseUrl(env) })(id);
    default:
      throw new Error(`unknown model provider "${provider}" in "${model}"`);
  }
}

/** Embedding model for provider/model ids (spec 11: provider embedding model, configurable). */
export function resolveEmbeddingModel(model: string, env: NodeJS.ProcessEnv = process.env): any {
  const [provider, ...rest] = model.split("/");
  const id = rest.join("/");
  if (env.AI_GATEWAY_API_KEY) return model;
  switch (provider) {
    case "openai":
      return createOpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: openaiBaseUrl(env) }).embeddingModel(id);
    case "google":
      return createGoogleGenerativeAI({ apiKey: env.GEMINI_API_KEY, baseURL: geminiBaseUrl(env) }).embeddingModel(id);
    default:
      throw new Error(`no embedding models for provider "${provider}"`);
  }
}

export const isReferenceModel = (model: string) => model.startsWith("reference/");
