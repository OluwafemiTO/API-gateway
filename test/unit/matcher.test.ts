import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RouteRule } from "../../src/config/route-rules.schema.js";
import { createMatcher } from "../../src/routing/matcher.js";

/** Builds a rule. The target is irrelevant to matching, so it's a constant. */
const rule = (id: string, path: string): RouteRule => ({
  id,
  path,
  target: "http://localhost:1",
});

/** The same overlapping set used in the manual check, deliberately out of order. */
const overlapping = [
  rule("users-me", "/api/users/me"),
  rule("root", "/*"),
  rule("users", "/api/users/*"),
  rule("api", "/api/*"),
];

/** Shorthand: the matched rule's id, or null. */
const idFor = (rules: readonly RouteRule[], pathname: string) =>
  createMatcher(rules).match(pathname)?.id ?? null;

describe("matcher precedence (FR-5)", () => {
  const table: Array<[string, string]> = [
    ["/api/users/me", "users-me"], // exact beats prefix
    ["/api/users/me/x", "users"], // exact doesn't cover children
    ["/api/users", "users"], // bare prefix matches
    ["/api/users/42", "users"],
    ["/api/usersX", "api"], // segment boundary: falls to shorter prefix
    ["/api/orders/1", "api"], // longest matching prefix
    ["/other", "root"], // catch-all
    ["/", "root"],
  ];

  for (const [path, expected] of table) {
    it(`${path} -> ${expected}`, () => {
      assert.equal(idFor(overlapping, path), expected);
    });
  }

  it("gives the same result for every ordering of the rules", () => {
    const reversed = [...overlapping].reverse();
    const rotated = [...overlapping.slice(2), ...overlapping.slice(0, 2)];
    for (const [path] of table) {
      const expected = idFor(overlapping, path);
      assert.equal(idFor(reversed, path), expected, `reversed: ${path}`);
      assert.equal(idFor(rotated, path), expected, `rotated: ${path}`);
    }
  });
});

describe("matcher edge cases", () => {
  it("returns null when nothing matches and there is no catch-all", () => {
    const rules = [rule("users", "/api/users/*")];
    assert.equal(idFor(rules, "/"), null);
    assert.equal(idFor(rules, "/api"), null);
    assert.equal(idFor(rules, "/api/usersX"), null);
  });

  it("exact rules do not match a trailing slash", () => {
    const rules = [rule("exact", "/api/users")];
    assert.equal(idFor(rules, "/api/users"), "exact");
    assert.equal(idFor(rules, "/api/users/"), null);
  });

  it("is case-sensitive", () => {
    const rules = [rule("users", "/api/users/*")];
    assert.equal(idFor(rules, "/API/users/1"), null);
  });

  it("does not decode percent-encoding", () => {
    const rules = [rule("users", "/api/users/*")];
    assert.equal(idFor(rules, "/api%2Fusers/1"), null);
  });

  it("rejects non-path targets such as `*` even with a root rule", () => {
    assert.equal(idFor([rule("root", "/*")], "*"), null);
  });

  it("works with a single root rule", () => {
    assert.equal(idFor([rule("root", "/*")], "/a/b/c"), "root");
  });
});