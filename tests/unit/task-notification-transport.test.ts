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
