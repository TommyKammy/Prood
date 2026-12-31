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

## 第3段階　承認・共有・削除の代表操作

[HTTP契約試験](../tests/contracts/i1a-u01-due-change-http.test.ts) の `evidence:` グループで、各操作を off / shadow / dual で実行する。各試験内で拒否後に許可される操作も実行し、入力不備で一律に拒否されていないことを確認する。

| 操作 | 判定の分担 | 拒否と監査 | 許可と監査 |
|---|---|---|---|
| 期限変更の承認回答 | タスク読取は両者に許可。承認者の指定は業務側で別に判定 | 未指定メンバーは403、回答・配送は増えず、approval.answer.denied / NOT_ASSIGNED | 指定承認者は200、回答1件、approval.decision.committed と同じイベントIDの配送 |
| プロジェクトの共有タブ配置保存 | project の read と view_tab の write。個人設定の変更は対象外 | 閲覧者は403、配置・版は不変、project.view_tab.write.denied / FORBIDDEN | メンバーは200、同じ版で保存した配置を再取得、project.view_tab.reordered |
| タスク削除 | task の read と delete | 閲覧者は403、削除日時・版は不変、task.delete.denied / FORBIDDEN | メンバーは200、削除日時を確認、task.deleted |

共有配置の書込拒否は両DBの3モードで監査が欠落していた。共有配置の保存を明示的に区別し、既存の拒否イベントに対象プロジェクトと共有範囲を記録する。AccessKitによる追加拒否は ACCESSKIT_DUAL_DENY のままとする。

再実行は第2段階のコマンドに `stage3-21-preferences-view-tabs` を追加する。3操作は独立した検証対象であり、読取と更新、読取と承認者指定は異なる条件なので一組の重複制御として扱わない。共有リンクなど他の操作への展開と全件の検出率評価は未実施。

修正後の3ファイルは SQLite 51件成功（PostgreSQL専用1件を除外）、PostgreSQL 18 では52件成功。追加9件は両DBで全件成功。監査・更新台帳の単体試験9件と型検査も成功。

### 第3段階の追加検証

- タスク名変更は viewer で403、版・件名・通知の不変と task.update.denied、member で同じ版を使った更新、版の増加と task.updated を確認した。
- 期限変更依頼の取り下げは他メンバーで403、dueChange.withdraw.denied と無変更、依頼者でキャンセル状態と operation.canceled を確認した。依頼者本人の条件は業務側の判定。
- [保守CLI](../tests/contracts/phase33d2-maintenance.test.ts) は実行者未指定、形式不正、管理者権限なし、無効な利用者、不正な計画の各実行直後に終了コードとDB不変を照合する。[定期回収](../tests/unit/worker-retention-sse.test.ts) は無効時、稼働時、停止後を仮想時計で比較する。

### 自動収集

`pnpm inventory:controls` で件数、`node scripts/control-inventory.mjs --json` で対象ファイル・行・列・関数・分類を出力する。[収集処理](../scripts/control-inventory.mjs) はアプリとパッケージの src 配下のTypeScriptを構文解析する。Web表示、ビルド出力、テスト、型宣言を除外した262ファイルでの結果。

| 分類 | 構文上の候補数 | 判断材料 |
|---|---:|---|
| 認可 | 1,085 | 判定関数の呼出、役割や許可を参照する条件 |
| 監査 | 498 | 監査用関数、outboxへの追記、監査テーブルへの挿入 |
| 停止条件 | 245 | Worker・保守処理・CLIで return、throw、continue、break を含む if 分岐 |

同じ操作の呼出元と下位判定が並ぶ。別名経由、動的呼出、別モジュール内の補助関数、条件式による早期終了等は未分類になり得る。構文一致は業務上の制御と一対一に対応しない。重複制御の確定前に合算して検出率の分母にしない。[収集試験](../tests/unit/control-inventory.test.ts) は新規ソースの追従、コメント・文字列・ビルド・Webの除外と再現性を検査する。

