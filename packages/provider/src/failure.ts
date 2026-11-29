import type { ProviderEvent, ProviderFailureCode } from "@agent-compositor/core";

const wireCodes = new Map<string, ProviderFailureCode>([
  ["context_length_exceeded", "context_overflow"],
  ["exceed_context_size_error", "context_overflow"],
  ["request_too_large", "request_too_large"],
  ["rate_limit_error", "rate_limit"],
  ["rate_limit_exceeded", "rate_limit"],
  ["insufficient_quota", "rate_limit"],
  ["resource_exhausted", "rate_limit"],
  ["authentication_error", "authentication"],
  ["permission_error", "authentication"],
  ["invalid_api_key", "authentication"],
  ["unauthenticated", "authentication"],
  ["permission_denied", "authentication"],
  ["billing_error", "billing_error"],
  ["model_not_found", "model_not_found"],
  ["invalid_request_error", "invalid_request"],
  ["invalid_prompt", "invalid_request"],
  ["invalid_argument", "invalid_request"],
  ["failed_precondition", "invalid_request"],
  ["not_found_error", "invalid_request"],
  ["not_found", "invalid_request"],
  ["api_error", "server_error"],
  ["server_error", "server_error"],
  ["overloaded_error", "overloaded"],
  ["internal", "server_error"],
  ["unavailable", "server_error"],
]);

// Some compatible servers only provide a generic invalid-request code for
// context overflow. Require that the diagnostic itself names the token limit.
const contextDiagnostics = [
  /^prompt is too long:\s*[\d,]+\s+tokens?\s*>\s*[\d,]+\b/i,
  /^(?:this model's )?maximum context length is [\d,]+ tokens?\b/i,
  /^input length \([\d,]+\) exceeds model's maximum context length \([\d,]+\)/i,
  /^(?:the )?request(?: \([\d,]+ tokens?\))? exceeds the available context size\b/i,
  /^(?:the )?input token count \([\d,]+\) exceeds the maximum number of tokens allowed \([\d,]+\)/i,
  /^unable to submit request because the input token count is [\d,]+ but (?:the )?model only supports up to [\d,]+\b/i,
];

function classify(details: unknown, httpStatus?: number): ProviderFailureCode | undefined {
  const wire = details && typeof details === "object"
    ? details as Record<string, unknown>
    : undefined;
  const status = httpStatus ?? (typeof wire?.code === "number" ? wire.code : undefined);
  if (status === 401 || status === 403) return "authentication";
  if (status === 413) return "request_too_large";
  if (status === 529) return "overloaded";

  const codes = [wire?.code, wire?.type, wire?.status];
  const mapped = codes.map(code => typeof code === "string" ? wireCodes.get(code.toLowerCase()) : undefined);
  const specific = mapped.find(code => code !== undefined && code !== "invalid_request");
  if (status === 429 && specific !== "billing_error" && specific !== "overloaded") return "rate_limit";
  if (specific) return specific;

  const message = typeof details === "string" ? details : wire?.message;
  if (
    (status === undefined || status === 400 || status === 422) &&
    typeof message === "string" &&
    contextDiagnostics.some(pattern => pattern.test(message.trimStart()))
  ) return "context_overflow";

  if (mapped.includes("invalid_request")) return "invalid_request";
  if (status !== undefined && status >= 500 && status < 600) return "server_error";
  if (status !== undefined && status >= 400 && status < 500 && status !== 408) return "invalid_request";
}

export function httpFailureDetails(body: string): unknown {
  try {
    const payload: unknown = JSON.parse(body);
    return payload && typeof payload === "object" && "error" in payload ? payload.error : payload;
  } catch {
    return body;
  }
}

export function providerFailure(
  error: string,
  details: unknown,
  httpStatus?: number,
): Extract<ProviderEvent, { type: "finish" }> {
  const errorCode = classify(details, httpStatus);
  return { type: "finish", reason: "error", error, ...(errorCode ? { errorCode } : {}) };
}
