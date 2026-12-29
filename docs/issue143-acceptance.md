# #143 更新前の版と状態の照合（C-06d）

[Issue #143](https://github.com/TommyKammy/Prood/issues/143) は部分受入。第4段階の基準は [main 28ffdffe](https://github.com/TommyKammy/Prood/commit/28ffdffe545205dda321b3e06abda6e89c375fb5)。[更新入口一覧](mutation-inventory.md) の HTTP 168件・MCP 42件は登録箇所の分類であり、全件の動作確認を意味しない。

## 第1段階の対象と移行

以下は人やAIが表示内容をもとに操作するため、すべて版を必須とする。現行のタスク詳細は既に表示時の版を送信している。版を省略していた外部クライアントは更新が必要。

| 入口 | 版の取得元と渡し方 | 追加の前提 |
| --- | --- | --- |
| DELETE /api/v1/tasks/:taskRef | 対象の task.version をクエリの expectedVersion に指定 | 配下も含めて削除権限を確認し、ロック中に指定タスクの版を照合。子孫それぞれの表示時の版までは照合しない |
| DELETE /api/v1/tasks/:taskRef/comments/:commentId | comment.version を JSON 本文の expectedVersion に指定 | 本人または管理者。削除済みは404 |
| MCP delete_task_comment | list_task_comments で取得した対象コメントの version を expectedVersion に指定 | ツール一覧を再取得する。版不足はツール実行前に入力エラー |
| POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel | approval.version を JSON 本文の expectedVersion に指定 | 通常承認かつ保留中。取消済みや決定済みは409 |

有効な更新対象に対する版不足は HTTP 400、版不一致は HTTP 409（VERSION_CONFLICT）。競合時には内容を読み直し、変更を確認してから操作する。新版だけを取得して自動再送すると、利用者が見ていない内容に対して削除や取消を実行してしまう。

## 第1段階の検証範囲

[共通の契約試験](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)で、各入口の版不足・不一致による拒否前後の対象と成功イベントを比較し、正しい版での成功も確認する。タスク削除と承認取消は同じ版で同時に2要求を送り、成功と対象の成功イベントが各1件であることを確認する。[子孫の削除権限](../tests/contracts/stage5b-37-accesskit.test.ts)の拒否が版不足より先に返ることも確認する。

タスク詳細の削除確認は、確認を開始した時点の版に紐づける。競合時には確認を解除し、最新の内容を読み込んでから改めて確認する。[Chromiumの画面試験](../tests/e2e/phase31-task-pane-overlay.spec.ts)は409応答を模擬し、送信した版、競合表示、再読み込み、再確認までの二重送信防止を検査する。実際の競合応答とデータの不変性は上記の契約試験で確認する。

ローカルでの検証結果は次のとおり。全入口の試験件数ではなく、今回変更した試験と関連する回帰試験の合計を示す。

| 試験 | SQLite | PostgreSQL 18 |
| --- | --- | --- |
| 契約試験24ファイル | 245件成功・PostgreSQL専用1件対象外 | 246件成功 |
| Chromium E2E 7ファイル | 15件成功 | 15件成功 |

単体試験1,008件、ビルド、型検査、依存境界、直接書き込み検査、更新入口一覧とMCP公開資料の整合性検査も成功。

## 第2段階

[main d1b5c66](https://github.com/TommyKammy/Prood/commit/d1b5c66effc6a78d0e5968cfc5dd064517e1307c) に対する [CI 25件](https://github.com/TommyKammy/Prood/actions/runs/52240093452)と[依存関係の検査2件](https://github.com/TommyKammy/Prood/actions/runs/52240093433)はすべて成功。削除4入口に加え、同じ設定の保存にも更新通知が届く前の競合があるため、更新2入口を併せて変更した。

| 入口 | 削除の前提 |
| --- | --- |
| DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId | URLの依存関係IDと、JSON本文の expectedVersion（taskRef のタスク版） |
| MCP delete_task_dependency | get_task と list_task_dependencies で確認したタスクの版と依存関係IDを expectedVersion、dependencyId に指定 |
| DELETE /api/v1/tasks/:taskId/recurrence | GETで取得した recurrence.id と recurrence.version をJSON本文の expectedRecurrenceId、expectedVersion に指定 |
| MCP delete_task_recurrence | get_task_recurrence で取得した同じ2項目をツール引数に指定 |

繰り返し設定の **更新** も PUT /api/v1/tasks/:taskId/recurrence と MCP upsert_task_recurrence の両方で、削除時と同じ expectedRecurrenceId と expectedVersion が必要になる。旧クライアントは版だけでは更新できない。新規作成時は両方を省略する。作成し直した設定が旧設定と同じ版でも、旧IDでの更新・削除は409となり、新しい設定を維持する。

HTTPクライアントはDELETE本文を送信し、MCPクライアントはツール一覧を再取得する。版不足は入力エラー、版不一致は VERSION_CONFLICT。競合後は最新の内容を確認するまで再実行しない。

- [依存関係](../tests/contracts/stage3-19-timeline-dependencies.test.ts)は関係自体に編集用の版がなく、張り直しでIDが変わる。両端の権限を確認し、操作元タスクの版と関係IDを照合する。相手側のタスク版は照合しない。同じ再送キーと同じ版での成功済み要求は元の結果を返す。版を変更した再送や旧形式の保存済みキーとの不一致は409となる。
- [繰り返し設定](../tests/contracts/stage5a-36-recurrence-csv.test.ts)はタスクと設定を同一トランザクションでロックし、同じ版の別設定も拒否する。設定が既にない場合は正しい形式の要求に deleted=false を返し、成功イベントは増やさない。
- [タスク詳細](../tests/e2e/stage5a-36-recurrence-csv.spec.ts)で下書き編集中に設定の変更が届いた場合、保存・削除を止めて下書きを保持する。破棄すると最新の設定が表示される。[タイムライン](../tests/e2e/stage3-19-timeline-calendar.spec.ts)では選択した線だけを削除し、再読み込み後の依存関係も確認する。

第2段階のローカル検証では単体試験1,008件が成功。契約試験9ファイルで SQLite 65件成功・PostgreSQL専用1件対象外、PostgreSQL 18 は66件成功。Chromium E2E は3ファイルで両DB各13件成功。ビルド、型、依存境界、直接書き込み、更新入口一覧とMCP公開資料の整合性も確認した。

## 第3段階　一括編集とタスク並べ替え

### HTTPクライアントの移行

| POST 入口 | 画面で確認した値から送る前提 |
| --- | --- |
| /api/v1/projects/:projectId/tasks/bulk | complete・reopen・setSection・setStatus・setAssignee・delete は本文直下の expectedVersions に taskIds 全件のIDと版の対応を指定する。shiftSchedule は既存の scheduleShift.expectedVersions を使う |
| /api/v1/tasks/:taskRef/reorder | 移動元の expectedVersion と expectedUpdatedAt が必須。beforeTaskId、afterTaskId を指定した側にはそれぞれ expectedBefore、expectedAfter として該当行の version、updatedAt、sortOrder を渡す。空セクションへの移動では前後の指定を省略できる |

旧形式の前提不足や不正な版は400。照合対象の版が古ければ409 VERSION_CONFLICT。再取得した内容を利用者が確認してから新しい要求を送る。画面は更新後に再読み込みする。MCP にこの二つの操作は公開していない。

### 一括操作の境界

- [一括編集](../packages/application/src/work/bulk-tasks-use-cases.ts)では対象行をロックし、変更のない行も含め全件を照合する。一件でも版が違えば同一要求の全件を適用しない。親に伴って変更・削除される子孫は明示された対象に含まれない限り個別に版照合しない。
- [一覧](../tests/unit/stage45-31-list-board-sections.test.ts)で100件を超えて分割する場合、原子性の単位は各リクエスト。前のバッチで削除済みの子孫を後続の対象と版一覧から外す。
- [契約試験](../tests/contracts/stage45-29b-bulk-tasks.test.ts)で全7操作について一件だけ古い場合の全件維持と成功イベントなしを検査する。同じキー・同じ内容の同時再送は先行処理の結果を返す。版を変えた要求でのキー再利用は拒否する。

### 並べ替えと同時操作

[並べ替え](../packages/application/src/work/tasks-use-cases.ts)は移動元と指定された前後の行をロックする。並べ替えだけでは内容の版が進まないため、更新日時と前後の並び順も確認する。フィルター表示を許すため、前後に指定されていない行の挿入や移動まで検出する全体の版は設けていない。ボードで状態変更後に並べ替える場合は別要求なので、後者が競合しても確定済みの状態変更は残る。

- [並べ替え契約試験](../tests/contracts/stage2-v11-contracts.test.ts)で前後の移動、一行への同時操作、相互参照と再配番を検査する。
- [複合操作](../tests/contracts/stage45-hardening-a.test.ts)で親のセクション移動と子・隣接行の一括完了が同時の場合は片方だけ成功する。
- [一覧の画面試験](../tests/e2e/stage45-30-31-shell-list-board.spec.ts)で連続ドラッグと別タブからの競合、再読込後の順序を検査する。

## 第4段階　更新入口の分類

[210入口の判定と修正順](issue143-entry-review.md)を記録した。版指定が任意の10件と、表示時の版を受け取らない19件を優先し、部分的な照合やエラー応答の9件は操作別に確認する。HTTPとMCPは別々に数えている。

## 第5段階 ①　削除・復元の5入口

対象を表示した時点の正の安全な整数を `expectedVersion` に指定する。削除のクエリは10進数字で一度だけ指定する。プロジェクト項目の削除は従来のJSON本文も利用できるが、クエリと併用しない。復元では削除後の版をJSON本文で渡す。

| 操作 | 照合する版と確認内容 | 契約試験 |
|---|---|---|
| 定期ジョブ削除 | ジョブ版。DELETEの条件に含め、同じ版の同時削除で成功イベントは1件 | [定期ジョブ](../tests/contracts/stage4-24-schedules.test.ts) |
| ポートフォリオ削除 | ポートフォリオ版。名称変更前の版を拒否し、保持条件も維持 | [ポートフォリオ](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| プロジェクト項目削除・復元 | 項目定義の版。未使用でも必須。利用影響の確認と復元時の名称重複検査を維持 | [カスタムフィールド](../tests/contracts/stage5b-38-custom-fields.test.ts) |
| 共有項目削除 | 共有定義の版。プロジェクトとのリンクを解除する前に照合 | [共有項目](../tests/contracts/phase25-custom-fields-cross-view.test.ts) |

操作可能な対象で版が不足・不正なら400 VALIDATION_ERROR、版が異なれば409 VERSION_CONFLICT。成功イベントを記録しない。競合時は再表示して変更内容を確認し、操作をやり直す。新しい版だけを取得して自動再送しない。

[更新入口一覧](mutation-inventory.md)で照合は80件。優先対象の残りは管理設定・所属10件、タスク・表示順8件、個人設定6件の計24件。部分照合の9件も個別に確認する。

## 第5段階 ②〜⑤　移行と判定

各操作は利用者が確認した内容と対になる版を渡す。競合時には新しい内容を表示し、確認するまで再送しない。新規保存時は null を推奨し、既存値の版の省略は拒否する。従来のクライアントはサーバーと併せて更新し、MCPはツール一覧を再取得する。

| 操作 | 渡す値と判定 |
|---|---|
| ② 所属管理 | 一覧の membershipVersion を PATCH 本文・DELETE クエリの expectedMembershipVersion に指定。所属IDと更新日時を含む。プロジェクトへの POST は新規追加のみ |
| 登録方針、ワークスペース、開発設定、AI設定、責任者 | 表示時の updatedAt を expectedUpdatedAt に指定。AI設定は新規のみ省略または null 可。責任者は leadRevision を expectedRevision に指定 |
| ③ ステータス、タスク項目 | expectedFieldId と expectedFieldVersion、タスクの項目値は expectedTaskVersion。ステータス連動でもタスク版を引き継ぐ |
| タブ・項目・サイドバー | expectedOrder に操作前のID配列を表示順に指定。サイドバーは対象範囲の表示可能なプロジェクトのみ。並びが同じ状態に戻れば操作可能 |
| ④ 個人設定 | expectedUpdatedAt を本文で指定。表示・通知・ダッシュボードの初回は null。配置の初期化はDELETE本文に版を渡し、初期化後の版も保存する。プロフィールと不在設定は共通の本人版 |
| ⑤ セクション移動 | expectedVersion に加え、指定した前後行に expectedBeforeVersion・expectedAfterVersion を渡す。未保存のセクションなし行は0 |
| メッセージのタスク化 | expectedVersion に変換元の本文または返信の版を指定。確定済みの同じ要求は権限確認後に再生。新規変換では版と既存変換先を更新条件に含める |
| 自動化、計画、週次報告、投資審査 | revision、計画の項目使用時は fieldVersion、審査はさらに version。権限確認のみの check_grants と、参照切れの管理者取下げは個別条件を維持 |

個人優先度は本人の単一値で履歴に依存しない。所属をロックして expectedPriority と比較し、同じ値に戻った後の変更を許す。同値の再送は書き込まない。[優先度の試験](../tests/e2e/phase3-my-tasks.spec.ts)で同時更新と値の往復を扱う。

承認回答は申請IDに対する状態遷移。保留状態・回答権限と操作の対象内容を照合し、再送キーだけでは許可しない。[期限変更](../tests/contracts/c1-p1b-approval-ui-api.test.ts)では内容版と変更前の期限、[一括変更](../tests/contracts/i1b-change-set-u02.test.ts)では各対象の内容版と変更対象の旧値を検査する。対象変更時は古い承認による適用を拒否する。

[更新入口一覧](mutation-inventory.md)では優先29件と追加9件を再判定した。静的判定は全入口の動作保証を意味しない。

## 第6段階 ①　両DBの実行記録と直接試験

[入口別の実行記録](mutation-evidence.md)は [更新入口一覧](mutation-inventory.md) のキーを使い、SQLite と PostgreSQL の契約テストがどの入口を通ったかを記録する。第5段階直後の計測では、両DBで呼出を確認したのは193件、成功を確認したのは189件だった。下記5入口を追加後、両DBで呼出198件、成功194件となった。この時点では12件が未観測、4件が403のみだった。

### 今回追加した直接試験

| 入口 | 検証した内容 |
| --- | --- |
| [ワークスペース指定のタスク更新・移動・並べ替え](../tests/contracts/stage2-v11-contracts.test.ts) | `guards workspace task aliases` で各入口の版省略400、古い版409と VERSION_CONFLICT、拒否直後の tasks 全行と成功した outbox イベントIDの不変、正しい版での成功を確認する。 |
| [同じタスクの開始](../tests/contracts/stage2-v11-contracts.test.ts) | 同じ開始要求を2件並行で送り、両方が同一の更新後版を返し、changed が一方だけ true になることを確認する。 |
| [個人優先度](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `compares personal priority` で旧値省略400、未設定から異なる値への同時変更の一方だけ成功、古い旧値409、拒否時の取得値と成功イベントIDの不変を確認する。 |

### 再計測

1. 使い捨ての PostgreSQL テストDBに接続する DATABASE_URL を設定し、リポジトリ直下で `pnpm build` を実行する。多数のスキーマを並行作成するため、ローカル計測では PostgreSQL 18 の max_locks_per_transaction を512に設定した。
2. `node scripts/mutation-evidence.mjs` を実行する。専用の Vitest 設定でビルド済みの HTTP と MCP の登録処理と、契約試験の共通比較処理に計測を追加する。本番ファイルは書き換えない。両DBで契約テストが通過した後に表を更新する。
3. 表の差分と、標準出力に示された一時ディレクトリの JSONL を確認する。呼出行は入口、結果、ファイル、テスト名の順。比較行は guard:start（基準取得済み）または guard:verified（比較成功）、比較ID、ファイル、テスト名の順。テスト名がない呼出は除外する。テスト中の準備操作を含むため、成功の記録だけで期待値の検証済みとは判断しない。
4. `pnpm exec vitest run --project unit mutation-inventory mutation-evidence` で台帳との一致、両DBの成功・拒否・DB比較の記録とリンク先を確認する。通常の単体テストは計測を再実行しない。入口・契約試験の変更時は再計測する。

### 判定の限界

- MCP の入力スキーマがツール実行前に拒否した要求や、HTTP の共通ミドルウェアで止まった要求は個別入口に計上されない。例えば update_task の版省略試験は [既存の契約テスト](../tests/contracts/stage2-v11-contracts.test.ts) で確認できる。400・409の観測だけで版不足・版競合とは断定しない。

## 第6段階 ②　未観測12件・権限拒否のみ4件の補完

再計測で HTTP 168件・MCP 42件の全210入口について両DBで成功を観測した。照合・条件付119件のうち、成功・400・409をすべて観測した入口は48件から54件に増えた。入力スキーマで先に拒否される場合もあるため、残り65件は個別に試験内容を確認する。

| 試験 | 入口数 | 直接確認する操作 |
| --- | ---: | --- |
| [プロジェクト管理とタスク](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 6 | リード変更、共有フィールド削除、本人のフォロー切替、他ユーザーの追加・除外、他者の反応を残したタスクリアクション削除 |
| [プロジェクトメッセージ](../tests/contracts/phase30b-project-messages.test.ts) | 4 | メッセージと返信のリアクション削除、返信作成者による編集・削除 |
| [開発フロー](../tests/contracts/stage5b-40-dev-flow.test.ts) | 6 | MCPのサイクル作成・完了とトリアージ決定、HTTPのサイクル編集・GitHub Webhook削除・類似タスク検索 |

既存の権限拒否試験を維持し、HTTPでのリード変更・共有フィールド削除・返信編集と削除・サイクル編集・Webhook削除では前提の省略と不一致も検証する。MCPのサイクル完了とトリアージ決定は版不一致で409と VERSION_CONFLICT を確認する。類似タスク検索では非公開タスクと除外指定したタスクが結果に含まれず、tasks の全行と成功した outbox イベントIDが変化しないことを確認する。

## 第6段階 ③　版不足・版不一致・正常更新

対象65入口の試験を補完し、SQLite・PostgreSQL 18 ともに照合・条件付119入口すべてで成功と409を観測した。成功・400・409の3結果を観測した入口は54件から94件に増えた。残る25件はSDKが実行前に拒否する24件と新規追加専用の1件。

正常更新は対象が存在し、操作権限を持つ利用者で確認する。版の不一致には、更新前に取得した版のほか、初期版しかない対象に対する形式上有効な別の版も使う。後者は並行編集を再現する試験とは区別する。

| 対象 | 件数 | 版不足と競合の判定 |
| --- | ---: | --- |
| HTTP の更新・復元・削除等 | 38 | JSON またはクエリの前提不足は400、値の不一致は409。ステータスはフィールドIDと版、並べ替えは表示時の順序、設定は更新日時など、[台帳](mutation-inventory.md)の条件を使う。 |
| [プロジェクトへのメンバー追加](../tests/contracts/stage2-12b-admin-members.test.ts) | 1 | POST は未所属が前提。版を受け取らない。初回201、再追加409と所属版の不変を検証。役割変更と除外は所属版を検査する。 |
| MCP の必須引数 | 24 | SDK の入力エラーと不足したキーを確認する。実行前の拒否はアプリ内の400に計上しない。版・順序の不一致はアプリの409で確認する。 |
| [繰り返し設定](../tests/contracts/stage5a-36-recurrence-csv.test.ts)・[個人キャパシティ](../tests/contracts/stage5b-39-portfolios-capacity.test.ts)の MCP 作成兼更新 | 2 | 新規と既存の判断には保存状態が必要。既存への更新で前提が不足するとアプリが400、値の不一致は409を返す。 |

### MCP の入力エラーを確認する試験

[入口別の実行記録](mutation-evidence.md)は結果ごとに代表ファイルを1件表示する。実行前の拒否は次の契約テストで確認する。

| 対象 | テスト |
| --- | --- |
| タスク更新、完了、移動、承認決定、コメント更新・削除 | [タスク更新](../tests/contracts/stage2-v11-contracts.test.ts)、[共同作業](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| 依存関係作成・削除、繰り返し削除 | [依存関係](../tests/contracts/stage3-19-timeline-dependencies.test.ts)、[繰り返し](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| ノート更新・削除・履歴復元 | [ノート](../tests/contracts/stage3-hardening.test.ts) |
| プロジェクト更新、セクションとビューの更新・削除・並べ替え | [プロジェクト](../tests/contracts/stage5a-34-project-lifecycle.test.ts)、[セクション](../tests/contracts/stage45-28-project-sections.test.ts)、[ビュー](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |
| フィールド定義更新・タスクのフィールド値設定、ポートフォリオ構成変更 | [カスタムフィールド](../tests/contracts/stage5b-38-custom-fields.test.ts)、[ポートフォリオ](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) |
| サイクル完了、トリアージ決定 | [開発フロー](../tests/contracts/stage5b-40-dev-flow.test.ts) |

### クライアントへの影響

プロジェクトとワークスペースのカスタムフィールド定義の更新で版が一致しない場合、409のエラーコードを `CONFLICT` から `VERSION_CONFLICT` に変更した。現在の版は引き続き `currentVersion` で返す。名前重複は従来どおり `CONFLICT`。外部クライアントは版競合時に最新の内容を再表示して確認を求める。

## 第6-4段階（初回） 拒否前後のDB比較

照合・条件付119入口のうち52入口（HTTP 26/93、MCP 26/26）に[共通の比較処理](../tests/contracts/rejected-write.ts)を適用した。件数は入口単位で、試験数や拒否パターン数とは異なる。第6-3段階の応答確認に加え、版指定の不足や版不一致を拒否した前後で次の差分がないことを調べる。

- 各試験が指定した対象表と関連表。件数と全行の内容を比較し、同じIDの上書きも検出する。失敗ログに本文を出さないよう行を並べ替えてハッシュ化する。
- 成功監査とそれに紐づく業務データ。拒否自体の監査は許容する。
- リアルタイムイベント、活動履歴、タイムライン、受信箱、メール通知、自動化配信、冪等性記録。

正常なタスク編集でタスク・成功監査・リアルタイムイベントの差分を検出できることも試験する。比較は他の書き込みがない独立した試験DBを前提とし、外部配信先や添付ファイル本体は対象外。

| 操作 | HTTP | MCP | 契約試験 |
| --- | ---: | ---: | --- |
| タスク編集・移動・並べ替え（ワークスペース指定を含む）と MCP 編集 | 6 | 1 | [stage2-v11-contracts](../tests/contracts/stage2-v11-contracts.test.ts) |
| タスク削除、コメント編集・削除、承認決定・取消、MCP 完了・移動・コメント編集・削除・承認決定 | 5 | 5 | [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| 依存関係の追加・解除 | 2 | 2 | [stage3-19-timeline-dependencies](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| ノート編集・削除・版復元 | 3 | 3 | [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts)、[stage3-hardening](../tests/contracts/stage3-hardening.test.ts) |
| プロジェクト編集・アーカイブ・復元・削除と MCP 編集 | 4 | 1 | [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) |
| タスク所属変更、添付削除・復元 | 3 | 0 | [phase30a-project-files](../tests/contracts/phase30a-project-files.test.ts) |
| 一括更新（操作種別によらず1入口） | 1 | 0 | [stage45-29b-bulk-tasks](../tests/contracts/stage45-29b-bulk-tasks.test.ts) |
| 繰り返し設定の更新・削除 | 2 | 2 | [stage5a-36-recurrence-csv](../tests/contracts/stage5a-36-recurrence-csv.test.ts) |
| ビューとセクションの編集・削除・並べ替え | 0 | 6 | [stage3-21-preferences-view-tabs](../tests/contracts/stage3-21-preferences-view-tabs.test.ts)、[stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) |
| フィールド定義・値、ポートフォリオ構成・個人の稼働可能時間、サイクル完了・トリアージ決定 | 0 | 6 | [stage5b-38-custom-fields](../tests/contracts/stage5b-38-custom-fields.test.ts)、[stage5b-39-portfolios-capacity](../tests/contracts/stage5b-39-portfolios-capacity.test.ts)、[stage5b-40-dev-flow](../tests/contracts/stage5b-40-dev-flow.test.ts) |

## 第6-4-2段階 HTTPの追加検証

版・更新日時・並び順・レイアウトのリビジョンの指定漏れと不一致について、400・409を確認した直後に同じDB比較を行う。次の18入口を追加し、累計はHTTP 44/93、MCP 26/26、合計70/119入口。

| 操作 | HTTP | 比較する対象と試験 |
| --- | ---: | --- |
| メッセージ編集・削除・ピン留め・タスク変換、返信編集・削除 | 6 | [投稿、返信、リアクション、添付、変換先タスクと関連表](../tests/contracts/phase30b-project-messages.test.ts) |
| タスク・プロジェクトのテンプレート編集・削除 | 4 | [テンプレート本体、プロジェクトテンプレートの版履歴](../tests/contracts/stage5a-35-templates.test.ts) |
| セクション編集・並べ替え・削除 | 3 | [セクション、所属タスクと関連表](../tests/contracts/stage45-28-project-sections.test.ts) |
| 個人設定、ビュー編集・並べ替え・削除・レイアウト保存 | 5 | [利用者のUI設定、ビューとタブ設定](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) |

## 第6-4-3段階 承認回答・メンバー管理・登録ポリシー

HTTP 8入口を追加し、累計はHTTP 52/93、MCP 26/26、合計78/119入口。正常な変更を挟む場合は比較の基準を取り直し、拒否されたリクエストごとに対象表と共通の副作用を比較する。

| 操作 | HTTP | 拒否条件と比較対象 |
| --- | ---: | --- |
| 承認回答 | 1 | [申請後の期限変更、本人・代理回答後の再回答](../tests/contracts/c1-p1b-approval-ui-api.test.ts)で409、[ヘッダーと本文の冪等性キー不一致](../tests/contracts/i1a-u01-due-change-http.test.ts)で400。タスク、申請・回答、委任・再割当、ワークフロー配信とコマンド結果を比較する。 |
| ワークスペース・プロジェクトのメンバー変更 | 5 | [両階層の役割変更・除外](../tests/contracts/stage2-12b-admin-members.test.ts)で所属版の欠落と旧版を検査する。プロジェクトへの追加は新規専用なので、既存メンバーの重複追加を409で拒否し、所属・招待・計画が変化しないことを確認する。 |
| プロジェクトリード変更 | 1 | [リビジョンの欠落・不一致](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)でリードの保存先であるプロジェクト計画とプロジェクト、所属を比較する。 |
| 登録ポリシー変更 | 1 | [更新日時の欠落・不一致](../tests/contracts/stage2-12b-admin-members.test.ts)でインスタンス設定を比較する。 |

## 第6-4-4段階 カスタムフィールド・ステータス・開発設定

HTTP 16入口を追加し、累計はHTTP 68/93、MCP 26/26、合計94/119入口。版、並び順、更新日時などの前提が欠けた場合（400）と一致しない場合（409）に、各リクエストの前後で共通の副作用と次のデータを比較する。

| 操作 | HTTP | 比較対象と試験 |
| --- | ---: | --- |
| ワークスペースのフィールド編集・削除 | 2 | [共有フィールド、プロジェクト側の定義、タスクの値、ビュー](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) |
| プロジェクトのフィールド編集・削除・復元・並べ替え、タスクの値設定 | 5 | [定義、並び順、選択肢、タスクの値、ビュー](../tests/contracts/stage5b-38-custom-fields.test.ts)。削除時はクエリと本文に異なる版を指定した場合も確認する。 |
| ステータス編集・削除、開発設定変更 | 3 | [ステータスとフィールド、タスク、課題キーの名前空間](../tests/contracts/atomic-start-task.test.ts)。ステータスはフィールドIDと版について、一方だけの欠落と一方だけの不一致もそれぞれ確認する。 |
| サイクル編集・完了・削除、トリアージ決定 | 4 | [サイクル、セクション、タスクと所属、課題キーのカウンター](../tests/contracts/stage5b-40-dev-flow.test.ts) |
| 既存GitHub Webhookの変更・削除 | 2 | [設定、配信履歴、タスクとのリンク](../tests/contracts/stage5b-40-dev-flow.test.ts) |

## 第6-4-5段階 ポートフォリオ・投資計画

[ポートフォリオ・稼働可能時間の契約試験](../tests/contracts/stage5b-39-portfolios-capacity.test.ts)でHTTP 11入口を追加し、累計はHTTP 79/93、MCP 26/26、合計105/119入口。前提の指定漏れ（400）と版の不一致（409）で、対象表と共通の副作用を比較する。

| 操作 | HTTP | 拒否時の確認 |
| --- | ---: | --- |
| ポートフォリオ編集・削除、所属プロジェクトの置換、複数ポートフォリオの所属一括変更 | 4 | 非公開プロジェクトを含む所属と本体を維持する。一括変更の2件目で版が欠落・不一致の場合も1件目を変更しない。 |
| 稼働可能時間と個人リストの保存 | 2 | 既存の容量設定や個人リストを上書きしない。古い版で空リストを送っても消去しない。 |
| 投資計画保存、審査手続き、復旧時の取り下げ | 3 | 計画と審査履歴を維持する。計画版と審査版の欠落を個別に検証し、担当交代後の旧版による再申請と取り下げの再実行も確認する。 |
| 週報公開とプロジェクト計画の更新 | 2 | 週報の再公開や、古い版での報告公開・プロフィール更新によって、公開済みの内容や下書きが変わらないことを確認する。 |

## 第6-4-6段階 ダッシュボード・スケジュール・自動化・プロジェクト概要

HTTP 6入口を追加し、累計はHTTP 85/93、MCP 26/26、合計111/119入口。版指定の欠落（400）と版の不一致（409）で、対象表と共通の副作用を比較する。

| 操作 | HTTP | 拒否時の確認 |
| --- | ---: | --- |
| [ダッシュボードの配置保存・初期化](../tests/contracts/stage2-15-dashboard.test.ts) | 2 | 保存済みの配置を保持し、初期化後も初回用の null や初期化前の更新日時で上書きできない。 |
| [スケジュール変更・削除](../tests/contracts/stage4-24-schedules.test.ts) | 2 | ジョブと実行履歴を保持する。削除時は小数や重複した版指定も検査する。同時削除は別途、成功と削除イベントが各1件であることを確認する。 |
| [自動化ルール操作](../tests/contracts/stage4-23a-draflow-integration.test.ts) | 1 | 停止・公開の版欠落と公開時の版不一致で、ルール、公開版、検査記録、受領記録を保持する。 |
| [プロジェクト概要更新](../tests/contracts/v62-backup-restore.test.ts) | 1 | 初回保存前の版欠落で概要を作成しない。バックアップ復元後も版欠落・旧版で概要とプロジェクトを変更しない。 |

## 第6-4-7段階 ワークスペース設定・個人設定

HTTP 8入口を追加し、照合・条件付のHTTP 93入口とMCP 26入口、計119入口に拒否前後の比較を実装した。以下では前提の指定漏れ（400）と不一致（409）を個別に検証する。競合に勝った更新がある場合は、その後の状態を基準に古い前提での単独リクエストを検査する。

| 操作 | 拒否時の確認 |
| --- | --- |
| [ワークスペース設定](../tests/contracts/atomic-start-task.test.ts) | 開発機能の設定、ワークスペースと課題キーの名前空間を維持する。 |
| [AI設定](../tests/contracts/phase27-28-hardening-pr1.test.ts) | 既存設定の更新日時が欠落・不一致の場合、保存済みの設定を変更しない。 |
| [通知設定](../tests/contracts/stage4-25-email-notifications.test.ts) | 更新日時の省略と初回用の null を区別し、配信時刻を維持する。 |
| [プロフィール・不在設定（2入口）](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 利用者情報を維持し、古い版で不在設定の解除を試みても有効な代理承認と手動の委任を変更しない。 |
| [サイドバーのプロジェクト順](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 表示順の欠落や旧順序で並べ替えず、お気に入りも維持する。 |
| [個人のタスク優先順位](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 期待値の欠落や設定済みの値に対する null で優先順位やタスクを変更しない。 |
| [タイムラインのブックマーク](../tests/contracts/stage35-task-timeline.test.ts) | 版の欠落・競合、アクセス条件の不一致、古いコメント表示版でブックマークやコメントを変更しない。 |

## 第6-4-8段階 横断レビューと受入判定

**第6-4段階のDB比較は受入。** [入口別の実行記録](mutation-evidence.md)を[台帳](mutation-inventory.md)と照合し、両DBで全210入口の成功、照合・条件付119入口の409とその前後のDB比較を確認した。

| 対象 | 409と比較成功 | 400と比較成功 |
| --- | ---: | ---: |
| HTTP | 93 | 92 |
| MCP | 26 | 2 |
| 合計 | 119 | 94 |

プロジェクトへのメンバー追加は版指定のない新規追加専用で、既存所属への再追加を409で拒否する。MCPの24入口は必須引数の欠落をSDKが実行前に拒否するため、第6段階③の個別試験で確認し、アプリケーションの400には数えない。

同じ試験ファイル・テスト名・比較IDで、基準取得または直前の比較成功から次の比較成功までに台帳上の呼出が1件だけある場合に限り、その結果を集計する。MCPの通信自体やログインは台帳に含めない。単体テストで比較なし、識別子不一致、別試験、複数呼出の誤集計を防ぎ、保存済みの表に必要な比較記録が欠けていれば失敗させる。

タスクのワークスペース指定、依存関係、コメント削除で個別に行っていた行比較を共通処理に統一した。依存関係の削除再送は、成功の直後と後続の競合の直後にそれぞれ比較する。

契約試験は両DBとも84ファイル。SQLiteは578件成功・5件スキップ、PostgreSQL 18は582件成功。比較対象は各試験が指定した表と共通の副作用で、全拒否パターンや外部配信先の検証は含まない。

## 第6-5-1段階 タスク同時更新と承認後の再照合

第6-4段階の単独拒否と異なり、競合試験では先に確定した変更を保存状態とイベントから識別する。以下は優先した試験であり、119入口全体の同時操作の受入判定は保留する。

| 場面 | 判定 |
| --- | --- |
| [HTTP PATCH と MCP update_task](../tests/contracts/stage2-v11-contracts.test.ts) | 同じタスク版から別々の期限を送る。成功は1件で、他方は409と現在版を受け取る。再取得した期限と版、成功監査の実行者、リアルタイムイベントのIDが成功側と一致する。 |
| [承認と却下](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 同じ承認版から別々の利用者が決定する。保存された決定内容・決定者・タスクの承認状態と、1件の成功監査が成功側と一致する。 |
| [承認後の期限変更](../tests/contracts/i1a-u01-due-change-http.test.ts) | 承認済みであることを確認後に期限を変更する。確定操作は stale_subject で拒否され、手動編集の期限と版を維持し、申請は notApplied となる。 |
| [承認後の一括変更](../tests/contracts/i1b-change-set-u02.test.ts) | 2件目の担当者変更、1件目の期限変更、期限を元に戻した場合の3通りを検査する。旧承認での確定は全件拒否し、対象行も task.updated 記録も変化しない。 |

同時リクエストは Promise.all で開始し、どちらが先に確定しても同じ条件を課す。トランザクション内部で特定の順序を強制する試験は含まない。承認後の確定拒否では、拒否結果の記録自体は許容する。

## 第6-5-2段階 承認決定と取消の競合・確定の二重実行

承認と取消を同じ版で並行実行し、承認行の版が1つだけ進み、確定した操作と実行者に対応する成功監査が1件だけ残ることを確認する。期限変更と5件の一括変更では、同一コマンドを同時に送信すると1件だけが初回成功、もう1件が保存結果の再送となる。SQLite・PostgreSQL 18で対象3ファイル各39件が通過した。

## 第6-5-3段階 フォロー更新を直列化し個人状態の競合を検証

フォロー3、リアクション8、受信箱6、お気に入り2の計19入口。同一操作を並行送信し、イベント増分または変更結果を確認する。PostgreSQLでフォローの同時更新が成功イベントを二重発行したため、書き込み時だけタスクをロックしてから現状態を読む。修正後は両DBで対象4ファイル各34件が通過した。

## 第6-5-4段階 承認・アカウントの同時操作を検証し有効化と無効化の重複を防止

承認者変更・代理解除・取下げ、初期管理者、招待の承諾・取消、パスワード再設定完了、無効化・有効化、配信失敗の10入口。初期管理者は既存競合試験を利用。両DBで無効化の成功監査が重複したため管理者制約のロック後に対象者をロックし、同じ状態なら更新・成功イベントを省く。セッション失効は再試行可能とする。配信失敗は独立した2回の報告として両方を加算する。両DBで各31件通過。

## 第6-5-5段階 ごみ箱・CSV・タスク開始・開発設定の競合を検証

ごみ箱4、CSV2、タスク開始3、開発設定有効化1の計10入口。復元済みは409、完全削除済みは取得時に対象がなければ404、取得後の削除競合なら409を許容する。CSV生成・取得および開発設定有効化は一方だけ成功する。同じ人のタスク開始は1回だけ版が進み、別の人との競合は既存のMCP試験を利用する。両DBで対象4ファイル各44件が通過した。

## 第6-5-6段階 状態で判定する入口の検証先

[更新台帳](mutation-evidence.md)の「状態」47入口について、同時操作を検査する契約試験を記す。台帳にある成功応答の出典と、競合を試すファイルは異なる場合がある。単体テストで入口の増減・重複とリンク先の存在を確認する。競合時の挙動は SQLite と PostgreSQL の契約試験で確認する。

| 入口 | 契約試験 | 判定 |
| --- | --- | --- |
| `POST /api/v1/workspaces/:workspaceId/tasks/:id/worker` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts)・[37-D](../tests/contracts/phase37-d-worker-results.test.ts) | 編集権限と課題版・依頼IDで依頼、回答、取り上げ、確認待ちの差し戻しを判定 |
| `POST /api/worker/v1/tasks/:id/result` | [37-D](../tests/contracts/phase37-d-worker-results.test.ts) | 作業中の依頼・引き受け番号・期限・基準版を照合し結果を一意に保存 |
| `POST /api/worker/v1/tasks/:id/claim` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts) | 依頼IDと未引受状態、日次予算を確認 |
| `POST /api/worker/v1/tasks/:id/renew` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts) | 有効な引き受け番号・期限を確認 |
| `POST /api/worker/v1/tasks/:id/wait` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts) | 作業中の番号、理由と見直し日を確認 |
| `POST /api/worker/v1/tasks/:id/resume` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts) | 待ちの番号を照合し新番号を発行 |
| `POST /api/worker/v1/tasks/:id/release` | [37-C](../tests/contracts/phase37-c-worker-jobs.test.ts) | 引き受け番号と返却理由を確認 |
| `POST /api/v1/workspaces/:workspaceId/workers/stop` | [37-B](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 重複停止後も失効世代を一度だけ進める |
| `DELETE /api/v1/approval-delegations/:delegationId` | [h2-p1](../tests/contracts/h2-p1-approval-api.test.ts) | 初回と再送各1件 |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji` | [phase30b-project](../tests/contracts/phase30b-project-messages.test.ts) | 成功イベント1件 |
| `DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji` | [phase30b-project](../tests/contracts/phase30b-project-messages.test.ts) | 成功イベント1件 |
| `DELETE /api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji` | [phase28b-rich](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 成功イベント1件 |
| `DELETE /api/v1/tasks/:taskRef/reactions/:emoji` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 成功イベント1件 |
| `POST /api/v1/projects/:projectId/messages/:messageId/reactions` | [phase30b-project](../tests/contracts/phase30b-project-messages.test.ts) | 成功イベント1件 |
| `POST /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions` | [phase30b-project](../tests/contracts/phase30b-project-messages.test.ts) | 成功イベント1件 |
| `POST /api/v1/tasks/:taskRef/comments/:commentId/reactions` | [phase28b-rich](../tests/contracts/phase28b-rich-text-reactions.test.ts) | 成功イベント1件 |
| `POST /api/v1/tasks/:taskRef/reactions` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 成功イベント1件 |
| `DELETE /api/v1/tasks/:taskRef/followers/:userId` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 成功イベント1件 |
| `POST /api/v1/tasks/:taskRef/followers` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 成功イベント1件 |
| `PUT /api/v1/tasks/:taskRef/followers/me` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 成功イベント1件 |
| `DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 承諾または取消が1件成功 |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | [stage5a-34](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 追加結果が同じ、削除で変更1件 |
| `DELETE /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 復元または完全削除が1件成功 |
| `MCP purge_trash_item` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 復元または完全削除が1件成功 |
| `MCP restore_trash_item` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 復元または完全削除が1件成功 |
| `POST /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 復元または完全削除が1件成功 |
| `MCP mark_inbox_read` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | [stage3-20](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 更新イベント1件 |
| `MCP start_task` | [atomic-start-task](../tests/contracts/atomic-start-task.test.ts) | 開始者は1人 |
| `POST /api/v1/tasks/:taskRef/start` | [stage2-v11](../tests/contracts/stage2-v11-contracts.test.ts) | 版の増分1 |
| `POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start` | [stage2-v11](../tests/contracts/stage2-v11-contracts.test.ts) | 版の増分1 |
| `POST /api/v1/approval-requests/:requestId/reassign` | [h2-p1](../tests/contracts/h2-p1-approval-api.test.ts) | 初回と再送各1件 |
| `POST /api/v1/auth/password-reset/complete` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 消費成功1件 |
| `POST /api/v1/bootstrap/admin` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 初期管理者1人 |
| `POST /api/v1/due-change-requests/:operationId/withdraw` | [c1-p1b](../tests/contracts/c1-p1b-approval-ui-api.test.ts) | 両応答が同じ取下げ結果 |
| `POST /api/v1/invitations/accept` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 承諾または取消が1件成功 |
| `POST /api/v1/projects/:projectId/csv-exports/:exportId/download` | [stage5a-36](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | 成功と競合各1件 |
| `POST /api/v1/projects/:projectId/csv-exports/:exportId/generate` | [stage5a-36](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | 成功と競合各1件 |
| `POST /api/v1/projects/:projectId/dev-settings/enable` | [stage2-v11](../tests/contracts/stage2-v11-contracts.test.ts) | 成功と競合各1件 |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/disable` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 成功監査1件 |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/enable` | [stage2-12b](../tests/contracts/stage2-12b-admin-members.test.ts) | 成功監査1件 |
| `POST /api/v1/workspaces/:workspaceId/notifications/bounces` | [stage4-25-email](../tests/contracts/stage4-25-email-notifications.test.ts) | 2件を加算 |
| `PUT /api/v1/workspaces/:workspaceId/me/favorites` | [stage5a-34](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 追加結果が同じ、削除で変更1件 |

## 第6-6-1段階 依存関係の追加・削除の競合

[依存関係の契約試験](../tests/contracts/stage3-19-timeline-dependencies.test.ts)でHTTPとMCPの4入口を検証する。同じタスク版で別々の冪等キーを使う。依存関係の変更ではタスク版が進まないため、関係の有無とID、成功イベントの対象と件数で判定する。

| HTTP | MCP | 同時実行時の期待結果 |
| --- | --- | --- |
| `POST /api/v1/tasks/:taskRef/dependencies` | `create_task_dependency` | 同じ2件の間に1件だけ作成され、他方は409 CONFLICT。取得した関係のIDと作成イベントの対象IDが一致する。 |
| `DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId` | `delete_task_dependency` | 選択した関係が消え、他方は404 NOT_FOUND。削除成功イベントが当該IDに1件だけ残る。 |

同じキーでの再送は既存のHTTP試験で別途確認する。同時送信の到着順は固定しない。

## 第6-6-2段階 並行送信の対象選定

通常の契約試験の実行記録から、版照合・条件付の各入口について成功した操作を選ぶ。同一試験内で変更前後を比較した409の後に成功した操作を優先する。繰り返し設定は新規作成を避け、週次報告はプレビューを避けて公開操作を選ぶ。この2件は試験内の送信順に依存するため、該当試験の変更時には `scripts/mutation-race.mjs` の選択条件も見直す。

## 第6-6-3段階 承認回答の同時再送

[承認の契約試験](../tests/contracts/c1-p1b-approval-ui-api.test.ts)で、全員の承認が必要な申請に同じ利用者が同じキーで2回回答する。応答はいずれも recorded となり、当該申請の回答行は同じ実行者・キーで1件だけ残る。別の承認者が未回答の間、回答済みの人が再び回答できないことも検査する。

## 第6-6-4段階 並行送信の横断検査

[入口別の結果](mutation-races.md)を次の手順で再生成する。ビルド済みの作業ツリーで、DATABASE_URL は破棄可能なテスト用 PostgreSQL を指定する。通常のテストと同様に SQLite も実行する。

1. `node scripts/mutation-evidence.mjs` を実行し、両DBでの通常の契約試験の成功を確認する。
2. 同じコードで `node scripts/mutation-race.mjs "<Trace directory のパス>"` を実行する。先の手順で表示されたディレクトリを使う。別の版の記録や並行試験自体の出力は使わない。
3. 各DBの契約試験、対象の過不足、並行送信の判定がすべて通過したときだけ結果表を更新する。単体テストで台帳と結果表を照合する。

| 結果 | 判定 |
| --- | --- |
| 409 | 一方が成功、他方が競合。 |
| 404 | 削除またはプロジェクトのカスタムフィールド復元で対象がなくなり、他方だけ成功。 |
| idempotentReplay | 同じキーの再送で一方だけが保存済み結果を返す。 |
| deleted / changed | 両方が成功しても、実際に変更したことを示す値が true なのは1件だけ。 |
| 個別試験 | 承認の決定・取消・回答、ノート削除、一括操作、個人優先度、ブックマーク、スケジュール削除、ユーザー別キャパシティは試験自体が並行操作を行う。追加送信はしない。 |

自動送信はHTTPでは同じリクエストを複製し、MCPでは同じ引数と利用者でツールを2回起動する。試験の後続処理には成功した応答を渡す。2件の結果は別に記録し、両方成功したのに再送・変更有無を確認できない場合は失敗とする。試験用の変換は本番ビルドには加えない。

各入口の代表操作を1つ選ぶ方式であり、すべての入力分岐やDB内の実行順は網羅しない。自動判定は応答を根拠とし、保存状態・監査イベントの件数は個別試験が明示的に照合する範囲に限る。

第6-6段階の実行では両DBで119入口の判定が一致した。自動送信110入口の内訳は409が79件、404が24件、再送4件、変更有無の確認3件。ほか9入口は個別試験で確認した。PostgreSQL 18の一時DBではロック用共有メモリ不足が発生したため、再実行時は max_locks_per_transaction を256に設定し、同時実行ファイル数を2に抑えた。

## 第6-7-1段階 タスク作成・コメント投稿の再送と独立操作

追記45入口のうち以下の5入口を検証する。同じ利用者が同じ内容を再送した場合と、新しいキーで同じ内容を登録した場合を区別する。

| 入口 | 同時送信の判定 |
| --- | --- |
| [POST /api/v1/projects/:projectId/tasks と MCP create_task](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | HTTPとMCPでキーを共有すると、同じタスクIDが返り、初回と再送が各1件になる。 |
| [POST /api/v1/tasks/:taskRef/comments と MCP create_task_comment](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 同じキーの投稿は同じコメントIDを返し、初回と再送が各1件になる。 |
| [POST /api/v1/tasks/:taskRef/timeline/comments](../tests/contracts/stage35-task-timeline.test.ts) | 同じ submissionId の投稿は201と200になり、同じ受付結果を返す。 |

同じキーで内容を変えると409となり、元の内容と版を維持する。新しいキーなら同じ内容でも別IDで保存される。HTTPとMCPでは共有キー1件と別キー2件、タイムラインでは異なる submissionId 2件について、応答ID、保存行ID、成功イベントの対象IDが重複なく一致することを検査する。通常のコメント投稿とタイムライン投稿の間でキーを共有することは前提としない。

## 第6-7-2〜6段階 追記・出力・再評価の検証

第6-6段階までの残り52入口は、[更新台帳](../scripts/mutation-review.json)で追記45、出力5、再評価2に分かれる。第6-7-1の5入口を含めた[入口別の検証先と判定](mutation-append.md)を参照。

- 第6-7-2ではセクション・ビュー・ノート・承認依頼の8入口で、HTTPとMCPが同じキーを共有することを検査する。
- 第6-7-3では申請・添付・タスクテンプレートの6入口を扱う。添付は予約から保存完了までの間だけ処理中の409を許容し、保存後は同じ添付IDを返す。
- 第6-7-4では16入口について、名前の制約や進行中のサイクルの制約を、別IDで保存するコピー・生成と区別する。
- 第6-7-5では残る追記10入口を扱う。PostgreSQLで同じメンバーを同時に追加すると、一意制約違反で片方が500になった。未所属のときはロック対象の所属行が存在しないため、ワークスペースをロックしてから実行者と対象者の所属を確認する。成功201と既存所属409が各1件、保存行と成功監査も各1件になる。
- 第6-7-6では出力5入口、再評価2入口を確認する。AI提案や実行記録、保存指定による新規ノートは生成可能。参照元への適用は別操作として扱う。

## 第6-7-7段階 判定表と実行記録の照合

`node scripts/mutation-evidence.mjs` で両DBの契約試験を実行すると、結果表の更新前に各入口の検証先と呼出記録を照合する。成功した実行の記録を再利用する場合は `node scripts/check-append-evidence.mjs "<Trace directory のパス>"` で再照合できる。入口名・分類・ファイル・試験名・最小成功回数と、指定した場合は409を確認する。記録だけでは同時性やデータの同一性は判定できないため、リンク先の契約試験の通過も確認する。

## 完全受入までに残る確認

210入口の外にあるワーカー・保守コマンドの扱いと、Issue全体の受入条件を別途確認する。[更新・承認の呼出契約](mutation-contracts.md)と[H4](phase33-h4-acceptance.md)を参照。
