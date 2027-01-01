# Issue 199 第5L段階　未対応操作の分類

第5K終了時（`a3f26e01`）に未対応だった192件について、第5Lで登録した試験と再計測の結果を示す。受入対象から除外した操作はない。分類は次に調べる内容を示す。準備処理の呼び出しを含むため、成功や拒否のステータスだけで試験の合格や権限判定の正しさを判断しない。

## 判定方法

- 公開仕様は初期化・公開情報の7件。返す項目と公開条件を仕様に照合し、未認証アクセスの期待結果を個別に確認する。
- 観測確認は片方または両方のDBで呼び出しを確認できなかったもの。直接のユースケース試験と入口を通る試験を区別する。
- 成功例は両DBに共通する成功の観測がないもの。正常時の入力、主体と結果を確認する。
- 同一試験は同じファイルと試験名で、両DBとも成功と同じ拒否コード（403または404）を観測したもの。試験間照合は同じコードの組み合わせを両DBで観測したが、同一試験の条件を満たさなかったもの。404には単なる対象不在も含まれる。
- 拒否条件は両DBで成功し、共通の403・404がないもの。401や業務上の競合など、契約が求める結果を確認する。

更新では業務データ・通知・配送・監査の変化、参照では結果の範囲と非開示を照合する。MCPではツールの結果とHTTPの応答を分ける。

## 領域別の内訳

| 領域 | HTTP更新 | MCP更新 | HTTP参照 | MCP参照 | 計 |
|---|---:|---:|---:|---:|---:|
| 初期化・公開情報 | 0 | 0 | 7 | 0 | 7 |
| 受信箱・通知・個人設定 | 9 | 1 | 13 | 2 | 25 |
| 管理・メンバー | 3 | 0 | 6 | 3 | 12 |
| 業務アプリ連携 | 0 | 0 | 2 | 0 | 2 |
| AIゲートウェイ | 3 | 0 | 3 | 0 | 6 |
| ノート・ファイル・検索 | 0 | 3 | 8 | 6 | 17 |
| タスク・申請・ごみ箱 | 7 | 14 | 15 | 11 | 47 |
| プロジェクト・計画 | 6 | 6 | 9 | 3 | 24 |
| 開発フロー・自動化 | 0 | 3 | 9 | 2 | 14 |
| ポートフォリオ・負荷 | 5 | 3 | 10 | 3 | 21 |
| AI担当者 | 10 | 0 | 7 | 0 | 17 |
| 合計 | 43 | 30 | 89 | 30 | 192 |

## 操作別の確認事項

観測区分は `scripts/control-mapping.mjs` の classifyRoute の値。再計測時は [検証記録](issue199-coverage-review.md) の手順で両DBの記録を取得し、`node scripts/map-control-tests.mjs <記録ディレクトリ> --5l --queue --json` の queue、linked と operations を key で照合する。

### 初期化・公開情報

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `GET /.well-known/oauth-authorization-server` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`mcp-oauth`](../tests/contracts/mcp-oauth.test.ts) completes OAuth discovery |
| `GET /.well-known/oauth-protected-resource` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage5c-43-enterprise-oidc`](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) supports Enterprise OIDC |
| `GET /.well-known/oauth-protected-resource/mcp` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage5c-43-enterprise-oidc`](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) supports Enterprise OIDC |
| `GET /api/v1/auth/profile` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage5c-43-enterprise-oidc`](../tests/contracts/stage5c-43-enterprise-oidc.test.ts) preserves Standalone |
| `GET /api/v1/bootstrap/status` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage2-12b-admin-members`](../tests/contracts/stage2-12b-admin-members.test.ts) runs the full bootstrap |
| `GET /api/v1/replay-policy` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) #196 schedules integration |
| `GET /healthz` | 参照 | successWithoutPaired403Or404 | 公開仕様 | [`stage5b-41-profile-ooo-otel`](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) propagates correlation |

