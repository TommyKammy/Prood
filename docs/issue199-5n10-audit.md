# Issue 199 第5N-10段階　拒否条件8操作の登録と6操作の監査要件

[第5N-9](issue199-5n9-review.md)の129操作のうち、拒否と無変更を確認できた14操作を対象とした。8操作を[拒否条件台帳](../scripts/rejection-contracts.mjs)に登録した。残り6操作の監査は未受入。今回の変更は台帳、照合処理、試験と文書に限定した。

## 登録済み8操作

- [ポートフォリオ](../tests/contracts/stage5b-39-portfolios-capacity.test.ts#L563)の編集・対象プロジェクト変更・削除は閲覧者で403。対象はポートフォリオID。
- [プロジェクトのカスタムフィールド](../tests/contracts/stage5b-38-custom-fields.test.ts#L609)の作成・並べ替え・更新・削除・復元はメンバーで403。作成・並べ替えはプロジェクトID、残りはフィールドID。

各イベント名に .denied は付かない。既存試験で outcome、主体、対象、ワークスペース、経路、理由、拒否1件と業務状態の不変を検証する。従来の認証拒否と重なる3操作を含むため、条件は150から158、操作は127から132、イベント名は75から83に増えた。第5N-9の照合表は当時の登録範囲を指定して再現できるようにした。

## 6操作の判定と推奨契約

以下は認証済み主体が既知の対象への書込みを拒否された条件。今回の試験では403を返して業務状態は保たれる一方、拒否の outbox 行は増えない。6操作とも権限拒否を記録することを推奨する。下記は実装前の提案で、イベント名は未確定。

| 操作 | 確認した条件 | 記録する対象と区別すべき理由 |
|---|---|---|
| [メンバー追加](../packages/application/src/work/admin-use-cases.ts#L1677) | 非管理者による追加 | ワークスペースと検証済み対象ユーザーID。管理権限不足 |
| [役割変更](../packages/application/src/work/admin-use-cases.ts#L1785) | 降格後に変更 | 同上。最後の管理者を保護する409と分ける |
| [メンバー削除](../packages/application/src/work/admin-use-cases.ts#L1941) | 降格後に削除 | 同上。変更と削除の操作名を分ける |
| [招待作成](../packages/application/src/work/admin-use-cases.ts#L2129) | 降格後に招待 | ワークスペースID。招待受諾時の拒否と区別し、メールや招待トークンは残さない |
| [タイムラインのブックマーク更新](../packages/application/src/work/collaboration-use-cases.ts#L2856) | 閲覧者による更新、古い閲覧版 | タスクID。権限不足と閲覧版の失効を区別する。本文や閲覧版の値は残さない |
| [MCPの完全削除](../packages/application/src/work/collaboration-use-cases.ts#L4864) | 閲覧者によるタスクの完全削除 | タスクIDとMCP経路。権限不足を不存在や削除状態の不一致と分ける。ノートの削除は今回の実測外 |

共通項目は操作名・ワークスペース・主体・対象・経路・拒否結果・理由。対象の存在確認前に任意入力を対象IDとして保存しない。拒否を記録しても既存の応答や業務状態を変えず、拒否1件の追加を操作ごとに照合する。ブックマークの閲覧者試験では閲覧版取得を比較区間の外に置き、更新要求だけを照合する。

## 検証

SQLiteとPostgreSQL 18で8操作を含む2試験を再実行。両DBで8条件が一致し、集計時に片側の監査証跡を除くと全8条件が監査不足になった。第5N-9の両DB記録を新台帳で再集計し、拒否158条件、成功16操作、再送23操作の不足0件を確認した。

残る6操作は[管理](../tests/contracts/stage2-12b-admin-members.test.ts#L1115)、[ブックマーク](../tests/contracts/stage35-task-timeline.test.ts#L369)、[完全削除](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L2459)の比較に、一時的に guardRejectedWrite の第3引数を null として拒否行の不変検査を加え、両DBで各3試験が成功した。現状の未記録を将来の合格条件にしないため、計測後に元に戻した。GitHub Actionsは未実行。
