// Build a disposable test plan from a successful mutation-evidence run.
// No request bodies, credentials or concrete resource IDs are persisted.
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifiedRejections } from "./mutation-evidence.mjs";

// These suites send their own concurrent pair. Injecting another copy can
// obscure which request won the race or turn a two-way race into three writes.
export const nativePairs = new Map([
  ["POST /api/v1/workspaces/:workspaceId/workers/grant", ["stage5a-34-project-lifecycle", "37-B serializes worker management"]],
  ["POST /api/v1/workspaces/:workspaceId/workers/extend", ["stage5a-34-project-lifecycle", "37-B serializes worker management"]],
  ["POST /api/v1/workspaces/:workspaceId/workers/restart", ["stage5a-34-project-lifecycle", "37-B serializes worker management"]],

  ["POST /api/integrations/v1/tasks/:id/source-state", ["stage5a-34-project-lifecycle", "orders integration source notifications"]],
  ["DELETE /api/v1/projects/:projectId/schedules/:jobId", ["stage4-24-schedules", "detects stalled tasks"]],
  ["PUT /api/v1/workspaces/:workspaceId/capacities/:userId", ["stage5b-39-portfolios-capacity", "enforces user capacity RBAC"]],
  ["POST /api/v1/tasks/:taskRef/approvals/:approvalId/decide", ["stage3-20-collaboration-workbench-mcp", "enforces normal-task approval lifecycle"]],
  ["POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel", ["stage3-20-collaboration-workbench-mcp", "enforces normal-task approval lifecycle"]],
  ["POST /api/v1/approval-requests/:requestId/answer", ["c1-p1b-approval-ui-api", "distinguishes all four pre-action"]],
  ["PATCH /api/v1/workspaces/:workspaceId/business-apps/:appId", ["stage5a-34-project-lifecycle", "persists business app grants"]],
  ["DELETE /api/v1/notes/:noteId", ["stage3-18-knowledge", "handles note CRUD"]],
  ["POST /api/v1/projects/:projectId/tasks/bulk", ["stage45-29b-bulk-tasks", "checks all seven bulk actions"]],
  ["PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority", ["stage3-20-collaboration-workbench-mcp", "compares personal priority"]],
  ["PUT /api/v1/tasks/:taskRef/timeline/bookmark", ["stage35-task-timeline", "isolates bookmarks"]],
]);

export function plan(groups, records) {
  const routes = new Set(groups.filter(g => ["照合", "条件付"].includes(g.check)).flatMap(g => g.routes));
  for (const route of nativePairs.keys()) routes.delete(route);
  const guarded = new Set(verifiedRejections(routes, records));
  const verifiedFiles = new Set([...guarded].map(([r, , file]) => JSON.stringify([r, file])));
  const counts = new Map(), rejected = new Set(), selected = new Map();
  // Worker PIDs and finish order differ across runs. Preserve order within a file.
  for (const row of [...records].sort((a, b) => a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)) {
    const [route, status, file, name] = row;
    if (!routes.has(route) || !name) continue;
    const key = JSON.stringify([route, file, name]);
    const index = (counts.get(key) ?? 0) + 1;
    counts.set(key, index);
    if (guarded.has(row) && status === 409) rejected.add(key);
    if (status < 200 || status >= 300 || typeof status !== "number") continue;
    // Use an actual rule update and publication, not creation or a read-only preview.
    if (route === "PUT /api/v1/tasks/:taskId/recurrence" && (!file.includes("stage5a-36") || index !== 3)) continue;
    if (route.endsWith("/briefings") && (!file.includes("stage5b-39") || index !== 6)) continue;
    const priority = rejected.has(key) ? 2 : Number(verifiedFiles.has(JSON.stringify([route, file])));
    if ((selected.get(route)?.priority ?? -1) < priority)
      selected.set(route, { key, index, priority });
  }
  const missing = [...routes].filter(route => !selected.has(route));
  if (missing.length) throw Error("Missing successful fixtures: " + missing.join(", "));
  return Object.fromEntries([...selected.values()].map(({ key, index }) => [key, index]));
}

