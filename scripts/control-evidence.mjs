// This measures assertion sensitivity to missing observations, not source mutation coverage.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

const driver = process.env.PROOD_TEST_DB;
if (!["sqlite", "postgres"].includes(driver)) throw new Error("Set PROOD_TEST_DB to sqlite or postgres");
const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
const dir = mkdtempSync(join(tmpdir(), "prood-evidence-"));
try {
  const file = join(dir, "observations.jsonl");
  for (const args of [
    ["unit", "tests/unit/worker-retention-sse.test.ts", "-t", "schedules retention only"],
    ["db-contracts", "tests/contracts/i1a-u01-due-change-http.test.ts", "tests/contracts/phase33d2-maintenance.test.ts"],
  ]) {
    const run = spawnSync(process.execPath, [vitest, "run", "--project", ...args], {
      stdio: "inherit", env: { ...process.env, PROOD_TEST_EVIDENCE_REPORT: file },
    });
    if (run.error || run.status !== 0) throw run.error ?? new Error("Baseline or probe failed; no rate reported");
  }
  const records = readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line));
  // A filtered or skipped scenario must not turn a smaller sample into a passing rate.
  const minimum = { authorization: 36, audit: 36, stop: 8 };
  for (const [category, required] of Object.entries(minimum)) {
    const samples = records.filter(r => r.category === category);
    if (samples.length < required) throw new Error("Missing observations for " + category);
    const missed = samples.filter(r => !r.detected);
    console.log(driver, category, "observations detected", samples.length - missed.length, "/", samples.length);
    if (missed.length) {
      console.error(missed);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
