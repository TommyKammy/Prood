# Issue 199 第5N-16段階　拒否Outboxが増えなかった35操作

## 判定の範囲

[第5N-15g](issue199-5n15g-acceptance.md)で確認した35条件は、すべて有効な利用者による所属外ワークスペースへの要求だった。[HTTP試験](../tests/contracts/control-permissions.test.ts)23操作、[MCP試験](../tests/contracts/mcp-sdk-parity.test.ts)12操作。**この35条件では対象組織の拒否Outboxを追加しない**。403の13件も404の22件も、呼出者が入力した組織・対象のIDだけで監査の記録先を選ばない。既存の明示的な追加なし検査を維持する。全社的な認証ログ、運用ログ、別の操作や再送の記録を抑止する規定ではない。

[第5N-11](issue199-5n11-audit.md)と[第5N-13](issue199-5n13-audit.md)の原則に従い、所属または閲覧の成立後に権限不足で拒否される場合は別に判定する。個人設定の本人限定や、見えない対象の除外だけなら対象別の拒否監査は求めない。既知の対象に対する管理・書込拒否では監査が必要。所属だけ確認でき、下位対象の識別を避ける場合は組織単位とする。

## 操作ごとの要件

左の応答は所属外の実測値。右の区分は所属内の別条件に対する要件であり、その試験結果を表さない。リンクは該当する実装。既存は記録処理を確認したもの、追加は該当分岐に記録処理を追加する候補、最小化・永続化は既存処理の見直し、対象外は表の条件では追加不要を示す。