const replay = new Set([
  "POST /api/v1/attachments/:attachmentId/restore",
  "POST /api/v1/tasks/:taskRef/dependencies",
  "DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId",
  "MCP create_task_dependency",
]);
const noOp = new Map([
  ["POST /api/v1/tasks/:taskRef/placements", "changed"],
  ["DELETE /api/v1/tasks/:taskId/recurrence", "deleted"],
  ["MCP delete_task_recurrence", "deleted"],
]);

export function classify(route, pair) {
  const [a, b, left, right] = pair;
  const success = n => Number.isInteger(n) && n >= 200 && n < 300;
  if (success(a) !== success(b)) {
    const rejected = success(a) ? b : a;
    if (rejected === 409) return "409";
    if (rejected === 404 && (/^(DELETE |MCP delete_)/.test(route) ||
      route === "POST /api/v1/projects/:projectId/custom-fields/:fieldId/restore")) return "404";
  }
  if (success(a) && success(b)) {
    const key = replay.has(route) ? "idempotentReplay" : noOp.get(route);
    if (key && typeof left?.[key] === "boolean" && right?.[key] === !left[key]) return key;
  }
  throw Error("Unexpected concurrent result: " + route + " " + JSON.stringify(pair));
}

function readTrace(dir, db) {
  return readdirSync(dir).sort().filter(f => f.startsWith(db + "-") && f.endsWith(".jsonl"))
    .flatMap(f => readFileSync(join(dir, f), "utf8").trim().split("\n").map(line => JSON.parse(line)));
}

export function evaluate(targets, records) {
  const pending = new Set(Object.keys(targets));
  const results = new Map();
  for (const [route, pair, file, name] of records) {
    if (!Array.isArray(pair)) continue;
    if (!pending.delete(JSON.stringify([route, file, name])) || results.has(route))
      throw Error("Unexpected or repeated race: " + route);
    results.set(route, [classify(route, pair), file]);
  }
  if (pending.size) throw Error("Missing races: " + [...pending].join(", "));
  return results;
}

function run(dir, groups, db) {
  const baseline = readTrace(dir, db);
  const targets = plan(groups, baseline);
  const out = mkdtempSync(join(tmpdir(), "prood-race-"));
  const path = join(out, "plan.json");
  writeFileSync(path, JSON.stringify(targets));
  const files = new Set(Object.keys(targets).map(k => JSON.parse(k)[1]));
  for (const [suite] of nativePairs.values()) files.add("tests/contracts/" + suite + ".test.ts");
  for (const file of files) {
    if (!/^tests\/contracts\/[\w-]+\.test\.ts$/.test(file)) throw Error(file);
  }
  console.log(db, out);
  execFileSync("pnpm", ["exec", "vitest", "run", "--config", "scripts/mutation-trace.config.mjs",
    db === "postgres" ? "--maxWorkers=2" : "--maxWorkers=4", "--minWorkers=1", ...files], {
    stdio: "inherit", env: { ...process.env, PROOD_TRACE_DIR: out, PROOD_RACE_PLAN: path, PROOD_TEST_DB: db },
  });
  const records = readTrace(out, db);
  const results = evaluate(targets, records);
  for (const [route, [suite, title]] of nativePairs) {
    const file = "tests/contracts/" + suite + ".test.ts";
    const calls = records.filter(([r, , f, name]) => r === route && f === file && name.includes(title));
    if (calls.length < 2 || !calls.some(([, status]) => status >= 200 && status < 300))
      throw Error("Missing native case: " + route);
    results.set(route, ["個別試験", file]);
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw Error("Set DATABASE_URL to a disposable PostgreSQL test database");
  const groups = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8"));
  const sqlite = run(process.argv[2], groups, "sqlite");
  const postgres = run(process.argv[2], groups, "postgres");
  const lines = ["# 版照合・条件付の並行送信結果", "",
    "生成手順・判定と限界は[受入記録](issue143-acceptance.md#第6-6-4段階-並行送信の横断検査)を参照。", "",
    "| 入口 | SQLite | PostgreSQL |", "| --- | --- | --- |"];
  const cell = ([result, file]) => "[" + result + "](../" + file + ")";
  for (const route of [...sqlite.keys()].sort()) {
    lines.push("| `" + route + "` | " + cell(sqlite.get(route)) + " | " + cell(postgres.get(route)) + " |");
  }
  writeFileSync("docs/mutation-races.md", lines.join("\n") + "\n");
}
