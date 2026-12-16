/**
 * Whether a request path contains a "." or ".." segment, in plain or
 * percent-encoded form (`%2e`, `%2E`).
 *
 * Why this matters: the gateway routes on the raw path and forwards that same
 * raw path. A downstream that normalizes dot segments would resolve
 * `/api/users/../orders/1` to `/orders/1`, so the gateway would have routed
 * the request by one interpretation while the service acts on another. No
 * legitimate client sends dot segments (browsers and curl normalize them
 * before sending), so the gateway rejects them instead of guessing.
 *
 * Only the dot characters are decoded. Everything else is left exactly as
 * received, so segments like "a..b", ".hidden" or "..." are fine.
 *
 * Pure function: no Fastify, no I/O.
 */
export function hasDotSegments(pathname: string): boolean {
  return pathname.split("/").some((segment) => {
    const normalized = segment.replace(/%2e/gi, ".");
    return normalized === "." || normalized === "..";
  });
}