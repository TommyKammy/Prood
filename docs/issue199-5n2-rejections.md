# Issue 199 第5N-2段階　拒否試験の再照合

**受入保留。** 第5Lで保存した SQLite・PostgreSQL 18 の成功記録を再解析した。今回はDB試験を再実行していない。
第5Nの148条件をすべて残し、MCPの `start_task` をHTTPと分け、自動化ルール公開の422と409も別々に扱った。
旧判定の未確認51条件は新判定でも未確認。追加2条件を含めて、127操作・150条件のうち97条件が一致し、51操作・53条件で証跡が不足した。

| 段階 | 条件 | 一致 | 比較未確認 | 比較後の監査未確認 |
|---|---:|---:|---:|---:|
| 5C | 84 | 84 | 0 | 0 |
| 5E | 4 | 4 | 0 | 0 |
| 5F | 6 | 6 | 0 | 0 |
| 5N | 56 | 3 | 52 | 1 |

## 判定方法

[条件表](../scripts/rejection-contracts.mjs)と[試験登録](../scripts/control-contracts.mjs)で操作、期待コード、監査名、対象試験を指定する。
両DBでファイルとDB表記を除く完全な試験名が一致することを求め、要求、共通比較、同じ比較に結び付く拒否監査の順に判定する。
比較対象は各試験が明示した範囲に限る。監査の必須項目や、すべての副作用を比較したことまでは保証しない。

[第5N](issue199-5n-acceptance.md)の業務アプリ管理の記述を訂正する。登録の拒否は400で、404は別の試験で観測された。
AI検索の予算超過は429。更新操作を一律403とする推定を廃止した。150条件すべてで対象の応答を両DBで観測した。

## 不足範囲と次の作業

- **比較** の52条件は、対象の要求が両DBとも共通比較の開始から検証完了までの区間に含まれていなかった。監査も同じ要求に結び付けて再確認する。52件すべてで個別の検査がないという意味ではない。
  例えば業務アプリ管理では登録件数と拒否監査、一括編集では版と拒否監査の検査がある。既存の検査を残し、要求前後の業務データ・通知・配送・成功監査の比較範囲を補う。
- **監査** の1条件は自動化ルール公開の409。HTTPの比較は済んでいる。サービス層の別の拒否記録を流用せず、そのHTTP要求の拒否監査を確認する。
- 再現は `node scripts/check-rejection-evidence.mjs <両DBの記録ディレクトリ> --json`。旧オプションの有無にかかわらず全条件を評価し、未確認があれば終了値1。成功件数だけで判定しない。

## 未確認条件

