// #199 5P. Pair observations only within the reviewed case, including 200-only filtered lists.
import { pathToFileURL } from "node:url";
import { readScope, collectReads } from "./control-read-evidence.mjs";
import { readObservations } from "./control-traces.mjs";

const app = "stage5a-34-project-lifecycle";
const auth = "stage5b-37-accesskit";
const worker = "phase37-b-ai-workers";
const ws = "/api/v1/workspaces/:workspaceId/";
const project = "/api/v1/projects/:projectId/";
const checks = [];
function check(path, suite, prefix, codes, condition) {
  checks.push({ key: "GET " + path, suite, prefix, codes, condition });
}
check("/api/v1/admin/accesskit/status", auth, "restricts GET /api/v1/admin/accesskit", [200, 401, 403], "未認証・一般利用者と管理者");
check("/api/v1/admin/audit-backpressure", "stage5c-45-audit-backpressure", "blocks Category A", [200, 403], "一般利用者と管理者");
check("/api/v1/admin/settings/signup-policy", "stage2-hardening", "restricts GET /api/v1/admin/settings", [200, 403], "一般利用者と管理者");
check(ws + "business-apps", app, "persists business app grants", [200, 404], "所属外に秘匿");
for (const suffix of ["invitations", "workers", "workers/audit"])
  check(ws + suffix, app, "#199 5P keeps", [200, 403], "管理者のみ。所属外・一般メンバーを拒否");
for (const suffix of ["ai/executions", "notifications/deliveries"])
  check(ws + suffix, app, "#199 5P keeps", [200, 404], "所属外を拒否、所属追加後に許可");
check(ws + "ai/settings", "stage4-26-ai-gateway", "enforces admin-only AI settings", [200, 404], "所属外に秘匿");
for (const suffix of ["events", "export", "scope"])
  check(ws + "audit/" + suffix, auth, "enforces AccessKit policies on recurrence", [200, 403], "Dualで監査読取・出力権限を判定");
for (const suffix of ["github-webhook", "github-webhook/deliveries"])
  check(project + suffix, app, "#199 5P keeps", [200, 404], "管理者と所属外");
for (const suffix of ["", "/:revision"])
  check(ws + "rules/:ruleId/revisions" + suffix, "r2-p2-rule-publication-api", "publishes decision tables", [200, 404], "所属外に版を秘匿");
for (const suffix of ["", "/:jobId/runs"])
  check(project + "schedules" + suffix, "stage4-24-schedules", "detects stalled tasks", [200, 404], "閲覧者に許可、所属外に秘匿");
check(project + "dev-settings", "dev-settings-issue-keys", "upgrades v5 to v6", [200, 404], "別組織の管理者に秘匿");
check(ws + "settings", "dev-settings-issue-keys", "upgrades v5 to v6", [200, 403], "所属メンバーに許可、所属外を拒否");
for (const suffix of ["", "/:id"]) {
  const path = "/api/integrations/v1/tasks" + suffix;
  check(path, app, "limits integration detail", suffix ? [200, 404] : [200],
    suffix ? "別アプリから詳細を秘匿" : "別アプリには空一覧・次ページなし");
  check(path, app, "keeps integration failures", suffix ? [200, 404] : [200],
    suffix ? "許可撤回後は詳細を秘匿" : "許可撤回後は空一覧・次ページなし");
}
for (const action of ["takeBack", "revoke", "stop", "expire"])
  check("/api/worker/v1/operations/:key", "phase37-h-worker-replay", "37-H respects current access after " + action,
    ["stop", "expire"].includes(action) ? [401] : [404], action + " 後に状態・説明・引受番号を非開示");
check("/api/worker/v1/projects/:projectId/access", worker, "2/3: isolates HTTP", [200, 404], "範囲外と不存在の応答が一致");
check("/api/worker/v1/tasks", worker, "2/3: isolates HTTP", [200], "専用認証で許可。Web・業務連携・MCPの401は試験本文で確認");

const scope = readScope().filter(r => ["役割・設定", "連携・AI"].includes(r.group));
const keys = new Set(checks.map(c => c.key));
if (scope.length !== keys.size || scope.some(r => !keys.has(r.key))) throw Error("5P inventory drift");
export const rolesKeys = keys;

export function verifyCases(paired) {
  return checks.map(({ key, suite, prefix, codes, condition }) => {
    const file = "tests/contracts/" + suite + ".test.ts";
    const cases = paired(key).filter(c => c.file === file && c.name.split(" > ").at(-1).startsWith(prefix));
    if (cases.length !== 1 || !codes.every(code => cases[0].codes.includes(code)))
      throw Error("Missing or ambiguous evidence: " + key + " " + prefix);
    return `| \`${key}\` | ${condition} | [${prefix}](../${file}) | ${codes.join(", ")} |`;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { record, paired } = collectReads();
  readObservations(process.argv[2], record);
  const lines = verifyCases(paired);
  console.log("# #199 第5P段階 役割・設定・業務連携・AIの読取\n");
  console.log(`${keys.size}操作・${lines.length}条件。[判定方法](issue199-5p-review.md)\n`);
  console.log("| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |\n|---|---|---|---|");
  console.log(lines.join("\n"));
}
