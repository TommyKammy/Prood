// #199 5O. Review priorities, not a pass/fail verdict on authorization.
import { pathToFileURL } from "node:url";
import { inventory, joinContracts } from "./assessment-counts.mjs";
import { contracts } from "./control-contracts.mjs";
import { normalizedCase } from "./control-results.mjs";
import { readObservations } from "./control-traces.mjs";

// One primary review question per operation. The inventory independently supplies the entry boundary.
const groups = {
  "公開範囲": [
    "GET /.well-known/oauth-authorization-server",
    "GET /.well-known/oauth-authorization-server/api/auth",
    "GET /.well-known/oauth-protected-resource",
    "GET /.well-known/oauth-protected-resource/mcp",
    "GET /api/v1/auth/profile",
    "GET /api/v1/health",
    "GET /api/v1/replay-policy",
    "GET /healthz",
    "GET /api/v1/bootstrap/status",
  ],
  "本人限定": [
    "GET /api/v1/me",
    "GET /api/v1/workspaces/:workspaceId/membership",
    "GET /api/v1/approval-delegations",
    "GET /api/v1/workspaces/:workspaceId/inbox",
    "GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId",
    "GET /api/v1/workspaces/:workspaceId/inbox/unread-count",
    "GET /api/v1/workspaces/:workspaceId/my-tasks",
    "GET /api/v1/tasks/:taskRef/timeline/bookmark",
    "GET /api/v1/workspaces/:workspaceId/notifications/preferences",
    "GET /api/v1/me/profile",
    "GET /api/v1/me/preferences",
    "GET /api/v1/workspaces/:workspaceId/me/personal-lists",
    "GET /api/v1/workspaces/:workspaceId/me/favorites",
    "GET /api/v1/workspaces/:workspaceId/me/recents",
    "MCP get_my_profile",
    "MCP list_inbox",
    "MCP whoami",
  ],
  "役割・設定": [
    "GET /api/v1/admin/accesskit/status",
    "GET /api/v1/admin/audit-backpressure",
    "GET /api/v1/admin/settings/signup-policy",
    "GET /api/v1/workspaces/:workspaceId/business-apps",
    "GET /api/v1/workspaces/:workspaceId/invitations",
    "GET /api/v1/workspaces/:workspaceId/ai/executions",
    "GET /api/v1/workspaces/:workspaceId/ai/settings",
    "GET /api/v1/workspaces/:workspaceId/audit/events",
    "GET /api/v1/workspaces/:workspaceId/audit/export",
    "GET /api/v1/workspaces/:workspaceId/audit/scope",
    "GET /api/v1/projects/:projectId/github-webhook",
    "GET /api/v1/projects/:projectId/github-webhook/deliveries",
    "GET /api/v1/workspaces/:workspaceId/notifications/deliveries",
    "GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions",
    "GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision",
    "GET /api/v1/projects/:projectId/schedules",
    "GET /api/v1/projects/:projectId/schedules/:jobId/runs",
    "GET /api/v1/projects/:projectId/dev-settings",
    "GET /api/v1/workspaces/:workspaceId/settings",
    "GET /api/v1/workspaces/:workspaceId/workers",
    "GET /api/v1/workspaces/:workspaceId/workers/audit",
  ],
  "一覧・集計": [
    "GET /api/v1/projects/:projectId/members",
    "GET /api/v1/workspaces/:workspaceId/members",
    "GET /api/v1/workspaces/:workspaceId/ai/proposals",
    "GET /api/v1/notes/:noteId/attachments",
    "GET /api/v1/projects/:projectId/files",
    "GET /api/v1/tasks/:taskId/attachments",
    "GET /api/v1/approval-requests",
    "GET /api/v1/change-set-requests",
    "GET /api/v1/tasks/:taskRef/activity",
    "GET /api/v1/tasks/:taskRef/approvals",
    "GET /api/v1/tasks/:taskRef/comments",
    "GET /api/v1/tasks/:taskRef/due-change-requests",
    "GET /api/v1/tasks/:taskRef/followers",
    "GET /api/v1/tasks/:taskRef/reactions",
    "GET /api/v1/tasks/:taskRef/timeline",
    "GET /api/v1/tasks/:taskRef/timeline/newer",
    "GET /api/v1/tasks/:taskRef/timeline/summary",
    "GET /api/v1/workspaces/:workspaceId/home",
    "GET /api/v1/workspaces/:workspaceId/trash",
    "GET /api/v1/projects/:projectId/dashboard",
    "GET /api/v1/projects/:projectId/cycles",
    "GET /api/v1/projects/:projectId/triage",
    "GET /api/v1/tasks/:taskId/github-links",
    "GET /api/v1/tasks/:taskId/similar",
    "GET /api/v1/projects/:projectId/messages",
    "GET /api/v1/notes/:noteId/revisions",
    "GET /api/v1/workspaces/:workspaceId/notes",
    "GET /api/v1/workspaces/:workspaceId/notes/search",
    "GET /api/v1/workspaces/:workspaceId/pages/suggest",
    "GET /api/v1/workspaces/:workspaceId/capacities",
    "GET /api/v1/workspaces/:workspaceId/investment-queue",
    "GET /api/v1/workspaces/:workspaceId/portfolio-outlook",
    "GET /api/v1/workspaces/:workspaceId/portfolios",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup",
    "GET /api/v1/workspaces/:workspaceId/workload",
    "GET /api/v1/workspaces/:workspaceId/requests",
    "GET /api/v1/projects/:projectId/overview",
    "GET /api/v1/projects/:projectId/planning",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter",
    "GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow",
    "GET /api/v1/projects/:projectId/views",
    "GET /api/v1/project-templates/:templateId/versions",
    "GET /api/v1/projects/:projectId/clone-preview",
    "GET /api/v1/projects/:projectId/custom-fields",
    "GET /api/v1/projects/:projectId/dependencies",
    "GET /api/v1/projects/:projectId/sections",
    "GET /api/v1/projects/:projectId/tasks",
    "GET /api/v1/projects/:projectId/template-preview",
    "GET /api/v1/tasks/:taskRef/dependencies",
    "GET /api/v1/workspaces/:workspaceId/custom-fields",
    "GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact",
    "GET /api/v1/workspaces/:workspaceId/project-templates",
    "GET /api/v1/workspaces/:workspaceId/projects",
    "GET /api/v1/workspaces/:workspaceId/search",
    "GET /api/v1/workspaces/:workspaceId/task-templates",
    "GET /api/v1/workspaces/:workspaceId/tasks/search",
    "GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox",
    "MCP find_similar_tasks",
    "MCP get_portfolio_rollup",
    "MCP get_workspace_member_availability",
    "MCP get_workspace_workload",
    "MCP list_attachments",
    "MCP list_custom_fields",
    "MCP list_note_revisions",
    "MCP list_notes",
    "MCP list_portfolios",
    "MCP list_project_cycles",
    "MCP list_project_members",
    "MCP list_project_sections",
    "MCP list_project_views",
    "MCP list_projects",
    "MCP list_task_activity",
    "MCP list_task_approvals",
    "MCP list_task_comments",
    "MCP list_task_dependencies",
    "MCP list_task_github_links",
    "MCP list_tasks",
    "MCP list_templates",
    "MCP list_trash",
    "MCP list_triage_tasks",
    "MCP list_workspace_members",
    "MCP search_notes",
    "MCP search_tasks",
    "MCP search_workspace",
  ],
  "連携・AI": [
    "GET /api/integrations/v1/tasks",
    "GET /api/integrations/v1/tasks/:id",
    "GET /api/worker/v1/operations/:key",
    "GET /api/worker/v1/projects/:projectId/access",
    "GET /api/worker/v1/tasks",
  ],
  "購読取消": [
    "GET /api/v1/workspaces/:workspaceId/events",
  ],
  "対象秘匿": [
    "GET /api/v1/attachments/:attachmentId",
    "GET /api/v1/approval-requests/:requestId",
    "GET /api/v1/approval-snapshots/:snapshotId",
    "GET /api/v1/change-set-requests/:operationId",
    "GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId",
    "GET /api/v1/projects/:projectId/dashboard/layout",
    "GET /api/v1/projects/:projectId/messages/:messageId",
    "GET /api/v1/notes/:noteId",
    "GET /api/v1/notes/:noteId/revisions/:revisionId",
    "GET /api/v1/tasks/:taskId/recurrence",
    "GET /api/v1/tasks/:taskRef",
    "GET /api/v1/workspaces/:workspaceId/projects/:projectRef",
    "GET /api/v1/workspaces/:workspaceId/tasks/:taskRef",
    "GET /api/v1/workspaces/:workspaceId/tasks/:id/worker",
    "MCP get_note",
    "MCP get_project",
    "MCP get_task",
    "MCP get_task_recurrence",
  ],
};

