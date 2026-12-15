import { validate, dereference, upgrade } from "@scalar/openapi-parser";
import { sha256 } from "@silmas/core";

export type OpenApiDoc = {
  openapi: string;
  info?: { title?: string; version?: string };
  servers?: { url: string }[];
  paths?: Record<string, Record<string, any>>;
  components?: Record<string, any>;
  security?: Record<string, string[]>[];
  [k: string]: unknown;
};

export interface LoadedSpec {
  /** dereferenced OpenAPI 3.1 document */
  doc: OpenApiDoc;
  /** original text, stored in the snapshot */
  text: string;
  hash: string;
  version: string;
}

export class SpecError extends Error {
  constructor(message: string, readonly errors: unknown[] = []) {
    super(message);
  }
}

/** Validate, upgrade (Swagger 2.0 / OpenAPI 3.0 to 3.1) and dereference a spec (spec 6.1). */
export async function loadSpec(text: string): Promise<LoadedSpec> {
  const v = await validate(text);
  if (!v.valid) {
    const errs = v.errors ?? [];
    throw new SpecError(
      `invalid OpenAPI spec: ${errs.map((e: any) => e.message ?? String(e)).slice(0, 5).join("; ")}`,
      errs,
    );
  }
  const up = upgrade(text);
  const d = await dereference(up.specification as any);
  if (d.errors?.length) throw new SpecError("could not dereference spec", d.errors);
  return { doc: d.schema as OpenApiDoc, text, hash: sha256(text), version: String(up.version) };
}
