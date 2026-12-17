# API Gateway

A small HTTP reverse proxy built with Fastify, Zod, Pino and undici. It matches
incoming requests against configured route rules, forwards them to the target
service with streaming bodies, and returns the downstream response unchanged.

**Status:** Phase 1 (routing and proxying) and Phase 1.5 (hardening) are
complete. Docker packaging and hot reload of route rules are next.

## Requirements

- Node.js 22 or newer
- npm

## Quick start

```bash
npm install
cp .env.example .env
npm run dev            # watch mode, pretty logs
```

Run against the fake downstream services:

```bash
node scripts/fake-services/echo.mjs 3001 users &
node scripts/fake-services/echo.mjs 3002 orders &
node scripts/fake-services/echo.mjs 3003 payments &
curl -s "http://localhost:3000/api/users/42?active=true" | jq
```

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Run `src/server.ts` with `tsx` in watch mode, piped through `pino-pretty` |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled build (`node dist/server.js`). No `.env` file is loaded |
| `npm run typecheck` | Type-check `src/` without emitting |
| `npm test` | Run all tests (unit and integration) |
| `npm run test:unit` | Unit tests only |
| `npm run test:integration` | Integration tests only |

## Environment variables

Validated with Zod at startup. An invalid value prints the reason and exits
with code 1. The server never starts half-configured.

| Variable | Default | Rules | Purpose |
|---|---|---|---|
| `PORT` | `3000` | integer, 1 to 65535 | Listening port |
| `HOST` | `0.0.0.0` | non-empty string | Listening address. Must be `0.0.0.0` inside a container |
| `ROUTES_CONFIG_PATH` | `config/routes.json` | non-empty string | Route rules file, resolved against the working directory |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | Pino log level |
| `UPSTREAM_TIMEOUT_MS` | `30000` | positive integer, max 300000 | Default for the connect, headers and idle timeouts below |
| `UPSTREAM_CONNECT_TIMEOUT_MS` | unset | same as above | Time allowed to establish the TCP connection |
| `UPSTREAM_HEADERS_TIMEOUT_MS` | unset | same as above | Time allowed to wait for response headers after the request is sent |
| `UPSTREAM_IDLE_TIMEOUT_MS` | unset | same as above | Longest silence allowed between two chunks of the response body |
| `UPSTREAM_TOTAL_TIMEOUT_MS` | unset (no cap) | positive integer, max 86400000 | Hard cap on the whole exchange: upload, wait and response |
| `MAX_REQUEST_BODY_BYTES` | `10485760` (10 MiB) | positive integer | Default request body limit. A route can override it |
| `UPSTREAM_MAX_CONNECTIONS` | `128` | positive integer, max 10000 | Max simultaneous connections to one downstream origin. Extra requests queue |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | positive integer, max 300000 | How long shutdown waits for in-flight requests before forcing exit |

## Route configuration

`config/routes.json`:

```json
{
  "routes": [
    { "id": "users", "path": "/api/users/*", "target": "http://user-service:3001" },
    { "id": "files", "path": "/api/files/*", "target": "http://file-service:3004", "maxBodyBytes": 524288000 }
  ]
}
```

Validated at startup. The gateway refuses to start on any violation.

| Rule | Detail |
|---|---|
| At least one route | An empty list is rejected |
| `id` | Non-empty and unique |
| `path` | Starts with `/`. `*` is allowed only as a final `/*` segment. No spaces, `?` or `#` |
| Duplicate `path` | Rejected. A duplicate could never win, so it is dead config |
| `target` | A bare http(s) origin: no path, query, fragment or credentials |
| `maxBodyBytes` | Optional positive integer. Overrides `MAX_REQUEST_BODY_BYTES` for this route |
| Unknown keys | Rejected, which catches typos such as `traget` |

### Matching

Matching uses the raw request path: case-sensitive, no percent-decoding, query
string excluded, no trailing-slash normalization.

Precedence, independent of the order in the file:

1. An exact rule beats any prefix rule.
2. Among prefix rules, the longest prefix wins.

`/api/users/*` also matches the bare `/api/users`, but not `/api/usersX`.
`/*` matches everything.

### Rejected paths

