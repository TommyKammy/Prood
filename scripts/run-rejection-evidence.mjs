import { permissionChecks } from "./control-permission-checks.mjs";
import { replayChecks } from "./control-replay-checks.mjs";
// Run separately from V8 coverage so the trace hooks cannot change its denominator.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { contracts } from "./control-contracts.mjs";
import { cohorts } from "./rejection-contracts.mjs";
import { rejectionPlan, successPlan } from "./rejection-evidence.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL for isolated PostgreSQL tests");
if (process.env.PROOD_RACE_PLAN) throw Error("Race instrumentation is not supported here");
const plan = [...rejectionPlan(contracts, cohorts, sessionWrites), ...successPlan(contracts), ...replayChecks, ...permissionChecks];
const files = [...new Set(plan.map(c => "tests/" + c.file + ".test.ts"))];
const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
mkdirSync("coverage", { recursive: true });
const dir = mkdtempSync(resolve("coverage", "rejection-"));
try {
  for (const db of ["sqlite", "postgres"]) {
    execFileSync(process.execPath, [vitest, "run", "--config", "scripts/mutation-trace.config.mjs",
      "--testTimeout=45000", "--minWorkers=1", "--maxWorkers=3", "--reporter=json",
      "--outputFile=" + join(dir, db + ".json"), ...files], {
      stdio: ["ignore", 2, 2],
      env: { ...process.env, PROOD_TEST_DB: db, PROOD_TRACE_DIR: dir, PROOD_TRACE_READS: "1" },
    });
  }
  execFileSync(process.execPath, ["scripts/check-rejection-evidence.mjs", dir, "--success", "--replays", "--permissions"], { stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
