# Phase 32-A1　完了判定の影響範囲と移行前検査

> この文書の「現行」は v66 時点の仕様。v67 への更新時は [Phase 32-A2 の移行手順](phase32-a2-independent-completion.md) を参照する。

基準は PR #136 の `04181cf`。A1 では現行の判定、画面、通知、繰り返し、データを変更しない。A2 で完了を日時だけで判定すると、どのタスクが未完了に戻るかを事前に調べる。

## 実行手順

既存の管理者 CLI に読み取り専用のコマンドを追加した。サーバー、ワーカー、マイグレーションは起動しない。全ワークスペースが対象なので、対象の DB と権限を確認してから実行する。出力は JSON 1行。接続先や認証情報を結果に含めない。

```sh
pnpm build:ts

# SQLite。存在するファイルを明示する
PROOD_DB_DRIVER=sqlite PROOD_SQLITE_PATH="$PWD/prood.sqlite" pnpm -s admin completion-preflight

# PostgreSQL。対象の DATABASE_URL を環境に設定しておく
PROOD_DB_DRIVER=postgres pnpm -s admin completion-preflight

# 終了コード2の場合は上で使った接続先を再指定して明細を取得する（SQLite の例）
PROOD_DB_DRIVER=sqlite PROOD_SQLITE_PATH="$PWD/prood.sqlite" pnpm -s admin completion-preflight --details
```

接続先は通常のサーバーと同じ規則で選ぶ。ドライバー未指定時は `DATABASE_URL` があれば PostgreSQL、それ以外は SQLite。既定の SQLite は作業ディレクトリの `prood.sqlite`。PostgreSQL で専用スキーマを使う場合は `PROOD_PG_SCHEMA` も指定する。明細は接続設定を維持してコマンド末尾に `--details` を付ける。

SQLite はファイルの読み取り専用接続、PostgreSQL は読み取り専用トランザクションを使う。PostgreSQL で行レベルセキュリティが適用される場合は、不完全な集計を避けるため終了コード1で停止する。`SET LOCAL row_security = off` は権限を追加せず、ポリシーの対象となる読み取りをエラーにする。全件を参照できる検査用の接続を使う。

| 終了コード | 意味 | 次の操作 |
| --- | --- | --- |
| 0 | このスナップショットに要確認タスクなし | 接続先・総件数・ルール・集計を別途照合する。空の DB も0件になる |
| 2 | 判定が変わるタスク、または所属・ステータス・完了日時の不整合あり | 同じ DB に対して `--details` で確認し、切り替えを保留する |
| 1 | 引数、接続、権限、スキーマ、読み取りのいずれかで失敗 | 件数ゼロとして扱わず、接続設定と既存スキーマを検証する |

## 結果の見方

| 分類 | 完了日時 | カテゴリー | 現行 | 日時だけで判定 |
| --- | --- | --- | --- | --- |
| `neither` | なし | done 以外・未設定 | 未完了 | 未完了 |
| `timestampOnly` | あり | done 以外・未設定 | 完了 | 完了 |
| `doneOnly` | なし | done | 完了 | **未完了** |
| `both` | あり | done | 完了 | 完了 |

- `totals` は全タスク。上記4分類の合計が `total`、`currentCompleted - timestampCompleted = doneOnly`。表示名が「完了」「Done」かどうかは参照しない。日時の「あり」は現行仕様どおり SQL の非 NULL を指す。不正な日時も件数に含め、別途要確認とする。
- `groups` はワークスペース、実効プロジェクト、削除状態ごとの同じ集計。`subtasks` は親IDが設定された行の内数。プロジェクトを直接持つ行を起点に、同じワークスペースで所属を継承する子だけをたどる。別プロジェクトを明示する子はそのプロジェクトに計上する。リンク先への配置による二重計上はない。
- `deleted: true` は自身、所属を継承する経路上の祖先、実効プロジェクトのいずれかが論理削除済み。復元後の変化を検出するため総数に含める。アーカイブは削除に含めない。これは画面の権限別表示件数ではない。
- `reviewRequired` は要確認行の実数。詳細を指定した場合だけ `review` に対象の識別子、バージョン、分類、削除状態、サブタスクかどうか、理由を出す。タイトル、本文、担当者、日時は出力しない。出力にも内部 ID が含まれるため、公開ログに貼らない。