const workspace = "GET /api/v1/workspaces/:workspaceId/";
const parity = ["mcp-sdk-parity", "executes work, knowledge", [200, 404]];
const search = ["stage5b-37-accesskit", "enforces AccessKit Dual denies across searchWorkspaceInTx"];
const inbox = ["stage3-20-collaboration-workbench-mcp", "immediately hides inbox items"];
// Manually reviewed assertions. Require the exact operation and all listed outcomes in one paired case.
const l0 = ["stage5b-37-accesskit", "L0 keeps the signed-in"];
const modes = ["off", "shadow", "dual"];
const reviewed = new Map([
  ["GET /api/v1/projects/:projectId/dashboard", [...l0, [404], 466, "他組織のタスク名秘匿（3モード）", modes]],
  ["GET /api/v1/projects/:projectId/tasks", [...l0, [401, 404], 464, "未認証・所属外（3モード）", modes]],
  ["MCP list_tasks", [...l0, [200, 404], 481, "所属先タスクID・他組織のタスク秘匿（3モード）", modes]],
  ["MCP get_project", [...parity, 790, "プロジェクトIDと秘匿"]],
  ["MCP list_project_cycles", [...parity, 736, "空のサイクルと所属外拒否"]],
  ["MCP find_similar_tasks", [...parity, 736, "配列形式と所属外拒否"]],
  ...["clone", "template"].map(kind => ["GET /api/v1/projects/:projectId/" + kind + "-preview",
    [...parity, 748, "拒否本文に非公開名なし"]]),
  [workspace + "search", [...search, [200], 869, "対象タスク除外"]],
  [workspace + "tasks/search", [...search, [200, 404], 852, "対象タスク除外・指定時秘匿"]],
  ["MCP search_workspace", [...search, [200], 885, "対象タスク除外"]],
  [workspace + "inbox", [...inbox, [200], 2070, "移動・権限喪失後の除外"]],
  [workspace + "inbox/:inboxItemId", [...inbox, [404], 2114, "権限喪失後の秘匿"]],
  [workspace + "inbox/unread-count", [...inbox, [200], 2078, "一覧とバッジの一致"]],
  [workspace + "events", ["stage2-13a-worker-retention-sse", "caches SSE session revalidation",
    [200, 403], 2256, "失効通知・接続終了"]],
]);

