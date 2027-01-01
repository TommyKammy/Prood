// #199 5R. Each assertion is tied to a reviewed test, never inferred from status alone.
import { pathToFileURL } from "node:url";
import { collectReads, readScope, individuallyReviewed } from "./control-read-evidence.mjs";
import { readObservations } from "./control-traces.mjs";

export const listChecks = [
  ["GET /api/v1/projects/:projectId/members", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/workspaces/:workspaceId/members", "stage2-12b-admin-members", "runs the full bootstrap →", [200], "メンバー一覧の取得"],
  ["GET /api/v1/workspaces/:workspaceId/ai/proposals", "stage4-26-ai-gateway", "reserves in-flight budget slots", [200], "非公開の提案を除外してから上限を適用"],
  ["GET /api/v1/notes/:noteId/attachments", "stage5b-37-accesskit", "enforces owner authz on", [200, 404], "添付元ノートの権限"],
  ["GET /api/v1/projects/:projectId/files", "phase30a-project-files", "aggregates direct task,", [200, 400, 403, 404], "非公開ファイル除外後の2件を1件ずつ取得・終端null"],
  ["GET /api/v1/tasks/:taskId/attachments", "stage5b-37-accesskit", "enforces owner authz on", [200, 404], "添付元タスクの権限"],
  ["GET /api/v1/approval-requests", "h2-p1-approval-api", "records each denied approval", [200, 403, 404], "所属・申請一覧の権限"],
  ["GET /api/v1/change-set-requests", "h2-p1-approval-api", "records each denied approval", [404], "他組織の変更申請を秘匿"],
  ["GET /api/v1/change-set-requests", "i1b-change-set-u02", "requests a multi-field change set", [200], "変更申請の取得"],
  ["GET /api/v1/tasks/:taskRef/activity", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/approvals", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/comments", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/due-change-requests", "i1a-u01-due-change-http", "enforces authentication, tenant", [401, 404], "未認証・他組織を拒否"],
  ["GET /api/v1/tasks/:taskRef/due-change-requests", "i1a-u01-due-change-http", "serializes duplicate due requests (keyed=true)", [200], "期限変更の取得"],
  ["GET /api/v1/tasks/:taskRef/due-change-requests", "i1a-u01-due-change-http", "serializes duplicate due requests (keyed=false)", [200], "期限変更の取得"],
  ["GET /api/v1/tasks/:taskRef/followers", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/reactions", "phase28b-rich-text-reactions", "enforces reactions authz (404", [200], "閲覧者のreactedByMe"],
  ["GET /api/v1/tasks/:taskRef/timeline", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/timeline", "stage35-task-timeline", "upgrades cleanly from v22 to v23", [200, 400, 410], "非表示行除外・カーソル往復"],
  ["GET /api/v1/tasks/:taskRef/timeline/newer", "stage35-task-timeline", "upgrades cleanly from v22 to v23", [200, 400, 404], "非表示行除外・hasNewer・逆方向の復元"],
  ["GET /api/v1/tasks/:taskRef/timeline/summary", "stage35-task-timeline", "upgrades cleanly from v22 to v23", [200, 400, 404], "表示行と種別別件数・期間境界"],
  ["GET /api/v1/workspaces/:workspaceId/home", "stage3-20-collaboration-workbench-mcp", "computes Inbox/My tasks/Home in", [200], "期限と閲覧範囲"],
  ["GET /api/v1/workspaces/:workspaceId/trash", "stage3-20-collaboration-workbench-mcp", "filters, restores and purges", [200], "削除済み対象の絞り込み"],
  ["GET /api/v1/projects/:projectId/cycles", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/triage", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/triage", "stage5a-34-project-lifecycle", "returns only the requested triage", [200], "2ページの件数と元記録・終端null"],
  ["GET /api/v1/tasks/:taskId/github-links", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskId/similar", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/messages", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/messages", "phase30b-project-messages", "covers T1-T6/T8 regressions: inbox", [200, 400], "101件を100件と1件に分割・終端null"],
  ["GET /api/v1/notes/:noteId/revisions", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/workspaces/:workspaceId/notes", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["GET /api/v1/workspaces/:workspaceId/notes/search", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["GET /api/v1/workspaces/:workspaceId/notes/search", "stage5b-37-accesskit", "refills paginated note search", [200], "上位の非公開項目を除外後に補充"],
  ["GET /api/v1/workspaces/:workspaceId/pages/suggest", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["GET /api/v1/workspaces/:workspaceId/capacities", "stage5b-39-portfolios-capacity", "enforces user capacity RBAC,", [200], "キャパシティの取得"],
  ["GET /api/v1/workspaces/:workspaceId/investment-queue", "stage5b-39-portfolios-capacity", "freezes approvals, rechecks", [200], "審査・差し戻し・期限別キュー"],
  ["GET /api/v1/workspaces/:workspaceId/portfolio-outlook", "stage5b-39-portfolios-capacity", "restricts quarterly comparisons,", [200, 404], "非公開の四半期見通し"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios", "stage5b-39-portfolios-capacity", "supports portfolio CRUD,", [200, 404], "非公開プロジェクトID除外"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary", "stage5b-39-portfolios-capacity", "restricts quarterly comparisons,", [200, 404], "非公開の比較内容を秘匿"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup", "stage5b-39-portfolios-capacity", "supports portfolio CRUD,", [200], "非公開タスク追加後も閲覧者の集計値不変"],
  ["GET /api/v1/workspaces/:workspaceId/workload", "stage5b-39-portfolios-capacity", "groups work by due week, charging", [200, 400], "週別負荷と不正条件"],
  ["GET /api/v1/workspaces/:workspaceId/requests", "stage5b-39-portfolios-capacity", "keeps private reports and drafts", [200], "受付での非公開報告・下書きの除外"],
  ["GET /api/v1/projects/:projectId/overview", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/planning", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings", "stage5b-39-portfolios-capacity", "pins weekly sources, expires", [200], "公開後の閲覧範囲再評価"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery", "stage5b-39-portfolios-capacity", "keeps old submissions private", [200, 404], "所有者変更後の旧申請"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter", "stage5b-39-portfolios-capacity", "restricts quarterly comparisons,", [200, 404], "非公開の投資計画"],
  ["GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow", "stage5b-39-portfolios-capacity", "freezes approvals, rechecks", [200, 404], "審査時の閲覧範囲再評価"],
  ["GET /api/v1/projects/:projectId/views", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/project-templates/:templateId/versions", "v62-backup-restore", "preserves all v47-v62 tables,", [200], "復元後の版番号1・2"],
  ["GET /api/v1/projects/:projectId/custom-fields", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/dependencies", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/projects/:projectId/sections", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/tasks/:taskRef/dependencies", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["GET /api/v1/workspaces/:workspaceId/custom-fields", "stage5b-38-custom-fields", "supports CRUD, options cleanup,", [200], "ライブラリ項目の取得"],
  ["GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact", "stage5b-38-custom-fields", "supports CRUD, options cleanup,", [200, 403], "影響範囲の取得権限"],
  ["GET /api/v1/workspaces/:workspaceId/project-templates", "stage5a-35-templates", "snapshots projects (including Dev", [200], "テンプレート一覧の取得"],
  ["GET /api/v1/workspaces/:workspaceId/projects", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["GET /api/v1/workspaces/:workspaceId/task-templates", "stage5a-35-templates", "supports TaskTemplate CRUD,", [200, 403], "テンプレートの分離"],
  ["GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox", "phase37-e-worker-inbox", "37-E shows due waits and preserves", [200], "見直し日到達・結果本文なし"],
  ["MCP get_portfolio_rollup", "stage5b-39-portfolios-capacity", "enforces user capacity RBAC,", [200], "未完了タスク数4"],
  ["MCP get_workspace_member_availability", "stage5b-41-profile-ooo-otel", "edits user profile, toggles OOO", [200], "メンバーの不在状況"],
  ["MCP get_workspace_workload", "stage5b-39-portfolios-capacity", "enforces user capacity RBAC,", [200], "負荷超過メンバー数1"],
  ["MCP list_attachments", "stage3-hardening", "exposes symmetric MCP tools for", [200], "添付1件・ID・URL"],
  ["MCP list_custom_fields", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_note_revisions", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_notes", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["MCP list_portfolios", "stage5b-39-portfolios-capacity", "enforces user capacity RBAC,", [200], "ポートフォリオ一覧の取得"],
  ["MCP list_project_members", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_project_sections", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_project_views", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_projects", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["MCP list_task_activity", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_task_approvals", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_task_comments", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_task_dependencies", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_task_github_links", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_templates", "stage5a-35-templates", "exposes list_templates,", [200], "タスク・プロジェクト両テンプレートのID"],
  ["MCP list_trash", "stage3-20-collaboration-workbench-mcp", "exposes symmetric MCP tools for", [200], "復元後の空一覧"],
  ["MCP list_triage_tasks", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200, 404], "非公開の同一対象を管理者と未参加者で比較"],
  ["MCP list_triage_tasks", "stage5a-34-project-lifecycle", "returns only the requested triage", [200], "HTTPと同一の2ページ目・件数・元記録なし"],
  ["MCP list_workspace_members", "stage3-20-collaboration-workbench-mcp", "exposes symmetric MCP tools for", [200], "所属メンバーのID"],
  ["MCP search_notes", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
  ["MCP search_tasks", "stage5a-34-project-lifecycle", "#199 5R compares scoped lists for", [200], "非公開項目を結果から除外"],
];

export function renderListReview(paired) {
  const scope = readScope().filter(r => r.group === "一覧・集計" && !individuallyReviewed(r.key));
  const keys = new Set(listChecks.map(([key]) => key));
  if (scope.length !== keys.size || scope.some(r => !keys.has(r.key))) throw Error("5R inventory drift");
  const lines = listChecks.map(([key, suite, prefix, codes, condition]) => {
    const file = "tests/contracts/" + suite + ".test.ts";
    const cases = paired(key).filter(c => c.file === file && c.name.split(" > ").at(-1).startsWith(prefix));
    if (cases.length !== 1 || !codes.every(code => cases[0].codes.includes(code)))
      throw Error("Missing or ambiguous evidence: " + key + " " + prefix);
    return `| \`${key}\` | ${condition} | [${prefix}](../${file}) | ${codes.join(", ")} |`;
  });
  return [
    "# #199 第5R段階 一覧・集計の照合", "",
    `${keys.size}操作・${lines.length}条件。[判定方法と確認範囲](issue199-5r-review.md)`, "",
    "| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |",
    "|---|---|---|---|", ...lines,
  ].join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { record, paired } = collectReads();
  readObservations(process.argv[2], record);
  process.stdout.write(renderListReview(paired));
}
