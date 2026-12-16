import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveTimeouts } from "../../src/config/timeouts.js";

describe("resolveTimeouts", () => {
  it("uses UPSTREAM_TIMEOUT_MS for every phase when nothing else is set", () => {
    assert.deepEqual(resolveTimeouts({ UPSTREAM_TIMEOUT_MS: 30_000 }), {
      connectMs: 30_000,
      headersMs: 30_000,
      idleMs: 30_000,
      totalMs: null,
    });
  });

  it("lets each phase be overridden on its own", () => {
    const resolved = resolveTimeouts({
      UPSTREAM_TIMEOUT_MS: 30_000,
      UPSTREAM_CONNECT_TIMEOUT_MS: 5_000,
      UPSTREAM_IDLE_TIMEOUT_MS: 60_000,
    });
    assert.equal(resolved.connectMs, 5_000);
    assert.equal(resolved.headersMs, 30_000); // not overridden
    assert.equal(resolved.idleMs, 60_000);
  });

  it("enables the total timeout only when it is set", () => {
    const off = resolveTimeouts({ UPSTREAM_TIMEOUT_MS: 1000 });
    const on = resolveTimeouts({
      UPSTREAM_TIMEOUT_MS: 1000,
      UPSTREAM_TOTAL_TIMEOUT_MS: 600_000,
    });
    assert.equal(off.totalMs, null);
    assert.equal(on.totalMs, 600_000);
  });
});
