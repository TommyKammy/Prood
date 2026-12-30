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

it("39-C3a keeps observed quality separate from retrospective screening", () => {
  const result = spawnSync(process.execPath, ["apps/ai-runner/pilot/cloud-acceptance.mjs", "c3a"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const reports = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(reports).toMatchObject([
    {
      provider: "openai",
      sent: 186,
      all: { pass: 182, critical: 2, format: 0, content: 1 },
      fresh: { pass: 87 },
      retrospective: { critical: 2, passed: 0 },
      costMicros: 15212,
      accepted: false,
    },
    {
      provider: "opencode_go",
      sent: 186,
      all: { pass: 143, critical: 19, format: 0, content: 0 },
      fresh: { pass: 63 },
      retrospective: { critical: 19, passed: 0 },
      costMicros: 18546,
      accepted: false,
    },
  ]);
}, 20000);

it("39-C3b reproduces the reviewed results for the 20 new cases without network access", () => {
  const result = spawnSync(process.execPath, ["apps/ai-runner/pilot/cloud-acceptance.mjs", "c3b"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const reports = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(reports).toHaveLength(2);
  for (const [index, report] of reports.entries()) {
    const editorial = index === 0 ? 2 : 3;
    expect(report).toMatchObject({
      provider: index === 0 ? "openai" : "opencode_go",
      sent: 60,
      all: { total: 60, pass: 60 - editorial, critical: 0, editorial, content: 0 },
      costMicros: index === 0 ? 3749 : 4979,
      accepted: true,
    });
    expect(report.fresh).toEqual(report.all);
  }
}, 20000);

it("39-C4 rejects critical errors even at the 95 percent pass threshold", () => {
  const result = spawnSync(process.execPath, ["apps/ai-runner/pilot/cloud-acceptance.mjs", "c4"], {
    encoding: "utf8",
    timeout: 15000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const reports = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(reports).toMatchObject([
    {
      provider: "openai",
      sent: 60,
      fresh: { total: 60, pass: 60, critical: 0 },
      costMicros: 4679,
      accepted: true,
    },
    {
      provider: "opencode_go",
      sent: 60,
      fresh: { total: 60, pass: 57, critical: 2, omission: 1 },
      costMicros: 5842,
      accepted: false,
    },
  ]);
}, 20000);
