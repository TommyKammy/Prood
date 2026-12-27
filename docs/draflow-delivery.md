# Draflow業務配送の契約（Phase 33-F1）

対象は [#198](https://github.com/TommyKammy/Prood/issues/198)。Prood 89a51bba の配送処理を起点に、[Draflow 0.1.0 / 028e57c](https://github.com/TommyKammy/Draflow/tree/028e57c57e24d353c4fbacc8ab1ecc95be6c8997) と照合した。

## 送信と受領

- Prood は業務更新と同じ取引で automation_deliveries に配送内容を固定する。再送時も organization、project、event、rule の組を配送IDとして使う。revision と proposal は同じでなければならない。リーストークンは試行ごとの所有権で、配送IDには含めない。
- [Draflow側の契約](https://github.com/TommyKammy/Draflow/blob/028e57c57e24d353c4fbacc8ab1ecc95be6c8997/apps/server/README.md#forward-http-delivery-contract) と [キーの生成](https://github.com/TommyKammy/Draflow/blob/028e57c57e24d353c4fbacc8ab1ecc95be6c8997/apps/server/src/business.ts) に従う。受信側は4項目の順序付きJSON配列のSHA-256をキーに、ワークフロー版と正規化した提案を照合する。business_receipts と実行の登録を同時確定し、再起動後も同じ run ID を返す。内容が異なれば拒否する。Prood の run_id は受付の証明で、業務処理が成功した証明ではない。
- 直接接続の deliverNext は NodeHost.acceptBusiness を呼ぶ。HTTP は独立した信頼済み受信アダプターが必要。Draflow の Operator API には POST /api/v1/prood/deliveries がない。アダプターは認証、組織・プロジェクトの許可、入力検証を行い、同じ台帳の acceptBusiness に渡し、確定後にだけ 202 と JSON の runId を返す。内容不一致は409、受付前の容量不足は429または503 QueueFull。
- 同じIDの再提示で既存の受付番号を照会できる。台帳を変更・初期化したり、重複排除の保証がない宛先へ切り替えたりする前に全送信ワーカーを止める。その状態での自動再送は禁止。受領記録はProodの再送・復旧期間を通じて保持する。

## 他の経路

| 操作 | 重複対策 |
|---|---|
| 承認・取消などのワークフローイベント | ホスト側 deliveryId とリース所有者による confirm。Draflow は決定イベントのIDで重複排除し、別の決定で上書きしない |
| Operator API の公開 | operator-client.ts が同じ idempotencyKey を request として送る。照会・プレビューは公開を伴わない |
| Draflow からの業務コマンド | Prood が run 単位で確定済み効果を照合する。逆向きの配送の受付とは別に検証する |

運用の前提は [ADR-0002](adr-0002-worker-and-draflow-boundary.md) と [復旧手順](deployment-and-recovery.md) を参照。

## 再送・保留の運用

1. 全送信元を停止してDBをv71へ移行する。旧ワーカーを混在させない。移行前の試行回数は不明のため0から開始し、保留期限・リースが残る未確定分は結果不明の可能性を引き継ぐ。移行前の配送は受信台帳との連続性を確認してから再開する。
2. HTTP 送信時の Idempotency-Key は上記のキー。受信側が deliveryId を返す場合はこの値と照合する。runId を含む JSON オブジェクトを返すこと。プレーンテキストや空の2xx、複数の異なる番号は受領と認めない。失われた応答は元の内容で同じ台帳へ再提示する。新しいイベントを作り直さない。
3. 初回を含め最大8回。ワーカーが応答を受け取れず停止しても、次の取得時に期限切れリースを判定する。未確定の試行の後に拒否されても、過去の受付を否定できない。内容衝突は直ちに保留する。
4. ワーカーのメトリクス automation.unknown と automation.failed を分けて監視する。自動化の履歴では「配送結果不明（要照合）」と「配送失敗」を区別する。前者は未実行とは限らず、未確認配送の期限削除から除外する。

運用担当者は下記の読み取りで配送を特定する。受信側で同じ組織・台帳・配送キーの business_receipts と run の進行状況を照合する。受付番号や内容の整合性を確かめられないときは保留を維持する。業務操作の再実行やDBの直接更新で保留を解除しない。照合後の例外復旧は運用責任者に引き継ぐ。

```sql
SELECT workspace_id, project_id, event_id, rule_id, dispatch_attempts, reason, created_at
FROM automation_deliveries
WHERE run_id IS NULL AND reason LIKE 'dispatch_unknown:%'
ORDER BY created_at;
```

## 結合検証

Prood c30e160 のワーカーと Draflow df99c5d004b830c00bd614e17fa565115c330d1c（028e57c と同一の Git ツリー）を Node.js 22 でビルドし、SQLite と PostgreSQL 18 で検証した。両製品のビルド後、DRAFLOW_CHECKOUT を指定して PROOD_TEST_DB=sqlite または postgres で `pnpm run test:draflow` を実行する。PostgreSQL は DATABASE_URL と DRAFLOW_TEST_POSTGRES に別々の使い捨てDBを指定する。

delivery-recovery.test.mjs はローカルHTTPの試験用受信アダプターを介し、Draflow実装が台帳を確定した直後に接続を切断する。ホスト再起動後に2度目の応答を遅らせ、リースを取り直した3度目の受付を確定してから返す。3件の受付番号が同じ、業務ノードの呼出が1回、古い所有者の確定が拒否されること、内容変更が衝突することを確認する。個別の配備先の受信アダプターで同じ保証が成立するかは配備前に確認する。
