import type { FastifyReply, FastifyRequest } from "fastify";
import { Agent, type Dispatcher } from "undici";
import type { Env } from "../config/env.js";
import type { RouteRule } from "../config/route-rules.schema.js";
import {
  buildClientHeaders,
  buildUpstreamHeaders,
  requestHasBody,
} from "./headers.js";
import { getErrorCode, mapUpstreamError } from "./upstream-errors.js";

export interface Forwarder {
  /** Sends the request to the rule's target and streams the answer back. */
  forward(
    request: FastifyRequest,
    reply: FastifyReply,
    rule: RouteRule,
  ): Promise<FastifyReply>;
  /** Closes pooled connections. Called when the app shuts down. */
  close(): Promise<void>;
}

/**
 * Whether a response is defined to have no body. HEAD responses describe a
 * body without sending it; 1xx, 204 and 304 never carry one.
 */
function isBodyless(method: string, status: number): boolean {
  return method === "HEAD" || status < 200 || status === 204 || status === 304;
}

/**
 * Creates the forwarder. One undici Agent is shared for the life of the
 * process so connections to each downstream are pooled and reused.
 *
 * Streaming (NFR-1): the request body goes in as a Readable and the response
 * body comes out as a Readable. Neither is ever held fully in memory.
 *
 * Failures (FR-14, FR-15): errors from undici are mapped to GatewayErrors
 * (504 for timeouts, 502 for unreachable/reset). Unrecognized errors are
 * rethrown untouched and become a generic 500.
 */
export function createForwarder(env: Env): Forwarder {
  const agent = new Agent({
    // All three limits share one setting. None of them caps total duration:
    // a large download that keeps flowing is never cut off.
    connect: { timeout: env.UPSTREAM_TIMEOUT_MS }, // TCP connect
    headersTimeout: env.UPSTREAM_TIMEOUT_MS, // wait for response headers
    bodyTimeout: env.UPSTREAM_TIMEOUT_MS, // max idle gap between body chunks
  });

  return {
    async forward(request, reply, rule) {
      const startedAt = performance.now();

      const upstream = await agent
        .request({
          origin: rule.target,
          // `request.url` is path + query exactly as the client sent it.
          // Passing it as `path` (not via a URL object) avoids URL
          // normalization (FR-7, FR-9).
          path: request.url,
          // undici's type lists standard methods only. Other tokens work at
          // runtime, so we cast rather than reject them.
          method: request.method as Dispatcher.HttpMethod,
          headers: buildUpstreamHeaders(request.headers, {
            targetHost: new URL(rule.target).host,
            originalHost: request.headers.host,
            clientIp: request.ip,
            protocol: request.protocol,
            requestId: request.id,
          }),
          // The raw, unread incoming stream. Used for every method, because
          // Fastify doesn't parse (or expose) bodies on GET/HEAD. No body -> null.
          body: requestHasBody(request.headers) ? request.raw : null,
        })
        .catch((error: unknown): never => {
          // The client hung up mid-request (for example, during an upload).
          // That's not the downstream's fault, so don't map it to a 502.
          // Rethrow the original; nobody is left to receive a response.
          if (request.raw.errored) throw error;

          const mapped = mapUpstreamError(error);
          // Unrecognized: don't guess. It becomes a generic 500, logged in full.
          if (mapped === null) throw error;

          // The cause is logged here, with the route, but never sent to the
          // client. The target is deliberately not logged (internal hostnames).
          request.log.warn(
            {
              routeId: rule.id,
              upstreamErrorCode: getErrorCode(error),
              elapsedMs: Math.round(performance.now() - startedAt),
            },
            "upstream request failed",
          );
          throw mapped;
        });

      // Time until the downstream's headers arrived, not until the body
      // finished. Fastify's own "request completed" line carries total time.
      request.log.info(
        {
          routeId: rule.id,
          upstreamStatus: upstream.statusCode,
          upstreamHeadersMs: Math.round(performance.now() - startedAt),
        },
        "upstream responded",
      );

      const headers = buildClientHeaders(upstream.headers);

      if (isBodyless(request.method, upstream.statusCode)) {
        // Nothing to stream, but undici's body must still be consumed or the
        // pooled connection can stay occupied. `dump()` reads and discards it.
        await upstream.body.dump();
        return reply.status(upstream.statusCode).headers(headers).send();
      }

      // Status, filtered headers, then the body stream. Fastify pipes it to
      // the client and handles backpressure. If the stream fails AFTER headers
      // went out (stall, reset), the status can't change any more: Fastify
      // destroys the client connection and logs the failure.
      return reply
        .status(upstream.statusCode)
        .headers(headers)
        .send(upstream.body);
    },

    close: () => agent.close(),
  };
}