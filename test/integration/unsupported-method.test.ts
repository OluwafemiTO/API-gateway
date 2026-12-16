import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import { rule, startRecordingUpstream, type Upstream } from "../helpers/upstream.js";

/**
 * Methods the gateway doesn't proxy never reach the catch-all handler. They
 * must still get the unified error shape (FR-16), with the request ID, and
 * must not echo the method or path back to the client.
 */
describe("unsupported methods", { timeout: 20_000 }, () => {
  let upstream: Upstream;
  let gateway: TestGateway;

  before(async () => {
    upstream = await startRecordingUpstream();
    gateway = await startGateway([rule("api", "/api/*", upstream.origin)]);
  });

  after(async () => {
    await gateway.close();
    await upstream.close();
  });

  for (const method of ["PROPFIND", "MKCOL"]) {
    it(`answers ${method} with the unified 501 and no echo`, async () => {
      const res = await rawRequest(gateway.url, { method, path: "/api/users/1" });
      const text = res.body.toString();
      const body = JSON.parse(text);

      assert.equal(res.status, 501);
      assert.equal(body.error.code, "METHOD_NOT_SUPPORTED");
      assert.equal(body.error.requestId, res.headers["x-request-id"]);
      assert.ok(body.error.requestId, "request ID is present");
      assert.equal(Object.keys(body).length, 1); // nothing besides `error`
      assert.ok(!text.includes(method), "the method must not be echoed back");
      assert.ok(!text.includes("/api/users/1"), "the path must not be echoed back");
      assert.equal(upstream.requests.length, 0);
    });
  }

  it("keeps serving normal requests afterwards", async () => {
    const res = await rawRequest(gateway.url, { path: "/api/users/1" });
    assert.equal(res.status, 200);
  });
});
