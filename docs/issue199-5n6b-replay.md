# Issue 199 第5N-6b段階　優先23操作の再送試験

[第5N-6の分類](issue199-5n6-review.md)で再送識別子があり、従来の共通比較に403・404がなかった23操作を対象とした。判定単位は「指定試験の中で、対象の再送を拒否し、要求前後の業務状態と副作用を比較できたか」。監査の必須性は別に判定する。製品の認可・再送処理は変更していない。

## 既存試験との照合と追加内容

| 操作 | 既存の確認 | 今回の確認 |
|---|---|---|
| [MCP 10件](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 作成・更新の初回成功、HTTPとのキー共有、キー競合、スコープ拒否などが複数の試験に分かれていた | 同じ主体・内容・キーで成功後に再送。業務状態は不変、開示監査のみ1件追加。ワークスペース所属を外した後は404。再送による成功監査・通知・配送の追加なし |
| [AI 7件](../tests/contracts/phase39-cloud.test.ts) | 引き受け後の撤回、停止後の待機・再開・返却、下書き生成の重複防止など | 各操作を一度成功させ、プロジェクトへの許可を空にして同じキーを再送。404、結果・引き受け情報の非返却、依頼・結果・再送記録・AI実行ログの不変と専用拒否監査を照合。生成は模擬ゲートウェイで呼出回数も確認 |
| [タイムライン投稿](../tests/contracts/stage35-task-timeline.test.ts) | 同じ投稿IDで同じ受領情報を取得 | プロジェクト所属解除後に同じ投稿を再送。404、受領情報の非返却、コメント・投稿記録・カーソルの不変 |
| [ノートの版復元](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | HTTPとMCP間での再送結果を確認 | MCPで復元後、所属解除後にHTTPでも同一キーで再送。404、ノート非返却と履歴の不変 |
| [メッセージのタスク化](../tests/contracts/phase30b-project-messages.test.ts) | 作成タスクが閲覧不可のプロジェクトへ移動後に404 | 移動が確定した後を基準に、タスク・メッセージ・採番等の不変を追加 |
| [タスクテンプレート適用](../tests/contracts/stage5a-35-templates.test.ts) | 適用先タスクを非公開プロジェクトへ移動後に404 | タスク・テンプレート・採番等の不変を追加 |
| [フォーム送信](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 同一キーの並行送信、フォーム無効化後の404 | 無効化後の再送でタスク・プロジェクト・採番等が変化しないことを追加 |
| [GitHub配信](../tests/contracts/stage5b-40-dev-flow.test.ts) | 初回の署名拒否と同一配信の再受領 | 正常受領後に同じ配信ID・本文でも署名が無効なら401。リンク・配送・タスクの不変と拒否監査を確認 |

MCP対象は create_note、update_note、restore_note_revision、delete_note、create_task_comment、request_task_approval、create_project_section、apply_task_template、create_task_dependency、delete_task_dependency。AI対象は claim、renew、wait、resume、release、result、draft。

## 判定範囲

- [共通比較](../tests/contracts/rejected-write.ts)の対象に加え、各試験が指定する業務テーブルを比較した。初回作成の成功と再送の成功を区別し、MCPの正当な再送では開示監査の主体・操作・経路・理由も検査した。
- 再送拒否に対応する監査項目まで今回照合したのはAI 7件、MCPのコメント作成・承認依頼・セクション作成3件、GitHub 1件。残り12件を監査済みには数えない。特に他のMCP 7件は今回の所属解除条件で拒否のoutbox行を観測していない。対象解決前の扱い、専用監査の有無と監査要否を次に照合する。
- [ノート復元の実装](../packages/features/knowledge/server/use-cases.ts)は同一キーの再送時に現在の閲覧権限を再判定する。閲覧者への変更後はHTTP 200と idempotentReplay、現在のノートID、履歴を含む状態の不変を検査した。所属解除後はHTTP・MCPとも404を確認した。
- [再送照合](../scripts/control-replay-checks.mjs)を既存ランナーに組み込んだ。従来の150条件には加算せず、両DBで対象操作・応答コード・試験・比較の一致を別集計する。旧記録では23件すべてが未確認となり、終了値1を確認した。

## ローカル検証

対象7ファイルはSQLite・PostgreSQL 18とも68件成功。ノート復元の閲覧者条件を追加後、該当ファイルを両DBで各23件再実行して成功した。型検査、単体1,598件、直接更新台帳、制御台帳も成功。CI用の `node scripts/run-rejection-evidence.mjs` はローカル実行で拒否150条件、成功16操作、再送23操作が一致。GitHub Actions上の実行は未確認。
