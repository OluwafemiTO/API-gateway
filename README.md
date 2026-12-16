# API Gateway

A small HTTP reverse proxy built with Fastify, Zod and Pino. It matches incoming
requests against configured route rules, forwards them to the target service
with streaming bodies, and returns the downstream response unchanged.

**Status:** Phase 1 complete (routing and proxying). Hot reload and Docker are
planned.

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

| Script              | Purpose                                                                   |
| ------------------- | ------------------------------------------------------------------------- |
| `npm run dev`       | Run `src/server.ts` with `tsx` in watch mode, piped through `pino-pretty` |
| `npm run build`     | Compile TypeScript to `dist/`                                             |
| `npm start`         | Run the compiled build (`node dist/server.js`). No `.env` file is loaded  |
| `npm run typecheck` | Type-check without emitting                                               |
| `npm test`          | Run unit tests (`node:test` through `tsx`)                                |

## Environment variables

Validated with Zod at startup. An invalid value prints the reason and exits
with code 1. The server never starts half-configured.

| Variable              | Default              | Rules                                                        | Purpose                                                                                                  |
| --------------------- | -------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `PORT`                | `3000`               | integer, 1 to 65535                                          | Listening port                                                                                           |
| `HOST`                | `0.0.0.0`            | non-empty string                                             | Listening address. Must be `0.0.0.0` inside a container                                                  |
| `ROUTES_CONFIG_PATH`  | `config/routes.json` | non-empty string                                             | Route rules file, resolved against the working directory                                                 |
| `LOG_LEVEL`           | `info`               | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | Pino log level                                                                                           |
| `UPSTREAM_TIMEOUT_MS` | `30000`              | positive integer, max 300000                                 | Applied to connect, response headers and idle gaps in the response body. Not a cap on total request time |

## Route configuration

`config/routes.json`:

```json
{
  "routes": [
    {
      "id": "users",
      "path": "/api/users/*",
      "target": "http://user-service:3001"
    }
  ]
}
```

Validated at startup. The gateway refuses to start on any violation.

| Rule               | Detail                                                                              |
| ------------------ | ----------------------------------------------------------------------------------- |
| At least one route | An empty list is rejected                                                           |
| `id`               | Non-empty and unique                                                                |
| `path`             | Starts with `/`. `*` is allowed only as a final `/*` segment. No spaces, `?` or `#` |
| Duplicate `path`   | Rejected. A duplicate could never win, so it is dead config                         |
| `target`           | A bare http(s) origin: no path, query, fragment or credentials                      |
| Unknown keys       | Rejected, which catches typos such as `traget`                                      |

### Matching

Matching uses the raw request path: case-sensitive, no percent-decoding, query
string excluded, no trailing-slash normalization.

Precedence, independent of the order in the file:

1. An exact rule beats any prefix rule.
2. Among prefix rules, the longest prefix wins.

`/api/users/*` also matches the bare `/api/users`, but not `/api/usersX`.
`/*` matches everything. Paths containing `.` or `..` segments (plain or
`%2e`-encoded) are rejected with a 400, because the gateway routes on the raw
path and a downstream that normalizes it could end up serving a different
route than the one matched.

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

### Trust note for downstream services

Earlier entries in `X-Forwarded-For` come from the client and can be forged.
Downstream services must trust only the **last** entry, which the gateway added.

## Request IDs

Every request gets an ID, included in all log lines, the `x-request-id`
response header, error bodies and the downstream request. A client-supplied
`x-request-id` is reused only if it is 1 to 128 characters from
`A-Z a-z 0-9 . _ -`. Otherwise a UUID is generated. Treat the ID as a label,
not as trusted data.

## Gateway errors

All gateway-generated errors share one shape. Downstream responses never use it.

```json
{
  "error": {
    "code": "BAD_GATEWAY",
    "message": "Upstream service is unreachable",
    "requestId": "..."
  }
}
```

| Status | Code              | Cause                                                  |
| ------ | ----------------- | ------------------------------------------------------ |
| 400    | `BAD_REQUEST`     | Malformed request, or dot segments in the path         |
| 404    | `ROUTE_NOT_FOUND` | No route rule matches                                  |
| 502    | `BAD_GATEWAY`     | Downstream refused, reset, or DNS failed               |
| 504    | `GATEWAY_TIMEOUT` | Downstream timed out (connect, headers, or idle body)  |
| 500    | `INTERNAL_ERROR`  | Unexpected gateway bug. Details are logged, never sent |

If a downstream stalls or drops **after** its response headers were sent, the
status can no longer change. The gateway cuts the client connection and logs it.

## Logging

Structured JSON (Pino) to stdout. Each request logs `incoming request` (method,
path and IP only, with **no query string**), `route matched`,
`upstream responded` and `request completed`. Headers and bodies are never
logged. Error logs include the cause chain, which can contain downstream
addresses, so treat logs as operator-only.

## Graceful shutdown

On `SIGTERM` or `SIGINT` the gateway stops accepting connections and lets
in-flight requests finish. If they take longer than 10 seconds, it exits with
code 1.

## Project structure

```
src/
  server.ts            entry: env, route rules, build app, listen, signals
  app.ts               buildApp(env, routeTable): assembles Fastify, never listens
  config/              env and route-rule schemas and loaders (Zod)
  routing/             matcher (pure), route table (swappable), path safety
  proxy/               catch-all handler, forwarder (undici), headers, upstream error mapping
  errors/              error codes, GatewayError, unified error handler
  plugins/             request ID, raw body parser
config/routes.json     route rules (data, not code)
scripts/fake-services/ throwaway downstream servers for manual testing
test/unit/             unit tests for the pure logic
```

The active rules live in a `RouteTable` object that the handler queries on
every request. Hot reload (Phase 2) only needs to call `routeTable.replace()`.

## Fake services (manual testing only)

| Script                   | Purpose                                                                                                  |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| `echo.mjs <port> <name>` | Echoes method, URL, headers and a body hash. `/status/NNN` returns that status with no body              |
| `misbehave.mjs <port>`   | `/hang` (never answers), `/reset` (kills the socket), `/stall` (partial body then silence), `/error-500` |
| `bulk.mjs <port>`        | `/download/<MB>`, `/upload`, `/delay/<sec>`                                                              |

## Known limitations

- No request body size limit (uploads are streamed and unbounded).
- No total-duration timeout, only connect, headers and idle-body timeouts.
- Only the standard HTTP methods Fastify registers; exotic methods (WebDAV) are unsupported.
- No TLS. Terminate it in front of the gateway.
- Integration scenarios were verified manually. Only pure logic has automated tests.

## Roadmap

- Docker image and Compose setup
- Hot reload of route rules
