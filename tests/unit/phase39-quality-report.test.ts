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
