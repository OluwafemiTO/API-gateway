import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { deferred, sleep, withTimeout } from "../helpers/async.js";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import { rule, startUpstream, type Upstream } from "../helpers/upstream.js";

/**
 * Each test sets ONE timeout short and leaves the general one long. A test
 * can then only pass if that specific setting is the one doing the work.
 * Undici's timers fire late (a 300 ms setting really fires near 1 s), so the
 * time bounds here are generous. They still sit far below the long settings.
 */
describe("timeouts", { timeout: 30_000 }, () => {
  const upstreams: Upstream[] = [];
  const gateways: TestGateway[] = [];

  after(async () => {
    await Promise.all(gateways.map((g) => g.close()));
    await Promise.all(upstreams.map((u) => u.close()));
  });

  async function setup(upstream: Upstream, env: Record<string, string>) {
    upstreams.push(upstream);
    const gateway = await startGateway([rule("t", "/t/*", upstream.origin)], env);
    gateways.push(gateway);
    return gateway;
  }

  it("total timeout returns 504 although every phase timeout is longer", async () => {
    const gateway = await setup(await startUpstream(() => {}), {
      UPSTREAM_TIMEOUT_MS: "10000",
      UPSTREAM_TOTAL_TIMEOUT_MS: "400",
    });

    const started = Date.now();
    const res = await withTimeout(
      rawRequest(gateway.url, { path: "/t/x" }),
      6000,
      "the total timeout never fired",
    );
    const elapsed = Date.now() - started;

    assert.equal(res.status, 504);
    const body = JSON.parse(res.body.toString());
    assert.equal(body.error.code, "GATEWAY_TIMEOUT");
    assert.equal(body.error.requestId, res.headers["x-request-id"]);
    assert.ok(elapsed < 3000, `took ${elapsed}ms, expected the 400ms total timeout`);
  });

  it("total timeout cuts a stream that never goes idle", async () => {
    const closed = deferred<void>();
    const gateway = await setup(
      await startUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        const timer = setInterval(() => res.write("tick\n"), 100);
        res.once("close", () => {
          clearInterval(timer);
          closed.resolve();
        });
      }),
      { UPSTREAM_TIMEOUT_MS: "5000", UPSTREAM_TOTAL_TIMEOUT_MS: "600" },
    );

    const res = await fetch(`${gateway.url}/t/x`);
    assert.equal(res.status, 200); // headers were already sent, so no 504 here

    await withTimeout(
      assert.rejects(res.text()),
      4000,
      "the stream was never cut by the total timeout",
    );
    await withTimeout(
      closed.promise,
      3000,
      "the downstream was never told the total timeout cut the request",
    );
  });

  it("does not cut a stream that keeps flowing past the idle timeout", async () => {
    const gateway = await setup(
      await startUpstream(async (_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        for (let i = 0; i < 12; i++) {
          res.write("x".repeat(10));
          await sleep(100); // about 1.2 s in total, longer than the idle timeout
        }
        res.end();
      }),
      { UPSTREAM_TIMEOUT_MS: "5000", UPSTREAM_IDLE_TIMEOUT_MS: "1000" },
    );

    const res = await fetch(`${gateway.url}/t/x`);
    assert.equal((await res.text()).length, 120);
  });

  it("the headers timeout can be set apart from the general one", async () => {
    const gateway = await setup(await startUpstream(() => {}), {
      UPSTREAM_TIMEOUT_MS: "10000",
      UPSTREAM_HEADERS_TIMEOUT_MS: "300",
    });

    const started = Date.now();
    const res = await withTimeout(
      rawRequest(gateway.url, { path: "/t/x" }),
      6000,
      "the headers timeout never fired",
    );
    const elapsed = Date.now() - started;

    assert.equal(res.status, 504);
    assert.ok(elapsed < 4000, `took ${elapsed}ms, expected about 300ms`);
  });

  it("the idle timeout can be set apart from the general one", async () => {
    const gateway = await setup(
      await startUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial"); // then silence
      }),
      { UPSTREAM_TIMEOUT_MS: "10000", UPSTREAM_IDLE_TIMEOUT_MS: "300" },
    );

    const res = await fetch(`${gateway.url}/t/x`);
    assert.equal(res.status, 200);
    await withTimeout(
      assert.rejects(res.text()),
      5000,
      "the stalled body was never cut by the idle timeout",
    );
  });
});
