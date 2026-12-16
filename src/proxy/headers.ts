import type { IncomingHttpHeaders } from "node:http";

/**
 * Headers that describe ONE connection, not the message. A proxy must not
 * forward them (RFC 9110, section 7.6.1). Lowercase, because Node lowercases
 * incoming header names.
 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection", // non-standard, but sent by some old clients
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Returns a copy of `headers` without hop-by-hop headers. This includes any
 * header the sender listed in its own `Connection` header, for example
 * `Connection: close, X-Foo` also removes `x-foo`.
 */
export function stripHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  // Names listed in the Connection header are hop-by-hop for this message too.
  const listed = new Set<string>();
  const connection = headers.connection;
  if (connection !== undefined) {
    const value = Array.isArray(connection) ? connection.join(",") : connection;
    for (const token of value.split(",")) {
      const name = token.trim().toLowerCase();
      if (name !== "") listed.add(name);
    }
  }

  const result: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || listed.has(lower)) continue;
    result[lower] = value;
  }
  return result;
}

/** What the gateway knows about the incoming request, for the added headers. */
export interface ForwardContext {
  /** The target's host, including the port when it isn't the default. */
  targetHost: string;
  /** The Host header the client sent, if any. */
  originalHost: string | undefined;
  /** The address of the connecting peer. */
  clientIp: string;
  /** "http" or "https", as seen by the gateway's own listener. */
  protocol: string;
  /** The gateway's request ID. */
  requestId: string;
}

/**
 * Builds the header set sent to the downstream service (FR-10, FR-12).
 *
 *   - hop-by-hop headers are removed
 *   - Host is rewritten to the target's host
 *   - X-Forwarded-For is APPENDED to (the existing chain is preserved)
 *   - X-Forwarded-Proto / -Host are OVERWRITTEN, because the gateway is the
 *     first hop and a client-supplied value can't be trusted
 *   - X-Request-Id is overwritten with the gateway's ID
 *
 * Everything else, including Authorization, Cookie and Content-Type, passes
 * through unchanged.
 */
export function buildUpstreamHeaders(
  incoming: IncomingHttpHeaders,
  ctx: ForwardContext,
): IncomingHttpHeaders {
  const headers = stripHopByHop(incoming);

  headers.host = ctx.targetHost;

  const existingChain = incoming["x-forwarded-for"];
  const chain = Array.isArray(existingChain)
    ? existingChain.join(", ")
    : existingChain;
  headers["x-forwarded-for"] = chain ? `${chain}, ${ctx.clientIp}` : ctx.clientIp;

  headers["x-forwarded-proto"] = ctx.protocol;
  if (ctx.originalHost !== undefined) {
    headers["x-forwarded-host"] = ctx.originalHost;
  } else {
    delete headers["x-forwarded-host"];
  }

  headers["x-request-id"] = ctx.requestId;

  // `Expect: 100-continue` is answered by the gateway's own HTTP server, and
  // undici refuses to send it. It's about the client<->gateway exchange, so it
  // must not travel downstream.
  delete headers.expect;

  return headers;
}

/**
 * Builds the header set sent back to the client (FR-13).
 *
 *   - hop-by-hop headers are removed
 *   - `x-request-id` is dropped so a downstream value can't overwrite the ID
 *     the gateway already set on the response
 *
 * Everything else, including multiple `set-cookie` values, passes through.
 */
export function buildClientHeaders(upstream: IncomingHttpHeaders): IncomingHttpHeaders {
  const headers = stripHopByHop(upstream);
  delete headers["x-request-id"];
  return headers;
}

/**
 * Whether the incoming request carries a body, judged from headers alone.
 *
 * Per HTTP, a body is present when `Transfer-Encoding` is set, or when
 * `Content-Length` is set and non-zero. We can't rely on the HTTP method:
 * a GET may carry a body, and Fastify doesn't parse bodies for GET/HEAD.
 */
export function requestHasBody(headers: IncomingHttpHeaders): boolean {
  if (headers["transfer-encoding"] !== undefined) return true;
  const length = headers["content-length"];
  return length !== undefined && length !== "0";
}