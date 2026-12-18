# ADR-0016　Draflow 第10-A段階のProod連携

2026-12-18。Prood main [5bbdd2c](https://github.com/TommyKammy/Prood/commit/5bbdd2c) を基準に、Draflow main [bebb2ba](https://github.com/TommyKammy/Draflow/commit/bebb2ba365f14d6444421152310dce26fa2a543e)（PR #175）で検証した。[ADR-0002](./adr-0002-worker-and-draflow-boundary.md)、[ADR-0006](./adr-0006-stage4-draflow-phase9-10-and-schema.md)、[ADR-0007](./adr-0007-draflow-r2-rule-publication.md) を補足する。

## 依存と責務

| 経路 | Draflow | Prood |
| --- | --- | --- |
| プロジェクト自動化 | グラフの検証、Operator APIによる公開とHTTP許可検査、実行台帳 | ルールの語彙、委任、対象・バージョン照合、変更と受領記録の同時保存 |
| 期限変更とエージェントの変更セット | WorkflowWorkerによるイベント受付、固定版ルールの評価、待機、承認結果に応じた分岐 | 提案の固定、承認者・自己承認・代理の検査、適用直前の再認可、全件の一括更新 |
| 過去の判断の照合 | NodeHostが入力と外部応答を記録し、当時の公開版か指定した公開版で比較 | 現在の閲覧権限、組織・配送・操作の照合、比較結果の項目制限。業務監査の正本は引き続きProodのOutbox |

`packages/vendor` の `@draflow/rules` 0.1.0 と `@draflow/host-conformance` 0.6.0 は対象コミットで再梱包したものと展開後の全ファイルが一致した。既存の配布物と生成元を保持し、照合結果を各UPSTREAM.jsonに追記した。新規に `@draflow/core` と `@draflow/nodes` 各0.1.0をProod applicationに固定した。NodeHost、ストレージ、ワーカーは同梱しない。更新時はバージョン番号に加えコミットとSHA-256を照合する。

## 実行と決定性

- 第7段階。承認作成、取消、業務コマンドはトランザクション開始時とコミット直前に中止要求を確認する。完了後の取消や応答喪失では、同じキーで既存結果を確認する。異なる入力で同じキーを再利用した場合は競合とする。コミット済みの業務を中止要求だけで取り消すことはない。
- `createWorkUseCases(deps).lookupBusinessReceipt(request)` は書き込みと同じ操作ロックの下で、組織、プロジェクト、イベント、ルール、版、実行ID、入力、現在の閲覧権限を照合する。状態だけを返し、業務更新、再送、確認用のOutbox追加を行わない。記録の欠落だけでは未実行を証明できないため `review` とする。従来の `executeAutomation(..., true, canStart)` も維持した。
- 第8段階。新規にコンパイルするグラフは実装IDとノード版を固定する。Proodの制約検査に加えて、Draflowの `parseWorkflow` と `validateWorkflow` を `settings.determinism = "strict"` で実行する。UTCと安定した合流順を使用し、HTTP v2は終端に限定する。AI生成のルールは同じ検査を通り、引き続き `apply: false` の下書きになる。既存公開版の書き換えは行わない。
- 承認から適用、適用結果から通知へ進むフローでは、外部応答を後続の判断に使う。第8段階の厳密モードは適用できない。分岐前の事実をイベントに固定し、公開版と応答を第9段階の記録で検証する。将来、厳密モードを全体に適用する場合は外部応答ごとに確定イベントを発行してフローを分ける。

## 判断の再評価

Draflowの[判断記録の仕様](https://github.com/TommyKammy/Draflow/blob/bebb2ba365f14d6444421152310dce26fa2a543e/docs/adr/0008-decision-audit.md)に従い、記録は明示的に有効化したホストでのみ行う。通常履歴、下書きの試行、再配送とは別の操作である。

1. 信頼された実行ホストで `host.decisionAudit` に対象ワークフローID、固定ビルドID、保持期間、容量上限、保管先、`recordedRuleNode: createRecordedRuleNode` を渡す。原本は機密データとして暗号化・アクセス制限・期限削除・バックアップを管理する。複数ワーカーでは同一の保管先とポリシーが必要になる。
2. 既に稼働しているホストを渡し、`createWorkflowApprovalUseCases(deps).verifyDraflowDecision(actor, workspaceId, worker.host, runId, revision?)` を呼ぶ。通常運用と同じ認可評価器を注入する。照合だけのためにNodeHostを起動すると通常の配送も始まるため避ける。
3. 閲覧は有効な人間のワークスペース管理者に限定した。監査と対象タスクの読み取り権限を確認し、ホストの組織・イベントキーとProodの確定済み `operation.requested` の `run:<runId>` を照合する。権限不足や別組織では存在を開示しない。MCP、エージェント、汎用Operator APIに原本の取得経路を設けない。
4. 版を省略すると当時の版を使う。結果は `matched`、`different`（版、ノードID、実行回、相違項目）、`unavailable`（理由）のみ。期限切れ、非対応、記録欠落やビルド不一致の場合は一致とみなさない。再評価結果から業務を更新しない。

この対象はホスト承認フローである。通常のプロジェクト自動化の受領確認、記録対象外のHTTP、過去の未記録実行には原本を後付けしない。DBスキーマ変更はない。切り戻し時は旧Proodと対応するDraflowの組を使い、公開済みグラフの版・実行台帳・業務DB・原本の対応を保つ。

## 検証手順

Proodと対象コミットのDraflowをそれぞれビルドする。テスト専用の環境で実行する。`DRAFLOW_CHECKOUT` はビルド済みのDraflowルート、`DATABASE_URL` はProod用、`DRAFLOW_TEST_POSTGRES` はDraflow台帳用の使い捨てPostgreSQLを指定する。結合テストでの原本保管先は両DBとも一時SQLiteファイルで、単一ホストの試験である。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm run check:boundaries
pnpm run test:unit
pnpm run test:db:sqlite
pnpm run test:db:postgres
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" pnpm run test:draflow
  PROOD_TEST_DB="$db" pnpm exec playwright test i1b-u02 c1-p1b h2-p1-approval stage4-23b
done
```

[公開テスト](../tests/integration/draflow/publication.test.mjs) は実際のOperator APIで再送、古いレビュー、HTTP許可の拒否を確認する。[再評価テスト](../tests/integration/draflow/decision-replay.test.mjs) は実際のWorkflowWorkerとProodアダプターで承認、適用、遅延再配送、同一イベントIDの内容競合、比較、権限拒否を検証する。外部通知だけをテスト応答に置き換え、比較中の呼び出し回数とタスクの不変性を確認する。

## Draflow v0.1.0 での確認結果

[v0.1.0（Developer Preview）](https://github.com/TommyKammy/Draflow/releases/tag/v0.1.0) の `@draflow/core`、`@draflow/nodes`、`@draflow/rules` は公開された `SHA256SUMS` と照合して固定した。テスト専用の `@draflow/host-conformance` 0.6.0 は配布対象外のため、同じタグのソースをビルドして梱包した。4パッケージとも第10-A段階の配布物と展開後の内容は一致する。

[同タグのワーカー](https://github.com/TommyKammy/Draflow/blob/v0.1.0/apps/server/src/prood-worker.mjs) は、Proodの受領記録照会と、判断記録を有効にした場合の `verifyDraflowDecision` を接続している。記録は実行前に設定する。前向きHTTP配送には引き続き[別途受信アダプターが必要](https://github.com/TommyKammy/Draflow/blob/v0.1.0/apps/server/README.md#forward-http-delivery-contract)。

## 第10-A段階でのDraflow側への引き継ぎ（bebb2ba 時点）

- `apps/server/src/prood-worker.mjs` は現状 `prepare` と `execute` を接続している。Proodの新しい `work.lookupBusinessReceipt` を、WorkflowWorkerでは `business.lookupReceipt`、NodeHost単独では `lookupBusinessReceipt` に接続してほしい。旧版Proodの互換経路を残す。
- 記録対象、保管先、ビルド、保持設定をホスト側で明示できるようにし、記録用ルール評価器と稼働中ホストを使う照合経路を接続してほしい。共有台帳での複数ワーカー、原本消失、保持期限、停止・再開をDraflow側CIでも確認する。
- Proodの前向き配送の既定パス `POST /api/v1/prood/deliveries` に対応する受信実装は対象のDraflowソース内で確認できなかった。既存の二つのチェックアウトによる連携は動作する。HTTP配送を利用する環境には別途受信アダプターが必要で、Operator APIのURLだけでは代替できない。受信契約と提供範囲をDraflow側で明文化してほしい。
