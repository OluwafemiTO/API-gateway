// Throwaway fake downstream that fails on purpose. Usage: node misbehave.mjs <port>
import http from "node:http";

const port = Number(process.argv[2] ?? 3004);

http
  .createServer((req, res) => {
    const url = req.url ?? "";

    if (url.includes("/hang")) {
      // Accept the request and never answer: should become a 504.
      return;
    }

    if (url.includes("/reset")) {
      // Kill the connection with no response: should become a 502.
      req.socket.destroy();
      return;
    }

    if (url.includes("/stall")) {
      // Send headers and a partial body, then go silent. The status is
      // already sent, so the gateway can only cut the connection.
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      return;
    }

    if (url.includes("/error-500")) {
      // A real downstream 500: must pass through untouched (FR-13).
      res.writeHead(500, { "content-type": "application/json", "x-served-by": "misbehave" });
      res.end(JSON.stringify({ error: "downstream exploded" }));
      return;
    }

    res.writeHead(404).end();
  })
  .listen(port, () => console.log(`misbehave listening on ${port}`));