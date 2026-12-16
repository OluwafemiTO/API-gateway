import type { IncomingHttpHeaders } from "node:http";
import { Readable } from "node:stream";

/** Thrown inside the body stream when the byte count passes the limit. */
export class BodyTooLargeError extends Error {
  override name = "BodyTooLargeError";

  constructor(readonly limit: number) {
    super(`Request body exceeds ${limit} bytes`);
  }
}

/**
 * The body length the client declared, or null when there is none or it is
 * not a usable number. Node's HTTP parser already rejects malformed or
 * conflicting Content-Length headers, so this is a plain parse.
 */
export function declaredLength(headers: IncomingHttpHeaders): number | null {
  const value = headers["content-length"];
  if (value === undefined) return null;
  const length = Number(value);
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

export interface LimitedBody {
  /** Pass this to undici as the request body. */
  body: Readable;
  /** True once the limit was crossed. The forwarder checks it to pick the error. */
  exceeded(): boolean;
}

/**
 * Wraps the incoming request stream in a byte counter. Chunks flow through
 * one at a time and nothing is buffered beyond the stream's small internal
 * buffer, so backpressure is preserved: a slow downstream slows the read
 * from the client.
 *
 * When the count passes `maxBytes`, the generator throws. `Readable.from`
 * turns that into a stream error, which makes undici abort the upstream
 * request with that error.
 *
 * The result is a Readable because undici's `body` option does not accept a
 * bare async iterable. `objectMode: false` makes it a byte stream.
 *
 * `destroyOnReturn: false` is deliberate. By default, leaving an async
 * iteration early destroys the source stream, which for an incoming HTTP
 * request also destroys the client's socket, so the client could never read
 * the 413 we are about to send. Errors on the source (a client that
 * disconnects mid-upload) still propagate through the iteration normally.
 */
export function limitBody(source: Readable, maxBytes: number): LimitedBody {
  let exceeded = false;

  async function* generate(): AsyncGenerator<Buffer> {
    let total = 0;
    for await (const chunk of source.iterator({ destroyOnReturn: false })) {
      total += (chunk as Buffer).length;
      if (total > maxBytes) {
        exceeded = true;
        throw new BodyTooLargeError(maxBytes);
      }
      yield chunk as Buffer;
    }
  }

  return {
    body: Readable.from(generate(), { objectMode: false }),
    exceeded: () => exceeded,
  };
}
