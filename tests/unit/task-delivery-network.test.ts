import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { sendNotice, type Notice } from "../../apps/worker/src/task-notification-transport.js";

const net = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: net.lookup }));
vi.mock("node:https", () => ({ request: net.request }));
vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  readFile: async () => JSON.stringify({app: {origin: "https://crm.example", kid: "key", secret: "a".repeat(64)}}),
}));

it("pins the connection, rechecks the peer and grants before writing, and never follows redirects", async () => {
  const event: Notice = {id: "evt_01234567890123456789012345", taskId: "tsk_01234567890123456789012345",
    version: 1, occurredAt: new Date().toISOString(), origin: "https://crm.example", appId: "app"};
  let allowed = true;
  const send = () => sendNotice(event, "keys", async () => allowed);
  net.lookup.mockResolvedValue([{address: "127.0.0.1"}]);
  expect(await send()).toBe(false);
  expect(net.request).not.toHaveBeenCalled();
  const ip = "8.8.8.8";
  net.lookup.mockResolvedValue([{address: ip}]);
  let remoteAddress = "10.1.1.1";
  let certError = false;
  let statusCode = 302;
  let length = 0;
  const writes = vi.fn();
  net.request.mockImplementation((opts, response) => {
    expect(opts).toMatchObject({hostname: ip, servername: "crm.example", rejectUnauthorized: true,
      agent: false, path: "/.well-known/prood/task-events", method: "POST"});
    const req = Object.assign(new EventEmitter(), {
      destroy: () => req.emit("close"),
      end(body: string) {
        writes(body);
        const res = Object.assign(new EventEmitter(), {statusCode, complete: true, destroy: () => res.emit("close")});
        response(res);
        res.emit("data", Buffer.alloc(length));
        res.emit("end");
      },
    });
    queueMicrotask(() => {
      const socket = Object.assign(new EventEmitter(), {remoteAddress});
      req.emit("socket", socket);
      if (certError) req.emit("error", new Error("certificate rejected"));
      else socket.emit("secureConnect");
    });
    return req;
  });
  expect(await send()).toBe(false);
  remoteAddress = ip;
  certError = true;
  expect(await send()).toBe(false);
  certError = false;
  allowed = false;
  expect(await send()).toBe(false);
  expect(writes).not.toHaveBeenCalled();
  allowed = true;
  expect(await send()).toBe(false);
  expect(writes).toHaveBeenCalledTimes(1);
  statusCode = 200;
  length = 16385;
  expect(await send()).toBe(false);
  length = 0;
  expect(await send()).toBe(true);
});
