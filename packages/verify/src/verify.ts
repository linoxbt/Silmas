import type { CapturedExchange } from "@silmas/core";
import type { OperationIndex } from "@silmas/ingest";
import { parseJson, type VerifiedExchange } from "./assertions";
import { validateRequest, validateResponse, type ValidateOptions } from "./validator";

/**
 * Validate every captured exchange of a trial. With `checkResponses` (a real sandbox upstream), each
 * response to a matched operation is also checked against the spec.
 */
export function verifyExchanges(index: OperationIndex, exchanges: CapturedExchange[], opts: ValidateOptions & { checkResponses?: boolean } = {}): VerifiedExchange[] {
  return [...exchanges]
    .sort((a, b) => a.step - b.step)
    .map((exchange) => {
      const validation = validateRequest(index, exchange.request, opts);
      const responseIssues =
        opts.checkResponses && validation.op && exchange.response && !exchange.refused ? validateResponse(validation.op, exchange.response) : undefined;
      return { exchange, validation, responseBody: parseJson(exchange.response?.body), ...(responseIssues?.length ? { responseIssues } : {}) };
    });
}
