import type { RouteRule } from "../config/route-rules.schema.js";

/** Result of compiling a rule set. The only thing callers need is `match`. */
export interface Matcher {
  /** Returns the winning rule for a pathname, or null if none match. */
  match(pathname: string): RouteRule | null;
}

/** A prefix rule with its prefix pre-computed (the path minus the trailing "/*"). */
interface PrefixEntry {
  /** "/api/users" for "/api/users/*". Empty string for the root "/*". */
  prefix: string;
  rule: RouteRule;
}

/**
 * Compiles route rules into a matcher. Pure function: no Fastify, no I/O.
 *
 * Precedence (FR-5), independent of config order:
 *   1. Exact rules beat prefix rules.
 *   2. Among prefix rules, the longest prefix wins.
 *
 * All matching tests the RAW pathname: case-sensitive, no decoding, no query
 * string, no trailing-slash normalization.
 *
 * Compilation does the work once (indexing and sorting) so each request only
 * pays for a Map lookup plus a short loop.
 */
export function createMatcher(rules: readonly RouteRule[]): Matcher {
  // Exact rules: O(1) lookup by full path.
  const exact = new Map<string, RouteRule>();
  const prefixes: PrefixEntry[] = [];

  for (const rule of rules) {
    if (rule.path.endsWith("/*")) {
      // "/api/users/*" -> "/api/users", "/*" -> "".
      prefixes.push({ prefix: rule.path.slice(0, -2), rule });
    } else {
      exact.set(rule.path, rule);
    }
  }

  // Longest prefix first, so the first hit in the loop is the most specific.
  // Two prefixes matching the same path are nested, so their lengths always
  // differ, which makes this ordering unambiguous.
  prefixes.sort((a, b) => b.prefix.length - a.prefix.length);

  return {
    match(pathname: string): RouteRule | null {
      // Guard against non-path request targets such as `OPTIONS *`, which
      // would otherwise be swallowed by a root "/*" rule.
      if (!pathname.startsWith("/")) return null;

      const exactHit = exact.get(pathname);
      if (exactHit) return exactHit;

      for (const { prefix, rule } of prefixes) {
        // `prefix === ""` is the root "/*" rule and matches everything.
        // Otherwise the path must equal the prefix, or continue past it at a
        // "/" boundary. The boundary check is why "/api/users" does not
        // match "/api/usersX".
        if (
          prefix === "" ||
          pathname === prefix ||
          pathname.startsWith(prefix + "/")
        ) {
          return rule;
        }
      }

      return null;
    },
  };
}