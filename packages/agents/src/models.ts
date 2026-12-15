import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";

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
      return createAnthropic({ apiKey: env.ANTHROPIC_API_KEY })(id);
    case "openai":
      return createOpenAI({ apiKey: env.OPENAI_API_KEY }).responses(id);
    case "google":
      return createGoogleGenerativeAI({ apiKey: env.GEMINI_API_KEY })(id);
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
      return createOpenAI({ apiKey: env.OPENAI_API_KEY }).embeddingModel(id);
    case "google":
      return createGoogleGenerativeAI({ apiKey: env.GEMINI_API_KEY }).embeddingModel(id);
    default:
      throw new Error(`no embedding models for provider "${provider}"`);
  }
}

export const isReferenceModel = (model: string) => model.startsWith("reference/");
