// Only read passed Vitest cases. Observations can include setup calls.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { attributeObservations } from "./control-results.mjs";
import { inventory } from "./assessment-counts.mjs";

export function passedCases(suites) {
  const passed = new Set();
  const ambiguous = new Set();
  for (const suite of suites) {
    for (const test of suite.assertionResults) {
      const id = JSON.stringify([relative(process.cwd(), suite.name),
        [...test.ancestorTitles, test.title].join(" > ")]);
      if (test.status !== "passed" || passed.has(id)) ambiguous.add(id);
      else passed.add(id);
    }
  }
  for (const id of ambiguous) passed.delete(id);
  return passed;
}

function readReport(dir, db) {
  return JSON.parse(readFileSync(join(dir, db + ".json"), "utf8"));
}

function completed(report) {
  return report.success && report.numFailedTests === 0 && report.numPassedTests > 0;
}

// Optional for local mapping only. Never merge traces of a failed file with
// its retry, including cases that passed on the first attempt.
export function retrySuites(first, retry) {
  const failed = first.testResults.filter(t => t.status === "failed");
  const failures = failed.flatMap(t => t.assertionResults.filter(a => a.status === "failed"));
  if (!completed(retry) || !failures.length || failures.length !== first.numFailedTests ||
      failed.length !== retry.testResults.length) throw Error("Incomplete retry");
  function cases(suite) {
    return suite.assertionResults.map(t => JSON.stringify([t.ancestorTitles, t.title,
      ["passed", "failed"].includes(t.status) ? "required" : t.status])).sort();
  }
  for (const suite of failed) {
    const rerun = retry.testResults.filter(t => t.name === suite.name);
    if (rerun.length !== 1 || rerun[0].status !== "passed" ||
        rerun[0].assertionResults.some(a => a.status === "failed") ||
        JSON.stringify(cases(suite)) !== JSON.stringify(cases(rerun[0]))) {
      throw Error("Retry case mismatch: " + suite.name);
    }
  }
  return [first.testResults.filter(t => t.status === "passed"), retry.testResults];
}

export function readObservations(dir, onCall, postgresRetry, onPassed) {
  const rows = inventory().rows.map(({ key, category }) => ({ key, category, sqlite: {}, postgres: {} }));
  const lookup = new Map(rows.map(row => [row.key, row]));
  for (const db of ["sqlite", "postgres"]) {
    const report = readReport(dir, db);
    const retry = db === "postgres" && postgresRetry;
    if (!retry && !completed(report)) throw Error("Incomplete run: " + db);
    const suites = retry ? retrySuites(report, readReport(retry, db)) : [report.testResults];
    for (const [index, subset] of suites.entries()) {
      const root = index ? retry : dir;
      const passed = passedCases(subset);
      onPassed?.(db, passed);
      let observed = 0;
      for (const name of readdirSync(root).filter(n => new RegExp("^" + db + "-[0-9]+\\.jsonl$").test(n)).sort()) {
        const records = readFileSync(join(root, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
        observed += attributeObservations(records, passed, lookup, db, onCall);
      }
      if (!observed) throw Error("No matching observations: " + db);
    }
  }
  return rows;
}
