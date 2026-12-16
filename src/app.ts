import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { Env } from "./config/env.js";
import {
  errorHandler,
  frameworkErrorHandler,
  notFoundHandler,
} from "./errors/error-handler.js";
import rawBody from "./plugins/raw-body.js";
import requestId, { resolveRequestId } from "./plugins/request-id.js";
import { createForwarder } from "./proxy/forwarder.js";
import { createProxyHandler } from "./proxy/proxy.handler.js";
import type { RouteTable } from "./routing/route-table.js";

/**
 * Builds and configures the Fastify instance. It never calls `listen()`.
 *
 * @param env Validated environment configuration.
 * @param routeTable The active route rules, created in server.ts and injected.
 */
export async function buildApp(
  env: Env,
  routeTable: RouteTable,
): Promise<FastifyInstance> {
  // Fastify's router options are left at their defaults on purpose: the
  // defaults never rewrite the path, so our matcher sees what the client sent.
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      serializers: {
        // Fastify's default request log includes the full URL. Query strings
        // often carry secrets (tokens, API keys), so we log the path only.
        // Headers and bodies are never logged. Only what's listed is kept.
        req(request) {
          return {
            method: request.method,
            url: request.url.replace(/\?.*$/, ""),
            remoteAddress: request.ip,
          };
        },
      },
    },
    // Fastify's own header handling is disabled: it would reuse any value the
    // client sends. `genReqId` reads and validates the header itself.
    requestIdHeader: false,
    genReqId: (req) => resolveRequestId(req.headers["x-request-id"]),

    // Errors Fastify raises before routing (such as a malformed percent-
    // encoding in the URL) bypass setErrorHandler, so they get their own hook.
    frameworkErrors: frameworkErrorHandler,
  });

  const forwarder = createForwarder(env);

  // Close pooled downstream connections when the app closes (graceful shutdown).
  app.addHook("onClose", async () => {
    await forwarder.close();
  });

  // Order matters:
  //   1. request ID, so the error handler can rely on it
  //   2. error handler
  //   3. raw-body parser, which must exist before the route is registered
  //   4. the catch-all route
  await app.register(requestId);
  app.setErrorHandler(errorHandler);
  await app.register(rawBody);

  // Graceful shutdown: once close() begins, tell every client to drop its
  // connection after the current response. Fastify's close() only closes
  // connections that are idle at that instant. A keep-alive connection that
  // was busy then goes idle later and would hold the server open until the
  // keep-alive timeout. `Connection: close` makes Node end the socket when
  // the response completes. In-flight requests still finish normally.
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;

    // Connections whose response was already streaming when shutdown began
    // can't be told `Connection: close` (their headers are gone). They go
    // idle when the response ends, and Node's close() only drops connections
    // that are idle at the moment it is called. So we keep sweeping idle
    // connections until the server has fully closed.
    const sweeper = setInterval(() => app.server.closeIdleConnections(), 50);
    sweeper.unref(); // never keeps the process alive on its own
    app.server.once("close", () => clearInterval(sweeper));
  });

  // Anything that reaches here used a method the catch-all doesn't cover.
  app.setNotFoundHandler(notFoundHandler);

  // Every path arrives here and our own matcher decides, which keeps the route
  // table swappable at runtime.
  app.all("/*", createProxyHandler(routeTable, forwarder));

  return app;
}