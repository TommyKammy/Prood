# #199 第5Q段階 本人限定・対象秘匿の読取

31操作・33条件。[判定方法](issue199-5q-review.md)

| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |
|---|---|---|---|
| `GET /api/v1/me` | 2人の本人IDを個別に照合 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP whoami` | 2人の本人IDを個別に照合 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/membership` | 所属先と他組織 | [isolates workspace memberships](../tests/contracts/auth-identity.test.ts) | 200, 403 |
| `GET /api/v1/approval-delegations` | 他組織の代理設定を秘匿 | [records each denied approval](../tests/contracts/h2-p1-approval-api.test.ts) | 404 |
| `GET /api/v1/workspaces/:workspaceId/my-tasks` | 非公開タスク除外・所属外拒否 | [computes Inbox/My tasks](../tests/contracts/stage3-20-collaboration-workbench-mcp.test.ts) | 200, 403 |
| `GET /api/v1/tasks/:taskRef/timeline/bookmark` | 利用者別のしおりと対象秘匿 | [isolates bookmarks](../tests/contracts/stage35-task-timeline.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/notifications/preferences` | 所属外に通知設定を秘匿 | [enforces HTTP API preferences](../tests/contracts/stage4-25-email-notifications.test.ts) | 200, 404 |
| `GET /api/v1/me/profile` | 所属外の指定を拒否 | [edits user profile](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200, 403 |
| `GET /api/v1/me/preferences` | 他人の設定変更後も初期値を維持 | [persists per-user UI](../tests/contracts/stage3-21-preferences-view-tabs.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/me/personal-lists` | 他人の一覧を含めず所属外を拒否 | [isolates personal lists](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/me/favorites` | 管理者の一覧に他人の項目なし・公開範囲変更後の除外 | [enforces user isolation](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/v1/workspaces/:workspaceId/me/recents` | 管理者の一覧に他人の項目なし・公開範囲変更後の除外 | [enforces user isolation](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `MCP get_my_profile` | 本人の表示名・代理設定 | [edits user profile](../tests/contracts/stage5b-41-profile-ooo-otel.test.ts) | 200 |
| `MCP get_my_profile` | 所属外の指定を拒否 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 403 |
| `MCP list_inbox` | 同じ利用者の加入前後 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 403, 200 |
| `GET /api/v1/attachments/:attachmentId` | 添付元の閲覧権限 | [enforces owner authz on attach](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 404 |
| `GET /api/v1/approval-requests/:requestId` | 承認・変更申請の閲覧範囲 | [requests a multi-field change](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 403, 404 |
| `GET /api/v1/approval-snapshots/:snapshotId` | 承認・変更申請の閲覧範囲 | [requests a multi-field change](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 403 |
| `GET /api/v1/change-set-requests/:operationId` | 承認・変更申請の閲覧範囲 | [requests a multi-field change](../tests/contracts/i1b-change-set-u02.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef/timeline/submissions/:submissionId` | 同じ投稿番号で本人は控え、別閲覧者はunknown | [upgrades cleanly from v22](../tests/contracts/stage35-task-timeline.test.ts) | 200 |
| `GET /api/v1/projects/:projectId/dashboard/layout` | 非公開・他組織を秘匿 | [enforces 404 for private](../tests/contracts/stage2-15-dashboard.test.ts) | 404 |
| `GET /api/v1/projects/:projectId/dashboard/layout` | 利用者別レイアウト | [stores per-user layouts](../tests/contracts/stage2-15-dashboard.test.ts) | 200 |
| `GET /api/v1/projects/:projectId/messages/:messageId` | 閲覧者と所属外で同じメッセージを比較 | [supports CRUD, pin sorting](../tests/contracts/phase30b-project-messages.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskId/recurrence` | 所属外に繰り返し設定を秘匿 | [supports recurrence CRUD](../tests/contracts/stage5a-36-recurrence-csv.test.ts) | 200, 404 |
| `GET /api/v1/tasks/:taskRef` | 非公開タスクと元記録を秘匿 | [limits business app source details](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP get_task` | 非公開タスクと元記録を秘匿 | [limits business app source details](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/projects/:projectRef` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/tasks/:taskRef` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/tasks/:id/worker` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/notes/:noteId` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/notes/:noteId/revisions/:revisionId` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP get_note` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `MCP get_task_recurrence` | 同じ非公開対象を管理者と参加権限のない組織メンバーで比較 | [#199 5Q isolates](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
