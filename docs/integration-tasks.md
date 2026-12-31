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

新規クライアントは [再送契約](issue196-replay-contract.md) に従い、公開設定から取得した世代・サーバー時刻とUUID v4で `p1.` キーを生成する。この接頭辞は大文字小文字を問わず予約する。形式不正は400、発行から30日経過または世代違いは409（REPLAY_EXPIRED）。失効時は処理済みか照合する。新しいキーへの自動差し替えは禁止。切替未設定では従来形式は受理後30日を過ぎると新規要求として扱われ得る。切替設定後は保護対象の満了キーと、integrationCutoverMs 以降の未知の従来形式を409（REPLAY_EXPIRED）で拒否する。

送信前に冪等キーと要求を永続化する。タイムアウト・5xxは間隔を延ばしながら同じキーで再送、429は Retry-After 秒待つ。401はトークンを再取得、403は管理者に確認。400は field と code を確認して修正し、404・409は自動再送しない。問い合わせには 応答ヘッダー x-correlation-id と同じ traceId を使う。権限が失効した場合は再送時もデータを返さない。破壊的変更は別バージョンのパスで並行提供し、旧版の停止日を事前に告知する。

## Node.js 26.13.0 の実行例

リポジトリ直下で以下を実行すると、[応答例](../examples/integration-tasks/responses.json)を使って通信断、再送、状態表示をオフラインで試せる。

```sh
node examples/integration-tasks/client.mjs
```

実際に登録する場合は [入力例](../examples/integration-tasks/request.json) を許可済みプロジェクトと登録オリジンに合わせる。環境変数 PROOD_BASE_URL、PROOD_APP_ID、PROOD_APP_SECRET、PROOD_KEY を設定し、上のコマンドに --live を付ける。サンプルでは再起動後も同じ PROOD_KEY を渡す。設定値をコミットしない。

## 状態変更通知（#191）

登録先ごとのオプトイン。設定していないアプリには送らない。

### 照会の実測条件

同じアプリが25件の異なる記録を持つ一覧を同一のUTC分内に3回開き、毎回1記録ずつ照会する想定。作成処理は前の分に分離し、固定時計とテストDBでHTTPルートを通した。最初の2画面は各25件、3画面目は10件成功し、残る15件は429。次の分に再照会すると成功した。操作枠はアプリごとに毎分60回で、書き込みも消費する。これは上限の再現であり、実利用頻度やネットワーク遅延の計測は含まない。

再現コマンドは `PROOD_TEST_DB=sqlite pnpm exec vitest run --project db-contracts tests/contracts/stage5a-34-project-lifecycle.test.ts -t "measures record polling"`。

### 通知の契約

- v1照会と同じ分類（removed → declined → done → triage → open の優先順）を更新前後で比較する。pending と snoozed の移動や件名だけの変更は対象外。
- CloudEvents 1.0 の source は `/prood`、type は `prood.task.state_changed.v1`、subject は `task/{id}`。data は version のみ。本文、担当者、元記録の属性は含めない。
- 配送側は同一トランザクションでイベントIDと発生時刻を確定し、再送時も維持する。受信側は署名と送信時刻を検証し、source と id の組で重複を排除する。タスクごとに反映済みの版以下は無視し、新しい版なら照会で最新状態を取得する。反映と重複排除の記録は同時に確定する。
- 通知後に全件を再照会すると回数削減にならない。画面はキャッシュを参照し、変化したタスクのみ再取得する。高頻度の更新や欠落には差分照会が必要。

### 送受信の設定

1. DBをv81へ移行する。業務アプリ管理で HTTPS オリジン、対象プロジェクト、task.read と task.notify を指定する。登録済みオリジンの `/.well-known/prood/task-events` のみが送信先となる。アプリ別に鍵とオリジンが一致する場合だけ送信する。
2. 独立した worker プロセスに `PROOD_TASK_NOTIFICATION_KEYS_FILE` を指定する。値はworkerだけが読めるJSONファイルへの絶対パス。形式は `{"app_…":{"origin":"https://crm.example","kid":"v1","secret":"<アプリ固有の32バイトの乱数を小文字16進64桁にした値>"}}`。鍵はリポジトリ・ログ・ブラウザに含めない。未設定時は配送を実行しない。受信側に新旧の鍵を登録してからファイルを原子的に差し替える。送信ごとに再読込する。移行後に旧鍵を削除する。
3. Content-Type は application/cloudevents+json。Prood-Key-Id で鍵を選び、Prood-Timestamp（送信時のUnix秒）とピリオドと未加工の本文を連結し HMAC-SHA256 の小文字16進表現を Prood-Signature と比較する。許容差は前後300秒。[受信例](../examples/integration-tasks/receiver.mjs) はメモリ内で動作する。実運用では署名検証後に永続化して速やかに2xxを返す。
4. 初回を含む8回、待ち時間は5秒から倍増。最大5秒、応答本文16 KiB、ヘッダー8 KiB。リダイレクトは失敗。リースは30秒で失効。上限到達後は業務アプリ管理で停止件数を確認し、問題解消後にアプリごとに再送する。許可の取り消し、停止、オリジン変更時に旧配送を無効化する。送信済みの内容は回収できない。
5. 欠落時は `GET /api/integrations/v1/tasks?changedSince=2026-12-29T00:00:00.000Z` を使用する。指定UTC時刻より更新日時が新しい閲覧可能な元記録付きタスクの id と version のみを返す。本文更新など通知対象外の変更も含む。最大100件で next を after に渡す。同じ changedSince で全ページを読み、次回は前回開始時刻に重複期間を設け、版で重複を除く。完全削除したタスクは含まない。統合後は旧IDを照会して統合先を確認する。
