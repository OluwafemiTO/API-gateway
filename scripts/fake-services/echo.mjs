// Throwaway fake downstream service. Usage: node echo.mjs <port> <name>
import crypto from "node:crypto";
import http from "node:http";

const port = Number(process.argv[2] ?? 3001);
const name = process.argv[3] ?? `service-${port}`;

http
  .createServer((req, res) => {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    let preview = Buffer.alloc(0);

    // Hash as chunks arrive instead of buffering, so a large upload doesn't
    // sit in this process's memory either.
    req.on("data", (chunk) => {
      hash.update(chunk);
      bytes += chunk.length;
      if (preview.length < 200) preview = Buffer.concat([preview, chunk]).subarray(0, 200);
    });

    req.on("end", () => {
      // `/.../status/204` replies with that status and no body.
      const forced = /\/status\/(\d{3})/.exec(req.url ?? "");
      if (forced) {
        res.writeHead(Number(forced[1]), { "x-served-by": name });
        res.end();
        return;
      }

      res.writeHead(200, {
        "content-type": "application/json",
        "x-served-by": name,
        // Deliberately set, so we can verify the gateway drops it.
        "x-request-id": "from-downstream",
      });
      res.end(
        JSON.stringify({
          service: name,
          method: req.method,
          url: req.url,
          headers: req.headers,
          bodyBytes: bytes,
          bodySha256: hash.digest("hex"),
          bodyPreview: preview.toString("utf8"),
        }),
      );
    });
  })
  .listen(port, () => console.log(`${name} listening on ${port}`));