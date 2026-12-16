import { ErrorCode } from "./error-codes.js";

/** The HTTP status each gateway error code maps to. */
const STATUS_BY_CODE: Record<ErrorCode, number> = {
  [ErrorCode.ROUTE_NOT_FOUND]: 404,
  [ErrorCode.BAD_REQUEST]: 400,
  [ErrorCode.BAD_GATEWAY]: 502,
  [ErrorCode.GATEWAY_TIMEOUT]: 504,
  [ErrorCode.INTERNAL_ERROR]: 500,
  [ErrorCode.CLIENT_CLOSED_REQUEST]: 499, // nginx's convention for this case
  [ErrorCode.PAYLOAD_TOO_LARGE]: 413,
  [ErrorCode.METHOD_NOT_SUPPORTED]: 501,
};

/**
 * An error the gateway itself generates, as opposed to a downstream response.
 *
 * Its `message` is sent to the client, so it must be safe to expose: never
 * put internal hostnames, stack traces or upstream URLs in it. Put those in
 * `cause`, which is logged but never sent.
 */
export class GatewayError extends Error {
  override name = "GatewayError";
  readonly code: ErrorCode;
  readonly statusCode: number;

  constructor(code: ErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}