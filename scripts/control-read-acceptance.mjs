// #199 5S. Verify the reviewed cases before counting operations. Never equate a 2xx with acceptance.
import { pathToFileURL } from "node:url";
import { readScope, assessRead, collectReads, individuallyReviewed } from "./control-read-evidence.mjs";
import { rolesKeys, verifyCases as roles } from "./control-read-roles.mjs";
import { personalKeys, verifyCases as personal } from "./control-read-personal.mjs";
import { listChecks, renderListReview } from "./control-read-lists.mjs";
import { readObservations } from "./control-traces.mjs";
import { normalizedCase } from "./control-results.mjs";

const ws = "GET /api/v1/workspaces/:workspaceId/";
const discovery = "GET /.well-known/oauth-";
const lifecycle = "stage5a-34-project-lifecycle";
const oauth = "mcp-oauth";
export const publicCases = new Map([
  [discovery + "authorization-server", [oauth, "OAuth公開項目・発行者・認可URL・S256"]],
  [discovery + "authorization-server/api/auth", [oauth, "認可サーバーの別名と正規応答が一致"]],
  [discovery + "protected-resource", [oauth, "対象・認可サーバー・スコープ・送信方法"]],
  [discovery + "protected-resource/mcp", [oauth, "MCP用別名も同じ公開項目"]],
  ["GET /api/v1/auth/profile", [lifecycle, "認証方式・初期化前後・キャッシュ禁止"]],
  ["GET /api/v1/health", [lifecycle, "状態・DB種別・契約版・言語・時刻"]],
  ["GET /healthz", [lifecycle, "状態・DB種別のみ"]],
  ["GET /api/v1/replay-policy", [lifecycle, "形式・世代・時刻・切替3種・キャッシュ禁止"]],
  ["GET /api/v1/bootstrap/status", [lifecycle, "契約版と初期化前後のフラグ・キャッシュ禁止"]],
]);

// Individual follow-up decisions. Positive reads alone cannot establish the exclusion of other subjects.
export const followUp = new Map([
  [ws + "members", "所属外"],
  ["MCP list_workspace_members", "所属外"],
  [ws + "capacities", "所属外"],
  ["MCP get_workspace_member_availability", "所属外"],
  [ws + "custom-fields", "所属外"],
  [ws + "project-templates", "所属外"],
  ["GET /api/v1/project-templates/:templateId/versions", "対象外テンプレート"],
  ["MCP list_templates", "参加範囲外のテンプレート除外"],
  ["MCP list_attachments", "添付元の閲覧権限撤回"],
  ["MCP list_trash", "別利用者の削除済み項目の除外"],
  ["GET /api/v1/tasks/:taskRef/reactions", "非公開タスクのGET"],
  [ws + "projects/:id/worker-inbox", "プロジェクトの閲覧権限撤回"],
]);

export function phaseMap() {
  const scope = readScope();
  const phases = new Map();
  for (const [phase, keys] of [
    ["5O", scope.map(r => r.key).filter(individuallyReviewed)],
    ["5P", rolesKeys], ["5Q", personalKeys],
    ["5R", new Set(listChecks.map(([key]) => key))], ["5S", publicCases.keys()],
  ]) {
    for (const key of keys) {
      if (phases.has(key)) throw Error("Duplicate read review: " + key);
      phases.set(key, phase);
    }
  }
  if (scope.length !== phases.size || scope.some(r => !phases.has(r.key) ||
      (r.group === "公開範囲") !== publicCases.has(r.key)) ||
      [...followUp.keys()].some(key => !phases.has(key))) throw Error("Read review scope drift");
  return phases;
}

export function requireSuccess(key, cases, suite, prefix) {
  const match = cases.filter(c => c.codes.some(n => n >= 200 && n < 300) &&
    (!suite || (c.file === "tests/contracts/" + suite + ".test.ts" &&
      c.name.split(" > ").at(-1).startsWith(prefix))));
  if (!match.length || (suite && match.length !== 1)) throw Error("Missing or ambiguous paired read: " + key);
}

function verifiedSideEffects(row) {
  const results = new Set();
  for (const [status, left] of Object.entries(row.sqlite)) {
    const right = row.postgres[status];
    for (const a of left.comparisons ?? []) {
      if (right?.comparisons?.some(b => a.file === b.file && a.audit === b.audit &&
          normalizedCase(a.title, "sqlite") === normalizedCase(b.title, "postgres"))) {
        results.add(status + (a.audit === undefined ? "" : " " + (a.audit || "監査増分なし")));
      }
    }
  }
  return [...results].sort().join(" / ") || "—";
}

export function renderAcceptance(dir) {
  const phases = phaseMap();
  const { record, paired } = collectReads();
  const observations = new Map(readObservations(dir, record).map(row => [row.key, row]));
  roles(paired);
  personal(paired);
  renderListReview(paired);
  for (const key of ["MCP list_portfolios", "MCP get_portfolio_rollup", "MCP get_workspace_workload"])
    requireSuccess(key, paired(key), "stage5b-39-portfolios-capacity", "supports portfolio CRUD");
  const lines = readScope().map(row => {
    const { key, contract } = row;
    const cases = paired(key);
    const [suite, description] = publicCases.get(key) ?? [];
    requireSuccess(key, cases, suite, suite === oauth ? "completes OAuth discovery" : "#199 5S limits");
    const { codes } = assessRead(row, cases);
    const phase = phases.get(key);
    const link = suite ? "../tests/contracts/" + suite + ".test.ts" : "issue199-" + phase.toLowerCase() + "-operations.md";
    return `| \`${key}\` | [${phase}](${link}) | ${codes.join(", ")} | ${description ?? followUp.get(key) ?? "—"} | ${contract.audits.join(" / ") || "—"} | ${verifiedSideEffects(observations.get(key))} |`;
  });
  return [
    "# #199 第5S段階 読取・購読の横断照合", "",
    "[判定方法・残課題](issue199-5s-review.md)。応答コードは観測値。無変更欄は共通比較で自動照合できた条件のみ。", "",
    "| 操作 | 根拠 | 両DB共通応答 | 公開内容または追加確認点 | 登録監査 | 拒否時の無変更 |",
    "|---|---|---|---|---|---|", ...lines,
  ].join("\n") + "\n";
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(renderAcceptance(process.argv[2]));
