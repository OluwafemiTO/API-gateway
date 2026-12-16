/**
 * Machine-readable error codes returned to clients in the `error.code` field.
 * Clients branch on these. The human-readable message may change, so the
 * codes are the stable contract.
 */
export const ErrorCode = {
  /** No configured route rule matches the request path. */
  ROUTE_NOT_FOUND: "ROUTE_NOT_FOUND",
  /** The request itself was rejected by Fastify (malformed, too large...). */
  BAD_REQUEST: "BAD_REQUEST",
  /** Downstream unreachable: refused, DNS failure, reset. (M6) */
  BAD_GATEWAY: "BAD_GATEWAY",
  /** Downstream did not answer in time. (M6) */
  GATEWAY_TIMEOUT: "GATEWAY_TIMEOUT",
  /** Unexpected bug inside the gateway. */
  INTERNAL_ERROR: "INTERNAL_ERROR",
  /** The client closed the connection before we could answer. Only logged, never delivered (nobody is listening). */
  CLIENT_CLOSED_REQUEST: "CLIENT_CLOSED_REQUEST",
  /** The request body is larger than the configured limit. */
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  /** The HTTP method is not one this gateway proxies (for example WebDAV methods). */
  METHOD_NOT_SUPPORTED: "METHOD_NOT_SUPPORTED",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];