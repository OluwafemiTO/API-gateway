import type { FastifyReply, FastifyRequest } from "fastify";
import { Agent, type Dispatcher } from "undici";
import type { Env } from "../config/env.js";
import type { RouteRule } from "../config/route-rules.schema.js";
import { ErrorCode } from "../errors/error-codes.js";
import { GatewayError } from "../errors/gateway-error.js";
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
 *
 * Cancellation: if the client goes away before the response is complete, the
 * upstream request is aborted so the downstream stops working for nobody.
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

      // Aborted when the client's connection closes before we finished
      // answering. `writableFinished` is true after a normal completion, so
      // an ordinary "close" at the end of a response aborts nothing.
      const controller = new AbortController();
      const onClientClose = (): void => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      reply.raw.once("close", onClientClose);

      try {
        const upstream = await agent
          .request({
            origin: rule.target,
            // `request.url` is path + query exactly as the client sent it.
            // Passing it as `path` (not via a URL object) avoids URL
            // normalization (FR-7, FR-9).
            path: request.url,
            // undici's type lists standard methods only. Other tokens work
            // at runtime, so we cast rather than reject them.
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
            signal: controller.signal,
          })
          .catch((error: unknown): never => {
            // Our own abort: the client left. That's not a failure of the
            // downstream, so it must not become a 502 or an error-level log.
            // The error handler logs it quietly (4xx) and the send is a no-op
            // because nobody is listening.
            if (controller.signal.aborted) {
              throw new GatewayError(
                ErrorCode.CLIENT_CLOSED_REQUEST,
                "Client closed the request",
                { cause: error },
              );
            }

            // The client's request stream itself failed (for example, an
            // upload cut off). Rethrow the original; nobody is left to answer.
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
          // Nothing to stream, but undici's body must still be consumed or
          // the pooled connection can stay occupied. `dump()` reads and
          // discards it.
          await upstream.body.dump();
          return reply.status(upstream.statusCode).headers(headers).send();
        }

        // Status, filtered headers, then the body stream. Fastify pipes it to
        // the client and handles backpressure. If the client leaves during
        // the stream, Fastify destroys it, which cancels the upstream body.
        // If the stream fails AFTER headers went out (stall, reset), the
        // status can't change any more: Fastify destroys the client
        // connection and logs the failure.
        return reply
          .status(upstream.statusCode)
          .headers(headers)
          .send(upstream.body);
      } finally {
        reply.raw.off("close", onClientClose);
      }
    },

    close: () => agent.close(),
  };
}