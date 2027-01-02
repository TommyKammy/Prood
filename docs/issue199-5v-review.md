# #199 第5V段階 読取監査8組の試験補強

[第5Uの不足8組](issue199-5u-review.md)について、拒否6組と成功2組を区別し、以下の条件で主体・対象・結果・理由を検査する。インスタンス設定の対象IDと成功時の理由は null を明示する。

| 監査 | 検査条件 |
|---|---|
| admin.accesskit_status.read.denied | [非管理者](../tests/contracts/stage5b-37-accesskit.test.ts#L2506)・instance・拒否・FORBIDDEN |
| instance.signup_policy.read.denied | [管理者権限のない3人](../tests/contracts/stage2-hardening.test.ts#L407)ごとに instance・拒否・FORBIDDEN を1件、全体で3件 |
| attachment.downloaded | [移動後の添付](../tests/contracts/stage3-17-attachments.test.ts#L1208)をメンバーが取得し成功 |
| attachment.download.denied | 同じ添付に対する外部者の取得と削除後のメンバーの取得をそれぞれ NOT_FOUND で拒否。各要求の直後に累積件数と内訳を検査 |
| task.approval.read.denied | [非公開タスクの承認一覧](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L712)の404に対し[メンバー・タスク・拒否・FORBIDDEN](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts#L864) |
| realtime.subscribe.denied | [外部者の購読](../tests/contracts/stage2-13a-worker-retention-sse.test.ts#L2279)・ワークスペース・拒否・FORBIDDEN |
| workspace.search.denied | [閲覧者の非公開プロジェクト検索](../tests/contracts/stage3-22-search-fts.test.ts#L963)で通常語・空文字とも拒否・FORBIDDEN |
| business_app.access.allowed | [連携アプリによる詳細取得](../tests/contracts/stage5a-34-project-lifecycle.test.ts#L1263)で増えた1件の system 主体・アプリID・対象・task.read 成功を検査 |

第5Uの共通比較12組、個別試験12組と合わせて、登録済み29操作・延べ32組の4項目に試験根拠がある。全件が共通比較を通ったという意味ではない。業務データ・通知・配送・成功監査の無変更は別判定とし、第5Uの共通比較未確認136操作を引き続き区別する。

変更した契約試験7ファイルを再実行。SQLite 126件成功・3件スキップ、PostgreSQL 18 129件成功。型検査・操作台帳検査も成功。
