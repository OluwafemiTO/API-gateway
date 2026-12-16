import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("0.0.0.0"),
  ROUTES_CONFIG_PATH: z.string().min(1).default("config/routes.json"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().max(300_000).default(30_000),
  MAX_REQUEST_BODY_BYTES: z.coerce.number().int().positive().default(10_485_760),
  // Optional per-phase overrides. Each falls back to UPSTREAM_TIMEOUT_MS.
  UPSTREAM_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().max(300_000).optional(),
  UPSTREAM_HEADERS_TIMEOUT_MS: z.coerce.number().int().positive().max(300_000).optional(),
  UPSTREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().max(300_000).optional(),
  // Optional hard cap on the whole exchange. Unset means no cap.
  UPSTREAM_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().max(86_400_000).optional(),
  // Max simultaneous connections to ONE downstream origin. Extra requests wait in a queue.
  UPSTREAM_MAX_CONNECTIONS: z.coerce.number().int().positive().max(10_000).default(128),
  // How long shutdown waits for in-flight requests before forcing exit. Keep
  // Docker's stop_grace_period a few seconds LONGER than this value.
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().max(300_000).default(10_000),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    throw new Error(
      `Invalid environment configuration:\n${z.prettifyError(result.error)}`,
    );
  }

  return result.data;
}
