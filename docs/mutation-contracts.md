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

## 版を省略できる別契約の確認対象

MCPの delete_project_view、upsert_task_recurrence、reorder_project_section、delete_project_section、create_task_dependency、delete_note、upsert_user_capacity は、削除・順序変更・初回作成と既存更新の区別、対応するHTTP側の互換性を個別に確認する。上表の必須化の対象外。
