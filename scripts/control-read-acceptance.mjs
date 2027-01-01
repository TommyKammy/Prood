// #199 5S–5T. Verify the reviewed cases before counting operations. Never equate a 2xx with acceptance.
import { pathToFileURL } from "node:url";
import { readScope, assessRead, collectReads, individuallyReviewed } from "./control-read-evidence.mjs";
import { rolesKeys, verifyCases as roles } from "./control-read-roles.mjs";
import { personalKeys, verifyCases as personal } from "./control-read-personal.mjs";
import { listChecks, renderListReview } from "./control-read-lists.mjs";
import { readObservations } from "./control-traces.mjs";
import { readPermissions } from "./control-read-permissions.mjs";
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

const additional = new Map(readPermissions.map(c => [c.key, c]));

export function verifyReadPermissions(paired) {
  for (const { key, file, title, status } of readPermissions) {
    const matches = paired(key).filter(c => c.file === "tests/" + file + ".test.ts" &&
      c.name.split(" > ").at(-1) === title);
    if (matches.length !== 1 || !matches[0].codes.includes(200) || !matches[0].codes.includes(status))
      throw Error("Missing read permission evidence: " + key);
  }
}

export function verifyReadAudits({ key, contract }, observation) {
  for (const db of ["sqlite", "postgres"]) {
    for (const status of Object.values(observation[db])) {
      for (const { event } of status.audits ?? []) {
        if (!contract.audits.includes(event)) throw Error("Unregistered read audit: " + key + " " + event);
      }
    }
  }
  if (key === ws + "audit/scope") {
    const matches = db => (observation[db][403]?.audits ?? []).filter(a =>
      a.event === "audit.read.denied" && a.file === "tests/" + contract.file + ".test.ts" &&
      a.title.split(" > ").at(-1).startsWith(contract.title));
    if (!matches("sqlite").some(a => matches("postgres").some(b =>
      normalizedCase(a.title, "sqlite") === normalizedCase(b.title, "postgres"))))
      throw Error("Missing paired scope denial audit");
  }
}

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
      additional.size !== readPermissions.length || [...additional.keys()].some(key => phases.get(key) !== "5R")) throw Error("Read review scope drift");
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
  verifyReadPermissions(paired);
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
    verifyReadAudits(row, observations.get(key));
    const phase = phases.get(key);
    const link = suite ? "../tests/contracts/" + suite + ".test.ts" : "issue199-" + phase.toLowerCase() + "-operations.md";
    const review = additional.get(key);
    const extra = review ? `[${review.condition}](../tests/${review.file}.test.ts)` : "—";
    return `| \`${key}\` | [${phase}](${link}) | ${codes.join(", ")} | ${description ?? extra} | ${contract.audits.join(" / ") || "—"} | ${verifiedSideEffects(observations.get(key))} |`;
  });
  return [
    "# #199 第5T段階 読取・購読の横断照合", "",
    "[判定方法・残課題](issue199-5t-review.md)。応答コードは観測値。無変更欄は共通比較で自動照合できた条件のみ。", "",
    "| 操作 | 根拠 | 両DB共通応答 | 公開内容または5T検査条件 | 登録監査 | 拒否時の無変更 |",
    "|---|---|---|---|---|---|", ...lines,
  ].join("\n") + "\n";
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(renderAcceptance(process.argv[2]));
