import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { ErrorCode } from "./error-codes.js";
import { GatewayError } from "./gateway-error.js";

/**
 * Sends a gateway-generated error in the one shape every such error shares
 * (FR-16): { "error": { "code": "...", "message": "...", "requestId": "..." } }
 */
function sendError(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
): void {
  // The request body was left (partly) unread. Ask Node to close the
  // connection after this response instead of draining a possibly huge upload.
  if (code === ErrorCode.PAYLOAD_TOO_LARGE) reply.header("connection", "close");

  reply.status(status).send({
    error: { code, message, requestId: request.id },
  });
}

/**
 * The single place where errors raised by our handler become responses.
 *
 * Three kinds of error arrive:
 *   1. GatewayError: ours, with a safe message and a known status.
 *   2. Fastify 4xx errors (malformed request, etc.): status is kept, mapped to
 *      BAD_REQUEST. Fastify's messages for these are safe.
 *   3. Anything else: a bug. The client gets a generic 500 and the real error
 *      goes to the logs only, so no stack trace or internal detail leaks.
 *
 * Downstream 4xx/5xx responses never come through here. They are the
 * service's answer and are passed through untouched (FR-13).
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

  sendError(request, reply, status, code, message);
}

/**
 * Handles errors Fastify raises BEFORE routing, which never reach
 * `errorHandler`. The one that matters is FST_ERR_BAD_URL: a path with
 * invalid percent-encoding such as `/%zz`, rejected by Fastify's router.
 * Without this, Fastify answers in its own shape and echoes the path back.
 *
 * Registered as the `frameworkErrors` option in `buildApp()`.
 *
 * The `onRequest` hook has not run at this point, so the request ID header
 * is set here directly.
 */
export function frameworkErrorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  reply.header("x-request-id", request.id);

  if (error.code === "FST_ERR_BAD_URL") {
    // The code is logged, never the path: it is invalid and client-controlled.
    request.log.info({ code: error.code }, "request rejected");
    sendError(
      request,
      reply,
      400,
      ErrorCode.BAD_REQUEST,
      "Request URL is malformed",
    );
    return;
  }

  // Any other pre-routing failure is unexpected: generic message to the
  // client, full detail to the logs.
  request.log.error({ err: error }, "framework error");
  sendError(
    request,
    reply,
    500,
    ErrorCode.INTERNAL_ERROR,
    "Internal gateway error",
  );
}

/**
 * Fastify's not-found handler. Because `app.all("/*")` catches every path for
 * the standard methods, the only requests that get here are ones using a
 * method the gateway does not proxy (for example PROPFIND). Fastify's default
 * answer uses its own shape and echoes the method and path back, so this
 * replaces it. Registered with `app.setNotFoundHandler()` in `buildApp()`.
 *
 * The request ID header is set here directly so the response never depends on
 * hook ordering for not-found requests.
 */
export function notFoundHandler(
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  reply.header("x-request-id", request.id);
  // The method is logged for operators. The client gets a fixed message.
  request.log.info({ method: request.method }, "request rejected");
  sendError(
    request,
    reply,
    501,
    ErrorCode.METHOD_NOT_SUPPORTED,
    "HTTP method is not supported by this gateway",
  );
}
