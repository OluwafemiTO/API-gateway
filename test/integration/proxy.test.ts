import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { startGateway, type TestGateway } from "../helpers/gateway.js";
import { rawRequest } from "../helpers/http-client.js";
import {
  lastRequest,
  rule,
  startRecordingUpstream,
  type RecordedRequest,
  type Upstream,
} from "../helpers/upstream.js";

/**
 * A responder that tags every answer with the service name, supports forced
 * statuses (`/status/404`) and multiple Set-Cookie headers (`/cookies`), and
 * always sends a deliberate `x-request-id` the gateway must not pass on.
 */
function serve(name: string) {
  return (request: RecordedRequest, res: ServerResponse): void => {
    const base = { "x-served-by": name, "x-request-id": "from-downstream" };

    const forced = /\/status\/(\d{3})/.exec(request.url);
    if (forced) {
      const status = Number(forced[1]);
      if (status === 204 || status === 304) {
        res.writeHead(status, base);
        res.end();
        return;
      }
      res.writeHead(status, { ...base, "content-type": "application/json" });
      res.end(JSON.stringify({ from: name, status }));
      return;
    }

    if (request.url.includes("/cookies")) {
      res.writeHead(200, { ...base, "set-cookie": ["a=1", "b=2"] });
      res.end("ok");
      return;
    }

    res.writeHead(200, { ...base, "content-type": "application/json" });
    res.end(JSON.stringify({ service: name }));
  };
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe("proxying", { timeout: 20_000 }, () => {
  let users: Upstream;
  let orders: Upstream;
  let gateway: TestGateway;

  before(async () => {
    users = await startRecordingUpstream(serve("users"));
    orders = await startRecordingUpstream(serve("orders"));
    gateway = await startGateway([
      rule("users", "/api/users/*", users.origin),
      rule("orders", "/api/orders/*", orders.origin),
    ]);
  });

  after(async () => {
    await gateway.close();
    await users.close();
    await orders.close();
  });

  beforeEach(() => {
    users.requests.length = 0;
    orders.requests.length = 0;
  });

  describe("routing", () => {
    it("sends each path to its own downstream", async () => {
      const a = await fetch(`${gateway.url}/api/users/1`);
      const b = await fetch(`${gateway.url}/api/orders/1`);

      assert.equal(a.headers.get("x-served-by"), "users");
      assert.equal(b.headers.get("x-served-by"), "orders");
      assert.equal(users.requests.length, 1);
      assert.equal(orders.requests.length, 1);
    });

    it("returns the unified 404 when no rule matches", async () => {
      const res = await rawRequest(gateway.url, { path: "/nothing/here" });
      const body = JSON.parse(res.body.toString());

      assert.equal(res.status, 404);
      assert.equal(body.error.code, "ROUTE_NOT_FOUND");
      assert.equal(body.error.requestId, res.headers["x-request-id"]);
      assert.equal(users.requests.length + orders.requests.length, 0);
    });

    it("rejects dot segments with a 400 and contacts no downstream", async () => {
      for (const path of [
        "/api/users/../orders/1",
        "/api/users/%2e%2e/orders/1",
        "/api/users/./1",
      ]) {
        const res = await rawRequest(gateway.url, { path });
        assert.equal(res.status, 400, path);
        assert.equal(JSON.parse(res.body.toString()).error.code, "BAD_REQUEST");
      }
      assert.equal(users.requests.length + orders.requests.length, 0);
    });
  });

  describe("request fidelity", () => {
    it("preserves path and query string byte for byte", async () => {
      const query = "?active=true&tag=a&tag=b&q=caf%C3%A9&space=a%20b";
      await fetch(`${gateway.url}/api/users/42${query}`);
      assert.equal(lastRequest(users).url, `/api/users/42${query}`);
    });

    it("preserves every method", async () => {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        await fetch(`${gateway.url}/api/users/1`, { method });
        assert.equal(lastRequest(users).method, method);
      }
    });

    it("forwards a JSON body and its content type", async () => {
      await fetch(`${gateway.url}/api/users`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "ada" }),
      });
      const seen = lastRequest(users);
      assert.equal(seen.body.toString(), '{"name":"ada"}');
      assert.equal(seen.headers["content-type"], "application/json");
    });

    it("forwards a binary body byte for byte", async () => {
      const bytes = randomBytes(100_000);
      await fetch(`${gateway.url}/api/users`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
      });
      assert.equal(sha256(lastRequest(users).body), sha256(bytes));
    });

    it("forwards a body with no content-type at all", async () => {
      await rawRequest(gateway.url, {
        method: "POST",
        path: "/api/users",
        body: "raw bytes",
      });
      const seen = lastRequest(users);
      assert.equal(seen.body.toString(), "raw bytes");
      assert.equal(seen.headers["content-type"], undefined);
    });

    it("forwards a body on a GET", async () => {
      await rawRequest(gateway.url, {
        method: "GET",
        path: "/api/users/1",
        body: "hello",
      });
      assert.equal(lastRequest(users).body.toString(), "hello");
    });
  });

  describe("headers", () => {
    it("rewrites Host and sets the forwarding and request-ID headers", async () => {
      const res = await rawRequest(gateway.url, {
        path: "/api/users/1",
        headers: {
          "x-forwarded-for": "198.51.100.1",
          "x-forwarded-proto": "https",
          "x-request-id": "my-trace-123",
        },
      });
      const seen = lastRequest(users).headers;

      assert.equal(seen.host, new URL(users.origin).host);
      assert.equal(seen["x-forwarded-for"], "198.51.100.1, 127.0.0.1");
      assert.equal(seen["x-forwarded-proto"], "http"); // spoofed value overwritten
      assert.equal(seen["x-forwarded-host"], new URL(gateway.url).host);
      assert.equal(seen["x-request-id"], "my-trace-123");
      assert.equal(res.headers["x-request-id"], "my-trace-123");
    });

    it("does not forward headers named in the Connection header", async () => {
      await rawRequest(gateway.url, {
        path: "/api/users/1",
        headers: { connection: "close, x-hop", "x-hop": "1", "x-keep": "2" },
      });
      const seen = lastRequest(users).headers;
      assert.equal(seen["x-hop"], undefined);
      assert.equal(seen["x-keep"], "2");
    });

    it("passes authorization and cookies through untouched", async () => {
      await rawRequest(gateway.url, {
        path: "/api/users/1",
        headers: { authorization: "Bearer t", cookie: "sid=abc" },
      });
      const seen = lastRequest(users).headers;
      assert.equal(seen.authorization, "Bearer t");
      assert.equal(seen.cookie, "sid=abc");
    });

    it("keeps the gateway's request ID and drops the downstream's", async () => {
      const res = await rawRequest(gateway.url, { path: "/api/users/1" });
      assert.notEqual(res.headers["x-request-id"], "from-downstream");
      assert.equal(res.headers["x-served-by"], "users");
    });

    it("preserves multiple Set-Cookie headers", async () => {
      const res = await rawRequest(gateway.url, { path: "/api/users/cookies" });
      assert.deepEqual(res.headers["set-cookie"], ["a=1", "b=2"]);
    });
  });

  describe("downstream responses", () => {
    it("passes downstream 404 and 500 through untouched", async () => {
      for (const status of [404, 500]) {
        const res = await rawRequest(gateway.url, {
          path: `/api/users/status/${status}`,
        });
        assert.equal(res.status, status);
        assert.deepEqual(JSON.parse(res.body.toString()), { from: "users", status });
        assert.equal(res.headers["x-served-by"], "users");
      }
    });

    it("handles HEAD, 204 and 304 without hanging", async () => {
      const head = await rawRequest(gateway.url, {
        method: "HEAD",
        path: "/api/users/1",
      });
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);

      for (const status of [204, 304]) {
        const res = await rawRequest(gateway.url, {
          path: `/api/users/status/${status}`,
        });
        assert.equal(res.status, status);
        assert.equal(res.body.length, 0);
      }
    });

    it("releases connections after many bodyless responses", async () => {
      for (let i = 0; i < 30; i++) {
        const res = await rawRequest(gateway.url, { path: "/api/users/status/204" });
        assert.equal(res.status, 204);
      }
    });
  });
});