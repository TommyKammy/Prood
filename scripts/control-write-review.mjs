// Cross-check the fixed 5A population even after entries leave control-pending.
// This is a review index, not evidence that an observed 404 represents denial.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { inventory, joinContracts } from "./assessment-counts.mjs";
import { casesFor, verify } from "./check-append-evidence.mjs";
import { contracts } from "./control-contracts.mjs";
import { caseIndex, classifyRoute } from "./control-mapping.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";
import { scopeWrites } from "../tests/contracts/control-mcp-scope.ts";
import { readObservations } from "./control-traces.mjs";

const read = path => readFileSync(path, "utf8");
export function writeCohort() {
  const groups = JSON.parse(read("scripts/control-5b-cohort.json"));
  const rows = new Map(joinContracts(inventory(), contracts).rows.map(r => [r.key, r]));
  const selected = new Map();
  for (const [baseline, keys] of Object.entries(groups)) {
    if (!/^(same|split)40[34]$/.test(baseline)) throw Error("Invalid cohort: " + baseline);
    for (const key of keys) {
      const row = rows.get(key);
      if (selected.has(key) || !row?.category.endsWith("-write")) throw Error("Invalid write: " + key);
      selected.set(key, { ...row, baseline });
    }
  }
  if (selected.size !== 131) throw Error("Expected 131 writes from #199 5A");
  return selected;
}

// 5B-1/2 also need a successful business call. A scope refusal happens
// before MCP dispatch, so only the SDK assertion can attest to that part.
export function boundaryEvidence(traces, calls, passed) {
  const lookup = new Map(traces.map(r => [r.key, r]));
  const catalog = new Map(contracts.map(([key, file, title]) => [key, { file, title }]));
  const checks = [];
  for (const key of [...sessionWrites, ...scopeWrites.map(name => "MCP " + name),
    "POST /api/webhooks/github/:webhookId", "POST /api/worker/oauth/token",
    ...["wait", "resume", "release"].map(op => "POST /api/worker/v1/tasks/:id/" + op)]) {
    const trace = lookup.get(key);
    const session = sessionWrites.includes(key);
    const mcp = key.startsWith("MCP ");
    const test = session ? { file: "contracts/control-http", title: "requires a session on each of the 50" }
      : catalog.get(mcp ? "MCP create_task_comment" : key);
    const file = "tests/" + test.file + ".test.ts";
    for (const db of ["sqlite", "postgres"]) {
      if (!Object.keys(trace[db]).some(code => /^2[0-9]{2}$/.test(code))) throw Error(db + " missing success: " + key);
      if (mcp) {
        if (passed[db].filter(t => t.file === file && t.title.startsWith(test.title)).length !== 1)
          throw Error(db + " missing SDK assertion: " + key);
      } else {
        const denied = calls[db].filter(([route, status, path, title]) =>
          route === key && status === 401 && path === file && title.split(" > ").at(-1).startsWith(test.title));
        if (denied.length < (session ? 2 : 1)) throw Error(db + " missing HTTP refusal: " + key);
      }
    }
    checks.push({ ...trace, test, evidence: mcp ? "sdkScope" : session ? "session" : "dedicated401" });
  }
  return checks;
}

export function reviewWrites(dir) {
  const selected = writeCohort();
  const reviews = JSON.parse(read("scripts/mutation-review.json"));
  const append = casesFor(reviews, read("docs/mutation-append.md")).filter(c => selected.has(c.route));
  const cases = caseIndex();
  const calls = { sqlite: [], postgres: [] };
  const passed = { sqlite: [], postgres: [] };
  const traces = readObservations(dir, (key, code, db, file, title) => {
    if (selected.has(key)) cases.add(key, code, db, file, title);
    calls[db].push([key, code, file, title]);
  }, undefined, (db, tests) => {
    for (const id of tests) {
      const [file, fullName] = JSON.parse(id);
      passed[db].push({ file, title: fullName.split(" > ").at(-1) });
    }
  });
  const boundaries = boundaryEvidence(traces, calls, passed);
  for (const db of ["sqlite", "postgres"]) verify(append, calls[db], db);
  const entries = [];
  for (const trace of traces) {
    const row = selected.get(trace.key);
    if (!row) continue;
    const { key, baseline, contract } = row;
    const same403 = cases.examples(key, 403);
    const same404 = cases.examples(key, 404);
    const group = classifyRoute(trace);
    const observation = same403.length ? "same403" : same404.length ? "same404" :
      group.startsWith("success403") ? "split403" : group === "success404" ? "split404" : "review";
    const condition = reviews.find(g => g.routes.includes(key)).condition;
    entries.push({ key, baseline, observation, condition, contract, check: row.mutation,
      append: append.find(c => c.route === key), same403, same404, sqlite: trace.sqlite, postgres: trace.postgres });
  }
  if (entries.length !== selected.size) throw Error("Incomplete write inventory");
  const counts = field => Object.fromEntries(Object.entries(Object.groupBy(entries, r => r[field]))
    .map(([key, group]) => [key, group.length]));
  return { summary: { writes: entries.length, additionalBoundaries: boundaries.length, baseline: counts("baseline"), current: counts("observation"),
    conditions: counts("check"), appendChecks: append.length,
    individual: entries.filter(r => r.contract).length,
    changed: entries.filter(r => r.baseline !== r.observation).map(r => r.key) }, entries, boundaries };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir || dir.startsWith("-")) throw Error("Pass a paired trace directory");
  const result = reviewWrites(dir);
  console.log(JSON.stringify(process.argv.includes("--json") ? result : result.summary, null, 2));
  if (result.entries.some(r => r.observation === "review")) process.exitCode = 1;
}
