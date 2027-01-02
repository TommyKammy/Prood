import { globSync, readFileSync } from "node:fs";
import { inventory, joinContracts, verifyPending } from "./assessment-counts.mjs";
import { contracts, phase5L } from "./control-contracts.mjs";
import { caseIndex, indexTest, mapping, routePaths } from "./control-mapping.mjs";
import { linkedCalls, reviewQueue } from "./control-review-queue.mjs";
import { readObservations } from "./control-traces.mjs";

const dir = process.argv[2];
if (!dir || dir.startsWith("-")) throw Error("Pass a fresh paired trace directory");
const joined = joinContracts(inventory(), contracts);
const pending = verifyPending(joined, JSON.parse(readFileSync("scripts/control-pending.json", "utf8")));
const cohort = process.argv.includes("--5l") ? new Set(phase5L.map(([key]) => key)) : undefined;
const rows = cohort ? joined.rows.filter(row => cohort.has(row.key)).map(row => ({ ...row, contract: undefined })) : joined.rows;
if (cohort && rows.length !== 192) throw Error("Incomplete 5L cohort");
const paths = routePaths(rows);
const references = new Map([...pending.events, ...(cohort ? [...cohort] : pending.operations).filter(key => key.startsWith("CLI ") || key.startsWith("GET "))]
  .map(key => [key, []]));
for (const file of globSync(["tests/unit/**/*.ts", "tests/contracts/**/*.ts", "tests/e2e/**/*.ts"]).sort()) {
  indexTest(file, readFileSync(file, "utf8"), references, paths);
}
const retry = process.argv.find(arg => arg.startsWith("--postgres-retry="))?.split("=").slice(1).join("=");
const cases = caseIndex();
const linked = linkedCalls(cohort ? phase5L : []);
const calls = { sqlite: [], postgres: [] };
const passed = { sqlite: [], postgres: [] };
const traces = readObservations(dir, (...args) => {
  cases.add(...args);
  if (!cohort) return;
  linked.add(...args);
  const [key, code, db, file, title] = args;
  calls[db].push([key, code, file, title]);
}, retry, (db, tests) => {
  if (!cohort) return;
  for (const id of tests) {
    const [file, title] = JSON.parse(id);
    passed[db].push({ file, title: title.split(" > ").at(-1) });
  }
});
const result = mapping(rows, joined.audits, traces, references);
if (cohort) {
  result.linked = linked.results();
  result.summary.missingPairedSuccess = result.linked.filter(row => !row.success).map(row => row.key);
  const { boundaryEvidence } = await import("./control-write-review.mjs");
  const checks = new Map(boundaryEvidence(traces, calls, passed).map(check => [check.key, check.evidence]));
  const categories = new Map(rows.map(row => [row.key, row.category]));
  result.summary.missingWriteRefusal = [];
  for (const row of result.linked) {
    const category = categories.get(row.key);
    if (!category.endsWith("-write")) continue;
    if (category === "mcp-write" && checks.get(row.key) === "sdkScope") row.refusal = "sdkScope";
    else if (row.common.includes(403) || row.common.includes(404)) row.refusal = "paired403or404";
    else if (checks.get(row.key) === "session" && row.common.includes(401)) row.refusal = "session";
    else result.summary.missingWriteRefusal.push(row.key);
  }
  if (result.summary.missingPairedSuccess.length || result.summary.missingWriteRefusal.length) process.exitCode = 1;
}
result.summary.postgresRetry = Boolean(retry);
for (const status of [403, 404]) {
  const summary = {};
  for (const row of result.operations) {
    const examples = cases.examples(row.key, status);
    if (!examples.length) continue;
    row["sameCase" + status] = examples;
    summary[row.category] = (summary[row.category] ?? 0) + 1;
  }
  result.summary["sameCase" + status] = summary;
}
if (process.argv.includes("--queue")) {
  result.queue = reviewQueue(result.operations);
  for (const field of ["area", "next"]) {
    result.summary[field] = Object.fromEntries(Object.entries(Object.groupBy(result.queue, row => row[field]))
      .map(([key, entries]) => [key, entries.length]));
  }
}
console.log(JSON.stringify(process.argv.includes("--json") ? result : result.summary, null, 2));
