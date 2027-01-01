# Issue 199 第5N-15c段階　53操作の拒否条件と追加試験

[第5N-15aの両DB記録](issue199-5n15-operations.md)で「要個別確認」とした53操作を、[第5N-15b](issue199-5n15-review.md)終了時点で分類した。**52操作に追加確認が必要。本人限定の1操作は業務権限拒否の追加不要**。件数は操作単位。既存試験への比較追加も含み、新規試験数や実装不具合数ではない。今回の判定を検証済みの件数には加えない。

- HTTP 30操作は[セッション試験](../tests/contracts/control-http-session.ts)で401を比較済み。うち28操作は有効なセッションと実在する対象で業務条件を確認する。正常時と同じ有効な入力・版を使い、400・409を権限拒否に数えない。
- [類似タスク検索](../packages/application/src/work/dev-flow-use-cases.ts)はPOSTだが findSimilarTasksForDraft は runRead を使う。元の更新台帳に残し、読取拒否と結果の絞り込みを確認する。更新成功イベントを要求しない。
- [UI設定](../packages/application/src/work/ui-preferences-use-cases.ts)は対象が actor.userId に固定され、別の所属や利用者を指定できない。利用者消失時の404は役割拒否ではない。[既存の分離試験](../tests/contracts/stage3-21-preferences-view-tabs.test.ts)と400・401・409の比較を維持する。[プロフィールと不在設定](../apps/server/src/routes/profile.ts)は所属を指定できるため別判定。
- MCP 22操作は[読取専用の拒否](../tests/contracts/mcp-sdk-parity.test.ts)が引数検証前に成立する。書込スコープのある主体で業務条件を検証する。HTTPと共通の処理でもMCP側の主体・対象・結果を照合する。409の再送比較は別条件。
- [資格交換](../tests/contracts/phase37-b-ai-workers.test.ts)は旧資格とCookie併用の401、正常発行を確認済み。発行前後の比較を加える。入口での拒否とサービス到達後の拒否を分け、専用監査の件数と試行回数を区別する。

## 操作別の判定

下表は追加試験の条件。更新拒否では対象表に加えて[共通の通知・配送・成功監査など](../tests/contracts/rejected-write.ts)を比較する。拒否監査は操作の契約に従い、通常の監査・専用監査・対象特定前の記録なしを区別する。権限のない対象のIDや内容は開示しない。対象を絞って成功する仕様では変更件数と対象外データの維持を確認する。

