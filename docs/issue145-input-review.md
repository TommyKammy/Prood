# #145 第1段階　作成・更新要求の入力検証

[Issue #145](https://github.com/TommyKammy/Prood/issues/145) の C-05d を対象とする。基準は main の `5795189e`。**第1段階では未受入**。現在の判定は[第4段階の受入結果](issue145-acceptance.md)を参照。下記の件数は入口の数であり、試験合格数ではない。

## 両DBで再現した差分

SQLite と PostgreSQL 18 の隔離DBで、既存の正常系の要求に未知の項目 `unexpected145=dummy` だけを追加した。以下は一時的な試験用コピーでの観察結果。既存の成功期待値を使い、無視された場合に処理が実際に成立することを確認した。恒久的な拒否試験は第2段階で追加する。

| 操作 | 変更した入力と再現元 | 観察結果 | 次の判定 |
|---|---|---|---|
| 委任取消 | [承認HTTP](../tests/contracts/h2-p1-approval-api.test.ts) の所有者による revoke の DELETE に JSON を付加 | 200、取消成立、再送も成功 | 400、委任維持、取消イベントなし |
| 添付登録 | [添付HTTP](../tests/contracts/stage3-17-attachments.test.ts) の FormData に追加し uploads, lists のケースを実行 | 登録・一覧・取得成功 | 400、DB・ストレージ・イベントに追加なし |
| 初期管理者作成 | [管理HTTP](../tests/contracts/stage2-12b-admin-members.test.ts) の bootstrapRes の URL に追加 | 201、管理者作成 | 400、ユーザー追加・トークン消費なし |
| 招待受諾 | 同じ管理試験の acceptInvitation の URL に追加 | 201、所属成立 | 400、所属追加・招待消費なし |
| AI引き受け | [worker harness](../tests/contracts/worker-job-harness.ts) で job を作り、有効な資格で claim の URL に追加 | 401 INVALID_WORKER_AUTH | 有効な認証で未知の項目なら400。認証失敗の扱いは維持 |
| AI引き受け | 同じ job の claim の JSON に追加 | 400 INVALID_INPUT、項目名なし。続く正常な claim は成功 | 400、値を含めず項目名を返す |

初期管理者作成と招待受諾はユーザー・所属を書き込むため対象候補に含めた。認証部品に任せるログイン等とは分ける。AI側は [worker ルート](../apps/server/src/routes/workers.ts) が検索条件付きの要求を混合認証扱いにし、UnknownInputFields を汎用エラーに変換している。資格情報を検索条件で渡す要求まで許可しない。

## 入口の数え方

[更新入口一覧](mutation-inventory.md) と同じ [登録箇所の走査](../scripts/mutation-inventory.mjs) を使い、メソッドとパスまたはツール名ごとに分類した。POST 104、PATCH 28、PUT 21、DELETE 32、MCP 42 の計227。ループ展開・別名を別入口とし、認証と出力専用も母数に残した。台帳外の認証交換は数えない。

| 分類 | 件数 | 確認範囲と残作業 |
|---|---:|---|
| 共通JSON検査 | 154 | 登録内146と work.ts の共通ハンドラー経由8。出力専用5とパスワード再設定1を含む。トップレベルの許可項目指定を確認。操作別・入れ子・動的キー・項目別権限は別途検査 |
| 本文を読まない | 24 | 委任取消で再現。残り23件も非空本文の扱いを確認。正常な本文なし要求を維持し、Content-Length だけに依存しない |
| 個別処理 | 7 | 添付、CSV、ルール公開、業務連携2、GitHub受信、workerトークン。外部仕様と認証の境界を下表で区別 |
| MCP | 42 | [defineTool](../packages/integrations/mcp-sdk/src/tool-registry.ts) は更新用 ZodObject に strict を適用。変換済みスキーマや子オブジェクトまでの保証はない。全ツールを実際のパーサーで照合する |

[共通検査](../apps/server/src/middleware.ts) はセッション付き変更要求の検索条件を検査する。業務連携2件は独自に検索条件を拒否する。許可名の誤用や条件分岐もあるので、共通関数を通ることだけで合格としない。[項目一覧の単体試験](../tests/unit/mutation-fields.test.ts) は読取関数への引数を検査するため、読取自体がない経路を検出しない。

## 完了までの作業

1. 第2段階で上記6例を拒否試験に変え、本文なし24件と worker の6操作を表形式で検査する。フォームは workspaceId、ownerType、ownerId、filename、file のみを許可。既存画面の [添付](../apps/web/src/task-api.ts) と [委任取消](../apps/web/src/approval-delegations-section.ts) の送信形を確認済み。公開前に他のクライアントの空オブジェクト送信も調べる。
2. 第3段階で業務入口ごとに正常な要求へ未知の本文・検索項目を別々に加える。入れ子、カスタム項目、配列の末尾、一括更新、MCP 引数、CSV ヘッダーを含める。権限外の既知項目と許可項目の混在は別ケースにし、対象・版・承認・成功イベント・通知が不変で、拒否監査に対象と理由が残ることを確認。応答には項目名だけを示す。新規入口の検査漏れは台帳との集合比較で検出する。
3. 第4段階で両DB、画面、[管理CLI](../apps/server/src/index.ts) の正常系を確認する。CLI は直接サービスを呼ぶ経路も区別する。適用外の根拠と各入口の試験を紐付け、未確認をゼロにして受入判定する。

第1段階の通常試験は mutation-fields・mutation-inventory の8件、i1a-u01-due-change-http・h2-p1-approval-api・stage3-17-attachments・stage2-12b-admin-members・phase37-f-acceptance の各DB35件が成功。これらは既存動作の基準であり、全入口での拒否や画面・CLIの動作は未確認。

## 入口別の検査経路

基準コミット時点の静的分類。要確認は未実証を表す。各リンクは登録箇所を指す。

| 入口 | 本文・引数 | 補足 |
|---|---|---|
| [`DELETE /api/v1/approval-delegations/:delegationId`](../apps/server/src/routes/collaboration.ts#L1289) | 本文なし | 未知本文を無視（再現） |
| [`DELETE /api/v1/attachments/:attachmentId`](../apps/server/src/routes/attachments.ts#L340) | 共通JSON | — |
| [`DELETE /api/v1/notes/:noteId`](../apps/server/src/routes/notes.ts#L331) | 共通JSON | — |
| [`DELETE /api/v1/project-templates/:templateId`](../apps/server/src/routes/work.ts#L1758) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId`](../apps/server/src/routes/work.ts#L1253) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/custom-fields/:fieldId`](../apps/server/src/routes/work.ts#L2192) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/cycles/:cycleId`](../apps/server/src/routes/dev-flow.ts#L153) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/dashboard/layout`](../apps/server/src/routes/dashboard.ts#L100) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/github-webhook`](../apps/server/src/routes/dev-flow.ts#L334) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/members/:userId`](../apps/server/src/routes/admin.ts#L717) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/messages/:messageId`](../apps/server/src/routes/messages.ts#L166) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji`](../apps/server/src/routes/messages.ts#L307) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId`](../apps/server/src/routes/messages.ts#L260) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji`](../apps/server/src/routes/messages.ts#L347) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/schedules/:jobId`](../apps/server/src/routes/schedules.ts#L105) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/projects/:projectId/sections/:sectionId`](../apps/server/src/routes/work.ts#L1123) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/statuses/:statusId`](../apps/server/src/routes/work.ts#L814) | 共通JSON | — |
| [`DELETE /api/v1/projects/:projectId/views/:tabId`](../apps/server/src/routes/ui-preferences.ts#L207) | 共通JSON | — |
| [`DELETE /api/v1/task-templates/:templateId`](../apps/server/src/routes/work.ts#L1594) | 共通JSON | — |
| [`DELETE /api/v1/tasks/:taskId/recurrence`](../apps/server/src/routes/work.ts#L1857) | 共通JSON | — |
| [`DELETE /api/v1/tasks/:taskRef`](../apps/server/src/routes/work.ts#L874) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/tasks/:taskRef/comments/:commentId`](../apps/server/src/routes/collaboration.ts#L175) | 共通JSON | — |
| [`DELETE /api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji`](../apps/server/src/routes/collaboration.ts#L428) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId`](../apps/server/src/routes/work.ts#L974) | 共通JSON | — |
| [`DELETE /api/v1/tasks/:taskRef/followers/:userId`](../apps/server/src/routes/collaboration.ts#L291) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/tasks/:taskRef/reactions/:emoji`](../apps/server/src/routes/collaboration.ts#L371) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId`](../apps/server/src/routes/work.ts#L2071) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId`](../apps/server/src/routes/admin.ts#L597) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId`](../apps/server/src/routes/work.ts#L1434) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/members/:userId`](../apps/server/src/routes/admin.ts#L407) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/portfolios/:portfolioId`](../apps/server/src/routes/portfolios.ts#L197) | 本文なし | 非空本文を要確認 |
| [`DELETE /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId`](../apps/server/src/routes/collaboration.ts#L965) | 本文なし | 非空本文を要確認 |
| [`MCP apply_project_template`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1332) | MCP | — |
| [`MCP apply_task_template`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1274) | MCP | — |
| [`MCP complete_project_cycle`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3336) | MCP | — |
| [`MCP complete_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2437) | MCP | — |
| [`MCP create_custom_field`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2962) | MCP | — |
| [`MCP create_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2785) | MCP | — |
| [`MCP create_portfolio`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3110) | MCP | — |
| [`MCP create_project_cycle`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3301) | MCP | — |
| [`MCP create_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1537) | MCP | — |
| [`MCP create_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L982) | MCP | — |
| [`MCP create_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1876) | MCP | — |
| [`MCP create_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2177) | MCP | — |
| [`MCP create_task_dependency`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2044) | MCP | — |
| [`MCP decide_task_approval`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2397) | MCP | — |
| [`MCP decide_triage_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3398) | MCP | — |
| [`MCP delete_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2853) | MCP | — |
| [`MCP delete_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1667) | MCP | — |
| [`MCP delete_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1119) | MCP | — |
| [`MCP delete_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2247) | MCP | — |
| [`MCP delete_task_dependency`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2086) | MCP | — |
| [`MCP delete_task_recurrence`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1496) | MCP | — |
| [`MCP mark_inbox_read`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2695) | MCP | — |
| [`MCP move_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2477) | MCP | — |
| [`MCP purge_trash_item`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2577) | MCP | — |
| [`MCP reorder_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1617) | MCP | — |
| [`MCP reorder_project_views`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1088) | MCP | — |
| [`MCP request_task_approval`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2303) | MCP | — |
| [`MCP request_task_change_set`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2343) | MCP | — |
| [`MCP restore_note_revision`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2905) | MCP | — |
| [`MCP restore_trash_item`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2551) | MCP | — |
| [`MCP set_portfolio_projects`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3151) | MCP | — |
| [`MCP set_task_custom_fields`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3058) | MCP | — |
| [`MCP start_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2122) | MCP | — |
| [`MCP update_custom_field`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3008) | MCP | — |
| [`MCP update_note`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2820) | MCP | — |
| [`MCP update_project`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1176) | MCP | — |
| [`MCP update_project_section`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1580) | MCP | — |
| [`MCP update_project_view`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1033) | MCP | — |
| [`MCP update_task`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1944) | MCP | — |
| [`MCP update_task_comment`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L2213) | MCP | — |
| [`MCP upsert_task_recurrence`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L1420) | MCP | — |
| [`MCP upsert_user_capacity`](../packages/integrations/mcp-sdk/src/tool-registry.ts#L3246) | MCP | — |
| [`PATCH /api/v1/admin/settings/signup-policy`](../apps/server/src/routes/admin.ts#L247) | 共通JSON | — |
| [`PATCH /api/v1/me/preferences`](../apps/server/src/routes/ui-preferences.ts#L50) | 共通JSON | — |
| [`PATCH /api/v1/me/profile`](../apps/server/src/routes/profile.ts#L41) | 共通JSON | — |
| [`PATCH /api/v1/notes/:noteId`](../apps/server/src/routes/notes.ts#L307) | 共通JSON | — |
| [`PATCH /api/v1/project-templates/:templateId`](../apps/server/src/routes/work.ts#L1727) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId`](../apps/server/src/routes/work.ts#L1172) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/custom-fields/:fieldId`](../apps/server/src/routes/work.ts#L2169) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/cycles/:cycleId`](../apps/server/src/routes/dev-flow.ts#L97) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/dev-settings`](../apps/server/src/routes/work.ts#L758) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/lead`](../apps/server/src/routes/admin.ts#L747) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/members/:userId`](../apps/server/src/routes/admin.ts#L681) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/messages/:messageId`](../apps/server/src/routes/messages.ts#L122) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/messages/:messageId/replies/:replyId`](../apps/server/src/routes/messages.ts#L237) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/schedules/:jobId`](../apps/server/src/routes/schedules.ts#L76) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/sections/:sectionId`](../apps/server/src/routes/work.ts#L1057) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/statuses/:statusId`](../apps/server/src/routes/work.ts#L785) | 共通JSON | — |
| [`PATCH /api/v1/projects/:projectId/views/:tabId`](../apps/server/src/routes/ui-preferences.ts#L179) | 共通JSON | — |
| [`PATCH /api/v1/task-templates/:templateId`](../apps/server/src/routes/work.ts#L1567) | 共通JSON | — |
| [`PATCH /api/v1/tasks/:taskRef`](../apps/server/src/routes/work.ts#L491) | 共通JSON | 共通ハンドラー |
| [`PATCH /api/v1/tasks/:taskRef/comments/:commentId`](../apps/server/src/routes/collaboration.ts#L144) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/ai/settings`](../apps/server/src/routes/ai.ts#L161) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/business-apps/:appId`](../apps/server/src/routes/admin.ts#L112) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId`](../apps/server/src/routes/work.ts#L2051) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/members/:userId`](../apps/server/src/routes/admin.ts#L371) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/notifications/preferences`](../apps/server/src/routes/notifications.ts#L62) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/portfolios/:portfolioId`](../apps/server/src/routes/portfolios.ts#L167) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/settings`](../apps/server/src/routes/work.ts#L684) | 共通JSON | — |
| [`PATCH /api/v1/workspaces/:workspaceId/tasks/:taskRef`](../apps/server/src/routes/work.ts#L643) | 共通JSON | 共通ハンドラー |
| [`POST /api/integrations/v1/tasks`](../apps/server/src/routes/integration-tasks.ts#L94) | 個別 | 業務連携の独自検査 |
| [`POST /api/integrations/v1/tasks/:id/source-state`](../apps/server/src/routes/integration-tasks.ts#L67) | 個別 | 業務連携の独自検査 |
| [`POST /api/v1/approval-delegations`](../apps/server/src/routes/collaboration.ts#L1241) | 共通JSON | — |
| [`POST /api/v1/approval-requests/:requestId/answer`](../apps/server/src/routes/collaboration.ts#L1124) | 共通JSON | — |
| [`POST /api/v1/approval-requests/:requestId/reassign`](../apps/server/src/routes/collaboration.ts#L1169) | 共通JSON | — |
| [`POST /api/v1/attachments`](../apps/server/src/routes/attachments.ts#L131) | 個別 | 未知フォーム項目を無視（再現） |
| [`POST /api/v1/attachments/:attachmentId/restore`](../apps/server/src/routes/attachments.ts#L391) | 共通JSON | — |
| [`POST /api/v1/auth/password-reset/complete`](../apps/server/src/routes/admin.ts#L206) | 共通JSON | 認証系として別扱い |
| [`POST /api/v1/bootstrap/admin`](../apps/server/src/routes/admin.ts#L140) | 共通JSON | 未知の検索項目を無視（再現） |
| [`POST /api/v1/due-change-requests/:operationId/withdraw`](../apps/server/src/routes/collaboration.ts#L1052) | 共通JSON | — |
| [`POST /api/v1/invitations/accept`](../apps/server/src/routes/admin.ts#L162) | 共通JSON | 未知の検索項目を無視（再現） |
| [`POST /api/v1/notes/:noteId/revisions/:revisionId/restore`](../apps/server/src/routes/notes.ts#L389) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/archive`](../apps/server/src/routes/work.ts#L1199) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/automation/:rule`](../apps/server/src/routes/automation.ts#L29) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/clone`](../apps/server/src/routes/work.ts#L1334) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/csv-exports`](../apps/server/src/routes/work.ts#L1883) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/csv-exports/:exportId/download`](../apps/server/src/routes/work.ts#L1934) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/csv-exports/:exportId/generate`](../apps/server/src/routes/work.ts#L1908) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/custom-fields`](../apps/server/src/routes/work.ts#L2125) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/custom-fields/:fieldId/restore`](../apps/server/src/routes/work.ts#L2237) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/cycles`](../apps/server/src/routes/dev-flow.ts#L74) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/cycles/:cycleId/complete`](../apps/server/src/routes/dev-flow.ts#L125) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/dev-settings/enable`](../apps/server/src/routes/work.ts#L731) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/members`](../apps/server/src/routes/admin.ts#L650) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages`](../apps/server/src/routes/messages.ts#L83) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages/:messageId/convert-to-task`](../apps/server/src/routes/messages.ts#L190) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages/:messageId/pin`](../apps/server/src/routes/messages.ts#L144) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages/:messageId/reactions`](../apps/server/src/routes/messages.ts#L285) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages/:messageId/replies`](../apps/server/src/routes/messages.ts#L215) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions`](../apps/server/src/routes/messages.ts#L324) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/restore`](../apps/server/src/routes/work.ts#L1226) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/schedules`](../apps/server/src/routes/schedules.ts#L49) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/sections`](../apps/server/src/routes/work.ts#L1025) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/sections/:sectionId/reorder`](../apps/server/src/routes/work.ts#L1090) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/similar-tasks`](../apps/server/src/routes/dev-flow.ts#L270) | 共通JSON | 出力専用。更新の有無を区別 |
| [`POST /api/v1/projects/:projectId/statuses`](../apps/server/src/routes/admin.ts#L778) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/task-templates/:templateId/apply`](../apps/server/src/routes/work.ts#L1621) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/tasks`](../apps/server/src/routes/work.ts#L186) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/tasks/bulk`](../apps/server/src/routes/work.ts#L265) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/tasks/import-csv`](../apps/server/src/routes/work.ts#L1970) | 個別 | CSV列の契約を照合 |
| [`POST /api/v1/projects/:projectId/triage/:taskId/decide`](../apps/server/src/routes/dev-flow.ts#L213) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/views`](../apps/server/src/routes/ui-preferences.ts#L111) | 共通JSON | — |
| [`POST /api/v1/projects/:projectId/views/reorder`](../apps/server/src/routes/ui-preferences.ts#L152) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/approvals`](../apps/server/src/routes/collaboration.ts#L479) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel`](../apps/server/src/routes/collaboration.ts#L544) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/approvals/:approvalId/decide`](../apps/server/src/routes/collaboration.ts#L513) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/comments`](../apps/server/src/routes/collaboration.ts#L110) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/comments/:commentId/reactions`](../apps/server/src/routes/collaboration.ts#L396) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/copy`](../apps/server/src/routes/work.ts#L843) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/dependencies`](../apps/server/src/routes/work.ts#L939) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/due-change-requests`](../apps/server/src/routes/collaboration.ts#L1015) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/followers`](../apps/server/src/routes/collaboration.ts#L261) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/move`](../apps/server/src/routes/work.ts#L501) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/tasks/:taskRef/placements`](../apps/server/src/routes/work.ts#L494) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/reactions`](../apps/server/src/routes/collaboration.ts#L340) | 共通JSON | — |
| [`POST /api/v1/tasks/:taskRef/reorder`](../apps/server/src/routes/work.ts#L504) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/tasks/:taskRef/start`](../apps/server/src/routes/work.ts#L507) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/tasks/:taskRef/timeline/comments`](../apps/server/src/routes/collaboration.ts#L689) | 共通JSON | — |
| [`POST /api/v1/workspaces`](../apps/server/src/routes/admin.ts#L290) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/ai/automation-rule-draft`](../apps/server/src/routes/ai.ts#L268) | 共通JSON | 出力専用。更新の有無を区別 |
| [`POST /api/v1/workspaces/:workspaceId/ai/note-draft`](../apps/server/src/routes/ai.ts#L216) | 共通JSON | 出力専用。更新の有無を区別 |
| [`POST /api/v1/workspaces/:workspaceId/ai/search-assist`](../apps/server/src/routes/ai.ts#L242) | 共通JSON | 出力専用。更新の有無を区別 |
| [`POST /api/v1/workspaces/:workspaceId/ai/connection-test`](../apps/server/src/routes/ai.ts) | 共通JSON | 管理者限定の接続確認 |
| [`POST /api/v1/workspaces/:workspaceId/ai/task-summary`](../apps/server/src/routes/ai.ts#L190) | 共通JSON | 出力専用。更新の有無を区別 |
| [`POST /api/v1/workspaces/:workspaceId/business-apps`](../apps/server/src/routes/admin.ts#L93) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/custom-fields`](../apps/server/src/routes/work.ts#L2017) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive`](../apps/server/src/routes/collaboration.ts#L906) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read`](../apps/server/src/routes/collaboration.ts#L906) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive`](../apps/server/src/routes/collaboration.ts#L906) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread`](../apps/server/src/routes/collaboration.ts#L906) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/inbox/read-all`](../apps/server/src/routes/collaboration.ts#L853) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/invitations`](../apps/server/src/routes/admin.ts#L566) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/me/recents`](../apps/server/src/routes/work.ts#L1488) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/me/sidebar-project-order`](../apps/server/src/routes/work.ts#L1365) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/members`](../apps/server/src/routes/admin.ts#L340) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/members/:userId/disable`](../apps/server/src/routes/admin.ts#L437) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/members/:userId/enable`](../apps/server/src/routes/admin.ts#L468) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/members/:userId/password-reset-token`](../apps/server/src/routes/admin.ts#L499) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/notes`](../apps/server/src/routes/notes.ts#L271) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/notifications/bounces`](../apps/server/src/routes/notifications.ts#L126) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/portfolios`](../apps/server/src/routes/portfolios.ts#L142) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/project-templates`](../apps/server/src/routes/work.ts#L1676) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/project-templates/:templateId/apply`](../apps/server/src/routes/work.ts#L1785) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/projects`](../apps/server/src/routes/work.ts#L123) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/requests`](../apps/server/src/routes/portfolios.ts#L114) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/rules/publish`](../apps/server/src/routes/rules.ts#L240) | 個別 | 公開用の許可項目一覧 |
| [`POST /api/v1/workspaces/:workspaceId/task-templates`](../apps/server/src/routes/work.ts#L1540) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/tasks/:id/worker`](../apps/server/src/routes/workers.ts#L264) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/move`](../apps/server/src/routes/work.ts#L648) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder`](../apps/server/src/routes/work.ts#L653) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/workspaces/:workspaceId/tasks/:taskRef/start`](../apps/server/src/routes/work.ts#L658) | 共通JSON | 共通ハンドラー |
| [`POST /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore`](../apps/server/src/routes/collaboration.ts#L943) | 本文なし | 非空本文を要確認 |
| [`POST /api/v1/workspaces/:workspaceId/workers/extend`](../apps/server/src/routes/workers.ts#L339) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/workers/grant`](../apps/server/src/routes/workers.ts#L339) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/workers/register`](../apps/server/src/routes/workers.ts#L339) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/workers/restart`](../apps/server/src/routes/workers.ts#L339) | 共通JSON | — |
| [`POST /api/v1/workspaces/:workspaceId/workers/stop`](../apps/server/src/routes/workers.ts#L339) | 共通JSON | — |
| [`POST /api/webhooks/github/:webhookId`](../apps/server/src/routes/dev-flow.ts#L426) | 個別 | 外部署名付きイベント。提供元の拡張項目を区別 |
| [`POST /api/worker/oauth/token`](../apps/server/src/routes/workers.ts#L195) | 個別 | 対象外（認証） |
| [`POST /api/worker/v1/tasks/:id/claim`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | 検索条件・項目名（claim で再現） |
| [`POST /api/worker/v1/tasks/:id/draft`](../apps/server/src/routes/workers.ts) | 共通JSON | 作業中の依頼と引き受け番号を確認 |
| [`POST /api/worker/v1/tasks/:id/release`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | claim と同じ処理を要確認 |
| [`POST /api/worker/v1/tasks/:id/renew`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | claim と同じ処理を要確認 |
| [`POST /api/worker/v1/tasks/:id/result`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | claim と同じ処理を要確認 |
| [`POST /api/worker/v1/tasks/:id/resume`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | claim と同じ処理を要確認 |
| [`POST /api/worker/v1/tasks/:id/wait`](../apps/server/src/routes/workers.ts#L156) | 共通JSON | claim と同じ処理を要確認 |
| [`PUT /api/v1/me/out-of-office`](../apps/server/src/routes/profile.ts#L61) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/custom-fields/reorder`](../apps/server/src/routes/work.ts#L2147) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/dashboard/layout`](../apps/server/src/routes/dashboard.ts#L73) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/github-webhook`](../apps/server/src/routes/dev-flow.ts#L311) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/overview`](../apps/server/src/routes/portfolios.ts#L97) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/planning`](../apps/server/src/routes/portfolios.ts#L107) | 共通JSON | — |
| [`PUT /api/v1/projects/:projectId/views/settings`](../apps/server/src/routes/ui-preferences.ts#L142) | 共通JSON | — |
| [`PUT /api/v1/tasks/:taskId/custom-fields`](../apps/server/src/routes/work.ts#L2271) | 共通JSON | — |
| [`PUT /api/v1/tasks/:taskId/recurrence`](../apps/server/src/routes/work.ts#L1834) | 共通JSON | — |
| [`PUT /api/v1/tasks/:taskRef/followers/me`](../apps/server/src/routes/collaboration.ts#L231) | 共通JSON | — |
| [`PUT /api/v1/tasks/:taskRef/timeline/bookmark`](../apps/server/src/routes/collaboration.ts#L653) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/capacities/:userId`](../apps/server/src/routes/portfolios.ts#L317) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/me/favorites`](../apps/server/src/routes/work.ts#L1407) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/me/personal-lists`](../apps/server/src/routes/ui-preferences.ts#L72) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority`](../apps/server/src/routes/collaboration.ts#L791) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolio-memberships`](../apps/server/src/routes/portfolios.ts#L60) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings`](../apps/server/src/routes/portfolios.ts#L42) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery`](../apps/server/src/routes/portfolios.ts#L51) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter`](../apps/server/src/routes/portfolios.ts#L88) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow`](../apps/server/src/routes/portfolios.ts#L79) | 共通JSON | — |
| [`PUT /api/v1/workspaces/:workspaceId/portfolios/:portfolioId/projects`](../apps/server/src/routes/portfolios.ts#L232) | 共通JSON | — |