export function individuallyReviewed(key) {
  return reviewed.has(key);
}

export function readScope() {
  const entries = Object.entries(groups).flatMap(([group, keys]) => keys.map(key => [key, group]));
  const byKey = new Map(entries);
  const rows = joinContracts(inventory(), contracts).rows.filter(r => ["http-read", "mcp-read", "sse"].includes(r.category));
  if (rows.length !== entries.length || byKey.size !== entries.length ||
      rows.some(r => !byKey.has(r.key) || !r.contract) || [...reviewed.keys()].some(k => !byKey.has(k))) {
    throw Error("Read classification drift");
  }
  return rows.map(row => ({ ...row, group: byKey.get(row.key) }));
}

export function collectReads() {
  const calls = new Map();
  function record(key, code, db, file, title) {
    const cases = calls.get(key) ?? new Map();
    calls.set(key, cases);
    const name = normalizedCase(title, db);
    const id = JSON.stringify([file, name]);
    const entry = cases.get(id) ?? { file, name, sqlite: new Set(), postgres: new Set() };
    cases.set(id, entry);
    entry[db].add(Number(code));
  }
  function paired(key) {
    return [...(calls.get(key)?.values() ?? [])].map(({ file, name, sqlite, postgres }) => ({
      file, name, codes: [...sqlite].filter(c => postgres.has(c)).sort(),
    })).filter(c => c.codes.length);
  }
  return { record, paired };
}

export function assessRead({ key, contract }, cases) {
  const codes = [...new Set(cases.flatMap(c => c.codes))].sort();
  const ok = code => code >= 200 && code < 300;
  const successes = cases.filter(c => c.codes.some(ok));
  const matches = (file, prefix) => successes.some(c => c.file === "tests/" + file + ".test.ts" &&
    c.name.split(" > ").at(-1).startsWith(prefix));
  const primary = matches(contract.file, contract.title.replace("%s", contract.parameter ?? "%s"));
  const companion = contract.also?.some(title => matches(contract.alsoFile ?? contract.file, title));
  const alternate = successes.map(c => c.file).sort()[0];
  const check = reviewed.get(key);
  let evidence = "";
  if (check) {
    const [suite, prefix, required, line, description, variants = [""]] = check;
    const file = "tests/contracts/" + suite + ".test.ts";
    if (!variants.every(mode => cases.some(c => c.file === file && c.name.split(" > ").at(-1).startsWith(prefix) &&
        (!mode || c.name.endsWith("(" + mode + ")")) &&
        required.every(code => c.codes.includes(code))))) throw Error("Unpaired reviewed case: " + key);
    evidence = "[" + description + "](../" + file + "#L" + line + ")";
  }
  return { codes, success: primary ? "主試験" : companion ? "併記試験" : alternate ? "[別試験](../" + alternate + ")" : "未観測", evidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { record, paired } = collectReads();
  readObservations(process.argv[2], record);
  console.log("# #199 第5O段階 読取・購読の照合表\n\n[判定方法と残課題](issue199-5o-review.md)\n");
  console.log("| 操作 | 主な確認点 | 入口 | 登録試験（主 / 併記） | 両DB共通応答 | 2xx | 個別に確認した条件 |");
  console.log("|---|---|---|---|---|---|---|");
  for (const row of readScope()) {
    const { codes, success, evidence } = assessRead(row, paired(row.key));
    const { file, title } = row.contract;
    const link = [title.replace("%s", row.contract.parameter ?? "%s"), ...(row.contract.also ?? [])]
      .map((name, i) => "[" + name.replaceAll("|", "\\|") + "](../tests/" +
        (i ? row.contract.alsoFile ?? file : file) + ".test.ts)").join(" / ");
    console.log(`| \`${row.key}\` | ${row.group} | ${row.boundary ?? "個別"} | ${link} | ${codes.join(", ") || "—"} | ${success} | ${evidence || "—"} |`);
  }
}