| 操作 | 区分 | 追加 | 確認条件と主な比較対象 |
|---|---|---|---|
| `POST /api/worker/oauth/token` | 資格交換 | 要 | 旧資格での交換拒否。トークン発行・資格更新なし、専用監査の集約を確認 |
| `MCP apply_project_template` | MCP | 要 | 利用できないテンプレート。プロジェクト・初期タスクの作成なし |
| `MCP complete_project_cycle` | MCP | 要 | サイクル管理権限なし。終了状態・繰越先を維持 |
| `MCP complete_task` | MCP | 要 | タスク書込不可。完了・ステータス・繰返しを維持 |
| `MCP create_portfolio` | MCP | 要 | 作成を許可されないワークスペース。ポートフォリオ追加なし |
| `MCP create_project_cycle` | MCP | 要 | サイクル管理権限なし。サイクル追加なし |
| `MCP decide_task_approval` | MCP | 要 | 承認者・有効な代理人のいずれでもない。承認票・タスクを維持 |
| `MCP decide_triage_task` | MCP | 要 | トリアージ権限なし。判定・移動先を維持 |
| `MCP delete_project_section` | MCP | 要 | セクション削除権限なし。所属・順序を維持 |
| `MCP delete_task_comment` | MCP | 要 | 削除権限のない他者コメント。本文・リアクションを維持 |
| `MCP delete_task_recurrence` | MCP | 要 | タスク書込不可。繰返し・生成記録を維持 |
| `MCP mark_inbox_read` | MCP | 要 | 他人の受信項目。既読状態を維持 |
| `MCP move_task` | MCP | 要 | 移動先への書込不可。移動元・移動先の所属を維持 |
| `MCP reorder_project_section` | MCP | 要 | セクション編集権限なし。全件の順序を維持 |
| `MCP restore_trash_item` | MCP | 要 | 復元権限なし。子項目を含む削除状態を維持 |
| `MCP set_portfolio_projects` | MCP | 要 | 編集不可のポートフォリオ。既存の案件構成を維持 |
| `MCP update_custom_field` | MCP | 要 | フィールド管理権限なし。定義・選択肢・値を維持 |
| `MCP update_project` | MCP | 要 | 編集不可のプロジェクト。属性・版を維持 |
| `MCP update_project_section` | MCP | 要 | セクション編集権限なし。名称・版を維持 |
| `MCP update_task` | MCP | 要 | タスク書込不可。属性・版を維持 |
| `MCP update_task_comment` | MCP | 要 | 編集権限のない他者コメント。本文・版を維持 |
| `MCP upsert_task_recurrence` | MCP | 要 | タスク書込不可。繰返し設定を作成・変更しない |
| `MCP upsert_user_capacity` | MCP | 要 | 編集対象外の利用者。稼働枠を作成・変更しない |
| `DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId` | HTTP | 要 | 招待管理権限なし。招待の有効状態を維持 |
| `PATCH /api/v1/projects/:projectId/lead` | HTTP | 要 | 責任者変更権限なし。責任者・所属を維持 |
| `POST /api/v1/projects/:projectId/statuses` | HTTP | 要 | ステータス管理権限なし。定義・並び順を維持 |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/disable` | HTTP | 要 | メンバー管理権限なし。利用状態・セッションを維持 |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/enable` | HTTP | 要 | メンバー管理権限なし。無効状態を維持 |
| `DELETE /api/v1/tasks/:taskRef/followers/:userId` | HTTP | 要 | 閲覧対象外のタスク。フォロー関係を維持 |
| `DELETE /api/v1/tasks/:taskRef/reactions/:emoji` | HTTP | 要 | 閲覧対象外のタスク。既存のリアクションを維持 |
| `POST /api/v1/tasks/:taskRef/comments/:commentId/reactions` | HTTP | 要 | 閲覧対象外のコメント。リアクション追加なし |
| `POST /api/v1/tasks/:taskRef/followers` | HTTP | 要 | 閲覧対象外のタスク。フォロワー追加なし |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | HTTP | 要 | 所属外ワークスペース。既読状態を維持。所属内の非公開項目は件数からも除外 |
| `PUT /api/v1/tasks/:taskRef/followers/me` | HTTP | 要 | 閲覧対象外のタスク。本人のフォロー状態を維持 |
| `POST /api/v1/projects/:projectId/similar-tasks` | 読取 | 要 | 閲覧対象外のプロジェクト。候補・件数の非開示を確認 |
| `PATCH /api/v1/workspaces/:workspaceId/notifications/preferences` | HTTP | 要 | 所属外ワークスペース。通知設定・版を維持 |
| `PUT /api/v1/projects/:projectId/overview` | HTTP | 要 | 概要編集権限なし。概要・改訂履歴を維持 |
| `PUT /api/v1/workspaces/:workspaceId/portfolio-memberships` | HTTP | 要 | 変更対象に編集不可の案件を含む。所属変更の部分反映なし |
| `PATCH /api/v1/me/profile` | HTTP | 要 | 所属外のworkspaceIdをクエリ指定。本人情報・版を維持 |
| `PUT /api/v1/me/out-of-office` | HTTP | 要 | 所属外のworkspaceIdを本文指定。不在設定・代理関係を維持 |
| `PATCH /api/v1/me/preferences` | 本人限定 | 不要 | 本人固定。別利用者の設定分離・入力拒否・競合は既存試験あり |
| `DELETE /api/v1/project-templates/:templateId` | HTTP | 要 | 削除権限のないテンプレート。利用可能状態を維持 |
| `DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | HTTP | 要 | ライブラリ管理権限なし。定義・参照を維持 |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | HTTP | 要 | 所属外ワークスペース。お気に入りを維持 |
| `PATCH /api/v1/project-templates/:templateId` | HTTP | 要 | 編集不可のテンプレート。内容・改訂履歴を維持 |
| `PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | HTTP | 要 | ライブラリ管理権限なし。定義・選択肢を維持 |
| `POST /api/v1/workspaces/:workspaceId/custom-fields` | HTTP | 要 | ライブラリ管理権限なし。定義追加なし |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move` | HTTP | 要 | 移動先に書込不可。移動元・移動先の所属を維持 |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder` | HTTP | 要 | 書込不可の対象。順序・所属を維持 |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start` | HTTP | 要 | 書込不可の対象。着手状態・版を維持 |
| `POST /api/v1/workspaces/:workspaceId/workers/grant` | HTTP | 要 | AI管理権限なし。許可・依頼状態を維持 |
| `POST /api/v1/workspaces/:workspaceId/workers/restart` | HTTP | 要 | AI管理権限なし。停止状態・資格を維持 |
| `POST /api/v1/workspaces/:workspaceId/workers/stop` | HTTP | 要 | 停止権限なし。登録・実行中の依頼を維持 |
