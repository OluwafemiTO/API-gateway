# code.md: The API Gateway, Explained in Full

This document explains every part of the gateway: what each file does, why it is written that way, and how the pieces fit together. It is detailed enough that someone could rebuild the project from it, and it records the decisions so you can defend them.

It describes the project as of the end of Phase 1 (M1 to M7) plus the request-ID validation fix.

---

## 1. What the gateway is

An HTTP reverse proxy built with **Fastify**, **Zod**, **Pino** and **undici**. It:

1. accepts HTTP requests,
2. matches the path against configured route rules,
3. forwards the request (method, path, query, headers, body) to the rule's target service,
4. streams the downstream response back unchanged,
5. returns a consistent JSON error when it cannot do so (404, 400, 502, 504, 500).

It never inspects or rewrites bodies, never buffers them, and never wraps downstream responses in its own envelope.

## 2. Guiding principles

These decisions explain almost every line of code.

| Principle | Consequence in the code |
|---|---|
| Fail at startup, not at runtime | Env and route config are validated with Zod before Fastify exists. Bad config exits with code 1. |
| The gateway is a pipe, not a parser | Fastify's body parsers are removed. Bodies are streams in both directions (NFR-1). |
| Downstream answers are not gateway errors | A downstream 4xx or 5xx passes through untouched (FR-13). Only gateway-made errors use the unified shape. |
| Route on exactly what you forward | Matching uses the raw path, and the same raw path is forwarded. Dot segments are rejected so the two interpretations cannot diverge. |
| Pure logic is separate from Fastify | Matcher, header logic, path safety, error mapping and request-ID resolution are plain functions, unit-testable without a server (NFR-5). |
| Prepare for hot reload | Handlers ask a `RouteTable` for the active rules on every request. Replacing rules later is one method call (constraint 5.1). |
| Don't guess about errors | Recognized undici errors map to 502 or 504. Anything else stays a generic 500 with the real cause logged. |
| Logs are for operators, bodies are for clients | Clients get safe, generic messages. Causes go to logs. Query strings, headers and bodies are not logged. |

## 3. Tech stack and why

| Package | Role |
|---|---|
| `fastify` | HTTP server. Ships with Pino for logging. |
| `fastify-plugin` | Makes plugins non-encapsulated so hooks and parsers apply app-wide. |
| `zod` (v4) | Validates env and route config. Used directly with `safeParse`, never as a Fastify type provider. |
| `undici` | The upstream HTTP client. Chosen over `fetch` and `@fastify/reply-from` for control over streaming, raw paths, timeouts and error codes. |
| `typescript`, `tsx`, `@types/node` | Language and dev runner. |
| `pino-pretty` | Dev-only readable logs. Piped in the `dev` script, never part of the app. |

