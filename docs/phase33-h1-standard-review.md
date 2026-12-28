# Phase 33-H1　Composable Core Standard 最新版との再照合

L0の再評価は [Phase 33-H3 受入確認](phase33-h3-l0.md) を参照。

2026-12-28　[Prood main 7736a41b](https://github.com/TommyKammy/Prood/tree/7736a41be9137c67804ce84d0f1e0498edd3d399) と [正式版 v1.0 fc11f79b](https://github.com/TommyKammy/ComposableCoreStandard/tree/fc11f79b82e7af34f271a6ae3fcbdf9f08a0e01f) の開発側の自己評価。対象は1社専用の配布製品、SQLite・PostgreSQL構成。実装・試験の根拠を整理した。独立した正式判定や配備承認は行っていない。

**L0の完了はまだ宣言できない。** 最初にC-01b・09aの専用CIの不足とC-11aの異常系を扱う。C-11bは期限判定の時差を修正してからリリース判定を有効にする。導入先の担当者・連絡先・資格情報は公開リポジトリに記録しない。

## 確認した版と試験

- [直前の照合基準からの変更](https://github.com/TommyKammy/ComposableCoreStandard/compare/98373ba5f690aadabaeff9b1a986b4557895f568...fc11f79b82e7af34f271a6ae3fcbdf9f08a0e01f) は1コミット、5ファイル。第7章の48項目に増減なし。C-02eを含み、C-10aは欠番。保持期間と削除方法（#205）は別途Profileに記載し、期限経過時の処理を検証する。
- [main CI](https://github.com/TommyKammy/Prood/actions/runs/52202303031) は25件成功。[Dependencies](https://github.com/TommyKammy/Prood/actions/runs/52202303017) は成功、C-11cは148件・例外0件。通知取得は状態不明の警告。定期実行の成功を示す記録は確認待ち。
- 手元で pnpm test:unit（116ファイル・998件）、node --test scripts/dependency-*.test.mjs（13件）、pnpm check:boundaries、node scripts/check-direct-writes.mjs を再実行し成功。実IdP、導入環境の復旧や監視通知、全操作ごとの結合試験を今回再実行したものではない。
- [Profile](project-profile.md) 第4章の旧基準の評価は引き継がず、下表は現行IDに対応。アプリ全体の確認と個別操作の確認を分ける。後者では有効な入口・画面・通知・再送ごとの期待結果が必要。

## レビュー結果の読み方

| 水準 | 済 | 部分 | 不足 | 未確認 | 条件 | 合計 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| L0 | 2 | 5 | 2 | 0 | 0 | 9 |
| L1で追加 | 2 | 31 | 0 | 4 | 2 | 39 |
| 全体 | 4 | 36 | 2 | 4 | 2 | 48 |

「済」は今回の範囲で要求と証跡が対応。「部分」は対応する実装または試験があり、範囲や証跡が残る。「不足」は所定の検査一式が確認できない。「未確認」は実施記録待ち。「条件」は明記した条件でのみ適用外。部分対応36件がすべて実装不良という意味ではない。正式判定の合格率には換算しない。

## 最新改訂で優先して確認する差分

| 領域 | Proodで確認した現状 | 次に確かめる条件 |
| --- | --- | --- |
| 日本時間と期限（2・6章、C-11b） | [判定処理](../scripts/dependency-policy.mjs) 13・87行は通知作成日と現在日をUTCで切り出す。[手順](dependency-policy.md)もUTC。12月21日発見・28日期限の合成データで、29日00:30 JSTをUTCの日付にすると期限内、JSTなら期限超過と再現 | 瞬間の保存はUTCを維持し、発見日と比較日を同じ日本時間基準にする。日付だけの期限は再変換しない。23:59・00:00・00:30と4月1日の年度境界を検証。既存の期限日をどう扱うか記録 |
| 一覧と出力（2章） | [監査検索](../packages/application/src/audit.ts)の上限は200、[HTTP](../apps/server/src/routes/audit.ts)からlimitを渡す。新版の通常一覧は100件まで | 100件を超える場合の続き表示と取得、絞り込みを確認。書き出しには別の上限を適用し、超過時に部分ファイルを返さない。内部バッチの処理単位は区別 |
| CSV（6章） | [タスク取込](../packages/application/src/work/csv-use-cases.ts)はUTF-8限定。タスクの[生成関数](../packages/domain/src/csv.ts)の空一覧出力は先頭文字コード105でBOMなし。監査出力にも個別の整形処理あり | ダウンロード後の実ファイルでUTF-8 BOM、全角を含む標準の文字処理、改行を確認。日本語ExcelのShift_JIS取込を検証 |
| DB変更と切戻し（4章、C-12a） | [PostgreSQLの移行処理](../packages/persistence/postgres/src/database.ts)は移行中のlock_timeoutを0に上書きする。新版の利用開始後の目安は5秒 | 利用開始後の変更に向け、競合時の再試行、旧版アプリと新構造の組み合わせ、段階移行、SQLiteの参照元・参照先行数を検証。適用済み移行は変更しない |
| 開いたままの画面（4章） | 配備前の画面とAPIの版差を利用者へ伝え、遅延読込失敗時に編集中の入力を保持した証跡は未確認 | 未送信コメントを残して新版へ切り替え、遅延読込失敗でも入力を保持し、強制再読込せず案内する試験を追加 |
| HTMLとログイン応答（5章） | [HTML配信](../apps/server/src/index.ts)にframe-ancestorsとno-storeあり。[添付E2E](../tests/e2e/stage3-17-attachments.spec.ts)等でCSPイベントを観測 | HTML・認証が必要な応答・ファイルを分けて確認。検証対象をAPIだけに限定しない |
| 利用開始後の変更（7章） | 新版は変更した操作と共通機構の影響範囲を再評価。緊急時の事後判定には別条件がある | 通常変更と緊急修正を区別し、後者は依頼者の許可、切戻し確認、配備後7日以内の正式判定を記録。公開するのは様式と製品側の条件まで |

## 48項目の対応表

| ID | 水準 | 標準の確認方法 | 要求の要約 | 状況 | 根拠・次の確認 |
| --- | --- | --- | --- | --- | --- |
| C-01a | L0 | レビュー | 正本の所在 | 済 | [Profile第2章](project-profile.md)に外部データと全表を分類。[移行試験](../tests/contracts/migration-runner.test.ts)で照合。 |
| C-01b | L0 | CI | 他アプリDBへの接続禁止 | 不足 | [境界検査](../scripts/check-boundaries.mjs)は層の依存を検査。接続先の所有・ローカル設定の本番参照を検査するCIと違反見本が必要。 |
| C-01c | L1 | 試験 | 派生データ再構築 | 部分 | [復元試験](../tests/contracts/stage5c-exit-backup.test.ts)を起点に、索引・集計・キャッシュを空から正本と照合する記録を揃える。 |
| C-02a | L0 | レビュー | 全入口の一覧 | 済 | [入口台帳](entry-points.md)と[登録照合](../tests/unit/project-profile.test.ts)がHTTP・SSE・Webhook・MCP・ワーカー・CLIを扱う。 |
| C-02b | L0 | CI | 業務処理を経由した更新 | 部分 | [直接書き込み台帳](../scripts/direct-writes.json)と[検査見本](../tests/unit/direct-writes.test.ts)あり。入口でのDB・保存先の読込自体と、保守例外の根拠も点検。 |
| C-02c | L0 | 試験 | 操作者・所属・権限の確定 | 部分 | [MCP OAuth](../tests/contracts/mcp-oauth.test.ts)等を、入口ごとに主体の確定元と照合。管理ホスト前提は[MCP管理](mcp-control.md)参照。 |
| C-02d | L1 | 試験 | 代理の範囲と期限 | 部分 | [承認試験](../tests/contracts/h2-p1-approval-api.test.ts)の対象から本人権限の委譲と担当変更を分け、取消・期限境界を確認。 |
| C-02e | L1 | 試験 | 他サイト・入力・添付の安全性 | 部分 | HTML応答と一部のブラウザ検査あり。下記の横断確認を残す。 |
| C-03a | L0 | 試験 | 未定義操作・情報欠落の拒否 | 部分 | [AccessKit](../tests/contracts/stage5b-37-accesskit.test.ts)の各有効モードと、判定できない場合の期待値を対応付ける。 |
| C-03b | L0 | 試験 | 社内ワークスペース境界 | 部分 | 1社内でも適用。AccessKitの照合に加え、一覧・件数・更新・ファイル・再送を入口別に確認。 |
| C-03c | L1 | 試験 | DBでのテナント分離 | 条件 | Profileの1社専用・社外ログインなし・他社は別環境と別DBという条件でのみ除外。社内の03bは残る。 |
| C-03d | L1 | 試験 | 取消の反映 | 部分 | [MCPセッション](../tests/unit/mcp-sessions.test.ts)等の証跡と、実IdPの割当解除から全入口に反映するまでの実測を分ける。 |
| C-04a | L1 | 試験 | 一覧・集計と個別判定の一致 | 部分 | AccessKit契約試験に比較あり。全検索・件数・集計で独立した期待集合を照合。 |
| C-04b | L1 | 試験 | 制限・集計・AI入力前の認可 | 部分 | [検索](../tests/unit/stage3-22-search.test.ts)と[AI](../tests/unit/stage4-26-ai-gateway.test.ts)から各入口の適用順を確認。 |
| C-04c | L1 | 試験 | 検索条件に変換不能な場合の拒否 | 条件 | [変換ヘルパー](../packages/integrations/accesskit/src/sql-plan.ts)の呼び出しは契約試験で確認。実行時に自動変換を使わない構成に限り除外。 |
| C-05a | L1 | CI | 応答項目の明示 | 部分 | [MCP出力台帳](mcp-outputs.md)あり。HTTP等を含め、明示スキーマを通さない応答を落とすCIと見本が必要。 |
| C-05b | L1 | 試験 | 履歴・通知・再送の出力制限 | 部分 | [監査分離](audit-separation.md)と[MCP再送](../tests/contracts/mcp-read-idempotent-create.test.ts)を基に、取消後の通知・書き出し・AI結果まで照合。 |
| C-05c | L1 | 試験 | エラー応答の制限 | 部分 | [ミドルウェア](../apps/server/src/middleware.ts)とMCP・保存先別のエラー表示の証跡を突合。 |
| C-05d | L1 | 試験 | 作成・更新の全体拒否 | 部分 | [入力試験](../tests/unit/mutation-fields.test.ts)と[更新台帳](mutation-inventory.md)を照合し、拒否後の不変性を #145 で再判定。 |
| C-06a | L1 | 試験 | 更新・監査・送信予定の同時確定 | 部分 | [トランザクション試験](../tests/contracts/db-transactions.test.ts)と各操作で必要な監査・イベントを対応付ける。 |
| C-06b | L1 | 試験 | 監査失敗時の不成立 | 部分 | [滞留試験](../tests/contracts/stage5c-45-audit-backpressure.test.ts)と必須監査の記録失敗を分け、後者のロールバック範囲を確認。 |
| C-06c | L1 | 試験 | 認証失敗・認可拒否の監査 | 部分 | [イベント台帳](audit-inventory.md)と[保守試験](../tests/contracts/phase33d2-maintenance.test.ts)を含め、拒否記録自体を #142 で確認。 |
| C-06d | L1 | 試験 | 読んだ版・内容の必須化 | 部分 | [更新契約](mutation-contracts.md)のHTTP・MCP・承認を照合。Profileに旧記述が残るため #143 で同期。 |
| C-06e | L1 | 試験 | 監査項目の限定 | 部分 | #146 対応後の[投影](../tests/unit/audit-projection.test.ts)・[動的イベント](../tests/unit/audit-inventory.test.ts)あり。監査出力先ごとの確認範囲を記録。 |
| C-07a | L1 | CI、試験 | トランザクション中の外部通信禁止 | 部分 | [配送設計](draflow-delivery.md)あり。通信を取引中から呼んだ場合のCIと試験を対応付ける。 |
| C-07b | L1 | 試験 | 再送の一意性 | 部分 | [更新契約](mutation-contracts.md)で旧クライアントのキーなし要求は保証範囲が限定的。#197 で再送可能な操作と照合。 |
| C-07c | L1 | 試験 | 結果不明の照会・保留 | 部分 | [F5](phase33-f5-acceptance.md)でDraflowを受入済み。全外部処理の照会可否と同じIDのイベント等の除外根拠を分類。 |
| C-07d | L1 | 試験 | 遅延ジョブの結果保護 | 部分 | [配送](draflow-delivery.md)のリースと遅延応答の試験を、他の非同期処理へ対応付ける。 |
| C-08a | L1 | 試験 | 許可先・リダイレクト制御 | 部分 | [通信台帳](outbound-connections.md)と[リダイレクト試験](../tests/unit/outbound-redirects.test.ts)に、ライブラリ内部の通信を含めて確認。 |
| C-08b | L1 | 試験 | AI送信の経路・目的・項目 | 部分 | [MCP出力](mcp-outputs.md)とAIゲートウェイの入力項目を、承認された目的・経路と照合。 |
| C-08c | L1 | 試験 | AI送信前の必須監査 | 部分 | MCP・AIの初回と再送に対し、監査失敗時に送信されない証跡をまとめる。 |
| C-08d | L1 | 試験 | 次回呼出しからの停止 | 部分 | [MCP停止](mcp-control.md)はDBで共有。AIゲートウェイを含む全経路の停止試験と対応付ける。 |
| C-08e | L1 | 試験 | AI停止時の業務継続 | 部分 | AIゲートウェイの単体試験に加え、停止中の通常業務の範囲を確定。 |
| C-09a | L0 | CI | 秘密の平文を残さない検査 | 不足 | [CI](../.github/workflows/ci.yml)に履歴・配布物と実行時出力の所定の検査・見本一式の実行証跡がない。 |
| C-09b | L1 | レビュー | 本番の秘密管理 | 未確認 | [配備手順](deployment-and-recovery.md)と検証・導入先での実際の保管先の証明を区別。 |
| C-09c | L1 | 試験 | 更新・失効の実施記録 | 未確認 | 全対象の更新・失効の実施記録が必要。導入先や外部IdPに依存する確認は別管理。 |
| C-09d | L1 | 試験 | 開発用設定の本番拒否 | 部分 | [環境判定](../tests/unit/environment.test.ts)と起動・全要求の拒否範囲を設定別に照合。 |
| C-10b | L1 | 試験 | 削除の派生データへの反映 | 部分 | [完全削除](permanent-deletion.md)とF5で新規分の進展あり。過去分・期限・再送の扱いは #196。 |
| C-10c | L1 | 試験 | 目標時間内の復元 | 未確認 | DBと外部ファイルを含む配備別の目標時間と実測記録を対にする。 |
| C-10d | L1 | 試験 | 復元後の削除・取消の維持 | 部分 | F5で復旧記録v2と対象バックアップを受入。現行版・導入先の実データ経路で再確認。 |
| C-11a | L0 | CI | 固定導入 | 部分 | [CI](../.github/workflows/ci.yml)で固定導入成功。意図的な不一致で失敗する見本を毎回実行する証拠が残る。 |
| C-11b | L1 | CI | 対応期限 | 部分 | [G4-5](phase33-g4-acceptance.md)参照。#204 の取得・定期確認・強制判定に加え、日本時間の差分あり。 |
| C-11c | L1 | CI | 配布ライセンス | 済 | [検査](../scripts/dependency-licenses.mjs)と[異常系](../scripts/dependency-licenses.test.mjs)をCIで実行。配布148件、例外0件。 |
| C-11d | L1 | レビュー | 更新の判断者 | 済 | ProfileにPOの役割を明記。旧版の記載待ちを解消。 |
| C-12a | L1 | 試験 | 直前版に戻す試験 | 未確認 | [部品単位の切戻し](timelinekit-rc-rollback.md)と製品全体を区別。新DB構造で直前版を動かした記録を残す。 |
| C-12b | L1 | レビュー | 復旧手順と体制 | 部分 | [様式](operations-template.md)・[復旧手順](deployment-and-recovery.md)あり。実担当と連絡経路は導入先で確認。 |
| C-12c | L1 | 試験 | 停止・エラー・滞留の外部検知 | 部分 | [外部監視](external-monitoring.md)・[Zabbix](zabbix-monitoring.md)あり。実環境の通知到達は別に確認。 |
| C-12d | L1 | 試験 | 認可・監査の試験の有効性 | 部分 | [更新台帳](mutation-inventory.md)と #199 の対象別の検出記録を突合。通常試験の成功だけでは判定しない。 |

## 推奨する作業順

1. **L0の証拠を先に揃える。** C-01b・09aのCI要件とC-11aの不一致見本を整理。C-02b・02c・03a・03bは既存の台帳と試験の対象範囲を先に突合する。
2. **最新版との差を小さく分けて修正する。** 最初はC-11bの日本時間対応と手順の同期。次に一覧・CSV、配備時の画面とDB移行。#204 の実通知と定期起動は別々に確認。
3. **既存Issueの最終受入。** #142・#143・#145・#197 を入口ごとの証拠に基づいて再判定。#199 は試験の有効性、#196・#205 は過去分と保持期限を含むため別に追跡。#186〜191 の業務アプリ連携は現行範囲へ追加する時点で再照合する。
4. **正式判定前に製品側と導入先の記録を分ける。** 検証環境で可能な復元・切戻し等は先行し、実IdP・保管基盤・通知到達などの導入先固有の記録は利用開始前に確認する。
