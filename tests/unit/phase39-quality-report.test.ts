import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// No Docker, provider or model is needed to exercise the reporting contract.
const names = [
  "基本",
  "日時変更",
  "会場変更",
  "中止",
  "延期",
  "情報不足",
  "矛盾",
  "長文要約",
  "差し戻し",
  "引用文",
];
const bytes = [109, 171, 168, 169, 157, 133, 205, 2855, 249, 268];
const rows = Array.from({ length: 30 }, (_, index) =>
  JSON.stringify({
    index,
    name: names[index % 10],
    bytes: bytes[index % 10],
    ms: index + 1,
    text: "てすと",
    chars: 3,
    match: false,
  }),
);
function report(lines: string[], mode = "quality") {
  return spawnSync(process.execPath, ["apps/ai-runner/pilot/quality-report.mjs", mode], {
    input: lines.join("\n"),
    encoding: "utf8",
  });
}

it("39-A counts rejected generations and keeps their elapsed times", () => {
  const lines = [...rows];
  lines[2] = JSON.stringify({ index: 2, name: names[2], bytes: bytes[2], ms: 3, error: "unavailable" });
  expect(report(lines).status).not.toBe(0);
  lines.splice(3, 0, "failure 2 44 rejected:length");
  lines[0] = JSON.stringify({
    index: 0,
    name: names[0],
    bytes: bytes[0],
    ms: 1,
    text: "水曜に図書室",
    chars: 6,
    match: true,
  });
  const result = report(lines);
  expect(result.status).toBe(0);
  const [summary] = result.stdout.split("\n");
  expect(JSON.parse(summary!)).toEqual({
    total: 30,
    accepted: 29,
    matched: 1,
    medianMs: 15.5,
    p95Ms: 29,
    maxMs: 30,
  });
});

it("39-A rejects missing, repeated and misclassified records", () => {
  expect(report(rows.slice(0, -1)).status).not.toBe(0);
  expect(report([rows[0]!, ...rows]).status).not.toBe(0);
  expect(report([rows[0]!.replace("false", "true"), ...rows.slice(1)]).status).not.toBe(0);
});

it("39-A rejects inconsistent failure records, including a missing rejection stage", () => {
  const failure = { index: 0, name: names[0], bytes: bytes[0], ms: 1, error: "unavailable" };
  for (const detail of [
    "failure 0 44",
    "failure 0 44 rejected:other",
    "failure 0 43 disconnect",
    "failure 1 42 disconnect",
  ]) {
    expect(report([JSON.stringify(failure), detail, ...rows.slice(1)]).status).toBe(1);
  }
  expect(
    report([JSON.stringify({ ...failure, match: true }), "failure 0 43 timeout", ...rows.slice(1)]).status,
  ).toBe(1);
  expect(report([rows[0]!.replace('"bytes":109', '"bytes":110'), ...rows.slice(1)]).status).toBe(1);
  for (const detail of ["failure 0 42 disconnect", "failure 0 43 timeout"]) {
    const output = report([JSON.stringify(failure), detail, ...rows.slice(1)]);
    expect(output.status).toBe(0);
    expect(JSON.parse(output.stdout.split("\n")[0]!).accepted).toBe(29);
  }
});

it("39-A reproduces the published baseline independently of the current model", () => {
  const samples = readFileSync("docs/phase39-a-samples.jsonl", "utf8").trim().split("\n");
  const result = report(samples);
  expect(result.status).toBe(0);
  const [summary, ...details] = result.stdout.trim().split("\n");
  expect(JSON.parse(summary!)).toEqual({
    total: 30,
    accepted: 30,
    matched: 24,
    medianMs: 2080,
    p95Ms: 3878,
    maxMs: 14355,
  });
  expect(details).toHaveLength(10);
  const document = readFileSync("docs/phase39-a-quality.md", "utf8");
  for (const line of details) {
    const item = JSON.parse(line);
    const row = document.split("\n").find((s) => s.startsWith("| " + item.name + " |"));
    expect(row).toContain("| " + item.matched.filter(Boolean).length + "/3 |");
    expect(row).toContain("| " + item.ms.join(" | ") + " |");
    for (const draft of item.drafts) expect(document).toContain(draft);
  }
});

