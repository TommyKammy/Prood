// Disposable local sink for the test action. Only fixed event names are accepted.
import { createServer } from "node:http";
if (process.env.PROOD_ISOLATED_ZABBIX !== "1") {
  throw Error("Run via smoke.mjs in a fresh test network only");
}
const messages = [];
createServer(async (req, res) => {
  if (req.url === "/events") return res.end(JSON.stringify(messages));
  if (req.url !== "/notify" || req.method !== "POST") return res.writeHead(404).end();
  let message = "";
  for await (const chunk of req) {
    message += chunk;
    if (message.length > 80) return res.writeHead(413).end();
  }
  if (!/^(problem|recovery) [a-zA-Z]+$/.test(message)) return res.writeHead(400).end();
  messages.push(message);
  res.end("ok");
}).listen(8082, "0.0.0.0");
