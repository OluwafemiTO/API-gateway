import type { AddressInfo } from "node:net";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import type { RouteRule } from "../../src/config/route-rules.schema.js";
import { RouteTable } from "../../src/routing/route-table.js";

export interface TestGateway {
  /** e.g. "http://127.0.0.1:41235" */
  url: string;
  close(): Promise<void>;
}

/**
 * Starts the real gateway (the same `buildApp` production uses) on a random
 * port. Logs are silenced so test output stays readable. Defaults to a short
 * upstream timeout so failure tests finish quickly. Override via `env`.
 */
export async function startGateway(
  rules: RouteRule[],
  env: Record<string, string> = {},
): Promise<TestGateway> {
  const config = loadEnv({
    LOG_LEVEL: "silent",
    UPSTREAM_TIMEOUT_MS: "1000",
    ...env,
  });
  const app = await buildApp(config, new RouteTable(rules));
  await app.listen({ port: 0, host: "127.0.0.1" });

  const { port } = app.server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => app.close() };
}