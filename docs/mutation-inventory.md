# 更新入口一覧

HTTP の変更メソッドと readOnlyHint が false の MCP ツールを列挙。○ は登録箇所の文字列に版・再送キーの識別子があることを示す。— でも共通ハンドラーで検査する場合がある。必須性や再送の保証はこの表だけでは判定できない。

後半3列は [#143 の分類基準と調査結果](issue143-entry-review.md) に沿った静的レビュー。件数は入口単位で集計する。

照合 75件、条件付 6件、任意 10件、未指定 19件、部分 9件、追記 45件、状態 39件、再評価 2件、出力 5件。

| 種別 | 入口 | 版の識別子 | 再送キー | 従来の確認観点 | 分類 | 判定 | 版の対象・操作条件 |
|---|---|---|---|---|---|---|---|
| DELETE | [`/api/v1/approval-delegations/:delegationId`](../apps/server/src/routes/collaboration.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 委任IDと本人の取消権限、未取消を確認 |
| DELETE | [`/api/v1/attachments/:attachmentId`](../apps/server/src/routes/attachments.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 添付IDと対象版。復元は削除状態も確認 |
| DELETE | [`/api/v1/notes/:noteId`](../apps/server/src/routes/notes.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| DELETE | [`/api/v1/project-templates/:templateId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 編集・削除するテンプレートの版 |
| DELETE | [`/api/v1/projects/:projectId/custom-fields/:fieldId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | 未使用時は表示版なしで削除可能。利用中の影響確認とは別 |
| DELETE | [`/api/v1/projects/:projectId/cycles/:cycleId`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | サイクル版と操作可能な状態 |
| DELETE | [`/api/v1/projects/:projectId/dashboard/layout`](../apps/server/src/routes/dashboard.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 本人の保存済み配置を削除。別タブの保存を検出できない |
| DELETE | [`/api/v1/projects/:projectId/github-webhook`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | Webhookの現行版 |
| DELETE | [`/api/v1/projects/:projectId/members/:userId`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 既存更新 | 未指定 | 削除対象メンバーの権限変更や再加入を識別する前提がない |
| DELETE | [`/api/v1/projects/:projectId/messages/:messageId/reactions/:emoji`](../apps/server/src/routes/messages.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| DELETE | [`/api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji`](../apps/server/src/routes/messages.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| DELETE | [`/api/v1/projects/:projectId/messages/:messageId/replies/:replyId`](../apps/server/src/routes/messages.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | メッセージまたは返信の版。固定変更も含む |
| DELETE | [`/api/v1/projects/:projectId/messages/:messageId`](../apps/server/src/routes/messages.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | メッセージまたは返信の版。固定変更も含む |
| DELETE | [`/api/v1/projects/:projectId/schedules/:jobId`](../apps/server/src/routes/schedules.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | ジョブIDだけで削除し、他者の設定変更を検出できない |
| DELETE | [`/api/v1/projects/:projectId/sections/:sectionId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 削除するセクション版。移動先は別途存在を確認 |
| DELETE | [`/api/v1/projects/:projectId/statuses/:statusId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | expectedFieldId と expectedFieldVersion が省略可能 |
| DELETE | [`/api/v1/projects/:projectId/views/:tabId`](../apps/server/src/routes/ui-preferences.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 表示タブの版 |
| DELETE | [`/api/v1/projects/:projectId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | プロジェクト版。アーカイブ状態も確認 |
| DELETE | [`/api/v1/task-templates/:templateId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 編集・削除するテンプレートの版 |
| DELETE | [`/api/v1/tasks/:taskId/recurrence`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 繰り返し設定IDと設定版 |
| DELETE | [`/api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| DELETE | [`/api/v1/tasks/:taskRef/comments/:commentId`](../apps/server/src/routes/collaboration.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | コメントIDとコメント版 |
| DELETE | [`/api/v1/tasks/:taskRef/dependencies/:dependencyId`](../apps/server/src/routes/work.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 依存関係IDと操作元タスク版 |
| DELETE | [`/api/v1/tasks/:taskRef/followers/:userId`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 対象ユーザーとタスクのフォロー関係の有無 |
| DELETE | [`/api/v1/tasks/:taskRef/reactions/:emoji`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| DELETE | [`/api/v1/tasks/:taskRef`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| DELETE | [`/api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | ライブラリ定義の表示版を省略すると現行版を採用 |
| DELETE | [`/api/v1/workspaces/:workspaceId/invitations/:invitationId`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 招待IDと受諾・失効・取消の状態 |
| DELETE | [`/api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId`](../apps/server/src/routes/work.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人のお気に入り対象が存在すること |
| DELETE | [`/api/v1/workspaces/:workspaceId/members/:userId`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 既存更新 | 未指定 | 削除対象メンバーの権限変更や再加入を識別する前提がない |
| DELETE | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | expectedVersion がない場合、削除条件から版を除外 |
| DELETE | [`/api/v1/workspaces/:workspaceId/trash/:itemType/:itemId`](../apps/server/src/routes/collaboration.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | ごみ箱内の対象・削除状態・操作権限。再削除時の世代識別は別途検証 |
| MCP | [`apply_project_template`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | テンプレートから新しいプロジェクトまたはタスクを生成 |
| MCP | [`apply_task_template`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | テンプレートから新しいプロジェクトまたはタスクを生成 |
| MCP | [`complete_project_cycle`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | サイクル版と操作可能な状態 |
| MCP | [`complete_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| MCP | [`create_custom_field`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | フィールド定義の新規追加 |
| MCP | [`create_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | ノートの新規作成 |
| MCP | [`create_portfolio`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | ポートフォリオの新規作成 |
| MCP | [`create_project_cycle`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | サイクルの新規作成 |
| MCP | [`create_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | セクションの新規追加 |
| MCP | [`create_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | タブの新規作成。既定タブ切替の副作用は別途検証 |
| MCP | [`create_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 既存コメントを上書きしない投稿 |
| MCP | [`create_task_dependency`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | ○ | 作成・追記（再送は別途確認） | 既存更新 | 照合 | 依存元タスク版と両端のタスク |
| MCP | [`create_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | タスクの新規作成 |
| MCP | [`decide_task_approval`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 承認版・保留状態 | 既存更新 | 照合 | 保留中の通常承認の版。タスク版とは別 |
| MCP | [`decide_triage_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | トリアージ対象のタスク版 |
| MCP | [`delete_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| MCP | [`delete_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 削除するセクション版。移動先は別途存在を確認 |
| MCP | [`delete_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 表示タブの版 |
| MCP | [`delete_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | コメントIDとコメント版 |
| MCP | [`delete_task_dependency`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 依存関係IDと操作元タスク版 |
| MCP | [`delete_task_recurrence`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 繰り返し設定IDと設定版 |
| MCP | [`mark_inbox_read`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| MCP | [`move_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| MCP | [`purge_trash_item`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | ごみ箱内の対象・削除状態・操作権限。再削除時の世代識別は別途検証 |
| MCP | [`reorder_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 部分 | 移動元セクション版のみ。指定した前後行の変更を照合しない |
| MCP | [`reorder_project_views`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 未指定 | 現在のタブID集合は確認するが同じ集合内の並べ替えを検知できない |
| MCP | [`request_task_approval`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 承認依頼を新規作成。決定・取消は別入口 |
| MCP | [`request_task_change_set`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 変更セット申請を新規作成。対象を即時更新しない。確定時の照合は回答・実行側 |
| MCP | [`restore_note_revision`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| MCP | [`restore_trash_item`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | ごみ箱内の対象・削除状態・操作権限。再削除時の世代識別は別途検証 |
| MCP | [`set_portfolio_projects`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | ポートフォリオ版と置換するプロジェクト集合 |
| MCP | [`set_task_custom_fields`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 任意 | expectedTaskVersion が省略可能。MCPとHTTPで同一の更新処理 |
| MCP | [`start_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 開始可能な状態と引受条件を更新時に再確認 |
| MCP | [`update_custom_field`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | 対象フィールド定義の版 |
| MCP | [`update_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| MCP | [`update_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | セクション版。MCPの入力は正の整数のみで初期版0は不可 |
| MCP | [`update_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 表示タブの版 |
| MCP | [`update_project`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | プロジェクト版。アーカイブ状態も確認 |
| MCP | [`update_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | コメントIDとコメント版 |
| MCP | [`update_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| MCP | [`upsert_task_recurrence`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 作成時と既存更新時で版条件を分ける | 既存更新 | 条件付 | 既存は設定IDと版を必須とし、新規は両方を省略 |
| MCP | [`upsert_user_capacity`](../packages/integrations/mcp-sdk/src/tool-registry.ts) | ○ | — | 作成時と既存更新時で版条件を分ける | 既存更新 | 条件付 | 既存は容量レコードの版。新規は未作成を条件にする |
| PATCH | [`/api/v1/admin/settings/signup-policy`](../apps/server/src/routes/admin.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 登録方式と許可ドメインの変更前の版がない |
| PATCH | [`/api/v1/me/preferences`](../apps/server/src/routes/ui-preferences.ts) | — | — | 本人の選択・反応・既読状態 | 既存更新 | 未指定 | 本人の保存済み設定やプロフィールを編集。既存値の版を受け取らない |
| PATCH | [`/api/v1/me/profile`](../apps/server/src/routes/profile.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 本人の保存済み設定やプロフィールを編集。既存値の版を受け取らない |
| PATCH | [`/api/v1/notes/:noteId`](../apps/server/src/routes/notes.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| PATCH | [`/api/v1/project-templates/:templateId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 編集・削除するテンプレートの版 |
| PATCH | [`/api/v1/projects/:projectId/custom-fields/:fieldId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | 対象フィールド定義の版 |
| PATCH | [`/api/v1/projects/:projectId/cycles/:cycleId`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | サイクル版と操作可能な状態 |
| PATCH | [`/api/v1/projects/:projectId/dev-settings`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 開発設定の表示時点と更新時点の比較がない |
| PATCH | [`/api/v1/projects/:projectId/lead`](../apps/server/src/routes/admin.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | expectedRevision を送った場合だけ報告リビジョンと比較 |
| PATCH | [`/api/v1/projects/:projectId/members/:userId`](../apps/server/src/routes/admin.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 変更先ロールのみ受領。変更前の所属版や旧ロールがない |
| PATCH | [`/api/v1/projects/:projectId/messages/:messageId/replies/:replyId`](../apps/server/src/routes/messages.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | メッセージまたは返信の版。固定変更も含む |
| PATCH | [`/api/v1/projects/:projectId/messages/:messageId`](../apps/server/src/routes/messages.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | メッセージまたは返信の版。固定変更も含む |
| PATCH | [`/api/v1/projects/:projectId/schedules/:jobId`](../apps/server/src/routes/schedules.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | ジョブ版。削除とは契約が異なる |
| PATCH | [`/api/v1/projects/:projectId/sections/:sectionId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | セクション版。未分類グループは初期版0も許容 |
| PATCH | [`/api/v1/projects/:projectId/statuses/:statusId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | expectedFieldId と expectedFieldVersion が省略可能 |
| PATCH | [`/api/v1/projects/:projectId/views/:tabId`](../apps/server/src/routes/ui-preferences.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 表示タブの版 |
| PATCH | [`/api/v1/projects/:projectId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | プロジェクト版。アーカイブ状態も確認 |
| PATCH | [`/api/v1/task-templates/:templateId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 編集・削除するテンプレートの版 |
| PATCH | [`/api/v1/tasks/:taskRef/comments/:commentId`](../apps/server/src/routes/collaboration.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | コメントIDとコメント版 |
| PATCH | [`/api/v1/tasks/:taskRef`](../apps/server/src/routes/work.ts) | — | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| PATCH | [`/api/v1/workspaces/:workspaceId/ai/settings`](../apps/server/src/routes/ai.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 任意 | 既存設定でも expectedUpdatedAt を省略できる |
| PATCH | [`/api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | 対象フィールド定義の版 |
| PATCH | [`/api/v1/workspaces/:workspaceId/members/:userId`](../apps/server/src/routes/admin.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 変更先ロールのみ受領。変更前の所属版や旧ロールがない |
| PATCH | [`/api/v1/workspaces/:workspaceId/notifications/preferences`](../apps/server/src/routes/notifications.ts) | — | — | 本人の選択・反応・既読状態 | 既存更新 | 未指定 | 本人の保存済み設定やプロフィールを編集。既存値の版を受け取らない |
| PATCH | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | ポートフォリオ版 |
| PATCH | [`/api/v1/workspaces/:workspaceId/settings`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | ワークスペース設定の表示版がない。関連ジョブの内部版とは別 |
| PATCH | [`/api/v1/workspaces/:workspaceId/tasks/:taskRef`](../apps/server/src/routes/work.ts) | — | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| POST | [`/api/v1/approval-delegations`](../apps/server/src/routes/collaboration.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しい代理承認の委任を登録 |
| POST | [`/api/v1/approval-requests/:requestId/answer`](../apps/server/src/routes/collaboration.ts) | — | ○ | 申請状態・適用対象の前提 | 既存更新 | 部分 | 回答は申請IDと保留状態、適用は不変スナップショット。旧承認で確定しないことを操作別に検証 |
| POST | [`/api/v1/approval-requests/:requestId/reassign`](../apps/server/src/routes/collaboration.ts) | — | ○ | 申請状態・適用対象の前提 | 状態遷移 | 状態 | 再割当元が現担当者で、申請が処理可能なこと |
| POST | [`/api/v1/attachments/:attachmentId/restore`](../apps/server/src/routes/attachments.ts) | ○ | ○ | 版照合（対象レコード） | 既存更新 | 照合 | 添付IDと対象版。復元は削除状態も確認 |
| POST | [`/api/v1/attachments`](../apps/server/src/routes/attachments.ts) | — | ○ | 版照合対象・並び・集合・一括操作 | 新規・追記 | 追記 | 新しい添付の登録 |
| POST | [`/api/v1/auth/password-reset/complete`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 未使用かつ有効な再設定トークンの消費 |
| POST | [`/api/v1/bootstrap/admin`](../apps/server/src/routes/admin.ts) | — | — | 作成・追記（再送は別途確認） | 状態遷移 | 状態 | 初期管理者未作成かつ有効な初期化要求 |
| POST | [`/api/v1/due-change-requests/:operationId/withdraw`](../apps/server/src/routes/collaboration.ts) | — | ○ | 申請状態・適用対象の前提 | 状態遷移 | 状態 | 申請者自身かつ取り下げ可能な申請 |
| POST | [`/api/v1/invitations/accept`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 招待が有効かつ未受諾 |
| POST | [`/api/v1/notes/:noteId/revisions/:revisionId/restore`](../apps/server/src/routes/notes.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | 現在のノート版。履歴復元は復元元の版と区別 |
| POST | [`/api/v1/projects/:projectId/archive`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | プロジェクト版。アーカイブ状態も確認 |
| POST | [`/api/v1/projects/:projectId/automation/:rule`](../apps/server/src/routes/automation.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 部分 | 更新操作はルール revision と比較。未指定時も409となる経路を確認。check_grants は別扱い |
| POST | [`/api/v1/projects/:projectId/clone`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 元の内容を変更せずコピー先を新規作成 |
| POST | [`/api/v1/projects/:projectId/csv-exports/:exportId/download`](../apps/server/src/routes/work.ts) | — | — | 生成・照会・出力 | 状態遷移 | 状態 | 出力ジョブの段階・期限と実行時の権限を再確認 |
| POST | [`/api/v1/projects/:projectId/csv-exports/:exportId/generate`](../apps/server/src/routes/work.ts) | — | — | 生成・照会・出力 | 状態遷移 | 状態 | 出力ジョブの段階・期限と実行時の権限を再確認 |
| POST | [`/api/v1/projects/:projectId/csv-exports`](../apps/server/src/routes/work.ts) | — | — | 生成・照会・出力 | 新規・追記 | 追記 | 新しいCSV出力要求 |
| POST | [`/api/v1/projects/:projectId/custom-fields/:fieldId/restore`](../apps/server/src/routes/work.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 任意 | 削除済みフィールドの現行版で補完できる |
| POST | [`/api/v1/projects/:projectId/custom-fields`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | フィールド定義の新規追加 |
| POST | [`/api/v1/projects/:projectId/cycles/:cycleId/complete`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | サイクル版と操作可能な状態 |
| POST | [`/api/v1/projects/:projectId/cycles`](../apps/server/src/routes/dev-flow.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | サイクルの新規作成 |
| POST | [`/api/v1/projects/:projectId/dev-settings/enable`](../apps/server/src/routes/work.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 開発機能の有効化条件とキーの重複を確認 |
| POST | [`/api/v1/projects/:projectId/members`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 既存更新 | 未指定 | 新規所属は追加。既存所属にも同じ操作でロールを上書き可能 |
| POST | [`/api/v1/projects/:projectId/messages/:messageId/convert-to-task`](../apps/server/src/routes/messages.ts) | — | ○ | 作成・追記（再送は別途確認） | 既存更新 | 部分 | 既存の変換先IDは照合するが、メッセージ・返信の編集版は渡さない |
| POST | [`/api/v1/projects/:projectId/messages/:messageId/pin`](../apps/server/src/routes/messages.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | メッセージまたは返信の版。固定変更も含む |
| POST | [`/api/v1/projects/:projectId/messages/:messageId/reactions`](../apps/server/src/routes/messages.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| POST | [`/api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions`](../apps/server/src/routes/messages.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| POST | [`/api/v1/projects/:projectId/messages/:messageId/replies`](../apps/server/src/routes/messages.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しいメッセージまたは返信 |
| POST | [`/api/v1/projects/:projectId/messages`](../apps/server/src/routes/messages.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しいメッセージまたは返信 |
| POST | [`/api/v1/projects/:projectId/restore`](../apps/server/src/routes/work.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 照合 | プロジェクト版。アーカイブ状態も確認 |
| POST | [`/api/v1/projects/:projectId/schedules`](../apps/server/src/routes/schedules.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しい定期ジョブ |
| POST | [`/api/v1/projects/:projectId/sections/:sectionId/reorder`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 部分 | 移動元セクション版のみ。指定した前後行の変更を照合しない |
| POST | [`/api/v1/projects/:projectId/sections`](../apps/server/src/routes/work.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | セクションの新規追加 |
| POST | [`/api/v1/projects/:projectId/similar-tasks`](../apps/server/src/routes/dev-flow.ts) | — | — | 生成・照会・出力 | 更新対象外 | 出力 | 検索・類似度判定・草案生成・要約。提案の適用は別操作 |
| POST | [`/api/v1/projects/:projectId/statuses`](../apps/server/src/routes/admin.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新規選択肢の追加。既存選択肢の編集とは区別 |
| POST | [`/api/v1/projects/:projectId/task-templates/:templateId/apply`](../apps/server/src/routes/work.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | テンプレートから新しいプロジェクトまたはタスクを生成 |
| POST | [`/api/v1/projects/:projectId/tasks/bulk`](../apps/server/src/routes/work.ts) | ○ | ○ | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | 明示対象の全版。日程変更は scheduleShift.expectedVersions、その他は expectedVersions |
| POST | [`/api/v1/projects/:projectId/tasks/import-csv`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 新規・追記 | 追記 | CSVからタスクを新規作成 |
| POST | [`/api/v1/projects/:projectId/tasks`](../apps/server/src/routes/work.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | タスクの新規作成 |
| POST | [`/api/v1/projects/:projectId/triage/:taskId/decide`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | トリアージ対象のタスク版 |
| POST | [`/api/v1/projects/:projectId/views/reorder`](../apps/server/src/routes/ui-preferences.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 未指定 | 現在のタブID集合は確認するが同じ集合内の並べ替えを検知できない |
| POST | [`/api/v1/projects/:projectId/views`](../apps/server/src/routes/ui-preferences.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | タブの新規作成。既定タブ切替の副作用は別途検証 |
| POST | [`/api/v1/tasks/:taskRef/approvals/:approvalId/cancel`](../apps/server/src/routes/collaboration.ts) | ○ | — | 承認版・保留状態 | 既存更新 | 照合 | 保留中の通常承認IDと承認版 |
| POST | [`/api/v1/tasks/:taskRef/approvals/:approvalId/decide`](../apps/server/src/routes/collaboration.ts) | ○ | — | 承認版・保留状態 | 既存更新 | 照合 | 保留中の通常承認の版。タスク版とは別 |
| POST | [`/api/v1/tasks/:taskRef/approvals`](../apps/server/src/routes/collaboration.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 承認依頼を新規作成。決定・取消は別入口 |
| POST | [`/api/v1/tasks/:taskRef/comments/:commentId/reactions`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| POST | [`/api/v1/tasks/:taskRef/comments`](../apps/server/src/routes/collaboration.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 既存コメントを上書きしない投稿 |
| POST | [`/api/v1/tasks/:taskRef/copy`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 元の内容を変更せずコピー先を新規作成 |
| POST | [`/api/v1/tasks/:taskRef/dependencies`](../apps/server/src/routes/work.ts) | ○ | ○ | 作成・追記（再送は別途確認） | 既存更新 | 照合 | 依存元タスク版と両端のタスク |
| POST | [`/api/v1/tasks/:taskRef/due-change-requests`](../apps/server/src/routes/collaboration.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 期限変更申請を作成。承認後の適用は別操作 |
| POST | [`/api/v1/tasks/:taskRef/followers`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 対象ユーザーとタスクのフォロー関係の有無 |
| POST | [`/api/v1/tasks/:taskRef/move`](../apps/server/src/routes/work.ts) | — | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| POST | [`/api/v1/tasks/:taskRef/placements`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | タスク版。既存配置には作成時刻と移動前の所属も確認 |
| POST | [`/api/v1/tasks/:taskRef/reactions`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人・対象・絵文字の組の有無を確認 |
| POST | [`/api/v1/tasks/:taskRef/reorder`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | 移動元の版・更新日時と指定した前後行の版・更新日時・並び順 |
| POST | [`/api/v1/tasks/:taskRef/start`](../apps/server/src/routes/work.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 開始可能な状態と引受条件を更新時に再確認 |
| POST | [`/api/v1/tasks/:taskRef/timeline/comments`](../apps/server/src/routes/collaboration.ts) | — | ○ | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 既存コメントを上書きしない投稿 |
| POST | [`/api/v1/workspaces/:workspaceId/ai/automation-rule-draft`](../apps/server/src/routes/ai.ts) | — | — | 生成・照会・出力 | 更新対象外 | 出力 | 検索・類似度判定・草案生成・要約。提案の適用は別操作 |
| POST | [`/api/v1/workspaces/:workspaceId/ai/note-draft`](../apps/server/src/routes/ai.ts) | — | — | 生成・照会・出力 | 更新対象外 | 出力 | 検索・類似度判定・草案生成・要約。提案の適用は別操作 |
| POST | [`/api/v1/workspaces/:workspaceId/ai/search-assist`](../apps/server/src/routes/ai.ts) | — | — | 生成・照会・出力 | 更新対象外 | 出力 | 検索・類似度判定・草案生成・要約。提案の適用は別操作 |
| POST | [`/api/v1/workspaces/:workspaceId/ai/task-summary`](../apps/server/src/routes/ai.ts) | — | — | 生成・照会・出力 | 更新対象外 | 出力 | 検索・類似度判定・草案生成・要約。提案の適用は別操作 |
| POST | [`/api/v1/workspaces/:workspaceId/custom-fields`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 新規・追記 | 追記 | フィールド定義の新規追加 |
| POST | [`/api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| POST | [`/api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| POST | [`/api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| POST | [`/api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| POST | [`/api/v1/workspaces/:workspaceId/inbox/read-all`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人の受信項目と既読・アーカイブ状態 |
| POST | [`/api/v1/workspaces/:workspaceId/invitations`](../apps/server/src/routes/admin.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しい招待の発行 |
| POST | [`/api/v1/workspaces/:workspaceId/me/recents`](../apps/server/src/routes/work.ts) | — | — | 本人の選択・反応・既読状態 | 自動処理 | 再評価 | 本人の閲覧事実を最新の履歴に反映 |
| POST | [`/api/v1/workspaces/:workspaceId/me/sidebar-project-order`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 未指定 | 移動先と配置方向のみで旧順序を検出できない |
| POST | [`/api/v1/workspaces/:workspaceId/members/:userId/disable`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 対象者の有効・無効状態と管理者制約を確認 |
| POST | [`/api/v1/workspaces/:workspaceId/members/:userId/enable`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 対象者の有効・無効状態と管理者制約を確認 |
| POST | [`/api/v1/workspaces/:workspaceId/members/:userId/password-reset-token`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 新規・追記 | 追記 | 新しいパスワード再設定トークンの発行 |
| POST | [`/api/v1/workspaces/:workspaceId/members`](../apps/server/src/routes/admin.ts) | — | — | 状態遷移・対象の存在条件 | 新規・追記 | 追記 | 未所属の利用者を追加。既存所属には拒否 |
| POST | [`/api/v1/workspaces/:workspaceId/notes`](../apps/server/src/routes/notes.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | ノートの新規作成 |
| POST | [`/api/v1/workspaces/:workspaceId/notifications/bounces`](../apps/server/src/routes/notifications.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 配信失敗の登録または解除。対象者の現状と操作条件を確認 |
| POST | [`/api/v1/workspaces/:workspaceId/portfolios`](../apps/server/src/routes/portfolios.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | ポートフォリオの新規作成 |
| POST | [`/api/v1/workspaces/:workspaceId/project-templates/:templateId/apply`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | テンプレートから新しいプロジェクトまたはタスクを生成 |
| POST | [`/api/v1/workspaces/:workspaceId/project-templates`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しいテンプレートの保存 |
| POST | [`/api/v1/workspaces/:workspaceId/projects`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新規プロジェクトまたはワークスペース作成 |
| POST | [`/api/v1/workspaces/:workspaceId/requests`](../apps/server/src/routes/portfolios.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | フォームのトークンと設定版を確認して依頼を新規登録 |
| POST | [`/api/v1/workspaces/:workspaceId/rules/publish`](../apps/server/src/routes/rules.ts) | ○ | — | 状態遷移・対象の存在条件 | 新規・追記 | 追記 | ルールの新しい版を発行。同じルールID・版の重複を拒否 |
| POST | [`/api/v1/workspaces/:workspaceId/task-templates`](../apps/server/src/routes/work.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新しいテンプレートの保存 |
| POST | [`/api/v1/workspaces/:workspaceId/tasks/:taskRef/move`](../apps/server/src/routes/work.ts) | — | — | 版照合（対象レコード） | 既存更新 | 照合 | タスク版。移動は移動先とカスタム項目の影響も確認 |
| POST | [`/api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | 移動元の版・更新日時と指定した前後行の版・更新日時・並び順 |
| POST | [`/api/v1/workspaces/:workspaceId/tasks/:taskRef/start`](../apps/server/src/routes/work.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | 開始可能な状態と引受条件を更新時に再確認 |
| POST | [`/api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore`](../apps/server/src/routes/collaboration.ts) | — | — | 状態遷移・対象の存在条件 | 状態遷移 | 状態 | ごみ箱内の対象・削除状態・操作権限。再削除時の世代識別は別途検証 |
| POST | [`/api/v1/workspaces`](../apps/server/src/routes/admin.ts) | — | — | 作成・追記（再送は別途確認） | 新規・追記 | 追記 | 新規プロジェクトまたはワークスペース作成 |
| POST | [`/api/webhooks/github/:webhookId`](../apps/server/src/routes/dev-flow.ts) | — | — | 状態遷移・対象の存在条件 | 自動処理 | 再評価 | Webhook受信時に現在の連携設定と対象を参照して反映 |
| PUT | [`/api/v1/me/out-of-office`](../apps/server/src/routes/profile.ts) | — | — | 本人の選択・反応・既読状態 | 既存更新 | 未指定 | 本人の保存済み設定やプロフィールを編集。既存値の版を受け取らない |
| PUT | [`/api/v1/projects/:projectId/custom-fields/reorder`](../apps/server/src/routes/work.ts) | — | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 未指定 | 有効なフィールド集合は照合。同一集合での順序競合を検出できない |
| PUT | [`/api/v1/projects/:projectId/dashboard/layout`](../apps/server/src/routes/dashboard.ts) | — | — | 版照合対象・個別契約 | 既存更新 | 未指定 | 個人配置の新規保存と既存更新を区別せず上書き |
| PUT | [`/api/v1/projects/:projectId/github-webhook`](../apps/server/src/routes/dev-flow.ts) | ○ | — | 作成時と既存更新時で版条件を分ける | 既存更新 | 条件付 | 既存のWebhook設定には版が必須 |
| PUT | [`/api/v1/projects/:projectId/overview`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | 概要の expectedRevision |
| PUT | [`/api/v1/projects/:projectId/planning`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 部分 | フォーム・報告 revision と関連フィールド版を照合。版欠落でも競合扱いとなる経路あり |
| PUT | [`/api/v1/projects/:projectId/views/settings`](../apps/server/src/routes/ui-preferences.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 照合 | 個人・共有のスコープとタブ集合を含む expectedRevision |
| PUT | [`/api/v1/tasks/:taskId/custom-fields`](../apps/server/src/routes/work.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 任意 | expectedTaskVersion が省略可能。MCPとHTTPで同一の更新処理 |
| PUT | [`/api/v1/tasks/:taskId/recurrence`](../apps/server/src/routes/work.ts) | ○ | — | 作成時と既存更新時で版条件を分ける | 既存更新 | 条件付 | 既存は設定IDと版を必須とし、新規は両方を省略 |
| PUT | [`/api/v1/tasks/:taskRef/followers/me`](../apps/server/src/routes/collaboration.ts) | — | — | 版照合対象・並び・集合・一括操作 | 状態遷移 | 状態 | 対象ユーザーとタスクのフォロー関係の有無 |
| PUT | [`/api/v1/tasks/:taskRef/timeline/bookmark`](../apps/server/src/routes/collaboration.ts) | ○ | — | 本人の選択・反応・既読状態 | 既存更新 | 照合 | ブックマーク expectedRevision とアクセス条件 accessVersion |
| PUT | [`/api/v1/workspaces/:workspaceId/capacities/:userId`](../apps/server/src/routes/portfolios.ts) | ○ | — | 作成時と既存更新時で版条件を分ける | 既存更新 | 条件付 | 既存は容量レコードの版。新規は未作成を条件にする |
| PUT | [`/api/v1/workspaces/:workspaceId/me/favorites`](../apps/server/src/routes/work.ts) | — | — | 本人の選択・反応・既読状態 | 状態遷移 | 状態 | 本人と対象の組のお気に入り登録 |
| PUT | [`/api/v1/workspaces/:workspaceId/me/personal-lists`](../apps/server/src/routes/ui-preferences.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | リスト種別と対象利用者単位の revision |
| PUT | [`/api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority`](../apps/server/src/routes/collaboration.ts) | — | — | 本人の選択・反応・既読状態 | 既存更新 | 部分 | expectedPriority で旧値を照合。同値に戻る更新も検出するか決定 |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolio-memberships`](../apps/server/src/routes/portfolios.ts) | ○ | — | 状態遷移・対象の存在条件 | 既存更新 | 照合 | 各変更のポートフォリオ版。失敗時は同じトランザクションを取り消す |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・個別契約 | 既存更新 | 部分 | 週次報告の revision と対象週。版欠落も競合になる経路を確認 |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery`](../apps/server/src/routes/portfolios.ts) | ○ | — | 申請状態・適用対象の前提 | 既存更新 | 照合 | 取消対象四半期と審査フローの version |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow`](../apps/server/src/routes/portfolios.ts) | ○ | — | 申請状態・適用対象の前提 | 既存更新 | 部分 | フロー version と申請時の計画 revision を照合。欠落時と競合時の応答を区別する必要あり |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合（対象レコード） | 既存更新 | 条件付 | 四半期計画の revision を既存の最新版または初期値0と照合 |
| PUT | [`/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/projects`](../apps/server/src/routes/portfolios.ts) | ○ | — | 版照合対象・並び・集合・一括操作 | 既存更新 | 照合 | ポートフォリオ版と置換するプロジェクト集合 |