The gateway routes on the raw path and forwards that same path. A path that a
downstream could read differently from the gateway is refused with a 400
instead of being normalized. Only the path is checked, never the query string.

| Rejected | Examples |
|---|---|
| Dot segments | `/a/../b`, `/a/%2e%2e/b` |
| Backslashes | `/a\b`, `/a%5cb` |
| Encoded slashes | `/a%2fb` |
| Double encoding | `%252e`, `%252f`, `%255c` |
| Null bytes | `%00` |
| Repeated slashes | `/a//b`, `//a` |
| Invalid percent-encoding | `/a/%zz` (rejected by Fastify, answered in the gateway's own error shape) |

If a service legitimately needs `%2f` or `//`, that needs a per-route opt-in,
which does not exist yet.

## Forwarding behavior

- **Path and query** are forwarded exactly as received. There is no prefix stripping.
- **Method and body** are preserved. Bodies are streamed in both directions and
  never buffered, so any content type works and large transfers use constant memory.
- **Hop-by-hop headers** (`connection`, `keep-alive`, `transfer-encoding`,
  `upgrade`, `te`, `trailer`, `proxy-*`, and anything named in `Connection`) are
  stripped in both directions. They describe a single connection, not the message.
- **`Host`** is rewritten to the target's host. The client's original value goes
  in `X-Forwarded-Host`.
- **`X-Forwarded-For`** is appended to, never replaced. **`X-Forwarded-Proto`**
  and **`X-Forwarded-Host`** are overwritten with what the gateway observed.
- **`Expect`** is not forwarded. The gateway answers `100-continue` itself.
- **Responses** pass through unchanged, including downstream 4xx and 5xx.
- **Client disconnects** cancel the upstream request, so the downstream stops
  working for nobody.

### Trust note for downstream services

Earlier entries in `X-Forwarded-For` come from the client and can be forged.
Downstream services must trust only the **last** entry, which the gateway added.

## Request body limits

Every request body is limited to the route's `maxBodyBytes`, or else
`MAX_REQUEST_BODY_BYTES`. There is no "unlimited" setting: a route that needs
huge uploads gets a large explicit number.

- A declared `Content-Length` over the limit gets an immediate **413**, before
  the downstream is contacted.
- A body with no declared length is counted as it streams. Crossing the limit
  aborts the upstream request and returns a 413.
- If the downstream has already started its response when the limit is crossed,
  the status can no longer change, so the connection is cut and logged.

## Timeouts

| Timeout | Measures |
|---|---|
| connect | Establishing the TCP connection |
| headers | Waiting for the response headers after the request is sent |
| idle | Silence between two chunks of the response body |
| total (optional) | The whole exchange, including a slow client |

The first three each default to `UPSTREAM_TIMEOUT_MS` unless overridden. None of
them caps total duration, so a large download that keeps flowing is never cut
off. Set `UPSTREAM_TOTAL_TIMEOUT_MS` if you want a hard cap.

A timeout before the response headers is a **504**. After the headers have been
sent, the status cannot change, so the gateway cuts the client connection and
logs it. Timers in undici fire a little late, so a 500 ms setting can take
close to a second in practice.

## Request IDs

Every request gets an ID, included in all log lines, the `x-request-id`
response header, error bodies and the downstream request. A client-supplied
`x-request-id` is reused only if it is 1 to 128 characters from
`A-Z a-z 0-9 . _ -`. Otherwise a UUID is generated. Treat the ID as a label,
not as trusted data.

## Gateway errors

All gateway-generated errors share one shape, including errors Fastify raises
before the gateway's own code runs. Downstream responses never use it.

```json
{ "error": { "code": "BAD_GATEWAY", "message": "Upstream service is unreachable", "requestId": "..." } }
```

| Status | Code | Cause |
|---|---|---|
| 400 | `BAD_REQUEST` | Malformed request, unsafe path, or malformed URL |
| 404 | `ROUTE_NOT_FOUND` | No route rule matches |
| 413 | `PAYLOAD_TOO_LARGE` | The request body exceeds the limit |
| 499 | `CLIENT_CLOSED_REQUEST` | The client left first. Logged only, nobody receives it |
| 500 | `INTERNAL_ERROR` | Unexpected gateway bug. Details are logged, never sent |
| 501 | `METHOD_NOT_SUPPORTED` | A method the gateway does not proxy (for example WebDAV) |
| 502 | `BAD_GATEWAY` | Downstream refused, reset, or DNS failed |
| 504 | `GATEWAY_TIMEOUT` | A downstream timeout, or the total timeout |

Messages are generic and never echo the request path or method. The real cause
goes to the logs only.

## Logging

Structured JSON (Pino) to stdout. Each request logs `incoming request` (method,
path and IP only, with **no query string**), `route matched`,
`upstream responded` and `request completed`. Headers and bodies are never
logged. Error logs include the cause chain, which can contain downstream
addresses, so treat logs as operator-only.

## Graceful shutdown

On `SIGTERM` or `SIGINT` the gateway stops accepting connections and lets
in-flight requests finish. Responses sent after shutdown begins carry
`Connection: close`, and idle keep-alive connections are closed, so a pooled
client cannot hold the server open. If requests take longer than
`SHUTDOWN_TIMEOUT_MS`, the gateway exits with code 1.

When running under Docker, set `stop_grace_period` a few seconds **longer** than
`SHUTDOWN_TIMEOUT_MS`. Otherwise Docker sends SIGKILL at the moment the
gateway's own timer fires.

## Project structure

```
src/
  server.ts            entry: env, route rules, build app, listen, signals
  app.ts               buildApp(env, routeTable): assembles Fastify, never listens
  config/              env, timeouts and route-rule schemas and loaders (Zod)
  routing/             matcher (pure), route table (swappable), path safety
  proxy/               catch-all handler, forwarder (undici), body limit, headers, upstream error mapping
  errors/              error codes, GatewayError, unified error handlers
  plugins/             request ID, raw body parser
config/routes.json     route rules (data, not code)
scripts/fake-services/ throwaway downstream servers for manual testing
test/unit/             unit tests for the pure logic
test/integration/      the real gateway against fake downstreams, over real sockets
test/helpers/          fake upstreams, gateway starter, raw HTTP client
```

The active rules live in a `RouteTable` object that the handler queries on
every request. Hot reload (Phase 2) only needs to call `routeTable.replace()`.

## Testing

`npm test` runs the whole suite in about 6 seconds. The integration tests start
the real gateway and in-process fake downstreams on random ports, so they need
no setup and do not collide with anything on your machine.

They cover routing and fidelity, upstream failures, client cancellation,
graceful close, body limits, timeouts, the connection pool, path safety,
malformed URLs and unsupported methods.

The shutdown tests call `app.close()` directly. The signal handlers and the
force-exit timer live in `server.ts` and are verified by hand:

```bash
npm run build
ROUTES_CONFIG_PATH=/tmp/routes.json SHUTDOWN_TIMEOUT_MS=2000 node dist/server.js
# start a slow request, send SIGTERM, expect exit code 1 after about 2 seconds
```

## Fake services (manual testing only)

| Script | Purpose |
|---|---|
| `echo.mjs <port> <name>` | Echoes method, URL, headers and a body hash. `/status/NNN` returns that status with no body |
| `misbehave.mjs <port>` | `/hang` (never answers), `/reset` (kills the socket), `/stall` (partial body then silence), `/error-500` |
| `bulk.mjs <port>` | `/download/<MB>`, `/upload`, `/delay/<sec>` |

## Known limitations

- A very large oversized upload may be reset instead of answered with a 413 on
  slower networks. It was verified only on loopback.
- `Expect: 100-continue` clients upload their body before receiving a 413.
- Timeouts are global. There are no per-route overrides yet.
- No trusted-proxy policy. `X-Forwarded-Proto` is always set to what the gateway
  saw, which is wrong behind a TLS terminator until a `TRUSTED_PROXIES` setting
  exists.
- HTTP/1.1 only. Trailers are not forwarded. Unsupported methods get a 501.
- No TLS. Terminate it in front of the gateway.
- Test files are not type-checked (`tsconfig.json` covers `src` only).

## Roadmap

- Docker image and Compose setup
- Trusted-proxy policy
- Hot reload of route rules