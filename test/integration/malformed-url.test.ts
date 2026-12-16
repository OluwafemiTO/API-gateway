import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import { rule, startRecordingUpstream, type Upstream } from "../helpers/upstream.js";

/**
 * Fastify rejects invalid percent-encoding before routing, so these requests
 * never reach our handler. The response must still use the gateway's one
 * error shape (FR-16) and must not echo the path back.
 */
describe("malformed URLs", { timeout: 20_000 }, () => {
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

  for (const path of ["/api/users/%zz", "/api/users/%", "/api/users/%4"]) {
    it(`answers ${path} with the unified 400`, async () => {
      const res = await rawRequest(gateway.url, { path });
      const text = res.body.toString();
      const body = JSON.parse(text);

      assert.equal(res.status, 400);
      assert.equal(body.error.code, "BAD_REQUEST");
      assert.equal(body.error.requestId, res.headers["x-request-id"]);
      assert.ok(body.error.requestId, "request ID is present");
      assert.equal(Object.keys(body).length, 1); // nothing besides `error`
      assert.ok(!text.includes(path), "the path must not be echoed back");
      assert.equal(upstream.requests.length, 0);
    });
  }

  it("keeps serving after malformed requests", async () => {
    const res = await rawRequest(gateway.url, { path: "/api/users/1" });
    assert.equal(res.status, 200);
  });
});