### 受信箱・通知・個人設定

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive` | 更新 | success404 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) keeps inbox archiving independent |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive` | 更新 | success404 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) keeps inbox archiving independent |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread` | 更新 | success404 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) keeps inbox archiving independent |
| `POST /api/v1/workspaces/:workspaceId/me/recents` | 更新 | success404 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) enforces user isolation, live re-authorization |
| `POST /api/v1/workspaces/:workspaceId/me/sidebar-project-order` | 更新 | success403 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) persists relative sidebar moves |
| `PUT /api/v1/workspaces/:workspaceId/me/favorites` | 更新 | success404 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) enforces user isolation, live re-authorization |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) enforces user isolation, live re-authorization |
| `MCP mark_inbox_read` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) handles comment CRUD |
| `PUT /api/v1/workspaces/:workspaceId/me/personal-lists` | 更新 | success403 | 試験間照合 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) isolates personal lists |
| `GET /api/v1/me` | 参照 | success403 | 同一試験 | [`auth-identity`](../tests/contracts/auth-identity.test.ts) blocks unverified |
| `GET /api/v1/me/profile` | 参照 | success403 | 同一試験 | [`stage5b-41-profile-ooo-otel`](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) edits user profile |
| `GET /api/v1/workspaces/:workspaceId/inbox/:inboxItemId` | 参照 | success404 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) handles comment CRUD |
| `GET /api/v1/workspaces/:workspaceId/me/personal-lists` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) isolates personal lists |
| `GET /api/v1/workspaces/:workspaceId/my-tasks` | 参照 | success403 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) computes Inbox |
| `GET /api/v1/workspaces/:workspaceId/notifications/preferences` | 参照 | success404 | 同一試験 | [`stage4-25-email-notifications`](../tests/contracts/stage4-25-email-notifications.test.ts) enforces HTTP API preferences |
| `MCP get_my_profile` | 参照 | success403 | 同一試験 | [`mcp-sdk-parity`](../tests/contracts/mcp-sdk-parity.test.ts) emits OTLP traces |
| `GET /api/v1/me/preferences` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-21-preferences-view-tabs`](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) persists per-user UI |
| `GET /api/v1/workspaces/:workspaceId/home` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) computes Inbox |
| `GET /api/v1/workspaces/:workspaceId/inbox/unread-count` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) immediately hides inbox |
| `GET /api/v1/workspaces/:workspaceId/me/favorites` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) enforces user isolation |
| `GET /api/v1/workspaces/:workspaceId/me/recents` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) enforces user isolation |
| `GET /api/v1/workspaces/:workspaceId/notifications/deliveries` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage4-25-email-notifications`](../tests/contracts/stage4-25-email-notifications.test.ts) enforces HTTP API preferences |
| `MCP list_inbox` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `GET /api/v1/workspaces/:workspaceId/inbox` | 参照 | success403 | 試験間照合 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) L0 keeps the signed-in |

### 管理・メンバー

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/projects/:projectId/members` | 更新 | success403 | 同一試験 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) enforces AccessKit policies on task templates |
| `PATCH /api/v1/projects/:projectId/lead` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) requires the displayed lead |
| `PATCH /api/v1/projects/:projectId/members/:userId` | 更新 | success403 | 試験間照合 | [`stage2-12b-admin-members`](../tests/contracts/stage2-12b-admin-members.test.ts) applies workspace leave |
| `GET /api/v1/admin/audit-backpressure` | 参照 | success403 | 同一試験 | [`stage5c-45-audit-backpressure`](../tests/contracts/stage5c-45-audit-backpressure.test.ts) blocks Category A |
| `GET /api/v1/projects/:projectId/members` | 参照 | success404 | 同一試験 | [`stage2-12b-admin-members`](../tests/contracts/stage2-12b-admin-members.test.ts) runs the full bootstrap |
| `GET /api/v1/workspaces/:workspaceId/audit/scope` | 参照 | success403Compared | 同一試験 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) enforces AccessKit policies on recurrence |
| `GET /api/v1/workspaces/:workspaceId/membership` | 参照 | success403 | 同一試験 | [`auth-identity`](../tests/contracts/auth-identity.test.ts) isolates workspace |
| `GET /api/v1/workspaces/:workspaceId/invitations` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-12b-admin-members`](../tests/contracts/stage2-12b-admin-members.test.ts) runs the full bootstrap |
| `GET /api/v1/workspaces/:workspaceId/members` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-12b-admin-members`](../tests/contracts/stage2-12b-admin-members.test.ts) runs the full bootstrap |
| `MCP get_workspace_member_availability` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-41-profile-ooo-otel`](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) edits user profile |
| `MCP list_project_members` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `MCP list_workspace_members` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |

### 業務アプリ連携

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `GET /api/v1/workspaces/:workspaceId/business-apps` | 参照 | success404 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) persists business app grants |
| `GET /api/integrations/v1/tasks` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) limits integration detail |

### AIゲートウェイ

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/ai/automation-rule-draft` | 更新 | success403 | 同一試験 | [`stage4-26-ai-gateway`](../tests/contracts/stage4-26-ai-gateway.test.ts) executes all 4 AI capabilities |
| `POST /api/v1/workspaces/:workspaceId/ai/connection-test` | 更新 | success403 | 同一試験 | [`stage4-26-ai-gateway`](../tests/contracts/stage4-26-ai-gateway.test.ts) tests saved cloud connections with admin rights |
| `POST /api/v1/workspaces/:workspaceId/ai/note-draft` | 更新 | success403 | 同一試験 | [`phase27-28-hardening-pr1`](../tests/contracts/phase27-28-hardening-pr1.test.ts) Phase 27: viewer cannot call note_draft |
| `GET /api/v1/workspaces/:workspaceId/ai/settings` | 参照 | success404 | 同一試験 | [`stage4-26-ai-gateway`](../tests/contracts/stage4-26-ai-gateway.test.ts) enforces admin-only AI settings |
| `GET /api/v1/workspaces/:workspaceId/ai/executions` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage4-26-ai-gateway`](../tests/contracts/stage4-26-ai-gateway.test.ts) executes all 4 AI capabilities |
| `GET /api/v1/workspaces/:workspaceId/ai/proposals` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage4-26-ai-gateway`](../tests/contracts/stage4-26-ai-gateway.test.ts) preserves empty-completion |

