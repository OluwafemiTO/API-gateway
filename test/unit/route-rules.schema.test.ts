import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { routeConfigSchema } from "../../src/config/route-rules.schema.js";

const config = (extra: Record<string, unknown>) => ({
  routes: [{ id: "a", path: "/a/*", target: "http://x:1", ...extra }],
});

describe("route rule maxBodyBytes", () => {
  it("is optional", () => {
    assert.equal(routeConfigSchema.safeParse(config({})).success, true);
  });

  it("accepts a positive integer", () => {
    const result = routeConfigSchema.safeParse(config({ maxBodyBytes: 5000 }));
    assert.equal(result.success, true);
  });

  it("rejects zero, negatives, fractions and strings", () => {
    for (const value of [0, -5, 1.5, "10"]) {
      const result = routeConfigSchema.safeParse(config({ maxBodyBytes: value }));
      assert.equal(result.success, false, JSON.stringify(value));
    }
  });
});
