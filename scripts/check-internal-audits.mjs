// Supplementary evidence only. Never add internal calls to the public operation denominator.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";

const work = "work-items-outbox";
const compound = "stage4-23b-compound-actions";
const checks = [
  ["i1b-change-set-u02", "refuses the entire approved change set after a change to membership",
    ["approval.cancel.denied", "operation.cancel.denied", "approval.operation.execute.denied"]],
  ["i1a-u01-due-change-http", "audits denied command lookup (external)", ["approval.command.read.denied"]],
  ["i1a-u01-due-change-http", "audits denied command lookup (foreign)", ["approval.command.read.denied"]],
  ["p1-01-draflow-conformance", "marks stale operations", ["operation.execute.denied"]],
  [work, "pins both subscribers", ["automation.denied"]],
  [work, "commits automation receipts", ["task.manual", "automation.keep", "automation.skipped",
    "automation.applied", "automation.prepared", "automation.review"]],
  [compound, "executes compound actions", ["automation.http.succeeded"]],
  [compound, "conditionally compensates", ["automation.undo"]],
  [compound, "allocates issue keys for automation", ["automation.http.failed"]],
  ["phase24-automation-visual", "supports move_section", ["automation.notification.sent"]],
];
const file = name => "tests/contracts/" + name + ".test.ts";
const db = process.env.PROOD_TEST_DB;
if (!["sqlite", "postgres"].includes(db)) throw Error("Set PROOD_TEST_DB to sqlite or postgres");
if (db === "postgres" && !process.env.DATABASE_URL) throw Error("Set DATABASE_URL for the test database");
const { rows } = JSON.parse(execFileSync(process.execPath, ["scripts/audit-review.mjs", "--json"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
const internal = new Set();
for (const [name, , events] of checks) {
  for (const event of events) {
    const row = rows.find(r => r.event === event);
    if (row?.purpose !== "audit" || !row.references.some(ref => ref.file === file(name)))
      throw Error("Review internal audit reference: " + event + " in " + name);
    internal.add(event);
  }
}
mkdirSync("coverage", { recursive: true });
const output = "coverage/internal-audits-" + db + ".json";
rmSync(output, { force: true });
const paths = new Set(checks.map(([name]) => file(name)));
const pattern = checks.map(([, title]) => RegExp.escape(title)).join("|");
const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
execFileSync(process.execPath, [vitest, "run", ...paths, "-t", pattern, "--reporter=json",
  "--outputFile=" + output], { stdio: ["ignore", "ignore", "inherit"] });
const report = JSON.parse(readFileSync(output, "utf8"));
if (!report.success || report.numFailedTests) throw Error("Incomplete internal audit run");
for (const [name, title] of checks) {
  const suite = report.testResults.find(r => r.name.endsWith("/" + file(name)));
  const cases = suite?.assertionResults.filter(t => t.title.startsWith(title));
  if (cases?.length !== 1 || cases[0].status !== "passed") throw Error("Missing passing test: " + title);
}
const remaining = rows.filter(r => r.purpose === "audit" && !r.operations.length && !internal.has(r.event));
console.log(JSON.stringify({ db, checks: checks.length, internal: [...internal], remaining: remaining.map(r => ({
  event: r.event, review: r.review, producers: [...new Set(r.sources.filter(s => s.usage === "audit").map(s => s.fn))],
  files: [...new Set(r.references.map(ref => ref.file))],
})) }, null, 2));