### 観測結果に対する試験の感度

ビルド後、SQLite は `PROOD_TEST_DB=sqlite pnpm test:control-evidence`、PostgreSQL は試験用 DATABASE_URL を指定して `PROOD_TEST_DB=postgres pnpm test:control-evidence` を実行する。[実行スクリプト](../scripts/control-evidence.mjs) は通常の検証が成功した後、[試験で取得した値](../tests/control-evidence.ts)の変更に同じ照合が反応するかを測る。通常試験の異常終了、想定外の例外、規定数不足は合格扱いにしない。

| 観測値の変更 | SQLite | PostgreSQL 18 |
|---|---:|---:|
| 評価器の一致呼出数を0にする | 36/36 | 36/36 |
| 期待した監査行を1件減らす | 36/36 | 36/36 |
| 拒否時の終了コードを成功にする、または停止中の回収回数を1増やす | 8/8 | 8/8 |

各DBの80件はモード別・操作別の照合回数。Workerの3件は両実行に共通のDB非依存試験。実行スクリプトでのDB契約試験は各26件成功。単体試験4ファイル39件、型検査、境界検査も成功。

**#199の受入判定は保留。** 実装側の制御を変更した試験は0件であり、全体の検出率は算出不能。観測結果の感度から、全操作の網羅性や見逃し0件を結論付けることはできない。

## 199-4A　受入対象の分類

