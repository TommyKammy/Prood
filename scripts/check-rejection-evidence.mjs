import { permissionChecks } from "./control-permission-checks.mjs";
import { missingComparisons, missingReplays, replayChecks } from "./control-replay-checks.mjs";
// Match reviewed contracts to successful request-scoped assertions on both DBs.
import { contracts } from "./control-contracts.mjs";
import { cohorts } from "./rejection-contracts.mjs";
import { rejectionPlan, assessRejection, successPlan, pairedSuccess } from "./rejection-evidence.mjs";
import { readObservations } from "./control-traces.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

const dir = process.argv[2];
if (!dir || dir.startsWith("-")) throw Error("Pass the paired trace directory");
const successes = process.argv.includes("--success") ? successPlan(contracts) : [];
const expected = new Set(successes.map(c => JSON.stringify([c.key, c.code])));
const calls = new Map();
const observations = readObservations(dir, (key, code, db, file, title) => {
  const id = JSON.stringify([key, code]);
  if (code < 400 && !expected.has(id)) return;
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
const missingSuccess = successes.filter(check => {
  const observed = calls.get(JSON.stringify([check.key, check.code]));
  return !observed || !pairedSuccess(check, observed);
});
if (successes.length) summary.success = { checks: successes.length, missing: missingSuccess };
const checkPermissions = process.argv.includes("--permissions");
const missingPermission = checkPermissions ? missingComparisons(rows, permissionChecks) : [];
if (checkPermissions) {
  // One operation may require both a hidden target and a visible, read-only target.
  const byPhase = Object.groupBy(permissionChecks, c => c.phase);
  summary.permissions = {
    checks: permissionChecks.length,
    operations: new Set(permissionChecks.map(c => c.key)).size,
    byPhase: Object.fromEntries(Object.entries(byPhase).map(([phase, group]) => [phase, group.length])),
    missing: missingPermission,
  };
}
const checkReplays = process.argv.includes("--replays");
const missingReplay = checkReplays ? missingReplays(rows) : [];
if (checkReplays) summary.replays = { checks: replayChecks.length, missing: missingReplay };
console.log(JSON.stringify({ summary, ...process.argv.includes("--json") ? { checks } : { missing } }, null, 2));
if (missing.length || missingSuccess.length || missingReplay.length || missingPermission.length) process.exitCode = 1;
