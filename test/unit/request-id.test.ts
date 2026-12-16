import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveRequestId } from "../../src/plugins/request-id.js";

const UUID = /^[0-9a-f-]{36}$/;

describe("resolveRequestId", () => {
  it("reuses a valid client-supplied ID", () => {
    for (const id of ["my-trace-123", "a.b_c-D", "x".repeat(128)]) {
      assert.equal(resolveRequestId(id), id);
    }
  });

  it("generates a UUID when the header is missing", () => {
    assert.match(resolveRequestId(undefined), UUID);
  });

  it("replaces invalid values with a UUID", () => {
    const invalid = [
      "",
      "has space",
      "a,b", // also what Node produces for a duplicated header
      'quote"d',
      "line\nbreak",
      "x".repeat(129),
    ];
    for (const id of invalid) {
      assert.match(resolveRequestId(id), UUID, JSON.stringify(id));
    }
  });

  it("replaces an array value", () => {
    assert.match(resolveRequestId(["a", "b"]), UUID);
  });

  it("generates a different ID each time", () => {
    assert.notEqual(resolveRequestId(undefined), resolveRequestId(undefined));
  });
});