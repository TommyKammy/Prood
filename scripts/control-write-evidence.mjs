// #199 5N-9. Review queue only. Never promote a response observation to an assertion.
import { pathToFileURL } from "node:url";
import { writeScope } from "./control-applicability.mjs";
import { replayChecks } from "./control-replay-checks.mjs";
import { readObservations } from "./control-traces.mjs";
import { normalizedCase } from "./control-results.mjs";

export function remainingWrites() {
  const priority = new Set(replayChecks.map(c => c.key));
  // Reproduce the original 5N-9 review even after its findings enter the live ledger.
  return writeScope({ phases: ["5C", "5E", "5F", "5N"] }).filter(row => ["個別照合", "認証のみ"].includes(row.comparison) && !priority.has(row.key));
}

function identity(code, file, title, db, audit) {
  return JSON.stringify([code, file, normalizedCase(title, db), audit]);
}

export function reviewWrite(row, calls) {
  const sqliteCalls = new Set();
  const common = [];
  const comparisons = new Set();
  for (const db of ["sqlite", "postgres"]) {
    for (const { code, file, title } of calls[db]) {
      const id = identity(code, file, title, db);
      if (db === "sqlite") sqliteCalls.add(id);
      else if (sqliteCalls.delete(id)) common.push({ code, file, title: normalizedCase(title, db) });
    }
    for (const [status, result] of Object.entries(row[db])) {
      for (const { file, title, audit } of result.comparisons ?? []) {
        const code = Number(status);
        const id = identity(code, file, title, db, audit);
        if (db === "sqlite") comparisons.add(id);
        else if (comparisons.has(id)) {
          const match = common.find(c => c.code === code && c.file === file && c.title === normalizedCase(title, db));
          if (match) {
            match.compared = true;
            if (audit !== undefined) match.audit = audit;
          }
        }
      }
    }
  }
  const level = c => {
    if (![403, 404].includes(c.code)) return 0;
    if (!c.compared) return 1;
    return typeof c.audit === "string" && c.audit !== "auth.failed" ? 3 : 2;
  };
  common.sort((a, b) => level(b) - level(a) || a.code - b.code ||
    a.file.localeCompare(b.file, "en") || a.title.localeCompare(b.title, "en"));
  const group = ["要個別確認", "応答のみ", "無変更", "無変更＋監査"][common.length ? level(common[0]) : 0];
  return { group, common };
}

// Freeze the review cohort immediately after 5N-13, even as its cases are registered.
// Business app registration already checks ACCESSKIT_DUAL_DENY behind HTTP 400.
export function phase15Writes() {
  const replay = new Set(replayChecks.map(c => c.key));
  const phases = ["5C", "5E", "5F", "5N", "5N-10", "5N-11", "5N-12a", "5N-12b", "5N-13"];
  return writeScope({ phases }).filter(row => !replay.has(row.key) &&
    row.comparison !== "403/404あり" && row.key !== "POST /api/v1/workspaces/:workspaceId/business-apps");
}

export function collectWrites(dir, scope = remainingWrites()) {
  const calls = new Map(scope.map(r => [r.key, { sqlite: [], postgres: [] }]));
  const rows = readObservations(dir, (key, code, db, file, title) => {
    calls.get(key)?.[db].push({ code, file, title });
  });
  const lookup = new Map(rows.map(r => [r.key, r]));
  return scope.map(({ key, comparison, file, scopeTest }) => ({
    key, comparison, file, scopeTest, ...reviewWrite(lookup.get(key), calls.get(key)),
  }));
}

export function renderWrites(rows, phase15 = false) {
  const lines = phase15 ? [
    "# Issue 199 第5N-15段階　59操作の両DB照合", "",
    "[対象と判定](issue199-5n15-review.md)。区分は第5N-13終了時点。応答と比較は今回実行した試験のうち両DBで一致したもの。試験名は代表例。", "",
  ] : [
    "# Issue 199 第5N-9段階　既存試験の照合表", "",
    "[判定方法と次の確認事項](issue199-5n9-review.md)。HTTP・MCPの同じ試験で両DBに共通する応答を記載。試験名は代表例。監査名はその試験例に対応する。", "",
  ];
  const groups = ["個別照合", "認証のみ"];
  if (phase15) groups.push("他の拒否");
  for (const comparison of groups) {
    const cohort = rows.filter(r => r.comparison === comparison);
    lines.push("## " + (comparison === "個別照合" ? "共通比較登録外" : comparison) + "（" + cohort.length + "操作）", "",
      "| 操作 | 両DBの応答 | 403・404の照合 | 監査名 | 他の無変更比較 | 試験例 |", "|---|---|---|---|---|---|");
    for (const { key, common, group, file } of cohort) {
      const codes = [...new Set(common.map(c => c.code))].sort().join(", ") || "—";
      const other = common.filter(c => c.compared && ![403, 404].includes(c.code));
      const otherCodes = [...new Set(other.map(c => c.code))].join(", ") || "—";
      const example = group === "要個別確認"
        ? other.find(c => c.code !== 401) ?? common.find(c => c.code >= 400 && c.code !== 401) : common[0];
      const name = example ? example.code + " " + example.title.split(" > ").at(-1).replaceAll("|", "｜")
        .replaceAll("[", "［").replaceAll("]", "］") : "登録先";
      const path = example?.file ?? "tests/" + file + ".test.ts";
      const event = typeof example?.audit === "string" ? example.audit : "—";
      lines.push("| `" + key + "` | " + codes + " | " + group + " | " + event + " | " + otherCodes + " | [" + name + "](../" + path + ") |");
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw Error("Pass the paired trace directory");
  const phase15 = process.argv.includes("--phase15");
  const rows = collectWrites(process.argv[2], phase15 ? phase15Writes() : remainingWrites());
  process.stdout.write(process.argv.includes("--json") ? JSON.stringify(rows, null, 2) + "\n" : renderWrites(rows, phase15));
}
