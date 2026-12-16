import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findPathProblem, hasDotSegments } from "../../src/routing/path-safety.js";

describe("hasDotSegments", () => {
  it("detects plain and encoded dot segments", () => {
    for (const path of [
      "/api/users/../orders/1",
      "/api/users/./1",
      "/api/users/..",
      "/api/users/%2e%2e/orders",
      "/api/users/%2E%2E/orders",
      "/api/users/.%2e/orders",
    ]) {
      assert.equal(hasDotSegments(path), true, path);
    }
  });

  it("allows paths that merely contain dots", () => {
    for (const path of [
      "/",
      "/api/users/1",
      "/api/users/a..b",
      "/api/users/.hidden",
      "/api/users/..foo",
      "/api/users/...",
      "/files/report.v1.2.pdf",
    ]) {
      assert.equal(hasDotSegments(path), false, path);
    }
  });
});

describe("findPathProblem", () => {
  const rejected: Array<[string, string]> = [
    ["/api/users/../orders", "dot-segment"],
    ["/api/users/%2e%2e/orders", "dot-segment"],
    ["/api\\users/1", "backslash"],
    ["/api%5cusers/1", "backslash"],
    ["/api%5Cusers/1", "backslash"],
    ["/api/users%2f1", "encoded-slash"],
    ["/api/users%2F1", "encoded-slash"],
    ["/api/users/%252e%252e/orders", "double-encoding"],
    ["/api/users%252f1", "double-encoding"],
    ["/api%255cusers", "double-encoding"],
    ["/api/users/%25252e/x", "double-encoding"],
    ["/api/users/1%00", "null-byte"],
    ["/api//users/1", "repeated-slash"],
    ["//api/users/1", "repeated-slash"],
    ["/api/users//", "repeated-slash"],
  ];

  for (const [path, expected] of rejected) {
    it(`rejects ${path} as ${expected}`, () => {
      assert.equal(findPathProblem(path), expected);
    });
  }

  it("allows ordinary and legitimately encoded paths", () => {
    for (const path of [
      "/",
      "/api/users/1",
      "/api/users/",
      "/api/users/caf%C3%A9",
      "/api/users/a%20b",
      "/api/users/100%25", // a literal percent sign
      "/files/report%2ejs", // an encoded dot inside a longer segment
      "/api/users/a..b",
      "/api/users/.hidden",
    ]) {
      assert.equal(findPathProblem(path), null, path);
    }
  });
});
