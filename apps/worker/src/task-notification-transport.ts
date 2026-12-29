import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { taskChangeEnvelope, type EventId, type TaskPublicId } from "@prood/domain";

const denied = new BlockList();
for (const cidr of ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32"]) {
  const [address, prefix] = cidr.split("/");
  denied.addSubnet(address!, Number(prefix), "ipv4");
}
denied.addSubnet("2001::", 23, "ipv6");
denied.addSubnet("2001:db8::", 32, "ipv6");
denied.addSubnet("2002::", 16, "ipv6");
denied.addSubnet("3fff::", 20, "ipv6");

export function publicDestination(address: string) {
  const family = isIP(address);
  if (family === 4) return !denied.check(address, "ipv4");
  return family === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !address.includes("%") &&
    !denied.check(address, "ipv6");
}

export interface Notice {
  appId: string; origin: string; id: EventId; taskId: TaskPublicId; version: number; occurredAt: string;
}

export function signedNotice(event: Notice, secret: Buffer, timestamp: number) {
  const body = JSON.stringify(taskChangeEnvelope(event.id, event.taskId, event.version, new Date(event.occurredAt)));
  const signature = createHmac("sha256", secret).update(String(timestamp) + "." + body).digest("hex");
  return {body, signature};
}

// No connection pool, redirect client, proxy, or second DNS resolution.
export async function sendNotice(event: Notice, keyFile: string, authorized: () => Promise<boolean>) {
  const url = new URL(event.origin);
  if (url.protocol !== "https:" || event.origin !== url.origin) return false;
  const key = JSON.parse(await readFile(keyFile, "utf8"))[event.appId];
  if (key?.origin !== event.origin || typeof key.secret !== "string" || !/^[a-f0-9]{64}$/.test(key.secret)
      || typeof key.kid !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(key.kid)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const signal = AbortSignal.timeout(5000);
  const addresses = await Promise.race([
    lookup(host, {all: true}),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), {once: true})),
  ]);
  const ip = addresses[0]?.address;
  if (!ip || !addresses.every(entry => publicDestination(entry.address))) return false;
  const timestamp = Math.floor(Date.now() / 1000);
  const {body, signature} = signedNotice(event, Buffer.from(key.secret, "hex"), timestamp);
  return new Promise<boolean>((resolve) => {
    const req = https.request({
      hostname: ip, port: Number(url.port || 443), path: "/.well-known/prood/task-events",
      method: "POST", agent: false, signal, maxHeaderSize: 8192, rejectUnauthorized: true,
      servername: isIP(host) ? "" : host,
      checkServerIdentity: (_, cert) => checkServerIdentity(host, cert),
      headers: { Host: url.host, "Content-Type": "application/cloudevents+json",
        "Content-Length": Buffer.byteLength(body), "Prood-Key-Id": key.kid,
        "Prood-Timestamp": timestamp, "Prood-Signature": signature },
    }, res => {
      let bytes = 0;
      res.on("error", () => resolve(false));
      res.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 16384) res.destroy();
      });
      res.on("end", () => resolve(bytes <= 16384 && res.complete && !!res.statusCode &&
        res.statusCode >= 200 && res.statusCode < 300));
      res.on("close", () => resolve(false));
    });
    req.on("error", () => resolve(false));
    req.on("close", () => resolve(false));
    req.on("socket", socket => socket.once("secureConnect", () => {
      if (!socket.remoteAddress || !publicDestination(socket.remoteAddress)) { req.destroy(); return; }
      void authorized().then(ok => {
        if (ok && !signal.aborted && !req.destroyed) req.end(body);
        else req.destroy();
      }).catch(() => req.destroy());
    }));
  });
}
