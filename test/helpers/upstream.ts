import http, {
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import net, { type AddressInfo, type Socket } from "node:net";
import type { IncomingHttpHeaders } from "node:http";
import type { RouteRule } from "../../src/config/route-rules.schema.js";

/** What a recording upstream saw for one request. */
export interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface Upstream {
  /** e.g. "http://127.0.0.1:41234", usable directly as a route target. */
  origin: string;
  /** Filled by `startRecordingUpstream`. Empty for raw upstreams. */
  requests: RecordedRequest[];
  /** Destroys open sockets and stops listening. */
  close(): Promise<void>;
}

export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function create(
  listener: RequestListener,
  requests: RecordedRequest[],
): Promise<Upstream> {
  const server = http.createServer(listener);

  // Track sockets so close() can destroy keep-alive connections. Otherwise a
  // pooled connection from the gateway keeps the server open and tests hang.
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * An upstream with a hand-written listener. Use it for misbehaving servers
 * (hang, reset, stall, slow streams) where the test controls the timing.
 */
export function startUpstream(listener: RequestListener): Promise<Upstream> {
  return create(listener, []);
}

const defaultRespond = (_request: RecordedRequest, res: ServerResponse): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
};

/**
 * An upstream that reads each full request body, records it in `requests`,
 * then calls `respond`. Use it when the test inspects what the gateway sent.
 */
export function startRecordingUpstream(
  respond: (request: RecordedRequest, res: ServerResponse) => void = defaultRespond,
): Promise<Upstream> {
  const requests: RecordedRequest[] = [];
  return create((req, res) => {
    readBody(req)
      .then((body) => {
        const recorded: RecordedRequest = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        };
        requests.push(recorded);
        respond(recorded, res);
      })
      .catch(() => {
        // The client went away mid-body. Nothing to record or answer.
      });
  }, requests);
}

/** The most recent request an upstream recorded. Throws if there is none. */
export function lastRequest(upstream: Upstream): RecordedRequest {
  const request = upstream.requests.at(-1);
  if (!request) throw new Error("upstream received no request");
  return request;
}

/** A port with nothing listening on it, for connection-refused tests. */
export async function getClosedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Builds a route rule without going through the config schema. */
export function rule(id: string, path: string, target: string): RouteRule {
  return { id, path, target };
}