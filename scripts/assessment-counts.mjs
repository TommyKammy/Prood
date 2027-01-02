// The source-to-document checks in project-profile, mutation-inventory and
// audit-inventory run alongside this join. Do not count middleware as endpoints.
import { readFileSync } from "node:fs";
import { readPermissions } from "./control-read-permissions.mjs";
import { permissionChecks } from "./control-permission-checks.mjs";
import { replayChecks } from "./control-replay-checks.mjs";
const read = path => readFileSync(path, "utf8");

export function operations(entries, profile, reviews) {
  const writes = new Map(reviews.flatMap(group => group.routes.map(key => [key, group.check])));
  const seen = new Set();
  const rows = [];
  function add(key, category, boundary) {
    if (seen.has(key)) throw Error("Duplicate operation: " + key);
    seen.add(key);
    const mutation = writes.get(key);
    if (["http-write", "mcp-write"].includes(category) !== Boolean(mutation)) throw Error("Check mutation classification: " + key);
    rows.push({ key, category, mutation, boundary });
  }
  for (const [, section, block] of entries.matchAll(/^## (.+)\n\n```text\n([\s\S]*?)\n```/gm)) {
    for (const line of block.split("\n").filter(Boolean)) {
      const [verbs, path, guard] = line.split(" ");
      const boundary = ["session", "requireSessionWithCore", "requireSession"].includes(guard) ? "session" : undefined;
      for (const method of verbs.split(",")) {
        if (section === "Worker") add("Worker " + line, "worker");
        else if (section === "MCP") {
          if (!/^prood:(read|write)$/.test(path)) throw Error("Unexpected scope: " + line);
          add("MCP " + method, path === "prood:write" ? "mcp-write" : "mcp-read", "scope");
        } else if (method === "USE" || method === "ROUTE") continue;
        else if (method === "GET") add("GET " + path,
          path === "/api/v1/workspaces/:workspaceId/events" ? "sse" : section === "index.ts" ? "shell" : "http-read", boundary);
        else if (method === "POST" && path === "/api/integrations/oauth/token") add(method + " " + path, "token");
        else if (method === "ALL") add("ALL " + path, "transport");
        else if (/^(POST|PUT|PATCH|DELETE)$/.test(method)) add(method + " " + path, "http-write", boundary);
        else throw Error("Unclassified: " + line);
      }
    }
  }
  for (const [, cmd] of profile.split("#### CLI")[1].split("####")[0].matchAll(/^\| `([^`]+)` \|/gm)) add("CLI " + cmd, "cli");
  for (const key of writes.keys()) if (!seen.has(key)) throw Error("Missing registration: " + key);
  return rows;
}

export function inventory() {
  const rows = operations(read("docs/entry-points.md"), read("docs/project-profile.md"), JSON.parse(read("scripts/mutation-review.json")));
  const events = [...read("docs/audit-inventory.md").matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]);
  if (!events.length || !rows.some(r => r.category === "cli")) throw Error("Incomplete inventory");
  return { rows, events };
}

// Expression rows track sources, not additional event types to be tested.
export function auditBreakdown(audits) {
  const names = audits.filter(row => !row.event.startsWith("式 "));
  return {
    concrete: names.length,
    linked: names.filter(row => row.operations.length > 0).length,
    pendingConcrete: names.filter(row => !row.operations.length).length,
    expressions: audits.length - names.length,
  };
}

export function joinContracts({ rows, events }, contracts, readTest = read) {
  const byKey = new Map(rows.map(row => [row.key, row]));
  const byEvent = new Map(events.map(key => [key, []]));
  for (const [key, file, title, audits, options] of contracts) {
    const row = byKey.get(key);
    if (!row || row.contract) throw Error("Unknown or duplicate contract: " + key);
    if (!/^(unit|contracts)\/[\w.-]+$/.test(file) || !title || !readTest("tests/" + file + ".test.ts").includes(title))
      throw Error("Missing test: " + key);
    if (options?.alsoFile && (!/^(unit|contracts)\/[\w.-]+$/.test(options.alsoFile) || !options.also?.length))
      throw Error("Invalid companion file: " + key);
    for (const other of options?.also ?? []) {
      if (!other || !readTest("tests/" + (options.alsoFile ?? file) + ".test.ts").includes(other)) throw Error("Missing companion test: " + key);
    }
    row.contract = { file, title, audits, ...options };
    // Replay-only denials have their own paired evidence, independently of
    // the primary contract and its ordinary rejection scenarios.
    const replay = replayChecks.find(check => check.key === key);
    const linked = new Set(audits);
    if (typeof replay?.audit === "string") {
      row.contract.replayAudit = replay.audit;
      linked.add(replay.audit);
    }
    // Permission cases run separately from the primary success test, like replays.
    for (const permission of [...permissionChecks, ...readPermissions].filter(check => check.key === key)) {
      if (!/^(unit|contracts)\/[\w.-]+$/.test(permission.file) || !permission.title ||
          !readTest("tests/" + permission.file + ".test.ts").includes(permission.title))
        throw Error("Missing permission test: " + key);
      (row.contract.permissions ??= []).push({ file: permission.file, title: permission.title });
      if (typeof permission.audit === "string") linked.add(permission.audit);
    }
    for (const event of linked) {
      if (!byEvent.has(event)) throw Error("Unknown audit: " + event);
      byEvent.get(event).push(key);
    }
  }
  return { rows, audits: [...byEvent].map(([event, operations]) => ({ event, operations })) };
}

// Existing entries without a reviewed test are debt, not exemptions. New ones
// must have a test. Removing a linked test must also cause a regression.
export function verifyPending({ rows, audits }, baseline) {
  const pending = {
    operations: rows.filter(row => !row.contract).map(row => row.key),
    events: audits.filter(row => !row.operations.length).map(row => row.event),
  };
  for (const [key, entries] of Object.entries(pending)) {
    const known = new Set(baseline[key]);
    const missing = entries.filter(entry => !known.has(entry));
    if (missing.length) throw Error("Register contract tests for " + missing.join(", "));
    if (known.size !== entries.length || baseline[key].length !== known.size)
      throw Error("Remove obsolete pending entries from " + key);
  }
  return pending;
}

// A passing file alone is insufficient. Check the registered parameter and
// every required mode against the individual Vitest cases, including skips.
export function verifyRuns(report, rows) {
  if (!report.success || report.numFailedTests) throw Error("Incomplete Vitest run");
  const results = file => report.testResults.find(r => r.name.endsWith("/tests/" + file + ".test.ts"))?.assertionResults ?? [];
  const boundaries = results("unit/control-boundaries");
  for (const { key, contract, boundary } of rows) {
    if (boundary) {
      const name = boundary === "scope" ? "MCP scope contract for " + key.slice(4) : "session rule for " + key;
      if (!boundaries.some(t => t.title === name && t.status === "passed")) throw Error("Missing boundary: " + key);
    }
    if (!contract) continue;
    for (const { file, title } of contract.permissions ?? []) {
      const cases = results(file).filter(t => t.title.startsWith(title));
      if (!cases.length || cases.some(t => t.status !== "passed"))
        throw Error("Missing passing permission test: " + key);
    }
    const title = contract.title.replace("%s", contract.parameter ?? "%s");
    const matches = results(contract.file).filter(t => t.title.startsWith(title));
    if (!matches.length || matches.some(t => t.status !== "passed")) throw Error("Missing passing contract: " + key);
    for (const other of contract.also ?? []) {
      const companions = results(contract.alsoFile ?? contract.file).filter(t => t.title.startsWith(other));
      if (companions.length !== 1 || companions[0].status !== "passed") throw Error("Missing passing companion: " + key);
    }
    for (const suffix of contract.variants ?? []) {
      if (matches.filter(t => t.title.endsWith(suffix)).length !== 1)
        throw Error("Missing or ambiguous variant " + suffix + ": " + key);
    }
    for (const mode of contract.modes ?? []) {
      if (!matches.some(t => t.ancestorTitles.includes("evidence: " + mode) || t.title.endsWith("(" + mode + ")")))
        throw Error("Missing " + mode + " case: " + key);
    }
  }
}
