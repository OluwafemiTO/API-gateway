import { randomUUID } from "node:crypto";
import fp from "fastify-plugin";

/**
 * Accepted shape for a client-supplied request ID: 1 to 128 characters from a
 * safe alphabet. This covers UUIDs, ULIDs and typical tracing IDs, and rules
 * out whitespace, commas, quotes and control characters that could confuse
 * log tooling or downstream parsers.
 */
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Decides the request ID for an incoming request.
 *
 * A client-supplied `x-request-id` is reused (so a trace can span several
 * systems) only if it passes validation. Anything else, including a missing
 * header, a duplicated header (Node joins duplicates with ", ", which fails
 * the pattern) or an oversized value, gets a fresh UUID.
 *
 * The result is still a label, never trusted data: a client can choose any
 * ID that passes validation, including one that collides with another request.
 *
 * Pure function with no Fastify dependency, so it is unit tested directly.
 */
export function resolveRequestId(header: string | string[] | undefined): string {
  if (typeof header === "string" && VALID_REQUEST_ID.test(header)) {
    return header;
  }
  return randomUUID();
}

/**
 * Request ID plugin.
 *
 * The ID itself is produced by `resolveRequestId`, wired into Fastify through
 * `genReqId` in `buildApp()`. Fastify attaches it to every log line for the
 * request. This plugin does one extra job: it echoes the ID back in the
 * `x-request-id` response header, so a caller can quote it when reporting a
 * failure and we can find the matching logs.
 *
 * Wrapped in `fastify-plugin` so the hook is NOT encapsulated. Without the
 * wrapper it would only apply to routes registered inside this plugin, which
 * is none of them.
 *
 * Elsewhere:
 *  - The forwarder sends this ID to the downstream (headers.ts overwrites any
 *    client value).
 *  - headers.ts drops a downstream `x-request-id` response header so it can't
 *    replace this one.
 *  - The error handler includes it in every gateway-generated error body.
 */
export default fp(
  async (app) => {
    // `onRequest` is the earliest lifecycle hook, so the header is set even if
    // a later stage (matching, forwarding) fails and an error is sent.
    app.addHook("onRequest", async (request, reply) => {
      reply.header("x-request-id", request.id);
    });
  },
  { name: "request-id" },
);