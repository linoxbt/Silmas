import type { CapturedExchange } from "@silmas/core";
import type { OperationIndex } from "@silmas/ingest";
import { parseJson, type VerifiedExchange } from "./assertions";
import { validateRequest, type ValidateOptions } from "./validator";

/** Validate every captured exchange of a trial. */
export function verifyExchanges(index: OperationIndex, exchanges: CapturedExchange[], opts: ValidateOptions = {}): VerifiedExchange[] {
  return [...exchanges]
    .sort((a, b) => a.step - b.step)
    .map((exchange) => ({
      exchange,
      validation: validateRequest(index, exchange.request, opts),
      responseBody: parseJson(exchange.response?.body),
    }));
}