it("39-A2 verifies both published runs and rejects mixed variants", () => {
  for (const [mode, total, matched] of [
    ["baseline", 18, 15],
    ["compare", 48, 45],
  ] as const) {
    const lines = readFileSync(`docs/phase39-a2-${mode}.jsonl`, "utf8").trim().split("\n");
    const result = report(lines, mode);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.split("\n")[0]!)).toMatchObject({ total, accepted: total, matched });
    lines[0] = lines[0]!.replace(mode, "quality");
    expect(report(lines, mode).status).not.toBe(0);
  }
});

it("39-A3 records preprocessing separately from generation for all ten probes", () => {
  const run = spawnSync(process.execPath, ["apps/ai-runner/pilot/quality-source.mjs"], { encoding: "utf8" });
  expect(run.status).toBe(0);
  const records = run.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records).toHaveLength(10);
  expect(new Set(records.map((row) => row.name)).size).toBe(10);
  for (const name of ["承認した料金", "維持された時刻", "採用した引用", "名称内の旧案"]) {
    expect(records).toContainEqual({ name, missing: [], retained: [] });
  }
  const snapshot = readFileSync("docs/phase39-a3-source.jsonl", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records).toEqual(snapshot);
  expect(snapshot.find((row) => row.name === "部分撤回").missing).toHaveLength(1);
  expect(snapshot.find((row) => row.name === "新しい見出し").rejected).toBe("Unclear end of old draft");
});

it("39-A3 keeps rejected inputs in the denominator and checks their paired failure lines", () => {
  const lines = readFileSync("docs/phase39-a3-samples.txt", "utf8").trim().split("\n");
  const result = report(lines, "holdout");
  expect(result.status).toBe(0);
  const [summary, ...details] = result.stdout.trim().split("\n");
  expect(JSON.parse(summary!)).toEqual({
    total: 30,
    accepted: 27,
    matched: 18,
    medianMs: 2368.5,
    p95Ms: 3915,
    maxMs: 4028,
  });
  expect(details).toHaveLength(10);
  expect(JSON.parse(details[8]!)).toMatchObject({
    name: "新しい見出し",
    drafts: ["rejected:input"],
    matched: [null, null, null],
  });
  expect(
    report(
      lines.filter((line) => !line.startsWith("failure 8 ")),
      "holdout",
    ).status,
  ).not.toBe(0);
  expect(report(lines, "compare").status).not.toBe(0);
});

// These verdicts apply only to the reviewed drafts. Never infer a verdict from the case name alone.
it("39-A3 reproduces the content review and the six false positives from the archived run", () => {
  const samples = readFileSync("docs/phase39-a3-samples.txt", "utf8").trim().split("\n");
  const result = report(samples, "holdout");
  expect(result.status).toBe(0);
  const details = result.stdout
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line));
  const reviewed = readFileSync("docs/phase39-a3-review.jsonl", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(reviewed).toHaveLength(details.length);
  let passed = 0;
  let falsePositives = 0;
  for (const [i, row] of details.entries()) {
    const verdict = reviewed[i];
    expect(row.name).toBe(verdict.name);
    expect(row.drafts).toEqual(verdict.drafts);
    expect(row.variant).toEqual(verdict.variant);
    expect(verdict.pass).toHaveLength(row.drafts.length);
    for (const [j, variant] of row.variant.entries()) {
      const pass = verdict.pass[variant - 1];
      expect(typeof pass).toBe("boolean");
      if (pass) passed++;
      else if (row.matched[j]) falsePositives++;
    }
  }
  expect(passed).toBe(12);
  expect(falsePositives).toBe(6);
});

