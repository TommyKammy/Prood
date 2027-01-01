// #199 5Q. Exclude the four cases already individually reviewed in 5O.
import { pathToFileURL } from "node:url";
import { readScope, collectReads } from "./control-read-evidence.mjs";
import { readObservations } from "./control-traces.mjs";

const ws = "GET /api/v1/workspaces/:workspaceId/";
const task = "GET /api/v1/tasks/:taskRef";
const lifecycle = "stage5a-34-project-lifecycle";
const timeline = "stage35-task-timeline";
const approval = "i1b-change-set-u02";
const profile = "stage5b-41-profile-ooo-otel";
const dashboard = "stage2-15-dashboard";
const checks = [];
function check(key, suite, prefix, codes, condition) {
  checks.push({ key, suite, prefix, codes, condition });
}
function privateCase(key, codes, condition) {
  check(key, lifecycle, "#199 5Q isolates", codes, condition);
}

for (const key of ["GET /api/v1/me", "MCP whoami"])
  privateCase(key, [200], "2人の本人IDを個別に照合");
check(ws + "membership", "auth-identity", "isolates workspace memberships", [200, 403], "所属先と他組織");
check("GET /api/v1/approval-delegations", "h2-p1-approval-api", "records each denied approval", [404], "他組織の代理設定を秘匿");
check(ws + "my-tasks", "stage3-20-collaboration-workbench-mcp", "computes Inbox/My tasks", [200, 403], "非公開タスク除外・所属外拒否");
check(task + "/timeline/bookmark", timeline, "isolates bookmarks", [200, 404], "利用者別のしおりと対象秘匿");
check(ws + "notifications/preferences", "stage4-25-email-notifications", "enforces HTTP API preferences", [200, 404], "所属外に通知設定を秘匿");
check("GET /api/v1/me/profile", profile, "edits user profile", [200, 403], "所属外の指定を拒否");
check("GET /api/v1/me/preferences", "stage3-21-preferences-view-tabs", "persists per-user UI", [200], "他人の設定変更後も初期値を維持");
check(ws + "me/personal-lists", "stage5b-39-portfolios-capacity", "isolates personal lists", [200, 404], "他人の一覧を含めず所属外を拒否");
for (const suffix of ["favorites", "recents"])
  check(ws + "me/" + suffix, lifecycle, "enforces user isolation", [200], "管理者の一覧に他人の項目なし・公開範囲変更後の除外");
check("MCP get_my_profile", profile, "edits user profile", [200], "本人の表示名・代理設定");
privateCase("MCP get_my_profile", [403], "所属外の指定を拒否");
privateCase("MCP list_inbox", [403, 200], "同じ利用者の加入前後");

check("GET /api/v1/attachments/:attachmentId", "stage5b-37-accesskit", "enforces owner authz on attach", [200, 404], "添付元の閲覧権限");
for (const [suffix, codes] of [
  ["approval-requests/:requestId", [200, 403, 404]],
  ["approval-snapshots/:snapshotId", [200, 403]],
  ["change-set-requests/:operationId", [200, 404]],
]) check("GET /api/v1/" + suffix, approval, "requests a multi-field change", codes, "承認・変更申請の閲覧範囲");
check(task + "/timeline/submissions/:submissionId", timeline, "upgrades cleanly from v22", [200], "同じ投稿番号で本人は控え、別閲覧者はunknown");
check("GET /api/v1/projects/:projectId/dashboard/layout", dashboard, "enforces 404 for private", [404], "非公開・他組織を秘匿");
check("GET /api/v1/projects/:projectId/dashboard/layout", dashboard, "stores per-user layouts", [200], "利用者別レイアウト");
check("GET /api/v1/projects/:projectId/messages/:messageId", "phase30b-project-messages", "supports CRUD, pin sorting", [200, 404], "閲覧者と所属外で同じメッセージを比較");
check("GET /api/v1/tasks/:taskId/recurrence", "stage5a-36-recurrence-csv", "supports recurrence CRUD", [200, 404], "所属外に繰り返し設定を秘匿");
for (const key of [task, "MCP get_task"])
  check(key, lifecycle, "limits business app source details", [200, 404], "非公開タスクと元記録を秘匿");
for (const key of [ws + "projects/:projectRef", ws + "tasks/:taskRef", ws + "tasks/:id/worker",
  "GET /api/v1/notes/:noteId", "GET /api/v1/notes/:noteId/revisions/:revisionId", "MCP get_note", "MCP get_task_recurrence"])
  privateCase(key, [200, 404], "同じ非公開対象を管理者と参加権限のない組織メンバーで比較");

const done = new Set([ws + "inbox", ws + "inbox/:inboxItemId", ws + "inbox/unread-count", "MCP get_project"]);
const scope = readScope().filter(r => ["本人限定", "対象秘匿"].includes(r.group) && !done.has(r.key));
const keys = new Set(checks.map(c => c.key));
if (scope.length !== keys.size || scope.some(r => !keys.has(r.key))) throw Error("5Q inventory drift");
export const personalKeys = keys;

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
  console.log("# #199 第5Q段階 本人限定・対象秘匿の読取\n");
  console.log(`${keys.size}操作・${lines.length}条件。[判定方法](issue199-5q-review.md)\n`);
  console.log("| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |\n|---|---|---|---|");
  console.log(lines.join("\n"));
}
