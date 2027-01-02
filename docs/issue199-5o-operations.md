# #199 第5O段階 読取・購読の照合表

[判定方法と残課題](issue199-5o-review.md)

| 操作 | 主な確認点 | 入口 | 登録試験（主 / 併記） | 両DB共通応答 | 2xx | 個別に確認した条件 |
|---|---|---|---|---|---|---|
| `GET /.well-known/oauth-authorization-server` | 公開範囲 | 個別 | [completes OAuth discovery](../tests/contracts/mcp-oauth.test.ts) | 200 | 主試験 | — |
| `GET /.well-known/oauth-authorization-server/api/auth` | 公開範囲 | 個別 | [completes OAuth discovery, consent, listTools](../tests/contracts/mcp-oauth.test.ts) | 200 | 主試験 | — |
| `GET /.well-known/oauth-protected-resource` | 公開範囲 | 個別 | [supports Enterprise OIDC](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) | 200 | 主試験 | — |
| `GET /.well-known/oauth-protected-resource/mcp` | 公開範囲 | 個別 | [supports Enterprise OIDC](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/auth/profile` | 公開範囲 | 個別 | [preserves Standalone](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/health` | 公開範囲 | 個別 | [handles /healthz and /api/v1/health](../tests/unit/server-app.test.ts) / [returns structured JSON 500 via app.onError](../tests/unit/server-app.test.ts) | — | 未観測 | — |
| `GET /api/v1/me` | 本人限定 | session | [blocks unverified](../tests/contracts/auth-identity.test.ts) | 200, 401, 403 | 主試験 | — |
| `GET /api/v1/replay-policy` | 公開範囲 | 個別 | [#196 schedules integration](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/membership` | 本人限定 | session | [isolates workspace](../tests/contracts/auth-identity.test.ts) | 200, 401, 403 | 主試験 | — |
| `GET /healthz` | 公開範囲 | 個別 | [propagates correlation](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/admin/accesskit/status` | 役割・設定 | session | [restricts GET /api/v1/admin/accesskit/status to active instance admins](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 401, 403 | 主試験 | — |
| `GET /api/v1/admin/audit-backpressure` | 役割・設定 | session | [blocks Category A](../tests/contracts/stage5c-45-audit-backpressure.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/admin/settings/signup-policy` | 役割・設定 | session | [restricts GET /api/v1/admin/settings/signup-policy](../tests/contracts/stage2-hardening.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/bootstrap/status` | 公開範囲 | 個別 | [runs the full bootstrap](../tests/contracts/stage2-12b-admin-members.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/members` | 一覧・集計 | session | [runs the full bootstrap](../tests/contracts/stage2-12b-admin-members.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/business-apps` | 役割・設定 | session | [persists business app grants](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/invitations` | 役割・設定 | session | [runs the full bootstrap](../tests/contracts/stage2-12b-admin-members.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/members` | 一覧・集計 | session | [runs the full bootstrap](../tests/contracts/stage2-12b-admin-members.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/ai/executions` | 役割・設定 | session | [executes all 4 AI capabilities](../tests/contracts/stage4-26-ai-gateway.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/ai/proposals` | 一覧・集計 | session | [preserves empty-completion](../tests/contracts/stage4-26-ai-gateway.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/ai/settings` | 役割・設定 | session | [enforces admin-only AI settings](../tests/contracts/stage4-26-ai-gateway.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/attachments/:attachmentId` | 対象秘匿 | session | [uploads, lists, serves via same-origin auth proxy](../tests/contracts/stage3-17-attachments.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/notes/:noteId/attachments` | 一覧・集計 | session | [enforces owner authz on attachments](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/files` | 一覧・集計 | session | [aggregates direct](../tests/contracts/phase30a-project-files.test.ts) | 200, 400, 403, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskId/attachments` | 一覧・集計 | session | [enforces owner authz](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404, 503 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/audit/events` | 役割・設定 | session | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/audit/export` | 役割・設定 | session | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/audit/scope` | 役割・設定 | session | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/approval-delegations` | 本人限定 | session | [records each denied approval action](../tests/contracts/h2-p1-approval-api.test.ts) / [supports approval delegation CRUD](../tests/contracts/h2-p1-approval-api.test.ts) | 200, 401, 404 | 併記試験 | — |
| `GET /api/v1/approval-requests` | 一覧・集計 | session | [records each denied approval action](../tests/contracts/h2-p1-approval-api.test.ts) | 200, 400, 403, 404 | 主試験 | — |
| `GET /api/v1/approval-requests/:requestId` | 対象秘匿 | session | [records each denied approval action](../tests/contracts/h2-p1-approval-api.test.ts) / [handles send-back answer over HTTP](../tests/contracts/h2-p1-approval-api.test.ts) | 200, 403, 404 | 併記試験 | — |
| `GET /api/v1/approval-snapshots/:snapshotId` | 対象秘匿 | session | [requests a multi-field change set via MCP](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/change-set-requests` | 一覧・集計 | session | [records each denied approval action](../tests/contracts/h2-p1-approval-api.test.ts) / [requests a multi-field change set via MCP](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 404 | 併記試験 | — |
| `GET /api/v1/change-set-requests/:operationId` | 対象秘匿 | session | [records each denied approval action](../tests/contracts/h2-p1-approval-api.test.ts) / [requests a multi-field change set via MCP](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 404 | 併記試験 | — |
| `GET /api/v1/tasks/:taskRef/activity` | 一覧・集計 | session | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) / [enforces normal-task approval lifecycle](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 404 | 併記試験 | — |
| `GET /api/v1/tasks/:taskRef/approvals` | 一覧・集計 | session | [enforces normal-task approval lifecycle](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/comments` | 一覧・集計 | session | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/due-change-requests` | 一覧・集計 | session | [enforces authentication, tenant isolation, and role checks](../tests/contracts/i1a-u01-due-change-http.test.ts) / [handles send-back answer over HTTP](../tests/contracts/h2-p1-approval-api.test.ts) | 200, 401, 404 | 併記試験 | — |
| `GET /api/v1/tasks/:taskRef/followers` | 一覧・集計 | session | [keeps task follower](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 401 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/reactions` | 一覧・集計 | session | [enforces reactions authz](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/timeline` | 一覧・集計 | session | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) / [retains task activity after audit expiration](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 400, 404, 410 | 併記試験 | — |
| `GET /api/v1/tasks/:taskRef/timeline/newer` | 一覧・集計 | session | [upgrades cleanly](../tests/contracts/stage35-task-timeline.test.ts) | 200, 400, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` | 対象秘匿 | session | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) / [upgrades cleanly from v22 to v23](../tests/contracts/stage35-task-timeline.test.ts) | 200, 404 | 併記試験 | — |
| `GET /api/v1/tasks/:taskRef/timeline/summary` | 一覧・集計 | session | [upgrades cleanly](../tests/contracts/stage35-task-timeline.test.ts) | 200, 400, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/home` | 一覧・集計 | session | [computes Inbox](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/inbox` | 本人限定 | session | [L0 keeps the signed-in](../tests/contracts/stage5b-37-accesskit.test.ts) / [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 400, 403 | 併記試験 | [移動・権限喪失後の除外](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L2070) |
| `GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId` | 本人限定 | session | [handles comment CRUD](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 404 | 主試験 | [権限喪失後の秘匿](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L2114) |
| `GET /api/v1/workspaces/:workspaceId/inbox/unread-count` | 本人限定 | session | [immediately hides inbox](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | [一覧とバッジの一致](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L2078) |
| `GET /api/v1/workspaces/:workspaceId/my-tasks` | 本人限定 | session | [computes Inbox](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 400, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/trash` | 一覧・集計 | session | [filters, restores and purges](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/timeline/bookmark` | 本人限定 | session | [isolates bookmarks](../tests/contracts/stage35-task-timeline.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/dashboard` | 一覧・集計 | session | [enforces 404 for private](../tests/contracts/stage2-15-dashboard.test.ts) | 200, 400, 404 | 主試験 | [他組織のタスク名秘匿（3モード）](../tests/contracts/stage5b-37-accesskit.test.ts#L466) |
| `GET /api/v1/projects/:projectId/dashboard/layout` | 対象秘匿 | session | [stores per-user layouts](../tests/contracts/stage2-15-dashboard.test.ts) / [enforces 404 for private projects](../tests/contracts/stage2-15-dashboard.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/cycles` | 一覧・集計 | session | [manages cycles](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/github-webhook` | 役割・設定 | session | [enforces GitHub Webhook](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/github-webhook/deliveries` | 役割・設定 | session | [enforces GitHub Webhook](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/triage` | 一覧・集計 | session | [returns only the requested](../tests/contracts/stage5a-34-project-lifecycle.test.ts) / [limits business app](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 400, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskId/github-links` | 一覧・集計 | session | [enforces GitHub Webhook](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/tasks/:taskId/similar` | 一覧・集計 | session | [handles Triage lifecycle](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `GET /api/integrations/v1/tasks` | 連携・AI | 個別 | [limits integration detail](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 400, 429 | 主試験 | — |
| `GET /api/integrations/v1/tasks/:id` | 連携・AI | 個別 | [keeps integration failures private](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404, 429 | 主試験 | — |
| `GET /api/v1/projects/:projectId/messages` | 一覧・集計 | session | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) | 200, 400, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/messages/:messageId` | 対象秘匿 | session | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/notes/:noteId` | 対象秘匿 | session | [filters, restores and purges](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/notes/:noteId/revisions` | 一覧・集計 | session | [handles note CRUD](../tests/contracts/stage3-18-knowledge.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/notes/:noteId/revisions/:revisionId` | 対象秘匿 | session | [omits task:read-denied](../tests/contracts/stage5b-37-accesskit.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/notes` | 一覧・集計 | session | [enforces owner authz](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 400 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | 一覧・集計 | session | [refills paginated](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 400 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/pages/suggest` | 一覧・集計 | session | [enforces ADR-0004 §5.1](../tests/contracts/stage3-18-knowledge.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/deliveries` | 役割・設定 | session | [enforces HTTP API preferences](../tests/contracts/stage4-25-email-notifications.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/notifications/preferences` | 本人限定 | session | [enforces HTTP API preferences](../tests/contracts/stage4-25-email-notifications.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/capacities` | 一覧・集計 | session | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/investment-queue` | 一覧・集計 | session | [preserves the origin](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolio-outlook` | 一覧・集計 | session | [restricts quarterly](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 400, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios` | 一覧・集計 | session | [supports portfolio CRUD](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary` | 一覧・集計 | session | [restricts quarterly comparisons](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup` | 一覧・集計 | session | [supports portfolio CRUD](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/workload` | 一覧・集計 | session | [matches single-project](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 400 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/requests` | 一覧・集計 | session | [keeps private reports](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/overview` | 一覧・集計 | session | [preserves all v47-v62 tables](../tests/contracts/v62-backup-restore.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/planning` | 一覧・集計 | session | [keeps private reports](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | 一覧・集計 | session | [pins weekly sources](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | 一覧・集計 | session | [keeps old submissions](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | 一覧・集計 | session | [restricts quarterly](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | 一覧・集計 | session | [freezes approvals](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/me/profile` | 本人限定 | session | [edits user profile](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/events` | 購読取消 | session | [caches SSE session revalidation](../tests/contracts/stage2-13a-worker-retention-sse.test.ts) | 200, 403, 404 | 主試験 | [失効通知・接続終了](../tests/contracts/stage2-13a-worker-retention-sse.test.ts#L2256) |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | 役割・設定 | session | [publishes decision](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | 役割・設定 | session | [publishes decision](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/schedules` | 役割・設定 | session | [detects stalled tasks](../tests/contracts/stage4-24-schedules.test.ts) | 200, 401 | 主試験 | — |
| `GET /api/v1/projects/:projectId/schedules/:jobId/runs` | 役割・設定 | session | [detects stalled tasks](../tests/contracts/stage4-24-schedules.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/me/preferences` | 本人限定 | session | [persists per-user UI](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/views` | 一覧・集計 | session | [separates outsider](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/me/personal-lists` | 本人限定 | session | [isolates personal lists](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/project-templates/:templateId/versions` | 一覧・集計 | session | [preserves all v47-v62 tables](../tests/contracts/v62-backup-restore.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/clone-preview` | 一覧・集計 | session | [executes work, knowledge, custom-field, profile/OOO flows](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 404 | 主試験 | [拒否本文に非公開名なし](../tests/contracts/mcp-sdk-parity.test.ts#L748) |
| `GET /api/v1/projects/:projectId/custom-fields` | 一覧・集計 | session | [enforces required fields](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200, 403, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/dependencies` | 一覧・集計 | session | [enforces startOn](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/projects/:projectId/dev-settings` | 役割・設定 | session | [upgrades v5 to v6](../tests/contracts/dev-settings-issue-keys.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/sections` | 一覧・集計 | session | [enforces section CRUD lifecycle](../tests/contracts/stage45-28-project-sections.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/projects/:projectId/tasks` | 一覧・集計 | session | [enforces viewer denial, private-project isolation](../tests/contracts/work-items-outbox.test.ts) / [returns a uniform 404 for unreadable](../tests/contracts/stage2-15a-task-filters.test.ts) | 200, 400, 401, 403, 404 | 主試験 | [未認証・所属外（3モード）](../tests/contracts/stage5b-37-accesskit.test.ts#L464) |
| `GET /api/v1/projects/:projectId/template-preview` | 一覧・集計 | session | [executes work, knowledge, custom-field, profile/OOO flows](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 404 | 主試験 | [拒否本文に非公開名なし](../tests/contracts/mcp-sdk-parity.test.ts#L748) |
| `GET /api/v1/tasks/:taskId/recurrence` | 対象秘匿 | session | [supports recurrence CRUD](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef` | 対象秘匿 | session | [enforces viewer denial, private-project isolation](../tests/contracts/work-items-outbox.test.ts) | 200, 403, 404, 409 | 主試験 | — |
| `GET /api/v1/tasks/:taskRef/dependencies` | 一覧・集計 | session | [enforces startOn](../tests/contracts/stage3-19-timeline-dependencies.test.ts) / [enforces task:delete on bulk delete](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields` | 一覧・集計 | session | [supports CRUD, options](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact` | 一覧・集計 | session | [supports CRUD, options cleanup](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/me/favorites` | 本人限定 | session | [enforces user isolation](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/me/recents` | 本人限定 | session | [enforces user isolation](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/project-templates` | 一覧・集計 | session | [snapshots projects](../tests/contracts/stage5a-35-templates.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/projects` | 一覧・集計 | session | [PATCH, archive/restore, logical delete](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/projects/:projectRef` | 対象秘匿 | session | [PATCH, archive/restore, logical delete](../tests/contracts/stage5a-34-project-lifecycle.test.ts) / [resolves tasks & projects identically](../tests/contracts/issue-resolve-search.test.ts) | 200, 404 | 併記試験 | — |
| `GET /api/v1/workspaces/:workspaceId/search` | 一覧・集計 | session | [isolates private/deleted data](../tests/contracts/stage3-22-search-fts.test.ts) / [keeps placements separate from primary tasks](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 400, 404 | 併記試験 | [対象タスク除外](../tests/contracts/stage5b-37-accesskit.test.ts#L869) |
| `GET /api/v1/workspaces/:workspaceId/settings` | 役割・設定 | session | [upgrades v5 to v6](../tests/contracts/dev-settings-issue-keys.test.ts) | 200, 403 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/task-templates` | 一覧・集計 | session | [supports TaskTemplate](../tests/contracts/stage5a-35-templates.test.ts) | 200, 403, 404 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:taskRef` | 対象秘匿 | session | [hides display keys](../tests/contracts/issue-resolve-search.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/search` | 一覧・集計 | session | [PATCH, archive/restore, logical delete](../tests/contracts/stage5a-34-project-lifecycle.test.ts) / [keeps placements separate from primary tasks](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 400, 403, 404 | 併記試験 | [対象タスク除外・指定時秘匿](../tests/contracts/stage5b-37-accesskit.test.ts#L852) |
| `GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | 一覧・集計 | session | [37-E shows due waits](../tests/contracts/phase37-e-worker-inbox.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/tasks/:id/worker` | 対象秘匿 | session | [37-D records one result](../tests/contracts/phase37-d-worker-results.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/workers` | 役割・設定 | session | [37-B protects worker](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 主試験 | — |
| `GET /api/v1/workspaces/:workspaceId/workers/audit` | 役割・設定 | session | [37-F restricts audit](../tests/contracts/phase37-f-acceptance.test.ts) | 200, 400 | 主試験 | — |
| `GET /api/worker/v1/operations/:key` | 連携・AI | 個別 | [37-H respects current access after takeBack](../tests/contracts/phase37-h-worker-replay.test.ts) / [37-D records one result](../tests/contracts/phase37-d-worker-results.test.ts) | 200, 401, 404, 410 | 併記試験 | — |
| `GET /api/worker/v1/projects/:projectId/access` | 連携・AI | 個別 | [2/3: isolates HTTP](../tests/contracts/phase37-b-ai-workers.test.ts) | 200, 404 | 主試験 | — |
| `GET /api/worker/v1/tasks` | 連携・AI | 個別 | [38-B recovers lost claim](../tests/contracts/phase38-b-runner.test.ts) | 200, 400, 429 | 主試験 | — |
| `MCP find_similar_tasks` | 一覧・集計 | scope | [executes work, knowledge, custom-field, profile/OOO flows](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 404 | 主試験 | [配列形式と所属外拒否](../tests/contracts/mcp-sdk-parity.test.ts#L736) |
| `MCP get_my_profile` | 本人限定 | scope | [emits OTLP traces](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 403 | 主試験 | — |
| `MCP get_note` | 対象秘匿 | scope | [exposes symmetric MCP](../tests/contracts/stage3-hardening.test.ts) | 200 | 主試験 | — |
| `MCP get_portfolio_rollup` | 一覧・集計 | scope | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `MCP get_project` | 対象秘匿 | scope | [executes work, knowledge, custom-field, profile/OOO flows](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 404, 409 | 主試験 | [プロジェクトIDと秘匿](../tests/contracts/mcp-sdk-parity.test.ts#L790) |
| `MCP get_task` | 対象秘匿 | scope | [limits business app](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 | 主試験 | — |
| `MCP get_task_recurrence` | 対象秘匿 | scope | [supports recurrence CRUD](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | 200 | 主試験 | — |
| `MCP get_workspace_member_availability` | 一覧・集計 | scope | [edits user profile](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200 | 主試験 | — |
| `MCP get_workspace_workload` | 一覧・集計 | scope | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `MCP list_attachments` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-hardening.test.ts) | 200 | 主試験 | — |
| `MCP list_custom_fields` | 一覧・集計 | scope | [enforces required fields](../tests/contracts/stage5b-38-custom-fields.test.ts) | 200 | 主試験 | — |
| `MCP list_inbox` | 本人限定 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_note_revisions` | 一覧・集計 | scope | [replays note edits](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 200 | 主試験 | — |
| `MCP list_notes` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-hardening.test.ts) | 200 | 主試験 | — |
| `MCP list_portfolios` | 一覧・集計 | scope | [enforces user capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200 | 主試験 | — |
| `MCP list_project_cycles` | 一覧・集計 | scope | [executes work, knowledge, custom-field, profile/OOO flows](../tests/contracts/mcp-sdk-parity.test.ts) | 200, 404 | 主試験 | [空のサイクルと所属外拒否](../tests/contracts/mcp-sdk-parity.test.ts#L736) |
| `MCP list_project_members` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_project_sections` | 一覧・集計 | scope | [emits project.section](../tests/contracts/stage45-28-project-sections.test.ts) | 200 | 主試験 | — |
| `MCP list_project_views` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) | 200 | 主試験 | — |
| `MCP list_projects` | 一覧・集計 | scope | [supports MCP reads](../tests/contracts/mcp-read-idempotent-create.test.ts) / [applies workspace leave](../tests/contracts/stage2-12b-admin-members.test.ts) | 200, 403 | 主試験 | — |
| `MCP list_task_activity` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_task_approvals` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_task_comments` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_task_dependencies` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 200 | 主試験 | — |
| `MCP list_task_github_links` | 一覧・集計 | scope | [enforces GitHub Webhook](../tests/contracts/stage5b-40-dev-flow.test.ts) | 200 | 主試験 | — |
| `MCP list_tasks` | 一覧・集計 | scope | [L0 keeps the signed-in](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 | 主試験 | [所属先タスクID・他組織のタスク秘匿（3モード）](../tests/contracts/stage5b-37-accesskit.test.ts#L481) |
| `MCP list_templates` | 一覧・集計 | scope | [exposes list_templates](../tests/contracts/stage5a-35-templates.test.ts) | 200 | 主試験 | — |
| `MCP list_trash` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP list_triage_tasks` | 一覧・集計 | scope | [returns only the requested](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 | 主試験 | — |
| `MCP list_workspace_members` | 一覧・集計 | scope | [exposes symmetric MCP](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200 | 主試験 | — |
| `MCP search_notes` | 一覧・集計 | scope | [lists and executes MCP](../tests/contracts/stage3-22-search-fts.test.ts) | 200 | 主試験 | — |
| `MCP search_tasks` | 一覧・集計 | scope | [supports MCP reads](../tests/contracts/mcp-read-idempotent-create.test.ts) | 200 | 主試験 | — |
| `MCP search_workspace` | 一覧・集計 | scope | [enforces AccessKit Dual](../tests/contracts/stage5b-37-accesskit.test.ts) | 200 | 主試験 | [対象タスク除外](../tests/contracts/stage5b-37-accesskit.test.ts#L885) |
| `MCP whoami` | 本人限定 | scope | [rejects wrong-audience, expired, and insufficient-scope tokens](../tests/contracts/mcp-oauth.test.ts) / [preserves Standalone Better Auth](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) | 200, 403, 503 | 併記試験 | — |