### ノート・ファイル・検索

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `MCP delete_note` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) replays note edits |
| `MCP restore_note_revision` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) replays note edits |
| `MCP update_note` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) replays note edits |
| `GET /api/v1/notes/:noteId` | 参照 | success404 | 同一試験 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) filters, restores and purges |
| `GET /api/v1/projects/:projectId/files` | 参照 | success403 | 同一試験 | [`phase30a-project-files`](../tests/contracts/phase30a-project-files.test.ts) aggregates direct |
| `GET /api/v1/tasks/:taskId/attachments` | 参照 | success404 | 同一試験 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) enforces owner authz |
| `GET /api/v1/notes/:noteId/revisions` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-18-knowledge`](../tests/contracts/stage3-18-knowledge.test.ts) handles note CRUD |
| `GET /api/v1/notes/:noteId/revisions/:revisionId` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) omits task:read-denied |
| `GET /api/v1/workspaces/:workspaceId/notes` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) enforces owner authz |
| `GET /api/v1/workspaces/:workspaceId/notes/search` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) refills paginated |
| `GET /api/v1/workspaces/:workspaceId/pages/suggest` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-18-knowledge`](../tests/contracts/stage3-18-knowledge.test.ts) enforces ADR-0004 §5.1 |
| `MCP get_note` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-hardening`](../tests/contracts/stage3-hardening.test.ts) exposes symmetric MCP |
| `MCP list_attachments` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-hardening`](../tests/contracts/stage3-hardening.test.ts) exposes symmetric MCP |
| `MCP list_note_revisions` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) replays note edits |
| `MCP list_notes` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-hardening`](../tests/contracts/stage3-hardening.test.ts) exposes symmetric MCP |
| `MCP search_notes` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-22-search-fts`](../tests/contracts/stage3-22-search-fts.test.ts) lists and executes MCP |
| `MCP search_workspace` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) enforces AccessKit Dual |