[改訂した #199](https://github.com/TommyKammy/Prood/issues/199) では契約試験と静的な台帳、分岐カバレッジを併用する。制御を取り外した場合の検出率は評価しない。第3段階の観測値の感度も受入率に加算しない。

[入口台帳](entry-points.md) と [CLI表](project-profile.md#cli) は登録コードと既存の単体試験で照合する。複数メソッドを展開し、HTTP更新187、MCP更新42を [更新分類](../scripts/mutation-review.json) と双方向照合。HTTP読取123、SSE 1、MCP読取34、トークン発行1、Worker 8、CLI 18、Webシェル14、認証・MCPの包括ルート3を合わせて431登録。USE はミドルウェア、ROUTE は登録の委譲で、個別の操作として二重計上しない。包括ルート内のライブラリ処理は登録単位で数える。公開資産を含め未確認を自動で除外しない。

分類と受入は別に管理する。業務操作は許可・拒否、拒否時の副作用、該当する監査と再送を確認する。読取と購読は開示範囲を、定時処理とCLIは正常・停止を確認する。DB依存試験はSQLiteとPostgreSQL 18双方の成功を必要とする。静的な候補数、イベント種別数、テストの通過数を相互に代用しない。

## 199-4B　契約試験と台帳の対応

`node scripts/control-assessment.mjs --json` は入口・更新分類・試験と監査種別、ソース上の候補を出力する。[対応表](../scripts/control-contracts.mjs) は試験ファイル、試験名、監査種別を指定する。対応は検証箇所への参照であり合格判定ではない。[未登録一覧](../scripts/control-pending.json) は導入時の未整理分。除外ではない。新規登録をここに追加せず契約試験を登録し、対応済みの行を削除する。

従来の #143 の観測に読取を加えるには、空のディレクトリを PROOD_TRACE_DIR に指定し、PROOD_TRACE_READS=1 で各DBの `pnpm exec vitest run --config scripts/mutation-trace.config.mjs --reporter=json --outputFile=対象ディレクトリ/DB名.json` を実行する。DB名は sqlite / postgres。両方が完了後、`node scripts/control-observations.mjs 対象ディレクトリ --json` でテスト名とステータスを照合する。準備処理の呼出や401も含むため、認可・拒否時の無変更・監査の受入には加算しない。

## 199-4C　追加した試験

[共通境界の試験](../tests/unit/control-boundaries.test.ts) でセッションを要求する283登録のメソッド・パスを使い、セッションなしの401、拒否記録の呼出、後続処理が実行されないこと、有効なセッションでの引継ぎを照合する。MCP 76ツールは実際のスコープ判定を単独・複数メッセージで検証する。どちらも共通処理の単体試験であり、個別の業務ロール判定や各ルートの実配線までは保証しない。

[HTTP](../tests/contracts/work-items-outbox.test.ts) の作成・更新と [MCP](../tests/contracts/mcp-sdk-parity.test.ts) の作成で、閲覧者の拒否前後のタスク関連表・通知・成功監査を照合。MCPでは再送後も作成監査が1件であること、拒否の主体・対象・理由と非公開プロジェクトの読取可否も確認した。Worker 8分類は試験参照を登録したが、各分類内の全停止条件の確認は別途必要。

## 199-4D　CIと分岐の実行記録

- `pnpm check:controls` で登録・監査種別と対応表を照合。通常の単体試験がソースから入口・監査・更新台帳を再照合する。既存の未登録一覧を増やさない。
- `pnpm build` の後、PROOD_TEST_DB（sqlite または postgres）を指定して `pnpm test:controls` を実行する。PostgreSQLでは空の試験用DBを指す DATABASE_URL を設定する。専用CIはSQLite・PostgreSQL 18を順に実行する。
- 各登録の試験名、モード、パラメータ、共通処理の各試験の通過を確認する。試験ファイルだけの通過、無関係なパラメータ、未実行を代用しない。主要7ファイルで分岐の実行が記録されなければ失敗とする。
- CIの control-coverage 成果物は各DBの assessment.json と coverage-summary.json を7日保存する。V8の分母は対象試験で読み込んだアプリとパッケージ。未ロードのファイルは含まず、認可だけの分岐率や全製品の分岐率を示さない。

## 199-4E　両DBの照合と判定

両DBで計測後に `node scripts/control-assessment.mjs --paired` を実行する。HEADと登録操作の一致を確認し、DBごとの通過数、スキップ数、分岐、候補の行の実行状況を出力する。未登録があれば incomplete、解消後も needs-review とし、自動で受入済みにはしない。ローカルでは未コミットの変更をHEADで識別できないため、変更後に両方再計測する。

- 分類は431/431。共通処理または個別試験への参照は371件。個別の対応は31/431件、監査台帳は19/323行。残る400件・304行は既存試験の対応確認と不足分の試験追加が必要。共通処理と個別試験には重複がある。
- MCPのサイクル一覧・類似タスク検索とHTTPの複製・テンプレートのプレビューは、許可時の取得と非メンバーへの404を追加確認した。403の集計には含まれない。
- 観測の forbiddenStateCompared は、同じ試験でスナップショット取得から照合成功までに対象の403が1回のみ記録された場合を両DBで照合したもの。照合対象の表や拒否理由の妥当性は個別に確認する。
- 必須監査の各項目、再送、無変更、Worker・CLIの全停止条件は全件確認に至っていない。#199 は未達。以降は業務更新の副作用・再送、定時処理とCLIの停止、読取・購読の開示範囲の順に対応表を埋める。

4Eのローカル実測（成功 / スキップ）。各行は重複するため合算しない。

| 試験 | SQLite | PostgreSQL 18 |
| --- | ---: | ---: |
| 契約試験の全体観測 | 769 / 15 | 780 / 3 |
| 追加4操作を含むMCPファイル再実行 | 3 / 0 | 3 / 0 |
| 専用計測（共通単体試験を含む） | 583 / 3 | 586 / 0 |
| 専用計測のV8分岐 | 8261/14435 (57.22%) | 8303/14424 (57.56%) |

全体観測では両DBで385登録の実行、383登録の成功応答、133登録の成功と403、3登録の403と無変更照合を観測。追加4操作は全体観測開始後に追加したため、別実行の結果を合算していない。独立した単体試験は1,525件成功。
