# #199 第1段階　認可・監査の試験範囲

[Issue #199](https://github.com/TommyKammy/Prood/issues/199) の起票時点から [main 2c353f0a](https://github.com/TommyKammy/Prood/commit/2c353f0a55e733c37bb440c0b18dc29aa999d5e8) までを再照合した。通常の回帰試験は部分対応。制御の欠落を試験が検出する割合は未測定であり、見逃し0件とは判定しない。

## 起票後に追加済みの試験

[PR #214](https://github.com/TommyKammy/Prood/pull/214) で[期限変更依頼の閲覧者試験](../tests/contracts/i1a-u01-due-change-http.test.ts#L167)が追加済み。同じ利用者・本文・キーで以下を比較する。

1. 閲覧は200、申請は403。タスクの期限・版、承認操作・回答、配送、受信箱、メール、成功イベントは変化しない。拒否イベントの主体・対象・理由を照合する。
2. メンバーへの変更後は201。申請1件と成功イベント、対応する配送を確認する。
3. 閲覧者に戻した後は再送も403。成功時の状態は変わらない。

このシナリオの再追加は不要。現行実装での成功は、個々の制御が欠けた場合にも試験で検出できることまでは示さない。

## 対象と証拠の区別

| 対象 | 現行の資料と試験 | 受入に向けた不足 |
|---|---|---|
| 操作の認可 | [更新入口](mutation-inventory.md) 229件。HTTP 187件（POST 106、PATCH 28、PUT 21、DELETE 32）、MCP 42件。[HTTP](../tests/contracts/work-items-outbox.test.ts)と[MCP](../tests/contracts/mcp-sdk-parity.test.ts)で許可・拒否を確認 | 入口と認可判定は一対一ではない。読み取り・購読も含め、操作ごとの期待結果と試験の対応が必要 |
| 監査 | [イベント台帳](audit-inventory.md) 323行。動的な種別・式・転送・即時反映も含む。全種別の投影試験と、操作別の監査確認がある | 種別数は監査書込箇所数ではない。実際の書込と主体・対象・成否を検証する試験の対応が必要 |
| 定時処理・CLI | [入口台帳](entry-points.md#worker)のWorker分類は8件。[保守CLI試験](../tests/contracts/phase33d2-maintenance.test.ts)は拒否、監査障害時のロールバック、成功を検証 | 処理分類だけでは停止条件を数えられない。条件ごとの拒否結果、無変更、監査の証拠が必要 |
| 自動追従とCI | [CI](../.github/workflows/ci.yml) の単体・両DB契約試験、更新・監査台帳の整合検査がある | 新規対象の検出力評価への自動登録、全件の結果記録、実行時期の確定は未確認 |

既存の mutation-inventory と mutation-evidence は業務更新の分類と試験実行の証拠を扱う。制御の欠落に対する検出率の集計には使えない。

## 再実行結果

- SQLite・隔離したPostgreSQL 18で各21件成功。db-contracts の i1a-u01-due-change-http（8）、work-items-outbox（9）、mcp-sdk-parity（3）、phase33d2-maintenance（1）。件数はファイル全体であり、検証した認可条件数ではない。
- unit の audit-inventory、mutation-inventory、direct-writes、mutation-evidence、mutation-append の5ファイルで21件成功。両台帳の --check も成功。
- 通常実装での代表試験を実行した。全テストの再実行、改変版での検出率測定、実環境の変更は行っていない。

## 後続の判定方針

第2段階では期限変更の既存試験を基準に、操作・期待する拒否・副作用・監査・対応する試験・DB別結果を一組で記録する。第3段階で承認・共有・削除から全対象へ広げ、重複する制御は根拠とともにグループ化する。第4段階で通常試験は各PR、全件評価は週次とリリース前を候補に実行時間を評価する。未実行・環境障害・無関係な失敗を検出成功に含めず、対象総数と未判定数を併記する。

## 第2段階　期限変更依頼の判定と結果の照合

基準は PR #290 マージ後の `b4779fb3`。[期限変更HTTP試験](../tests/contracts/i1a-u01-due-change-http.test.ts#L169) は同じ利用者・タスク・本文・再送キーで次の順に実行する。判定は申請POST中の対象タスクについて確認する。

| 操作 | 読取 / 書込 | HTTP | 永続化と監査 | SQLite | PostgreSQL 18 |
|---|---|---|---|---|---|
| 閲覧者の初回申請 | 許可 / 拒否 | 閲覧200、申請403 | 期限・版、申請・回答、配送・通知、成功監査に変化なし。キー未消費、拒否1件 | 3モード成功 | 3モード成功 |
| メンバーに変更して申請 | 許可 / 許可 | 201 | 期限・版は維持、申請・成功監査・対応する配送各1件。拒否累計1件 | 3モード成功 | 3モード成功 |
| 閲覧者に戻して再送 | 許可 / 拒否 | 403 | 成功時の状態を維持。拒否累計2件。各拒否で主体・対象・FORBIDDENを照合 | 3モード成功 | 3モード成功 |

[共通の試験補助](../tests/contracts/authorization-evidence.ts) で実際の評価器を観測する。off は評価呼出なしでHTTPとDBの結果を確認する。shadow と dual はリクエスト単位で読取・書込の呼出を必須とし、主体・所属・役割・対象・入口と、既存判定・AccessKit判定・一致フラグ・最終判定を照合する。HTTPの成否だけから両者の一致を推定しない。

再実行は各DBの PROOD_TEST_DB を指定して `pnpm exec vitest run --project db-contracts i1a-u01-due-change-http stage5b-37-accesskit` を実行する。PostgreSQL は試験用 DATABASE_URL も指定する。SQLite 32成功、PostgreSQL専用1件スキップ。PostgreSQL 18 は33成功。表の3行はモードごとに連続した1試験。制御欠落時の検出率は未測定で、全操作の受入判定には含めない。
