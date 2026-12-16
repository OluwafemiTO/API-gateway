import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { Env } from "./config/env.js";
import { errorHandler } from "./errors/error-handler.js";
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

  // Every path arrives here and our own matcher decides, which keeps the route
  // table swappable at runtime.
  app.all("/*", createProxyHandler(routeTable, forwarder));

  return app;
}