# #143 第4段階　更新入口の分類と版照合の棚卸し

> 以下の件数と挙動は第4段階終了時点の記録。以降の対応は[受入記録](issue143-acceptance.md)、現在の判定は[更新入口一覧](mutation-inventory.md)を参照。

[調査対象の main](https://github.com/TommyKammy/Prood/tree/28ffdffe545205dda321b3e06abda6e89c375fb5) で、[更新入口一覧](mutation-inventory.md)の210件を分類した。[#143](https://github.com/TommyKammy/Prood/issues/143) の第5段階では **版を省略できる29入口** を優先する。さらに **9入口** は照合範囲、エラー応答、承認内容との対応を個別に確認する。

## 調査範囲と判定方法

HTTP は変更メソッドとパスの組、MCP は readOnlyHint が false のツール名を一件とした。同じ処理を呼ぶ別名やHTTPとMCPの対は別入口として数える。複数の操作を受ける入口は既存データを書き換える経路を優先した。生成・照会だけの5件も照合母数に残した。

登録箇所の識別子検索と、人が読んだ内容を更新するかどうかの判定を分けた。たとえばタスクの移動は共通ハンドラーで版を必須にする。一方、AI設定は入力欄があっても省略できる。再送キー、権限判定用の resourceVersion、サーバーで取得した最新の版だけでは、利用者が読んだ時点との一致を示せない。

| 分類 | 判定 | HTTP | MCP | 判定の意味 |
|---|---|---:|---:|---|
| 既存更新 | 照合 | 54 | 21 | 更新対象の版や同等の前提を照合する実装がある |
| 既存更新 | 条件付 | 4 | 2 | 作成時の初期値または省略と、既存更新時の版を区別 |
| 既存更新 | 任意 | 9 | 1 | 版の指定欄があるが、既存対象でも省略できる経路がある |
| 既存更新 | 未指定 | 18 | 1 | 更新前の内容を識別する入力がない |
| 既存更新 | 部分 | 8 | 1 | 前提の一部や欠落時エラーについて追加判定が必要 |
| 新規・追記 | 追記 | 33 | 12 | 新規作成、複製、投稿、申請提出。既存内容を変更する副作用は別途確認 |
| 状態遷移 | 状態 | 35 | 4 | 対象の存在や現在の状態を条件にする。条件の確認と変更を同一トランザクションで行う必要がある |
| 自動処理 | 再評価 | 2 | 0 | 閲覧・連携イベントを現時点の対象に反映 |
| 更新対象外 | 出力 | 5 | 0 | 結果を返すだけで対象業務データに適用しない |
| 合計 | | 168 | 42 | 210入口 |

これは静的な棚卸しであり、両DBでの受入結果は含まない。特に「状態」「再評価」は版を省略するための条件を記したもの。排他制御や二重実行防止の成立は別途試験する。保守コマンド、ワーカー、内部呼び出しはこの210件に含まれない。

### 同じ処理でも入口で異なる例

セクション名の変更では、[共通処理](../packages/application/src/work/sections-use-cases.ts#L605)は未分類グループに限り初期版0を許す。一方、[MCP update_project_section](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1588) は正の整数のみを受け付ける。どちらも版の省略は拒否するため「照合」に含めた。初期版での操作可否は移行時に区別する。

## 第5段階の修正順

### 1. 削除・復元の5入口

- [定期ジョブ](../packages/application/src/work/schedule-use-cases.ts#L851)の削除はID照合後に deleteById を呼び、削除結果を確認せず成功イベントを作る。[現行試験](../tests/contracts/stage4-24-schedules.test.ts#L889)は版なしの削除を200とする。版付き削除の成否とイベントを同じ処理で確定する。
- [ポートフォリオ削除](../packages/persistence/common/src/repositories/portfolios.ts#L394)は指定時のみ版を削除条件に加える。省略を拒否し、更新直後の削除が失敗することを確認する。
- [プロジェクト項目の削除](../packages/application/src/work/custom-fields-use-cases.ts#L1265)・[復元](../packages/application/src/work/custom-fields-use-cases.ts#L1429)と[共有項目の削除](../packages/application/src/work/custom-fields-use-cases.ts#L2297)は版を現行値で補完する。利用影響の確認と版照合を併用し、未使用項目でも照合する。

### 2. 管理設定・所属の10入口

- [所属管理](../packages/application/src/work/admin-use-cases.ts#L3032)はプロジェクト・ワークスペースのロール変更と除外の4件、プロジェクト所属の作成兼更新1件。所属IDと版を組にして、除外後の再加入を旧要求で変更できないようにする。新規追加が既存ロールの上書きにならないよう区別する。
- [プロジェクト責任者](../packages/application/src/work/admin-use-cases.ts#L2980)と[AI設定](../packages/application/src/work/ai-use-cases.ts#L1222)は任意指定。既存値への expectedRevision・expectedUpdatedAt を必須化し、初期値を区別する。
- [登録方針](../apps/server/src/routes/admin.ts#L202)、[ワークスペース設定](../packages/application/src/work/issue-keys-use-cases.ts#L438)、[開発設定](../packages/application/src/work/issue-keys-use-cases.ts#L905)に表示時の版を加える。関連ジョブの内部版と設定の版は別に扱う。

### 3. タスク・表示順の8入口

- [ステータス変更・削除](../packages/application/src/work/issue-keys-use-cases.ts#L1239)はフィールドID・版の省略を許す。旧フィールドの削除と再作成も検査する。
- [タスクの項目値更新](../packages/application/src/work/custom-fields-use-cases.ts#L1643)は expectedTaskVersion が任意。[MCP set_task_custom_fields](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3060)とHTTPを同時に移行する。
- [タブ順](../packages/application/src/work/ui-preferences-use-cases.ts#L1211)のHTTPと[MCP reorder_project_views](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1089)、[項目順](../packages/application/src/work/custom-fields-use-cases.ts#L1522)、[サイドバー順](../apps/server/src/routes/work.ts#L1363)には順序の版がない。同一ID集合のまま順序だけ変えた場合を試験する。

### 4. 個人設定の6入口

- [ダッシュボード配置](../packages/features/dashboard/server/index.ts#L397)の保存・初期化。保存は[本人とプロジェクトの組で上書き](../packages/persistence/common/src/repositories/tasks.ts#L2170)する。初回、保存済み、初期化後の再作成を分ける。
- [表示設定](../packages/application/src/work/ui-preferences-use-cases.ts#L616)、[プロフィール・不在設定](../apps/server/src/routes/profile.ts#L42)、[通知設定](../apps/server/src/routes/notifications.ts#L74)。複数タブでの編集を想定する。単一の選択を即時反映する操作を例外にする場合は、フォーム全体を上書きする操作から分離して前提を明記する。

## 追加判定が必要な9入口

| 対象 | 件数 | 確認内容 |
|---|---:|---|
| [セクション並べ替え](../packages/application/src/work/sections-use-cases.ts#L773) | 2 | HTTP・MCPで移動元の版はある。前後行が動いた後の旧要求をどう扱うか、第3段階のタスクと照合 |
| [メッセージのタスク化](../packages/application/src/work/project-messages-use-cases.ts#L2130) | 1 | 変換先IDの照合と、変換元本文・返信の版を区別 |
| [個人優先度](../packages/application/src/work/collaboration-use-cases.ts#L3937) | 1 | 旧値一致を条件とする操作で十分か、値が一度変わって戻るケースで判定 |
| [承認回答](../packages/application/src/work/workflow-approval-use-cases.ts#L7635) | 1 | 申請ID、保留状態、回答権限、不変スナップショット、確定時の対象版の関係を操作別に対応付ける。再送キーのみで合格としない |
| [自動化](../packages/application/src/work/automation-use-cases.ts#L1976)・[計画](../packages/application/src/work/planning.ts#L151)・[週次報告](../packages/application/src/work/portfolio-insights.ts#L242)・[投資審査](../packages/application/src/work/investment-workflow.ts#L282) | 4 | 欠落も不一致として競合を返し得る。書き込み操作ごとに入力不足の400と競合の409を区別。参照専用の操作を除く |

## 更新手順と次の受入確認

1. 登録変更時は [操作の前提](../scripts/mutation-policies.json) と [版の判定](../scripts/mutation-review.json) の双方にメソッドとパス、または MCP とツール名を登録する。同じ条件のものだけを一つのグループにまとめる。
2. `node scripts/mutation-inventory.mjs` で一覧を再生成し、`node scripts/mutation-inventory.mjs --check` で照合する。上の集計は調査時点の記録とし、以後の件数は再生成された一覧を参照する。
3. 第6段階では入口単位で、版不足・古い版・正しい版、拒否時のデータと成功監査・イベントの不変、同時操作、作成兼更新、承認後の対象変更をSQLiteとPostgreSQLの試験に対応付ける。共通実装でもHTTPとMCPの入力検証は別に確認する。
