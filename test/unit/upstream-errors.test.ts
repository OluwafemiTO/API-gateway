import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ErrorCode } from "../../src/errors/error-codes.js";
import { mapUpstreamError } from "../../src/proxy/upstream-errors.js";

/** An Error carrying a `code`, like the ones undici and Node produce. */
const withCode = (code: string, cause?: unknown) =>
  Object.assign(new Error(`fake ${code}`), { code, cause });

describe("mapUpstreamError", () => {
  it("maps timeouts to 504", () => {
    for (const code of [
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ]) {
      const mapped = mapUpstreamError(withCode(code));
      assert.equal(mapped?.code, ErrorCode.GATEWAY_TIMEOUT, code);
      assert.equal(mapped?.statusCode, 504, code);
    }
  });

  it("maps unreachable and reset errors to 502", () => {
    for (const code of ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "UND_ERR_SOCKET"]) {
      const mapped = mapUpstreamError(withCode(code));
      assert.equal(mapped?.code, ErrorCode.BAD_GATEWAY, code);
      assert.equal(mapped?.statusCode, 502, code);
    }
  });

  it("finds a code on the cause chain", () => {
    const wrapped = new Error("fetch failed", { cause: withCode("ECONNREFUSED") });
    assert.equal(mapUpstreamError(wrapped)?.statusCode, 502);
  });

  it("returns null for unknown errors, so they stay a 500", () => {
    assert.equal(mapUpstreamError(new Error("a bug")), null);
    assert.equal(mapUpstreamError(withCode("SOMETHING_ELSE")), null);
    assert.equal(mapUpstreamError("not an error"), null);
  });

  it("keeps the original error as cause and does not leak it into the message", () => {
    const original = withCode("ECONNREFUSED");
    const mapped = mapUpstreamError(original);
    assert.equal(mapped?.cause, original);
    assert.doesNotMatch(mapped?.message ?? "", /ECONNREFUSED|localhost/);
  });
});