# Phase 33-F5｜配送・保持・完全削除・復元の横断受入

2026-12-27 時点。基準は [Prood main f60b74e6](https://github.com/TommyKammy/Prood/commit/f60b74e6fd9a37d8bb715ba944731d93e1c83549)（スキーマ v73）。[main CI](https://github.com/TommyKammy/Prood/actions/runs/52107490951) は初回で25件成功。以下の再検証はこの版にF5の検査を追加した隔離環境で行った。実稼働先での確認と区別する。

**G1・G2へ進める。新しい期限一括消去はまだ有効化しない。** 手動の完全削除と既存の期限処理は継続する。特に、期限超過件数の試算が正しくても、その件数をそのまま削除対象にしてはならない。

| 対象 | 判定 | GitHubでの推奨処置 |
| --- | --- | --- |
| F1 [#198](https://github.com/TommyKammy/Prood/issues/198)・[PR #225](https://github.com/TommyKammy/Prood/pull/225) | 対応版の受入基準を満たす | Open。下記の版と結果を添えてクローズ候補。実配備の受信経路は個別確認 |
| F2 [#205](https://github.com/TommyKammy/Prood/issues/205)・[PR #226](https://github.com/TommyKammy/Prood/pull/226) | 部分受入。方針・試算・一部回収まで | Openを維持。対象別の実消去、運用通知、外部保管を確認して再判定 |
| F3 [#196](https://github.com/TommyKammy/Prood/issues/196)・[PR #227](https://github.com/TommyKammy/Prood/pull/227) | 新規の明示的な完全削除は受入。過去分と期限管理は条件付き | Openを維持。過去分の照合と再送保証期間の残作業を追跡可能にして再判定 |
| F4 [#195](https://github.com/TommyKammy/Prood/issues/195)・[PR #228](https://github.com/TommyKammy/Prood/pull/228) | v73のProodバックアップと照合記録v2による復旧を受入 | Closedを維持。外部監視から担当者への到達確認はG2 |

## 受入根拠と適用範囲

### F1　結果不明と失敗を区別できるか

- [配送契約](draflow-delivery.md) と [結合試験](../tests/integration/draflow/delivery-recovery.test.mjs) を照合。Draflow [df99c5d0](https://github.com/TommyKammy/Draflow/commit/df99c5d004b830c00bd614e17fa565115c330d1c) の実ホストと試験用HTTPアダプターを使用。受領直後の切断、受信側再起動、応答遅延、リース再取得を経て3回の受付番号が一致し、業務ノードの実行は1回。遅延した所有者は確定できず、異なる内容の再提示は拒否された。
- [Worker契約試験](../tests/contracts/stage2-13a-worker-retention-sse.test.ts) で結果不明を再起動・期限処理後も保留し、失敗と別集計することを確認。公開操作と決定の再現も結合試験で確認した。全ての外部操作に切断を注入したわけではない。
- 配備前に、同じ組織・配送キーで同じ受領台帳へ到達することを確認する。保証できない経路での自動再送は禁止。復元したProodの受付番号だけで業務側の完了を判定しない。

### F2　期限を判定できることと実際に消せること

- [PO決定A〜Dと対象表](retention-inventory.md) を基準にする。進行中の所属が残る完了タスク、複数配置の最後のアーカイブ、解除・再アーカイブ、閏日を確認。業務データの5暦年は候補の試算であり、この試験では本体が残ることも確認した。
- [保持処理](../packages/persistence/common/src/repositories/retention.ts) と [Worker](../apps/worker/src/worker.ts) を照合。監査投影の不一致で原本の削除を止める。期限内の通知を残す試験、監査保管の期限試験、最終成功時刻の永続化と停止判定は通過した。新しい回収処理に必要な `transientRetention` は試験時のみ指定している。
- 未達はごみ箱30日、業務・添付5年等の全対象への定時適用、個人データの保管終了登録、恒久停止と一時無効化の区別に基づく処理。外部の監査5年、ログ・バックアップ複製30日の設定と実績はDB内の監査コピーからは証明できない。

### F3 × F4　削除した内容が再送や復元で戻らないか

- [明示削除の試験](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) で、目印入りの親子、ノート、コメント、再送応答、業務イベント、通知、AI提案、CSV、添付を検査。監査のIDと配送待ちを維持し、同一キー再送で本文が戻らず、接続中のSSE購読者が削除を受信した。添付GCと[遅延AI応答](../tests/contracts/stage4-26-ai-gateway.test.ts)も確認した。
- F5の[復元試験](../tests/contracts/stage2-16-backup-restore.test.ts)では、暗号化バックアップを別DBへ戻し、確定前の `tasks`、`notes`、`note_revisions`、`business_event_data`、`idempotency_records` に目印があることを確認した。[全表検査](../tests/tables-with-marker.ts)が試験中に追加した表も列挙し、入れ子のJSON（PostgreSQLはJSONB）を検出することを確認してから、検査用の表を除去した。
- 元DBではタスクとノートをアプリの削除・ごみ箱からの完全削除処理に通した。元DBの完全削除直後、復元先の確定直後、復元先で元と同じキーで作成を再送した後の3時点とも、目印が残る表は両DBで0件。両方の再送が拒否され、応答にも目印がない。移動したタスクや切り離された子は残り、元の閲覧者が非公開の移動先を読めないことも確認した。
- 検査対象は試験データを含む論理表。過去の全削除、WAL、配信済みメール、外部複製への保証は含まない。[過去分の扱い](permanent-deletion.md)に従い、削除成功と関連IDが確認できる分と根拠不足の分を分けて件数を記録する。過去分の補修コマンドは未実装。再送識別子の期限と期限外再送の拒否条件が決まるまでは一律削除しない。

### F4　安全に再開できるか

- [復旧手順](deployment-and-recovery.md) と [配布イメージ試験](../scripts/smoke-runtime.mjs) を照合。SQLiteとPostgreSQL 16の別DBに復元し、確定前のサーバー・Worker起動拒否、確定後の旧Cookie・MCPトークンのHTTP 401を確認。DB契約試験では所属解除、降格、利用者無効化、委任取消、途中失敗時のロールバックと再実行も確認した。
- 10分ごとの書き出し、失敗時の異常、15分経過時の遅延検知、次回成功時の回復を[模擬時計](../tests/unit/worker-retention-sse.test.ts)で確認。バックアップと重なった古い照合記録は拒否する。最終記録以降の変更は自動復元できないため、監査・IdPと照合できなければ再開しない。
- ディスクコピー・PITRは起動許可も複製する。隔離中に復元先の許可を除去する手順が必要。別媒体の記録の鮮度、添付実体の時点差、外部IdPの失効、担当者への通知は配備先で訓練する。

## 後続作業と完了条件

| 順 | 担当・作業 | 完了を示す記録 |
| --- | --- | --- |
| 1 | PO・運用担当 [G1 #201](https://github.com/TommyKammy/Prood/issues/201) | PO不在時の対応、連絡先の非公開保管場所、利用者窓口、見直し日を手順書から参照できる |
| 2 | 運用・開発 [G2 #202](https://github.com/TommyKammy/Prood/issues/202) | Prood外から停止・エラー・滞留を検知。保持処理と復元記録の15分停止、添付GCの24時間滞留、Draflow結果不明の24時間通知・7日照合も対象。重複抑制、回復、実際の到達を記録 |
| 3 | 開発・PO #196、#205 | 過去分の試算、再送保証と期限外の扱い、監査保管、業務本体・添付・派生データの再判定を両DBで検証。既存のごみ箱内のデータには導入通知から最低30日の復元猶予を設ける。すでに完全削除された本文には適用しない |
| 4 | 運用・開発 #195 の配備確認 | DB外記録と添付を別媒体から復旧し、最終書き出し後の照合、旧権限の拒否、再開判断を記録 |

## 再検証の記録

Node.js 22.24.0。接続先は隔離したテスト環境。実行件数にmain CIは加算していない。

| 実行 | 結果 |
| --- | --- |
| `pnpm typecheck`、`pnpm test:unit` | 型検査成功、992件成功 |
| 下記の契約試験6ファイル | SQLite 52件成功・PostgreSQL専用2件スキップ、PostgreSQL 18 54件成功 |
| `pnpm run test:draflow` | SQLite・PostgreSQL 18 各3件成功。事前ビルドした上記Draflowを指定し、PostgreSQLは製品ごとに別の使い捨てDBを使用 |
| `node --experimental-strip-types scripts/smoke-runtime.mjs prood:phase33-f5` | 今回ビルドしたDockerイメージでSQLite・PostgreSQL 16とも成功 |

配布イメージはリポジトリ直下で `docker build -t prood:phase33-f5 .` を実行して作成する。契約試験は `PROOD_TEST_DB=sqlite` と `PROOD_TEST_DB=postgres` でそれぞれ実行する。後者は専用の `DATABASE_URL` が必要。Draflow側の設定は[結合検証](draflow-delivery.md)を参照。

```sh
pnpm exec vitest run --project db-contracts stage2-16-backup stage2-13a-worker \
  stage3-20-collaboration stage4-26-ai stage3-18-knowledge stage3-17-attachments \
  --maxWorkers=2 --minWorkers=1
```
