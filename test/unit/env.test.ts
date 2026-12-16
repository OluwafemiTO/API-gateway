import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadEnv } from "../../src/config/env.js";

describe("loadEnv", () => {
  it("applies defaults when nothing is set", () => {
    const env = loadEnv({});
    assert.equal(env.PORT, 3000);
    assert.equal(env.UPSTREAM_TIMEOUT_MS, 30_000);
    assert.equal(env.MAX_REQUEST_BODY_BYTES, 10_485_760);
    assert.equal(env.UPSTREAM_MAX_CONNECTIONS, 128);
    assert.equal(env.SHUTDOWN_TIMEOUT_MS, 10_000);
    assert.equal(env.UPSTREAM_CONNECT_TIMEOUT_MS, undefined);
    assert.equal(env.UPSTREAM_TOTAL_TIMEOUT_MS, undefined);
  });

  it("parses the optional settings from strings", () => {
    const env = loadEnv({
      UPSTREAM_CONNECT_TIMEOUT_MS: "5000",
      UPSTREAM_TOTAL_TIMEOUT_MS: "600000",
      UPSTREAM_MAX_CONNECTIONS: "16",
      SHUTDOWN_TIMEOUT_MS: "15000",
    });
    assert.equal(env.UPSTREAM_CONNECT_TIMEOUT_MS, 5000);
    assert.equal(env.UPSTREAM_TOTAL_TIMEOUT_MS, 600_000);
    assert.equal(env.UPSTREAM_MAX_CONNECTIONS, 16);
    assert.equal(env.SHUTDOWN_TIMEOUT_MS, 15_000);
  });

  it("rejects invalid values and names the variable", () => {
    for (const bad of [
      { PORT: "abc" },
      { LOG_LEVEL: "loud" },
      { UPSTREAM_TIMEOUT_MS: "-5" },
      { UPSTREAM_TOTAL_TIMEOUT_MS: "abc" },
      { UPSTREAM_IDLE_TIMEOUT_MS: "0" },
      { MAX_REQUEST_BODY_BYTES: "0" },
      { UPSTREAM_MAX_CONNECTIONS: "0" },
      { UPSTREAM_MAX_CONNECTIONS: "1.5" },
      { SHUTDOWN_TIMEOUT_MS: "0" },
      { SHUTDOWN_TIMEOUT_MS: "999999999" },
    ]) {
      const [name] = Object.keys(bad);
      assert.throws(() => loadEnv(bad), new RegExp(name as string), name);
    }
  });
});
