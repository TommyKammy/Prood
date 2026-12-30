import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("39-C2 exercises both cloud adapters, isolated keys and the shared cost journal offline", () => {
  const result = spawnSync(process.execPath, ["--test", "tests/phase39-cloud.mjs"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}, 20000);

it("39-C3 keeps provider comparisons reproducible without network access", () => {
  for (const args of [
    ["--test", "tests/phase39-comparison.mjs"],
    ["apps/ai-runner/pilot/cloud-acceptance.mjs"],
  ]) {
    const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 15000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    if (args.length === 1) {
      const reports = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(reports).toMatchObject([
        {
          provider: "openai",
          sent: 183,
          all: { pass: 161 },
          fresh: { pass: 76 },
          costMicros: 11841,
          accepted: false,
        },
        {
          provider: "opencode_go",
          sent: 183,
          all: { pass: 167 },
          fresh: { pass: 84 },
          costMicros: 14130,
          accepted: false,
        },
      ]);
    }
  }
}, 35000);
