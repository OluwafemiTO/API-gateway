import { z } from "zod";

/**
 * Allowed path shapes:
 *   - Exact:  "/api/users"      (no `*` anywhere)
 *   - Prefix: "/api/users/*"    (`*` only as the final `/*` segment)
 *   - Root:   "/*"              (catch-all)
 *
 * Whitespace, `?` and `#` are rejected because a route path never includes a
 * query string or fragment; those belong to the request, not the rule.
 *
 * Two alternatives:
 *   1. "/" + optional "segments/" + "*"  -> prefix form
 *   2. "/" + anything without * ? # ws   -> exact form
 */
const PATH_PATTERN = /^\/(?:[^\s?#*]*\/)?\*$|^\/[^\s?#*]*$/;

const pathSchema = z
  .string()
  .regex(PATH_PATTERN, {
    message:
      'Invalid path. Must start with "/" and may use "*" only as a final "/*" segment (for example "/api/users/*"). No spaces, "?" or "#".',
  });

/**
 * Target must be a bare http(s) origin: scheme + host (+ port) and nothing else.
 * Since the original request path is forwarded unchanged (FR-7), a target
 * carrying its own path would be ambiguous.
 */
const targetSchema = z
  .url({
    protocol: /^https?$/,
    // A function lets us give different text for "missing" and "malformed".
    error: (issue) =>
      issue.input === undefined
        ? "target is required"
        : "Invalid target. Must be a valid http:// or https:// URL.",
  })
  // ...the two .refine() calls stay exactly as they are
  .refine(
    (value) => {
      const url = new URL(value);
      return url.pathname === "/" && url.search === "" && url.hash === "";
    },
    {
      message:
        'Target must be an origin only (for example "http://user-service:3001"), with no path, query or fragment.',
    },
  )
  .refine(
    (value) => {
      const url = new URL(value);
      return url.username === "" && url.password === "";
    },
    { message: "Target must not contain credentials." },
  );

/** One route rule. `strictObject` rejects unknown keys, which catches typos. */
const routeRuleSchema = z.strictObject({
  id: z.string().trim().min(1, "id must not be empty"),
  path: pathSchema,
  target: targetSchema,
  maxBodyBytes: z.number().int().positive().optional(),
});

/** The whole routes.json file. */
export const routeConfigSchema = z
  .strictObject({
    routes: z.array(routeRuleSchema).min(1, "At least one route is required"),
  })
  .superRefine((config, ctx) => {
    // Uniqueness can't be expressed per-field, so it's checked across the array.
    // Each issue points at the offending entry so the error names the exact spot.
    const seenIds = new Map<string, number>();
    const seenPaths = new Map<string, number>();

    config.routes.forEach((rule, index) => {
      const firstId = seenIds.get(rule.id);
      if (firstId !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", index, "id"],
          message: `Duplicate id "${rule.id}" (already used by routes[${firstId}])`,
        });
      } else {
        seenIds.set(rule.id, index);
      }

      const firstPath = seenPaths.get(rule.path);
      if (firstPath !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", index, "path"],
          message: `Duplicate path "${rule.path}" (already used by routes[${firstPath}])`,
        });
      } else {
        seenPaths.set(rule.path, index);
      }
    });
  });

/** A single validated route rule. Used by the matcher and the proxy handler. */
export type RouteRule = z.infer<typeof routeConfigSchema>["routes"][number];