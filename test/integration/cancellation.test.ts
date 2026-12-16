import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { deferred, withTimeout } from "../helpers/async.js";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rule, startRecordingUpstream, startUpstream, type Upstream } from "../helpers/upstream.js";

/**
 * When a client abandons a request, the gateway must stop the downstream work
 * too. Each test makes the downstream report how it ended: a downstream that
 * is never told the client left would never see its connection close, and the
 * test would time out with a message naming what didn't happen.
 */
describe("client cancellation", { timeout: 30_000 }, () => {
  let healthy: Upstream;
  const upstreams: Upstream[] = [];
  const gateways: TestGateway[] = [];

  before(async () => {
    healthy = await startRecordingUpstream();
  });

  after(async () => {
    await Promise.all(gateways.map((g) => g.close()));
    await Promise.all([healthy, ...upstreams].map((u) => u.close()));
  });

  async function setup(upstream: Upstream, path: string) {
    upstreams.push(upstream);
    const gateway = await startGateway(
      [
        rule("target", `${path}/*`, upstream.origin),
        rule("healthy", "/healthy/*", healthy.origin),
      ],
      { UPSTREAM_TIMEOUT_MS: "10000" },
    );
    gateways.push(gateway);
    return gateway;
  }

  it("stops the downstream when the client aborts a download", async () => {
    const closed = deferred<boolean>();

    const gateway = await setup(
      await startUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        // `finished` is false when the connection died before we ended.
        res.once("close", () => closed.resolve(res.writableFinished));

        // An endless body that respects backpressure. If nothing cancels us,
        // we stall on "drain" forever and never see "close".
        const chunk = Buffer.alloc(64 * 1024, 0x61);
        const pump = () => {
          while (!res.destroyed) {
            if (!res.write(chunk)) {
              res.once("drain", pump);
              return;
            }
          }
        };
        pump();
      }),
      "/download",
    );

    const gotData = deferred<void>();
    const clientReq = http.get(`${gateway.url}/download/x`);
    clientReq.on("error", () => {});
    clientReq.on("response", (res) => {
      res.on("error", () => {});
      res.once("data", () => gotData.resolve());
    });

    await withTimeout(gotData.promise, 5000, "client never received data");
    clientReq.destroy();

    const finishedNormally = await withTimeout(
      closed.promise,
      5000,
      "downstream was never told the client left",
    );
    assert.equal(finishedNormally, false);
  });

  it("stops the downstream when the client aborts an upload", async () => {
    const receivedFirstChunk = deferred<void>();
    const closed = deferred<boolean>();

    const gateway = await setup(
      await startUpstream((req, res) => {
        req.on("data", () => receivedFirstChunk.resolve());
        // `req.complete` is false when the body was cut short.
        res.once("close", () => closed.resolve(req.complete));
      }),
      "/upload",
    );

    const clientReq = http.request(`${gateway.url}/upload/x`, {
      method: "POST",
      headers: { "transfer-encoding": "chunked" },
    });
    clientReq.on("error", () => {});
    clientReq.write(Buffer.alloc(1024, 1)); // body started, never finished

    await withTimeout(receivedFirstChunk.promise, 5000, "downstream got no data");
    clientReq.destroy();

    const bodyWasComplete = await withTimeout(
      closed.promise,
      5000,
      "downstream was never told the upload was aborted",
    );
    assert.equal(bodyWasComplete, false);
  });

  it("keeps serving after clients abort", async () => {
    const gateway = await setup(await startUpstream(() => {}), "/hang");

    const aborted = http.get(`${gateway.url}/hang/x`);
    aborted.on("error", () => {});
    setTimeout(() => aborted.destroy(), 100);

    const res = await fetch(`${gateway.url}/healthy/x`);
    assert.equal(res.status, 200);
  });
  it("stops the downstream when the client aborts before any response", async () => {
    const received = deferred<void>();
    const closed = deferred<void>();

    const gateway = await setup(
      await startUpstream((req) => {
        received.resolve();
        req.socket.once("close", () => closed.resolve());
        // Never answers.
      }),
      "/wait",
    );

    const clientReq = http.get(`${gateway.url}/wait/x`);
    clientReq.on("error", () => {});

    await withTimeout(received.promise, 5000, "downstream never got the request");
    clientReq.destroy();

    await withTimeout(
      closed.promise,
      3000,
      "downstream was never told the client left (its request is still pending)",
    );
  });
});