import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import {
  lastRequest,
  rule,
  startRecordingUpstream,
  type Upstream,
} from "../helpers/upstream.js";

describe("path safety", { timeout: 20_000 }, () => {
  let upstream: Upstream;
  let gateway: TestGateway;

  before(async () => {
    upstream = await startRecordingUpstream();
    gateway = await startGateway([
      rule("api", "/api/*", upstream.origin),
      rule("root", "/*", upstream.origin), // a catch-all makes bypasses visible
    ]);
  });

  after(async () => {
    await gateway.close();
    await upstream.close();
  });

  beforeEach(() => {
    upstream.requests.length = 0;
  });

  const rejectedPaths = [
    "/api/users/../orders/1",
    "/api/users/%2e%2e/orders/1",
    "/api%5Cusers/1",
    "/api/users%2f1",
    "/api/users%2F1",
    "/api/users/%252e%252e/orders",
    "/api/users%252f1",
    "/api/users/1%00",
    "/api//users/1",
    "//api/users/1",
  ];

  for (const path of rejectedPaths) {
    it(`rejects ${path} and never contacts the downstream`, async () => {
      const res = await rawRequest(gateway.url, { path });

      assert.equal(res.status, 400);
      assert.equal(upstream.requests.length, 0);
    });
  }

  it("rejects a raw backslash without contacting the downstream", async () => {
    // Node's own HTTP parser may refuse this before our code sees it, so only
    // the status and the untouched downstream are asserted.
    const res = await rawRequest(gateway.url, { path: "/api\\users/1" });

    assert.equal(res.status, 400);
    assert.equal(upstream.requests.length, 0);
  });

  it("answers with the unified error shape and a generic message", async () => {
    const res = await rawRequest(gateway.url, { path: "/api/users%2f1" });
    const body = JSON.parse(res.body.toString());

    assert.equal(body.error.code, "BAD_REQUEST");
    assert.equal(body.error.requestId, res.headers["x-request-id"]);
    assert.doesNotMatch(res.body.toString(), /users%2f1/i); // path is not echoed
  });

  it("forwards legitimate paths exactly as received", async () => {
    for (const path of [
      "/api/users/caf%C3%A9",
      "/api/users/a%20b",
      "/api/users/100%25",
      "/api/files/report%2ejs",
      "/api/users/a..b",
    ]) {
      const res = await rawRequest(gateway.url, { path });
      assert.equal(res.status, 200, path);
      assert.equal(lastRequest(upstream).url, path);
    }
  });

  it("does not inspect the query string", async () => {
    const path = "/api/users/1?next=%2Fhome&url=http://x//y&p=..%2f..";
    const res = await rawRequest(gateway.url, { path });

    assert.equal(res.status, 200);
    assert.equal(lastRequest(upstream).url, path);
  });
});
