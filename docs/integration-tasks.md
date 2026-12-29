# 業務アプリ向けタスクAPI v1

## 登録要求の契約

`POST /api/integrations/v1/tasks` の入力仕様。本文は application/json、最大32 KiB。

- `Idempotency-Key` は必須。前後の空白を除いた1〜128文字。再送には同じキーと同じ内容を使う。[業務アプリの再送記録](business-apps.md)の保持期間は30日。
- JSONの必須項目は `projectId`（ProodのプロジェクトID）、`title`（前後の空白を除いて1〜500文字、制御文字不可）、`source`。任意の `dueOn` は実在する年月日（YYYY-MM-DD、年0001〜9999）。任意項目は不要なら省略し、nullは指定しない。
- [元記録](task-source-links.md)の必須項目は `recordType`、`recordId`、`purpose`、`url`。任意の `recordLabel` は100文字以内。登録時には認証済みアプリの最新オリジンと照合する。
- アプリID、ワークスペース、担当者、状態、説明文などの追加項目は受け付けない。登録先のTriageはサーバー側で決定する。
- 未知の項目は `UNKNOWN_FIELD`、必須項目の欠落や形式違反は `INVALID_FIELD`。項目名は `source.recordId` のように示し、入力値を含めない。

入力検証の成功は登録許可を意味しない。HTTP経路ではアプリの権限を確認し、タスク・参照・監査・イベント・再送記録を同一トランザクションで確定する。

## 接続手順

1. [業務アプリ設定](business-apps.md)でアプリ、HTTPSオリジン、許可プロジェクトと操作を登録する。登録には task.create、照会には task.read、通知には task.source-state が必要。Proodの公開URLもHTTPSにする。
2. サーバーから POST /api/integrations/oauth/token に client_secret_basic と grant_type=client_credentials を送り、以後は Authorization: Bearer でアクセストークンを渡す。秘密値はブラウザーやソースに置かない。
3. [OpenAPI 3.1](integration-tasks.openapi.json) に従って登録する。一般・開発プロジェクトとも未担当の pending として登録される。result は created または existing。同じ記録・目的に対して別キーで登録しても、同一プロジェクトの未完了タスクを返す。別プロジェクトにある場合は404。完了・却下後の新規登録には新しいキーを使う。
4. GET /api/integrations/v1/tasks/{id} で状態を更新する。統合後は統合先のIDと状態を返す。状態は triage（保留を含む）、open、done、declined、removed（ごみ箱）。完全削除後は404。GET /api/integrations/v1/tasks?recordType=course&recordId=C-012 は最大100件。next が null になるまで after に next を渡す。アプリと現在の許可範囲で絞り込む。
5. POST /api/integrations/v1/tasks/{id}/source-state には recordType、recordId、purpose、sourceState（resolved または deleted）、sourceVersion（1〜2147483647の整数）を送る。版は参照ごとに増やす。同版で異なる状態を指定すると409。同版の同一内容・旧版は無変更で同じ成功応答を返す。状態変更は活動履歴に残る。完了判断はProod側で行う。

## 再送と互換性

送信前に冪等キーと要求を永続化する。タイムアウト・5xxは間隔を延ばしながら同じキーで再送、429は Retry-After 秒待つ。401はトークンを再取得、403は管理者に確認。400は field と code を確認して修正し、404・409は自動再送しない。問い合わせには 応答ヘッダー x-correlation-id と同じ traceId を使う。権限が失効した場合は再送時もデータを返さない。破壊的変更は別バージョンのパスで並行提供し、旧版の停止日を事前に告知する。

## Node.js 22 の実行例

リポジトリ直下で以下を実行すると、[応答例](../examples/integration-tasks/responses.json)を使って通信断、再送、状態表示をオフラインで試せる。

```sh
node examples/integration-tasks/client.mjs
```

実際に登録する場合は [入力例](../examples/integration-tasks/request.json) を許可済みプロジェクトと登録オリジンに合わせる。環境変数 PROOD_BASE_URL、PROOD_APP_ID、PROOD_APP_SECRET、PROOD_KEY を設定し、上のコマンドに --live を付ける。サンプルでは再起動後も同じ PROOD_KEY を渡す。設定値をコミットしない。