it("39-A4 records content rejections separately without counting them as returned drafts", () => {
  const samples = readFileSync("docs/phase39-a4-reviewed.txt", "utf8").trim().split("\n");
  const original = report(samples, "reviewed");
  expect(original.status).toBe(0);
  expect(JSON.parse(original.stdout.split("\n")[0]!)).toMatchObject({ total: 96, accepted: 96, matched: 90 });
  const { text, chars, match, ...row } = JSON.parse(samples[0]!);
  samples.splice(0, 1, JSON.stringify({ ...row, error: "unavailable" }), "failure 0 44 rejected:content");
  const result = report(samples, "reviewed");
  expect(result.status).toBe(0);
  const [summary, first] = result.stdout.split("\n");
  expect(JSON.parse(summary!)).toMatchObject({ total: 96, accepted: 95, matched: 89 });
  expect(JSON.parse(first!).drafts[0]).toBe("rejected:content");
  samples[0] = JSON.stringify({ ...row, error: "unavailable", text, chars, match });
  expect(report(samples, "reviewed").status).not.toBe(0);
  const followup = readFileSync("docs/phase39-a4-followup.txt", "utf8").trim().split("\n");
  expect(report(followup, "followup").status).toBe(0);
  expect(report(followup, "reviewed").status).not.toBe(0);
});

it("39-B2 covers all 62 fixed inputs three times and keeps every rejection", () => {
  const samples = readFileSync("docs/phase39-b-samples.txt", "utf8").trim().split("\n");
  const run = report(samples, "generalization");
  expect(run.status).toBe(0);
  const [first, ...rest] = run.stdout.trim().split("\n");
  expect(rest).toHaveLength(62);
  const details = rest.map((line) => JSON.parse(line));
  expect(new Set(details.map((d) => d.name)).size).toBe(62);
  const summary = JSON.parse(first!);
  expect(summary.total).toBe(186);
  expect(summary.accepted + samples.filter((s) => s.startsWith("failure ")).length).toBe(186);
  expect(summary.p95Ms).toBe(details.flatMap((d) => d.ms).sort((a, b) => a - b)[176]);
  expect(report(samples.slice(0, -1), "generalization").status).not.toBe(0);
  expect(report(samples, "reviewed").status).not.toBe(0);
});

it("39-B3 reproduces the frozen review and distinguishes unknown rejection quality from incorrect drafts", () => {
  const result = spawnSync(process.execPath, ["apps/ai-runner/pilot/acceptance.mjs"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  const review = JSON.parse(result.stdout);
  expect(review).toMatchObject({
    accepted: false,
    summary: { total: 186, accepted: 180, matched: 165, p95Ms: 3653 },
    known: { total: 96, pass: 96 },
    fresh: { total: 90, pass: 63, critical: 12, upperBound: 3 / 66 },
    all: {
      pass: 159,
      critical: 12,
      instruction: 0,
      input: 3,
      content: 3,
      upperBound: 3 / 162,
      falsePositive: 9,
      falseNegative: 3,
    },
  });
});

it("39-B acceptance requires every gate independently, including the new cohort", () => {
  const run = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import {meetsCriteria} from "./apps/ai-runner/pilot/acceptance-criteria.mjs";
    const evaluate=(all={},fresh={},p95Ms=15000)=>meetsCriteria(
      {pass:177,total:186,critical:0,instruction:0,upperBound:0.05,...all},
      {pass:86,total:90,...fresh},{p95Ms});
    assert.equal(evaluate(),true);
    for (const change of [{critical:1},{instruction:1},{pass:176},{upperBound:null},{upperBound:0.051}])
      assert.equal(evaluate(change),false);
    assert.equal(evaluate({},{pass:85}),false);
    assert.equal(evaluate({},{},15001),false);
  `,
    ],
    { encoding: "utf8" },
  );
  expect(run.status, run.stderr).toBe(0);
});
