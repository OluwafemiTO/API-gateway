import type { FastifyReply, FastifyRequest } from "fastify";
import { ErrorCode } from "../errors/error-codes.js";
import { GatewayError } from "../errors/gateway-error.js";
import { hasDotSegments } from "../routing/path-safety.js";
import type { RouteTable } from "../routing/route-table.js";
import type { Forwarder } from "./forwarder.js";

/**
 * Builds the catch-all handler. The route table is injected, and
 * `routeTable.match()` is called on EVERY request. We never capture the rules
 * at registration time, so a future `replace()` takes effect immediately.
 */
export function createProxyHandler(routeTable: RouteTable, forwarder: Forwarder) {
  return async function proxyHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    // `request.url` includes the query string. Matching uses the path only.
    const queryStart = request.url.indexOf("?");
    const pathname =
      queryStart === -1 ? request.url : request.url.slice(0, queryStart);

    // Checked BEFORE matching, so a traversal attempt gets a 400 whether or
    // not any rule would have matched it. See path-safety.ts for the reasoning.
    if (hasDotSegments(pathname)) {
      throw new GatewayError(
        ErrorCode.BAD_REQUEST,
        "Request path must not contain dot segments",
      );
    }

    const rule = routeTable.match(pathname);

    if (!rule) {
      // Thrown, not sent, so the unified error handler produces the response.
      throw new GatewayError(
        ErrorCode.ROUTE_NOT_FOUND,
        `No route matches ${request.method} ${pathname}`,
      );
    }

    request.log.info({ routeId: rule.id }, "route matched");

    return forwarder.forward(request, reply, rule);
  };
}