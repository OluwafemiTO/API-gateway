import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildClientHeaders,
  buildUpstreamHeaders,
  stripHopByHop,
  requestHasBody
} from "../../src/proxy/headers.js";

const ctx = {
  targetHost: "user-service:3001",
  originalHost: "gateway.example.com",
  clientIp: "203.0.113.9",
  protocol: "http",
  requestId: "req-1",
};

describe("stripHopByHop", () => {
  it("removes the standard hop-by-hop headers", () => {
    const out = stripHopByHop({
      connection: "keep-alive",
      "keep-alive": "timeout=5",
      "transfer-encoding": "chunked",
      upgrade: "websocket",
      "content-type": "text/plain",
    });
    assert.deepEqual(out, { "content-type": "text/plain" });
  });

  it("removes headers named in the Connection header", () => {
    const out = stripHopByHop({
      connection: "close, X-Foo",
      "x-foo": "1",
      "x-bar": "2",
    });
    assert.deepEqual(out, { "x-bar": "2" });
  });
});

describe("buildUpstreamHeaders", () => {
  it("rewrites Host and keeps the original in X-Forwarded-Host", () => {
    const out = buildUpstreamHeaders({ host: "gateway.example.com" }, ctx);
    assert.equal(out.host, "user-service:3001");
    assert.equal(out["x-forwarded-host"], "gateway.example.com");
  });

  it("appends to an existing X-Forwarded-For chain", () => {
    const out = buildUpstreamHeaders({ "x-forwarded-for": "198.51.100.1" }, ctx);
    assert.equal(out["x-forwarded-for"], "198.51.100.1, 203.0.113.9");
  });

  it("starts the chain when there is none", () => {
    assert.equal(buildUpstreamHeaders({}, ctx)["x-forwarded-for"], "203.0.113.9");
  });

  it("overwrites client-supplied proto and request ID", () => {
    const out = buildUpstreamHeaders(
      { "x-forwarded-proto": "https", "x-request-id": "spoofed" },
      ctx,
    );
    assert.equal(out["x-forwarded-proto"], "http");
    assert.equal(out["x-request-id"], "req-1");
  });

  it("passes other headers through untouched", () => {
    const out = buildUpstreamHeaders(
      { authorization: "Bearer t", cookie: "a=1", "content-type": "application/octet-stream" },
      ctx,
    );
    assert.equal(out.authorization, "Bearer t");
    assert.equal(out.cookie, "a=1");
    assert.equal(out["content-type"], "application/octet-stream");
  });
});

describe("buildClientHeaders", () => {
  it("drops downstream x-request-id and hop-by-hop headers, keeps set-cookie values", () => {
    const out = buildClientHeaders({
      "x-request-id": "from-downstream",
      connection: "close",
      "set-cookie": ["a=1", "b=2"],
    });
    assert.deepEqual(out, { "set-cookie": ["a=1", "b=2"] });
  });
});

describe("requestHasBody", () => {
  it("is true for a non-zero Content-Length", () => {
    assert.equal(requestHasBody({ "content-length": "12" }), true);
  });

  it("is true for chunked requests with no Content-Length", () => {
    assert.equal(requestHasBody({ "transfer-encoding": "chunked" }), true);
  });

  it("is false for no body headers or a zero Content-Length", () => {
    assert.equal(requestHasBody({}), false);
    assert.equal(requestHasBody({ "content-length": "0" }), false);
  });
});

describe("buildUpstreamHeaders and Expect", () => {
  it("does not forward Expect", () => {
    const out = buildUpstreamHeaders({ expect: "100-continue" }, ctx);
    assert.equal(out.expect, undefined);
  });
});