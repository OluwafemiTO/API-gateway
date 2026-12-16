import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasDotSegments } from "../../src/routing/path-safety.js";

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