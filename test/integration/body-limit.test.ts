import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import {
  lastRequest,
  rule,
  startRecordingUpstream,
  type Upstream,
} from "../helpers/upstream.js";

const GLOBAL_LIMIT = 1000;
const BIG_LIMIT = 5000;

describe("request body limits", { timeout: 20_000 }, () => {
  let upstream: Upstream;
  let gateway: TestGateway;

  before(async () => {
    upstream = await startRecordingUpstream();
    gateway = await startGateway(
      [
        rule("small", "/small/*", upstream.origin),
        { ...rule("big", "/big/*", upstream.origin), maxBodyBytes: BIG_LIMIT },
      ],
      { MAX_REQUEST_BODY_BYTES: String(GLOBAL_LIMIT) },
    );
  });

  after(async () => {
    await gateway.close();
    await upstream.close();
  });

  beforeEach(() => {
    upstream.requests.length = 0;
  });

  const post = (path: string, size: number) =>
    rawRequest(gateway.url, {
      method: "POST",
      path,
      body: Buffer.alloc(size, 0x61),
    });

  /** Sends a chunked body (no Content-Length), one write per entry. */
  function postChunked(path: string, chunkSizes: number[]) {
    return new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((resolve, reject) => {
      const base = new URL(gateway.url);
      const req = http.request(
        {
          host: base.hostname,
          port: base.port,
          method: "POST",
          path,
          headers: { "transfer-encoding": "chunked" },
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      req.on("error", reject);
      for (const size of chunkSizes) req.write(Buffer.alloc(size, 0x62));
      req.end();
    });
  }

  describe("declared Content-Length", () => {
    it("rejects an oversized body with a 413 before contacting the downstream", async () => {
      const res = await post("/small/x", GLOBAL_LIMIT + 1000);
      const body = JSON.parse(res.body.toString());

      assert.equal(res.status, 413);
      assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
      assert.equal(body.error.requestId, res.headers["x-request-id"]);
      assert.equal(upstream.requests.length, 0);
    });

    it("asks the client to close the connection after a 413", async () => {
      const res = await post("/small/x", GLOBAL_LIMIT + 1000);
      assert.equal(res.headers.connection, "close");
    });

    it("allows a body exactly at the limit and rejects one byte over", async () => {
      const ok = await post("/small/x", GLOBAL_LIMIT);
      assert.equal(ok.status, 200);
      assert.equal(lastRequest(upstream).body.length, GLOBAL_LIMIT);

      upstream.requests.length = 0;
      const tooBig = await post("/small/x", GLOBAL_LIMIT + 1);
      assert.equal(tooBig.status, 413);
      assert.equal(upstream.requests.length, 0);
    });
  });

  describe("chunked bodies (no Content-Length)", () => {
    it("rejects a body that crosses the limit while streaming", async () => {
      const res = await postChunked("/small/x", [500, 500, 500]);

      assert.equal(res.status, 413);
      assert.equal(JSON.parse(res.body).error.code, "PAYLOAD_TOO_LARGE");
      // The downstream never saw a complete body.
      assert.equal(upstream.requests.length, 0);
    });

    it("allows a chunked body under and exactly at the limit", async () => {
      const under = await postChunked("/small/x", [400, 400]);
      assert.equal(under.status, 200);
      assert.equal(lastRequest(upstream).body.length, 800);

      const exact = await postChunked("/small/x", [500, 500]);
      assert.equal(exact.status, 200);
      assert.equal(lastRequest(upstream).body.length, 1000);
    });
  });

  describe("per-route override", () => {
    it("lets a route accept more than the global limit", async () => {
      const res = await post("/big/x", 3000);
      assert.equal(res.status, 200);
      assert.equal(lastRequest(upstream).body.length, 3000);
    });

    it("still enforces the route's own limit", async () => {
      const res = await post("/big/x", 6000);
      assert.equal(res.status, 413);
      assert.match(JSON.parse(res.body.toString()).error.message, /5000/);
    });
  });

  it("keeps serving normally after rejections", async () => {
    await post("/small/x", GLOBAL_LIMIT + 1000);
    await postChunked("/small/x", [500, 500, 500]);

    const res = await rawRequest(gateway.url, { path: "/small/x" });
    assert.equal(res.status, 200);
  });
});
