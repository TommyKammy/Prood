import { execFileSync } from "node:child_process";
import { it } from "vitest";

it("requires audit inventory updates when event types or producers change", () => {
  execFileSync(process.execPath, ["scripts/audit-inventory.mjs", "--check"]);
});
