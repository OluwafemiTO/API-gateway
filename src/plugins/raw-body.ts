import fp from "fastify-plugin";

/**
 * Raw body plugin: keeps request bodies as streams (FR-11, NFR-1).
 *
 * Fastify's default parsers read and parse `application/json` and `text/plain`
 * bodies into memory, and reject any other content type with a 415. A gateway
 * can't allow either: bodies may be anything, and large ones must not be
 * buffered.
 *
 * So we:
 *   1. remove every built-in parser, then
 *   2. register one catch-all parser that hands over the raw stream untouched.
 *
 * The handler then receives `request.body` as a Readable (or undefined when
 * the request has no body) and pipes it straight to the downstream.
 *
 * The `*` parser also covers requests with NO content-type header.
 *
 * Wrapped in `fastify-plugin` so it applies to the whole app, and it must be
 * registered BEFORE the catch-all route.
 */
export default fp(
  async (app) => {
    app.removeAllContentTypeParsers();

    app.addContentTypeParser("*", (_request, payload, done) => {
      // `payload` is the unread incoming stream. Passing it as the "parsed"
      // body means no bytes are consumed here.
      done(null, payload);
    });
  },
  { name: "raw-body" },
);