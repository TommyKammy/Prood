# Issue 199 第5N-15段階　59操作の両DB照合

[対象と判定](issue199-5n15-review.md)。区分は第5N-13終了時点。応答と比較は今回実行した試験のうち両DBで一致したもの。試験名は代表例。

## 共通比較登録外（23操作）

| 操作 | 両DBの応答 | 403・404の照合 | 監査名 | 他の無変更比較 | 試験例 |
|---|---|---|---|---|---|
| `POST /api/worker/oauth/token` | 200, 401 | 要個別確認 | — | — | [登録先](../tests/contracts/phase37-b-ai-workers.test.ts) |
| `MCP apply_project_template` | 200 | 要個別確認 | — | — | [登録先](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `MCP complete_project_cycle` | 200, 409 | 要個別確認 | — | — | [409 creates and completes a cycle and decides triage through MCP with displayed versions](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `MCP complete_task` | 200, 409 | 要個別確認 | — | 409 | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP create_portfolio` | 200, 409 | 要個別確認 | — | — | [409 distinguishes duplicate names from separate portfolio, field, status and cycle operations](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `MCP create_project_cycle` | 200, 409 | 要個別確認 | — | — | [409 distinguishes duplicate names from separate portfolio, field, status and cycle operations](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `MCP decide_task_approval` | 200, 409 | 要個別確認 | — | 409 | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP decide_triage_task` | 200, 409 | 要個別確認 | — | — | [409 creates and completes a cycle and decides triage through MCP with displayed versions](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `MCP delete_project_section` | 200, 409, 503 | 要個別確認 | — | 409 | [409 emits project.section.* SSE events scoped to authorized readers and supports full MCP tool round-trip](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP delete_task_comment` | 200, 409 | 要個別確認 | — | 409 | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP delete_task_recurrence` | 200, 409 | 要個別確認 | — | 409 | [409 supports recurrence CRUD, version conflicts, chained completion spawning, idempotent uncomplete/re-complete, bulk complete, stale assignee safety, and MCP tools](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| `MCP mark_inbox_read` | 200 | 要個別確認 | — | — | [登録先](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP move_task` | 200, 409 | 要個別確認 | — | 409 | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP reorder_project_section` | 200, 409 | 要個別確認 | — | 409 | [409 emits project.section.* SSE events scoped to authorized readers and supports full MCP tool round-trip](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP restore_trash_item` | 200, 409 | 要個別確認 | — | — | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP set_portfolio_projects` | 200, 409 | 要個別確認 | — | — | [409 enforces user capacity RBAC, optimistic versioning, accurate workload/overload math, and FastMCP tool scopes](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| `MCP update_custom_field` | 200, 409 | 要個別確認 | — | — | [409 enforces required fields, validates all 7 value types, checks SQL/memory filter parity, cleans moveTask, and enforces AccessKit Dual + MCP](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| `MCP update_project` | 200, 409 | 要個別確認 | — | 409 | [409 PATCH, archive/restore, logical delete, and optimistic concurrency enforce permissions & existence hiding](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `MCP update_project_section` | 200, 409 | 要個別確認 | — | 409 | [409 emits project.section.* SSE events scoped to authorized readers and supports full MCP tool round-trip](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP update_task` | 200, 409 | 要個別確認 | — | — | [409 enforces optimistic locking (409 VERSION_CONFLICT + currentVersion), MCP required version, start_task version bump, and SSE version](../tests/contracts/stage2-v11-contracts.test.ts) |
| `MCP update_task_comment` | 200, 409 | 要個別確認 | — | 409 | [409 exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP upsert_task_recurrence` | 200, 400, 409 | 要個別確認 | — | 400, 409 | [400 supports recurrence CRUD, version conflicts, chained completion spawning, idempotent uncomplete/re-complete, bulk complete, stale assignee safety, and MCP tools](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| `MCP upsert_user_capacity` | 200, 400, 409 | 要個別確認 | — | — | [400 enforces user capacity RBAC, optimistic versioning, accurate workload/overload math, and FastMCP tool scopes](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |

## 認証のみ（34操作）

| 操作 | 両DBの応答 | 403・404の照合 | 監査名 | 他の無変更比較 | 試験例 |
|---|---|---|---|---|---|
| `DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId` | 200, 400, 401, 409 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `PATCH /api/v1/projects/:projectId/lead` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 requires the displayed lead revision and library field version for project administration](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/projects/:projectId/statuses` | 201, 400, 401, 409 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/disable` | 200, 400, 401, 409 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/enable` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `DELETE /api/v1/tasks/:taskRef/followers/:userId` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `DELETE /api/v1/tasks/:taskRef/reactions/:emoji` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/tasks/:taskRef/comments/:commentId/reactions` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/tasks/:taskRef/followers` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `PUT /api/v1/tasks/:taskRef/followers/me` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/projects/:projectId/similar-tasks` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji` | 200, 400, 401, 403 | 無変更＋監査 | project.message.write.denied | 401 | [403 supports CRUD, pin sorting, LIKE-escaped search, replies, reactions, inbox mention/participant alerts, preview scrub, task conversion, and RBAC](../tests/contracts/phase30b-project-messages.test.ts) |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji` | 200, 400, 401, 403 | 無変更＋監査 | project.message.write.denied | 401 | [403 supports CRUD, pin sorting, LIKE-escaped search, replies, reactions, inbox mention/participant alerts, preview scrub, task conversion, and RBAC](../tests/contracts/phase30b-project-messages.test.ts) |
| `POST /api/v1/projects/:projectId/messages/:messageId/pin` | 200, 400, 401, 403, 409 | 無変更＋監査 | project.message.write.denied | 400, 401, 409 | [403 supports CRUD, pin sorting, LIKE-escaped search, replies, reactions, inbox mention/participant alerts, preview scrub, task conversion, and RBAC](../tests/contracts/phase30b-project-messages.test.ts) |
| `POST /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions` | 200, 400, 401, 403 | 無変更＋監査 | project.message.write.denied | 401 | [403 supports CRUD, pin sorting, LIKE-escaped search, replies, reactions, inbox mention/participant alerts, preview scrub, task conversion, and RBAC](../tests/contracts/phase30b-project-messages.test.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/notifications/preferences` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 enforces HTTP API preferences, delivery history, and bounce RBAC](../tests/contracts/stage4-25-email-notifications.test.ts) |
| `PUT /api/v1/projects/:projectId/overview` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 preserves all v47-v62 tables, Phase 27 AI gateway settings, constraints, and CLI restore finalize across encrypted backup/restore](../tests/contracts/v62-backup-restore.test.ts) |
| `PUT /api/v1/workspaces/:workspaceId/portfolio-memberships` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401 | [400 rolls back the entire membership transfer if the last portfolio has a stale version](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| `PATCH /api/v1/me/profile` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 edits user profile, toggles OOO with H2-P1 approval delegation lifecycle, preserves manual delegations, and isolates workspaces](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) |
| `PUT /api/v1/me/out-of-office` | 200, 400, 401, 409, 503 | 要個別確認 | — | 400, 401, 409 | [400 edits user profile, toggles OOO with H2-P1 approval delegation lifecycle, preserves manual delegations, and isolates workspaces](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) |
| `PATCH /api/v1/me/preferences` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 persists per-user UI preferences, hydrates /me and enforces validation/audit isolation](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |
| `DELETE /api/v1/project-templates/:templateId` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 snapshots projects (including Dev project inherited subtasks -> general template) and applies ProjectTemplate cleanly](../tests/contracts/stage5a-35-templates.test.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 requires the displayed lead revision and library field version for project administration](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `PATCH /api/v1/project-templates/:templateId` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 snapshots projects (including Dev project inherited subtasks -> general template) and applies ProjectTemplate cleanly](../tests/contracts/stage5a-35-templates.test.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 requires the displayed lead revision and library field version for project administration](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/custom-fields` | 201, 400, 401, 409 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 guards workspace task aliases against stale writes and concurrent starts](../tests/contracts/stage2-v11-contracts.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 guards workspace task aliases against stale writes and concurrent starts](../tests/contracts/stage2-v11-contracts.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/grant` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 37-B serializes worker management updates with the same version](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/restart` | 200, 400, 401, 409 | 要個別確認 | — | 400, 401, 409 | [400 37-B serializes worker management updates with the same version](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/stop` | 200, 400, 401 | 要個別確認 | — | 401 | [400 #145 rejects unknown body and query fields across the registered HTTP routes](../tests/contracts/issue145-http.test.ts) |

## 他の拒否（2操作）

| 操作 | 両DBの応答 | 403・404の照合 | 監査名 | 他の無変更比較 | 試験例 |
|---|---|---|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/ai/search-assist` | 201, 400, 404, 429, 503 | 応答のみ | — | 429 | [404 enforces section:delete separately from section:write and project/task/note search on ai search-assist (Codex P1/P2)](../tests/contracts/stage5b-37-accesskit.test.ts) |
| `POST /api/v1/projects/:projectId/automation/:rule` | 200, 400, 403, 409, 422, 429 | 応答のみ | — | 400, 409, 422 | [403 enforces AccessKit Dual denies across searchWorkspaceInTx, copyTask, reorderTask, and deleteProject](../tests/contracts/stage5b-37-accesskit.test.ts) |