| 操作 | 所属外応答 | 所属外Outbox | 所属内 | 条件と監査対象 |
|---|---:|---|---|---|
| `DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId` | 403 | 追加なし | 追加 | [招待取消の管理権限不足。組織のみ。招待ID・メールは除外](../packages/application/src/work/admin-use-cases.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/disable` | 403 | 追加なし | 追加 | [利用停止の管理権限不足。組織のみ。対象利用者の存在・所属を開示しない](../packages/application/src/work/admin-use-cases.ts) |
| `POST /api/v1/workspaces/:workspaceId/inbox/read-all` | 403 | 追加なし | 対象外 | [本人の表示可能な受信項目だけを処理。不可視項目の除外は個別拒否に数えない](../packages/application/src/work/collaboration-use-cases.ts) |
| `PATCH /api/v1/me/profile` | 403 | 追加なし | 対象外 | [本人の情報。指定組織への所属がない場合は記録先にしない](../packages/application/src/work/profile-use-cases.ts) |
| `PUT /api/v1/me/out-of-office` | 403 | 追加なし | 対象外 | [本人の不在設定。指定組織への所属なし。代理設定の別の拒否条件には適用しない](../packages/application/src/work/profile-use-cases.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 403 | 追加なし | 追加 | [ライブラリ削除の管理権限不足。組織のみ。定義ID・参照先は除外](../packages/application/src/work/custom-fields-use-cases.ts) |
| `DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId` | 403 | 追加なし | 対象外 | [本人の登録解除。対象が見えなくなっても参照先を監査で復元しない](../packages/application/src/work/user-navigation-use-cases.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId` | 403 | 追加なし | 追加 | [ライブラリ変更の管理権限不足。組織のみ。項目・選択肢を除外](../packages/application/src/work/custom-fields-use-cases.ts) |
| `POST /api/v1/workspaces/:workspaceId/custom-fields` | 403 | 追加なし | 追加 | [ライブラリ作成の管理権限不足。組織のみ。定義本文を除外](../packages/application/src/work/custom-fields-use-cases.ts) |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/enable` | 403 | 追加なし | 追加 | [利用再開の管理権限不足。組織のみ。停止操作と区別](../packages/application/src/work/admin-use-cases.ts) |
| `MCP apply_project_template` | 403 | 追加なし | 最小化 | [閲覧者の作成拒否は project.create.denied。組織のみ。作成名・未確認のテンプレートIDを除外](../packages/application/src/work/templates-use-cases.ts) |
| `MCP mark_inbox_read` | 403 | 追加なし | 対象外 | [他人・不可視の受信項目を識別しない。本人の表示可能な項目のみ既読にする](../packages/application/src/work/collaboration-use-cases.ts) |
| `MCP restore_trash_item` | 403 | 追加なし | 既存 | [閲覧可能な削除済みタスクの復元権限不足は task.restore.denied。対象はタスク。ノートは別条件](../packages/application/src/work/collaboration-use-cases.ts) |
| `PATCH /api/v1/projects/:projectId/lead` | 404 | 追加なし | 既存 | [閲覧後の管理権限不足は project.updated の拒否。プロジェクトのみ](../packages/application/src/work/admin-use-cases.ts) |
| `POST /api/v1/projects/:projectId/statuses` | 404 | 追加なし | 既存 | [閲覧後の管理権限不足は project.status.created の拒否。プロジェクトのみ](../packages/application/src/work/admin-use-cases.ts) |
| `DELETE /api/v1/tasks/:taskRef/followers/:userId` | 404 | 追加なし | 追加 | [他者を外す書込権限不足。タスクのみ。本人による解除と区別](../packages/application/src/work/task-followers-use-cases.ts) |
| `DELETE /api/v1/tasks/:taskRef/reactions/:emoji` | 404 | 追加なし | 追加 | [書込権限不足。タスクのみ。絵文字を除外](../packages/application/src/work/task-reactions-use-cases.ts) |
| `POST /api/v1/tasks/:taskRef/comments/:commentId/reactions` | 404 | 追加なし | 追加 | [書込権限不足。タスクのみ。未確認のコメントID・絵文字を除外](../packages/application/src/work/task-reactions-use-cases.ts) |
| `POST /api/v1/tasks/:taskRef/followers` | 404 | 追加なし | 追加 | [書込権限不足・追加先の閲覧不可。タスクのみ。追加先利用者を識別しない](../packages/application/src/work/task-followers-use-cases.ts) |
| `PUT /api/v1/tasks/:taskRef/followers/me` | 404 | 追加なし | 対象外 | [本人の購読設定。タスク閲覧不可のときは対象を秘匿](../packages/application/src/work/task-followers-use-cases.ts) |
| `PATCH /api/v1/workspaces/:workspaceId/notifications/preferences` | 404 | 追加なし | 対象外 | [所属する組織での本人の通知設定。所属外では設定内容・宛先を残さない](../packages/application/src/work/notification-use-cases.ts) |
| `PUT /api/v1/projects/:projectId/overview` | 404 | 追加なし | 追加 | [閲覧後の管理権限不足。プロジェクトのみ。概要・リンクを除外](../packages/application/src/work/overview-use-cases.ts) |
| `PUT /api/v1/workspaces/:workspaceId/portfolio-memberships` | 404 | 追加なし | 永続化 | [閲覧者の構成変更を一括拒否。業務更新を全て戻し、確認済み組織に一要求一件。案件一覧を除外](../packages/application/src/work/portfolios-use-cases.ts) |
| `DELETE /api/v1/project-templates/:templateId` | 404 | 追加なし | 追加 | [管理者・編集可能な作成者以外の削除拒否。所属確認済みの組織のみ](../packages/application/src/work/templates-use-cases.ts) |
| `PATCH /api/v1/project-templates/:templateId` | 404 | 追加なし | 追加 | [管理者・編集可能な作成者以外の変更拒否。組織のみ。複製元を除外](../packages/application/src/work/templates-use-cases.ts) |
| `MCP complete_project_cycle` | 404 | 追加なし | 既存 | [閲覧後の書込拒否は project.cycle.complete.denied。プロジェクトのみ](../packages/application/src/work/dev-flow-use-cases.ts) |
| `MCP create_portfolio` | 404 | 追加なし | 既存 | [閲覧者の作成拒否は portfolio.create の拒否。組織のみ](../packages/application/src/work/portfolios-use-cases.ts) |
| `MCP create_project_cycle` | 404 | 追加なし | 既存 | [閲覧後の書込拒否は project.cycle.create.denied。プロジェクトのみ](../packages/application/src/work/dev-flow-use-cases.ts) |
| `MCP decide_triage_task` | 404 | 追加なし | 既存 | [閲覧後の書込拒否は task.triage.decide.denied。プロジェクトのみ](../packages/application/src/work/dev-flow-use-cases.ts) |
| `MCP delete_task_recurrence` | 404 | 追加なし | 既存 | [閲覧後の書込拒否は task_recurrence.denied。タスクのみ。削除を区別](../packages/application/src/work/recurrence-use-cases.ts) |
| `MCP set_portfolio_projects` | 404 | 追加なし | 既存 | [閲覧者の単体変更拒否は portfolio.projects.update。確認済みポートフォリオのみ](../packages/application/src/work/portfolios-use-cases.ts) |
| `MCP update_custom_field` | 404 | 追加なし | 最小化 | [管理権限不足は project.custom_field.update の拒否。確認済みプロジェクトのみ](../packages/application/src/work/custom-fields-use-cases.ts) |
| `MCP upsert_task_recurrence` | 404 | 追加なし | 既存 | [閲覧後の書込拒否は task_recurrence.denied。タスクのみ。登録・更新を区別](../packages/application/src/work/recurrence-use-cases.ts) |
| `MCP upsert_user_capacity` | 404 | 追加なし | 最小化 | [本人以外の編集等の権限不足は user_capacity.update の拒否。組織のみ。未確認の利用者IDを除外](../packages/application/src/work/portfolios-use-cases.ts) |
| `POST /api/v1/projects/:projectId/similar-tasks` | 404 | 追加なし | 対象外 | [読取専用。閲覧できない候補を除外し、検索文・候補・件数を記録しない](../packages/application/src/work/dev-flow-use-cases.ts) |

## 所属内での実装・受入順

1. **既存処理の見直し4操作**。テンプレート適用は閲覧者拒否の時点で未解決のテンプレートIDと入力名を残さない。プロジェクトのカスタムフィールド変更では、定義照合前に渡されたフィールドIDを対象にせず、確認済みプロジェクトを対象にする。稼働枠変更では対象利用者の所属確認より前に拒否するため、確認済み組織を対象にする。これら3件は認可順序を変えずに記録を最小化する。
   ポートフォリオ一括変更は単体変更と異なり、setProjectsInTx の拒否後に RollbackWorkResultError を送出する。[トランザクション境界](../packages/application/src/work/shared.ts)で拒否記録まで戻る可能性がある。まず実在する案件に閲覧者が一括変更を要求し、処理完了後に拒否1件・業務変更0件を両DBで確認する。欠落時は書込前の一括認可などで拒否記録を保持する。版競合・入力不正を権限拒否に含めない。
2. **監査追加候補13操作**。組織管理6（招待取消、利用停止・再開、ライブラリ3）、プロジェクト関連3（概要、テンプレート変更・削除）、タスク関連4（他者のフォロー追加・解除、リアクション2）。先に有効な所属内の権限不足を再現し、既存の共通処理による記録の有無を確認する。記録済みなら二重追加しない。インスタンス管理者の特例や本人操作を通常の権限不足として扱わない。
3. **既存処理10操作**。記録処理の存在と永続化は区別する。既存試験を優先して照合し、成功と同じイベント名を使う場合は操作名・拒否結果も検査する。共通処理をHTTPで検査済みでも、MCPの主体・経路の検査結果には代用しない。
4. **追加対象外8操作**。本人限定・対象秘匿・読取の条件に限定する。既存の所属外試験と無変更比較を維持し、別の拒否条件を免除しない。

### 共通の受入条件

- 現在の35条件は[権限拒否台帳](../scripts/control-permission-checks.mjs)の明示的な追加なし検査を保持する。所属内は別の条件として登録し、同じ操作の既存条件を上書きしない。現行台帳は操作キーが一意なので、複数条件の照合は条件別に区別できる形にする。
- 有効な版・入力・主体と実在する対象で試験する。所属内の記録必須条件では要求ごとに拒否1件、既存行の保持、主体・経路・操作・対象種別とID・結果・理由を検査。通常の権限不足とAccessKitの明示拒否を区別する。入力本文・未確認の識別子・秘匿対象の存在を示す情報を付加しない。
- どちらの条件でも業務表、通知・配送、再送記録、成功監査の無変更を比較する。利用停止ではセッション取消の呼出し、一括更新では部分反映がないことも検査する。SQLiteとPostgreSQL 18の両方を要求する。

この段階は要件判定。所属外の実測は第5N-15g、所属内はコード照合に基づく。上記の追加実装と実行時の再検証は未実施。

実装後の判定は[第5N-20の横断検証](issue199-5n20-acceptance.md)を参照。
