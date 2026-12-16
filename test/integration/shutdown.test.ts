import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sleep, withTimeout } from "../helpers/async.js";
import { startGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import { rule, startUpstream } from "../helpers/upstream.js";

type Client = (url: string) => Promise<{ status: number; body: string }>;

/** fetch keeps its connection open after the response, like any pooled client. */
const keepAliveClient: Client = async (url) => {
  const res = await fetch(url);
  return { status: res.status, body: await res.text() };
};

/** rawRequest sends no keep-alive, so the connection ends with the response. */
const closingClient: Client = async (url) => {
  const target = new URL(url);
  const res = await rawRequest(target.origin, { path: target.pathname });
  return { status: res.status, body: res.body.toString() };
};

/**
 * These test `app.close()` directly, which is what server.ts calls on
 * SIGTERM. The signal handler and the 10 second force-exit timer live in
 * server.ts and are not covered here.
 *
 * The upstream is closed in `finally` so a failed assertion never leaves a
 * server open and keeps the test process alive.
 */
describe("graceful close", { timeout: 30_000 }, () => {
  const clients = [
    ["keep-alive client (fetch)", keepAliveClient],
    ["connection-close client", closingClient],
  ] as const;

  for (const [name, client] of clients) {
    it(`lets an in-flight request finish: ${name}`, async () => {
      const upstream = await startUpstream((_req, res) => {
        setTimeout(() => {
          res.writeHead(200);
          res.end("done");
        }, 300);
      });
      const gateway = await startGateway([rule("slow", "/slow/*", upstream.origin)]);

      try {
        const inflight = client(`${gateway.url}/slow/x`);
        await sleep(100); // the request is now in flight
        const closing = gateway.close();

        assert.deepEqual(
          await withTimeout(inflight, 3000, "the in-flight request never completed"),
          { status: 200, body: "done" },
        );
        await withTimeout(
          closing,
          3000,
          "gateway.close() never finished after the response was delivered",
        );
      } finally {
        await upstream.close();
      }
    });
  }

  it("lets an in-flight streaming response finish completely", async () => {
    const CHUNKS = 10;
    const upstream = await startUpstream(async (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      for (let i = 0; i < CHUNKS; i++) {
        res.write(Buffer.alloc(1024, 0x62));
        await sleep(50);
      }
      res.end();
    });
    const gateway = await startGateway([rule("stream", "/stream/*", upstream.origin)]);

    try {
      const inflight = fetch(`${gateway.url}/stream/x`).then(
        async (r) => (await r.arrayBuffer()).byteLength,
      );
      await sleep(120); // a few chunks already sent
      const closing = gateway.close();

      assert.equal(
        await withTimeout(inflight, 3000, "the streaming response never completed"),
        CHUNKS * 1024,
      );
      await withTimeout(
        closing,
        3000,
        "gateway.close() never finished after the stream ended",
      );
    } finally {
      await upstream.close();
    }
  });
});