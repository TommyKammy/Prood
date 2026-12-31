import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { inventory, joinContracts, verifyRuns, verifyPending } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";

const db = process.env.PROOD_TEST_DB;
if (!["sqlite", "postgres"].includes(db)) throw Error("Set PROOD_TEST_DB to sqlite or postgres");
if (db === "postgres" && !process.env.DATABASE_URL) throw Error("Set DATABASE_URL for the test database");
const json = file => JSON.parse(readFileSync(file, "utf8"));
const joined = joinContracts(inventory(), contracts);
verifyPending(joined, json("scripts/control-pending.json"));
mkdirSync("coverage", { recursive: true });
const report = "coverage/control-tests-" + db + ".json";
const dir = "coverage/controls-" + db;
const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
execFileSync(process.execPath, [vitest, "run", "--config", "scripts/control-coverage.config.mjs",
  "--reporter=json", "--outputFile=" + report], { stdio: "inherit" });
const results = json(report);
verifyRuns(results, joined.rows);
const summary = json(dir + "/coverage-summary.json");
const branches = summary.total.branches;
if (!branches.total || !branches.covered) throw Error("No branch measurements");
const requiredSources = [
  "apps/server/src/middleware.ts", "apps/worker/src/worker.ts",
  "packages/application/src/work/tasks-use-cases.ts",
  "packages/application/src/work/workflow-approval-use-cases.ts",
  "packages/application/src/work/ui-preferences-use-cases.ts",
  "packages/integrations/mcp-sdk/src/http-session-guard.ts",
  "packages/persistence/common/src/status-role.ts",
];
for (const source of requiredSources) {
  const file = Object.keys(summary).find(key => key.endsWith("/" + source));
  if (!file || !summary[file].branches.covered) throw Error("No branch evidence for " + source);
}
const assessment = { db, passed: results.numPassedTests, skipped: results.numPendingTests, branches,
  registered: joined.rows.filter(r => r.contract).map(r => r.key) };
writeFileSync(dir + "/assessment.json", JSON.stringify(assessment, null, 2) + "\n");
console.log(db, results.numPassedTests, "passed,", results.numPendingTests, "skipped, branches", branches);
