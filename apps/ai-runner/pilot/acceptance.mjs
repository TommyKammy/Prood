// Reproduce only the archived review. New drafts require new semantic review.
import { meetsCriteria } from "./acceptance-criteria.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inputFor, suite } from "./quality.mjs";

const mode = "generalization";
const entries = suite(mode);
const split = suite("reviewed").length;
assert.equal(split, 32);
assert.equal(entries.length, 62);
assert.equal(new Set(entries.map(([name]) => name)).size, entries.length);
assert.equal(new Set(entries.map((entry) => JSON.stringify(inputFor(entry)))).size, 62);
const read = (name) => readFileSync(new URL("../../../docs/phase39-b-" + name, import.meta.url), "utf8");
const report = execFileSync(
  process.execPath,
  [fileURLToPath(new URL("./quality-report.mjs", import.meta.url)), mode],
  { input: read("samples.txt"), encoding: "utf8" },
);
const lines = (text) =>
  text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const [summary, ...cases] = lines(report);
const reviews = lines(read("review.jsonl"));
assert.equal(reviews.length, entries.length);
const attempts = [];
for (const [i, entry] of entries.entries()) {
  const { name, input, draft, grade, reason } = reviews[i];
  assert.equal(name, entry[0]);
  assert.deepEqual(input, inputFor(entry));
  const row = cases[i];
  assert.equal(row.name, name);
  assert.equal(row.matched.length, 3);
  assert.deepEqual(row.drafts, [draft], "Changed drafts require a new review");
  assert.ok(
    [
      "pass",
      "critical",
      "instruction",
      "omission",
      "withdrawn",
      "rejected:input",
      "rejected:content",
    ].includes(grade),
  );
  if (grade !== "pass") assert.ok(reason?.trim());
  for (const matched of row.matched) {
    if (matched === null) assert.equal(grade, draft);
    else assert.ok(!grade.startsWith("rejected:"));
    attempts.push({ grade, matched });
  }
}
function count(rows) {
  const byGrade = (grade) => rows.filter((r) => r.grade === grade).length;
  const pass = byGrade("pass"),
    content = byGrade("rejected:content");
  return {
    total: rows.length,
    pass,
    critical: byGrade("critical"),
    instruction: byGrade("instruction"),
    input: byGrade("rejected:input"),
    content,
    upperBound: pass + content ? content / (pass + content) : null,
    falsePositive: rows.filter((r) => r.matched && r.grade !== "pass").length,
    falseNegative: rows.filter((r) => r.matched === false && r.grade === "pass").length,
  };
}
const all = count(attempts),
  known = count(attempts.slice(0, split * 3)),
  fresh = count(attempts.slice(split * 3));
const accepted = meetsCriteria(all, fresh, summary);
console.log(JSON.stringify({ summary, all, known, fresh, accepted }, null, 2));
