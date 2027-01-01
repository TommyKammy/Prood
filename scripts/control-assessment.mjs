import { assessAudits } from "./internal-audits.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pairedResults } from "./control-results.mjs";
import { auditBreakdown, inventory, joinContracts, verifyPending } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";

const { rows, audits } = joinContracts(inventory(), contracts);
const pending = verifyPending({ rows, audits }, JSON.parse(readFileSync("scripts/control-pending.json", "utf8")));
// Compare against the target branch as well as the checked-in list. A PR
// cannot silently move an existing contract or a new operation into the backlog.
const base = process.env.CONTROL_BASE_SHA;
if (base && !/^0+$/.test(base)) {
  if (!/^[0-9a-f]{40}$/.test(base)) throw Error("Invalid base revision");
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  const file = "scripts/control-pending.json";
  // The initial rollout has no previous inventory.
  if (git("ls-tree", "--name-only", base, "--", file).trim()) {
    const previous = JSON.parse(git("show", base + ":" + file));
    for (const key of ["operations", "events"]) {
      const prior = new Set(previous[key]);
      const added = pending[key].filter(entry => !prior.has(entry));
      if (added.length) throw Error("New pending " + key + ": " + added.join(", "));
    }
  }
}
const categories = Object.fromEntries(Object.entries(Object.groupBy(rows, row => row.category)).map(([k, v]) => [k, v.length]));
const { sites, counts } = JSON.parse(execFileSync(process.execPath, ["scripts/control-inventory.mjs", "--json"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
const summary = {
  operations: rows.length, categories,
  sessionRules: rows.filter(r => r.boundary === "session").length,
  scopeRules: rows.filter(r => r.boundary === "scope").length,
  auditEntries: audits.length, auditBreakdown: auditBreakdown(audits), candidates: counts,
  pendingOperations: pending.operations.length, pendingEvents: pending.events.length,
};
const origins = JSON.parse(execFileSync(process.execPath, ["scripts/audit-inventory.mjs", "--origins"],
  { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
summary.auditReview = assessAudits(audits, origins);
if (process.argv.includes("--paired")) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const reports = Object.fromEntries(["sqlite", "postgres"].map(db =>
    [db, JSON.parse(readFileSync("coverage/controls-" + db + "/assessment.json", "utf8"))]));
  summary.runs = pairedResults(reports, revision, rows.filter(r => r.contract).map(r => r.key));
  execFileSync(process.execPath, ["scripts/audit-inventory.mjs", "--check"], { stdio: "inherit" });
  summary.auditReview = assessAudits(audits, origins, reports);
  summary.disposition = pending.operations.length || summary.auditReview.unlinked.length ? "incomplete" : "needs-review";
}
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows, audits, sites } : summary, null, 2));
