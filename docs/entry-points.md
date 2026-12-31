# 入口台帳の登録一覧

[認証方式と業務処理](project-profile.md#entry-points)を参照。HTTP行はメソッド、パス、登録時の識別子を示します。ハンドラー内部の認証・認可は別途レビューします。

## index.ts

```text
GET /
GET /assets/:file
GET /automation
GET /automation/review
GET /automation/review.js
GET /automation/studio
GET /automation/studio.js
GET /chunks/:file
GET /favicon.ico
GET /oauth/consent
GET /oauth/consent/
GET /projects/:projectId/automation
GET /shell.css
GET /shell.js
ROUTE / apiApp
USE /api/*
```

## app.ts

```text
ALL /api/auth/*
ALL /mcp
ALL /mcp/*
GET /.well-known/oauth-authorization-server
GET /.well-known/oauth-authorization-server/api/auth
GET /.well-known/oauth-protected-resource
GET /.well-known/oauth-protected-resource/mcp
GET /api/v1/auth/profile
GET /api/v1/health
GET /api/v1/me requireSession
GET /api/v1/replay-policy
GET /api/v1/workspaces/:workspaceId/membership requireSession
GET /healthz
POST /api/integrations/oauth/token
ROUTE / api
USE *
USE /api/auth/enterprise/break-glass mutatingApiGuard
USE /api/auth/enterprise/break-glass trustedOriginMiddleware
USE /api/auth/sign-out mutatingApiGuard
USE /api/auth/sign-out trustedOriginMiddleware
USE /api/v1/* mutatingApiGuard
USE /api/v1/* trustedOriginMiddleware
```

## routes/admin.ts

```text
DELETE /api/v1/projects/:projectId/members/:userId requireSessionWithCore requireNoInputFields
DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId requireSessionWithCore requireNoInputFields
DELETE /api/v1/workspaces/:workspaceId/members/:userId requireSessionWithCore requireNoInputFields
GET /api/v1/admin/accesskit/status requireSessionWithCore
GET /api/v1/admin/audit-backpressure requireSessionWithCore
GET /api/v1/admin/settings/signup-policy requireSessionWithCore
GET /api/v1/bootstrap/status
GET /api/v1/projects/:projectId/members requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/business-apps requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/invitations requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/members requireSessionWithCore
PATCH /api/v1/admin/settings/signup-policy requireSessionWithCore
PATCH /api/v1/projects/:projectId/lead requireSessionWithCore
PATCH /api/v1/projects/:projectId/members/:userId requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/business-apps/:appId requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/members/:userId requireSessionWithCore
POST /api/v1/auth/password-reset/complete
POST /api/v1/bootstrap/admin
POST /api/v1/invitations/accept
POST /api/v1/projects/:projectId/members requireSessionWithCore
POST /api/v1/projects/:projectId/statuses requireSessionWithCore
POST /api/v1/workspaces requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/business-apps requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/invitations requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/members requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/members/:userId/disable requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/members/:userId/enable requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/members/:userId/password-reset-token requireSessionWithCore
```

## routes/ai.ts

```text
GET /api/v1/workspaces/:workspaceId/ai/executions requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/ai/proposals requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/ai/settings requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/ai/settings requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/ai/automation-rule-draft requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/ai/connection-test requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/ai/note-draft requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/ai/search-assist requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/ai/task-summary requireSessionWithCore
```

## routes/attachments.ts

```text
DELETE /api/v1/attachments/:attachmentId requireSessionWithCore
GET /api/v1/attachments/:attachmentId requireSessionWithCore
GET /api/v1/notes/:noteId/attachments requireSessionWithCore
GET /api/v1/projects/:projectId/files requireSessionWithCore
GET /api/v1/tasks/:taskId/attachments requireSessionWithCore
POST /api/v1/attachments requireSessionWithCore
POST /api/v1/attachments/:attachmentId/restore requireSessionWithCore
```

## routes/audit.ts

```text
GET /api/v1/workspaces/:workspaceId/audit/events requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/audit/export requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/audit/scope requireSessionWithCore
```

## routes/automation.ts

```text
POST /api/v1/projects/:projectId/automation/:rule requireSessionWithCore applyRateLimit
```

## routes/collaboration.ts

```text
DELETE /api/v1/approval-delegations/:delegationId requireSessionWithCore requireNoInputFields
DELETE /api/v1/tasks/:taskRef/comments/:commentId requireSessionWithCore
DELETE /api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji requireSessionWithCore requireNoInputFields reactionsRateLimit
DELETE /api/v1/tasks/:taskRef/followers/:userId requireSessionWithCore requireNoInputFields
DELETE /api/v1/tasks/:taskRef/reactions/:emoji requireSessionWithCore requireNoInputFields reactionsRateLimit
DELETE /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId requireSessionWithCore requireNoInputFields
GET /api/v1/approval-delegations requireSessionWithCore
GET /api/v1/approval-requests requireSessionWithCore
GET /api/v1/approval-requests/:requestId requireSessionWithCore
GET /api/v1/approval-snapshots/:snapshotId requireSessionWithCore
GET /api/v1/change-set-requests requireSessionWithCore
GET /api/v1/change-set-requests/:operationId requireSessionWithCore
GET /api/v1/tasks/:taskRef/activity requireSessionWithCore
GET /api/v1/tasks/:taskRef/approvals requireSessionWithCore
GET /api/v1/tasks/:taskRef/comments requireSessionWithCore
GET /api/v1/tasks/:taskRef/due-change-requests requireSessionWithCore
GET /api/v1/tasks/:taskRef/followers requireSessionWithCore
GET /api/v1/tasks/:taskRef/reactions requireSessionWithCore
GET /api/v1/tasks/:taskRef/timeline requireSessionWithCore
GET /api/v1/tasks/:taskRef/timeline/newer requireSessionWithCore
GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId requireSessionWithCore
GET /api/v1/tasks/:taskRef/timeline/summary requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/home requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/inbox requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/inbox/unread-count requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/my-tasks requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/trash requireSessionWithCore
GET,PUT /api/v1/tasks/:taskRef/timeline/bookmark requireSessionWithCore
PATCH /api/v1/tasks/:taskRef/comments/:commentId requireSessionWithCore
POST /api/v1/approval-delegations requireSessionWithCore
POST /api/v1/approval-requests/:requestId/answer requireSessionWithCore
POST /api/v1/approval-requests/:requestId/reassign requireSessionWithCore
POST /api/v1/due-change-requests/:operationId/withdraw requireSessionWithCore
POST /api/v1/tasks/:taskRef/approvals requireSessionWithCore
POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel requireSessionWithCore
POST /api/v1/tasks/:taskRef/approvals/:approvalId/decide requireSessionWithCore
POST /api/v1/tasks/:taskRef/comments requireSessionWithCore
POST /api/v1/tasks/:taskRef/comments/:commentId/reactions requireSessionWithCore reactionsRateLimit
POST /api/v1/tasks/:taskRef/due-change-requests requireSessionWithCore
POST /api/v1/tasks/:taskRef/followers requireSessionWithCore
POST /api/v1/tasks/:taskRef/reactions requireSessionWithCore reactionsRateLimit
POST /api/v1/tasks/:taskRef/timeline/comments requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread requireSessionWithCore requireNoInputFields
POST /api/v1/workspaces/:workspaceId/inbox/read-all requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore requireSessionWithCore requireNoInputFields
PUT /api/v1/tasks/:taskRef/followers/me requireSessionWithCore
PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority requireSessionWithCore
```

## routes/dashboard.ts

```text
DELETE /api/v1/projects/:projectId/dashboard/layout requireSessionWithCore
GET /api/v1/projects/:projectId/dashboard requireSessionWithCore
GET /api/v1/projects/:projectId/dashboard/layout requireSessionWithCore
PUT /api/v1/projects/:projectId/dashboard/layout requireSessionWithCore
```

## routes/dev-flow.ts

```text
DELETE /api/v1/projects/:projectId/cycles/:cycleId requireSessionWithCore requireNoInputFields
DELETE /api/v1/projects/:projectId/github-webhook requireSessionWithCore requireNoInputFields
GET /api/v1/projects/:projectId/cycles requireSessionWithCore
GET /api/v1/projects/:projectId/github-webhook requireSessionWithCore
GET /api/v1/projects/:projectId/github-webhook/deliveries requireSessionWithCore
GET /api/v1/projects/:projectId/triage requireSessionWithCore
GET /api/v1/tasks/:taskId/github-links requireSessionWithCore
GET /api/v1/tasks/:taskId/similar requireSessionWithCore
PATCH /api/v1/projects/:projectId/cycles/:cycleId requireSessionWithCore
POST /api/v1/projects/:projectId/cycles requireSessionWithCore
POST /api/v1/projects/:projectId/cycles/:cycleId/complete requireSessionWithCore
POST /api/v1/projects/:projectId/similar-tasks requireSessionWithCore
POST /api/v1/projects/:projectId/triage/:taskId/decide requireSessionWithCore
POST /api/webhooks/github/:webhookId
PUT /api/v1/projects/:projectId/github-webhook requireSessionWithCore
```

## routes/integration-tasks.ts

```text
GET /api/integrations/v1/tasks read
GET /api/integrations/v1/tasks/:id read
POST /api/integrations/v1/tasks
POST /api/integrations/v1/tasks/:id/source-state
```

## routes/messages.ts

```text
DELETE /api/v1/projects/:projectId/messages/:messageId requireSessionWithCore
DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji requireSessionWithCore requireNoInputFields reactionsRateLimit
DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId requireSessionWithCore
DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji requireSessionWithCore requireNoInputFields reactionsRateLimit
GET /api/v1/projects/:projectId/messages requireSessionWithCore
GET /api/v1/projects/:projectId/messages/:messageId requireSessionWithCore
PATCH /api/v1/projects/:projectId/messages/:messageId requireSessionWithCore
PATCH /api/v1/projects/:projectId/messages/:messageId/replies/:replyId requireSessionWithCore
POST /api/v1/projects/:projectId/messages requireSessionWithCore
POST /api/v1/projects/:projectId/messages/:messageId/convert-to-task requireSessionWithCore
POST /api/v1/projects/:projectId/messages/:messageId/pin requireSessionWithCore
POST /api/v1/projects/:projectId/messages/:messageId/reactions requireSessionWithCore reactionsRateLimit
POST /api/v1/projects/:projectId/messages/:messageId/replies requireSessionWithCore
POST /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions requireSessionWithCore reactionsRateLimit
```

## routes/notes.ts

```text
DELETE /api/v1/notes/:noteId requireSessionWithCore
GET /api/v1/notes/:noteId requireSessionWithCore
GET /api/v1/notes/:noteId/revisions requireSessionWithCore
GET /api/v1/notes/:noteId/revisions/:revisionId requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/notes requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/notes/search requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/pages/suggest requireSessionWithCore
PATCH /api/v1/notes/:noteId requireSessionWithCore
POST /api/v1/notes/:noteId/revisions/:revisionId/restore requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/notes requireSessionWithCore
```

## routes/notifications.ts

```text
GET /api/v1/workspaces/:workspaceId/notifications/deliveries requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/notifications/preferences requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/notifications/preferences requireSessionWithCore applyRateLimit
POST /api/v1/workspaces/:workspaceId/notifications/bounces requireSessionWithCore applyRateLimit
```

## routes/portfolios.ts

```text
DELETE /api/v1/workspaces/:workspaceId/portfolios/:portfolioId requireSessionWithCore requireNoInputFields
GET /api/v1/workspaces/:workspaceId/capacities requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/investment-queue requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/portfolio-outlook requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/portfolios requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/workload requireSessionWithCore
GET,POST /api/v1/workspaces/:workspaceId/requests requireSessionWithCore
GET,PUT /api/v1/projects/:projectId/overview requireSessionWithCore
GET,PUT /api/v1/projects/:projectId/planning requireSessionWithCore
GET,PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings requireSessionWithCore
GET,PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery requireSessionWithCore
GET,PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter requireSessionWithCore
GET,PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/portfolios/:portfolioId requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/portfolios requireSessionWithCore
PUT /api/v1/workspaces/:workspaceId/capacities/:userId requireSessionWithCore
PUT /api/v1/workspaces/:workspaceId/portfolio-memberships requireSessionWithCore
PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/projects requireSessionWithCore
```

## routes/profile.ts

```text
GET /api/v1/me/profile requireSessionWithCore
PATCH /api/v1/me/profile requireSessionWithCore
PUT /api/v1/me/out-of-office requireSessionWithCore
```

## routes/realtime.ts

```text
GET /api/v1/workspaces/:workspaceId/events requireSessionWithCore
```

## routes/rules.ts

```text
GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/rules/publish requireSessionWithCore
```

## routes/schedules.ts

```text
DELETE /api/v1/projects/:projectId/schedules/:jobId requireSessionWithCore requireNoInputFields applyRateLimit
GET /api/v1/projects/:projectId/schedules requireSessionWithCore
GET /api/v1/projects/:projectId/schedules/:jobId/runs requireSessionWithCore
PATCH /api/v1/projects/:projectId/schedules/:jobId requireSessionWithCore applyRateLimit
POST /api/v1/projects/:projectId/schedules requireSessionWithCore applyRateLimit
```

## routes/ui-preferences.ts

```text
DELETE /api/v1/projects/:projectId/views/:tabId requireSessionWithCore
GET /api/v1/me/preferences requireSessionWithCore
GET /api/v1/projects/:projectId/views requireSessionWithCore
GET,PUT /api/v1/workspaces/:workspaceId/me/personal-lists requireSessionWithCore
PATCH /api/v1/me/preferences requireSessionWithCore
PATCH /api/v1/projects/:projectId/views/:tabId requireSessionWithCore
POST /api/v1/projects/:projectId/views requireSessionWithCore
POST /api/v1/projects/:projectId/views/reorder requireSessionWithCore
PUT /api/v1/projects/:projectId/views/settings requireSessionWithCore
```

## routes/work.ts

```text
DELETE /api/v1/project-templates/:templateId requireSessionWithCore
DELETE /api/v1/projects/:projectId requireSessionWithCore
DELETE /api/v1/projects/:projectId/custom-fields/:fieldId requireSessionWithCore
DELETE /api/v1/projects/:projectId/sections/:sectionId requireSessionWithCore sectionRateLimit
DELETE /api/v1/projects/:projectId/statuses/:statusId requireSessionWithCore
DELETE /api/v1/task-templates/:templateId requireSessionWithCore
DELETE /api/v1/tasks/:taskId/recurrence requireSessionWithCore
DELETE /api/v1/tasks/:taskRef requireSessionWithCore requireNoInputFields
DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId requireSessionWithCore
DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId requireSessionWithCore requireNoInputFields
DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId requireSessionWithCore requireNoInputFields
GET /api/v1/project-templates/:templateId/versions requireSessionWithCore
GET /api/v1/projects/:projectId/clone-preview requireSessionWithCore
GET /api/v1/projects/:projectId/custom-fields requireSessionWithCore
GET /api/v1/projects/:projectId/dependencies requireSessionWithCore
GET /api/v1/projects/:projectId/dev-settings requireSessionWithCore
GET /api/v1/projects/:projectId/sections requireSessionWithCore
GET /api/v1/projects/:projectId/tasks requireSessionWithCore
GET /api/v1/projects/:projectId/template-preview requireSessionWithCore
GET /api/v1/tasks/:taskId/recurrence requireSessionWithCore
GET /api/v1/tasks/:taskRef requireSessionWithCore
GET /api/v1/tasks/:taskRef/dependencies requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/custom-fields requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/me/favorites requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/me/recents requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/project-templates requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/projects requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/projects/:projectRef requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/search requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/settings requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/task-templates requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/tasks/:taskRef requireSessionWithCore
GET /api/v1/workspaces/:workspaceId/tasks/search requireSessionWithCore
PATCH /api/v1/project-templates/:templateId requireSessionWithCore
PATCH /api/v1/projects/:projectId requireSessionWithCore
PATCH /api/v1/projects/:projectId/custom-fields/:fieldId requireSessionWithCore
PATCH /api/v1/projects/:projectId/dev-settings requireSessionWithCore
PATCH /api/v1/projects/:projectId/sections/:sectionId requireSessionWithCore sectionRateLimit
PATCH /api/v1/projects/:projectId/statuses/:statusId requireSessionWithCore
PATCH /api/v1/task-templates/:templateId requireSessionWithCore
PATCH /api/v1/tasks/:taskRef requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/settings requireSessionWithCore
PATCH /api/v1/workspaces/:workspaceId/tasks/:taskRef requireSessionWithCore
POST /api/v1/projects/:projectId/archive requireSessionWithCore
POST /api/v1/projects/:projectId/clone requireSessionWithCore bulkRateLimit
POST /api/v1/projects/:projectId/csv-exports requireSessionWithCore bulkRateLimit
POST /api/v1/projects/:projectId/csv-exports/:exportId/download requireSessionWithCore bulkRateLimit
POST /api/v1/projects/:projectId/csv-exports/:exportId/generate requireSessionWithCore bulkRateLimit
POST /api/v1/projects/:projectId/custom-fields requireSessionWithCore
POST /api/v1/projects/:projectId/custom-fields/:fieldId/restore requireSessionWithCore
POST /api/v1/projects/:projectId/dev-settings/enable requireSessionWithCore
POST /api/v1/projects/:projectId/restore requireSessionWithCore
POST /api/v1/projects/:projectId/sections requireSessionWithCore sectionRateLimit
POST /api/v1/projects/:projectId/sections/:sectionId/reorder requireSessionWithCore sectionRateLimit
POST /api/v1/projects/:projectId/task-templates/:templateId/apply requireSessionWithCore
POST /api/v1/projects/:projectId/tasks requireSessionWithCore
POST /api/v1/projects/:projectId/tasks/bulk requireSessionWithCore bulkRateLimit
POST /api/v1/projects/:projectId/tasks/import-csv requireSessionWithCore bulkRateLimit
POST /api/v1/tasks/:taskRef/copy requireSessionWithCore
POST /api/v1/tasks/:taskRef/dependencies requireSessionWithCore
POST /api/v1/tasks/:taskRef/move requireSessionWithCore
POST /api/v1/tasks/:taskRef/placements requireSessionWithCore
POST /api/v1/tasks/:taskRef/reorder requireSessionWithCore
POST /api/v1/tasks/:taskRef/start requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/custom-fields requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/me/recents requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/me/sidebar-project-order requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/project-templates requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/project-templates/:templateId/apply requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/projects requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/task-templates requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder requireSessionWithCore
POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start requireSessionWithCore
PUT /api/v1/projects/:projectId/custom-fields/reorder requireSessionWithCore
PUT /api/v1/tasks/:taskId/custom-fields requireSessionWithCore
PUT /api/v1/tasks/:taskId/recurrence requireSessionWithCore
PUT /api/v1/workspaces/:workspaceId/me/favorites requireSessionWithCore
```

## routes/workers.ts

```text
GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox session
GET /api/v1/workspaces/:workspaceId/tasks/:id/worker session
GET /api/v1/workspaces/:workspaceId/workers session
GET /api/v1/workspaces/:workspaceId/workers/audit session
GET /api/worker/v1/operations/:key
GET /api/worker/v1/projects/:projectId/access
GET /api/worker/v1/tasks
POST /api/v1/workspaces/:workspaceId/tasks/:id/worker session
POST /api/v1/workspaces/:workspaceId/workers/extend session
POST /api/v1/workspaces/:workspaceId/workers/grant session
POST /api/v1/workspaces/:workspaceId/workers/register session
POST /api/v1/workspaces/:workspaceId/workers/restart session
POST /api/v1/workspaces/:workspaceId/workers/stop session
POST /api/worker/oauth/token
POST /api/worker/v1/tasks/:id/claim
POST /api/worker/v1/tasks/:id/draft
POST /api/worker/v1/tasks/:id/release
POST /api/worker/v1/tasks/:id/renew
POST /api/worker/v1/tasks/:id/result
POST /api/worker/v1/tasks/:id/resume
POST /api/worker/v1/tasks/:id/wait
USE *
```

## MCP

```text
apply_project_template prood:write
apply_task_template prood:write
complete_project_cycle prood:write
complete_task prood:write
create_custom_field prood:write
create_note prood:write
create_portfolio prood:write
create_project_cycle prood:write
create_project_section prood:write
create_project_view prood:write
create_task prood:write
create_task_comment prood:write
create_task_dependency prood:write
decide_task_approval prood:write
decide_triage_task prood:write
delete_note prood:write
delete_project_section prood:write
delete_project_view prood:write
delete_task_comment prood:write
delete_task_dependency prood:write
delete_task_recurrence prood:write
find_similar_tasks prood:read
get_my_profile prood:read
get_note prood:read
get_portfolio_rollup prood:read
get_project prood:read
get_task prood:read
get_task_recurrence prood:read
get_workspace_member_availability prood:read
get_workspace_workload prood:read
list_attachments prood:read
list_custom_fields prood:read
list_inbox prood:read
list_note_revisions prood:read
list_notes prood:read
list_portfolios prood:read
list_project_cycles prood:read
list_project_members prood:read
list_project_sections prood:read
list_project_views prood:read
list_projects prood:read
list_task_activity prood:read
list_task_approvals prood:read
list_task_comments prood:read
list_task_dependencies prood:read
list_task_github_links prood:read
list_tasks prood:read
list_templates prood:read
list_trash prood:read
list_triage_tasks prood:read
list_workspace_members prood:read
mark_inbox_read prood:write
move_task prood:write
purge_trash_item prood:write
reorder_project_section prood:write
reorder_project_views prood:write
request_task_approval prood:write
request_task_change_set prood:write
restore_note_revision prood:write
restore_trash_item prood:write
search_notes prood:read
search_tasks prood:read
search_workspace prood:read
set_portfolio_projects prood:write
set_task_custom_fields prood:write
start_task prood:write
update_custom_field prood:write
update_note prood:write
update_project prood:write
update_project_section prood:write
update_project_view prood:write
update_task prood:write
update_task_comment prood:write
upsert_task_recurrence prood:write
upsert_user_capacity prood:write
whoami prood:read
```

## Worker

```text
approval_expiry
automation
due_soon
email
outbox
recovery_export
retention
schedule
```
