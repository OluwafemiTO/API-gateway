import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { after, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import { rule, startUpstream, type Upstream } from "../helpers/upstream.js";

/**
 * The upstream records every distinct socket it served requests on. With
 * keep-alive pooling, that number is the number of connections the gateway
 * opened. Each response takes 200 ms, so a burst genuinely overlaps.
 */
describe("upstream connection pool", { timeout: 20_000 }, () => {
  const upstreams: Upstream[] = [];
  const gateways: TestGateway[] = [];

  after(async () => {
    await Promise.all(gateways.map((g) => g.close()));
    await Promise.all(upstreams.map((u) => u.close()));
  });

  async function setup(env: Record<string, string> = {}) {
    const sockets = new Set<Socket>();
    const upstream = await startUpstream((req, res) => {
      sockets.add(req.socket);
      setTimeout(() => {
        res.writeHead(200);
        res.end("ok");
      }, 200);
    });
    upstreams.push(upstream);

    const gateway = await startGateway(
      [rule("t", "/t/*", upstream.origin)],
      { UPSTREAM_TIMEOUT_MS: "5000", ...env },
    );
    gateways.push(gateway);
    return { gateway, sockets };
  }

  const burst = (gateway: TestGateway, count: number) =>
    Promise.all(
      Array.from({ length: count }, () =>
        rawRequest(gateway.url, { path: "/t/x" }).then((r) => r.status),
      ),
    );

  it("never opens more connections than the cap, and every request still succeeds", async () => {
    const { gateway, sockets } = await setup({ UPSTREAM_MAX_CONNECTIONS: "2" });

    const statuses = await burst(gateway, 8);

    assert.deepEqual(statuses, Array(8).fill(200));
    assert.ok(sockets.size <= 2, `opened ${sockets.size} connections, cap was 2`);
  });

  it("opens one connection per concurrent request without a low cap (control)", async () => {
    const { gateway, sockets } = await setup(); // default cap of 128

    await burst(gateway, 8);

    // If this were 2 or fewer, the test above would prove nothing.
    assert.ok(sockets.size > 2, `only ${sockets.size} connections were opened`);
  });

  it("reuses one connection for sequential requests", async () => {
    const { gateway, sockets } = await setup();

    for (let i = 0; i < 5; i++) {
      const res = await rawRequest(gateway.url, { path: "/t/x" });
      assert.equal(res.status, 200);
    }

    assert.equal(sockets.size, 1);
  });
});
