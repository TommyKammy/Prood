// Phase 5C. Match reviewed contracts to successful request-scoped assertions on both DBs.
import { contracts } from "./control-contracts.mjs";
import { pairedAudits } from "./control-results.mjs";
import { readObservations } from "./control-traces.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

if (!process.argv[2]) throw Error("Pass the paired trace directory");
const rows = new Map(readObservations(process.argv[2]).map(row => [row.key, row]));
const checks = [];
function requireEvent(key, code, event, file, title, mode) {
  const row = rows.get(key);
  if (!row) throw Error("Unknown operation " + key);
  const verified = pairedAudits(row, code).some(a =>
    a.file === "tests/" + file + ".test.ts" && a.title.includes(title) &&
    (!mode || a.title.endsWith("(" + mode + ")") || a.title.includes("evidence: " + mode + " > ")) && a.event === event);
  checks.push({ key, code, event, file, title, mode, verified });
}
for (const key of sessionWrites) {
  requireEvent(key, 401, "auth.failed", "contracts/control-http", "requires a session on each");
}
for (const [key, file, title, events, opts] of contracts) {
  if (key === "POST /api/v1/tasks/:taskRef/due-change-requests") {
    requireEvent(key, 404, "dueChange.request.denied", file, "enforces authentication, tenant isolation, and role checks");
  }
  const code = ["GET /api/v1/tasks/:taskRef", "GET /api/v1/tasks/:taskRef/due-change-requests"].includes(key) ? 404 :
    key === "GET /api/v1/projects/:projectId/tasks" ? 401 :
    ["http-write", "mcp-write"].includes(rows.get(key)?.category) ? 403 : undefined;
  if (!code) continue;
  for (const event of events) {
    if (!event.endsWith(".denied") && !["auth.failed", "task.custom_fields.update"].includes(event)) continue;
    for (const mode of opts?.modes ?? [undefined]) {
      requireEvent(key, code, event, file, title.replace("%s", opts?.parameter ?? ""), mode);
    }
  }
}
const missing = checks.filter(check => !check.verified);
const byStatus = Object.fromEntries([401, 403, 404].map(code =>
  [code, new Set(checks.filter(c => c.code === code).map(c => c.key)).size]));
const summary = { byStatus, checks: checks.length, missing: missing.length,
  operations: new Set(checks.map(c => c.key)).size, events: new Set(checks.map(c => c.event)).size };
console.log(JSON.stringify({ summary, ...process.argv.includes("--json") ? { checks } : { missing } }, null, 2));
if (missing.length || byStatus[401] !== 51 || byStatus[403] !== 18 || byStatus[404] !== 3 || checks.length !== 84)
  process.exitCode = 1;
