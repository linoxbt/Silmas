/** One captured request/response pair, as stored by the egress recorder (spec 6.4). */
export interface CapturedRequest {
  method: string;
  url: string;
  /** header pairs in order; names as sent */
  headers: [string, string][];
  body: string | null;
}

export interface CapturedResponse {
  status: number;
  headers: [string, string][];
  body: string | null;
}

export interface CapturedExchange {
  trialId: string;
  step: number;
  request: CapturedRequest;
  /** null when the recorder refused or the upstream failed before responding */
  response: CapturedResponse | null;
  /** set when the recorder refused the request (host not allowlisted) */
  refused?: string;
  startedAt: number;
  durationMs: number;
}

export const headerValue = (h: [string, string][], name: string) =>
  h.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
