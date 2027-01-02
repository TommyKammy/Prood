// Supplementary evidence only. Never add internal calls to the public operation denominator.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";

import { checks, file, verifyInternal } from "./internal-audits.mjs";
const db = process.env.PROOD_TEST_DB;
if (!["sqlite", "postgres"].includes(db)) throw Error("Set PROOD_TEST_DB to sqlite or postgres");
if (db === "postgres" && !process.env.DATABASE_URL) throw Error("Set DATABASE_URL for the test database");
const { rows } = JSON.parse(execFileSync(process.execPath, ["scripts/audit-review.mjs", "--json"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
mkdirSync("coverage", { recursive: true });
const output = "coverage/internal-audits-" + db + ".json";
rmSync(output, { force: true });
const paths = new Set(checks.map(([name]) => file(name)));
const pattern = checks.map(([, title]) => RegExp.escape(title)).join("|");
const vitest = createRequire(import.meta.url).resolve("vitest/vitest.mjs");
execFileSync(process.execPath, [vitest, "run", ...paths, "-t", pattern, "--reporter=json",
  "--outputFile=" + output], { stdio: ["ignore", "ignore", "inherit"] });
const report = JSON.parse(readFileSync(output, "utf8"));
const internal = new Set(verifyInternal(report, rows));
const remaining = rows.filter(r => r.purpose === "audit" && !r.operations.length && !internal.has(r.event));
console.log(JSON.stringify({ db, checks: checks.length, internal: [...internal], remaining: remaining.map(r => ({
  event: r.event, review: r.review, producers: [...new Set(r.sources.filter(s => s.usage === "audit").map(s => s.fn))],
  files: [...new Set(r.references.map(ref => ref.file))],
})) }, null, 2));
