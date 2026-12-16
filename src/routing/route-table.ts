import type { RouteRule } from "../config/route-rules.schema.js";
import { createMatcher, type Matcher } from "./matcher.js";

/**
 * Holder for the active route rules.
 *
 * Phase 2 (hot reload) only needs to call `replace()` with newly validated
 * rules. The proxy handler always asks this object at request time, and never
 * captures rules at startup, so nothing else has to change.
 *
 * `replace()` builds the new matcher first and then swaps a single reference.
 * Requests already running keep using the matcher they started with. New
 * requests see the new one. There is never a half-updated table.
 */
export class RouteTable {
  private matcher: Matcher;

  constructor(rules: readonly RouteRule[]) {
    this.matcher = createMatcher(rules);
  }

  /** Finds the winning rule for a pathname, or null. */
  match(pathname: string): RouteRule | null {
    return this.matcher.match(pathname);
  }

  /** Atomically replaces the active rules. */
  replace(rules: readonly RouteRule[]): void {
    this.matcher = createMatcher(rules);
  }
}