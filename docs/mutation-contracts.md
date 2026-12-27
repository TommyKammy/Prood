# 更新・承認の呼出契約

## 移行時の注意

更新前に対象を読み、取得した版を `expectedVersion` に指定する。MCPのツール一覧を再取得し、版を省略する既存クライアントを更新する。競合時は再取得して差分を確認する。新しい版だけを付け替えて自動再送しない。承認時はタスクの版と承認レコードの版を混同しない。

| 操作 | HTTP・MCPの入口 | 前提 |
|---|---|---|
| タスク更新 | タスクPATCH・update_task | タスク版必須 |
| 完了 | タスクPATCH・complete_task | タスク版必須 |
| 移動 | タスク移動・move_task | 移動元のタスク版必須 |
| プロジェクト編集 | プロジェクトPATCH・update_project | プロジェクト版必須 |
| 通常承認 | approvals/:id/decide・decide_task_approval | 承認版必須。保留中の1件に対して決定は1回 |
| ワークフロー承認・適用 | approval-requests/:id/answer・executeOperation | 申請と紐づいた対象内容の版、スナップショット、適用時の前提をトランザクション内で確認 |
| 新規申請・コメント追記 | due-change-requests・request_task_approval・create_task_comment | 新規レコードのため既存レコードの版は不要。再送識別は別途必要 |
| 期限切れ処理 | runExpirySweep | 処理時に状態を読み直す自動処理 |

## 既存設定の更新と削除

delete_project_view、reorder_project_section、delete_project_section、delete_note は対象の版、create_task_dependency は依存元タスクの版を渡す。HTTP の対応操作も同じ。upsert_task_recurrence と upsert_user_capacity は新規作成時のみ版の省略を許す。既存設定は取得した版を渡す。

[更新入口一覧](mutation-inventory.md) はルートやツールの変更時に `node scripts/mutation-inventory.mjs` で再生成する。

## 再送の識別

- 期限変更の新規申請は画面が操作単位でキーを発行する。応答が不明なら同一フォーム・同一日付でキーを維持する。成功後または新しいフォームでは再発行する。HTTPのヘッダーと本文のキーは一致が必要。同じキーの別内容は409。キーなしの旧クライアントでは、同じタスク・申請者・希望日・理由・対象内容の版で未処理の申請だけを再利用する。完了後まで再送を識別するにはキーが必要。
- 取下げはキー省略時も対象操作IDから決定する。通常の承認決定は版と保留状態で二重確定を防ぐ。
- HTTPの任意キーはタスク作成、一括編集、コメント、通常承認申請、セクション作成、テンプレート適用、メッセージのタスク化、ビュー作成にもある。MCPではビュー・セクション作成、テンプレート適用、依存の追加と解除、コメント、通常承認・変更セット申請、ノートの作成・更新・削除・復元を確認する。これらを再送するときは同一キーを渡す。キーなしの重複排除を保証する範囲は上記の期限変更に限る。

## 入力項目の管理

- HTTPの業務用JSONは `parseJsonBody` または `parseOptionalJsonBody` の第2引数に、その入口が受け付ける項目名を列挙する。独自のサイズ制限を持つAIとノートも同じ検査を通す。未定義の項目があれば業務処理の前に400を返し、`error.details.fields` に項目名だけを含める。
- 変更系のURLパラメーターはセッション確認後に検査する。新しい検索条件を追加するときは利用するルートとHTTPメソッドを絞り、誤記を含む要求の回帰テストを追加する。
- 動的なカスタム項目のID、入れ子の構造、操作ごとの条件や書込権限は業務側の検査も必要。入口の項目一覧だけではこれらを保証できない。MCPの更新ツールではオブジェクトスキーマを厳格に扱う。
- 変更時は `tests/unit/mutation-fields.test.ts` で一覧の検査を実行し、DB契約テストで拒否時の対象・版・監査・イベントを確認する。従来無視されていた項目を送るクライアントは、移行前に契約で定義された名前へ修正する。

### 33-C7 再送キーの移行

MCP の create_project_view、apply_task_template、create_project_section、create_task_dependency、create_task_comment、request_task_approval、request_task_change_set、create_note はキー必須。ツール定義を再取得し、操作ごとに UUID を発行して応答喪失時だけ同じ引数で再送する。タスク詳細の承認依頼は同じ画面での失敗後の再送にキーを引き継ぎ、成功後や依頼内容変更時に更新する。

HTTP の互換性確認が残る任意キーはタスク作成・一括編集、セクション作成、テンプレート適用、コメント投稿、承認依頼、メッセージからのタスク化、ビュー作成。キーなしの旧クライアントには一律の再送保証はない。移行時に同一内容の別操作と再送を区別する。

### 33-C8 拒否の記録と入れ子の検査

コマンド結果照会の権限拒否は approval.command.read.denied、ワーカー実行時の権限拒否は approval.operation.execute.denied として保存する。外部指定のコマンド文字列は監査対象 ID に採用しない。ワーカーの保存済み結果の再生は実行拒否を再記録しない。

portfolio-memberships の changes 各要素、タスク一括編集の scheduleShift、エージェント変更申請の各タスクに定義外の項目があれば更新前に拒否する。expectedVersions の動的キーは業務側で対象タスクとの一致を検査する。
