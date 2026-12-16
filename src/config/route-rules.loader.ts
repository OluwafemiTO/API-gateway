import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { routeConfigSchema, type RouteRule } from "./route-rules.schema.js";

/**
 * Thrown for any problem with the route config file. A dedicated class lets
 * the caller tell "bad config" apart from unexpected bugs.
 */
export class RouteConfigError extends Error {
  override name = "RouteConfigError";
}

/**
 * Reads, parses and validates the route config file.
 *
 * Fails with a descriptive RouteConfigError in three distinct cases:
 *   1. the file can't be read (missing, permissions),
 *   2. the contents aren't valid JSON,
 *   3. the JSON doesn't match the schema (FR-3 rules).
 *
 * This is a plain async function with no Fastify dependency, so it can be
 * unit tested and, in Phase 2, called again to reload config at runtime.
 *
 * @param configPath Path to routes.json, resolved against the working directory.
 */
export async function loadRouteRules(configPath: string): Promise<RouteRule[]> {
  const absolutePath = path.resolve(configPath);

  // 1. Read the file.
  let raw: string;
  try {
    raw = await readFile(absolutePath, "utf8");
  } catch (error) {
    throw new RouteConfigError(
      `Cannot read route config at ${absolutePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  // 2. Parse the JSON.
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new RouteConfigError(
      `Route config at ${absolutePath} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  // 3. Validate the shape and the FR-3 rules.
  const result = routeConfigSchema.safeParse(json);
  if (!result.success) {
    throw new RouteConfigError(
      `Invalid route config at ${absolutePath}:\n${z.prettifyError(result.error)}`,
    );
  }

  return result.data.routes;
}