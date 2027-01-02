# #199 第5R段階 一覧・集計の照合

77操作・85条件。[判定方法と確認範囲](issue199-5r-review.md)

| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |
|---|---|---|---|
| `GET /api/v1/projects/:projectId/members` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/members` | メンバー一覧の取得 | [runs the full bootstrap →](../tests/contracts/stage2-12b-admin-members.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/ai/proposals` | 非公開の提案を除外してから上限を適用 | [reserves in-flight budget slots](../tests/contracts/stage4-26-ai-gateway.test.ts) | 200 |
| `GET /api/v1/notes/:noteId/attachments` | 添付元ノートの権限 | [enforces owner authz on](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/files` | 非公開ファイル除外後の2件を1件ずつ取得・終端null | [aggregates direct task,](../tests/contracts/phase30a-project-files.test.ts) | 200, 400, 403, 404 |
| `GET /api/v1/tasks/:taskId/attachments` | 添付元タスクの権限 | [enforces owner authz on](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 |
| `GET /api/v1/approval-requests` | 所属・申請一覧の権限 | [records each denied approval](../tests/contracts/h2-p1-approval-api.test.ts) | 200, 403, 404 |
| `GET /api/v1/change-set-requests` | 他組織の変更申請を秘匿 | [records each denied approval](../tests/contracts/h2-p1-approval-api.test.ts) | 404 |
| `GET /api/v1/change-set-requests` | 変更申請の取得 | [requests a multi-field change set](../tests/contracts/i1b-change-set-u02.test.ts) | 200 |
| `GET /api/v1/tasks/:taskRef/activity` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/approvals` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/comments` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | 未認証・他組織を拒否 | [enforces authentication, tenant](../tests/contracts/i1a-u01-due-change-http.test.ts) | 401, 404 |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | 期限変更の取得 | [serializes duplicate due requests (keyed=true)](../tests/contracts/i1a-u01-due-change-http.test.ts) | 200 |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | 期限変更の取得 | [serializes duplicate due requests (keyed=false)](../tests/contracts/i1a-u01-due-change-http.test.ts) | 200 |
| `GET /api/v1/tasks/:taskRef/followers` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/reactions` | 閲覧者のreactedByMe | [enforces reactions authz (404](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 200 |
| `GET /api/v1/tasks/:taskRef/timeline` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/timeline` | 非表示行除外・カーソル往復 | [upgrades cleanly from v22 to v23](../tests/contracts/stage35-task-timeline.test.ts) | 200, 400, 410 |
| `GET /api/v1/tasks/:taskRef/timeline/newer` | 非表示行除外・hasNewer・逆方向の復元 | [upgrades cleanly from v22 to v23](../tests/contracts/stage35-task-timeline.test.ts) | 200, 400, 404 |
| `GET /api/v1/tasks/:taskRef/timeline/summary` | 表示行と種別別件数・期間境界 | [upgrades cleanly from v22 to v23](../tests/contracts/stage35-task-timeline.test.ts) | 200, 400, 404 |
| `GET /api/v1/workspaces/:workspaceId/home` | 期限と閲覧範囲 | [computes Inbox/My tasks/Home in](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/trash` | 削除済み対象の絞り込み | [filters, restores and purges](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 |
| `GET /api/v1/projects/:projectId/cycles` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/triage` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/triage` | 2ページの件数と元記録・終端null | [returns only the requested triage](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/tasks/:taskId/github-links` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskId/similar` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/messages` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/messages` | 101件を100件と1件に分割・終端null | [covers T1-T6/T8 regressions: inbox](../tests/contracts/phase30b-project-messages.test.ts) | 200, 400 |
| `GET /api/v1/notes/:noteId/revisions` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/notes` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | 上位の非公開項目を除外後に補充 | [refills paginated note search](../tests/contracts/stage5b-37-accesskit.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/pages/suggest` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/capacities` | キャパシティの取得 | [enforces user capacity RBAC,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/investment-queue` | 審査・差し戻し・期限別キュー | [freezes approvals, rechecks](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/portfolio-outlook` | 非公開の四半期見通し | [restricts quarterly comparisons,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios` | 非公開プロジェクトID除外 | [supports portfolio CRUD,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary` | 非公開の比較内容を秘匿 | [restricts quarterly comparisons,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup` | 非公開タスク追加後も閲覧者の集計値不変 | [supports portfolio CRUD,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/workload` | 週別負荷と不正条件 | [groups work by due week, charging](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 400 |
| `GET /api/v1/workspaces/:workspaceId/requests` | 受付での非公開報告・下書きの除外 | [keeps private reports and drafts](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `GET /api/v1/projects/:projectId/overview` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/planning` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | 公開後の閲覧範囲再評価 | [pins weekly sources, expires](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | 所有者変更後の旧申請 | [keeps old submissions private](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | 非公開の投資計画 | [restricts quarterly comparisons,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | 審査時の閲覧範囲再評価 | [freezes approvals, rechecks](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/views` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/project-templates/:templateId/versions` | 復元後の版番号1・2 | [preserves all v47-v62 tables,](../tests/contracts/v62-backup-restore.test.ts) | 200 |
| `GET /api/v1/projects/:projectId/custom-fields` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/dependencies` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/sections` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/dependencies` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/custom-fields` | ライブラリ項目の取得 | [supports CRUD, options cleanup,](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact` | 影響範囲の取得権限 | [supports CRUD, options cleanup,](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/project-templates` | テンプレート一覧の取得 | [snapshots projects (including Dev](../tests/contracts/stage5a-35-templates.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/projects` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/task-templates` | テンプレートの分離 | [supports TaskTemplate CRUD,](../tests/contracts/stage5a-35-templates.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | 見直し日到達・結果本文なし | [37-E shows due waits and preserves](../tests/contracts/phase37-e-worker-inbox.test.ts) | 200 |
| `MCP get_portfolio_rollup` | 未完了タスク数4 | [enforces user capacity RBAC,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `MCP get_workspace_member_availability` | メンバーの不在状況 | [edits user profile, toggles OOO](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200 |
| `MCP get_workspace_workload` | 負荷超過メンバー数1 | [enforces user capacity RBAC,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `MCP list_attachments` | 添付1件・ID・URL | [exposes symmetric MCP tools for](../tests/contracts/stage3-hardening.test.ts) | 200 |
| `MCP list_custom_fields` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_note_revisions` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_notes` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP list_portfolios` | ポートフォリオ一覧の取得 | [enforces user capacity RBAC,](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 |
| `MCP list_project_members` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_project_sections` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_project_views` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_projects` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP list_task_activity` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_task_approvals` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_task_comments` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_task_dependencies` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_task_github_links` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_templates` | タスク・プロジェクト両テンプレートのID | [exposes list_templates,](../tests/contracts/stage5a-35-templates.test.ts) | 200 |
| `MCP list_trash` | 復元後の空一覧 | [exposes symmetric MCP tools for](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 |
| `MCP list_triage_tasks` | 非公開の同一対象を管理者と未参加者で比較 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP list_triage_tasks` | HTTPと同一の2ページ目・件数・元記録なし | [returns only the requested triage](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP list_workspace_members` | 所属メンバーのID | [exposes symmetric MCP tools for](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 |
| `MCP search_notes` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP search_tasks` | 非公開項目を結果から除外 | [#199 5R compares scoped lists for](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
