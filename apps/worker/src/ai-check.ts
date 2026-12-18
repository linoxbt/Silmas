import { resolveModel } from "@silmas/agents";
import { generateText } from "ai";

export interface ModelCheck {
  model: string;
  ok: boolean;
  reply?: string;
  served_by?: string;
  error?: string;
  ms: number;
}

/** One tiny request per model, to show the models a project names can be reached from here. */
export async function checkModels(models: string[], env: NodeJS.ProcessEnv = process.env): Promise<ModelCheck[]> {
  return Promise.all(
    models.map(async (model) => {
      const t0 = Date.now();
      try {
        const r = await generateText({ model: resolveModel(model, env), prompt: "Reply with the single word: ready", maxOutputTokens: 64 });
        return { model, ok: true, reply: r.text.trim().slice(0, 40), served_by: r.response?.modelId, ms: Date.now() - t0 };
      } catch (e) {
        return { model, ok: false, error: String((e as Error)?.message ?? e).slice(0, 300), ms: Date.now() - t0 };
      }
    }),
  );
}
