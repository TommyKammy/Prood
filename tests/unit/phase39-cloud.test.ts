import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("39-C2 exercises both cloud adapters, isolated keys and the shared cost journal offline", () => {
  const result = spawnSync(process.execPath, ["--test", "tests/phase39-cloud.mjs"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 20000);
