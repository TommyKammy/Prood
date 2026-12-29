import { expect, it } from "vitest";
import { publicDestination } from "../../apps/worker/src/task-notification-transport.js";

it("allows public unicast only, rejecting special ranges and translated private addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.1", "::1",
    "::ffff:127.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::", "fc00::1", "fe80::1", "invalid"]) {
    expect(publicDestination(ip)).toBe(false);
  }
  expect(publicDestination("8.8.8.8")).toBe(true);
  expect(publicDestination("2606:4700:4700::1111")).toBe(true);
});

import { randomBytes } from "node:crypto";
import { signedNotice, type Notice } from "../../apps/worker/src/task-notification-transport.js";

it("verifies signatures, rotation, freshness, duplicates and out-of-order notifications", async () => {
  const file = "../../examples/integration-tasks/receiver.mjs";
  const { receiver } = await import(file);
  const old = randomBytes(32);
  const current = randomBytes(32);
  const keys = new Map([["v1", old], ["v2", current]]);
  const taskId = ("tsk_" + "2".repeat(26)) as Notice["taskId"];
  let reads = 0;
  const app = receiver(keys, async () => {
    reads++;
    if (reads === 1) throw new Error("temporary");
    return { id: taskId, version: 4, state: "done" };
  });
  const time = 1800000000;
  function notice(version: number, kid: string) {
    const { body, signature } = signedNotice({ appId: "app", origin: "https://crm.example",
      id: ("evt_" + String(version).repeat(26)) as Notice["id"], taskId, version,
      occurredAt: new Date(time * 1000).toISOString() }, keys.get(kid)!, time);
    const headers = { "prood-timestamp": String(time), "prood-signature": signature, "prood-key-id": kid };
    return (age = 0, suffix = "") => app.receive(headers, body + suffix, time + age);
  }
  const earlier = notice(2, "v1");
  const later = notice(4, "v2");
  expect(await later(301)).toBe(401);
  expect(await later(0, " ")).toBe(401);
  expect(await later()).toBe(503);
  expect(await later()).toBe(204);
  expect(await earlier()).toBe(204);
  expect(await later()).toBe(204);
  keys.delete("v1");
  expect(await earlier()).toBe(401);
  expect(reads).toBe(2);
  expect(app.tasks.get(taskId)).toEqual({id: taskId, version: 4, state: "done"});
});
