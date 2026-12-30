# 更新入口の受入記録 — 追記・出力・再評価

各行の「成功」は同一の契約試験で観測する最小成功回数。「競合」は409の観測を要求する場合に記す。HTTPとMCPを組み合わせた試験では各入口を別々に数える。キーや保存結果の意味はリンク先の試験で検証する。再計測手順は[受入記録](issue143-acceptance.md)を参照。

## 第6-7-1段階 タスク・コメント

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `MCP create_task` | 追記 | [deduplicates task and comment creation](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | 409 | 同一キーの再送は同じID。別キーは独立し、内容変更は拒否。 |
| `POST /api/v1/projects/:projectId/tasks` | 追記 | [deduplicates task and comment creation](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | 409 | 同一キーの再送は同じID。別キーは独立し、内容変更は拒否。 |
| `MCP create_task_comment` | 追記 | [deduplicates task and comment creation](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | 409 | 同一キーの再送は同じID。別キーは独立し、内容変更は拒否。 |
| `POST /api/v1/tasks/:taskRef/comments` | 追記 | [deduplicates task and comment creation](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | 409 | 同一キーの再送は同じID。別キーは独立し、内容変更は拒否。 |
| `POST /api/v1/tasks/:taskRef/timeline/comments` | 追記 | [commits one timeline comment](../tests/contracts/stage35-task-timeline.test.ts) | 3 | 409 | 同じ受付IDは同じ結果。別IDなら別の投稿。 |

## 第6-7-2段階 HTTPとMCPで共有するキー

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `MCP create_note` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `POST /api/v1/workspaces/:workspaceId/notes` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `MCP create_project_section` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `POST /api/v1/projects/:projectId/sections` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `MCP create_project_view` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `POST /api/v1/projects/:projectId/views` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `MCP request_task_approval` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |
| `POST /api/v1/tasks/:taskRef/approvals` | 追記 | [shares creation keys](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じIDと成功イベント1件。キーを使い回した内容変更は拒否。 |

## 第6-7-3段階 申請・添付・タスクテンプレート

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `MCP request_task_change_set` | 追記 | [requests a multi-field change set](../tests/contracts/i1b-change-set-u02.test.ts) | 3 | — | 同時送信と後続の再送で同じ操作ID。 |
| `POST /api/v1/approval-delegations` | 追記 | [supports approval delegation CRUD](../tests/contracts/h2-p1-approval-api.test.ts) | 3 | 409 | 同じ委任ID。キーと内容の不一致を拒否。 |
| `POST /api/v1/attachments` | 追記 | [uploads, lists, serves](../tests/contracts/stage3-17-attachments.test.ts) | 2 | 409 | 保存中は処理中の409を許容。保存後は同じ添付ID。 |
| `POST /api/v1/tasks/:taskRef/due-change-requests` | 追記 | [handles idempotency keys](../tests/contracts/i1a-u01-due-change-http.test.ts) | 3 | 409 | 同じ申請ID。異なる要求へのキー流用を拒否。 |
| `MCP apply_task_template` | 追記 | [exposes list_templates](../tests/contracts/stage5a-35-templates.test.ts) | 1 | — | 適用したタスクをHTTPの同じキーで取得。 |
| `POST /api/v1/projects/:projectId/task-templates/:templateId/apply` | 追記 | [exposes list_templates](../tests/contracts/stage5a-35-templates.test.ts) | 2 | — | MCPと同じキーなら同じタスク、別キーなら新規作成。 |

## 第6-7-4段階 名前の制約と独立した生成

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `POST /api/v1/workspaces` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じスラッグの再登録は拒否。 |
| `POST /api/v1/workspaces/:workspaceId/projects` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも別IDで作成。 |
| `POST /api/v1/projects/:projectId/clone` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも別IDで作成。 |
| `POST /api/v1/tasks/:taskRef/copy` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも別IDで作成。 |
| `POST /api/v1/workspaces/:workspaceId/project-templates` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも別IDで作成。 |
| `POST /api/v1/workspaces/:workspaceId/task-templates` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも別IDで作成。 |
| `MCP apply_project_template` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | — | 同じテンプレートと名前をHTTPとMCPで指定しても異なるプロジェクトID。 |
| `POST /api/v1/workspaces/:workspaceId/project-templates/:templateId/apply` | 追記 | [keeps unkeyed creates](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | — | 同じテンプレートと名前をHTTPとMCPで指定しても異なるプロジェクトID。 |
| `POST /api/v1/projects/:projectId/statuses` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同名を並行登録すると片方だけ成功。 |
| `POST /api/v1/workspaces/:workspaceId/custom-fields` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同名を並行登録すると片方だけ成功。 |
| `POST /api/v1/projects/:projectId/custom-fields` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | — | 先行作成。後続MCPで名前または進行中サイクルの制約を検査。 |
| `POST /api/v1/workspaces/:workspaceId/portfolios` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | — | 先行作成。後続MCPで名前または進行中サイクルの制約を検査。 |
| `POST /api/v1/projects/:projectId/cycles` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | — | 先行作成。後続MCPで名前または進行中サイクルの制約を検査。 |
| `MCP create_custom_field` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じ名前は拒否し、別名で作成。 |
| `MCP create_portfolio` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 同じ名前は拒否し、別名で作成。 |
| `MCP create_project_cycle` | 追記 | [distinguishes duplicate names](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 進行中の重複を拒否し、予定として登録。 |

## 第6-7-5段階 業務データの追記と重複拒否

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `POST /api/v1/workspaces/:workspaceId/requests` | 追記 | [keeps private reports and drafts](../tests/contracts/stage5b-39-portfolios-capacity.test.ts) | 2 | — | 同じフォーム送信キーで受付2回、作成タスク1件。 |
| `POST /api/v1/projects/:projectId/csv-exports` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも2件の異なるID。 |
| `POST /api/v1/projects/:projectId/messages/:messageId/replies` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも2件の異なるID。 |
| `POST /api/v1/projects/:projectId/messages` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも2件の異なるID。 |
| `POST /api/v1/workspaces/:workspaceId/invitations` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じ入力でも2件の異なるID。 |
| `POST /api/v1/projects/:projectId/tasks/import-csv` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 2 | — | 同じCSVの再取込で別の行を保存。 |
| `POST /api/v1/projects/:projectId/schedules` | 追記 | [keeps separate messages](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | プロジェクト内の同名ジョブは拒否。 |
| `POST /api/v1/workspaces/:workspaceId/members/:userId/password-reset-token` | 追記 | [serializes concurrent password reset](../tests/contracts/stage2-12b-admin-members.test.ts) | 2 | — | 並行発行後に有効なトークンは1件。 |
| `POST /api/v1/workspaces/:workspaceId/members` | 追記 | [adds a workspace member only once](../tests/contracts/stage3-19-timeline-dependencies.test.ts) | 1 | 409 | 所属と追加の成功監査は各1件。 |
| `POST /api/v1/workspaces/:workspaceId/rules/publish` | 追記 | [refuses invalid definitions](../tests/contracts/r2-p2-rule-publication-api.test.ts) | 1 | 409 | 公開済みの版の再登録と古い版を拒否。 |

## 第6-7-6段階 出力と再評価

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `POST /api/v1/projects/:projectId/similar-tasks` | 出力 | [handles Triage lifecycle](../tests/contracts/stage5b-40-dev-flow.test.ts) | 2 | — | 検索を並行実行してもタスクと成功イベントに変更なし。 |
| `POST /api/v1/workspaces/:workspaceId/ai/automation-rule-draft` | 出力 | [executes all 4 AI capabilities](../tests/contracts/stage4-26-ai-gateway.test.ts) | 1 | — | 提案は未確定。ルールやノートを作成しない。 |
| `POST /api/v1/workspaces/:workspaceId/ai/search-assist` | 出力 | [executes all 4 AI capabilities](../tests/contracts/stage4-26-ai-gateway.test.ts) | 1 | — | 提案は未確定。ルールやノートを作成しない。 |
| `POST /api/worker/v1/tasks/:id/draft` | 出力 | [limits cloud drafts](../tests/contracts/phase39-cloud.test.ts) | 1 | 409 | 同じ生成依頼の再送を拒否。 |
| `POST /api/v1/workspaces/:workspaceId/ai/connection-test` | 出力 | [tests saved cloud connections](../tests/contracts/stage4-26-ai-gateway.test.ts) | 1 | — | 保存版を照合し固定文で接続確認。 |
| `POST /api/v1/workspaces/:workspaceId/ai/note-draft` | 出力 | [executes all 4 AI capabilities](../tests/contracts/stage4-26-ai-gateway.test.ts) | 1 | — | 保存指定時は別の新規ノートを作成し、参照元を維持。 |
| `POST /api/v1/workspaces/:workspaceId/ai/task-summary` | 出力 | [executes all 4 AI capabilities](../tests/contracts/stage4-26-ai-gateway.test.ts) | 1 | — | 保存指定時は別の新規ノートを作成し、参照元を維持。 |
| `POST /api/v1/workspaces/:workspaceId/me/recents` | 再評価 | [enforces user isolation](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 2 | — | 同じ対象の閲覧は履歴1件。非公開化後は表示しない。 |
| `POST /api/webhooks/github/:webhookId` | 再評価 | [enforces GitHub Webhook](../tests/contracts/stage5b-40-dev-flow.test.ts) | 2 | 409 | 同一配信の再送を識別し、同じ配信IDで内容が異なる場合は拒否。 |

## 業務アプリ

| 入口 | 分類 | 契約試験名の一部 | 成功 | 競合 | 判定 |
| --- | --- | --- | --- | --- | --- |
| `POST /api/v1/workspaces/:workspaceId/workers/register` | 追記 | [37-B serializes worker management](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 2 | — | 同じ表示名で別のIDを発行する。 |
| `POST /api/worker/oauth/token` | 出力 | [2/3: isolates HTTP audiences](../tests/contracts/phase37-b-ai-workers.test.ts) | 1 | — | 職務専用の資格を確認する。 |
| `POST /api/integrations/v1/tasks` | 追記 | [creates a pending integration task](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 2 | 409 | 同一キーの再送・別キー同時送信を検証。 |
| `POST /api/v1/workspaces/:workspaceId/business-apps` | 追記 | [persists business app grants](../tests/contracts/stage5a-34-project-lifecycle.test.ts) | 2 | — | 同一内容も別IDで登録する。 |
