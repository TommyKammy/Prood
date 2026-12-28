// Build a disposable test plan from a successful mutation-evidence run.
// No request bodies, credentials or concrete resource IDs are persisted.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { verifiedRejections } from "./mutation-evidence.mjs";

// These suites send their own concurrent pair. Injecting another copy can
// obscure which request won the race or turn a two-way race into three writes.
export const nativePairs = new Map([
  ["POST /api/v1/approval-requests/:requestId/answer", "c1-p1b-approval-ui-api"],
  ["DELETE /api/v1/notes/:noteId", "stage3-18-knowledge"],
  ["POST /api/v1/projects/:projectId/tasks/bulk", "stage45-29b-bulk-tasks"],
  ["PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority", "stage3-20-collaboration-workbench-mcp"],
  ["PUT /api/v1/tasks/:taskRef/timeline/bookmark", "stage35-task-timeline"],
]);

export function plan(groups, records) {
  const routes = new Set(groups.filter(g => ["照合", "条件付"].includes(g.check)).flatMap(g => g.routes));
  for (const route of nativePairs.keys()) routes.delete(route);
  const guarded = new Set(verifiedRejections(routes, records));
  const counts = new Map(), rejected = new Set(), selected = new Map();
  for (const row of records) {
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
    const priority = rejected.has(key) ? 1 : 0;
    if ((selected.get(route)?.priority ?? -1) < priority)
      selected.set(route, { key, index, priority });
  }
  const missing = [...routes].filter(route => !selected.has(route));
  if (missing.length) throw Error("Missing successful fixtures: " + missing.join(", "));
  return Object.fromEntries([...selected.values()].map(({ key, index }) => [key, index]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const groups = JSON.parse(readFileSync("scripts/mutation-review.json", "utf8"));
  for (const db of ["sqlite", "postgres"]) {
    const records = readdirSync(dir).sort().filter(f => f.startsWith(db + "-") && f.endsWith(".jsonl"))
      .flatMap(f => readFileSync(join(dir, f), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    const targets = plan(groups, records);
    writeFileSync(join(dir, db + ".plan.json"), JSON.stringify(targets, null, 2));
    console.log(db, Object.keys(targets).length);
  }
}