| 試験ファイル | 操作 | コード | 拒否監査 | 最初の不足 |
|---|---|---:|---|---|
| [atomic-start-task](../tests/contracts/atomic-start-task.test.ts) | `MCP start_task` | 403 | `task.start.denied` | 比較 |
| [dev-settings-issue-keys](../tests/contracts/dev-settings-issue-keys.test.ts) | `PATCH /api/v1/projects/:projectId/dev-settings` | 403 | `project.dev_settings.update.denied` | 比較 |
| [dev-settings-issue-keys](../tests/contracts/dev-settings-issue-keys.test.ts) | `PATCH /api/v1/workspaces/:workspaceId/settings` | 403 | `workspace.settings.update.denied` | 比較 |
| [dev-settings-issue-keys](../tests/contracts/dev-settings-issue-keys.test.ts) | `POST /api/v1/projects/:projectId/dev-settings/enable` | 403 | `project.dev_enable.denied` | 比較 |
| [h2-p1-approval-api](../tests/contracts/h2-p1-approval-api.test.ts) | `DELETE /api/v1/approval-delegations/:delegationId` | 403 | `approval.revoke.denied` | 比較 |
| [h2-p1-approval-api](../tests/contracts/h2-p1-approval-api.test.ts) | `POST /api/v1/approval-delegations` | 403 | `approval.delegate.denied` | 比較 |
| [h2-p1-approval-api](../tests/contracts/h2-p1-approval-api.test.ts) | `POST /api/v1/approval-requests/:requestId/reassign` | 403 | `approval.reassign.denied` | 比較 |
| [i1b-change-set-u02](../tests/contracts/i1b-change-set-u02.test.ts) | `MCP request_task_change_set` | 404 | `changeSet.request.denied` | 比較 |
| [stage2-12b-admin-members](../tests/contracts/stage2-12b-admin-members.test.ts) | `POST /api/v1/auth/password-reset/complete` | 403 | `user.password_reset.denied` | 比較 |
| [stage2-12b-admin-members](../tests/contracts/stage2-12b-admin-members.test.ts) | `POST /api/v1/bootstrap/admin` | 403 | `admin.bootstrap.denied` | 比較 |
| [stage2-12b-admin-members](../tests/contracts/stage2-12b-admin-members.test.ts) | `POST /api/v1/invitations/accept` | 403 | `workspace.invitation.denied` | 比較 |
| [stage2-12b-admin-members](../tests/contracts/stage2-12b-admin-members.test.ts) | `POST /api/v1/workspaces` | 403 | `workspace.create.denied` | 比較 |
| [stage2-12b-admin-members](../tests/contracts/stage2-12b-admin-members.test.ts) | `POST /api/v1/workspaces/:workspaceId/members/:userId/password-reset-token` | 403 | `user.password_reset_token.denied` | 比較 |
| [stage2-15a-task-filters](../tests/contracts/stage2-15a-task-filters.test.ts) | `GET /api/v1/projects/:projectId/tasks` | 404 | `project.tasks.read.denied` | 比較 |
| [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) | `DELETE /api/v1/attachments/:attachmentId` | 403 | `attachment.delete.denied` | 比較 |
| [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) | `POST /api/v1/attachments` | 403 | `attachment.upload.denied` | 比較 |
| [stage3-17-attachments](../tests/contracts/stage3-17-attachments.test.ts) | `POST /api/v1/attachments/:attachmentId/restore` | 403 | `attachment.restore.denied` | 比較 |
| [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts) | `PATCH /api/v1/notes/:noteId` | 403 | `note.update.denied` | 比較 |
| [stage3-18-knowledge](../tests/contracts/stage3-18-knowledge.test.ts) | `POST /api/v1/workspaces/:workspaceId/notes` | 403 | `note.create.denied` | 比較 |
| [stage3-19-timeline-dependencies](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | `DELETE /api/v1/tasks/:taskRef/dependencies/:dependencyId` | 403 | `task.dependency.delete.denied` | 比較 |
| [stage3-19-timeline-dependencies](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | `POST /api/v1/tasks/:taskRef/dependencies` | 403 | `task.dependency.create.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `DELETE /api/v1/tasks/:taskRef/comments/:commentId` | 403 | `task.comment.delete.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `PATCH /api/v1/tasks/:taskRef/comments/:commentId` | 403 | `task.comment.update.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `POST /api/v1/tasks/:taskRef/approvals` | 403 | `task.approval.request.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `POST /api/v1/tasks/:taskRef/approvals/:approvalId/cancel` | 404 | `task.approval.cancel.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `POST /api/v1/tasks/:taskRef/approvals/:approvalId/decide` | 403 | `task.approval.decide.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `POST /api/v1/tasks/:taskRef/comments` | 403 | `task.comment.create.denied` | 比較 |
| [stage3-20-collaboration-workbench-mcp](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | `PUT /api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority` | 404 | `task.priority.denied` | 比較 |
| [stage4-23a-draflow-integration](../tests/contracts/stage4-23a-draflow-integration.test.ts) | `POST /api/v1/projects/:projectId/automation/:rule` | 409 | `automation.rule.publish.denied` | 監査 |
| [stage4-23a-draflow-integration](../tests/contracts/stage4-23a-draflow-integration.test.ts) | `POST /api/v1/projects/:projectId/automation/:rule` | 422 | `automation.rule.publish.denied` | 比較 |
| [stage4-26-ai-gateway](../tests/contracts/stage4-26-ai-gateway.test.ts) | `PATCH /api/v1/workspaces/:workspaceId/ai/settings` | 403 | `ai.settings.update.denied` | 比較 |
| [stage4-26-ai-gateway](../tests/contracts/stage4-26-ai-gateway.test.ts) | `POST /api/v1/workspaces/:workspaceId/ai/search-assist` | 429 | `ai.execution.denied` | 比較 |
| [stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) | `DELETE /api/v1/projects/:projectId/sections/:sectionId` | 403 | `project.section.delete.denied` | 比較 |
| [stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) | `PATCH /api/v1/projects/:projectId/sections/:sectionId` | 403 | `project.section.update.denied` | 比較 |
| [stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) | `POST /api/v1/projects/:projectId/sections` | 403 | `project.section.create.denied` | 比較 |
| [stage45-28-project-sections](../tests/contracts/stage45-28-project-sections.test.ts) | `POST /api/v1/projects/:projectId/sections/:sectionId/reorder` | 403 | `project.section.reorder.denied` | 比較 |
| [stage45-29b-bulk-tasks](../tests/contracts/stage45-29b-bulk-tasks.test.ts) | `POST /api/v1/projects/:projectId/tasks/bulk` | 404 | `task.bulk_edit.denied` | 比較 |
| [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | `PATCH /api/v1/projects/:projectId` | 403 | `project.update.denied` | 比較 |
| [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | `POST /api/integrations/v1/tasks` | 403 | `business_app.access.denied` | 比較 |
| [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | `POST /api/integrations/v1/tasks` | 409 | `business_app.operation.denied` | 比較 |
| [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | `POST /api/v1/projects/:projectId/clone` | 403 | `project.clone.denied` | 比較 |
| [stage5a-34-project-lifecycle](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | `POST /api/v1/workspaces/:workspaceId/projects` | 403 | `project.create.denied` | 比較 |
| [stage5a-36-recurrence-csv](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | `POST /api/v1/projects/:projectId/csv-exports/:exportId/generate` | 403 | `csv_export.denied` | 比較 |
| [stage5a-36-recurrence-csv](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | `POST /api/v1/projects/:projectId/tasks/import-csv` | 403 | `task.csv_import.denied` | 比較 |
| [stage5a-36-recurrence-csv](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | `PUT /api/v1/tasks/:taskId/recurrence` | 403 | `task_recurrence.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `DELETE /api/v1/notes/:noteId` | 403 | `note.delete.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `DELETE /api/v1/projects/:projectId` | 403 | `project.delete.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `POST /api/v1/projects/:projectId/archive` | 403 | `project.archive.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `POST /api/v1/projects/:projectId/restore` | 403 | `project.restore.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `POST /api/v1/tasks/:taskRef/copy` | 403 | `task.copy.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `POST /api/v1/tasks/:taskRef/start` | 403 | `task.start.denied` | 比較 |
| [stage5b-37-accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | `POST /api/v1/workspaces/:workspaceId/business-apps` | 400 | `business_app.manage.denied` | 比較 |
| [stage5b-38-custom-fields](../tests/contracts/stage5b-38-custom-fields.test.ts) | `POST /api/v1/tasks/:taskRef/move` | 403 | `task.move.denied` | 比較 |