### タスク・申請・ごみ箱

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/requests` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps private reports and drafts |
| `MCP apply_task_template` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-35-templates`](../tests/contracts/stage5a-35-templates.test.ts) exposes list_templates |
| `MCP complete_task` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP create_task_dependency` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) exposes symmetric MCP |
| `MCP decide_task_approval` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP delete_task_comment` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP delete_task_dependency` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) exposes symmetric MCP |
| `MCP delete_task_recurrence` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-36-recurrence-csv`](../tests/contracts/stage5a-36-recurrence-csv.test.ts) supports recurrence CRUD |
| `MCP move_task` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP request_task_approval` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP restore_trash_item` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP update_custom_field` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-38-custom-fields`](../tests/contracts/stage5b-38-custom-fields.test.ts) enforces required fields, validates all 7 |
| `MCP update_task` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-v11-contracts`](../tests/contracts/stage2-v11-contracts.test.ts) enforces optimistic |
| `MCP update_task_comment` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP tools for comments |
| `MCP upsert_task_recurrence` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-36-recurrence-csv`](../tests/contracts/stage5a-36-recurrence-csv.test.ts) supports recurrence CRUD |
| `POST /api/v1/projects/:projectId/similar-tasks` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) handles Triage lifecycle |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-v11-contracts`](../tests/contracts/stage2-v11-contracts.test.ts) guards workspace task aliases |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-v11-contracts`](../tests/contracts/stage2-v11-contracts.test.ts) guards workspace task aliases |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage2-v11-contracts`](../tests/contracts/stage2-v11-contracts.test.ts) guards workspace task aliases |
| `PATCH /api/v1/workspaces/:workspaceId/tasks/:taskRef` | 更新 | success403 | 試験間照合 | [`issue145-http`](../tests/contracts/issue145-http.test.ts) #145 audits a denied parent %s exactly once |
| `POST /api/v1/tasks/:taskRef/reorder` | 更新 | success403 | 試験間照合 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) preserves approvalStatus on task mutation |
| `GET /api/v1/projects/:projectId/custom-fields` | 参照 | success403 | 同一試験 | [`stage5b-38-custom-fields`](../tests/contracts/stage5b-38-custom-fields.test.ts) enforces required fields |
| `GET /api/v1/tasks/:taskId/recurrence` | 参照 | success404 | 同一試験 | [`stage5a-36-recurrence-csv`](../tests/contracts/stage5a-36-recurrence-csv.test.ts) supports recurrence CRUD |
| `GET /api/v1/tasks/:taskRef/timeline/bookmark` | 参照 | success404 | 同一試験 | [`stage35-task-timeline`](../tests/contracts/stage35-task-timeline.test.ts) isolates bookmarks |
| `GET /api/v1/tasks/:taskRef/timeline/newer` | 参照 | success404 | 同一試験 | [`stage35-task-timeline`](../tests/contracts/stage35-task-timeline.test.ts) upgrades cleanly |
| `GET /api/v1/tasks/:taskRef/timeline/summary` | 参照 | success404 | 同一試験 | [`stage35-task-timeline`](../tests/contracts/stage35-task-timeline.test.ts) upgrades cleanly |
| `GET /api/v1/workspaces/:workspaceId/task-templates` | 参照 | success403 | 同一試験 | [`stage5a-35-templates`](../tests/contracts/stage5a-35-templates.test.ts) supports TaskTemplate |
| `MCP get_task` | 参照 | success404 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) limits business app |
| `MCP list_tasks` | 参照 | success404 | 同一試験 | [`stage5b-37-accesskit`](../tests/contracts/stage5b-37-accesskit.test.ts) L0 keeps the signed-in |
| `GET /api/v1/projects/:projectId/dependencies` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) enforces startOn |
| `GET /api/v1/tasks/:taskId/similar` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) handles Triage lifecycle |
| `GET /api/v1/tasks/:taskRef/followers` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) keeps task follower |
| `GET /api/v1/tasks/:taskRef/reactions` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase28b-rich-text-reactions`](../tests/contracts/phase28b-rich-text-reactions.test.ts) enforces reactions authz |
| `GET /api/v1/workspaces/:workspaceId/custom-fields` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-38-custom-fields`](../tests/contracts/stage5b-38-custom-fields.test.ts) supports CRUD, options |
| `GET /api/v1/workspaces/:workspaceId/requests` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps private reports |
| `GET /api/v1/workspaces/:workspaceId/tasks/:taskRef` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`issue-resolve-search`](../tests/contracts/issue-resolve-search.test.ts) hides display keys |
| `GET /api/v1/workspaces/:workspaceId/trash` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) filters, restores and purges |
| `MCP get_task_recurrence` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-36-recurrence-csv`](../tests/contracts/stage5a-36-recurrence-csv.test.ts) supports recurrence CRUD |
| `MCP list_custom_fields` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-38-custom-fields`](../tests/contracts/stage5b-38-custom-fields.test.ts) enforces required fields |
| `MCP list_task_activity` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `MCP list_task_approvals` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `MCP list_task_comments` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `MCP list_task_dependencies` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) exposes symmetric MCP |
| `MCP list_templates` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-35-templates`](../tests/contracts/stage5a-35-templates.test.ts) exposes list_templates |
| `MCP list_trash` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-20-collaboration-workbench-mcp`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) exposes symmetric MCP |
| `MCP search_tasks` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`mcp-read-idempotent-create`](../tests/contracts/mcp-read-idempotent-create.test.ts) supports MCP reads |
| `GET /api/v1/tasks/:taskRef/dependencies` | 参照 | success404 | 試験間照合 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) enforces startOn |

### プロジェクト・計画

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/projects/:projectId/messages/:messageId/convert-to-task` | 更新 | success403 | 同一試験 | [`phase30b-project-messages`](../tests/contracts/phase30b-project-messages.test.ts) covers T1-T6/T8 regressions |
| `PUT /api/v1/projects/:projectId/planning` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps private reports and drafts |
| `MCP apply_project_template` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) keeps unkeyed create |
| `MCP create_project_section` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-19-timeline-dependencies`](../tests/contracts/stage3-19-timeline-dependencies.test.ts) shares creation keys |
| `MCP delete_project_section` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage45-28-project-sections`](../tests/contracts/stage45-28-project-sections.test.ts) emits project.section |
| `MCP reorder_project_section` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage45-28-project-sections`](../tests/contracts/stage45-28-project-sections.test.ts) emits project.section |
| `MCP update_project` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) PATCH, archive/restore |
| `MCP update_project_section` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage45-28-project-sections`](../tests/contracts/stage45-28-project-sections.test.ts) emits project.section |
| `POST /api/v1/projects/:projectId/messages/:messageId/pin` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`phase30b-project-messages`](../tests/contracts/phase30b-project-messages.test.ts) supports CRUD, pin sorting |
| `PUT /api/v1/projects/:projectId/overview` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`v62-backup-restore`](../tests/contracts/v62-backup-restore.test.ts) preserves all v47-v62 tables |
| `DELETE /api/v1/projects/:projectId/dashboard/layout` | 更新 | success404 | 試験間照合 | [`stage2-15-dashboard`](../tests/contracts/stage2-15-dashboard.test.ts) stores per-user layouts |
| `PUT /api/v1/projects/:projectId/dashboard/layout` | 更新 | success404 | 試験間照合 | [`stage2-15-dashboard`](../tests/contracts/stage2-15-dashboard.test.ts) stores per-user layouts |
| `GET /api/v1/projects/:projectId/dashboard` | 参照 | success404 | 同一試験 | [`stage2-15-dashboard`](../tests/contracts/stage2-15-dashboard.test.ts) enforces 404 for private |
| `GET /api/v1/projects/:projectId/messages` | 参照 | success404 | 同一試験 | [`phase30b-project-messages`](../tests/contracts/phase30b-project-messages.test.ts) supports CRUD, pin sorting |
| `GET /api/v1/projects/:projectId/planning` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps private reports |
| `GET /api/v1/projects/:projectId/views` | 参照 | success404 | 同一試験 | [`stage3-21-preferences-view-tabs`](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) separates outsider |
| `GET /api/v1/project-templates/:templateId/versions` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`v62-backup-restore`](../tests/contracts/v62-backup-restore.test.ts) preserves all v47-v62 tables |
| `GET /api/v1/projects/:projectId/messages/:messageId` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase30b-project-messages`](../tests/contracts/phase30b-project-messages.test.ts) supports CRUD, pin sorting |
| `GET /api/v1/projects/:projectId/overview` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`v62-backup-restore`](../tests/contracts/v62-backup-restore.test.ts) preserves all v47-v62 tables |
| `GET /api/v1/workspaces/:workspaceId/project-templates` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-35-templates`](../tests/contracts/stage5a-35-templates.test.ts) snapshots projects |
| `MCP list_project_sections` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage45-28-project-sections`](../tests/contracts/stage45-28-project-sections.test.ts) emits project.section |
| `MCP list_project_views` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage3-21-preferences-view-tabs`](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) exposes symmetric MCP |
| `GET /api/v1/projects/:projectId/dashboard/layout` | 参照 | success404 | 試験間照合 | [`stage2-15-dashboard`](../tests/contracts/stage2-15-dashboard.test.ts) stores per-user layouts |
| `MCP list_projects` | 参照 | success403 | 試験間照合 | [`mcp-read-idempotent-create`](../tests/contracts/mcp-read-idempotent-create.test.ts) supports MCP reads |

