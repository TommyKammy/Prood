# #199 第5T段階 読取・購読の横断照合

[判定方法・残課題](issue199-5t-review.md)。応答コードは観測値。無変更欄は共通比較で自動照合できた条件のみ。

| 操作 | 根拠 | 両DB共通応答 | 公開内容または5T検査条件 | 登録監査 | 拒否時の無変更 |
|---|---|---|---|---|---|
| `GET /.well-known/oauth-authorization-server` | [5S](../tests/contracts/mcp-oauth.test.ts) | 200 | OAuth公開項目・発行者・認可URL・S256 | — | — |
| `GET /.well-known/oauth-authorization-server/api/auth` | [5S](../tests/contracts/mcp-oauth.test.ts) | 200 | 認可サーバーの別名と正規応答が一致 | — | — |
| `GET /.well-known/oauth-protected-resource` | [5S](../tests/contracts/mcp-oauth.test.ts) | 200 | 対象・認可サーバー・スコープ・送信方法 | — | — |
| `GET /.well-known/oauth-protected-resource/mcp` | [5S](../tests/contracts/mcp-oauth.test.ts) | 200 | MCP用別名も同じ公開項目 | — | — |
| `GET /api/v1/auth/profile` | [5S](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 認証方式・初期化前後・キャッシュ禁止 | — | — |
| `GET /api/v1/health` | [5S](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 状態・DB種別・契約版・言語・時刻 | — | — |
| `GET /api/v1/me` | [5Q](issue199-5q-operations.md) | 200, 401, 403 | — | — | — |
| `GET /api/v1/replay-policy` | [5S](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 形式・世代・時刻・切替3種・キャッシュ禁止 | — | — |
| `GET /api/v1/workspaces/:workspaceId/membership` | [5Q](issue199-5q-operations.md) | 200, 401, 403 | — | — | — |
| `GET /healthz` | [5S](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 状態・DB種別のみ | — | — |
| `GET /api/v1/admin/accesskit/status` | [5P](issue199-5p-operations.md) | 200, 401, 403 | — | admin.accesskit_status.read.denied | — |
| `GET /api/v1/admin/audit-backpressure` | [5P](issue199-5p-operations.md) | 200, 403 | — | — | — |
| `GET /api/v1/admin/settings/signup-policy` | [5P](issue199-5p-operations.md) | 200, 403 | — | instance.signup_policy.read.denied | — |
| `GET /api/v1/bootstrap/status` | [5S](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 契約版と初期化前後のフラグ・キャッシュ禁止 | — | — |
| `GET /api/v1/projects/:projectId/members` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/business-apps` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/invitations` | [5P](issue199-5p-operations.md) | 200, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/members` | [5R](issue199-5r-operations.md) | 200, 403 | [所属外を拒否・加入後に許可](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/executions` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/proposals` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/settings` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/attachments/:attachmentId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | attachment.download.denied / attachment.downloaded | — |
| `GET /api/v1/notes/:noteId/attachments` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/files` | [5R](issue199-5r-operations.md) | 200, 400, 403, 404 | — | — | — |
| `GET /api/v1/tasks/:taskId/attachments` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/audit/events` | [5P](issue199-5p-operations.md) | 200, 403 | — | audit.read.denied | 403 audit.read.denied |
| `GET /api/v1/workspaces/:workspaceId/audit/export` | [5P](issue199-5p-operations.md) | 200, 403 | — | audit.exported / audit.read.denied | 403 audit.read.denied |
| `GET /api/v1/workspaces/:workspaceId/audit/scope` | [5P](issue199-5p-operations.md) | 200, 403 | — | audit.read.denied | 403 audit.read.denied |
| `GET /api/v1/approval-delegations` | [5Q](issue199-5q-operations.md) | 200, 401, 404 | — | approval.delegation.list.denied | 404 approval.delegation.list.denied |
| `GET /api/v1/approval-requests` | [5R](issue199-5r-operations.md) | 200, 400, 403, 404 | — | approval.list.denied | 403 approval.list.denied / 404 approval.list.denied |
| `GET /api/v1/approval-requests/:requestId` | [5Q](issue199-5q-operations.md) | 200, 403, 404 | — | approval.read.denied | 404 approval.read.denied |
| `GET /api/v1/approval-snapshots/:snapshotId` | [5Q](issue199-5q-operations.md) | 200, 403 | — | approval.snapshot.read.denied | — |
| `GET /api/v1/change-set-requests` | [5R](issue199-5r-operations.md) | 200, 404 | — | changeSet.list.denied | 404 changeSet.list.denied |
| `GET /api/v1/change-set-requests/:operationId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | changeSet.read.denied | 404 changeSet.read.denied |
| `GET /api/v1/tasks/:taskRef/activity` | [5R](issue199-5r-operations.md) | 200, 404 | — | task.activity.read.denied | — |
| `GET /api/v1/tasks/:taskRef/approvals` | [5R](issue199-5r-operations.md) | 200, 404 | — | task.approval.read.denied | — |
| `GET /api/v1/tasks/:taskRef/comments` | [5R](issue199-5r-operations.md) | 200, 404 | — | task.comment.read.denied | — |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | [5R](issue199-5r-operations.md) | 200, 401, 404 | — | dueChange.read.denied | 404 dueChange.read.denied |
| `GET /api/v1/tasks/:taskRef/followers` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/tasks/:taskRef/reactions` | [5R](issue199-5r-operations.md) | 200, 404 | [撤回後はリアクションを秘匿](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/tasks/:taskRef/timeline` | [5R](issue199-5r-operations.md) | 200, 400, 404, 410 | — | task.timeline.read.denied | — |
| `GET /api/v1/tasks/:taskRef/timeline/newer` | [5R](issue199-5r-operations.md) | 200, 400, 404 | — | — | — |
| `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | task.timeline.submission.read.denied | — |
| `GET /api/v1/tasks/:taskRef/timeline/summary` | [5R](issue199-5r-operations.md) | 200, 400, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/home` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox` | [5O](issue199-5o-operations.md) | 200, 400, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox/unread-count` | [5O](issue199-5o-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/my-tasks` | [5Q](issue199-5q-operations.md) | 200, 400, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/trash` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/tasks/:taskRef/timeline/bookmark` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/dashboard` | [5O](issue199-5o-operations.md) | 200, 400, 404 | — | — | 404 監査増分なし |
| `GET /api/v1/projects/:projectId/dashboard/layout` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | 404 監査増分なし |
| `GET /api/v1/projects/:projectId/cycles` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/github-webhook` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/github-webhook/deliveries` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/triage` | [5R](issue199-5r-operations.md) | 200, 400, 404 | — | — | — |
| `GET /api/v1/tasks/:taskId/github-links` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/tasks/:taskId/similar` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/integrations/v1/tasks` | [5P](issue199-5p-operations.md) | 200, 400, 429 | — | — | — |
| `GET /api/integrations/v1/tasks/:id` | [5P](issue199-5p-operations.md) | 200, 404, 429 | — | business_app.access.allowed | — |
| `GET /api/v1/projects/:projectId/messages` | [5R](issue199-5r-operations.md) | 200, 400, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/messages/:messageId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/notes/:noteId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/notes/:noteId/revisions` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/notes/:noteId/revisions/:revisionId` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/notes` | [5R](issue199-5r-operations.md) | 200, 400 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | [5R](issue199-5r-operations.md) | 200, 400 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/pages/suggest` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/deliveries` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/preferences` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/capacities` | [5R](issue199-5r-operations.md) | 200, 404 | [所属外に秘匿・加入後に許可](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/workspaces/:workspaceId/investment-queue` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolio-outlook` | [5R](issue199-5r-operations.md) | 200, 400, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/workload` | [5R](issue199-5r-operations.md) | 200, 400 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/requests` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/projects/:projectId/overview` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/planning` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/me/profile` | [5Q](issue199-5q-operations.md) | 200, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/events` | [5O](issue199-5o-operations.md) | 200, 403, 404 | — | realtime.subscribe.denied | — |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/schedules` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/schedules/:jobId/runs` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/me/preferences` | [5Q](issue199-5q-operations.md) | 200 | — | — | — |
| `GET /api/v1/projects/:projectId/views` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/personal-lists` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/project-templates/:templateId/versions` | [5R](issue199-5r-operations.md) | 200, 404 | [所属外と作成者以外の一般メンバーに秘匿](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/projects/:projectId/clone-preview` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/custom-fields` | [5R](issue199-5r-operations.md) | 200, 403, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/dependencies` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/projects/:projectId/dev-settings` | [5P](issue199-5p-operations.md) | 200, 404 | — | project.dev_settings.read.denied | — |
| `GET /api/v1/projects/:projectId/sections` | [5R](issue199-5r-operations.md) | 200, 404 | — | project.section.read.denied | — |
| `GET /api/v1/projects/:projectId/tasks` | [5O](issue199-5o-operations.md) | 200, 400, 401, 403, 404 | — | auth.failed / project.tasks.read.denied | 401 auth.failed / 404 project.tasks.read.denied |
| `GET /api/v1/projects/:projectId/template-preview` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/tasks/:taskId/recurrence` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/tasks/:taskRef` | [5Q](issue199-5q-operations.md) | 200, 403, 404, 409 | — | task.read.denied | 404 task.read.denied |
| `GET /api/v1/tasks/:taskRef/dependencies` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields` | [5R](issue199-5r-operations.md) | 200, 404 | [所属外に秘匿・加入後に許可](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact` | [5R](issue199-5r-operations.md) | 200, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/favorites` | [5Q](issue199-5q-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/recents` | [5Q](issue199-5q-operations.md) | 200 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/project-templates` | [5R](issue199-5r-operations.md) | 200, 403 | [所属外を拒否・加入後は共有分のみ](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/workspaces/:workspaceId/projects` | [5R](issue199-5r-operations.md) | 200, 403 | — | project.list.denied | — |
| `GET /api/v1/workspaces/:workspaceId/projects/:projectRef` | [5Q](issue199-5q-operations.md) | 200, 404 | — | project.read.denied | — |
| `GET /api/v1/workspaces/:workspaceId/search` | [5O](issue199-5o-operations.md) | 200, 400, 404 | — | workspace.search.denied | — |
| `GET /api/v1/workspaces/:workspaceId/settings` | [5P](issue199-5p-operations.md) | 200, 403 | — | workspace.settings.read.denied | — |
| `GET /api/v1/workspaces/:workspaceId/task-templates` | [5R](issue199-5r-operations.md) | 200, 403, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:taskRef` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/search` | [5O](issue199-5o-operations.md) | 200, 400, 403, 404 | — | task.search.denied | — |
| `GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | [5R](issue199-5r-operations.md) | 200, 404 | [撤回後はAI受信箱を秘匿](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:id/worker` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/workers` | [5P](issue199-5p-operations.md) | 200, 403 | — | — | — |
| `GET /api/v1/workspaces/:workspaceId/workers/audit` | [5P](issue199-5p-operations.md) | 200, 400, 403 | — | — | — |
| `GET /api/worker/v1/operations/:key` | [5P](issue199-5p-operations.md) | 200, 401, 404, 410 | — | — | — |
| `GET /api/worker/v1/projects/:projectId/access` | [5P](issue199-5p-operations.md) | 200, 404 | — | — | — |
| `GET /api/worker/v1/tasks` | [5P](issue199-5p-operations.md) | 200 | — | — | — |
| `MCP find_similar_tasks` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `MCP get_my_profile` | [5Q](issue199-5q-operations.md) | 200, 403 | — | — | — |
| `MCP get_note` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `MCP get_portfolio_rollup` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP get_project` | [5O](issue199-5o-operations.md) | 200, 404, 409 | — | — | — |
| `MCP get_task` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `MCP get_task_recurrence` | [5Q](issue199-5q-operations.md) | 200, 404 | — | — | — |
| `MCP get_workspace_member_availability` | [5R](issue199-5r-operations.md) | 200, 403 | [所属外を拒否・加入後にメンバーを表示](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `MCP get_workspace_workload` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP list_attachments` | [5R](issue199-5r-operations.md) | 200, 404 | [撤回後は添付を秘匿](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `MCP list_custom_fields` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_inbox` | [5Q](issue199-5q-operations.md) | 200, 403 | — | — | — |
| `MCP list_note_revisions` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_notes` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP list_portfolios` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP list_project_cycles` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `MCP list_project_members` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_project_sections` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_project_views` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_projects` | [5R](issue199-5r-operations.md) | 200, 403 | — | — | — |
| `MCP list_task_activity` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_task_approvals` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_task_comments` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_task_dependencies` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_task_github_links` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_tasks` | [5O](issue199-5o-operations.md) | 200, 404 | — | — | — |
| `MCP list_templates` | [5R](issue199-5r-operations.md) | 200 | [共有分だけを返し非公開IDを除外](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `MCP list_trash` | [5R](issue199-5r-operations.md) | 200 | [撤回後は対象の削除済みタスクを除外](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `MCP list_triage_tasks` | [5R](issue199-5r-operations.md) | 200, 404 | — | — | — |
| `MCP list_workspace_members` | [5R](issue199-5r-operations.md) | 200, 403 | [所属外を拒否・加入後にメンバーを表示](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | — | — |
| `MCP search_notes` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP search_tasks` | [5R](issue199-5r-operations.md) | 200 | — | — | — |
| `MCP search_workspace` | [5O](issue199-5o-operations.md) | 200 | — | — | — |
| `MCP whoami` | [5Q](issue199-5q-operations.md) | 200, 403, 503 | — | — | — |
