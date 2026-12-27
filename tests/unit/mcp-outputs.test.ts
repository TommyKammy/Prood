import { execFileSync } from "node:child_process";
import { it } from "vitest";

it("checks every registered MCP success response against the published fields", () => {
  execFileSync(process.execPath, ["scripts/mcp-outputs.mjs", "--check"]);
}, 30000);
