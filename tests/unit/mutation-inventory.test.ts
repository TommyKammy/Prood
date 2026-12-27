import { execFileSync } from "node:child_process";
import { it } from "vitest";

it("keeps the HTTP and MCP mutation inventory in sync", () => {
  execFileSync(process.execPath, ["scripts/mutation-inventory.mjs", "--check"]);
});
