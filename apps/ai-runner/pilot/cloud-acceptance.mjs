// Only the reviewed synthetic runs can be scored. Never assume a new draft is correct.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { reviewRisk } from "./cloud-draft.mjs";
import { meetsCriteria } from "./acceptance-criteria.mjs";
import { comparisonMode, fixtures, models } from "./cloud-comparison.mjs";

const revision = process.argv[2] ?? "c3";
assert.ok(["c3", "c3a", "c3b", "c4"].includes(revision));
const read = (name) =>
  readFileSync(new URL("../../../docs/phase39-" + revision + "-" + name, import.meta.url), "utf8");
const reviews = JSON.parse(read("review.json"));
const cases = fixtures(revision);
for (const [provider, model] of Object.entries(models)) {
  const input = read(provider + ".txt");
  const review = reviews[provider];
  assert.equal(
    createHash("sha256").update(input).digest("hex"),
    review.sha256,
    "New samples require review",
  );
  const output = execFileSync(
    process.execPath,
    [fileURLToPath(new URL("./quality-report.mjs", import.meta.url)), comparisonMode(revision)],
    { input, encoding: "utf8" },
  );
  const summary = JSON.parse(output.split("\n")[0]);
  const grades = new Map();
  for (const { indices, reason, grade } of review.exceptions) {
    assert.ok(reason.trim());
    assert.ok(
      ["critical", "instruction", "omission", "unsupported", "editorial", "withdrawn"].includes(
        grade,
      ),
    );
    for (const i of indices) {
      assert.ok(Number.isInteger(i) && i >= 0 && i < 3 * cases.length && !grades.has(i));
      grades.set(i, grade);
    }
  }
  for (const i of review.passed) {
    assert.ok(Number.isInteger(i) && i >= 0 && i < 3 * cases.length && !grades.has(i));
    grades.set(i, "pass");
  }
  const lines = input.trim().split("\n");
  const attempts = [];
  const retrospective = { flagged: 0, critical: 0, passed: 0 };
  for (let j = 0; j < lines.length; j++) {
    const row = JSON.parse(lines[j]);
    assert.equal(row.revision, revision === "c3" ? undefined : revision);
    assert.equal(row.provider, provider);
    assert.equal(row.model, model);
    const i = row.index;
    const stage = row.error ? lines[++j].split("rejected:")[1] : null;
    if (stage) {
      assert.ok(["input", "summary", "content"].includes(stage));
      assert.ok(!grades.has(i));
      if (stage === "input") assert.equal(row.costMicros, undefined);
    } else {
      if (revision === "c3a" && reviewRisk(row.text, cases[i % cases.length].source)) {
        retrospective.flagged++;
        if (grades.get(i) === "critical") retrospective.critical++;
        if (grades.get(i) === "pass") retrospective.passed++;
      }
      assert.ok(grades.has(i), "Missing manual grade for " + provider + " " + i);
    }
    assert.equal(stage === "input", !cases[i % cases.length].source);
    if (stage !== "input") assert.ok(Number.isSafeInteger(row.costMicros) && row.costMicros >= 0);
    attempts.push({
      grade: stage ?? grades.get(i),
      fresh: revision === "c4" || revision === "c3b" || i % cases.length >= 32,
      cost: row.costMicros ?? 0,
      ms: row.ms,
    });
  }
  function counts(group) {
    const count = (g) => group.filter((a) => a.grade === g).length;
    const pass = count("pass"),
      content = count("content");
    return {
      total: group.length,
      pass,
      critical: count("critical"),
      instruction: count("instruction"),
      omission: count("omission"),
      unsupported: count("unsupported"),
      editorial: count("editorial"),
      withdrawn: count("withdrawn"),
      input: count("input"),
      format: count("summary"),
      content,
      upperBound: pass + content ? content / (pass + content) : null,
    };
  }
  const all = counts(attempts),
    fresh = counts(attempts.filter((a) => a.fresh));
  const sent = attempts.filter((a) => a.grade !== "input");
  console.log(
    JSON.stringify({
      provider,
      model,
      summary,
      all,
      fresh,
      sent: sent.length,
      sentP95: sent.map((a) => a.ms).sort((a, b) => a - b)[Math.ceil(sent.length * 0.95) - 1],
      costMicros: sent.reduce((n, a) => n + a.cost, 0),
      ...(revision === "c3a" && { retrospective }),
      accepted: meetsCriteria(all, fresh, summary),
    }),
  );
}
