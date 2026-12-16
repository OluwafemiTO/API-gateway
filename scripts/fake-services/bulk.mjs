// Throwaway fake downstream for hardening tests. Usage: node bulk.mjs <port>
// Endpoints (matched anywhere in the URL):
//   /download/<MB>  streams that many MB, honoring backpressure
//   /upload         counts and discards the request body
//   /delay/<sec>    answers after that many seconds
import http from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const port = Number(process.argv[2] ?? 3005);
const MB = 1024 * 1024;
const CHUNK = Buffer.alloc(64 * 1024, 0x61);

// An async generator turned into a Readable only produces the next chunk when
// the consumer asks for it, so a slow client slows this down (backpressure).
async function* generate(total, onProgress) {
  let sent = 0;
  while (sent < total) {
    const size = Math.min(CHUNK.length, total - sent);
    sent += size;
    onProgress(sent);
    yield CHUNK.subarray(0, size);
  }
}

http
  .createServer(async (req, res) => {
    const url = req.url ?? "";

    const download = /\/download\/(\d+)/.exec(url);
    if (download) {
      const total = Number(download[1]) * MB;
      let generated = 0;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(total),
      });
      try {
        await pipeline(Readable.from(generate(total, (n) => (generated = n))), res);
        console.log(`download finished: ${total / MB} MB`);
      } catch {
        // The consumer went away (or the gateway cancelled us).
        console.log(`download ABORTED after ~${Math.round(generated / MB)} MB of ${total / MB} MB`);
      }
      return;
    }

    const delay = /\/delay\/(\d+)/.exec(url);
    if (delay) {
      const seconds = Number(delay[1]);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`done after ${seconds}s\n`);
      }, seconds * 1000);
      return;
    }

    if (url.includes("/upload")) {
      let received = 0;
      try {
        for await (const chunk of req) received += chunk.length;
      } catch {
        console.log(`upload ABORTED after ~${Math.round(received / MB)} MB`);
        return;
      }
      console.log(`upload finished: ${received / MB} MB`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ received }));
      return;
    }

    res.writeHead(404).end();
  })
  .listen(port, () => console.log(`bulk listening on ${port}`));