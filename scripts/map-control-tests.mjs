import { globSync, readFileSync } from "node:fs";
import { inventory, joinContracts, verifyPending } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";
import { caseIndex, indexTest, mapping, routePaths } from "./control-mapping.mjs";
import { readObservations } from "./control-traces.mjs";

const dir = process.argv[2];
if (!dir || dir.startsWith("-")) throw Error("Pass a fresh paired trace directory");
const joined = joinContracts(inventory(), contracts);
const pending = verifyPending(joined, JSON.parse(readFileSync("scripts/control-pending.json", "utf8")));
const paths = routePaths(joined.rows);
const references = new Map([...pending.events, ...pending.operations.filter(key => key.startsWith("CLI ") || key.startsWith("GET "))]
  .map(key => [key, []]));
for (const file of globSync(["tests/unit/**/*.ts", "tests/contracts/**/*.ts", "tests/e2e/**/*.ts"]).sort()) {
  indexTest(file, readFileSync(file, "utf8"), references, paths);
}
const retry = process.argv.find(arg => arg.startsWith("--postgres-retry="))?.split("=").slice(1).join("=");
const cases = caseIndex();
const result = mapping(joined.rows, joined.audits, readObservations(dir, cases.add, retry), references);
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
console.log(JSON.stringify(process.argv.includes("--json") ? result : result.summary, null, 2));
