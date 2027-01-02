# Issue 199 第5N-11段階　権限拒否の監査6操作

[前段階](issue199-5n10-audit.md)で拒否行の追加がなかった6操作を、[操作台帳](../scripts/control-contracts.mjs)と[拒否条件台帳](../scripts/rejection-contracts.mjs)に登録した。対象は認証済みの利用者が既知の対象に書き込もうとして権限を拒否されたケース。既存の403応答は維持する。

| 操作 | 監査イベント | 対象 |
|---|---|---|
| メンバー追加 | workspace.member.add.denied | 取得できた利用者。メール指定などでIDを確認できない場合はワークスペース |
| 役割変更 | workspace.member.role_update.denied | 所属を確認できた利用者。それ以外はワークスペース |
| メンバー削除 | workspace.member.remove.denied | 同上 |
| 招待作成 | workspace.invitation.create.denied | ワークスペース |
| ブックマーク更新 | task.timeline.bookmark.update.denied | タスク |
| MCPからのタスク完全削除 | task.purge.denied | 削除済みタスク |

- [管理操作](../packages/application/src/work/admin-use-cases.ts)は管理権限の不足を FORBIDDEN とし、最後の管理者を保護する既存の409と区別する。未認証・無効な主体や存在しないワークスペースの扱いは変更しない。[管理試験](../tests/contracts/stage2-12b-admin-members.test.ts)でメール指定による追加と招待の拒否にメールアドレスを残さないことも検査する。
- [ブックマーク](../tests/contracts/stage35-task-timeline.test.ts)は書込権限がなければ FORBIDDEN、書込可能でも閲覧版が古ければ ACCESS_VERSION_MISMATCH とする。閲覧版取得を比較区間の外に置く。版の値やコメント本文は記録しない。
- [完全削除](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts)ではタスクの閲覧が許可され削除権限がない場合を検査する。共有処理なのでHTTPでも同条件で記録される。MCPの閲覧者拒否を今回の登録対象とし、ノートや対象不存在の404は含めない。
- [共通比較](../tests/contracts/rejected-write.ts)は拒否1回ごとに新規の拒否行1件と既存行の保持、主体・対象・ワークスペース・経路・理由・結果を照合する。対象テーブル、通知、配送、成功監査も比較する。メール指定と古い閲覧版は同じ試験内の追加ケースで、台帳上は重複加算しない。

[第5N-9](issue199-5n9-review.md)の129操作中、無変更比較まで確認済みの14操作は前段階と合わせて登録済み。残る115操作は応答のみ57操作と要個別確認58操作。Issue全体の受入は保留する。

## ローカル検証

SQLite・PostgreSQL 18で関連3ファイル各42件成功。対象IDの確認とメール非記録の試験を追加した後、両DBで CI と同じ `node scripts/run-rejection-evidence.mjs` を実行し、拒否164条件、成功16操作、再送23操作がすべて一致した。ビルド、型検査、単体1,604件、監査・直接更新・制御の台帳検査も成功。GitHub Actionsは未実行。
