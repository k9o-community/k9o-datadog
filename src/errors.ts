/**
 * k9o-datadog — DATADOG_* error code namespace.
 *
 * Extension errors use their own typed-binding namespace and slug prefix.
 * K9O_* codes are platform-canonical; DATADOG_* codes are extension-emitted.
 *
 * All extension-emitted error codes MUST use the DATADOG_ prefix.
 * Platform error codes (K9O_UNAUTHORIZED, K9O_FORBIDDEN, K9O_VALIDATION_ERROR,
 * K9O_WEBHOOK_SIGNATURE_INVALID, K9O_CONFIG_VALUE_OUT_OF_BOUNDS,
 * K9O_BFF_INTERNAL_ERROR) are emitted by the platform substrate — not this file.
 */

export const DATADOG_ERROR_CODES = {
  /** Datadog API rate-limit hit; per-site quotas apply; caller should retry per Retry-After. */
  API_RATE_LIMITED: "DATADOG_API_RATE_LIMITED",
  /** API key revoked; reactive-detection on outbound call failure; rotation required. */
  API_KEY_REVOKED: "DATADOG_API_KEY_REVOKED",
  /** Outbound call targets a monitor that doesn't exist or was deleted Datadog-side. */
  MONITOR_NOT_FOUND: "DATADOG_MONITOR_NOT_FOUND",
  /** Metric query or logs query is syntactically invalid per Datadog's query parser. */
  QUERY_INVALID: "DATADOG_QUERY_INVALID",
  /** Query time range exceeds Datadog's per-tier max-lookback for this account. */
  QUERY_TIME_RANGE_EXCEEDED: "DATADOG_QUERY_TIME_RANGE_EXCEEDED",
  /** Outbound operation references a resource ID from a different Datadog site than the one locked at install. */
  SITE_MISMATCH: "DATADOG_SITE_MISMATCH",
} as const;

export type DatadogErrorCode =
  (typeof DATADOG_ERROR_CODES)[keyof typeof DATADOG_ERROR_CODES];

/**
 * DatadogExtensionError — typed error for DATADOG_* namespace codes.
 *
 * Callers catch this and map to the appropriate HTTP status + error envelope
 * per the error contract.
 */
export class DatadogExtensionError extends Error {
  readonly code: DatadogErrorCode;
  readonly retryAfterSeconds: number | null;

  constructor(
    code: DatadogErrorCode,
    message: string,
    options?: { retryAfterSeconds?: number; cause?: unknown },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "DatadogExtensionError";
    this.code = code;
    this.retryAfterSeconds = options?.retryAfterSeconds ?? null;
  }
}

/**
 * HTTP status code per the error contract.
 */
export function httpStatusForCode(code: DatadogErrorCode): number {
  switch (code) {
    case DATADOG_ERROR_CODES.API_RATE_LIMITED:
      return 503;
    case DATADOG_ERROR_CODES.API_KEY_REVOKED:
      return 401;
    case DATADOG_ERROR_CODES.MONITOR_NOT_FOUND:
      return 404;
    case DATADOG_ERROR_CODES.QUERY_INVALID:
      return 400;
    case DATADOG_ERROR_CODES.QUERY_TIME_RANGE_EXCEEDED:
      return 400;
    case DATADOG_ERROR_CODES.SITE_MISMATCH:
      return 422;
    default:
      return 500;
  }
}
