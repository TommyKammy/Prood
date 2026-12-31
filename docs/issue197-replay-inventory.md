# #197 再送を識別する更新入口と受入記録

第4段階までの判定は変更前の記録。現行の8入口の契約と再判定は末尾の第5段階を参照。

## 第1段階　更新入口と残課題

対象は main `07b483f8`。[Issue #197](https://github.com/TommyKammy/Prood/issues/197) は継続。今回は仕様変更、キーの必須化、DB変更を行わない。

## 対象の切り分け

[全更新入口](mutation-inventory.md) は HTTP 187件（POST 106、PATCH 28、PUT 21、DELETE 32）と MCP 42件。登録コードの再送キー列が○なのは HTTP 19件、MCP 13件。[抽出条件](../scripts/mutation-inventory.mjs) はハイフン付きヘッダーや単なる key を拾わないため、HTTP 19件にノート4件、業務アプリ1件、AI担当者7件、フォーム1件、GitHub配信1件を加えた。以下の46件は再送識別の候補であり、保証済みの件数ではない。

残る183件の個別名称・版条件は全更新入口を参照。版の競合や一意制約だけでは最初の成功結果を返せるとは限らない。特に[追記の実測記録](mutation-append.md)で同じ入力が別レコードになるメッセージ・返信、CSV取込、招待、プロジェクト作成・複製、AI生成結果の保存は、任意キーの移行とは別に、再送識別を新設するか判断する。同じ内容を意図的に再投稿できるよう、本文だけでまとめない。

## HTTP 33件

以下は /api/v1 以下。P は projects/:projectId、T は tasks/:taskRef、W は workspaces/:workspaceId。メソッド省略時は POST。試験欄の「追記」は[既存試験と結果の索引](mutation-append.md)。今回の再実行範囲は後述。

| 入口 | キーの扱い | 既存の根拠と残る確認 |
|---|---|---|
| T/due-change-requests | 任意。省略時は同一申請者・タスク・希望日・理由・対象内容版の保留中だけ再利用 | 両DBで再検証。終了後に遅れて届いた旧キーと新規キーの区別、実画面の応答喪失を追加確認 |
| P/tasks、T/comments | 任意 | 追記で同一ID・別キー・内容変更を検査。旧クライアントの並行作成、採番・通知を確認 |
| P/sections、P/views、T/approvals | 任意 | 追記で同一ID・成功イベント1件。明示キーの再発行と並行時の結果を確認 |
| P/task-templates/:templateId/apply | 任意 | 追記でMCPと共有。並行時の子タスク・採番も照合 |
| P/tasks/bulk | 任意 | [一括編集](../tests/contracts/stage45-29b-bulk-tasks.test.ts)の再送に加え、同時送信時の副作用を照合 |
| P/messages/:messageId/convert-to-task | 任意 | 再送時のタスクID、元メッセージとの関連、版競合の順序を確認 |
| due-change-requests/:operationId/withdraw | 任意。省略時は操作IDから生成 | 取り下げ自体の再送と通知・監査件数を確認 |
| approval-requests/:requestId/answer、同 /reassign、approval-delegations | requestKey 省略時は都度生成 | [回答・再割当](../tests/contracts/h2-p1-approval-api.test.ts)、追記の委任を参照。キーなしでの状態遷移拒否と結果再取得を区別 |
| T/dependencies、DELETE T/dependencies/:dependencyId | 任意ヘッダー | 追加・解除後の再送と同じ関係の再作成を区別 |
| attachments、DELETE attachments/:attachmentId、attachments/:attachmentId/restore | ルートでヘッダー省略可 | 追記でアップロード中の409と保存後の同一ID。削除・復元の版とストレージ副作用を個別確認 |
| W/notes、PATCH・DELETE notes/:noteId、notes/:noteId/revisions/:revisionId/restore | 任意ヘッダー | 追記と[ノート契約](../tests/contracts/stage3-18-knowledge.test.ts)。作成の重複と更新・復元の二重履歴を分けて確認 |
| T/timeline/comments | submissionId 必須 | 追記で同一結果・別投稿。通常コメントと異なる契約 |
| W/requests、/api/webhooks/github/:webhookId | フォームの key、GitHub配信ID | 追記で受付の重複排除を確認。汎用キーへの置換対象外 |
| /api/integrations/v1/tasks | 業務アプリ専用キー | 追記で同一キーと別キー同時送信を確認。元記録との対応を維持 |
| /api/worker/v1/tasks/:id/{claim,renew,wait,resume,release,draft,result} | AI担当者専用キー | [専用契約](issue266-worker-concurrency.md)を維持。生成の再実行拒否と状態応答の再構成を区別 |

根拠は[HTTPキー解釈](../apps/server/src/submission-key.ts)、[ルート群](../apps/server/src/routes/)、[承認・期限変更](../packages/application/src/work/workflow-approval-use-cases.ts)、[ノート](../packages/features/knowledge/server/use-cases.ts)。HTTPの先頭9操作だけを対象にしたWeb共通処理と、全サーバー入口を混同しない。

## MCP 13件

[ツール定義](../packages/integrations/mcp-sdk/src/tool-registry.ts)で idempotencyKey を確認。入力必須でも処理の一回性は別途検査する。

| 区分 | ツール | 追加確認 |
|---|---|---|
| 必須9件 | create_task、create_task_comment、create_project_section、create_project_view、create_note、apply_task_template、request_task_approval、request_task_change_set、create_task_dependency | 追記のHTTP共有試験、変更セットの同時送信に加え、依存追加と各ツールのキー欠落・別内容・並行送信を対応付ける |
| 任意4件 | delete_task_dependency、update_note、delete_note、restore_note_revision | 版や削除状態で二重更新しないか、応答喪失後に初回結果を識別できるかを別々に試す |

## 今回の再検証

- [台帳](../tests/unit/mutation-inventory.test.ts)・[HTTP送信](../tests/unit/http-submission.test.ts)計19件、[期限変更フォーム](../tests/unit/due-change-retry.test.ts)1件成功。連打抑止、応答不明時のキー維持、成功後の再発行、保存領域を模した再読込を含む。実ブラウザの再読込は未実施。
- [期限変更HTTP契約](../tests/contracts/i1a-u01-due-change-http.test.ts)は SQLite・PostgreSQL 18 各8件成功。キー有無の両方で同時送信は201と200、同じ操作ID、申請・成功イベント・配送各1件。後続再送で観測状態は不変、取り下げ後の新規送信は201。内容違いの拒否も検査。外部通知の実配送回数までは判定しない。

## 実装に進む順序

1. **第2段階（サーバー）** 任意・省略可能なHTTP 22件とMCP 4件を優先。キーなしの独立作成が可能な入口から両DBで順次・並行・同じキーの別内容・終了後の再送を測る。成功ID、業務行、通知、成功監査、イベントを別々に数える。自然に重複を防げる操作を残し、必要な入口だけ旧クライアントの移行方法を決める。
2. **第3段階（画面）** [共通送信](../apps/web/src/api.ts)は明示キーを受け取ると[同一タブの15分保持](../apps/web/src/submission-key.ts)を通らない。[期限変更](../apps/web/src/task-pane/due-change-section.ts)は自前で保持するが、[ビュー作成](../apps/web/src/workspace/view-tabs-controller.ts)は送信ごとに乱数を生成する。最初にビュー作成で保存直後の応答を落とし、再読込後に同一キーになるか実測する。クイック作成・セクション内連続追加も確認。共通処理のURLと本文だけによる照合は、同一タブの利用者切替と同内容の別操作も試験する。
3. **第4段階（受入）** 入口ごとに試験名と両DBの結果を記録。画面がある操作では実ブラウザで連打・応答喪失・再読込・成功後の新規操作を確認。対象外の理由と未検証を分け、全項目がそろうまでクローズしない。

## 第2段階の検証記録（初回3入口）

SQLite と PostgreSQL 18 で[期限変更](../tests/contracts/i1a-u01-due-change-http.test.ts)と[ビュー](../tests/contracts/stage3-21-preferences-view-tabs.test.ts)の契約試験を実行。各DBで計18件成功。

- 期限変更の申請と取り下げ。キーあり・なしの双方で並行取り下げ2回と再送に成功。取り下げ後に同内容を新規申請し、古いキーで再送すると元の取り下げ済みIDを返した。古いキーで理由を変えると409。申請・承認・配送・受信箱・メールキュー・成功イベントの観測状態は再送前後で不変。
- ビュー作成。同じキーの並行送信は201と200、ビューと作成イベントは各1件。後続の再送は同じID、名前変更は409、別キーで同名の新規作成は201。
- キーなしビュー作成の比較実験。隔離DBで同一利用者・プロジェクトから同じ名前と種類を指定して2回並行送信後に1回再送。両DBで全て201、異なるビューIDが3件、作成イベントも3件。現象を仕様として固定しないため、この比較実験は一時試験のみ。旧クライアントの重複リスクを確認。別キーでの同名作成を維持するため、名前での一律排除は避け、呼び出し元のキー保持と必須化時の互換性を先に確認する。

## 第2段階の追加23入口と修正

下表は初回3入口を除く HTTP 19件・MCP 4件。各行のリンクは両DBで実行した契約試験。キーありは同一主体・同一内容での再送を指す。逐次再送と並行送信を区別し、すべての操作で全組合せを試したとは扱わない。

| 入口 | 件数 | 確認した動作 |
|---|---:|---|
| HTTP タスク作成・コメント投稿 | 2 | [HTTP/MCP並行作成](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で同じIDと成功イベント1件、内容変更409、別キーは別ID |
| HTTP セクション・通常承認・ノート作成 | 3 | [共有キー](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で並行送信の一方だけが新規。異なる内容を拒否し、対象の成功イベント1件 |
| HTTP 一括編集 | 1 | [並行編集](../tests/contracts/stage45-29b-bulk-tasks.test.ts)で同じ操作ID。権限変更後の再送も検査 |
| HTTP タスクテンプレート適用 | 1 | [適用](../tests/contracts/stage5a-35-templates.test.ts)で再採番を防止し、MCPとHTTPで同じタスクを取得。別キーでは新規 |
| HTTP メッセージのタスク化 | 1 | [変換](../tests/contracts/phase30b-project-messages.test.ts)で応答を再取得。変換後の編集・非公開移動時に再認可 |
| HTTP 承認回答・再割当・代理登録 | 3 | [承認](../tests/contracts/h2-p1-approval-api.test.ts)で回答の再送、並行再割当の一回性、同じ代理登録の再送とキー衝突を検査 |
| HTTP 依存追加・解除、MCP 依存解除 | 3 | [依存](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で追加ID一致、解除の再送と版不一致を確認。MCPでも削除済みの同じ辺のIDを返す |
| HTTP 添付登録・削除・復元 | 3 | [添付](../tests/contracts/stage3-17-attachments.test.ts)で登録後の同一ID、並行削除と並行復元の初回・再送を確認。復元後の版は3、復元イベント1件 |
| HTTP・MCP ノート更新・版復元・削除 | 6 | [両経路での同時送信と後続再送](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で各操作の初回は1件、成功イベントも各1件 |

### ビュー作成の互換性

[作成処理](../packages/application/src/work/ui-preferences-use-cases.ts)でプロジェクトをロックしてから、キーを省略した場合に限り同じ作成者・名前・種類・フィルター・レイアウト・アイコン・既定指定の現存ビューを検査する。一致時は既定ビュー変更前に409を返す。同じ設定を意図的に複製するときは新しいキーが必要。既存ビューの変更・削除後はこの比較だけで過去の操作を特定できない。

[WebUI](../apps/web/src/workspace/view-tabs-controller.ts)は利用者・ワークスペース・プロジェクト・入力別に未確定キーを保持する。[送信試験](../tests/unit/http-submission.test.ts)で連打、応答喪失、モジュール再読込、利用者切替、成功後の再発行を確認。[HTTP試験](../tests/contracts/stage3-21-preferences-view-tabs.test.ts)ではキーなし並行送信が201と409、後続再送も409で、ビューと作成イベントが1件ずつ。入力を変えると新規作成できる。

### 残る境界

旧クライアントのキーなし操作すべてに同じ結果を返す保証はない。タスク・コメントなどは同じ内容の独立した新規操作もあるため、内容による一律の重複排除は行わない。応答喪失に備え、作成前にキーを発行し再送時にも維持する。実ブラウザの再読込・通信断と画面ごとのキー引き継ぎは第3段階で確認する。

## 第3段階　WebUIの再送と二重送信

同一タブで結果が未確定の操作は、[共通キー管理](../apps/web/src/submission-key.ts)で送信開始から最大15分保持する。保存するのは入力を区別するハッシュ、乱数キー、失効時刻。本文は保存しない。ブラウザ保存が使えない場合はメモリ内に限る。成功または確定した拒否で保持を終了する。

| 対象 | 検証内容 |
|---|---|
| [クイック作成](../tests/e2e/phase2-quick-create.spec.ts) | タスクとノートの各フォームで二重送信。サーバーが201を返してから応答を遮断し、再読込後の再送は同じIDで200、成功後の同一入力は別IDで201。 |
| [セクションと親子行](../tests/e2e/stage45-30-31-shell-list-board.spec.ts) | 送信キューで処理開始時にキーを割り当てる。同名の連続入力を独立して保存し、保存済みの応答喪失後は再読込を挟んでも重複しない。子行の再試行は必須項目の元の値を維持。 |
| [詳細画面](../tests/e2e/phase31c-task-actions.spec.ts) | サブタスクは親・期限・担当者などを含めて識別。NobitaコメントはTimelineKitの送信IDを利用し、保存後の通信断で投稿1回、再読込後もコメント1件。 |
| [承認](../tests/e2e/phase31c-task-actions.spec.ts)・[期限変更](../tests/e2e/h2-p1-approval-extensions.spec.ts) | 初回の送信を503で遮断し、再読込後も同じキーで申請し承認待ちになる。保存後の遅延再送は第2段階の契約試験で確認。 |
| [共通HTTP送信](../tests/unit/http-submission.test.ts) | セッション適用・解除に連動して利用者別に分離。タスク作成、一括編集、セクション、ビュー、テンプレート適用、メッセージ変換、コメント、承認、期限変更を検査。明示キーは呼出元が管理する。 |
| [タイムライン](../tests/e2e/stage3-19-timeline-compact.spec.ts) | セル入力の初回キーを維持して再送。ツールバーの作成は共通HTTP送信を利用。 |

同じタブで同じ内容を再入力した場合、結果不明の間は再送とみなす。タブを閉じた場合、失効後、別の端末からの操作は同じキーの復元対象外。添付のファイル再選択や外部クライアントの再送までWebUIの確認結果を拡張しない。

## 第4段階　横断レビュー・最終受入判定

対象は `c4c32010`。**期限変更の申請は合格。#197 全体は未合格**。第2段階で確認したキー付きの一回性は、キーを送らないクライアントには適用できない。

### 追加実測

SQLite と PostgreSQL 18 の隔離DBで同じ利用者・対象・入力の HTTP POST を2件並行で送り、両応答を受けた後にもう1件送った。各試験は新規データを使用。HTTPステータスと応答中の異なる作成ID数を比較した。下表の結果は両DBで一致。並行送信の応答順は問わない。

| キー省略での操作 | 3回の応答 | 異なる成功ID数 | 使用した契約試験のセットアップ |
|---|---|---:|---|
| タスク・通常コメント・セクション・ノート・通常承認の各作成 | 201 × 3 | 各3 | [appendFixture](../tests/contracts/stage3-19-timeline-dependencies.test.ts) |
| タスクテンプレート適用 | 201 × 3 | 親タスク3 | [テンプレート](../tests/contracts/stage5a-35-templates.test.ts) |
| 同一ファイルの添付 | 201 × 3 | 添付3 | [添付](../tests/contracts/stage3-17-attachments.test.ts) |
| 同一期間・同一相手の代理登録 | 201 × 3 | 委任3 | [代理登録](../tests/contracts/h2-p1-approval-api.test.ts) |
| 同じ元メッセージのタスク化 | 201 × 1、409 × 2 | タスク1 | [メッセージ](../tests/contracts/phase30b-project-messages.test.ts) |

先頭5操作は同一キーでも対照実験を行い、201 × 1、200 × 2、各1 IDを確認した。追加実測は一時的な比較試験。重複成立を正常仕様として固定するテストは残していない。観測対象は作成IDであり、各通知が3通配信されたという意味ではない。

### 受入基準との照合

| 基準 | 判定 | 根拠 |
|---|---|---|
| 期限変更の逐次・並行再送 | 合格 | 第2段階。キーあり・なしの保留中申請が1件。成功イベント・配送と通知キューを観測 |
| 連打 | 合格（期限変更） | [フォームの同時送信](../tests/unit/due-change-retry.test.ts)と第3段階の再送試験 |
| 終了後の新規申請 | 合格 | 取り下げ後は新規作成、旧キーでは元の申請を返す |
| 入口一覧と入口別再送試験 | 未合格 | 26入口の台帳と試験はあるが、上記8入口でキー省略時の重複を確認 |
| 両DBでの実施 | 実施済み | 契約試験各100件、第3段階のブラウザ試験各30件。追加実測でも両DBで同じ未解決事象 |

### 再判定に必要な対応

8入口の呼出元を確認し、キーを送るよう移行した上で、独立した同一内容の作成と再送を区別できない入口はキー必須化を推奨。旧クライアントへの影響を明記する。業務上の一意条件で重複を防ぐ場合は、その範囲と終了後の扱いを決める。各入口でキー省略・同一キー・同一キー別内容・別キーの試験を常設し、行数と関連する副作用を両DBで照合する。名称や本文だけで別操作を統合しない。

## 第5-1段階　8入口の移行契約

HTTP クライアントを先に更新し、次にサーバーを更新する。旧クライアントのキーなし送信は更新後に400となる破壊的変更。公開前にスクリプト・外部クライアントも更新する。対象は次の POST に限定する。共通の Idempotency-Key ヘッダーを推奨。JSON で代替可能な欄は下表に示す。併用時は正規化後の一致が必要。

| 入口（/api/v1 以下） | 本文の代替 | 呼出元と対応 |
|---|---|---|
| P/tasks | idempotencyKey | Web共通送信、クイック作成・一覧・詳細・タイムライン、Workbench、ロールバック検証スクリプト |
| P/sections | idempotencyKey | 一覧・ボード・タイムラインの共通送信 |
| T/comments | idempotencyKey | task-api。タイムライン投稿は別の submissionId 契約 |
| T/approvals | idempotencyKey | タスク詳細の承認フォーム |
| W/notes | ヘッダーのみ | Knowledge、クイック作成、AI要約、bench-stage3 |
| P/task-templates/:templateId/apply | idempotencyKey | テンプレート画面の共通送信 |
| attachments | ヘッダーのみ | multipart。タスク添付、説明、Knowledge |
| approval-delegations | requestKey | 設定の代理登録 |

操作開始時に乱数キーを作り、不明な応答の再送には同じキーと内容を使用。確定後の別操作は新しいキーを使う。MCPの作成ツールは既に必須。期限変更、ビュー、版付き更新、業務アプリ・AI担当者の専用契約は変更しない。内部ユースケースに直接渡す型はHTTP以外でも使うため、必須判定はHTTP境界で実施する。テスト用クライアントの移行と、キーを補わずに送る受入試験を分離する。

## 第5-2〜5-4段階　移行と再判定

- 5-2　Web、検証スクリプト、テスト用クライアントからキーを送信。通常のテスト準備でのキー補完は受入試験のキー省略経路には適用しない。
- 5-3　8入口でキーの省略を400で拒否。詳細は [更新契約](mutation-contracts.md) を参照。期限変更の保留中申請の重複防止は維持。
- 5-4　[タスク・コメント・セクション・ノート・承認](../tests/contracts/stage3-19-timeline-dependencies.test.ts) はキーなし並行送信で成功イベント0件、同一キーの並行・逐次再送でIDと成功イベント各1件、別キーで2件目を確認。
- [添付](../tests/contracts/stage3-17-attachments.test.ts) は保存中の409または確定後の再送を許容し、アップロード成功イベントは1件。[代理登録](../tests/contracts/h2-p1-approval-api.test.ts) は並行時の同一IDと撤回後の再登録、[テンプレート適用](../tests/contracts/stage5a-35-templates.test.ts) は並行時に片方だけが再送となり、親子の採番が重複しないことを検査。

PostgreSQLでノート編集の初回キー確認と版取得の間に別要求が確定し、同じ操作に409を返す事象を確認。編集・版復元とも版不一致時にキーを再確認し、記録があればトランザクションをやり直して通常の指紋・権限検査を通す。HTTPとMCPの同時編集・復元・削除を修正後にPostgreSQLで6回反復して成功。

再判定は対象26入口についてローカル合格。SQLite・PostgreSQL 18とも対象契約試験110件、ブラウザー試験32件が通過。ブラウザー試験はノート競合修正前、修正後は両DBの対象契約試験を再実施。外部クライアントの移行とマージ後のCIは別途確認する。
