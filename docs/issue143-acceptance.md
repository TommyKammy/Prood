# #143 更新前の版と状態の照合（C-06d）

[Issue #143](https://github.com/TommyKammy/Prood/issues/143) は部分受入。基準は [main b898df4](https://github.com/TommyKammy/Prood/commit/b898df4d46956099457515807b03cbab5df3943f) と本変更。[更新入口一覧](mutation-inventory.md) の HTTP 168件・MCP 42件は登録箇所の分類であり、全件の動作確認を意味しない。

## 今回の対象と移行

以下は人やAIが表示内容をもとに操作するため、すべて版を必須とする。現行のタスク詳細は既に表示時の版を送信している。版を省略していた外部クライアントは更新が必要。

| 入口 | 版の取得元と渡し方 | 追加の前提 |
| --- | --- | --- |
| DELETE /api/v1/tasks/:taskRef | 対象の task.version をクエリの expectedVersion に指定 | 配下も含めて削除権限を確認し、ロック中に指定タスクの版を照合。子孫それぞれの表示時の版までは照合しない |
| DELETE /api/v1/tasks/:taskRef/comments/:commentId | comment.version を JSON 本文の expectedVersion に指定 | 本人または管理者。削除済みは404 |
| MCP delete_task_comment | list_task_comments で取得した対象コメントの version を expectedVersion に指定 | ツール一覧を再取得する。版不足はツール実行前に入力エラー |
| POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel | approval.version を JSON 本文の expectedVersion に指定 | 通常承認かつ保留中。取消済みや決定済みは409 |

有効な更新対象に対する版不足は HTTP 400、版不一致は HTTP 409（VERSION_CONFLICT）。競合時には内容を読み直し、変更を確認してから操作する。新版だけを取得して自動再送すると、利用者が見ていない内容に対して削除や取消を実行してしまう。

## 検証の範囲

[共通の契約試験](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)で、各入口の版不足・不一致による拒否前後の対象と成功イベントを比較し、正しい版での成功も確認する。タスク削除と承認取消は同じ版で同時に2要求を送り、成功と対象の成功イベントが各1件であることを確認する。[子孫の削除権限](../tests/contracts/stage5b-37-accesskit.test.ts)の拒否が版不足より先に返ることも確認する。

タスク詳細の削除確認は、確認を開始した時点の版に紐づける。競合時には確認を解除し、最新の内容を読み込んでから改めて確認する。[Chromiumの画面試験](../tests/e2e/phase31-task-pane-overlay.spec.ts)は409応答を模擬し、送信した版、競合表示、再読み込み、再確認までの二重送信防止を検査する。実際の競合応答とデータの不変性は上記の契約試験で確認する。

ローカルでの検証結果は次のとおり。全入口の試験件数ではなく、今回変更した試験と関連する回帰試験の合計を示す。

| 試験 | SQLite | PostgreSQL 18 |
| --- | --- | --- |
| 契約試験24ファイル | 245件成功・PostgreSQL専用1件対象外 | 246件成功 |
| Chromium E2E 7ファイル | 15件成功 | 15件成功 |

単体試験1,008件、ビルド、型検査、依存境界、直接書き込み検査、更新入口一覧とMCP公開資料の整合性検査も成功。

## 完全受入までに残る確認

1. 依存関係と繰り返し設定の削除は、MCP の delete_task_dependency と delete_task_recurrence に版引数がない。対応する HTTP と合わせて、対象の版と変更可能な属性、削除・再作成時の識別を確認する。
2. [タスク並べ替え](../packages/application/src/work/tasks-use-cases.ts)の expectedUpdatedAt は省略可能で、対象一件の時刻だけでは隣接行の変更を検出できない。並び全体の前提と同時操作の試験が必要。[一括編集](../packages/application/src/work/bulk-tasks-use-cases.ts)は日程変更の expectedVersions とその他の編集を分け、対象の一部が古い場合の全件不適用を確認する。
3. [更新入口一覧](mutation-inventory.md)の残る入口と自動処理を、既存更新・追記・状態遷移・トランザクション内で再評価する処理に分け、作成兼更新の条件、承認後に再確認する項目、成功イベント、両DBでの試験を入口単位で対応付ける。既に確認した例は[更新・承認の呼出契約](mutation-contracts.md)と[H4](phase33-h4-acceptance.md)を参照。
