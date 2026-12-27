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
