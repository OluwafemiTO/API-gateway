import type { Env } from "./env.js";

/** The env settings that control upstream timeouts. */
type TimeoutSettings = Pick<
  Env,
  | "UPSTREAM_TIMEOUT_MS"
  | "UPSTREAM_CONNECT_TIMEOUT_MS"
  | "UPSTREAM_HEADERS_TIMEOUT_MS"
  | "UPSTREAM_IDLE_TIMEOUT_MS"
  | "UPSTREAM_TOTAL_TIMEOUT_MS"
>;

export interface UpstreamTimeouts {
  /** Max time to establish the TCP connection. */
  connectMs: number;
  /** Max time to wait for response headers after the request is sent. */
  headersMs: number;
  /** Max silence between two chunks of the response body. */
  idleMs: number;
  /** Max duration of the whole exchange, or null for no cap. */
  totalMs: number | null;
}

/**
 * Resolves the upstream timeouts from env.
 *
 * `UPSTREAM_TIMEOUT_MS` is the default for the three phase timeouts, so a
 * setup that only knows the old single setting behaves exactly as before.
 * Any phase can then be overridden on its own. The total timeout has no
 * default: it is off unless explicitly set.
 *
 * Pure function with no I/O, so it is unit tested directly.
 */
export function resolveTimeouts(env: TimeoutSettings): UpstreamTimeouts {
  return {
    connectMs: env.UPSTREAM_CONNECT_TIMEOUT_MS ?? env.UPSTREAM_TIMEOUT_MS,
    headersMs: env.UPSTREAM_HEADERS_TIMEOUT_MS ?? env.UPSTREAM_TIMEOUT_MS,
    idleMs: env.UPSTREAM_IDLE_TIMEOUT_MS ?? env.UPSTREAM_TIMEOUT_MS,
    totalMs: env.UPSTREAM_TOTAL_TIMEOUT_MS ?? null,
  };
}
