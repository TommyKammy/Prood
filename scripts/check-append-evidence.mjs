// Confirm that the documented test actually exercised the route on each DB.
// The contract assertions, not these counts, verify IDs and persisted effects.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function casesFor(groups, markdown) {
  const checks = new Set(["追記", "出力", "再評価"]);
  const remaining = new Map(groups.filter(g => checks.has(g.check))
    .flatMap(g => g.routes.map(route => [route, g.check])));
  const cases = [];
  for (const line of markdown.split("\n").filter(l => l.startsWith("| `"))) {
    const [, entry, check, link, count, conflict, description] = line.split("|").map(s => s.trim());
    const route = entry.slice(1, -1);
    const match = /^\[([^\]]+)\]\(\.\.\/(tests\/contracts\/[\w-]+\.test\.ts)\)$/.exec(link);
    if (remaining.get(route) !== check || !match || !/^[1-9]\d*$/.test(count) ||
        !["409", "—"].includes(conflict) || !description) throw Error("Invalid or duplicate case: " + line);
    remaining.delete(route);
    cases.push({ route, check, title: match[1], file: match[2], count: Number(count), conflict: conflict === "409" });
  }
  if (remaining.size) throw Error("Missing cases: " + [...remaining.keys()].join(", "));
  return cases;
}

export function verify(cases, records, db) {
  const missing = [];
  for (const { route, title, file, count, conflict } of cases) {
    const names = new Map();
    for (const [key, status, path, name] of records) {
      if (route !== key || file !== path || !name?.includes(title) || !Number.isInteger(status)) continue;
      if (!names.has(name)) names.set(name, []);
      names.get(name).push(status);
    }
    const [statuses] = names.values();
    if (names.size !== 1 || statuses.filter(s => s >= 200 && s < 300).length < count ||
        (conflict && !statuses.includes(409))) missing.push(route + " " + JSON.stringify([...names.values()]));
  }
  if (missing.length) throw Error(db + " missing or ambiguous evidence:\n" + missing.join("\n"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) throw Error("Pass the Trace directory from a successful mutation-evidence.mjs run");
  const cases = casesFor(JSON.parse(readFileSync("scripts/mutation-review.json", "utf8")),
    readFileSync("docs/mutation-append.md", "utf8"));
  for (const db of ["sqlite", "postgres"]) {
    const records = readdirSync(dir).filter(f => f.startsWith(db + "-") && f.endsWith(".jsonl"))
      .flatMap(f => readFileSync(join(dir, f), "utf8").trim().split("\n").map(line => JSON.parse(line)));
    verify(cases, records, db);
    console.log(db, cases.length, "cases verified");
  }
}
