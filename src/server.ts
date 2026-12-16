import { loadEnv, type Env } from "./config/env.js";
import { loadRouteRules } from "./config/route-rules.loader.js";
import type { RouteRule } from "./config/route-rules.schema.js";
import { buildApp } from "./app.js";
import { RouteTable } from "./routing/route-table.js";

/**
 * Maximum time to wait for in-flight requests to finish during shutdown.
 * If they haven't finished by then, the process exits anyway, so a stuck
 * connection can never keep the gateway alive forever.
 * Hardcoded for now. It can become an env variable later if you need it.
 */
const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  // --- 1. Environment and route rules --------------------------------------
  // Both are validated before Fastify exists. Any failure (bad env, missing or
  // invalid routes.json) prints the reason to stderr and exits with code 1, so
  // the gateway never starts in a half-configured state (FR-2).
  let env: Env;
  let routeRules: RouteRule[];
  try {
    env = loadEnv();
    routeRules = await loadRouteRules(env.ROUTES_CONFIG_PATH);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }

  // --- 2. Build the app ----------------------------------------------------
  // One RouteTable for the life of the process. Phase 2 hot reload will call
  // `routeTable.replace(...)` on this same instance.
  const routeTable = new RouteTable(routeRules);
  const app = await buildApp(env, routeTable);

  // The rules aren't used for routing yet (M3). Logging the IDs confirms what
  // was loaded. Only IDs are logged, never targets, to avoid leaking internal
  // hostnames into logs unnecessarily.
  app.log.info(
    { routeCount: routeRules.length, routeIds: routeRules.map((r) => r.id) },
    "route rules loaded",
  );

  // --- 3. Graceful shutdown ------------------------------------------------
  // `app.close()` stops accepting new connections, closes idle keep-alive
  // connections, and waits for in-flight requests to finish before resolving.
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    // A second signal while shutting down is ignored. The timeout below is
    // the safety net, not repeated Ctrl+C.
    if (shuttingDown) {
      app.log.warn({ signal }, "shutdown already in progress, ignoring signal");
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, "shutdown signal received, draining requests");

    // Force exit if draining takes too long. `unref()` keeps this timer from
    // holding the process open when the drain finishes on time.
    setTimeout(() => {
      app.log.error("shutdown timed out, forcing exit");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();

    try {
      await app.close();
      app.log.info("shutdown complete");
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, "error during shutdown");
      process.exit(1);
    }
  };

  // SIGTERM: what Docker and orchestrators send on stop.
  // SIGINT:  Ctrl+C in a terminal.
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  // --- 4. Start listening --------------------------------------------------
  // HOST defaults to 0.0.0.0 so the gateway is reachable from outside a
  // container. A failure here (for example, port already in use) is fatal.
  try {
    await app.listen({ port: env.PORT, host: env.HOST });
  } catch (error) {
    app.log.fatal({ err: error }, "failed to start server");
    process.exit(1);
  }
}

void main();