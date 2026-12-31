import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pairedResults } from "./control-results.mjs";
import { inventory, joinContracts, verifyPending } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";

const { rows, audits } = joinContracts(inventory(), contracts);
const pending = verifyPending({ rows, audits }, JSON.parse(readFileSync("scripts/control-pending.json", "utf8")));
const categories = Object.fromEntries(Object.entries(Object.groupBy(rows, row => row.category)).map(([k, v]) => [k, v.length]));
const { sites, counts } = JSON.parse(execFileSync(process.execPath, ["scripts/control-inventory.mjs", "--json"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
const summary = {
  operations: rows.length, categories,
  sessionRules: rows.filter(r => r.boundary === "session").length,
  scopeRules: rows.filter(r => r.boundary === "scope").length,
  auditEntries: audits.length, candidates: counts,
  pendingOperations: pending.operations.length, pendingEvents: pending.events.length,
};
if (process.argv.includes("--paired")) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const reports = Object.fromEntries(["sqlite", "postgres"].map(db =>
    [db, JSON.parse(readFileSync("coverage/controls-" + db + "/assessment.json", "utf8"))]));
  summary.runs = pairedResults(reports, revision, rows.filter(r => r.contract).map(r => r.key));
  summary.disposition = pending.operations.length || pending.events.length ? "incomplete" : "needs-review";
}
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows, audits, sites } : summary, null, 2));
