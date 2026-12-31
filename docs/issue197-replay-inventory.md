# #197 第1段階　再送を識別する更新入口と残課題

対象は main `07b483f8`。[Issue #197](https://github.com/TommyKammy/Prood/issues/197) は継続。今回は仕様変更、キーの必須化、DB変更を行わない。

## 対象の切り分け

[全更新入口](mutation-inventory.md) は HTTP 187件（POST 106、PATCH 28、PUT 21、DELETE 32）と MCP 42件。登録コードの再送キー列が○なのは HTTP 19件、MCP 13件。[抽出条件](../scripts/mutation-inventory.mjs) はハイフン付きヘッダーや単なる key を拾わないため、HTTP 19件にノート4件、業務アプリ1件、AI担当者7件、フォーム1件、GitHub配信1件を加えた。以下の46件は再送識別の候補であり、保証済みの件数ではない。

残る183件の個別名称・版条件は全更新入口を参照。版の競合や一意制約だけでは最初の成功結果を返せるとは限らない。特に[追記の実測記録](mutation-append.md)で同じ入力が別レコードになるメッセージ・返信、CSV取込、招待、プロジェクト作成・複製、AI生成結果の保存は、任意キーの移行とは別に、再送識別を新設するか判断する。同じ内容を意図的に再投稿できるよう、本文だけでまとめない。

## HTTP 33件

以下は /api/v1 以下。P は projects/:projectId、T は tasks/:taskRef、W は workspaces/:workspaceId。メソッド省略時は POST。試験欄の「追記」は[既存試験と結果の索引](mutation-append.md)。今回の再実行範囲は後述。

| 入口 | キーの扱い | 既存の根拠と残る確認 |
|---|---|---|
| T/due-change-requests | 任意。省略時は同一申請者・タスク・希望日・理由・対象内容版の保留中だけ再利用 | 両DBで再検証。終了後に遅れて届いた旧キーと新規キーの区別、実画面の応答喪失を追加確認 |
| P/tasks、T/comments | 任意 | 追記で同一ID・別キー・内容変更を検査。旧クライアントの並行作成、採番・通知を確認 |
| P/sections、P/views、T/approvals | 任意 | 追記で同一ID・成功イベント1件。明示キーの再発行と並行時の結果を確認 |
| P/task-templates/:templateId/apply | 任意 | 追記でMCPと共有。並行時の子タスク・採番も照合 |
| P/tasks/bulk | 任意 | [一括編集](../tests/contracts/stage45-29b-bulk-tasks.test.ts)の再送に加え、同時送信時の副作用を照合 |
| P/messages/:messageId/convert-to-task | 任意 | 再送時のタスクID、元メッセージとの関連、版競合の順序を確認 |
| due-change-requests/:operationId/withdraw | 任意。省略時は操作IDから生成 | 取り下げ自体の再送と通知・監査件数を確認 |
| approval-requests/:requestId/answer、同 /reassign、approval-delegations | requestKey 省略時は都度生成 | [回答・再割当](../tests/contracts/h2-p1-approval-api.test.ts)、追記の委任を参照。キーなしでの状態遷移拒否と結果再取得を区別 |
| T/dependencies、DELETE T/dependencies/:dependencyId | 任意ヘッダー | 追加・解除後の再送と同じ関係の再作成を区別 |
| attachments、DELETE attachments/:attachmentId、attachments/:attachmentId/restore | ルートでヘッダー省略可 | 追記でアップロード中の409と保存後の同一ID。削除・復元の版とストレージ副作用を個別確認 |
| W/notes、PATCH・DELETE notes/:noteId、notes/:noteId/revisions/:revisionId/restore | 任意ヘッダー | 追記と[ノート契約](../tests/contracts/stage3-18-knowledge.test.ts)。作成の重複と更新・復元の二重履歴を分けて確認 |
| T/timeline/comments | submissionId 必須 | 追記で同一結果・別投稿。通常コメントと異なる契約 |
| W/requests、/api/webhooks/github/:webhookId | フォームの key、GitHub配信ID | 追記で受付の重複排除を確認。汎用キーへの置換対象外 |
| /api/integrations/v1/tasks | 業務アプリ専用キー | 追記で同一キーと別キー同時送信を確認。元記録との対応を維持 |
| /api/worker/v1/tasks/:id/{claim,renew,wait,resume,release,draft,result} | AI担当者専用キー | [専用契約](issue266-worker-concurrency.md)を維持。生成の再実行拒否と状態応答の再構成を区別 |

根拠は[HTTPキー解釈](../apps/server/src/submission-key.ts)、[ルート群](../apps/server/src/routes/)、[承認・期限変更](../packages/application/src/work/workflow-approval-use-cases.ts)、[ノート](../packages/features/knowledge/server/use-cases.ts)。HTTPの先頭9操作だけを対象にしたWeb共通処理と、全サーバー入口を混同しない。

## MCP 13件

[ツール定義](../packages/integrations/mcp-sdk/src/tool-registry.ts)で idempotencyKey を確認。入力必須でも処理の一回性は別途検査する。

| 区分 | ツール | 追加確認 |
|---|---|---|
| 必須9件 | create_task、create_task_comment、create_project_section、create_project_view、create_note、apply_task_template、request_task_approval、request_task_change_set、create_task_dependency | 追記のHTTP共有試験、変更セットの同時送信に加え、依存追加と各ツールのキー欠落・別内容・並行送信を対応付ける |
| 任意4件 | delete_task_dependency、update_note、delete_note、restore_note_revision | 版や削除状態で二重更新しないか、応答喪失後に初回結果を識別できるかを別々に試す |

## 今回の再検証

- [台帳](../tests/unit/mutation-inventory.test.ts)・[HTTP送信](../tests/unit/http-submission.test.ts)計19件、[期限変更フォーム](../tests/unit/due-change-retry.test.ts)1件成功。連打抑止、応答不明時のキー維持、成功後の再発行、保存領域を模した再読込を含む。実ブラウザの再読込は未実施。
- [期限変更HTTP契約](../tests/contracts/i1a-u01-due-change-http.test.ts)は SQLite・PostgreSQL 18 各8件成功。キー有無の両方で同時送信は201と200、同じ操作ID、申請・成功イベント・配送各1件。後続再送で観測状態は不変、取り下げ後の新規送信は201。内容違いの拒否も検査。外部通知の実配送回数までは判定しない。

## 実装に進む順序

1. **第2段階（サーバー）** 任意・省略可能なHTTP 22件とMCP 4件を優先。キーなしの独立作成が可能な入口から両DBで順次・並行・同じキーの別内容・終了後の再送を測る。成功ID、業務行、通知、成功監査、イベントを別々に数える。自然に重複を防げる操作を残し、必要な入口だけ旧クライアントの移行方法を決める。
2. **第3段階（画面）** [共通送信](../apps/web/src/api.ts)は明示キーを受け取ると[同一タブの15分保持](../apps/web/src/submission-key.ts)を通らない。[期限変更](../apps/web/src/task-pane/due-change-section.ts)は自前で保持するが、[ビュー作成](../apps/web/src/workspace/view-tabs-controller.ts)は送信ごとに乱数を生成する。最初にビュー作成で保存直後の応答を落とし、再読込後に同一キーになるか実測する。クイック作成・セクション内連続追加も確認。共通処理のURLと本文だけによる照合は、同一タブの利用者切替と同内容の別操作も試験する。
3. **第4段階（受入）** 入口ごとに試験名と両DBの結果を記録。画面がある操作では実ブラウザで連打・応答喪失・再読込・成功後の新規操作を確認。対象外の理由と未検証を分け、全項目がそろうまでクローズしない。
