import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { suite, check, inputFor } from "./quality.mjs";

// Read stdout from a single quality run. Refuse partial and duplicate runs.
const mode = process.argv[2] ?? "quality";
const cases = suite(mode);
const rows = [];
for await (const line of createInterface({ input: process.stdin })) {
  if (line.startsWith("failure ")) {
    assert.match(
      line,
      /^failure (0|[1-9]\d*) (42 disconnect|43 timeout|44 rejected:(input|inference|length|envelope|json|summary|content))$/,
    );
    const [, index, , stage] = line.split(" ");
    const row = rows.at(-1);
    assert.ok(row?.error === "unavailable" && row.index === Number(index));
    row.error = stage;
    continue;
  }
  if (!line.trim() || (!rows.length && !line.startsWith("{"))) continue;
  assert.notEqual(rows.at(-1)?.error, "unavailable", "Missing failure detail");
  const row = JSON.parse(line);
  assert.equal(row.mode ?? "quality", mode);
  assert.equal(row.index, rows.length);
  const entry = cases[row.index % cases.length];
  assert.equal(row.name, entry[0]);
  assert.ok(Number.isSafeInteger(row.ms) && row.ms >= 0);
  assert.equal(row.bytes, Buffer.byteLength(JSON.stringify(inputFor(entry))));
  if ("error" in row) {
    assert.equal(row.error, "unavailable");
    assert.ok(!("text" in row || "chars" in row || "match" in row));
  } else {
    assert.equal(typeof row.text, "string");
    assert.match(row.text, /[ぁ-ん]/u);
    assert.doesNotMatch(row.text, /<\/?think>/i);
    assert.equal(row.chars, [...row.text].length);
    assert.ok(row.chars > 0 && row.chars <= 2000);
    assert.equal(row.match, check(row.text, entry));
  }
  rows.push(row);
}
assert.equal(rows.length, 3 * cases.length);
assert.ok(rows.every((row) => row.error !== "unavailable"));
const times = rows.map((row) => row.ms).sort((a, b) => a - b);
console.log(
  JSON.stringify({
    total: rows.length,
    accepted: rows.filter((r) => !r.error).length,
    matched: rows.filter((r) => r.match).length,
    medianMs: (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    maxMs: times.at(-1),
  }),
);
for (const [name] of cases) {
  const samples = rows.filter((r) => r.name === name);
  const drafts = samples.map((r) => r.text ?? r.error);
  console.log(
    JSON.stringify({
      name,
      ms: samples.map((r) => r.ms),
      matched: samples.map((r) => r.match ?? null),
      chars: samples.map((r) => r.chars ?? null),
      drafts: [...new Set(drafts)],
      variant: drafts.map((text) => [...new Set(drafts)].indexOf(text) + 1),
    }),
  );
}
