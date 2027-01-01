# #199 第5U段階 拒否時の比較と登録監査

[比較対象・個別監査の判定](issue199-5u-review.md)

公開・対象外 9、権限・秘匿応答 110、拒否応答未照合 26、比較あり 13。共通比較外の登録監査は延べ20件。

| 操作 | 比較区分 | 判定 | 両DB共通比較 | 共通比較外の登録監査（成功を含む） |
|---|---|---|---|---|
| `GET /.well-known/oauth-authorization-server` | 公開範囲 | 公開・対象外 | — | — |
| `GET /.well-known/oauth-authorization-server/api/auth` | 公開範囲 | 公開・対象外 | — | — |
| `GET /.well-known/oauth-protected-resource` | 公開範囲 | 公開・対象外 | — | — |
| `GET /.well-known/oauth-protected-resource/mcp` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/auth/profile` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/health` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/me` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/replay-policy` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/workspaces/:workspaceId/membership` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /healthz` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/admin/accesskit/status` | 役割・設定 | 権限・秘匿応答 | — | admin.accesskit_status.read.denied |
| `GET /api/v1/admin/audit-backpressure` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/admin/settings/signup-policy` | 役割・設定 | 権限・秘匿応答 | — | instance.signup_policy.read.denied |
| `GET /api/v1/bootstrap/status` | 公開範囲 | 公開・対象外 | — | — |
| `GET /api/v1/projects/:projectId/members` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/business-apps` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/invitations` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/members` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/executions` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/proposals` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/ai/settings` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/attachments/:attachmentId` | 対象秘匿 | 権限・秘匿応答 | — | attachment.download.denied / attachment.downloaded |
| `GET /api/v1/notes/:noteId/attachments` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/files` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskId/attachments` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/audit/events` | 役割・設定 | 比較あり | 403 audit.read.denied | — |
| `GET /api/v1/workspaces/:workspaceId/audit/export` | 役割・設定 | 比較あり | 403 audit.read.denied | audit.exported |
| `GET /api/v1/workspaces/:workspaceId/audit/scope` | 役割・設定 | 比較あり | 403 audit.read.denied | — |
| `GET /api/v1/approval-delegations` | 本人限定 | 比較あり | 404 approval.delegation.list.denied | — |
| `GET /api/v1/approval-requests` | 一覧・集計 | 比較あり | 403 approval.list.denied / 404 approval.list.denied | — |
| `GET /api/v1/approval-requests/:requestId` | 対象秘匿 | 比較あり | 404 approval.read.denied | — |
| `GET /api/v1/approval-snapshots/:snapshotId` | 対象秘匿 | 権限・秘匿応答 | — | approval.snapshot.read.denied |
| `GET /api/v1/change-set-requests` | 一覧・集計 | 比較あり | 404 changeSet.list.denied | — |
| `GET /api/v1/change-set-requests/:operationId` | 対象秘匿 | 比較あり | 404 changeSet.read.denied | — |
| `GET /api/v1/tasks/:taskRef/activity` | 一覧・集計 | 権限・秘匿応答 | — | task.activity.read.denied |
| `GET /api/v1/tasks/:taskRef/approvals` | 一覧・集計 | 権限・秘匿応答 | — | task.approval.read.denied |
| `GET /api/v1/tasks/:taskRef/comments` | 一覧・集計 | 権限・秘匿応答 | — | task.comment.read.denied |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | 一覧・集計 | 比較あり | 404 dueChange.read.denied | — |
| `GET /api/v1/tasks/:taskRef/followers` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskRef/reactions` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskRef/timeline` | 一覧・集計 | 権限・秘匿応答 | — | task.timeline.read.denied |
| `GET /api/v1/tasks/:taskRef/timeline/newer` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` | 対象秘匿 | 権限・秘匿応答 | — | task.timeline.submission.read.denied |
| `GET /api/v1/tasks/:taskRef/timeline/summary` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/home` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/inbox/unread-count` | 本人限定 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/my-tasks` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/trash` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/tasks/:taskRef/timeline/bookmark` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/dashboard` | 一覧・集計 | 比較あり | 404 監査増分なし | — |
| `GET /api/v1/projects/:projectId/dashboard/layout` | 対象秘匿 | 比較あり | 404 監査増分なし | — |
| `GET /api/v1/projects/:projectId/cycles` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/github-webhook` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/github-webhook/deliveries` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/triage` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskId/github-links` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskId/similar` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/integrations/v1/tasks` | 連携・AI | 拒否応答未照合 | — | — |
| `GET /api/integrations/v1/tasks/:id` | 連携・AI | 権限・秘匿応答 | — | business_app.access.allowed |
| `GET /api/v1/projects/:projectId/messages` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/messages/:messageId` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/notes/:noteId` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/notes/:noteId/revisions` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/notes/:noteId/revisions/:revisionId` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/notes` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/pages/suggest` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/deliveries` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/preferences` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/capacities` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/investment-queue` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolio-outlook` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/workload` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/requests` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/projects/:projectId/overview` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/planning` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | 一覧・集計 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/me/profile` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/events` | 購読取消 | 権限・秘匿応答 | — | realtime.subscribe.denied |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/schedules` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/schedules/:jobId/runs` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/me/preferences` | 本人限定 | 拒否応答未照合 | — | — |
| `GET /api/v1/projects/:projectId/views` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/personal-lists` | 本人限定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/project-templates/:templateId/versions` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/clone-preview` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/custom-fields` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/dependencies` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/projects/:projectId/dev-settings` | 役割・設定 | 権限・秘匿応答 | — | project.dev_settings.read.denied |
| `GET /api/v1/projects/:projectId/sections` | 一覧・集計 | 権限・秘匿応答 | — | project.section.read.denied |
| `GET /api/v1/projects/:projectId/tasks` | 一覧・集計 | 比較あり | 401 auth.failed / 404 project.tasks.read.denied | — |
| `GET /api/v1/projects/:projectId/template-preview` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskId/recurrence` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/tasks/:taskRef` | 対象秘匿 | 比較あり | 404 task.read.denied | — |
| `GET /api/v1/tasks/:taskRef/dependencies` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/favorites` | 本人限定 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/me/recents` | 本人限定 | 拒否応答未照合 | — | — |
| `GET /api/v1/workspaces/:workspaceId/project-templates` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/projects` | 一覧・集計 | 権限・秘匿応答 | — | project.list.denied |
| `GET /api/v1/workspaces/:workspaceId/projects/:projectRef` | 対象秘匿 | 権限・秘匿応答 | — | project.read.denied |
| `GET /api/v1/workspaces/:workspaceId/search` | 一覧・集計 | 権限・秘匿応答 | — | workspace.search.denied |
| `GET /api/v1/workspaces/:workspaceId/settings` | 役割・設定 | 権限・秘匿応答 | — | workspace.settings.read.denied |
| `GET /api/v1/workspaces/:workspaceId/task-templates` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:taskRef` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/search` | 一覧・集計 | 権限・秘匿応答 | — | task.search.denied |
| `GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:id/worker` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/workers` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/v1/workspaces/:workspaceId/workers/audit` | 役割・設定 | 権限・秘匿応答 | — | — |
| `GET /api/worker/v1/operations/:key` | 連携・AI | 権限・秘匿応答 | — | — |
| `GET /api/worker/v1/projects/:projectId/access` | 連携・AI | 権限・秘匿応答 | — | — |
| `GET /api/worker/v1/tasks` | 連携・AI | 拒否応答未照合 | — | — |
| `MCP find_similar_tasks` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP get_my_profile` | 本人限定 | 権限・秘匿応答 | — | — |
| `MCP get_note` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `MCP get_portfolio_rollup` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP get_project` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `MCP get_task` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `MCP get_task_recurrence` | 対象秘匿 | 権限・秘匿応答 | — | — |
| `MCP get_workspace_member_availability` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP get_workspace_workload` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP list_attachments` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_custom_fields` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_inbox` | 本人限定 | 権限・秘匿応答 | — | — |
| `MCP list_note_revisions` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_notes` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP list_portfolios` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP list_project_cycles` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_project_members` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_project_sections` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_project_views` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_projects` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_task_activity` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_task_approvals` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_task_comments` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_task_dependencies` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_task_github_links` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_tasks` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_templates` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP list_trash` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP list_triage_tasks` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP list_workspace_members` | 一覧・集計 | 権限・秘匿応答 | — | — |
| `MCP search_notes` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP search_tasks` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP search_workspace` | 一覧・集計 | 拒否応答未照合 | — | — |
| `MCP whoami` | 本人限定 | 権限・秘匿応答 | — | — |
