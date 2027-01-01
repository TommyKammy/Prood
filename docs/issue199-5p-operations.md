# #199 第5P段階 役割・設定・業務連携・AIの読取

26操作・31条件。[判定方法](issue199-5p-review.md)

| 操作 | 試験本文の確認点 | 試験名の先頭 | 両DBの照合対象 |
|---|---|---|---|
| `GET /api/v1/admin/accesskit/status` | 未認証・一般利用者と管理者 | [restricts GET /api/v1/admin/accesskit](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 401, 403 |
| `GET /api/v1/admin/audit-backpressure` | 一般利用者と管理者 | [blocks Category A](../tests/contracts/stage5c-45-audit-backpressure.test.ts) | 200, 403 |
| `GET /api/v1/admin/settings/signup-policy` | 一般利用者と管理者 | [restricts GET /api/v1/admin/settings](../tests/contracts/stage2-hardening.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/business-apps` | 所属外に秘匿 | [persists business app grants](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/invitations` | 管理者のみ。所属外・一般メンバーを拒否 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/workers` | 管理者のみ。所属外・一般メンバーを拒否 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/workers/audit` | 管理者のみ。所属外・一般メンバーを拒否 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/ai/executions` | 所属外を拒否、所属追加後に許可 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/notifications/deliveries` | 所属外を拒否、所属追加後に許可 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/ai/settings` | 所属外に秘匿 | [enforces admin-only AI settings](../tests/contracts/stage4-26-ai-gateway.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/audit/events` | Dualで監査読取・出力権限を判定 | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/audit/export` | Dualで監査読取・出力権限を判定 | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 |
| `GET /api/v1/workspaces/:workspaceId/audit/scope` | Dualで監査読取・出力権限を判定 | [enforces AccessKit policies on recurrence](../tests/contracts/stage5b-37-accesskit.test.ts) | 200, 403 |
| `GET /api/v1/projects/:projectId/github-webhook` | 管理者と所属外 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/github-webhook/deliveries` | 管理者と所属外 | [#199 5P keeps](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions` | 所属外に版を秘匿 | [publishes decision tables](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision` | 所属外に版を秘匿 | [publishes decision tables](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/schedules` | 閲覧者に許可、所属外に秘匿 | [detects stalled tasks](../tests/contracts/stage4-24-schedules.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/schedules/:jobId/runs` | 閲覧者に許可、所属外に秘匿 | [detects stalled tasks](../tests/contracts/stage4-24-schedules.test.ts) | 200, 404 |
| `GET /api/v1/projects/:projectId/dev-settings` | 別組織の管理者に秘匿 | [upgrades v5 to v6](../tests/contracts/dev-settings-issue-keys.test.ts) | 200, 404 |
| `GET /api/v1/workspaces/:workspaceId/settings` | 所属メンバーに許可、所属外を拒否 | [upgrades v5 to v6](../tests/contracts/dev-settings-issue-keys.test.ts) | 200, 403 |
| `GET /api/integrations/v1/tasks` | 別アプリには空一覧・次ページなし | [limits integration detail](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/integrations/v1/tasks` | 許可撤回後は空一覧・次ページなし | [keeps integration failures](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200 |
| `GET /api/integrations/v1/tasks/:id` | 別アプリから詳細を秘匿 | [limits integration detail](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/integrations/v1/tasks/:id` | 許可撤回後は詳細を秘匿 | [keeps integration failures](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 200, 404 |
| `GET /api/worker/v1/operations/:key` | takeBack 後に状態・説明・引受番号を非開示 | [37-H respects current access after takeBack](../tests/contracts/phase37-h-worker-replay.test.ts) | 404 |
| `GET /api/worker/v1/operations/:key` | revoke 後に状態・説明・引受番号を非開示 | [37-H respects current access after revoke](../tests/contracts/phase37-h-worker-replay.test.ts) | 404 |
| `GET /api/worker/v1/operations/:key` | stop 後に状態・説明・引受番号を非開示 | [37-H respects current access after stop](../tests/contracts/phase37-h-worker-replay.test.ts) | 401 |
| `GET /api/worker/v1/operations/:key` | expire 後に状態・説明・引受番号を非開示 | [37-H respects current access after expire](../tests/contracts/phase37-h-worker-replay.test.ts) | 401 |
| `GET /api/worker/v1/projects/:projectId/access` | 範囲外と不存在の応答が一致 | [2/3: isolates HTTP](../tests/contracts/phase37-b-ai-workers.test.ts) | 200, 404 |
| `GET /api/worker/v1/tasks` | 専用認証で許可。Web・業務連携・MCPの401は試験本文で確認 | [2/3: isolates HTTP](../tests/contracts/phase37-b-ai-workers.test.ts) | 200 |
