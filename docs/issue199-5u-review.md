# #199 第5U段階 読取・購読の拒否時の無変更と必須監査

[158操作の判定表](issue199-5u-operations.md) は第5Tの両DBの成功記録を再集計した。対象は読取・購読のみ。**最終受入は保留**。

## 適用範囲

公開9操作は権限拒否の比較対象外。公開項目・別名・キャッシュの検査は[第5T](issue199-5t-operations.md)を維持する。保護対象149操作は拒否時に無変更を要求する。成功時に対象を除外する仕様では、表示範囲・件数・ページ境界を別に検査する。正常な空一覧に403を要求しない。

- 13操作で少なくとも一条件の共通比較あり。全拒否条件の合格を意味しない。ダッシュボード2操作は拒否監査の増分ゼロも確認した。
- 110操作は403または404の両DB共通応答あり。存在しない対象の404も含み得るので、有効な対象を使う拒否例を優先して比較する。
- 26操作は401・403・404の両DB共通例がない。絞り込み・専用APIの400や429もここに含む。認証入口の共通試験と操作固有の条件を分ける。以上136操作は共通比較未確認であり、新規試験136件が必要という判定ではない。

[共通比較](../tests/contracts/rejected-write.ts)では、対象表に加え、リアルタイム・活動・タイムライン・受信箱・メール・通知設定・自動化／ワークフロー／タスク配送・再送記録・成功outboxと対応する業務データの行数と内容を固定する。操作別の追加対象は以下の通り。登録済み比較でも対象表の全網羅は別途確認する。

| 区分 | 追加で固定する対象 |
|---|---|
| 本人限定 | 本人と別人の設定、既読、保存条件、個人データ |
| 役割・設定 | 所属、役割、権限、設定、監査の出力状態 |
| 対象秘匿 | 対象本体、親子関係、添付、承認、履歴 |
| 一覧・集計 | 表示対象と除外対象双方の元データ、所属、保存ビュー |
| 連携・AI | 元記録リンク、タスク、依頼、引受、結果、許可 |
| 購読取消 | 業務データに加え拒否後の購読成立・配信がないこと |

認証失敗、頻度制限、拒否監査は契約で許した差分だけを認める。worker_audit は個別に件数・集約を確認する。監査欄の空白は免除の根拠にしない。

## 登録監査29操作・延べ32組

操作とイベントの組で数える。同じ監査名の別操作への流用は不可。主体・対象・結果・理由の4項目を照合する。成功時の理由は null を含む。

- 共通比較12組。両DBの同一ファイル・試験名・応答・イベントが一致。承認一覧の403と404は同じ組で、プロジェクトのタスク一覧は認証失敗と閲覧拒否の2組。
- 個別試験で4項目を確認した12組。共通比較と異なり、複数要求の後にまとめて検査する例を含み、要求単位の増分や無変更までは保証しない。

| 個別試験 | 4項目を確認した監査 |
|---|---|
| [承認](../tests/contracts/i1b-change-set-u02.test.ts#L690) | 承認スナップショット |
| [共同作業](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L862) | コメント、活動、タイムライン、提出物 |
| [設定](../tests/contracts/dev-settings-issue-keys.test.ts#L586) | ワークスペース設定、開発設定 |
| [セクション](../tests/contracts/stage45-28-project-sections.test.ts#L952) | セクション一覧 |
| [検索](../tests/contracts/stage5a-34-project-lifecycle.test.ts#L2150)・[プロジェクト](../tests/contracts/stage5a-34-project-lifecycle.test.ts#L2339) | タスク検索、プロジェクト一覧・詳細 |
| [出力](../tests/contracts/stage5b-37-accesskit.test.ts#L4602) | 監査エクスポート成功 |

### 補強対象8組

| 監査 | 既存根拠と追加確認 |
|---|---|
| admin.accesskit_status.read.denied | [主体・結果・理由](../tests/contracts/stage5b-37-accesskit.test.ts#L2506)に対象を追加 |
| instance.signup_policy.read.denied | [件数・主体・結果](../tests/contracts/stage2-hardening.test.ts#L421)に対象・理由を追加 |
| attachment.download.denied / attachment.downloaded | [件数](../tests/contracts/stage3-17-attachments.test.ts#L766)やプロジェクト帰属に加え要求別に4項目を確認 |
| task.approval.read.denied | [実装](../packages/application/src/work/collaboration-use-cases.ts)に対応する読取拒否の明示的な監査検査を追加。承認申請の拒否は別操作 |
| realtime.subscribe.denied | [対象・主体・結果](../tests/contracts/stage2-13a-worker-retention-sse.test.ts#L2279)に理由を追加 |
| workspace.search.denied | [種類・操作・結果](../tests/contracts/stage3-22-search-fts.test.ts#L971)に主体・対象・理由を追加 |
| business_app.access.allowed | [詳細取得時の件数増分・対象・結果](../tests/contracts/stage5a-34-project-lifecycle.test.ts#L1258)に連携主体・理由を追加 |

次はこの8組から補強する。個別試験の判定はソースレビュー。自動検査は登録組の一致と共通比較の再現を担当する。第5Tと同じトレースで以下を実行する。

```sh
node scripts/control-read-effects.mjs "$TRACE_DIR" | diff -u docs/issue199-5u-operations.md -
```
