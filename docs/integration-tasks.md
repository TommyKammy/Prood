# 業務アプリ向けタスクAPI v1（#189 開発中）

## 登録要求の契約

`POST /api/integrations/v1/tasks` の入力仕様。第1段階では入力検証のみ実装し、HTTP経路は未公開。

- `Idempotency-Key` は必須。前後の空白を除いた1〜128文字。再送には同じキーと同じ内容を使う。[業務アプリの再送記録](business-apps.md)の保持期間は30日。
- JSONの必須項目は `projectId`（ProodのプロジェクトID）、`title`（前後の空白を除いて1〜500文字、制御文字不可）、`source`。任意の `dueOn` は実在する年月日（YYYY-MM-DD、年0001〜9999）。任意項目は不要なら省略し、nullは指定しない。
- [元記録](task-source-links.md)の必須項目は `recordType`、`recordId`、`purpose`、`url`。任意の `recordLabel` は100文字以内。登録時には認証済みアプリの最新オリジンと照合する。
- アプリID、ワークスペース、担当者、状態、説明文などの追加項目は受け付けない。登録先のTriageはサーバー側で決定する。
- 未知の項目は `UNKNOWN_FIELD`、必須項目の欠落や形式違反は `INVALID_FIELD`。項目名は `source.recordId` のように示し、入力値を含めない。

入力検証の成功は登録許可を意味しない。HTTP経路ではアプリの権限を確認し、タスク・参照・監査・イベント・再送記録を同一トランザクションで確定する。