### 開発フロー・自動化

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `MCP complete_project_cycle` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) creates and completes |
| `MCP create_project_cycle` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) creates and completes |
| `MCP decide_triage_task` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) creates and completes |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | 参照 | success404 | 同一試験 | [`r2-p2-rule-publication-api`](../tests/contracts/r2-p2-rule-publication-api.test.ts) publishes decision |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | 参照 | success404 | 同一試験 | [`r2-p2-rule-publication-api`](../tests/contracts/r2-p2-rule-publication-api.test.ts) publishes decision |
| `GET /api/v1/projects/:projectId/cycles` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) manages cycles |
| `GET /api/v1/projects/:projectId/github-webhook` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) enforces GitHub Webhook |
| `GET /api/v1/projects/:projectId/github-webhook/deliveries` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) enforces GitHub Webhook |
| `GET /api/v1/projects/:projectId/schedules` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage4-24-schedules`](../tests/contracts/stage4-24-schedules.test.ts) detects stalled tasks |
| `GET /api/v1/projects/:projectId/schedules/:jobId/runs` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage4-24-schedules`](../tests/contracts/stage4-24-schedules.test.ts) detects stalled tasks |
| `GET /api/v1/tasks/:taskId/github-links` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) enforces GitHub Webhook |
| `MCP list_task_github_links` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-40-dev-flow`](../tests/contracts/stage5b-40-dev-flow.test.ts) enforces GitHub Webhook |
| `MCP list_triage_tasks` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) returns only the requested |
| `GET /api/v1/projects/:projectId/triage` | 参照 | success404 | 試験間照合 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) returns only the requested |

### ポートフォリオ・負荷

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) pins weekly sources |
| `PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps old submissions private |
| `PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) freezes approvals, rechecks readers |
| `PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | 更新 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) freezes approvals, rechecks readers |
| `MCP create_portfolio` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `MCP set_portfolio_projects` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `MCP upsert_user_capacity` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `PUT /api/v1/workspaces/:workspaceId/portfolio-memberships` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) rolls back the entire membership transfer |
| `GET /api/v1/workspaces/:workspaceId/portfolio-outlook` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) restricts quarterly |
| `GET /api/v1/workspaces/:workspaceId/portfolios` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) supports portfolio CRUD |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) keeps old submissions |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) restricts quarterly |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow` | 参照 | success404 | 同一試験 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) freezes approvals |
| `GET /api/v1/workspaces/:workspaceId/capacities` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `GET /api/v1/workspaces/:workspaceId/investment-queue` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) preserves the origin |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) pins weekly sources |
| `GET /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) supports portfolio CRUD |
| `GET /api/v1/workspaces/:workspaceId/workload` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) matches single-project |
| `MCP get_portfolio_rollup` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `MCP get_workspace_workload` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |
| `MCP list_portfolios` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5b-39-portfolios-capacity`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) enforces user capacity |

### AI担当者

| 操作 | 種別 | 観測区分 | 確認区分 | 登録した試験（先頭の文字列） |
|---|---|---|---|---|
| `POST /api/v1/workspaces/:workspaceId/tasks/:id/worker` | 更新 | success403 | 同一試験 | [`phase37-d-worker-results`](../tests/contracts/phase37-d-worker-results.test.ts) 37-D validates submissions |
| `POST /api/v1/workspaces/:workspaceId/workers/register` | 更新 | success403 | 同一試験 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B protects worker administration |
| `POST /api/worker/v1/tasks/:id/claim` | 更新 | success403 | 同一試験 | [`phase37-h-worker-replay`](../tests/contracts/phase37-h-worker-replay.test.ts) 37-H respects current access after |
| `POST /api/worker/v1/tasks/:id/draft` | 更新 | success404 | 同一試験 | [`phase39-cloud`](../tests/contracts/phase39-cloud.test.ts) limits cloud drafts to granted live claims |
| `POST /api/worker/v1/tasks/:id/renew` | 更新 | success404 | 同一試験 | [`phase38-b-runner`](../tests/contracts/phase38-b-runner.test.ts) 38-D returns work on grant withdrawal |
| `POST /api/worker/v1/tasks/:id/result` | 更新 | success404 | 同一試験 | [`phase37-d-worker-results`](../tests/contracts/phase37-d-worker-results.test.ts) 37-D handles both commit orders |
| `POST /api/v1/workspaces/:workspaceId/workers/grant` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B serializes worker management |
| `POST /api/v1/workspaces/:workspaceId/workers/restart` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B serializes worker management |
| `POST /api/v1/workspaces/:workspaceId/workers/stop` | 更新 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B protects worker administration |
| `POST /api/v1/workspaces/:workspaceId/workers/extend` | 更新 | success403 | 試験間照合 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B serializes worker management |
| `GET /api/worker/v1/projects/:projectId/access` | 参照 | success404 | 同一試験 | [`phase37-b-ai-workers`](../tests/contracts/phase37-b-ai-workers.test.ts) 2/3: isolates HTTP |
| `GET /api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase37-e-worker-inbox`](../tests/contracts/phase37-e-worker-inbox.test.ts) 37-E shows due waits |
| `GET /api/v1/workspaces/:workspaceId/tasks/:id/worker` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase37-d-worker-results`](../tests/contracts/phase37-d-worker-results.test.ts) 37-D records one result |
| `GET /api/v1/workspaces/:workspaceId/workers` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`stage5a-34-project-lifecycle`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) 37-B protects worker |
| `GET /api/v1/workspaces/:workspaceId/workers/audit` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase37-f-acceptance`](../tests/contracts/phase37-f-acceptance.test.ts) 37-F restricts audit |
| `GET /api/worker/v1/tasks` | 参照 | successWithoutPaired403Or404 | 拒否条件 | [`phase38-b-runner`](../tests/contracts/phase38-b-runner.test.ts) 38-B recovers lost claim |
| `GET /api/worker/v1/operations/:key` | 参照 | success404 | 試験間照合 | [`phase37-h-worker-replay`](../tests/contracts/phase37-h-worker-replay.test.ts) 37-H respects current access after %s |
