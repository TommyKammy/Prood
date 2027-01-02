# Issue 199 第5N-12b　権限拒否と副作用の照合

以下は第5N-12b時点の記録。後続の[第5N-13](issue199-5n13-audit.md)で32操作の要件を確定し、18操作に拒否監査を追加した。

[第5N-9](issue199-5n9-operations.md)の応答のみ57操作のうち、[メッセージ7操作](issue199-5n12a-messages.md)を除く50操作。HTTP 49操作、MCP 1操作。403が27操作、404が23操作。削除競合の404・409や単なる不存在は権限拒否の根拠に含めない。

[試験台帳](../scripts/control-permission-checks.mjs)に要求・応答・監査の期待値と試験名を登録した。[共通比較](../tests/contracts/rejected-write.ts)で要求ごとに指定業務表、成功監査、通知、配送、再送記録を比較する。両DBで同じ試験の照合を要求し、監査検査の省略は許容しない。

- 15操作は拒否イベント1件の主体・対象・理由と既存記録の保持を検証。
- 3操作は専用の worker_audit で操作・実行者・拒否理由・件数を確認。拒否Outboxは増えない。
- 「追加なし」の32操作は拒否Outboxの既存記録と件数の不変を検証。これは現行挙動の記録であり、監査不要の承認ではない。特に403の12操作は記録要否の判断を残す。404の20操作は非公開対象の識別情報を残さない扱いも含めて判断する。

