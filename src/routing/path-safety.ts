/**
 * Path safety checks.
 *
 * The gateway routes on the raw path and forwards that same raw path. If a
 * downstream server interprets some sequence differently from the gateway
 * (as a separator, as an encoded character, as a dot segment), a request can
 * be routed by one interpretation while the service acts on another. That is
 * how route-level protections get bypassed.
 *
 * No legitimate client sends these sequences in a path, so they are rejected
 * instead of normalized: the gateway never silently rewrites what it forwards.
 *
 * Only the PATH is checked. Query strings are passed through untouched.
 *
 * Pure functions: no Fastify, no I/O.
 */

/** Why a path was rejected. Used for logging; the client gets a generic message. */
export type PathProblem =
  | "dot-segment"
  | "backslash"
  | "encoded-slash"
  | "double-encoding"
  | "null-byte"
  | "repeated-slash";

/**
 * Whether a request path contains a "." or ".." segment, in plain or
 * percent-encoded form (`%2e`, `%2E`).
 *
 * Only the dot characters are decoded. Everything else is left exactly as
 * received, so segments like "a..b", ".hidden" or "..." are fine.
 */
export function hasDotSegments(pathname: string): boolean {
  return pathname.split("/").some((segment) => {
    const normalized = segment.replace(/%2e/gi, ".");
    return normalized === "." || normalized === "..";
  });
}

/**
 * Returns the first problem found in a path, or null when it is safe.
 *
 * Checked on the raw string, never on a decoded one: decoding here would
 * repeat the very ambiguity this function exists to prevent.
 */
export function findPathProblem(pathname: string): PathProblem | null {
  if (hasDotSegments(pathname)) return "dot-segment";

  // A backslash, plain or encoded. Some servers treat it as a separator.
  if (pathname.includes("\\") || /%5c/i.test(pathname)) return "backslash";

  // An encoded slash. Servers disagree on whether it separates segments.
  if (/%2f/i.test(pathname)) return "encoded-slash";

  // A percent sign that is itself encoded in front of a dot, slash or
  // backslash code (%252e, %252f, %255c). A downstream that decodes twice
  // would see the dangerous character. `(?:25)*` covers deeper nesting such
  // as %25252e. A plain literal percent (%25) elsewhere is fine.
  if (/%25(?:25)*(?:2e|2f|5c)/i.test(pathname)) return "double-encoding";

  // A null byte truncates the path in some stacks.
  if (pathname.includes("%00")) return "null-byte";

  // Some servers collapse "//" into "/", others keep it. We route on the
  // raw path, so the two could disagree.
  if (pathname.includes("//")) return "repeated-slash";

  return null;
}
