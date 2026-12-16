import { ErrorCode } from "../errors/error-codes.js";
import { GatewayError } from "../errors/gateway-error.js";

/** The downstream did not answer in time. Maps to 504. */
const TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT", // TCP connect took too long
  "UND_ERR_HEADERS_TIMEOUT", // no response headers in time
  "UND_ERR_BODY_TIMEOUT", // body stalled between chunks
  "ETIMEDOUT", // OS-level connect timeout
]);

/** The downstream could not be reached, or dropped the connection. Maps to 502. */
const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED", // nothing listening on that port
  "ENOTFOUND", // DNS: name does not exist
  "EAI_AGAIN", // DNS: temporary lookup failure
  "ECONNRESET", // connection reset by the peer
  "EPIPE", // peer closed while we were writing
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET", // undici: socket closed unexpectedly
]);

/**
 * Finds the error code on an error, following the `cause` chain.
 *
 * undici and Node attach the code to different layers depending on the
 * failure (for example, `localhost` resolving to both IPv6 and IPv4 produces
 * an AggregateError that carries the code on the outer error), so we check
 * every layer, with a depth limit to guard against cycles.
 */
export function getErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = current.cause;
  }
  return undefined;
}

/**
 * Turns a failure from the undici request into a GatewayError, or returns
 * null when the failure isn't one we recognize.
 *
 * Null means "don't guess": the caller rethrows the original error, which
 * becomes a generic 500 and is logged in full. The original error is kept
 * as `cause` so it reaches the logs but never the client.
 *
 * Pure function, no I/O, so it can be unit tested with fake errors.
 */
export function mapUpstreamError(error: unknown): GatewayError | null {
  const code = getErrorCode(error);
  if (code === undefined) return null;

  if (TIMEOUT_CODES.has(code)) {
    return new GatewayError(
      ErrorCode.GATEWAY_TIMEOUT,
      "Upstream service did not respond in time",
      { cause: error },
    );
  }

  if (UNREACHABLE_CODES.has(code)) {
    return new GatewayError(
      ErrorCode.BAD_GATEWAY,
      "Upstream service is unreachable",
      { cause: error },
    );
  }

  return null;
}