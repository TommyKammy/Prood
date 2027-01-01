// Phase 5C. Match reviewed contracts to successful request-scoped assertions on both DBs.
import { contracts } from "./control-contracts.mjs";
import { pairedAudits } from "./control-results.mjs";
import { readObservations } from "./control-traces.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

if (!process.argv[2]) throw Error("Pass the paired trace directory");
const rows = new Map(readObservations(process.argv[2]).map(row => [row.key, row]));
const checks = [];
const include5F = process.argv.includes("--include-5f");
const include5E = include5F || process.argv.includes("--include-5e");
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
  if (!include5F && file === "contracts/stage5b-40-dev-flow" && title.startsWith("inventories all cycle")) continue;
  if (include5E && key === "POST /api/integrations/oauth/token") {
    for (const status of [401, 429]) requireEvent(key, status, "business_app.token.denied", file, title);
  }
  if (include5E && ["GET /api/v1/workspaces/:workspaceId/audit/events",
    "GET /api/v1/workspaces/:workspaceId/audit/export"].includes(key)) {
    requireEvent(key, 403, "audit.read.denied", file, title);
  }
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
const expected = include5E ? { 401: 52, 403: include5F ? 26 : 20, 404: 3, 429: 1 } : { 401: 51, 403: 18, 404: 3 };
const byStatus = Object.fromEntries(Object.keys(expected).map(Number).map(code =>
  [code, new Set(checks.filter(c => c.code === code).map(c => c.key)).size]));
const summary = { byStatus, checks: checks.length, missing: missing.length,
  operations: new Set(checks.map(c => c.key)).size, events: new Set(checks.map(c => c.event)).size };
console.log(JSON.stringify({ summary, ...process.argv.includes("--json") ? { checks } : { missing } }, null, 2));
if (missing.length || Object.entries(expected).some(([code, count]) => byStatus[code] !== count) ||
    checks.length !== (include5F ? 94 : include5E ? 88 : 84))
  process.exitCode = 1;