Deliberately **not** used: `@fastify/autoload` (hides registration order), `@fastify/sensible` (second error mechanism), `fastify-type-provider-zod` (would validate proxied traffic), `helmet`, `compress`, `cors`, `cookie`, `rate-limit` (they would alter downstream responses or are out of scope), `dotenv` (Node's `--env-file` replaces it).

## 4. Project layout

```
api-gateway/
├── package.json            ESM, scripts, dependencies
├── tsconfig.json           NodeNext modules, strict
├── .env.example            every env variable with defaults
├── config/routes.json      route rules (data, not code)
├── scripts/fake-services/  throwaway downstream servers for manual tests
├── src/
│   ├── server.ts           process entry: env, rules, app, signals, listen
│   ├── app.ts              buildApp(env, routeTable): assembles Fastify, never listens
│   ├── config/             env + route-rule schemas and loaders (Zod)
│   ├── routing/            matcher, route table, path safety (all Fastify-free)
│   ├── proxy/              handler, forwarder, header rules, upstream error mapping
│   ├── errors/             error codes, GatewayError, unified error handler
│   └── plugins/            request-id, raw-body
└── test/unit/              node:test unit tests
```

**Why `server.ts` and `app.ts` are separate.** Starting a process and building an app are different jobs. Tests can call `buildApp()` and inject requests without binding a port.

**Why "route rule".** The word "route" means a Fastify endpoint in most apps. Here it means a config entry, so the code says *route rule* (`RouteRule`, `route-rules.loader.ts`) to avoid confusion.

**ESM detail.** `package.json` has `"type": "module"` and `tsconfig.json` uses `NodeNext`. Relative imports must therefore end in `.js` even in `.ts` files (`import ... from "./config/env.js"`).

## 5. Configuration files

### `package.json`

Key points:

- `"type": "module"`, `"main": "dist/server.js"`.
- `dev`: `tsx watch --env-file=.env src/server.ts | pino-pretty`. Watch mode, env from `.env`, readable logs.
- `build`: `tsc`. `start`: `node dist/server.js`. `start` has **no** `--env-file`, because in Docker the variables come from the container environment.
- `typecheck`: `tsc --noEmit`.
- `test`: `node --import tsx --test "test/unit/**/*.test.ts"`. The glob is quoted so Node expands it, not the shell.

### `tsconfig.json`

`target: ES2022`, `module` and `moduleResolution: NodeNext`, `outDir: dist`, `rootDir: src`, `strict`, `noUncheckedIndexedAccess`, `skipLibCheck`, and `"types": ["node"]`. The explicit `types` entry is needed because newer TypeScript versions no longer load every `@types/*` package automatically.

### `.env.example`

```
PORT=3000
HOST=0.0.0.0
ROUTES_CONFIG_PATH=config/routes.json
LOG_LEVEL=info
UPSTREAM_TIMEOUT_MS=30000
```

### `config/routes.json`

```json
{
  "routes": [
    { "id": "users",    "path": "/api/users/*",    "target": "http://localhost:3001" },
    { "id": "orders",   "path": "/api/orders/*",   "target": "http://localhost:3002" },
    { "id": "payments", "path": "/api/payments/*", "target": "http://localhost:3003" }
  ]
}
```

Targets use `localhost` for local testing. In Docker they become service names such as `http://identity-service:3001`.

## 6. Startup: `src/server.ts`

The process entry point. In order:

1. **Load env and route rules.** `loadEnv()` then `loadRouteRules(env.ROUTES_CONFIG_PATH)`. Any failure prints the message to stderr (no logger exists yet, since the log level comes from env) and exits with code 1. The gateway never runs half-configured (FR-2).
2. **Create the `RouteTable`** from the validated rules. One instance for the life of the process. Phase 2 hot reload will call `replace()` on this same object.
3. **`buildApp(env, routeTable)`**, then log `route rules loaded` with the count and the route **IDs only** (not targets, to keep internal hostnames out of logs).
4. **Register signal handlers** for `SIGTERM` (Docker, orchestrators) and `SIGINT` (Ctrl+C):
   - ignore repeat signals while shutting down,
   - start a 10 second force-exit timer (`SHUTDOWN_TIMEOUT_MS`, `unref()`'d so it never keeps the process alive),
   - `await app.close()`, which stops accepting connections and waits for in-flight requests,
   - exit 0 on success, 1 on error or timeout.
5. **`app.listen({ port, host })`.** A failure (port in use) is logged as fatal and exits 1.

`void shutdown(...)` and `void main()` mark promises that are deliberately not awaited.

## 7. The configuration layer: `src/config/`

### `env.ts`

A Zod schema for the five variables, and `loadEnv(source = process.env)`.

| Variable | Rule | Why |
|---|---|---|
| `PORT` | coerced int, 1 to 65535, default 3000 | Env vars are strings, so `z.coerce` converts them. `PORT=abc` becomes `NaN` and fails. `PORT=""` becomes 0 and fails `min(1)`. |
| `HOST` | non-empty, default `0.0.0.0` | A container must listen on all interfaces to be reachable. |
| `ROUTES_CONFIG_PATH` | non-empty, default `config/routes.json` | Resolved against the working directory by the loader. |
| `LOG_LEVEL` | enum of Pino levels, default `info` | Pino's own error for an unknown level is vague. |
| `UPSTREAM_TIMEOUT_MS` | coerced positive int, max 300000, default 30000 | The cap stops a typo from meaning "never time out". |

`loadEnv` **throws** instead of calling `process.exit`, which keeps it testable. `server.ts` catches and exits. The `source` parameter lets tests pass a plain object.

### `route-rules.schema.ts`

Zod schema for `routes.json`, enforcing the FR-3 rules.

- **`pathSchema`**: a regex allowing an exact path (`/api/users`) or a prefix path whose only `*` is a final `/*` segment (`/api/users/*`, `/*`). Whitespace, `?` and `#` are rejected. Mid-path wildcards (`/a/*/b`) are rejected, because supporting them would need a pattern engine we do not need, and silently never matching is worse than failing loudly.
- **`targetSchema`**: `z.url` restricted to http/https, then two refinements: it must be an **origin only** (path `/`, no query, no hash), and it must have **no credentials**. A target path would make "is the original path prepended or replaced?" ambiguous under FR-7, and credentials would leak into logs. The `error` callback gives "target is required" for a missing field and "Invalid target..." for a malformed one.
- **`routeRuleSchema`**: a `z.strictObject` with `id` (trimmed, non-empty), `path`, `target`. Strict mode rejects unknown keys, which catches typos like `traget`.
- **`routeConfigSchema`**: `{ routes: RouteRule[] }`, at least one route, plus a `superRefine` that rejects **duplicate ids** and **duplicate paths**, each issue pointing at the exact index. Duplicate paths are rejected because two identical patterns can never both win, so one would be dead config.
- **`RouteRule`** type: inferred from the schema, used everywhere.

`/api/users` (exact) and `/api/users/*` (prefix) are different strings, so both may exist.

### `route-rules.loader.ts`

`loadRouteRules(configPath)` does three steps and distinguishes the failures:

1. read the file (missing or unreadable → `RouteConfigError`),
2. `JSON.parse` (invalid JSON → `RouteConfigError`),
3. `routeConfigSchema.safeParse` (invalid shape → `RouteConfigError` with `z.prettifyError` output naming each location).

`RouteConfigError` is a dedicated class with the original error as `cause`. The function has no Fastify dependency and is reusable for Phase 2 reloads.

## 8. The routing layer: `src/routing/`

None of these files import Fastify.

### `matcher.ts`

`createMatcher(rules)` compiles rules into `{ match(pathname) }`.

**Precedence (FR-5), independent of config order:**

1. An exact rule beats any prefix rule.
2. Among prefix rules, the longest prefix wins.

There is no tie-break rule because ties are impossible: two prefixes matching the same path are always nested, so their lengths differ, and duplicate paths are rejected at config load.

**Compilation:**

- Exact rules go into a `Map` keyed by full path (O(1) lookup).
- Prefix rules are stored with their prefix (`/api/users/*` → `/api/users`, `/*` → `""`) and **sorted longest first**, so the first hit is the most specific.

**Matching rules:**

- `pathname` not starting with `/` (for example `*` from `OPTIONS *`) returns null, so a root rule cannot swallow it.
- Exact map is checked first.
- A prefix matches if it is `""` (root), or equals the path, or the path starts with `prefix + "/"`. The `/` boundary is why `/api/users` matches `/api/users` and `/api/users/1` but not `/api/usersX`.
- Case-sensitive, no percent-decoding, no trailing-slash normalization. The string matched is the string forwarded.

### `route-table.ts`

A small class holding the active matcher:

```
match(pathname)   // delegates to the current matcher
replace(rules)    // builds a NEW matcher, then swaps one reference
```

Sorting and indexing happen once, in `replace()`/constructor, not per request. Swapping a single reference means in-flight requests keep the matcher they started with and new requests see the new one. There is never a half-updated table. This is how constraint 5.1 is met.

### `path-safety.ts`

`hasDotSegments(pathname)` returns true if any `/`-separated segment is `.` or `..`, including percent-encoded dots (`%2e`, `%2E`).

**Why it exists.** The gateway routes on the raw path and forwards that raw path. A downstream that normalizes dot segments would turn `/api/users/../orders/1` into `/orders/1`, so the gateway would route by one interpretation while the service acts on another. No legitimate client sends dot segments (browsers and curl normalize first), so the gateway rejects them with a 400. Only dots are decoded; segments like `a..b`, `.hidden` or `...` are allowed.

## 9. The error layer: `src/errors/`

### `error-codes.ts`

A const object and matching type of machine-readable codes: `ROUTE_NOT_FOUND`, `BAD_REQUEST`, `BAD_GATEWAY`, `GATEWAY_TIMEOUT`, `INTERNAL_ERROR`. Clients branch on codes. Messages may change.

### `gateway-error.ts`

`GatewayError extends Error` carrying a `code` and a `statusCode` derived from a lookup table (404, 400, 502, 504, 500). Its `message` is sent to clients, so it must be safe: no hostnames, no stack traces. Sensitive detail goes in `cause`, which is logged but never sent.

### `error-handler.ts`

The single place errors become responses (FR-16). Output shape:

```json
{ "error": { "code": "...", "message": "...", "requestId": "..." } }
```

Three kinds of error arrive:

1. **`GatewayError`**: its own status, code and safe message.
2. **Fastify 4xx errors** (malformed request, etc.): status kept, code `BAD_REQUEST`, Fastify's message (considered safe).
3. **Anything else**: a bug. Client gets a generic `500 INTERNAL_ERROR` ("Internal gateway error"). The real error is logged.

Logging: status ≥ 500 logs the full error (with cause) at `error` level. 4xx logs quietly at `info`, without a stack.

Downstream 4xx and 5xx responses never reach this handler. They are streamed through by the forwarder.

## 10. Plugins: `src/plugins/`

Both are wrapped in `fastify-plugin` so they apply to the whole app instead of staying encapsulated.

### `request-id.ts`

Two parts:

- **`resolveRequestId(header)`** (pure): reuses a client-supplied `x-request-id` only if it matches `^[A-Za-z0-9._-]{1,128}$`. Otherwise it returns a fresh UUID. A duplicated header arrives from Node as `"a, b"`, which fails the pattern, and arrays fail the `typeof` check. The result is a label, never trusted data.
- **The plugin**: an `onRequest` hook that sets the `x-request-id` response header. `onRequest` is the earliest hook, so even failures carry the ID.

In `app.ts`, `requestIdHeader: false` disables Fastify's built-in reuse (it cannot validate), and `genReqId` calls `resolveRequestId` on the incoming header.

The ID is used in: every log line (Fastify attaches it as `reqId`), the response header, error bodies, and the downstream request (`headers.ts` overwrites any client value).

### `raw-body.ts`

Fastify's default parsers read `application/json` and `text/plain` into memory and reject other content types with 415. A gateway cannot allow either. So the plugin:

1. calls `removeAllContentTypeParsers()`,
2. registers one `*` catch-all parser that returns the unread payload stream untouched.

The `*` parser also covers requests with no content-type. The forwarder actually reads `request.raw` rather than `request.body`, because Fastify does not run parsers for GET and HEAD and the raw stream always exists. The parser still matters: it stops Fastify from rejecting or buffering bodies on other methods.

Fastify's `bodyLimit` does not apply to this stream, which is what makes unbounded streaming uploads work (and is a known limitation, see section 18).

## 11. The proxy layer: `src/proxy/`

### `proxy.handler.ts`

`createProxyHandler(routeTable, forwarder)` returns the one catch-all handler. Per request:

1. Strip the query string from `request.url` to get the `pathname`.
2. If `hasDotSegments(pathname)`, throw `BAD_REQUEST` (checked **before** matching, so traversal attempts get 400 whether or not a rule would match).
3. `routeTable.match(pathname)` on **every** request. Rules are never captured at registration time.
4. No match: throw `ROUTE_NOT_FOUND` (404).
5. Log `route matched` with the route ID, then `forwarder.forward(request, reply, rule)`.

Errors are thrown, not sent, so the unified error handler is the only code that builds an error response.

### `headers.ts`

Four pure functions plus constants.

**Hop-by-hop headers** describe a single connection, not the message. Forwarding them would corrupt framing for the next hop. The set: `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade`. In addition, any header named inside the sender's `Connection` header is stripped (`Connection: close, X-Foo` removes `x-foo`).

- **`stripHopByHop(headers)`**: returns a lowercase-keyed copy without those headers.
- **`requestHasBody(headers)`**: true if `transfer-encoding` is present, or `content-length` is present and not `"0"`. Judged from headers, not the method, because a GET may carry a body.
- **`buildUpstreamHeaders(incoming, ctx)`**: what the downstream receives:
  - hop-by-hop stripped,
  - `host` rewritten to the target's host (virtual hosting and TLS need the downstream's own host),
  - `x-forwarded-for` **appended** (`existing, clientIp`), never replaced,
  - `x-forwarded-proto` **overwritten** with what the gateway observed,
  - `x-forwarded-host` set to the client's original `Host` (removed if there was none),
  - `x-request-id` overwritten with the gateway's ID,
  - `expect` deleted (the gateway's own server answers `100-continue`, and undici refuses to send it).
  - Everything else (`authorization`, `cookie`, `content-type`, ...) passes unchanged.
- **`buildClientHeaders(upstream)`**: what the client receives: hop-by-hop stripped and `x-request-id` dropped so a downstream value cannot replace the gateway's. Multiple `set-cookie` values stay intact (as an array).

**Trust note:** earlier `x-forwarded-for` entries come from the client and can be forged. Downstream services must trust only the last entry.

### `forwarder.ts`

`createForwarder(env)` returns `{ forward, close }`.

**The undici `Agent`** is created once and shared, so connections are pooled per origin. Three limits all use `UPSTREAM_TIMEOUT_MS`:

- `connect.timeout`: TCP connect,
- `headersTimeout`: waiting for response headers after the request is sent,
- `bodyTimeout`: maximum idle gap between body chunks.

None caps total duration, so a large download that keeps flowing is never cut off.

**`forward(request, reply, rule)`:**

1. Call `agent.request({ origin, path, method, headers, body })`:
   - `origin` is the rule's target; `path` is `request.url` exactly as received (path plus query). Passing the path string instead of building a URL object avoids normalization, which keeps FR-7 and FR-9 true (query strings, repeated params and encoded characters arrive byte for byte).
   - `method` is cast to undici's type, since its type lists only standard methods.
   - `headers` come from `buildUpstreamHeaders`.
   - `body` is `request.raw` (the unread incoming stream) when `requestHasBody(...)`, else `null`.
2. **Error handling** (`.catch`):
   - If `request.raw.errored`, the client hung up mid-request. Rethrow the original error: this is not the downstream's fault, so it must not become a 502.
   - Otherwise `mapUpstreamError(error)`. If it recognizes the error, log `upstream request failed` (route ID, error code, elapsed ms) and throw the `GatewayError`. If not, rethrow the original, which becomes a generic 500.
3. Log `upstream responded` with the route ID, status and time to headers. The target is deliberately not logged.
4. `buildClientHeaders(upstream.headers)`.
5. **Bodyless responses** (HEAD, 1xx, 204, 304): `await upstream.body.dump()` to release the pooled connection, then send status and headers with no payload.
6. Otherwise `reply.status(...).headers(...).send(upstream.body)`. Fastify pipes the stream to the client with backpressure.

**Stalls after headers.** If the downstream stalls or resets after headers were sent, the status line is already with the client and cannot become a 504. Fastify destroys the client connection and logs `response terminated with an error with headers already sent`. This is the only honest behavior.

**Client disconnects mid-download.** Fastify destroys the response stream on disconnect, which cancels the undici body and stops the downstream (verified with the `bulk` fake service).

`close()` calls `agent.close()`, hooked to Fastify's `onClose` so pooled connections are released during shutdown.

### `upstream-errors.ts`

- **`getErrorCode(error)`**: follows the `cause` chain up to 5 levels looking for a string `code`. Needed because depending on the failure, undici or Node puts the code on different layers (for example an `AggregateError` when `localhost` resolves to both IPv6 and IPv4).
- **`mapUpstreamError(error)`** (pure):
  - **504** `GATEWAY_TIMEOUT`: `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, `ETIMEDOUT`. Message: "Upstream service did not respond in time".
  - **502** `BAD_GATEWAY`: `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`. Message: "Upstream service is unreachable".
  - Anything else returns `null` ("don't guess"): the caller rethrows and it becomes a logged 500, so a gateway bug is never disguised as a downstream problem.
  - The original error is kept as `cause`, so it reaches the logs but never the client.

## 12. Assembly: `src/app.ts`

`buildApp(env, routeTable)` creates and wires the Fastify instance:

- **Logger:** `{ level: env.LOG_LEVEL }` with a custom `req` serializer that logs only `method`, `url` **with the query string removed**, and `remoteAddress`. Query strings often hold tokens. Headers and bodies are never logged.
- **Request ID:** `requestIdHeader: false` and `genReqId: (req) => resolveRequestId(req.headers["x-request-id"])`.
- **Forwarder:** created once. An `onClose` hook calls `forwarder.close()`.
- **Registration order matters:**
  1. `requestId` plugin (the error handler relies on the ID),
  2. `app.setErrorHandler(errorHandler)`,
  3. `rawBody` plugin (must exist before the route is registered),
  4. `app.all("/*", createProxyHandler(routeTable, forwarder))`.
- Fastify's router options are left at defaults on purpose: the defaults never rewrite the path, so the matcher sees what the client sent.

**Why one catch-all.** Fastify's router cannot swap its route table at runtime. Registering a single wildcard and letting our own matcher decide is what keeps hot reload possible.

## 13. A request, socket to response

`POST /api/users/42?active=true` with a body:

1. **Startup (earlier):** env and rules validated, `RouteTable` created, app built, signal handlers registered, server listening.
2. **Socket:** Node's HTTP server parses the request line and headers. Fastify calls `genReqId`, producing a validated or generated ID. It logs `incoming request` with the query stripped.
3. **`onRequest`:** `request-id` plugin sets the `x-request-id` response header.
4. **Body:** the `*` parser leaves the stream unread.
5. **Handler:** pathname extracted, dot segments rejected, `routeTable.match()` called, route ID logged.
6. **Forwarder:** upstream headers built, `agent.request()` called with the raw path and `request.raw` as the body.
7. **Failure branch:** undici error → client-abort check → `mapUpstreamError` → `GatewayError` → `errorHandler` → unified JSON (404/400/502/504), or a generic 500 for unrecognized errors.
8. **Success branch:** status and filtered headers set, body streamed back (or dumped for HEAD/204/304).
9. **Completion:** Fastify logs `request completed` with status and duration.
10. **Shutdown:** `SIGTERM` → `app.close()` drains in-flight requests → `onClose` closes the undici agent. A 10 second timer is the backstop.

## 14. Tests: `test/unit/`

Run with `npm test` (`node:test` through `tsx`). Only pure logic is covered.

| File | Covers |
|---|---|
| `matcher.test.ts` | Precedence table, same result for every rule ordering, no match, exact vs trailing slash, case sensitivity, no decoding, `*` target, single root rule |
| `headers.test.ts` | Hop-by-hop stripping (including `Connection`-named headers), Host rewrite, XFF append and start, spoof overwrites, passthrough, `set-cookie` arrays, `requestHasBody`, `Expect` removal |
| `upstream-errors.test.ts` | 504 and 502 mappings, cause-chain lookup, unknown → null, no leak into message |
| `path-safety.test.ts` | Plain and encoded dot segments detected, lookalike paths allowed |
| `request-id.test.ts` | Valid reuse, missing/invalid/oversized/array replaced, uniqueness |

A useful habit: break the code on purpose (for example remove the prefix sort) and confirm the relevant test fails. A test that cannot fail proves nothing.

## 15. Fake services: `scripts/fake-services/`

Throwaway scripts, outside `src/`, never shipped in the image.

| Script | Behavior |
|---|---|
| `echo.mjs <port> <name>` | Replies with method, URL, headers, byte count and SHA-256 of the body (hashing as chunks arrive, so uploads are not buffered). Sets a deliberate `x-request-id: from-downstream` to verify the gateway drops it. `/status/NNN` returns that status with no body. |
| `misbehave.mjs <port>` | `/hang` never answers (504), `/reset` kills the socket (502), `/stall` sends a partial body then goes silent, `/error-500` returns a real downstream 500 (passthrough). |
| `bulk.mjs <port>` | `/download/<MB>` streams with backpressure, `/upload` counts and discards, `/delay/<sec>` answers late. Logs aborted transfers. |

## 16. How the requirements are met

Every requirement from the Phase 1 brief, with its text, where it is implemented, and how it is met. All are met.

### Functional requirements

| ID | Requirement | Where | How it is met |
|---|---|---|---|
| FR-1 | Routes load from a JSON file at startup, in the `id` / `path` / `target` shape | `route-rules.loader.ts`, `server.ts` | `loadRouteRules(env.ROUTES_CONFIG_PATH)` reads and parses the file before Fastify is built. |
| FR-2 | Config is validated with Zod at startup. Invalid config refuses to start and logs exactly what is wrong | `route-rules.schema.ts`, `route-rules.loader.ts`, `env.ts`, `server.ts` | `safeParse` plus `z.prettifyError` names each failing location (for example `routes[1].path`). `server.ts` prints it to stderr and exits with code 1. |
| FR-3 | `id` non-empty and unique, `path` starts with `/`, `target` a valid http/https URL, at least one route. Decide on duplicate paths | `route-rules.schema.ts` | Each rule is enforced in the schema. Duplicate paths are **rejected**, because a duplicate could never win and would be dead config. Targets must also be bare origins with no credentials. Unknown keys are rejected. |
| FR-4 | Requests match configured paths. `/*` means anything under the prefix | `matcher.ts` | Exact rules go in a map. Prefix rules match on equality or a `prefix + "/"` boundary, so `/api/users/*` matches `/api/users/1` and `/api/users` but not `/api/usersX`. |
| FR-5 | The most specific route wins. Define it precisely. Order must not depend on the config file | `matcher.ts`, `matcher.test.ts` | Exact beats prefix, then the longest prefix wins. Prefixes are sorted at compile time. A test runs every ordering of the rules and expects identical results. |
| FR-6 | No match returns a 404 in a consistent JSON format | `proxy.handler.ts`, `error-handler.ts` | The handler throws `ROUTE_NOT_FOUND`, and the error handler renders the unified shape. |
| FR-7 | The original path is forwarded unchanged (no prefix stripping) | `forwarder.ts` | `request.url` is passed as undici's `path`, not through a URL object, so nothing is normalized. Targets cannot carry a path, which removes any ambiguity. |
| FR-8 | The HTTP method is preserved | `app.ts`, `forwarder.ts` | `app.all("/*")` registers the standard methods, and `request.method` is forwarded as is. |
| FR-9 | Query strings are forwarded intact, including repeated parameters and encoded characters | `forwarder.ts` | The query is part of the raw `request.url`, so it arrives byte for byte (verified with repeated and percent-encoded parameters). |
| FR-10 | Request headers are forwarded except hop-by-hop headers. Handle `Host` deliberately | `headers.ts` | `stripHopByHop` removes the standard set plus anything named in `Connection`. `Host` is rewritten to the target's host, and the original goes in `X-Forwarded-Host`. |
| FR-11 | Request bodies are forwarded for all methods that carry them, regardless of content type | `raw-body.ts`, `forwarder.ts`, `headers.ts` | The built-in parsers are removed and a `*` parser leaves the stream unread. `requestHasBody` decides from headers, and `request.raw` is forwarded, so even a GET with a body works. |
| FR-12 | Add `X-Forwarded-For`, `-Proto` and `-Host` | `headers.ts` | `X-Forwarded-For` is appended to. `-Proto` and `-Host` are overwritten with what the gateway observed. |
| FR-13 | Status, headers (minus hop-by-hop) and body are returned unchanged, including downstream 4xx/5xx | `forwarder.ts`, `headers.ts` | The status is copied, `buildClientHeaders` filters headers, and the body is streamed. Downstream errors never enter the error handler. |
| FR-14 | Downstream timeout returns 504 | `upstream-errors.ts`, `forwarder.ts` | Connect, headers and body-idle timeout codes map to `GATEWAY_TIMEOUT` (504). |
| FR-15 | Connection refused, DNS failure or reset returns 502 | `upstream-errors.ts`, `forwarder.ts` | `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET` and related codes map to `BAD_GATEWAY` (502). |
| FR-16 | Gateway errors share one JSON shape with a machine code, human message and request ID. No stack traces or internal hostnames leak | `gateway-error.ts`, `error-handler.ts` | One handler produces `{ error: { code, message, requestId } }`. Messages are generic, causes go only to logs, and unknown errors become a generic 500. |
| FR-17 | The timeout is a gateway-level setting with a sensible default | `env.ts`, `forwarder.ts` | `UPSTREAM_TIMEOUT_MS`, default 30000, capped at 300000, applied to the undici `Agent`. |

### Non-functional requirements

| ID | Requirement | Where | How it is met |
|---|---|---|---|
| NFR-1 | Large bodies and responses are not fully buffered in memory | `raw-body.ts`, `forwarder.ts` | Streams in both directions with backpressure. A 5 MB upload was byte-identical, and the 2 GB download, 1 GB upload and slow-client tests were run in M7. |
| NFR-2 | Structured logs only. Unique request ID propagated downstream and into errors. Each proxied request logs route ID, method, path, status and duration. Errors log the cause. No sensitive headers or bodies | `app.ts`, `request-id.ts`, `forwarder.ts`, `error-handler.ts` | Pino JSON logs. The `req` serializer drops query strings. Route ID, status and timings are logged per request, errors log the cause chain, and headers and bodies are never logged. |
| NFR-3 | Port, config path, log level and timeout come from environment variables, validated with Zod | `env.ts` | A five-variable Zod schema, parsed before Fastify exists. |
| NFR-4 | On SIGTERM/SIGINT, stop accepting new requests and let in-flight ones finish | `server.ts`, `app.ts` | `app.close()` drains requests, the `onClose` hook closes the undici agent, and a 10 second timer forces exit with code 1 if draining stalls. |
| NFR-5 | Config loading, route matching and forwarding are independent, testable units | folder structure | `config/`, `routing/` and `proxy/` are separate, and the matcher, header logic, path safety, error mapping and request-ID logic are pure functions with unit tests. |

### Design constraints

| ID | Constraint | Where | How it is met |
|---|---|---|---|
| 5.1 | Prepare for hot reload, don't build it | `route-table.ts`, `proxy.handler.ts` | The handler calls `routeTable.match()` on every request and never captures rules. `replace()` builds a new matcher and swaps one reference. |
| 5.2 | Use Fastify's own mechanisms (plugins, hooks, encapsulation) | `plugins/`, `app.ts` | `fastify-plugin` wrappers for the request-ID hook and the raw-body parser, `setErrorHandler`, an `onClose` hook and `genReqId`. |

### Additions beyond the brief

These were not in the brief but were added deliberately during hardening.

| Addition | Where | Why |
|---|---|---|
| Dot-segment rejection (400) | `path-safety.ts`, `proxy.handler.ts` | Prevents routing by one path interpretation while a downstream acts on another. |
| Query strings removed from request logs | `app.ts` | Query strings often carry tokens. |
| Request-ID validation | `request-id.ts` | Stops arbitrary client strings from reaching logs and downstream headers. |
| `Expect` header not forwarded | `headers.ts` | The gateway answers `100-continue` itself, and undici refuses to send it. |
| HEAD/204/304 body dump | `forwarder.ts` | Releases pooled connections for responses that cannot carry a body. |
| Client-abort exclusion from 502 | `forwarder.ts` | A client hanging up is not a downstream failure. |

## 17. Milestones

Work was done in this order. Each milestone had acceptance criteria and was reviewed before the next began.

| # | Milestone | Acceptance criteria | Status |
|---|---|---|---|
| M1 | Project skeleton and env config | Server starts, validated env vars, Pino logging with request IDs, clean shutdown | Done |
| M2 | Route config loading and validation | Valid config loads. Each invalid case from FR-3 fails startup with a clear message | Done |
| M3 | Route matching | Correct matching, precedence and 404s, verified without any proxying | Done |
| M4 | Basic forwarding | GET requests reach a target and the response comes back intact | Done |
| M5 | Full fidelity | All methods, bodies, query strings and headers behave per spec | Done |
| M6 | Failure handling | 502 and 504 returned correctly with the unified error format | Done |
| M7 | Hardening | Streaming verified with large payloads, graceful shutdown verified, logs reviewed for leaks | Done |

### M1: Project skeleton and env config

- **Built:** `env.ts`, `server.ts`, `app.ts`, `plugins/request-id.ts`.
- **Key decisions:** env is parsed before Fastify exists so Pino is configured from the first log line. `loadEnv` throws rather than exiting, for testability. Shutdown uses `app.close()` with a 10 second backstop timer.
- **Verified by:** a generated and a client-supplied request ID in logs and headers, invalid env values exiting non-zero, Ctrl+C draining cleanly, and a second instance failing on a port conflict.

### M2: Route config loading and validation

- **Built:** `route-rules.schema.ts`, `route-rules.loader.ts`, `config/routes.json`, and the load step in `server.ts`.
- **Key decisions:** duplicate paths rejected, `*` allowed only as a final `/*` segment, targets must be bare origins without credentials, unknown keys rejected.
- **Verified by:** ten failure cases (empty routes, empty id, duplicate id, duplicate path, path without slash, mid-path wildcard, non-http target, target with path, typo in key, invalid JSON) plus a missing file. All exited with code 1 and named the exact location.
- **Fixed during review:** a "typo in key" case showed a misleading "Invalid target" message for a missing target. The target schema now uses an `error` callback to say "target is required".

### M3: Route matching

- **Built:** `matcher.ts`, `route-table.ts`, `error-codes.ts`, `gateway-error.ts`, `error-handler.ts`, the first version of `proxy.handler.ts`, and `matcher.test.ts`.
- **Key decisions:** "most specific" means exact before prefix, then longest prefix. Ties are impossible. The route table holds a compiled matcher with `match()` and `replace()`. No trailing-slash normalization, no decoding, case-sensitive.
- **Verified by:** the three example routes, 404 shape and request ID, an overlapping config deliberately listed out of order, and the unit test table. The testing tool chosen was `node:test` through `tsx`.

### M4: Basic forwarding

- **Built:** `raw-body.ts`, `headers.ts`, `forwarder.ts`, the forwarding handler, `echo.mjs`, and the first header tests.
- **Key decisions:** undici chosen as the HTTP client. `Host` rewritten with the original in `X-Forwarded-Host`. `X-Forwarded-For` appended, `-Proto` and `-Host` overwritten. The request ID is overwritten downstream and dropped from downstream responses. `agent.request()` used so paths are not re-normalized.
- **Verified by:** a request whose path, repeated parameters and encoded characters arrived byte for byte, a spoofed `X-Forwarded-Proto` being overwritten, matching request IDs, and downstream `x-request-id` not reaching the client.

### M5: Full fidelity

- **Built:** `requestHasBody`, `Expect` stripping, HEAD/204/304 handling with `dump()`, an upgraded `echo.mjs` (body hash, `/status/NNN`).
- **Key decisions:** the body is forwarded from `request.raw` for every method, because Fastify does not parse GET/HEAD bodies. Bodyless responses are dumped so pooled connections are released.
- **Verified by:** six methods preserved, HEAD with no body, JSON, form and binary bodies (matching SHA-256), a request with no content-type, a body on a GET, 204 and 304 plus 30 rapid 204s, and a 5 MB upload (which also exercised the `Expect` fix).

### M6: Failure handling

- **Built:** `upstream-errors.ts`, the error-mapping version of `forwarder.ts`, `misbehave.mjs`, and `upstream-errors.test.ts`.
- **Key decisions:** `UPSTREAM_TIMEOUT_MS` covers connect, headers and idle-body gaps but not total duration. Unrecognized errors stay a generic 500. Client aborts are not mapped to 502. A stall after headers cannot become a 504, so the connection is cut and logged.
- **Verified by:** 504 for a hang (about 2.5s with a 2s limit), 502 for reset, refused and DNS failure, a downstream 500 passing through with its own body, a stalled body cutting the connection with a `UND_ERR_BODY_TIMEOUT` log, and 32 of 32 unit tests passing.

### M7: Hardening

- **Built:** `path-safety.ts`, the dot-segment check in the handler, the query-stripping log serializer, `bulk.mjs`, and `path-safety.test.ts`.
- **Key decisions:** reject dot segments (plain and `%2e`) with a 400, never log query strings, and test against the compiled build (`npm run build`, `node dist/server.js`).
- **Checked:** large download and upload memory behavior, slow-client backpressure and downstream cancellation, an unmatched path with a body, an aborted upload, graceful shutdown with an in-flight request, shutdown forced after the 10 second window, and a log leak review for tokens, cookies and passwords.
- **Note:** M7 was signed off on the developer's report. The measured evidence (RSS readings, exit codes, aborted-upload log lines) was not reviewed.

### After the milestones

| Item | Status |
|---|---|
| Request-ID validation (`resolveRequestId`, `request-id.test.ts`) | Done |
| `README.md` | Done |
| `generator.md` (this document) | Done |
| Docker image and Compose setup | Planned |
| Phase 2: hot reload via `routeTable.replace()` | Planned |

## 18. Known limitations and carry-forward notes

- **No request body size limit.** Uploads are streamed and unbounded. A cap will eventually be wanted.
- **No total-duration timeout.** A slow-drip downstream can hold a connection open.
- **Exotic HTTP methods** (WebDAV) never reach the handler, since `app.all` registers the standard set.
- **No TLS.** Terminate it in front of the gateway.
- **`X-Forwarded-For`** earlier entries are client-controlled. Downstream services trust only the last.
- **Integration tests** are not automated. The scenarios were verified manually with the fake services.
- **Error logs include the cause chain**, which can contain downstream addresses. Logs are operator-only.

## 19. What comes next

**Docker (planned layout):** one infrastructure repo with `api-gateway/` and other services, a shared `backend-network` bridge network, only the gateway publishing a port (bound to `127.0.0.1` for local use), Compose profiles for infrastructure pieces, `routes.json` mounted read-only, `node dist/server.js` in exec form so SIGTERM arrives, and `stop_grace_period` around 15s (longer than the 10s drain timeout). A health endpoint belongs on a separate internal listener, never on the public port, so it cannot shadow a downstream route.

**Phase 2:** hot reload of route rules by calling `routeTable.replace()` with rules validated by `loadRouteRules()`.