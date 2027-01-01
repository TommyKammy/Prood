import { permissionChecks } from "./control-permission-checks.mjs";
// Scope of the write-side acceptance review. Registration is not proof of execution.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { scopeWrites } from "../tests/contracts/control-mcp-scope.ts";
import { inventory, joinContracts } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";
import { rejectionPlan } from "./rejection-evidence.mjs";
import { cohorts } from "./rejection-contracts.mjs";
import { sessionWrites } from "../tests/contracts/control-http-session.ts";

const webhook = "POST /api/webhooks/github/:webhookId";
const form = "POST /api/v1/workspaces/:workspaceId/requests";
const source = "POST /api/integrations/v1/tasks/:id/source-state";
const special = new Map([
  ["POST /api/v1/auth/password-reset/complete", "再設定トークン"],
  ["POST /api/v1/bootstrap/admin", "初期設定トークン"],
  ["POST /api/v1/invitations/accept", "招待トークン"],
  [webhook, "GitHub署名・配送先"],
  ["POST /api/integrations/v1/tasks", "業務アプリ・対象プロジェクト"],
  [source, "業務アプリ・元記録"],
  ["POST /api/worker/oauth/token", "AI登録・資格"],
]);

function authority({ key, boundary }) {
  if (boundary === "session") return "セッション＋操作権限";
  if (boundary === "scope") return "MCPスコープ＋操作権限";
  if (key.startsWith("POST /api/worker/v1/tasks/")) return "AI登録・許可・依頼状態";
  if (!special.has(key)) throw Error("Classify authority: " + key);
  return special.get(key);
}

function retry(key, marked, mutation) {
  if (key === webhook) return "配送ID";
  if (key === form) return "フォームkey";
  if (key === source) return "元記録版";
  if (!marked) return "再判定・" + mutation;
  if (key.startsWith("POST /api/worker/")) return "AI専用キー";
  if (key.startsWith("POST /api/integrations/")) return "業務アプリキー";
  if (key.endsWith("/timeline/comments")) return "submissionId";
  return key.startsWith("MCP ") ? "MCPキー" : "HTTPキー";
}

export function writeScope({ phases } = {}) {
  const { rows } = joinContracts(inventory(), contracts);
  const plan = [
    ...rejectionPlan(contracts, cohorts, sessionWrites),
    ...permissionChecks,
  ];
  const mutations = new Map();
  const ledger = readFileSync("docs/mutation-inventory.md", "utf8");
  for (const line of ledger.split("\n")) {
    const [, method, path, , marker, , , check, condition] = line.split("|").map(s => s.trim());
    if (!["MCP", "POST", "PUT", "PATCH", "DELETE"].includes(method)) continue;
    const key = method + " " + path.split("`")[1];
    if (mutations.has(key) || !["○", "—"].includes(marker) || !condition) throw Error("Review " + key);
    mutations.set(key, { check, condition, marked: marker === "○" });
  }
  const writes = rows.filter(r => r.category.endsWith("-write"));
  if (mutations.size !== writes.length) throw Error("Mutation inventory mismatch");
  return writes.map(row => {
    const { key, contract, mutation, category } = row;
    const entry = mutations.get(key);
    if (!entry || entry.check !== mutation) throw Error("Reconcile " + key);
    const checks = plan.filter(c => c.key === key && (!phases || phases.includes(c.phase)));
    const specific = checks.filter(c => c.event !== "auth.failed");
    const comparison = !checks.length ? "個別照合" : !specific.length ? "認証のみ"
      : specific.some(c => [403, 404].includes(c.code)) ? "403/404あり" : "他の拒否";
    return {
      key, category, authority: authority(row), condition: entry.condition,
      retry: retry(key, entry.marked, mutation), comparison,
      scopeTest: scopeWrites.some(name => "MCP " + name === key),
      evidence: [...new Set(checks.map(c => (c.condition === "member" ? "所属内 " : "") + c.code + " " + c.event))],
      audits: contract.audits, file: contract.file, title: contract.title,
    };
  });
}

export function renderScope(rows) {
  const lines = [
    "# Issue 199 第5N-6段階　更新操作別の適用表",
    "",
    "[判定方法と残作業](issue199-5n6-review.md)。自動生成。各行は試験の登録内容で、合否を示さない。",
    "MCPの「読取専用」は[スコープ拒否試験](../tests/contracts/mcp-sdk-parity.test.ts)の対象。業務権限の検査とは別に扱う。",
    "",
  ];
  for (const category of ["http-write", "mcp-write"]) {
    const group = rows.filter(r => r.category === category).sort((a, b) => a.key < b.key ? -1 : 1);
    lines.push("## " + category + "（" + group.length + "操作）", "",
      "| 操作 | 認可 | 版・状態・対象 | 再送 | 無変更の共通比較 | 操作台帳の監査名 | 主試験 |",
      "|---|---|---|---|---|---|---|");
    for (const r of group) {
      const cells = [
        "`" + r.key + "`", r.authority + (r.scopeTest ? "（読取専用）" : ""), r.condition, r.retry,
        [r.comparison, ...r.evidence].join("<br>"), r.audits.join("<br>") || "個別確認",
        "[" + r.file.split("/").at(-1) + "](../tests/" + r.file + ".test.ts) " + r.title,
      ];
      lines.push("| " + cells.map(s => s.replaceAll("|", "&#124;")).join(" | ") + " |");
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(renderScope(writeScope()));
}