| 理由（上から優先） | 確認すること |
| --- | --- |
| `unresolvedProject` | 参照切れ、循環、ワークスペースの不一致、アプリの探索上限超過。プロジェクトIDは null。見落とさないよう総数にも含む |
| `invalidStatus` | ステータスが見つからない、または所属が一致しない。集計は現行 SQL の ID 結合に従うため、画面との照合前に参照を確認する |
| `invalidCompletedAt` | 空文字、存在しない日付、タイムゾーンの欠落など、[日時の検証条件](../packages/domain/src/task-filter.ts#L99) に合わない。元の完了時刻を確認する |
| `missingCompletedAt` | カテゴリーだけで完了している。日時の根拠が必要 |

同じ行が複数の条件に該当しても理由は1つ。`source` は理由と独立して記録する。集計と詳細は1回のコマンド内で同一の SELECT から作る。別実行間の書き込みは反映される。

## 依存箇所と A2 の変更境界

表中のアプリケーション層は `packages/application/src/work/`、リポジトリは `packages/persistence/common/src/repositories/` が起点。行番号は調査時点の目印。

| 領域 | 現在の実装 | A2 で照合すること |
| --- | --- | --- |
| 判定と絞り込み | [ドメイン](../packages/domain/src/task-filter.ts#L197) の `isTaskCompleted` と `matchesTaskFilter`、[SQL](../packages/persistence/common/src/task-filter.ts#L114) の completed・incomplete、同ファイルの `buildTaskCompletionCaseSql` | 3つの SQL 条件とドメインを同時に変更。未設定・削除済み・サブタスクを含む ID 集合を照合 |
| 一覧・横断集計 | リポジトリ `tasks.ts` の配置表示と集計、`portfolios.ts` の件数・負荷、`dev-flow.ts` のサイクル集計と未完了抽出 | 共通 CASE と個別の SQL を両方確認。複数配置による二重計上を防ぐ |
| タスク編集 | [tasks-use-cases.ts](../packages/application/src/work/tasks-use-cases.ts#L2764) の完了通知、同ファイル2897付近の次回生成、`bulk-tasks-use-cases.ts` の再開時ステータス変更・前後判定 | 未完了→完了でのみ副作用を発生。ステータスだけの更新では通常の変更通知を維持。再開で工程を変えない |
| 繰り返し | `recurrence-use-cases.ts` の `complete:<taskId>` による重複防止と次回の初期工程 | 次回生成の呼び出し条件と生成先の初期値を分ける。再送・取り消し・再完了で重複させない |
| 作業開始 | [task-start.ts](../packages/domain/src/task-start.ts#L89) は両条件で再開を要求。`task-start-use-case.ts` の遷移通知は日時のみ | ○ の再開と「作業開始」を分ける。明示的な開始時の割り当てや工程指定を維持 |
| 自動化・承認 | `automation-use-cases.ts` の done 遷移検出と通知・繰り返し、`workflow-approval-use-cases.ts` のプロジェクトロック・反映・次回生成、`packages/domain/src/automation-visual.ts` のステータス設定アクション | 既存ルールごとに工程変更と明示的な完了の意図を確認。承認中の制約、実行順、冪等性を維持 |
| 開発連携 | [dev-flow-use-cases.ts](../packages/application/src/work/dev-flow-use-cases.ts#L1538) のトリアージと同ファイル2880付近の Webhook が日時を設定・解除。サイクルの持ち越しも両条件を参照 | 判定関数を変更しても日時の更新は残る。設定された完了操作と工程変更を明示的に分ける |
| リマインダー | `notification-use-cases.ts`、`schedule-use-cases.ts`、`task-followers-use-cases.ts`、リポジトリ `automation.ts` と `collaboration.ts` の期限対象抽出 | 候補抽出と送信直前の再検査を同時に変更。完了・再開後の重複配信を確認 |
| 検索・計画・依存関係 | `search-use-cases.ts`、`overview-use-cases.ts`、`dependencies-use-cases.ts`、`planning.ts`、`investment-workflow.ts` | 完了フィルター、ブロッカー、進捗、投資集計を同じタスク集合で照合 |
| マイタスクと週次実績 | `collaboration-use-cases.ts` の4025付近は両条件、4181付近の今週完了は日時のみ。`packages/features/workbench/browser/{my-tasks,planner}.ts` も確認 | 日時補完による週別増分は別集計。ワークスペースのタイムゾーン、再開、リンク先の重複に注意 |
| Web の完了操作 | [task-completion.ts](../apps/web/src/task-completion.ts#L24)、`task-pane/{properties-form,header-actions}.ts`、`my-tasks.ts` は再開時の工程を選ぶ。`completion-feedback.ts` の Undo は工程も復元しうる | ○ は日時だけを変更。緑のチェック、Undo、キーボードのフォーカス、失敗時の下書きと競合検出を維持 |
| 詳細・ボード・日程 | `task-pane/{quick-fields,related-summary,subtasks-section}.ts`、`task-pane.ts`、`task-list.ts`、`task-board.ts`、`packages/features/timeline/browser/index.ts` のレールとバー | done 候補の除外、期限超過、親子、ボードの完了列、日程上の表示を確認。バーのクラスには既に日時だけを見る箇所がある |
| 工程の設定・複製 | `projects-use-cases.ts`、`issue-keys-use-cases.ts`、`templates-use-cases.ts`、`recurrence-use-cases.ts` | カテゴリーを工程の初期値や代替値の選定にも使う。A1・A2 で一括削除せず、32-B でフィールドへの対応を決める |

## 切り替え前の判断

1. 対象 DB ごとにバックアップと復元手順を確認する。検査結果を保管し、対象数とプロジェクト別件数を確認する。検査自体にデータ更新機能はない。
2. 所属の不整合を先に扱う。日時がない場合は、監査履歴などで現在の完了に至った最後の遷移を裏付ける。通常更新時の [outbox 記録](../packages/application/src/work/tasks-use-cases.ts#L2665) は前後のステータスを持つが、作成時から done、プロジェクト移動、定義変更、履歴欠落では確定できないことがある。履歴の時刻やステータス名だけで推定せず、根拠がなければ管理者確認とする。
3. A2 の補完処理ではタスクのバージョン、所属、ステータス定義、削除状態と完了日時を再照合する。更新日時・移行日で代用しない。通常の完了 API による一括補完は通知や次回生成を伴うため避ける。
4. 古い書き込み経路を止めた状態で再検査し、補完前後の完了 ID 集合、週次集計の差、繰り返し生成と通知の件数を確認する。解消前に旧判定を止めない。終了コード0だけではルールの移行や旧クライアントへの対処は保証されない。

## 回帰テスト

```sh
pnpm build
pnpm typecheck
pnpm check:boundaries
pnpm test:unit
PROOD_TEST_DB=sqlite pnpm exec vitest run --project db-contracts phase32a1-completion-preflight stage2-15a-task-filters
PROOD_TEST_DB=sqlite pnpm exec playwright test phase10.spec phase11.spec
```

PostgreSQL では空のテスト専用 DB を `DATABASE_URL` に指定して `PROOD_TEST_DB=postgres` で再実行する。検査コマンドと異なりテストはデータを作成・削除する。

- [DB 契約](../tests/contracts/phase32a1-completion-preflight.test.ts) は初期化の禁止、4分類、現行 SQL・ドメインの一致、再実行、削除済み・継承上限・循環・不正な参照・不正な完了日時、PostgreSQL の行レベルセキュリティ適用時の停止を検証する。
- [実ブラウザ](../tests/e2e/phase10.spec.ts) は完了一覧と検査明細を照合し、再読み込み後も旧判定、詳細の完了表示、日時、バージョンが維持されることを確かめる。`phase11.spec.ts` は週次集計の回帰を検出する。
- A2 では通常の完了判定の期待値を変更しつつ、移行前検査が旧判定を再現するテストを独立して残す。`atomic-start-task`、`phase28a-followers-inbox`、`stage45-29b-bulk-tasks`、`stage5a-36-recurrence-csv`、`stage5b-40-dev-flow` にある旧仕様の期待値も個別に確認する。
