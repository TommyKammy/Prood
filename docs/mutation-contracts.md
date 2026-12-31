# 更新・承認の呼出契約

[33-H4の受入判定](phase33-h4-acceptance.md)に、両DBで照合した範囲と残る確認を記載。再送キーの移行については後段の33-C7・C10を参照。

## 移行時の注意

更新前に対象を読み、取得した版を `expectedVersion` に指定する。MCPのツール一覧を再取得し、版を省略する既存クライアントを更新する。競合時は再取得して差分を確認する。新しい版だけを付け替えて自動再送しない。承認時はタスクの版と承認レコードの版を混同しない。

| 操作 | HTTP・MCPの入口 | 前提 |
|---|---|---|
| タスク更新 | タスクPATCH・update_task | タスク版必須 |
| 完了 | タスクPATCH・complete_task | タスク版必須 |
| 移動 | タスク移動・move_task | 移動元のタスク版必須 |
| プロジェクト編集 | プロジェクトPATCH・update_project | プロジェクト版必須 |
| 依存関係の削除 | DELETE tasks/:taskRef/dependencies/:dependencyId・delete_task_dependency | 依存関係IDと taskRef に指定したタスクの expectedVersion を照合 |
| 繰り返し設定の作成・更新 | PUT tasks/:taskId/recurrence・upsert_task_recurrence | 既存設定は expectedRecurrenceId と expectedVersion を照合。新規作成時は両方省略 |
| 繰り返し設定の削除 | DELETE tasks/:taskId/recurrence・delete_task_recurrence | 設定の expectedRecurrenceId と expectedVersion を照合 |
| タスク削除 | DELETE tasks/:taskRef | 表示した親または単体タスクの版をクエリに指定 |
| コメント削除 | DELETE tasks/:taskRef/comments/:commentId・delete_task_comment | 表示したコメントの版をJSON本文またはツール引数に指定 |
| 通常承認の取消 | POST tasks/:taskRef/approvals/:approvalId/cancel | 保留中の承認の版をJSON本文に指定 |
| 通常承認 | approvals/:id/decide・decide_task_approval | 承認版必須。保留中の1件に対して決定は1回 |
| ワークフロー承認・適用 | approval-requests/:id/answer・executeOperation | 申請と紐づいた対象内容の版、スナップショット、適用時の前提をトランザクション内で確認 |
| 新規申請・コメント追記 | due-change-requests・request_task_approval・create_task_comment | 新規レコードのため既存レコードの版は不要。再送識別は別途必要 |
| 期限切れ処理 | runExpirySweep | 処理時に状態を読み直す自動処理 |

## 既存設定の更新と削除

