# Issue 199 第5N-14段階　更新操作の確認候補

[判定根拠](issue199-5n14-acceptance.md)。第5N-13時点の登録内容。試験名は調査の起点。各操作に新しい試験が必要かは個別に判断する。

## HTTPの認証後の拒否（34操作）

| 操作 | 現在の拒否比較 | 既存試験 |
|---|---|---|
| `DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId` | 401 auth.failed | [runs the full bootstrap → workspace → invitations → roles](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `PATCH /api/v1/projects/:projectId/lead` | 401 auth.failed | [requires the displayed lead](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/projects/:projectId/statuses` | 401 auth.failed | [runs the full bootstrap → workspace → invitations → roles](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/disable` | 401 auth.failed | [runs the full bootstrap → workspace](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/enable` | 401 auth.failed | [runs the full bootstrap → workspace](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `DELETE /api/v1/tasks/:taskRef/followers/:userId` | 401 auth.failed | [keeps task follower](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `DELETE /api/v1/tasks/:taskRef/reactions/:emoji` | 401 auth.failed | [keeps task follower](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/tasks/:taskRef/comments/:commentId/reactions` | 401 auth.failed | [enforces reactions authz](../tests/contracts/phase28b-rich-text-reactions.test.ts) |
| `POST /api/v1/tasks/:taskRef/followers` | 401 auth.failed | [keeps task follower](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | 401 auth.failed | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `PUT /api/v1/tasks/:taskRef/followers/me` | 401 auth.failed | [keeps task follower](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `POST /api/v1/projects/:projectId/similar-tasks` | 401 auth.failed | [handles Triage lifecycle](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji` | 401 auth.failed | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji` | 401 auth.failed | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) |
| `POST /api/v1/projects/:projectId/messages/:messageId/pin` | 401 auth.failed | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) |
| `POST /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions` | 401 auth.failed | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/notifications/preferences` | 401 auth.failed | [enforces HTTP API preferences](../tests/contracts/stage4-25-email-notifications.test.ts) |
| `PUT /api/v1/projects/:projectId/overview` | 401 auth.failed | [preserves all v47-v62 tables](../tests/contracts/v62-backup-restore.test.ts) |
| `PUT /api/v1/workspaces/:workspaceId/portfolio-memberships` | 401 auth.failed | [rolls back the entire membership transfer](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| `PATCH /api/v1/me/profile` | 401 auth.failed | [edits user profile](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) |
| `PUT /api/v1/me/out-of-office` | 401 auth.failed | [edits user profile, toggles OOO](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) |
| `PATCH /api/v1/me/preferences` | 401 auth.failed | [persists per-user UI preferences](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |
| `DELETE /api/v1/project-templates/:templateId` | 401 auth.failed | [snapshots projects (including Dev project inherited subtasks](../tests/contracts/stage5a-35-templates.test.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 401 auth.failed | [supports CRUD, options cleanup](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | 401 auth.failed | [enforces user isolation, live re-authorization](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `PATCH /api/v1/project-templates/:templateId` | 401 auth.failed | [snapshots projects (including Dev project inherited subtasks](../tests/contracts/stage5a-35-templates.test.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 401 auth.failed | [supports CRUD, options cleanup](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/custom-fields` | 401 auth.failed | [supports CRUD, options cleanup](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move` | 401 auth.failed | [guards workspace task aliases](../tests/contracts/stage2-v11-contracts.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder` | 401 auth.failed | [guards workspace task aliases](../tests/contracts/stage2-v11-contracts.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start` | 401 auth.failed | [guards workspace task aliases](../tests/contracts/stage2-v11-contracts.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/grant` | 401 auth.failed | [37-B serializes worker management](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/restart` | 401 auth.failed | [37-B serializes worker management](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/workers/stop` | 401 auth.failed | [37-B protects worker administration](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |

## 403・404以外の拒否（3操作）

| 操作 | 現在の拒否比較 | 既存試験 |
|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/business-apps` | 400 business_app.manage.denied | [enforces AccessKit Dual denies across searchWorkspaceInTx](../tests/contracts/stage5b-37-accesskit.test.ts) |
| `POST /api/v1/workspaces/:workspaceId/ai/search-assist` | 429 ai.execution.denied | [isolates AI faults](../tests/contracts/stage4-26-ai-gateway.test.ts) |
| `POST /api/v1/projects/:projectId/automation/:rule` | 409 automation.rule.publish.denied<br>422 automation.rule.publish.denied | [distinguishes 422 HTTP credential grant drift](../tests/contracts/stage4-23a-draflow-integration.test.ts) |

## AI担当者の資格発行（1操作）

| 操作 | 現在の拒否比較 | 既存試験 |
|---|---|---|
| `POST /api/worker/oauth/token` | 個別確認 | [2/3: isolates HTTP audiences](../tests/contracts/phase37-b-ai-workers.test.ts) |

## MCPの業務権限（22操作）

| 操作 | 現在の拒否比較 | 既存試験 |
|---|---|---|
| `MCP apply_project_template` | 個別確認 | [keeps unkeyed create](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| `MCP complete_project_cycle` | 個別確認 | [creates and completes](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `MCP complete_task` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP create_portfolio` | 個別確認 | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| `MCP create_project_cycle` | 個別確認 | [creates and completes](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `MCP decide_task_approval` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP decide_triage_task` | 個別確認 | [creates and completes](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| `MCP delete_project_section` | 個別確認 | [emits project.section](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP delete_task_comment` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP delete_task_recurrence` | 個別確認 | [supports recurrence CRUD](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| `MCP mark_inbox_read` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP move_task` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP reorder_project_section` | 個別確認 | [emits project.section](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP restore_trash_item` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP set_portfolio_projects` | 個別確認 | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| `MCP update_custom_field` | 個別確認 | [enforces required fields, validates all 7](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| `MCP update_project` | 個別確認 | [PATCH, archive/restore](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `MCP update_project_section` | 個別確認 | [emits project.section](../tests/contracts/stage45-28-project-sections.test.ts) |
| `MCP update_task` | 個別確認 | [enforces optimistic](../tests/contracts/stage2-v11-contracts.test.ts) |
| `MCP update_task_comment` | 個別確認 | [exposes symmetric MCP tools for comments](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| `MCP upsert_task_recurrence` | 個別確認 | [supports recurrence CRUD](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| `MCP upsert_user_capacity` | 個別確認 | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |

## 定時処理・CLIの確認先

下表の26操作は更新229操作の集計外。代表試験名から停止条件すべての合否を推定しない。各処理の正常実行、停止理由、停止時に禁止する副作用を照合する。

| 操作 | 代表試験 |
|---|---|
| `Worker approval_expiry` | [publishes realtime events + hub notifications](../tests/contracts/p1-01-draflow-conformance.test.ts) |
| `Worker automation` | [releases a transient automation failure](../tests/unit/worker-retention-sse.test.ts) |
| `Worker due_soon` | [runs worker due_soon sweep idempotently](../tests/contracts/phase28a-followers-inbox.test.ts) |
| `Worker email` | [suppresses pre-send when member is removed](../tests/contracts/stage4-25-email-notifications.test.ts) |
| `Worker outbox` | [refreshes expiring outbox batch leases](../tests/unit/worker-retention-sse.test.ts) |
| `Worker recovery_export` | [signals failed exports, staleness](../tests/unit/worker-retention-sse.test.ts) |
| `Worker retention` | [schedules retention only when enabled](../tests/unit/worker-retention-sse.test.ts) |
| `Worker schedule` | [recovers safely from misfire](../tests/contracts/stage4-24-schedules.test.ts) |
| `CLI admin create` | [creates the initial admin via CLI](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `CLI admin external-admin` | [supports Enterprise OIDC PKCE Web login](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) |
| `CLI admin bootstrap-token` | [runs the full bootstrap → workspace → invitations → roles](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `CLI admin reset-password-token` | [ignores caller-supplied existingActor](../tests/contracts/stage2-12b-admin-members.test.ts) |
| `CLI admin completion-preflight` | [retains legacy counts while active SQL](../tests/contracts/phase32a1-completion-preflight.test.ts) |
| `CLI admin completion-backfill` | [requires an exact reviewed v66 inventory](../tests/contracts/phase32a1-completion-preflight.test.ts) |
| `CLI admin purge-preflight` | [#196 classifies historical purge evidence](../tests/contracts/issue196-purge-preflight.test.ts) |
| `CLI admin status-field-preflight` | [counts active fields only](../tests/contracts/phase32b2-status-field.test.ts) |
| `CLI admin worker-secret` | [37-B protects worker administration](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `CLI admin worker-stop` | [37-C stops every worker via explicit workspace scope](../tests/contracts/phase37-c-worker-jobs.test.ts) |
| `CLI admin business-app-secret` | [delivers business app secrets once](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| `CLI admin mcp-control` | [completes OAuth discovery, consent, listTools](../tests/contracts/mcp-oauth.test.ts) |
| `CLI admin status-field-role` | [audits CLI decisions and rolls back](../tests/contracts/phase33d2-maintenance.test.ts) |
| `CLI backup sqlite` | [refuses unencrypted backup by default](../tests/unit/backup-restore.test.ts) |
| `CLI backup postgres` | [encrypts pg_dump output and decrypts into pg_restore](../tests/unit/backup-restore.test.ts) |
| `CLI restore sqlite` | [refuses unencrypted backup by default](../tests/unit/backup-restore.test.ts) |
| `CLI restore postgres` | [encrypts pg_dump output and decrypts into pg_restore](../tests/unit/backup-restore.test.ts) |
| `CLI restore finalize` | [runs restore finalize with exit code 0](../tests/contracts/stage2-13a-worker-retention-sse.test.ts) |
