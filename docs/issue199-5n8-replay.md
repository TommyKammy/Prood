# Issue 199 第5N-8段階　再送識別子23操作と元記録版1操作

[第5N-7の残り24操作](issue199-5n7-acceptance.md)を対象とした。識別子を使う操作では、同じ主体による初回成功後に所属・許可を変更し、同じ要求を再送する。元記録の状態通知は版の順序で判定する。初回から拒否された例や、単なるキーの重複だけでは代用しない。

| 操作 | 件数 | 条件・検証先 |
|---|---:|---|
| HTTP ノート作成・更新・削除 | 3 | [所属解除後の再送](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で404、note.read.denied。作成済みのノートIDに照合。 |
| HTTP タスクコメント・承認依頼・セクション作成 | 3 | [同じ再送試験](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で404。タスクまたはプロジェクトに対する操作別の拒否監査。 |
| HTTP 依存関係の追加・削除 | 2 | [同じ再送試験](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で404、起点タスクの task.read.denied。 |
| HTTP・MCP ビュー作成、タスク作成 | 4 | [同じ再送試験](../tests/contracts/stage3-19-timeline-dependencies.test.ts)で404。ビューはプロジェクト、タスクは作成済みタスクの閲覧拒否。 |
| 添付アップロード・削除・復元 | 3 | [添付](../tests/contracts/stage3-17-attachments.test.ts)で正当な再送を確認後、所属解除で404。アップロードの解決不能時は対象なし、削除・復元では添付IDを記録。 |
| 代理承認の委任・再割当 | 2 | [承認API](../tests/contracts/h2-p1-approval-api.test.ts)で所属解除後403。委任先と承認依頼IDを区別。 |
| 承認回答・期限変更取下げ | 2 | [期限変更API](../tests/contracts/i1a-u01-due-change-http.test.ts)で所属解除後に回答は403、取下げは404。 |
| 期限変更依頼 | 1 | [既存試験](../tests/contracts/i1a-u01-due-change-http.test.ts)を再利用。閲覧者への変更後403。off・shadow・dualの3モードで確認。 |
| タスク一括編集 | 1 | [一括更新](../tests/contracts/stage45-29b-bulk-tasks.test.ts)で閲覧可能な降格後は200、非公開プロジェクトからの除外後は404。 |
| MCP 変更セット申請 | 1 | [変更セット](../tests/contracts/i1b-change-set-u02.test.ts)で同一操作IDの再取得を確認。所属解除後はツールエラーと先頭タスクへの拒否監査。 |
| 業務アプリのタスク作成 | 1 | [連携API](../tests/contracts/stage5a-34-project-lifecycle.test.ts)で対象プロジェクトの許可を撤回後404。元記録リンク・要求記録・採番も比較。 |
| 元記録の状態通知 | 1 | [連携API](../tests/contracts/stage5a-34-project-lifecycle.test.ts)で同版同内容・旧版は200。アクセス許可の記録だけが増え、業務状態は不変。同版異内容は409と VERSION_CONFLICT。 |

## 修正と判定範囲

- [添付](../packages/application/src/attachments.ts)の削除・復元では、保存された結果を返す前の拒否に監査がなかった。初回と再送で所有対象の権限確認と拒否監査を共通化した。キーの内容不一致は引き続き409とする。
- [ビュー](../packages/application/src/work/ui-preferences-use-cases.ts)は取得できたプロジェクトの閲覧を拒否したときに project.read.denied を記録する。ロック付きの共通処理を通る他の操作にも適用される。対象が存在しない場合の404は変えない。
- 拒否時は[共通比較](../tests/contracts/rejected-write.ts)で対象テーブル・通知・配送・成功監査などの不変と、拒否イベントの主体・対象・経路・理由・件数を確認する。外部ストレージの全オブジェクトや外部配送先の照合は含まない。
- 第5N-6の優先23操作の自動照合とは別に、今回は契約試験内で確認した。既存の再送照合スクリプトの件数は23のまま。全431操作の最終受入は保留する。

## ローカル検証

SQLite・PostgreSQL 18で関連8ファイル各143件が成功した。両DBの実行記録から同じ操作・拒否コード・試験名・監査イベント名の組を照合し、24操作すべてに一致を確認した。初回拒否も同じ試験内にある場合は、この一致だけで再送とは判断せず、試験内の呼び出し順と検査内容も確認した。ビルド、型検査、単体1,598件、監査台帳、直接更新台帳、制御台帳の検査も成功した。GitHub Actionsは未実行。