[依存関係・繰り返し設定の削除](issue143-acceptance.md#第2段階)は、HTTPのDELETE本文またはMCP引数に取得済みの版を渡す。繰り返し設定は削除・再作成で版が同じになるため、取得した設定IDも渡す。

delete_project_view、reorder_project_section、delete_project_section、delete_note は対象の版、create_task_dependency は依存元タスクの版を渡す。HTTP の対応操作も同じ。upsert_task_recurrence と upsert_user_capacity は新規作成時のみ版の省略を許す。既存設定は取得した版を渡す。繰り返し設定の更新では取得した設定IDも必須。

[更新入口一覧](mutation-inventory.md) はルートやツールの変更時に `node scripts/mutation-inventory.mjs` で再生成する。

## 現行のHTTP再送契約（#197）

**互換性変更**　次の8件のPOSTはキーが必須。未指定・空・不正・ヘッダーと本文の不一致は400。操作開始時にUUIDを発行し、応答不明時は同じ入力とキーで再送する。意図した別操作には別キーを使う。同じキーの異なる内容は409。クライアントを更新してからサーバーを切り替える。

- `Idempotency-Key` または本文 `idempotencyKey`。タスク、セクション、通常コメント、通常承認の作成、タスクテンプレート適用。
- `Idempotency-Key` のみ。ノート作成・添付アップロード。
- `Idempotency-Key` または本文 `requestKey`。承認の代理登録。

再送キーの期限、失効応答、対象操作と旧形式の移行は [#196の再送契約](issue196-replay-contract.md) を参照。

[全パスと移行対象](issue197-replay-inventory.md#第5-1段階8入口の移行契約)。期限変更は従来の保留中照合を維持。以下の33-Cの任意キーの記述は移行前の履歴。

## 再送の識別

[#197 第1段階の入口別棚卸しと試験結果](issue197-replay-inventory.md)を参照。以下の33-C各段階の記録は当時の判定。

- 期限変更の新規申請は画面が操作単位でキーを発行する。応答が不明なら同一フォーム・同一日付でキーを維持する。成功後または新しいフォームでは再発行する。HTTPのヘッダーと本文のキーは一致が必要。同じキーの別内容は409。キーなしの旧クライアントでは、同じタスク・申請者・希望日・理由・対象内容の版で未処理の申請だけを再利用する。完了後まで再送を識別するにはキーが必要。
- 取下げはキー省略時も対象操作IDから決定する。通常の承認決定は版と保留状態で二重確定を防ぐ。
- HTTPの任意キーはタスク作成、一括編集、コメント、通常承認申請、セクション作成、テンプレート適用、メッセージのタスク化、ビュー作成にもある。MCPではビュー・セクション作成、テンプレート適用、依存の追加と解除、コメント、通常承認・変更セット申請、ノートの作成・更新・削除・復元を確認する。これらを再送するときは同一キーを渡す。キーなしの重複排除を保証する範囲は上記の期限変更に限る。

## 入力項目の管理

### #145 第2段階の変更

- 本文の項目を受け付けない変更操作は、セッション確認後に `requireNoInputFields` を通す。本文なしまたは空の JSON オブジェクトを使用する。メンバーの無効化・有効化は URL で指定し、`disabled` を送らない。
- 添付 multipart は `workspaceId`、`ownerType`、`ownerId`、`filename`、`file` のみ。初期管理者作成と招待受諾は URL の検索項目を受け付けない。
- AI 担当者のタスク操作6件は操作別の本文項目だけを許可する。認証済みの要求に未知の本文・検索項目がある場合は 400、`INVALID_INPUT`、`retryable: false` と `fields` を返す。入力値を含めず、実行や再送キーの消費前に拒否する。
- [本文なし24入口とAIタスク操作の契約試験](../tests/contracts/issue145-input.test.ts) を両DBで実行する。全入口の入れ子・動的項目・権限外項目の検査は第3段階で扱う。

### #145 第3段階の確認範囲

- 選択肢は作成時に label と color、更新時に加えて id と archived を許可する。プロジェクトとワークスペースの HTTP、MCP の両方で末尾の誤記も拒否する。
- [MCP 登録試験](../tests/unit/mcp-tool-registry.test.ts) は全更新ツールで未知キー自体のエラーを照合する。動的キーを受けるタスク作成・更新・カスタム項目設定では cfd 形式も検査する。対象プロジェクトでの存在・利用可否は業務層が判定する。
- CSV の追加列は対象プロジェクトで定義済みの列だけを許可する。列名に `cf: ` を付けても未登録の列は拒否する。
- [作業時間の権限試験](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) はタイトル変更と他人の実績訂正を混在させた要求の直前・直後を比較し、拒否監査が1件増え、タイトル・版・実績が不変であることを確認する。
- 入口追加時は更新入口一覧と入力調査表に同じメソッド・パスまたはツール名を追加する。[登録集合の照合](../tests/unit/mutation-fields.test.ts) は記載漏れを検知する。実行試験の対象は以下の表を参照。

### #145 第3段階のHTTP入口と拒否監査

更新台帳のHTTP 185件中、業務入力の検査対象は182件。本文に未知の項目を付ける場合と検索条件を誤る場合を分け、各DBで364通りを検査する。通常の更新以外に台帳中の出力専用5件も含む。

| 対象 | 入口数 | 試験と判定 |
|---|---:|---|
| 画面・管理用HTTP | 174 | [台帳駆動のHTTP試験](../tests/contracts/issue145-http.test.ts)。実際のルーターにセッション付きで送り、400、原因の項目名、入力値の非開示を確認。フォームとCSVも各形式で送る。試験前後でタスク、承認、outbox、受信箱、メールを比較する。添付削除・復元は Content-Type がない非空本文も拒否する。 |
| AI担当者 | 6 | [専用トークンで6操作](../tests/contracts/issue145-input.test.ts)。拒否後の割当状態と同じキーによる正常な引き受けを確認。 |
| 業務アプリ | 2 | [タスク作成・元記録の状態通知](../tests/contracts/stage5a-34-project-lifecycle.test.ts)。実際の登録とトークンを使い、修正して同じキーで再送できることを確認。 |
| 対象外 | 3 | パスワード再設定と worker トークン交換は認証処理。GitHub Webhook は送信元の仕様で拡張される署名付き外部イベント。任意の追加キーを一律に拒否する対象から除いた。 |

台帳試験は入力検査が業務処理に先行することを確認する。全件に正常な業務データを用意する試験とは区別する。ルートによっては形式を満たす仮IDや最小本文を用いるため、単なる400は合格とせず、指定した未知項目で拒否したことを判定する。正常系と業務固有の副作用は各機能の契約試験で補う。

| 権限判定 | 拒否時の確認内容 |
|---|---|
| [親変更・挿入・並べ替え](../tests/contracts/issue145-http.test.ts) | 親の読取・書込、挿入先、別プロジェクトの前後の兄弟への読取を個別に拒否する。操作対象と項目名を記録し、参照できないタスクのIDと入力内容は記録しない。更新は短縮URLとワークスペース付きURLの両方で確認。 |
| [プロジェクト変更・一括更新](../tests/contracts/stage45-29b-bulk-tasks.test.ts) | タイトルと非公開移動先の混在、操作可能なタスクと権限外タスクの混在で、拒否1件、版・状態不変を確認。 |
| [子タスクの値を失う移動](../tests/contracts/stage5b-38-custom-fields.test.ts) | 子に対する読取または書込が拒否されたら親の暫定更新も取り消す。別トランザクションで親を対象に拒否1件を記録。子のIDは開示しない。 |
| [実績訂正・取消](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 他人の実績訂正とタイトルの混在を拒否し、存在しない実績との応答差を作らず拒否監査を区別する。 |
| [申請・承認・代理・適用](issue142-acceptance.md) | 操作者、対象、理由、拒否件数、業務状態を既存のHTTP・AccessKit・変更セットの契約試験で再確認する。 |

形式不正、対象不存在、権限不足は別の判定とする。全HTTP入口に対する未知キー検査の件数を、全ロールと全項目の権限組み合わせの実行件数として扱わない。

### 調査時点の基準

[#145 の入口別調査と再現結果](issue145-input-review.md) に、共通検査を通らない操作と受入までの残作業を記載した。

- HTTPの業務用JSONは `parseJsonBody` または `parseOptionalJsonBody` の第2引数に、その入口が受け付ける項目名を列挙する。独自のサイズ制限を持つAIとノートも同じ検査を通す。未定義の項目があれば業務処理の前に400を返し、`error.details.fields` に項目名だけを含める。
- 変更系のURLパラメーターはセッション確認後に検査する。新しい検索条件を追加するときは利用するルートとHTTPメソッドを絞り、誤記を含む要求の回帰テストを追加する。
- 動的なカスタム項目のID、入れ子の構造、操作ごとの条件や書込権限は業務側の検査も必要。入口の項目一覧だけではこれらを保証できない。MCPの更新ツールではオブジェクトスキーマを厳格に扱う。
- 変更時は `tests/unit/mutation-fields.test.ts` で一覧の検査を実行し、DB契約テストで拒否時の対象・版・監査・イベントを確認する。従来無視されていた項目を送るクライアントは、移行前に契約で定義された名前へ修正する。

### 33-C7 再送キーの移行

MCP の create_project_view、apply_task_template、create_project_section、create_task_dependency、create_task_comment、request_task_approval、request_task_change_set、create_note はキー必須。ツール定義を再取得し、操作ごとに UUID を発行して応答喪失時だけ同じ引数で再送する。タスク詳細の承認依頼は同じ画面での失敗後の再送にキーを引き継ぎ、成功後や依頼内容変更時に更新する。

HTTP の互換性確認が残る任意キーはタスク作成・一括編集、セクション作成、テンプレート適用、コメント投稿、承認依頼、メッセージからのタスク化、ビュー作成。キーなしの旧クライアントには一律の再送保証はない。移行時に同一内容の別操作と再送を区別する。

### 33-C8 拒否の記録と入れ子の検査

コマンド結果照会の権限拒否は approval.command.read.denied、ワーカー実行時の権限拒否は approval.operation.execute.denied として保存する。外部指定のコマンド文字列は監査対象 ID に採用しない。ワーカーの保存済み結果の再生は実行拒否を再記録しない。

portfolio-memberships の changes 各要素、タスク一括編集の scheduleShift、エージェント変更申請の各タスクに定義外の項目があれば更新前に拒否する。expectedVersions の動的キーは業務側で対象タスクとの一致を検査する。

## 33-C9 受入判定

| Issue | 確認した範囲 | 残る確認 |
| --- | --- | --- |
| #143 | セクションの版なし拒否と版付き成功、既存設定の条件付き更新 | 一覧の各操作で競合時の再取得手順と版を使わない理由を精査 |
| #197 | 承認依頼の連打・再送・成功後の再発行、MCP 変更申請のキー欠落拒否と再送 | 任意キーの HTTP クライアント移行、画面再読込をまたぐ再送 |
| #142 | コマンド照会を拒否した際の監査件数、対象、理由、業務状態の不変性 | ワーカー実行の個別拒否経路と再送時の監査件数 |
| #145 | 一括登録の一部が不正な場合の全件不変、MCP 変更申請の未定義項目拒否 | 他の入れ子構造と動的項目の契約確認 |
| #199 | 実際の公開操作を使った拒否・監査・副作用の検証 | 制御を取り除いた改変版での検出率は未評価 |

入口の増減は tests/unit/mutation-inventory.test.ts で検出する。登録コードを変更したら一覧を再生成し、差分と該当する DB 契約テストをレビューする。拒否時はレスポンスだけでなく、保存状態と成功イベントが変わらないこと、拒否記録が意図した主体・対象・件数であることを照合する。

## 33-C10 HTTP 再送キーの移行

Web の通常の JSON POST では次の操作で既存のキーを優先し、未指定時に Idempotency-Key を送る。期限変更・承認依頼フォームでは利用者・対象・入力に対応するキーを本文に指定する。同一タブ内の未確定操作に限り、入力ハッシュ・乱数キー・有効期限を sessionStorage に保管する。本文は保存しない。通信途絶・2xxで応答本文を読み取れない場合・408・5xx は最長15分間再利用し、成功または確定した拒否の後は新しいキーを発行する。ブラウザ保存不可の場合はメモリのみ。明示キーを指定するクライアントは操作単位でそのキーを管理する。

| POST（/api/v1 以下） | 再送で重複させない対象 |
|---|---|
| projects/:id/tasks | タスク・採番 |
| projects/:id/tasks/bulk | 一括処理と副作用 |
| projects/:id/sections | セクション |
| projects/:id/views | ビュー |
| projects/:id/task-templates/:templateId/apply | 親タスク・子タスク・採番 |
| projects/:id/messages/:messageId/convert-to-task | 変換結果 |
| tasks/:id/comments | コメント・通知 |
| tasks/:id/approvals | 承認依頼 |
| tasks/:id/due-change-requests | 期限変更依頼 |

旧HTTPクライアントは送信前にUUIDを発行し、応答不明時には同じ本文と同じキーで再送する。本文の idempotencyKey とヘッダーを併用する場合は一致させる。空文字・不一致は400。未指定の旧要求は引き続き受け付ける。期限変更の保留中照合などを除き、キーなし要求の重複排除は保証されない。明示的な別操作に同じ入力を使う場合は新しいキーを発行する。キーの有効期限を越えた後は結果を照会してから再操作する。

## 33-C11 更新時の前提と移行

[更新入口一覧](mutation-inventory.md) の最終列は設計上確認する条件を表す。版・再送キー列は登録コードの静的な検出結果であり、実際に必須かどうかは呼出先を含めて確認する。

- 利用者が読んだ内容に基づく編集・削除・復元は、その対象の版を照合する。一括操作は対象ごとに、並べ替えは順序を含む集合に対して前提を確認する。
- 新規作成・追記は既存内容を上書きしない場合に限り版を省略できる。作成と更新を兼ねる操作では、既存レコードがあれば更新として扱う。
- 開始・既読・リアクション等は、現在の状態・本人・対象の存在条件を更新と同じトランザクションで確認する。自動処理は同じトランザクションで対象を読み直す。生成・出力から更新を起動する場合は更新側の条件も適用する。
- 通常承認は承認レコードの版と保留状態を確認する。申請の決定と適用が分かれる場合は、確定時にも承認対象の内容と版を照合する。投資計画では計画の revision とワークフローの version を区別する。

今回、プロジェクトのアーカイブ・復元・削除、タスク／プロジェクトテンプレートの編集・削除、添付の削除・復元、既存の GitHub Webhook 設定の変更で版指定を必須化した。権限確認後、版の不足は400、古い版は409。プロジェクト削除ではクエリ、復元ではJSON本文に expectedVersion を渡す。タスク詳細からの削除も表示時の版を送る。旧クライアントで許容していたタスク削除時の版省略は、[#143の追加対応](issue143-acceptance.md)で廃止した。

登録を変更するときは scripts/mutation-policies.json でメソッドとパス、または MCP とツール名を分類し、node scripts/mutation-inventory.mjs で再生成する。未分類・重複・登録にない分類は検査で失敗する。別名のルーターや新しい登録方式を導入するときは抽出処理も更新する。台帳は HTTP と MCP を対象とし、ワーカー内部の全処理や各入口の両DBでの試験完了を示すものではない。

## 33-C12 入力検証

タスク作成・更新の `customFields` とカスタムフィールド一括設定の `values` はフィールドIDをキーにする。形式はHTTP入口で、対象プロジェクトで有効な定義かどうかはトランザクション内で照合する。形式が正しくても対象外のIDは拒否し、他プロジェクトでの存在や値を返さない。日程一括変更の `scheduleShift.expectedVersions` には対象外のタスクIDを指定できない。必要な版の不足・不正は業務側でも検査する。

工数の登録・訂正・取消で許可する項目は [workLogInputFields](../packages/domain/src/work-log.ts) をHTTPと業務処理で共有する。余分な項目があれば要求全体を400で拒否し、`error.details.fields` に問題のキーだけを返す。取消時には日付・時間を送らない。

## 33-C13 拒否監査

- 承認適用の拒否は直接呼出しが `operation.execute.denied`、ホストコマンドが `approval.operation.execute.denied`。対象は操作IDとし、解決済みのタスクIDも記録する。複数件の変更を適用する際に書込権限で拒否された場合は、拒否されたタスクと対象一覧を区別する。
- 同じホストコマンドの保存済み拒否を再生した場合は新たな実行として数えない。再評価した別の要求にはこの規則を適用しない。
- 管理権限のないメンバーによる他人の工数の訂正・取消は404を維持し、`task.update.denied` にタスクと項目名 `workLog` を残す。作業時間・日付・理由・工数記録IDは含めない。存在しない工数記録は同じ404で、権限拒否としては記録しない。

## 33-C14 受入判定

C9以降の追加範囲について、次の表の「確認済み」は記載した経路に限る。Issue全体の完了条件は右列で管理する。

| Issue | 確認済みの挙動と試験 | 残る確認 |
|---|---|---|
| [#145](https://github.com/TommyKammy/Prood/issues/145) | [HTTP契約](../tests/contracts/i1a-u01-due-change-http.test.ts) で不正な入れ子・動的キー8例を拒否。応答に入力値がなく、タスク一覧・対象の版と期限・申請・通知・成功イベントが不変 | 他の業務APIの入れ子、権限別の混在入力、画面・CLIの全経路 |
| [#142](https://github.com/TommyKammy/Prood/issues/142) | [AccessKit契約](../tests/contracts/stage5b-37-accesskit.test.ts) で単件・複数件の拒否を同じコマンドで再送しても監査は各1件。直接実行も主体・対象・理由と版の不変性を確認。[工数契約](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) で拒否と不存在を区別 | 承認・申請の全経路での拒否理由別、対象解決前の監査照合 |
| [#143](https://github.com/TommyKammy/Prood/issues/143) | [プロジェクト契約](../tests/contracts/stage5a-34-project-lifecycle.test.ts) で版不足・競合・成功。[変更申請契約](../tests/contracts/i1b-change-set-u02.test.ts) で承認後の対象変更時に一部だけ適用されないことを確認 | 台帳全入口の両DBでの個別検証と旧クライアント移行 |
| [#197](https://github.com/TommyKammy/Prood/issues/197) | [HTTP送信テスト](../tests/unit/http-submission.test.ts) で応答不明時のキー維持と成功後の再発行。HTTP契約で期限変更の同時送信を確認 | キーを送らない旧クライアントの移行と各操作の応答喪失試験 |
| [#199](https://github.com/TommyKammy/Prood/issues/199) | 公開操作の応答とDBの状態・監査を合わせて検査 | 改変版に対する検出率は未評価 |

### 再確認手順

リポジトリ直下で型検査とビルドを済ませ、単体テストで入力項目・更新入口・監査台帳を検査する。DB契約は独立した試験用DBを使用し、PostgreSQLでは試験用の DATABASE_URL を設定する。スキップは成功件数に含めない。

```sh
pnpm typecheck && pnpm build && pnpm check:boundaries && pnpm test:unit
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" pnpm exec vitest run --project db-contracts \
    i1a-u01 i1b-change-set stage5b-37 stage5b-38 stage5b-39 stage45-29b stage5a-34 mcp-read-idempotent-create work-items-outbox \
    --maxWorkers=2 --minWorkers=1 || exit 1
done
```
