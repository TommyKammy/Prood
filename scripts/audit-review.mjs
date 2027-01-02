// Reconcile the generated inventory with explicit operation links and static test
// references. A literal in a test is a review lead, never execution evidence.
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { inventory, joinContracts } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";
import { indexTest } from "./control-mapping.mjs";

const sites = JSON.parse(execFileSync(process.execPath, ["scripts/audit-inventory.mjs", "--origins"],
  { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
const { audits } = joinContracts(inventory(), contracts);
const links = new Map(audits.map(row => [row.event, row.operations]));
if (sites.length !== links.size || sites.some(row => !links.has(row.event)))
  throw Error("Regenerate audit inventory before review");
const refs = new Map(sites.filter(r => r.purpose === "audit").map(row => [row.event, []]));
for (const file of globSync(["tests/unit/**/*.ts", "tests/contracts/**/*.ts", "tests/e2e/**/*.ts"]).sort()) {
  if (file === "tests/unit/audit-inventory.test.ts") continue; // Inventory metadata is not a producer test.
  indexTest(file, readFileSync(file, "utf8"), refs);
}
const rows = sites.map(row => {
  const operations = links.get(row.event);
  const references = refs.get(row.event) ?? [];
  const review = operations.length ? "linked" : references.some(r => r.kind === "expect") ? "assertionReference" :
    references.length ? "literalReference" : "noReference";
  return { ...row, operations, ...(row.purpose === "audit" ? { review, references } : {}) };
});
const counts = (list, key) => Object.fromEntries(Object.entries(Object.groupBy(list, row => row[key]))
  .map(([k, v]) => [k, v.length]));
const summary = { purposes: counts(rows, "purpose"), audit: counts(rows.filter(r => r.purpose === "audit"), "review") };
console.log(JSON.stringify(process.argv.includes("--json") ? { summary, rows } : summary, null, 2));
if (summary.purposes.unclassified) process.exitCode = 1;
