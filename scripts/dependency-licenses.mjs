import parse from "spdx-expression-parse";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const permitted = new Set(["MIT", "MIT-0", "Apache-2.0", "0BSD", "BSD-2-Clause", "BSD-3-Clause", "ISC"]);
const text = value => typeof value === "string" && value.trim().length > 0;

// Evaluate both branches so an allowed alternative cannot mask unsupported syntax.
function permittedExpression(node) {
  if (node.conjunction) {
    const left = permittedExpression(node.left);
    const right = permittedExpression(node.right);
    if (node.conjunction === "and") return left && right;
    if (node.conjunction === "or") return left || right;
    throw new Error("Unsupported operator");
  }
  if (node.exception || node.plus || !text(node.license) || /^(DocumentRef|LicenseRef)-/.test(node.license)) {
    throw new Error("Unsupported license term");
  }
  return permitted.has(node.license);
}

export function checkLicenses({ packages, counts }, exceptions) {
  if (!Array.isArray(packages) || !Array.isArray(exceptions)) throw new Error("Expected inventory and exception lists");
  const approvals = new Map();
  for (const item of exceptions) {
    if (!text(item?.id) || !text(item.license) || !text(item.reason) ||
        item.approvedBy !== "PO" || approvals.has(item.id)) throw new Error("Invalid or duplicate license exception");
    approvals.set(item.id, item.license);
  }

  const ids = new Set();
  const problems = [];
  const totals = { all: 0, prod: 0, web: 0, runtime: 0, shipped: 0 };
  for (const row of packages) {
    if (!text(row?.id) || ids.has(row.id)) throw new Error("Missing or duplicate package ID");
    ids.add(row.id);
    for (const scope of ["all", "prod", "web", "runtime"]) {
      if (typeof row[scope] !== "boolean") throw new Error("Invalid scope for " + row.id);
      if (row[scope]) totals[scope]++;
    }
    if (!row.runtime && !row.web) continue;
    totals.shipped++;
    if (!row.all || !text(row.license)) {
      problems.push(row.id + " missing license or inventory entry");
      continue;
    }
    try {
      if (permittedExpression(parse(row.license.trim()))) continue;
    } catch {
      problems.push(row.id + " unsupported license expression");
      continue;
    }
    if (approvals.get(row.id) === row.license) approvals.delete(row.id);
    else problems.push(row.id + " requires approval for " + row.license);
  }
  for (const [scope, total] of Object.entries(totals)) {
    if (!total || total !== counts?.[scope]) throw new Error("Empty or inconsistent license inventory: " + scope);
  }
  for (const id of approvals.keys()) problems.push(id + " unused license exception");
  if (problems.length) throw new Error(problems.join("\n"));
  return { shipped: totals.shipped, exceptions: exceptions.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = path => JSON.parse(readFileSync(path, "utf8"));
  console.log("C-11c", checkLicenses(read(process.argv[2]), read("docs/license-exceptions.json")));
}