| 操作 | 拒否条件 | 応答 | 拒否監査 |
|---|---|---:|---|
| [`DELETE /api/v1/projects/:projectId/members/:userId`](../tests/contracts/stage5b-37-accesskit.test.ts) | プロジェクト管理者に対してAccessKitがproject:adminを拒否 | 403 | project.member.updated |
| [`PATCH /api/v1/projects/:projectId/members/:userId`](../tests/contracts/stage5b-37-accesskit.test.ts) | プロジェクト管理者に対してAccessKitがproject:adminを拒否 | 403 | project.member.updated |
| [`PATCH /api/v1/workspaces/:workspaceId/business-apps/:appId`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | ワークスペース外の利用者が登録済みアプリを変更 | 404 | 追加なし |
| [`POST /api/v1/projects/:projectId/members`](../tests/contracts/stage5b-37-accesskit.test.ts) | プロジェクト管理者に対してAccessKitがproject:adminを拒否 | 403 | project.member.updated |
| [`POST /api/v1/workspaces/:workspaceId/ai/automation-rule-draft`](../tests/contracts/stage4-26-ai-gateway.test.ts) | 一般メンバーが自動化ルールの下書きを要求 | 403 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/ai/connection-test`](../tests/contracts/stage4-26-ai-gateway.test.ts) | 一般メンバーが保存済みの接続設定を試験 | 403 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/ai/note-draft`](../tests/contracts/stage4-26-ai-gateway.test.ts) | 閲覧できない非公開タスク・ノートや別ワークスペースの資料を参照 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/ai/task-summary`](../tests/contracts/stage4-26-ai-gateway.test.ts) | 閲覧者が要約を新規ノートとして保存 | 403 | 追加なし |
| [`DELETE /api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji`](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 閲覧者がコメントのリアクションを削除 | 403 | 追加なし |
| [`DELETE /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 閲覧者がごみ箱のタスクを完全削除 | 403 | task.purge.denied |
| [`POST /api/v1/tasks/:taskRef/reactions`](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 非公開プロジェクトに参加していないメンバーがタスクに反応 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | プロジェクト非公開化後に元の通知を更新 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | プロジェクト非公開化後に元の通知を更新 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | プロジェクト非公開化後に元の通知を更新 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | プロジェクト非公開化後に元の通知を更新 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore`](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 閲覧者がごみ箱のタスクを復元 | 403 | 追加なし |
| [`DELETE /api/v1/projects/:projectId/dashboard/layout`](../tests/contracts/stage2-15-dashboard.test.ts) | 別ワークスペースの利用者がダッシュボード配置を更新 | 404 | 追加なし |
| [`PUT /api/v1/projects/:projectId/dashboard/layout`](../tests/contracts/stage2-15-dashboard.test.ts) | 別ワークスペースの利用者がダッシュボード配置を更新 | 404 | 追加なし |
| [`POST /api/integrations/v1/tasks/:id/source-state`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 元記録を登録したアプリ以外から状態通知 | 404 | business_app.access.denied |
| [`POST /api/v1/workspaces/:workspaceId/notifications/bounces`](../tests/contracts/stage4-25-email-notifications.test.ts) | 管理者以外のメンバーがバウンスを登録 | 403 | 追加なし |
| [`PUT /api/v1/projects/:projectId/planning`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 非公開プロジェクトに参加していないメンバーがフォームを設定 | 404 | 追加なし |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 参照プロジェクトの非公開化後に週報を再公開 | 404 | 追加なし |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 旧提案の参照先削除後に新所有者が取り下げ。同じ要求は管理者なら成功 | 404 | 追加なし |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 閲覧可能だが編集権限のない読者が投資計画を保存 | 404 | 追加なし |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 指名された審査者以外が審査を実行 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/portfolios`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 閲覧者がポートフォリオを作成 | 403 | portfolio.create |
| [`PUT /api/v1/workspaces/:workspaceId/capacities/:userId`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 一般メンバーが管理者のキャパシティを更新 | 403 | user_capacity.update |
| [`POST /api/v1/workspaces/:workspaceId/rules/publish`](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 一般メンバー・閲覧者・別ワークスペースの管理者がルールを公開 | 403 | 追加なし |
| [`DELETE /api/v1/projects/:projectId/schedules/:jobId`](../tests/contracts/stage4-24-schedules.test.ts) | 閲覧者が実在するジョブを現行版で削除 | 403 | 追加なし |
| [`POST /api/v1/projects/:projectId/schedules`](../tests/contracts/stage4-24-schedules.test.ts) | 閲覧者がジョブを作成 | 403 | 追加なし |
| [`PUT /api/v1/workspaces/:workspaceId/me/personal-lists`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 閲覧者がポートフォリオの下書きリストを保存 | 403 | 追加なし |
| [`DELETE /api/v1/task-templates/:templateId`](../tests/contracts/stage5b-37-accesskit.test.ts) | 更新可能な管理者に対してAccessKitがテンプレート削除を拒否 | 403 | 追加なし |
| [`DELETE /api/v1/tasks/:taskId/recurrence`](../tests/contracts/stage5b-37-accesskit.test.ts) | 更新可能なメンバーに対してAccessKitが繰り返し設定の削除を拒否 | 403 | task_recurrence.denied |
| [`PATCH /api/v1/task-templates/:templateId`](../tests/contracts/stage5a-35-templates.test.ts) | 外部の利用者が既存のタスクテンプレートを変更 | 404 | 追加なし |
| [`PATCH /api/v1/workspaces/:workspaceId/tasks/:taskRef`](../tests/contracts/stage45-29b-bulk-tasks.test.ts) | メンバーがアクセスできない非公開プロジェクトへタスクを移動 | 404 | task.move.denied |
| [`POST /api/v1/projects/:projectId/csv-exports`](../tests/contracts/stage5b-37-accesskit.test.ts) | AccessKitがタスクのエクスポートを拒否。取得は発行済みのダウンロード用トークンを使用 | 404 | csv_export.denied |
| [`POST /api/v1/projects/:projectId/csv-exports/:exportId/download`](../tests/contracts/stage5b-37-accesskit.test.ts) | AccessKitがタスクのエクスポートを拒否。取得は発行済みのダウンロード用トークンを使用 | 403 | csv_export.denied |
| [`POST /api/v1/tasks/:taskRef/placements`](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 非公開の元タスクを閲覧できないメンバーが配置を追加 | 404 | 追加なし |
| [`POST /api/v1/tasks/:taskRef/reorder`](../tests/contracts/stage5b-37-accesskit.test.ts) | AccessKitが管理者のタスク書き込みを拒否 | 403 | task.update.denied |
| [`POST /api/v1/workspaces/:workspaceId/me/recents`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 非公開プロジェクトのタスクを参加者以外が履歴に登録 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/me/sidebar-project-order`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | プロジェクト非公開化後にその項目を並べ替え | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/project-templates`](../tests/contracts/stage5b-37-accesskit.test.ts) | AccessKitがタスク閲覧を拒否した状態でタスクを含めて作成。タスクなしなら成功 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/project-templates/:templateId/apply`](../tests/contracts/stage5a-35-templates.test.ts) | 閲覧者がプロジェクトテンプレートを適用 | 403 | project.create.denied |
| [`POST /api/v1/workspaces/:workspaceId/task-templates`](../tests/contracts/stage5a-35-templates.test.ts) | 閲覧者がタスクテンプレートを作成 | 403 | 追加なし |
| [`PUT /api/v1/tasks/:taskId/custom-fields`](../tests/contracts/stage5b-38-custom-fields.test.ts) | 管理者のカスタムフィールド値更新をAccessKitが拒否 | 403 | task.custom_fields.update |
| [`PUT /api/v1/workspaces/:workspaceId/me/favorites`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 非公開プロジェクトを参加者以外がお気に入りに登録 | 404 | 追加なし |
| [`POST /api/v1/workspaces/:workspaceId/tasks/:id/worker`](../tests/contracts/phase37-e-worker-inbox.test.ts) | 候補表示後に結果提出の許可または資格情報が消失 | 403 | worker_audit |
| [`POST /api/v1/workspaces/:workspaceId/workers/extend`](../tests/contracts/phase37-b-ai-workers.test.ts) | 責任者本人以外の管理者が登録期限を延長 | 403 | worker_audit |
| [`POST /api/v1/workspaces/:workspaceId/workers/register`](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | ワークスペース外の利用者がAI担当者を登録 | 403 | worker_audit |
| [`MCP create_custom_field`](../tests/contracts/mcp-sdk-parity.test.ts) | 閲覧者がMCPでプロジェクトにフィールドを作成 | 403 | project.custom_field.create |
