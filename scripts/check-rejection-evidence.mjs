// Match reviewed contracts to successful request-scoped assertions on both DBs.
import { contracts } from "./control-contracts.mjs";
import { cohorts } from "./rejection-contracts.mjs";
import { rejectionPlan, assessRejection } from "./rejection-evidence.mjs";
import { readObservations } from "./control-traces.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

const dir = process.argv[2];
if (!dir || dir.startsWith("-")) throw Error("Pass the paired trace directory");
const calls = new Map();
const observations = readObservations(dir, (key, code, db, file, title) => {
  if (code < 400) return;
  const id = JSON.stringify([key, code]);
  if (!calls.has(id)) calls.set(id, { sqlite: [], postgres: [] });
  calls.get(id)[db].push({ file, title });
});
const rows = new Map(observations.map(row => [row.key, row]));
const plan = rejectionPlan(contracts, cohorts, sessionWrites);
// Older invocations now evaluate the complete ledger too. Keep historical totals visible.
const checks = plan.map(check => {
  const { key, code } = check;
  const row = rows.get(key);
  if (!row) throw Error("Unknown operation " + key);
  const result = assessRejection(check, row, calls.get(JSON.stringify([key, code])) ?? { sqlite: [], postgres: [] });
  return { ...check, result, verified: result === "verified" };
});
const missing = checks.filter(check => !check.verified);
const byStatus = Object.fromEntries(Object.entries(Object.groupBy(checks, c => c.code))
  .map(([code, entries]) => [code, new Set(entries.map(c => c.key)).size]));
const count = field => Object.fromEntries(Object.entries(Object.groupBy(checks, c => c[field]))
  .map(([name, entries]) => [name, entries.length]));
const summary = { byStatus, byPhase: count("phase"), results: count("result"),
  checks: checks.length, missing: missing.length,
  operations: new Set(checks.map(c => c.key)).size, events: new Set(checks.map(c => c.event)).size };
console.log(JSON.stringify({ summary, ...process.argv.includes("--json") ? { checks } : { missing } }, null, 2));
if (missing.length) process.exitCode = 1;
