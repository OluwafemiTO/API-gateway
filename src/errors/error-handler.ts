import type { FastifyReply, FastifyRequest } from "fastify";
import { ErrorCode } from "./error-codes.js";
import { GatewayError } from "./gateway-error.js";

/**
 * The single place where errors become responses (FR-16).
 *
 * Every gateway-generated error has the same shape:
 *   { "error": { "code": "...", "message": "...", "requestId": "..." } }
 *
 * Three kinds of error arrive here:
 *   1. GatewayError: ours, with a safe message and a known status.
 *   2. Fastify 4xx errors (malformed request, payload too large...): status is
 *      kept, mapped to BAD_REQUEST. Fastify's messages for these are safe.
 *   3. Anything else: a bug. The client gets a generic 500 and the real error
 *      goes to the logs only, so no stack trace or internal detail leaks.
 *
 * Downstream 4xx/5xx responses never come through here. They are the service's
 * answer and are passed through untouched (FR-13).
 */
export function errorHandler(
  error: Error & { statusCode?: number },
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  let status: number;
  let code: ErrorCode;
  let message: string;

  if (error instanceof GatewayError) {
    status = error.statusCode;
    code = error.code;
    message = error.message;
  } else if (
    typeof error.statusCode === "number" &&
    error.statusCode >= 400 &&
    error.statusCode < 500
  ) {
    status = error.statusCode;
    code = ErrorCode.BAD_REQUEST;
    message = error.message;
  } else {
    status = 500;
    code = ErrorCode.INTERNAL_ERROR;
    message = "Internal gateway error";
  }

  // 5xx means something is wrong on our side or downstream: log the full
  // error (including its cause) at error level. 4xx is a client mistake and
  // is logged quietly, without the stack.
  if (status >= 500) {
    request.log.error({ err: error, code }, "request failed");
  } else {
    request.log.info({ code, status }, "request rejected");
  }

  // The request body was left (partly) unread. Ask Node to close the
  // connection after this response instead of draining a possibly huge upload.
  if (code === ErrorCode.PAYLOAD_TOO_LARGE) reply.header("connection", "close");

  reply.status(status).send({
    error: { code, message, requestId: request.id },
  });
}