// Disposable TLS front end to the host's in-memory contract fixture.
// No network routes, no arbitrary upstream and at most one outstanding request.
import { createServer } from "node:https";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin });
let pending;
lines.once("line", config => {
  lines.on("line", line => {
    const { status, body } = JSON.parse(line);
    if (status === 0) pending.destroy();
    else pending.writeHead(status, { "content-type": "application/json" }).end(body);
    pending = undefined;
  });
  createServer(JSON.parse(config), async (req, res) => {
    const policyRead = req.url === "/api/v1/replay-policy" && req.method === "GET" &&
      req.headers.authorization === undefined && req.headers.cookie === undefined;
    if (pending || (!policyRead && !req.url.startsWith("/api/worker/"))) return res.writeHead(403).end();
    let body = "";
    for await (const part of req) body += part;
    pending = res;
    process.stdout.write(JSON.stringify({ path: req.url, method: req.method, headers: req.headers, body }) + "\n");
  }).listen(8443, "127.0.0.1", () => console.log("ready"));
});
