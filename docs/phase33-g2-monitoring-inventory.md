# Phase 33-G2-1　外部監視に使える指標と不足項目

以下はG2-2実装前の記録。実装後の監視項目は[手順書の第7章](deployment-and-recovery.md#worker-observation)を参照。

対象は [#202](https://github.com/TommyKammy/Prood/issues/202) と main の `71073a2f`。実装と[配備・復旧手順書](deployment-and-recovery.md)第7・9章を照合した。以下のしきい値は現行資料の記載値で、アラートが設定済みという意味ではない。

**結論**　停止の観測と主要キューの件数取得は可能。外部接続の前に、監視応答の自由記述を制限し、処理の停止と少量の長期滞留を判別できるようにする。HTTPエラー率は既存のOTLP出力を利用できる。通知と当番管理は導入組織の監視基盤が担う。

## 1. どこから何が取得できるか

| 取得経路 | 現在の応答 | 判断上の制約 |
| --- | --- | --- |
| [API](../apps/server/src/app.ts) の `GET /healthz` | [DBのping](../packages/application/src/index.ts)成功後に `status: ok` と `dbDriver` | DBを含む疎通確認。失敗時はプロセス停止・DB障害・経路障害を切り分ける。通常リクエストのエラー率は分からない |
| [Worker](../apps/worker/src/metrics-server.ts) の `GET /healthz` | 正常200、異常503。稼働中でも復旧用エクスポート有効時は失敗、最終成功なし、成功から15分以上で異常 | DBを読まない。通常の処理ループが止まっても別タイマーのエクスポートは進み得る。プロセス停止時は応答自体がなくなる |
| Workerの `GET /metrics` | [getMetrics](../apps/worker/src/worker.ts) のJSON。取得失敗は500、個別統計は未実装時にnullになり得る | 200でも値の欠落はあり得る。未設定・欠測・ゼロを分ける。停止時に最後の正常値を使い続けない |
| [OpenTelemetry](../packages/integrations/otel/src/telemetry.ts) | OTLP/HTTPで外部へ送信。[出力形式](../packages/integrations/otel/src/otlp-exporter.ts)は累積カウンターとヒストグラム | WorkerのJSONとは別経路。送信先・受信側の集計が必要。送信途絶をエラーゼロとみなさない |

[SQLite構成](../deploy/sqlite/docker-compose.yml) は[内蔵Worker](../apps/server/src/index.ts)、[PostgreSQL構成](../deploy/postgres/docker-compose.yml) は[独立Worker](../apps/worker/src/index.ts)。両構成でAPIは既定3000、Workerはコンテナ内の `127.0.0.1:9091`。Compose外では `PROOD_WORKER_METRICS_PORT` の設定が必要。SQLiteのコンテナヘルスチェックはAPIのみ。PostgreSQLにはWorkerのチェックもあるが、いずれも外部からの到達や通知を保証しない。

WorkerのHTTP入口に認証処理はない。9091を一般公開せず、同一ネットワーク名前空間の収集側から必要な値だけを転送する構成を優先して検証する。停止を検知する監視・通知側はProodの障害に巻き込まれない場所に置く。

## 2. 監視項目と判定の限界

件数は原則DB内の現在の該当行数。`counters.*` はWorkerごとの起動後累計で再起動時にリセットされる。同じDBを見る複数Workerのキュー件数を合算しない。失敗行の残存と新規失敗の発生を区別する。

| 対象・根拠 | 既存の値と第7章の目安 | 不足・誤判定の条件 |
| --- | --- | --- |
| HTTP | `prood.http.server.requests` の `http.response.status_class` 別件数、`prood.http.server.request.duration`（ms） | 同一期間の5xx増分÷全応答増分で算出可能。集計窓、最低件数、対象ルート、異常・復旧条件が未定。分母ゼロは判定保留 |
| [監査送信](../packages/persistence/common/src/repositories/outbox-and-realtime.ts) | `outbox.pending` が500超で5分超、または `failed > 0`。期限切れリース、未配送総数、最古経過秒も取得可能 | [容量制御](../packages/application/src/audit-backpressure.ts)の既定上限は未配送10,000件、1,800秒、失敗100件。制限の発動は `enforce` 時のみ。設定値は変更可能で、`backpressureActive=false` だけでは正常と判定できない |
| [Draflow](../packages/persistence/common/src/repositories/automation.ts) | `automation.pending` が100超で5分超、または `expiredLeases > 0`。ほかに `failed`、`unknown`、`counters.automationFailed` | 受付結果不明の保留はpendingに含まれない。確定失敗・保留を別に扱い、再送前に照合する。少数の古い未配送を識別する経過秒がない |
| [定時処理](../packages/persistence/common/src/repositories/automation.ts) | `schedules.due > 0` が2分超、または `counters.scheduleJobsFailed` の増加。ほかに `leased`、`counters.scheduleTicks` | dueは実行時刻を過ぎた有効ジョブのうち有効なリースがない件数。連続して別のジョブが到来しても正になり得る。最古の遅延秒なし。失敗カウンターは例外捕捉時に増加し、処理件数は成功件数と同義ではない |
| [メール](../packages/persistence/common/src/repositories/notifications-and-ai.ts) | `email.pending` が200超で5分超、または `failed > 0`。ほかに `digestPending`、`leased`、`bounced`、`suppressed` | 通常のpendingには期限切れの貸出分も含む。ダイジェストの予定待ちを除いた遅延秒がない。過去の失敗行が残ると件数だけでは復旧が分からない |
| [AI](../packages/persistence/common/src/repositories/notifications-and-ai.ts) | `ai.expiredInFlight > 0`、または `timeout`、`failed`、`budgetExceeded` の急増。ほかに `inFlight`、`denied`、トークン数・推定費用 | 急増の期間・件数が未定。保持行の集計は削除で減る。予算超過と上流障害を区別し、期限切れ残存と新規発生も分ける |

### 横断して見る補助指標

- `recoveryExport.lastSuccess/failed/stale` と `retention.progress/stalled/cleanupOverdue` は別の処理を示す。保持処理は進捗が提供される場合、成功記録なし・未来日時・15分以上経過で停滞扱い。削除遅延の判定には追加の有効化条件がある。どちらも通常ポーリングの完了時刻には使えない。
- `prood.worker.phase.runs` と `prood.worker.phase.duration`（ms）はフェーズ終了時に記録する。内部で処理済みの失敗がフェーズ全体の例外になるとは限らない。`prood.outbox.dispatches` と `prood.outbox.dispatch.duration`（ms）は監査配送の個別観測に使える。
- Workerの `telemetry` には設定状態、`exportErrors`、`metricSeriesDropped`、`spansDropped` 等がある。独立Workerの値からAPI側の送信成功は判断できない。収集先でも時系列の欠測を検知する。

## 3. 後続フェーズで確認する順序

| 優先順 | 作業と確認方法 |
| --- | --- |
| G2-2 ① 応答の保護 | `reportError` が例外文を `lastError.message` に保存し、Workerの両HTTP応答がそのまま返す。`telemetry.lastExportError` にも例外由来の値が入り得る。外部向けには固定コードと処理区分だけを許可し、合成の業務文・メールアドレス・秘密値が応答に出ないことを試験する |
| G2-2 ② 処理の進捗 | 通常ポーリングの最終完了時刻と有効な処理を識別する。空キューで正常、処理中断で停滞、再開で回復を検査する。個別ジョブの失敗とループの生存は分ける |
| G2-2 ③ 滞留と失敗 | Draflow・定時処理・メールの最古の処理可能時刻からの遅延を優先。予定待ち・再試行待ち・無効な連携を分け、単一件の滞留、時刻境界、解消、再起動、SQLiteとPostgreSQLの一致を検査する。既存の失敗集計で新規発生を識別できない場合は期間別集計を検討する |
| G2-3 判定仕様 | 上表に欠測、起動猶予、しきい値の継続時間と解除条件を追加。第7章の手順をAPI、Worker、監査、Draflow保留、収集停止にも対応付ける。通知例には項目名・数値・時刻・手順参照だけを使う |
| G2-4 接続検証 | 両配備構成でZabbix等からHTTPとOTLP経由の値を取得。停止、5xx増加、各処理の滞留・失敗、収集断、復旧を試し、試験宛の通知・重複抑制・復旧の結果を記録する |

## 4. 検証範囲

G2-1では次の既存単体テスト5ファイル57件が通過した。WorkerのループバックHTTPは実際に起動して確認している。

- [HTTP応答](../tests/unit/stage4-hardening-1.test.ts)・[SQLite Worker起動とキュー取得](../tests/unit/stage4-hardening-2.test.ts)
- [OTel出力](../tests/unit/stage5b-41-profile-ooo-otel.test.ts)・[監査の容量制御](../tests/unit/stage5c-45-audit-backpressure.test.ts)・[復旧用エクスポートの失敗・期限切れ・回復](../tests/unit/worker-retention-sse.test.ts)

復旧用エクスポートの試験中に、並行する `due_soon` 処理で `listAllWorkspaceTimezones` の参照エラーが標準エラーに出た。この試験で期限通知の正常性は確認できない。G2-2でテスト用依存の補完または対象外処理の分離を行う。

外部監視製品、PostgreSQL実機、通知経路の試験は今回の対象外。実際の宛先への到達確認は導入組織が[連絡票](operations-template.md)の非公開の写しに記録する。今回の棚卸しだけで#202の受入やC-12cの適合とは判定しない。
