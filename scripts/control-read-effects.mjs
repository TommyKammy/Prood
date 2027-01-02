// #199 5U. A source review is not a per-request receipt.
import { pathToFileURL } from "node:url";
import { readScope, collectReads } from "./control-read-evidence.mjs";
import { renderAcceptance, publicCases } from "./control-read-acceptance.mjs";
import { readObservations } from "./control-traces.mjs";
import { normalizedCase } from "./control-results.mjs";

export function comparisons(row) {
  const result = new Set();
  for (const code of ["401", "403", "404"]) {
    for (const a of row.sqlite[code]?.comparisons ?? []) {
      if (row.postgres[code]?.comparisons?.some(b => a.file === b.file && a.audit === b.audit &&
          normalizedCase(a.title, "sqlite") === normalizedCase(b.title, "postgres"))) {
        result.add(code + " " + (a.audit === undefined ? "監査未確認" : a.audit || "監査増分なし"));
      }
    }
  }
  return [...result].sort();
}

export function classify(key, codes, checks) {
  if (publicCases.has(key)) return "公開・対象外";
  if (checks.length) return "比較あり";
  if (codes.some(c => c === 403 || c === 404)) return "権限・秘匿応答";
  if (codes.includes(401)) return "認証応答のみ";
  return "拒否応答未照合";
}

export function renderEffects(dir) {
  renderAcceptance(dir);
  const { record, paired } = collectReads();
  const observations = new Map(readObservations(dir, record).map(r => [r.key, r]));
  const rows = readScope().map(({ key, group, contract }) => {
    const checks = comparisons(observations.get(key));
    const status = classify(key, paired(key).flatMap(c => c.codes), checks);
    const pending = contract.audits.filter(event => !checks.some(c => c.endsWith(" " + event)));
    return { status, pending, line: `| \`${key}\` | ${group} | ${status} | ${checks.join(" / ") || "—"} | ${pending.join(" / ") || "—"} |` };
  });
  const counts = Object.entries(Object.groupBy(rows, r => r.status)).map(([k,v]) => k + " " + v.length);
  return ["# #199 第5U段階 拒否時の比較と登録監査", "", "[比較対象・個別監査の判定](issue199-5u-review.md)", "",
    counts.join("、") + "。共通比較外の登録監査は延べ" + rows.flatMap(r => r.pending).length + "件。", "",
    "| 操作 | 比較区分 | 判定 | 両DB共通比較 | 共通比較外の登録監査（成功を含む） |",
    "|---|---|---|---|---|", ...rows.map(r => r.line), ""].join("\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(renderEffects(process.argv[2]));
