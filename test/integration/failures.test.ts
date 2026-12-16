import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import {
  getClosedPort,
  rule,
  startRecordingUpstream,
  startUpstream,
  type Upstream,
} from "../helpers/upstream.js";

describe("upstream failures", { timeout: 30_000 }, () => {
  const upstreams: Upstream[] = [];
  let gateway: TestGateway;

  before(async () => {
    const track = async (pending: Promise<Upstream>) => {
      const upstream = await pending;
      upstreams.push(upstream);
      return upstream;
    };

    // Accepts the request and never answers.
    const hang = await track(startUpstream(() => {}));
    // Kills the connection without responding.
    const reset = await track(startUpstream((req) => req.socket.destroy()));
    // Sends headers and a partial body, then goes silent.
    const stall = await track(
      startUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial");
      }),
    );
    // Sends headers and a partial body, then kills the connection.
    const midReset = await track(
      startUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("partial");
        setTimeout(() => res.socket?.destroy(), 50);
      }),
    );
    const healthy = await track(startRecordingUpstream());
    const deadPort = await getClosedPort();

    gateway = await startGateway(
      [
        rule("hang", "/hang/*", hang.origin),
        rule("reset", "/reset/*", reset.origin),
        rule("stall", "/stall/*", stall.origin),
        rule("mid-reset", "/mid-reset/*", midReset.origin),
        rule("dead", "/dead/*", `http://127.0.0.1:${deadPort}`),
        rule("nodns", "/nodns/*", "http://nonexistent.invalid"),
        rule("healthy", "/healthy/*", healthy.origin),
      ],
      { UPSTREAM_TIMEOUT_MS: "500" },
    );
  });

  after(async () => {
    await gateway.close();
    await Promise.all(upstreams.map((u) => u.close()));
  });

  /** Asserts the unified error shape and that nothing internal leaked. */
  function assertGatewayError(
    res: { status: number; headers: Record<string, unknown>; body: Buffer },
    status: number,
    code: string,
  ) {
    const text = res.body.toString();
    const body = JSON.parse(text);

    assert.equal(res.status, status);
    assert.equal(body.error.code, code);
    assert.equal(body.error.requestId, res.headers["x-request-id"]);
    assert.doesNotMatch(text, /127\.0\.0\.1|localhost|nonexistent|ECONN|UND_ERR|\bat /);
  }

  it("returns 504 when the downstream never answers", async () => {
    const res = await rawRequest(gateway.url, { path: "/hang/x" });
    assertGatewayError(res, 504, "GATEWAY_TIMEOUT");
  });

  it("returns 502 when the downstream resets the connection", async () => {
    const res = await rawRequest(gateway.url, { path: "/reset/x" });
    assertGatewayError(res, 502, "BAD_GATEWAY");
  });

  it("returns 502 when the downstream refuses the connection", async () => {
    const res = await rawRequest(gateway.url, { path: "/dead/x" });
    assertGatewayError(res, 502, "BAD_GATEWAY");
  });

  it("returns 502 when the name does not resolve", { timeout: 15_000 }, async () => {
    const res = await rawRequest(gateway.url, { path: "/nodns/x" });
    assertGatewayError(res, 502, "BAD_GATEWAY");
  });

  it("cuts the connection when the body stalls after headers were sent", async () => {
    const res = await fetch(`${gateway.url}/stall/x`);
    assert.equal(res.status, 200); // already sent, so it can no longer change
    await assert.rejects(res.text());
  });

  it("cuts the connection when the downstream resets mid-body", async () => {
    const res = await fetch(`${gateway.url}/mid-reset/x`);
    assert.equal(res.status, 200);
    await assert.rejects(res.text());
  });

  it("keeps serving healthy routes after all those failures", async () => {
    const res = await fetch(`${gateway.url}/healthy/x`);
    assert.equal(res.status, 200);
  });
});