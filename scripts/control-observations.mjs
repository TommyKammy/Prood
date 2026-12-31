// Import only completed Vitest reports. Route observations include setup calls;
// they are never evidence of a specific authorization or side-effect assertion.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { inventory } from "./assessment-counts.mjs";
const dir = process.argv[2];
if (!dir) throw Error("Pass the directory of paired Vitest JSON reports and traces");
const rows = inventory().rows.map(({ key }) => ({ key, sqlite: {}, postgres: {} }));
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
    for (const line of readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean)) {
      const [key, code, file, title] = JSON.parse(line);
      const row = lookup.get(key);
      if (!row || !passed.has(JSON.stringify([file, title]))) continue;
      if (!Number.isInteger(code) || code < 100 || code >= 600) continue;
      row[db][code] ??= { file, title };
      observed++;
    }
  }
  if (!observed) throw Error("No matching observations: " + db);
}
const both = predicate => rows.filter(row =>
  [row.sqlite, row.postgres].every(db => Object.keys(db).some(code => predicate(Number(code))))).length;
const summary = { any: both(() => true), success: both(code => code >= 200 && code < 300),
  refusal: both(code => code === 401 || code === 403) };
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows } : summary, null, 2));
