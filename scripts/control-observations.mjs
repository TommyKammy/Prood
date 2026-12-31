// Import only completed Vitest reports. Route observations include setup calls;
// they are never evidence of a specific authorization or side-effect assertion.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { attributeObservations, compareObservations } from "./control-results.mjs";
import { inventory } from "./assessment-counts.mjs";
const dir = process.argv[2];
if (!dir) throw Error("Pass the directory of paired Vitest JSON reports and traces");
const rows = inventory().rows.map(({ key, category }) => ({ key, category, sqlite: {}, postgres: {} }));
const lookup = new Map(rows.map(row => [row.key, row]));
for (const db of ["sqlite", "postgres"]) {
  const report = JSON.parse(readFileSync(join(dir, db + ".json"), "utf8"));
  if (!report.success || report.numFailedTests || !report.numPassedTests) throw Error("Incomplete run: " + db);
  const passed = new Set();
  for (const suite of report.testResults) {
    for (const test of suite.assertionResults) {
      if (test.status === "passed") passed.add(JSON.stringify([relative(process.cwd(), suite.name),
        [...test.ancestorTitles, test.title].join(" > ")]));
    }
  }
  let observed = 0;
  for (const name of readdirSync(dir).filter(n => new RegExp("^" + db + "-[0-9]+\\.jsonl$").test(n)).sort()) {
    const records = readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    observed += attributeObservations(records, passed, lookup, db);
  }
  if (!observed) throw Error("No matching observations: " + db);
}
const summary = compareObservations(rows);
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows } : summary, null, 2));
