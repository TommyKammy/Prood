# Project Profile — Prood (Composable Architecture Standard v0.1)

- **Project / Owner**: `Prood` (`TommyKammy/Prood`) / Product Owner
- **Dependency decisions (C-11d)**: The Product Owner (PO) decides dependency updates and responses to vulnerability advisories. See [dependency checks](dependency-policy.md).
- **Standard Reference**: `Composable Architecture Standard v0.1` (2026-12-05 JST)
- **Baseline Commit / Date**: `main @ a4de8b2+` (Stage 5C Core + `Hardening-5Ca/5Cb`: `PR 42 / 42b` MCP SDK, `PR 43` Enterprise OIDC/JWKS, `PR 45` Retraced Capacity-Stop, `PR 47` Deferred UI, `PR 50` Stage 5C Exit Gate) / Schema `v44` / `2026-12-10`
- **Product Scope / User Groups / Data Classifications**: General & Development project and task management, Nobita Knowledge, Draflow Automation, Task/Due-Change Approvals (incl. H2-P1 send-back/reassignment/delegation), Retraced Audit Viewer, and optional AI assist for human users (Web) and AI agents (MCP). Data spans workspace-scoped and private-project-scoped business records, encrypted AI provider API keys (`workspaceId`-bound AAD v2), attachment objects, and immutable audit outbox events.
- **Development Status**:
  - **Verified (Stage 0–5A + Hardening-5Aa–c + Stage 5B PR 37–41 + Hardening-5Ba–c + Stage 5C Core PR 42 / 42b / 43 / 45 / 47 / 50 + Phase 28 PR-A/B `PR 48`, SQLite & PostgreSQL dual-DB CI/E2E)**: Better Auth email/password sessions & Standalone MCP OAuth 2.1, **Enterprise OIDC SSO + External JWKS MCP Resource Server (`PR 43`, `ADR-0014`)** via shared 76-tool registry (`@prood/integration-mcp-sdk` / `@modelcontextprotocol/sdk ^1.32.2`, `PR 42 / 42b`, `ADR-0013` with `fastmcp` removed), General & Development projects with immutable `tsk_*` public IDs and issue keys (`PRD-42`), modular repository layer (`Refactor-1`), independent `ProjectSection` CRUD/reorder (`PR 28`, Schema `v33`), view tab layout persistence & icon picker (`PR 29a` + `PR 47`, Schema `v34`), bulk task API (`PR 29b`), generation-safe UI authority guard (`Refactor-2` / `Hardening-4.5b`), Concept A "Quiet Precision" shell & Section List/Board views (`PR 30–31`), modularized TaskPane (`Refactor-3`) & `task-list/*`, Task Detail overhaul (`PR 32` + `Hardening-4.5a–c`), Nobita Knowledge, Timeline/Calendar views, GridStack + ECharts dashboard, Draflow Automation Studio, Retraced audit delivery & viewer + **fail-closed Outbox Capacity-Stop (`PR 45`, `ADR-0015`)**, SMTP/Mailpit notifications, LiteLLM/OpenAI-compatible AI assist, encrypted full-table backup & `prood restore finalize` (`tests/contracts/stage5c-exit-backup.test.ts`), **Stage 5A (`PR 33–36` + `Hardening-5Aa–c`, Schema `v35–v39`)**, **Stage 5B (`PR 37–41` + `Hardening-5Ba–c`, Schema `v44`)**, **Stage 5C Deferred UI (`PR 47`: TimelineKit `@mention` popover with IME/`readOnly` guards, List `startOn` inline edit, `subGroupBy` / `columnOrder` / `showEmptyGroups` / `tab.icon` / `createdBy` filter)** + cross-cutting Playwright Exit E2E (`tests/e2e/stage5c-exit.spec.ts`), and **Phase 28 PR-B / `PR 48` (Schema `v64`: canonical Markdown storage for `tasks.description` & `task_comments.body`, lazy `@nobita/element/lite` rich editor, strict-CSP safe DOM Markdown renderer & toolbar, ADR-0004 server-side attachment validation, and fixed 8-emoji reactions on tasks & non-deleted comments)**.
  - **Deferred / Conditional (Not Adopted in Stage 5C Core)**:
    - `PR 44` (**SAML 2.0 / SCIM 2.0 Enterprise IdP**): Deferred pending customer/tenant SAML or SCIM deprovisioning mandate (`OD-02`). Currently mitigated via standard OIDC 1.0 JIT + explicit `users.disabled_at` / `tokens_valid_after` revocation (`PR 43`).
    - `PR 46` (**S3 Object Lock WORM Audit Archive**): Deferred pending compliance WORM mode (`GOVERNANCE` vs `COMPLIANCE`), retention period, and target object-store qualification (`OD-05`). Currently protected against premature purge via `purgeDeliveredBefore` + fail-closed Capacity-Stop (`PR 45`).
    - `PR 49` (**Opt-in Public Read-Only Links & Intake Forms**): Deferred until product demand + dedicated security ADR sign-off (`OD-06`); all API/MCP endpoints currently remain strictly authenticated.
    - `ADR-036` (**AI Proxy Delegation & High-Risk MCP Bulk Tools**): 7 high-risk MCP tools (`bulk_edit_tasks`, `bulk_delete_tasks`, `export_project_csv`, `delete_project`, `manage_github_webhook`, `manage_ai_settings`, `manage_workspace_members`) intentionally withheld (`MCP_WITHHELD_TOOLS`) pending AI delegation contract (`OD-08`).
    - `ENG-02` / `OD-07` (**CycloneDX SBOM & Automated Vulnerability Advisory SLA CI**): Tracked as a follow-up CI enhancement (`pnpm-lock.yaml` pinning, `pnpm audit` discipline, and zero-dep core active).
  - **Explicitly Not Adopted**: Multi-project M:N task membership (conflicts with Prood's single `effectiveProjectId` private-inheritance, issue-key namespace, and zero-leakage search invariants; replaced by dependencies and Stage 5B portfolios).
  - **Unverified / Not Certified**: Cloudflare Workers runtime (Node.js `>=26.13.0 <27` is the sole supported runtime per [`adr-0001-cloudflare-workers-portability.md`](./adr-0001-cloudflare-workers-portability.md)), Safari real-device screen-reader assistive technology, live Okta / Microsoft Entra ID / Keycloak cloud-tenant quirk testing (OIDC/JWKS verified against deterministic local RS256 OIDC/JWKS server), SAML/SCIM Enterprise central IdP, OpenTelemetry Collector production SLOs, S3 Object Lock immutable audit archive.
  - **Stage 5C Production Gate Verdict (`PR 50`)**: **`Conditional Go`** — Approved for **Standalone Single-Host** (SQLite WAL) and **Enterprise OLTP** (PostgreSQL 16/18 + OIDC 1.0/JWKS + `@modelcontextprotocol/sdk` `/mcp` + Retraced Capacity-Stop + strict-CSP UI), subject to completing tenant-specific IdP verification (`Okta` / `Entra ID` / `Keycloak`) before external SSO production rollout, keeping `PR 44 / 46 / 49` and `ADR-036` gated behind their explicit triggers (`PR 48` completed in Phase 28 PR-B, Schema `v64`).

---

## 1. Deployment Profiles

<a id="company-boundary"></a>
### 利用する会社の境界

1つのProod環境を利用するのは1社だけです。ワークスペースは社内の組織・業務の区切りです。別会社には会社ごとにProodの実行環境とDBを分けます。取引先など社外の人のログインは対象外です。必要になった場合は、データと権限の分離方法を先に設計・承認してから利用範囲を変更してください。社内でもワークスペース・プロジェクト単位の認可は必要です。

| Profile | Applicable Features / Target Environment | Runtime / DB / Driver / External Services | Verified / Unverified Scope |
| --- | --- | --- | --- |
| **Enterprise OLTP** | Multi-user Web + MCP + SSE + separate background worker + Dashboard + Knowledge + Automation + AI | Node.js `>=26.13.0 <27` (`pnpm@10.34.9`), PostgreSQL `16` / `18` (`pg ^8.23.1`), separate `apps/worker` process, external Retraced, SMTP (`nodemailer ^11.4.1`), optional LiteLLM / OpenAI-compatible gateway, S3-compatible attachment storage, optional external OIDC/JWKS IdP | **Verified**: Dual-DB contracts, SLA (`db-sla` 50-conn SSE write p95 ~2.37 ms SQLite / ~8.95–17.15 ms PG), live Stage 4 exit integration, Playwright E2E (incl. `stage5c-exit.spec.ts`), encrypted backup/restore (`stage5c-exit-backup.test.ts`), local OIDC/JWKS & Retraced Capacity-Stop. **Unverified**: Live cloud IdP tenant quirks (Okta/Entra/Keycloak), SAML/SCIM (`PR 44`), OTel Collector SLOs, S3 Object Lock archive (`PR 46`) |
| **Standalone Single-Host** | Self-contained Web + MCP + SSE + embedded worker on persistent volume | Node.js `>=26.13.0 <27`, SQLite WAL (`better-sqlite3 ^13.2.0` with per-conn `foreign_keys = ON`), embedded worker, local filesystem encrypted backup & attachment storage | **Verified**: Dual-DB contracts, live integration, Playwright E2E, single-writer contention retries & recovery. Bounded by SQLite single-writer lock semantics recorded in [`benchmarks.md`](./benchmarks.md) |
| **Edge / Cloudflare Workers** | — | — | **Not Supported** (per [`adr-0001-cloudflare-workers-portability.md`](./adr-0001-cloudflare-workers-portability.md); pure `packages/domain` remains portable with zero runtime deps) |
| **Analytics Data Plane** | — | — | **N/A** (Prood is an OLTP operational host; project dashboards query authorized OLTP read repositories) |

---

<a id="operations-ownership"></a>
### 運用の責任分界（Phase 33-G1）

Proodは[運用体制・障害連絡票のひな形](operations-template.md)、[導入前チェックリスト](deployment-and-recovery.md#operations-readiness)、監視指標と復旧手順を提供します。公開リポジトリの管理者やPOが、各導入環境の障害対応を引き受ける前提はありません。

導入組織は本番利用前に運用責任者を決め、一次対応、復旧作業、再開判断、利用者窓口を割り当てます。代理を置くかどうかを決め、置かない場合は不在時の案内と保留する操作を定めます。兼務、対応時間、SLAの有無、通知先と連絡先の保管場所は組織ごとに決定します。記入済みの連絡票と訓練記録は、Prood停止中も参照できる非公開の場所で管理します。

[#201](https://github.com/TommyKammy/Prood/issues/201) の製品側の受入対象は、空の様式、記入手順、文書間の導線です。[F5の受入記録](phase33-f5-acceptance.md)にあるPO兼務の前提はG1で見直しました。導入環境での担当者の任命、通知到達、復旧訓練の結果は導入組織が別途確認します。

## 2. 責務・正本・信頼境界 (Ownership, Sources of Truth & Trust Boundaries)

| Data / Operation Domain | Source of Truth & Owner | AuthZ Enforcement Point & Commit Point | Derived / Public Contracts |
| --- | --- | --- | --- |
| **Users & Auth Identities** | Prood `users` (`usr_*`) & `auth_identities` (`(auth_provider, auth_subject) -> user_id`); Better Auth owns `auth_user`, `auth_session`, `auth_account`, `auth_verification` | Session/OAuth middleware + Better Auth adapter (`@prood/integration-better-auth`); unverified email auto-linking blocked (`PR 05`) | `@prood/contracts` `MeResponse`; HTTP `/api/v1/me` |
| **Workspaces, Projects, Memberships, Favorites & Recents, ACL** | Prood DB (`workspaces`, `projects` incl. `archived_at`/`color`/`icon`/`project_status`, `workspace_memberships`, `project_memberships`, `user_favorites`, `user_recent_items`, `workspace_settings`) | `@prood/application` use cases + SQL `WHERE` / `JOIN` project-visibility & role checks before `COUNT`/`LIMIT`/projection | REST `/api/v1/workspaces/*`, `/api/v1/projects/*`, `/api/v1/me/{favorites,recents}`; SSE scoped notifications |
| **Tasks, Sections, View Tabs, Templates, Recurrence, CSV, Subtasks, Dependencies, Issue Keys, Attachments** | Prood DB (`tasks` incl. `task_kind`/`progress`, `project_sections`, `project_view_tabs`, `project_statuses`, `task_templates`, `project_templates`, `task_recurrences`, `task_recurrence_runs`, `csv_export_jobs`, `issue_key_namespaces`, `issue_key_prefixes`, `issue_key_counters`, `task_issue_keys`, `task_dependencies`, `attachments`) | Single transactional `UnitOfWork.run` / `runWorkTx` in `@prood/application/work/*` enforcing workspace/project/parent-inherited role, optimistic locking (`expectedVersion`), idempotency, bulk per-item re-auth, section-scoped ordering, and atomic outbox enqueue | Immutable `tsk_*` / `sec_*` / `vtb_*` IDs + resolved `issueKey`; REST `/api/v1/tasks/*`, `/api/v1/projects/*/sections`, `/api/v1/projects/*/views`, `/api/v1/projects/*/tasks/bulk`, `/api/v1/workspaces/*/{task-templates,project-templates}`, `/api/v1/projects/*/tasks/{import-csv,export.csv}`, `@modelcontextprotocol/sdk` MCP tools, SSE events, S3/local storage adapter |
| **Comments, Reactions & Activity Timeline** | Prood DB (`task_comments`, `task_reactions`, `task_comment_reactions`, `task_timeline_bookmarks`, `task_activity_events`, `timeline_task_events` per [`adr-0005-stage35-timelinekit-task-timeline.md`](./adr-0005-stage35-timelinekit-task-timeline.md)); canonical Markdown with ADR-0004 attachment validation (`PR 48`, Schema `v64`) | Host `@prood/application` enforces task read/write access (Viewer read-only on reactions), `audience` filtering, idempotent `submissionId`, and ADR-0004 media validation; `@timelinekit/element` handles UI DTO/pagination rendering only | TimelineKit browser/host contract; REST `/api/v1/tasks/:ref/reactions*`; `getSubmissionStatus` returns `{ status: 'unknown' }` for unrecorded IDs |
| **Knowledge Notes** | Prood DB (`notes`, note revisions) storing Nobita document payloads per [`adr-0004-stage3-nobita-csp-and-attachments.md`](./adr-0004-stage3-nobita-csp-and-attachments.md) | Host enforces note/project visibility, version conflict checks, and CSP/sanitized attachment upload rules; AI proposals saved separately without overwriting source notes | REST `/api/v1/notes/*`; cross-entity search (`tasks_fts` / `notes_fts`, `pg_trgm`) |
| **Workflow Rules, Runs & Approvals** | Prood DB (`automation_rules`, `automation_deliveries`, `task_approvals`, `approval_policies`, `approval_operations`, `approval_delegations`, `task_approval_receipts`) | `@prood/application` owns entity permissions, `start_task`/approval state transitions, delegation bounds, and operation idempotency; `@draflow/rules` evaluates graph order/rules per [`adr-0006-stage4-draflow-phase9-10-and-schema.md`](./adr-0006-stage4-draflow-phase9-10-and-schema.md) | REST `/api/v1/rules/*`, `/api/v1/approvals/*`, Draflow Host Conformance `0.6.0` |
| **Audit Events** | Prood DB `outbox_events` (atomic source commit) → Retraced (delivered searchable store) per [`adr-0003-retraced-delivery-and-scope.md`](./adr-0003-retraced-delivery-and-scope.md) | Host writes allowed & denied audit records inside/at enforcement boundary; host issues project-scoped Retraced viewer tokens after live permission re-check; Capacity-Stop (`PR 45`, [`adr-0015`](./adr-0015-stage5c-retraced-capacity-stop.md)) fails closed (`503 AUDIT_BACKPRESSURE`) on high-risk mutations past backlog threshold | Retraced Viewer UI & export API; recovery reconciliation in [`deployment-and-recovery.md`](./deployment-and-recovery.md) |
| **AI Assist & Provider Credentials** | Prood DB (`workspace_ai_settings` encrypted with `workspaceId`-bound AAD v2, AI logs/results) | Host restricts transmitted scope by caller authorization; provider calls happen strictly outside DB transactions; AI failures never block manual task CRUD | LiteLLM / OpenAI-compatible HTTP adapter (`@prood/integration-llm`) |
| **ポートフォリオ・投資計画** | Prood が案件構成、四半期の報告、投資比較、審査・実行と稼働枠を管理 | ポートフォリオ・案件のアクセス範囲を検査して保存 | 進捗・余力は元の案件、タスクと計画から集計 |
| **プロジェクトメッセージ** | Prood が投稿、返信、双方のリアクションを管理 | プロジェクトの閲覧・操作権限を検査して保存 | 通知は本文の正本には使わない |
| **カスタム項目** | Prood が定義、利用範囲、各タスクの値を管理 | 対象タスク・項目の権限を検査して保存 | 複数選択検索用の行は値から展開 |

#### 外部データと保管先

- GitHubのIssue・PR・コミットはGitHubが正本です。ProodはWebhookから受け取った配送履歴、タスクとの関連、反映後のタスク状態を管理します。
- Enterpriseの本人情報は外部IdPが発行し、Proodが本人との対応と所属・権限を管理します。CSVは利用者が渡した取込時の入力です。取込後のタスクはProodが管理します。
- 添付のバイト列はProodの添付ストレージ、所有関係はDBにあります。Nobitaは編集を担い、保存済み文書はProodが管理します。
- AI提供元の応答、Draflowの実行結果は外部由来です。Prood側の提案、受領記録、反映した業務状態を区別します。Draflowの実行台帳は別途保全します。Retracedは監査イベントの配送先です。

[配送・保持・完全削除・復元の横断受入結果](phase33-f5-acceptance.md)に、両DBでの検証範囲と本番有効化前の残課題を記載する。

#### 復元時に使うDB外の記録

権限取消・削除を再適用するため、Workerは起動時と10分間隔（PO上限15分）でID・状態の一覧をDB外の `PROOD_RECOVERY_DIR` に書き出す。失敗または最終成功から15分以上は要対応。[復元手順](deployment-and-recovery.md) を参照。

#### DB全表の分類

スキーマ v84。[保持期間・削除方法の棚卸しとPO決定事項](retention-inventory.md)に現行値と段階導入の条件を記載。監査原本に IP アドレスを保存しない。[監査と業務イベントの分離](audit-separation.md) に移行と保持条件を記載。「正本」はProodが管理する業務データ（組込認証のローカル記録を含む）です。「再生成」は入力が残る場合に再構築可能な索引です。「その他」には失うと再送制御や監査に影響する記録も含みます。この分類はバックアップからの除外や削除の許可を意味しません。活動投影は元イベントの保持期間を超えて再生成できると仮定しません。

| DB | 分類 | 内容 | 表名 |
| --- | --- | --- | --- |
| 共通 | 正本 | 利用者・本人対応 | `users`、`auth_identities` |
| 共通 | 正本 | 認証基盤のローカルアカウントとOAuth登録・同意 | `auth_user`、`auth_account`、`oauthClient`、`oauthClientResource`、`oauthConsent`、`oauthResource` |
| 共通 | 正本 | インスタンス・組織・設定・所属・招待 | `instance_settings`、`workspaces`、`workspace_settings`、`workspace_memberships`、`workspace_invitations` |
| 共通 | 正本 | 個人の表示・通知・優先度・代理設定 | `personal_lists`、`user_favorites`、`user_notification_preferences`、`user_sidebar_project_order`、`user_task_priorities`、`user_ui_preferences`、`user_workspace_ooo_delegations` |
| 共通 | 正本 | プロジェクト・概要・計画・サイクル・権限 | `projects`、`project_memberships`、`project_overviews`、`project_planning`、`project_cycles` |
| 共通 | 正本 | ビュー・レイアウト・区分・状態 | `project_view_tabs`、`project_tab_settings`、`dashboard_layouts`、`project_sections`、`project_statuses` |
| 共通 | 正本 | テンプレートとその版 | `project_templates`、`project_template_versions`、`task_templates` |
| 共通 | 正本 | 投稿・返信・各リアクション | `project_messages`、`project_message_replies`、`project_message_reactions`、`project_message_reply_reactions` |
| 共通 | 正本 | 項目定義・共有範囲・タスクの値 | `custom_field_definitions`、`workspace_custom_fields`、`task_custom_field_values` |
| 共通 | 正本 | タスク・配置・依存・フォロー・繰り返し | `tasks`、`task_project_placements`、`task_dependencies`、`task_followers`、`task_recurrences` |
| 共通 | 正本 | 課題キーと採番状態 | `task_issue_keys`、`issue_key_counters`、`issue_key_namespaces`、`issue_key_prefixes` |
| 共通 | 正本 | コメント・反応・ブックマーク | `task_comments`、`task_comment_reactions`、`task_reactions`、`task_timeline_bookmarks` |
| 共通 | 正本 | ノート・履歴・添付メタデータ | `notes`、`note_revisions`、`attachments` |
| 共通 | 正本 | ポートフォリオ・参加案件・報告 | `portfolios`、`portfolio_projects`、`portfolio_briefings` |
| 共通 | 正本 | 投資比較・審査実行・個人の稼働枠 | `investment_comparisons`、`investment_workflows`、`user_capacities` |
| 共通 | 正本 | 申請・回答・割当と変更・受領 | `task_approvals`、`task_approval_answers`、`task_approval_assignees`、`task_approval_reassignments`、`task_approval_receipts` |
| 共通 | 正本 | 承認規則・代理・確定時点の内容と反映履歴 | `approval_policies`、`approval_delegations`、`approval_operations`、`approval_operation_changes`、`approval_operation_reflections`、`approval_snapshots` |
| 共通 | 正本 | 自動化・公開版・定期実行定義 | `automation_rules`、`published_rule_revisions`、`scheduled_jobs` |
| 共通 | 正本 | GitHub受信設定とタスクへの関連付け | `project_github_webhooks`、`task_github_links` |
| 共通 | 正本 | AI設定・提案と採否 | `workspace_ai_settings`、`ai_proposals` |
| 共通 | 正本 | 受信箱と既読状態 | `inbox_items` |
| 共通 | 再生成 | 複数選択値から展開する検索索引 | `task_custom_field_multi_options` |
| SQLite | 再生成 | タスク本文から作る全文索引と内部表 | `tasks_fts`、`tasks_fts_config`、`tasks_fts_data`、`tasks_fts_docsize`、`tasks_fts_idx` |
| SQLite | 再生成 | ノート検索文から作る全文索引と内部表 | `notes_fts`、`notes_fts_config`、`notes_fts_data`、`notes_fts_docsize`、`notes_fts_idx` |
| 共通 | その他 | 認証セッション・検証・鍵・一時資格 | `auth_session`、`auth_verification`、`jwks`、`oauthAccessToken`、`oauthRefreshToken`、`oauthClientAssertion`、`bootstrap_tokens`、`password_reset_tokens` |
| 共通 | その他 | 移行履歴 | `prood_schema_migrations` |
| 共通 | その他 | 自動化・承認の業務用スナップショット（監査配送対象外） | `business_event_data` |
| 共通 | その他 | 復元元の識別・世代と起動許可 | `recovery_origin`、`recovery_permit`、`replay_policy`、`legacy_replay_guards` |
| 共通 | その他 | 監査の5年保存と保持処理の最終成功・試算 | `retention_audit_archive`、`retention_progress` |
| 共通 | その他 | 監査原本を含む配送待ち・リアルタイム配信と保持位置 | `outbox_events`、`realtime_events`、`realtime_retention_state` |
| 共通 | 正本 | [AI担当者の登録、職務、許可、資格情報の照合値、依頼](adr-0018-ai-assignee.md) | `ai_workers`、`worker_duties`、`worker_grants`、`worker_credentials`、`worker_assignments`、`worker_results` |
| 共通 | その他 | AI担当者のトークン照合値、利用上限の集計、ローカル監査 | `worker_tokens`、`worker_limits`、`worker_operations`、`worker_audit` |
| 共通 | 正本 | 業務アプリ資格情報の照合値と失効期限 | `business_app_credentials` |
| 共通 | その他 | 業務アプリの再送照合と操作結果 | `business_app_requests` |
| 共通 | その他 | 業務アプリのトークン発行・業務操作の回数 | `business_app_token_limits` |
| 共通 | その他 | 業務アプリ短期トークンの照合値・対象・期限 | `business_app_tokens` |
| 共通 | その他 | [業務アプリへの状態変更配送](integration-tasks.md) | `task_deliveries` |
| 共通 | 正本 | [統合前のタスクIDと業務アプリ別の統合先](task-source-links.md) | `task_source_aliases` |
| 共通 | 正本 | [タスクと業務アプリ元記録の参照](task-source-links.md) | `task_source_links` |
| 共通 | 正本 | [業務アプリの登録・許可・停止状態](business-apps.md) | `business_apps` |
| 共通 | 正本 | タスク活動履歴（監査原本の削除後も保持） | `task_activity_events` |
| 共通 | その他 | 活動投影・閲覧位置・投稿再送記録 | `timeline_task_events`、`timeline_cursors`、`timeline_comment_submissions`、`user_recent_items` |
| 共通 | その他 | 再送判定と処理結果 | `idempotency_records`、`approval_command_results`、`workflow_command_results` |
| 共通 | その他 | 実行・配送・確認・受領の記録 | `automation_checks`、`automation_deliveries`、`automation_receipts`、`workflow_deliveries`、`scheduled_job_runs`、`task_recurrence_runs` |
| 共通 | その他 | 外部受信履歴・送信・出力・AI実行記録 | `github_webhook_deliveries`、`email_notifications`、`csv_export_jobs`、`ai_execution_logs` |

- **Identity / OAuth Issuer & Revocation SLA**: Supports dual auth profiles via `PROOD_AUTH_PROFILE`: **Standalone** (`better-auth` + `@better-auth/oauth-provider`) and **Enterprise** (`@prood/integration-enterprise-oidc` — external OIDC 1.0 Authorization Code + PKCE Web login and external JWKS OAuth Resource Server for `/mcp`, verifying `iss`, `aud`, `resource`, `exp`, optional `acr`/`amr`, `scope`/`scp`, `disabled_at`, `tokens_valid_after`, and blocking cross-IdP email collisions per [`adr-0014-stage5c-enterprise-idp.md`](./adr-0014-stage5c-enterprise-idp.md)). SAML 2.0 / SCIM 2.0 remain deferred to `PR 44`.
- **Entry Points**: 認証方式、操作、業務処理と例外は下記の[入口台帳](#entry-points)を参照。
- **DB Transaction / Outbox / Recovery Boundaries**: Core parent tables (`workspaces`, `projects`, `users`, `tasks`) are protected against `DROP`/`RENAME` by `assertSafeMigrationSql` in [`packages/persistence/common/src/migrations.ts`](../packages/persistence/common/src/migrations.ts) and may only expand via `ALTER TABLE ... ADD COLUMN`. Full-table encrypted backup & restore requires `prood restore finalize` before serving traffic and triggers SSE `resync`.
- **Audit / Timeline / Telemetry Separation**: Retraced holds audit trails (`OBS-01`); TimelineKit displays user-facing comments/activity (never used as audit SoT); OpenTelemetry OTLP/HTTP telemetry (`OBS-03`, `@prood/integration-otel`) exports redacted traces/metrics independently without sampling audit events.
- **Failure Isolation & Degraded Operation**: External HTTP, SMTP, LLM, and Retraced calls execute outside DB transactions. If Retraced is unreachable, durable `outbox_events` queue for worker redelivery while core task/note reads, normal edits, authentication disable/revoke, and recovery remain 100% available; once undelivered backlog exceeds `PROOD_AUDIT_BACKPRESSURE_*` thresholds (`PR 45` / [`adr-0015`](./adr-0015-stage5c-retraced-capacity-stop.md)), high-risk mutations fail closed (`503 AUDIT_BACKPRESSURE`) until drained (optional S3 Object Lock WORM archive remains deferred to `PR 46`). If AI/LLM is offline or disabled, manual task/note workflows continue unaffected. Benchmarks and SLAs are tracked in [`benchmarks.md`](./benchmarks.md).

<a id="entry-points"></a>
### 入口台帳

外部サービスへの送信は[外部通信台帳と接続先の管理方針](outbound-connections.md)を参照。

確認版 `050985d`。 [サーバー起動・CLI](../apps/server/src/index.ts)、[HTTP登録](../apps/server/src/app.ts)、[各ルート](../apps/server/src/routes)、[MCP](../packages/integrations/mcp-sdk/src)、[ワーカー](../apps/worker/src/worker.ts)と照合。Web管理画面もAPIの権限判定を通ります。以下の記録には業務監査と運用記録の両方を含みます。HTTP計測は監査の代替にはなりません。

| 入口 | 認証・境界 | 操作と処理・記録 |
| --- | --- | --- |
| `/api/worker/*` | HTTPS、職務専用の資格情報またはトークン。ブラウザーセッションとの混在不可 | 資格交換、権限照会、依頼一覧、引き受け・更新・待ち・再開・返却・結果提出、再送結果の照会。ローカルの worker_audit に成功・拒否を記録 |
| `/api/v1/workspaces/:workspaceId/workers/audit` | 人の管理者セッション | [AI担当者の監査照会](adr-0018-ai-assignee.md)。記録時の組織に限定し、配送滞留中も参照可能 |
| `/api/v1/workspaces/:workspaceId/workers` と配下 | 人のセッション。停止は管理者または責任者、延長は有効な責任者本人、ほかは管理者 | [AI担当者の管理](adr-0018-ai-assignee.md)。登録・職務許可・期限・停止・再開 |
| `/api/v1/workspaces/:workspaceId/projects/:id/worker-inbox` | 人のセッションとプロジェクト・課題ごとの閲覧権限 | AIの結果の確認待ち・人への引き継ぎ。課題ID、確認待ちかどうか、対応理由のみ |
| `/api/v1/workspaces/:workspaceId/tasks/:id/worker` | 人のセッションと課題の閲覧権限。更新は編集権限も必要 | 結果履歴の照会・依頼・待ちへの回答・差し戻し・取り上げ。取り上げは監査配送滞留中も許可 |
| Web静的配信・画面遷移 | 公開 | HTML、アセット、同意・自動化画面の配信と転送のみ。業務データを返さず、必要なアクセス記録は配信元で取得 |
| `/api/v1/replay-policy` | 公開・読み取り専用 | HTTP・MCP向けの再送キー形式、公開世代、DB時刻、旧形式の切替時刻。利用者・業務情報を含めずキャッシュ禁止 |
| `/healthz`、`/api/v1/health`、`/api/v1/auth/profile`、`/.well-known/*` | 公開 | 稼働確認、ログイン方式・OAuth探索情報。サーバーが応答しHTTP計測で確認 |
| `/api/auth/*` Standalone | Better Auth。登録・ログインはセッション確立前、ログアウトは本人セッション | アカウント・セッション管理。認証基盤が処理し、認証失敗記録とHTTP計測で確認 |
| OAuth発行・登録・鍵公開 | StandaloneのOAuthプロバイダー。公開メタデータ・クライアント登録と利用者の同意・コード交換を区別 | プロバイダーがクライアント、同意、トークンを管理。登録の制限は #144 で追跡。HTTP計測と登録状態で確認 |
| Enterpriseログイン・コールバック | 外部OIDC、コード＋PKCE | IdPの本人確認を経てローカルセッションを発行。IdP側の履歴と認証失敗記録 |
| Enterprise緊急ログイン | 有効時のみ専用のローカル認証 | 通常のIdP経路が使えない場合の認証処理。認証失敗記録と運用側の利用記録 |
| `/api/v1/bootstrap/status` | 公開 | 初期化可否のみ照会。初期管理者の作成前にも必要。HTTP計測 |
| `/api/v1/bootstrap/admin` | 初期化トークン | bootstrapInitialAdmin による初期管理者作成 |
| `/api/v1/invitations/accept` | 招待トークン、既存セッションがあれば本人も確認 | acceptInvitation による参加 |
| `/api/v1/auth/password-reset/complete` | 再設定トークン | completePasswordReset による再設定 |
| その他の `/api/v1/*` | Webセッション＋対象ごとの権限 | 本人・所属照会、仕事・ノート・添付・メッセージ・通知・ポートフォリオ・承認・AI・設定・自動化など。各ルートからアプリケーションの照会・更新処理へ。本人の認証情報は認証基盤を参照 |
| 管理画面・管理API | Webセッション＋該当するインスタンス／ワークスペース管理権限 | 登録方針、メンバー・招待、監査閲覧、連携設定。管理処理を通し、AccessKit稼働状態は管理者向け診断として照会 |
| SSE `/api/v1/workspaces/:workspaceId/events` | セッションと所属を接続時・配信中に再確認 | realtimeUseCases から変更通知・再同期を配信 |
| GitHub Webhook `POST /api/webhooks/github/:webhookId` | Webhookごとの署名検証 | receiveGithubWebhook が配送を記録し、関連付け・設定に応じたタスク状態更新を処理 |
| MCP `/mcp` と配下 | Standalone発行のBearer、またはEnterpriseの外部発行Bearer。スコープと現行権限 | SDKのツール登録から対象の照会・更新処理へ。返却時の監査強化は #193 |
| ジョブ（組込・別プロセス） | 配備したワーカーのDB・連携権限 | 承認失効、予定実行、メール、期限通知、outbox配送、Draflow実行、保持期限処理・添付回収・復元用の権限と削除状態の書き出し。業務処理と配送・保守処理の結果は実行状態、キュー、ワーカーのログ・計測で確認 |

#### CLI

全行ともホストの実行権限、DB接続権限、必要に応じて保管先・鍵の権限を前提とします。保守作業では担当者が実行日時・対象環境・操作・結果を作業記録に残します。標準出力と終了コードを確認し、トークン・本文・鍵は転記しません。保守用CLIの一律の自動監査は未完了です（#200）。

| コマンド | 操作と処理・業務処理を経由しない理由 | 実行監査（#200） |
| --- | --- | --- |
| `admin create` | 初期管理者作成 createInitialAdminDirect | admin.created。初期化担当者IDの必須指定なし |
| `admin external-admin` | 外部IDの初期管理者作成 createExternalInitialAdmin | admin.created。初期化担当者IDの必須指定なし |
| `admin bootstrap-token` | 初期化用トークン発行 issueBootstrapToken | system として発行を記録。担当者IDなし |
| `admin reset-password-token` | 対象と管理者を照合し issuePasswordResetToken で再設定用トークン発行 | 管理者による発行を記録。CLI入力エラーを含む全失敗の記録は未確認 |
| `admin completion-preflight` | 移行前の旧スキーマを直接読み、完了状態の差分を報告 | 読取専用。作業記録で管理 |
| `admin completion-backfill` | 旧スキーマにレビュー済み計画を適用する移行専用処理 backfillTaskCompletion | v66 に限定。管理者を照合しタスクごとの成功を同時確定。失敗時は別途記録 |
| `admin purge-preflight` | [過去の完全削除分](permanent-deletion.md#過去分の読み取り専用検査)を種類・判定別に集計 | 読取専用。本文・キー・個別IDは出力しない |
| `admin status-field-preflight` | 移行前の定義と値を直接検査し、変換可否を報告 | 読取専用。作業記録で管理 |
| `admin worker-secret` | 職務の資格を更新し、非公開ファイルへ書き込む | ワークスペース管理者を確認し、旧資格・トークンの失効と監査を同時確定 |
| `admin worker-stop` | ホスト管理権限で個別・一括停止 | IdP・外部監査配送に依存せず、対象と停止理由をローカル監査に記録 |
| `admin business-app-secret` | [業務アプリの資格情報を発行・交換](business-apps.md)。非公開ファイルに一度だけ書き込む | 管理者と登録版を照合。DBへの保存と成功監査を同時確定。ファイル書込は確定後 |
| `admin mcp-control` | [MCPの緊急停止・再開・許可・取消](mcp-control.md) | 有効なインスタンス管理者。設定と監査を同時確定 |
| `admin status-field-role` | 書き込み停止中に changeStatusRole で定義と値を一括移行。[移行手順](phase32-b2-status-field-migration.md)を参照 | 実行者ID必須。成功監査と更新を同時確定し、拒否・失敗は別途記録 |
| `backup sqlite` | 業務単位で分割せず整合したDB全体を退避する backupSqliteDatabase | DB外の監査先に実行者、対象のハッシュ、開始・結果を記録 |
| `backup postgres` | 同じ目的でPostgreSQLを退避する backupPostgresDatabase | DB外の監査先に実行者、対象のハッシュ、開始・結果を記録 |
| `restore sqlite` | 業務処理を開始できる状態にDB全体を戻す restoreSqliteDatabase | 復元対象外に開始・DB復元・再同期・結果を記録 |
| `restore postgres` | 同じ目的でPostgreSQLを復元する restorePostgresDatabase | 復元対象外に開始・DB復元・再同期・結果を記録 |
| `restore finalize` | realtimeUseCases.finalizeRestore で復元後の再同期を確定 | 単独実行もDB外で記録。起動時の自動処理は別経路 |

[バックアップ・復元の実行監査と中断時の手順](deployment-and-recovery.md#maintenance-journal)を参照。外部操作はDBと同時に確定できない。開始記録だけがある場合は成功と判定しない。実行者IDは申告値で、ホスト認証や実行権限の管理は別途必要。

**直接書き込みの検査**　CI では `node scripts/check-direct-writes.mjs` が apps・packages・scripts のJS/TSを走査し、[許可一覧](../scripts/direct-writes.json)とファイル・関数・操作・対象テーブル・出現数を照合する。保守CLIも対象。既存の永続化層・マイグレーション、認証とストレージのアダプター、添付処理、保守・計測・ビルド用スクリプトを個別に登録する。登録は監査要件の充足を意味しない。

入口（apps、features、MCP SDK）では、DB・ファイル保存先の実行時の読み込みも同じ一覧で照合する。型だけの参照は含めない。静的な名前付き参照は元の名前で、動的な読み込みはモジュール単位で記録する。現在の登録理由は次のとおり。

| ファイル | 用途 |
| --- | --- |
| apps/server/src/index.ts | 起動時の接続と依存の組み立て、静的ファイルの配信、保守CLIと実行記録 |
| apps/worker/src/index.ts | 接続と保存先の組み立て、復旧状態の確認 |
| apps/worker/src/recovery.ts | 復旧用の派生ファイルの作成・一時ファイルの片付け |
| apps/web/build.mjs | Web配布ファイルの生成 |

HTTPルートやMCPツールに保存先を追加した場合は業務処理への移動を先に検討する。上記のファイル内でも新たな操作や読み込みは差分として扱う。


検出対象はKyselyの書き込み、静的に判別できるSQL、Nodeのファイル更新、ストレージ操作。動的SQLや独自のラッパー、同一関数内で件数が変わらない置換は個別レビューが必要。変更時は `node scripts/check-direct-writes.mjs --list` の差分を確認し、業務処理を通せない理由、権限確認、失敗時の整合性と監査をレビューしてから該当する行だけを更新する。

**33-D2-5 受入判定**　次の範囲を自動検証する。外部監査先の永続性・保管期間・担当者本人との照合は運用環境で確認する。

| 対象 | 受入条件 | 検証箇所 |
| --- | --- | --- |
| DB内の修復 | 成功監査の保存拒否で業務変更と途中の成功監査が残らず、失敗理由が残る | phase33d2-maintenance、phase32a1-completion-preflight の両DB契約 |
| 退避・復元 | 開始記録を保存できないときは実行しない。復元と再同期を区別し、パスや認証情報を含めない | maintenance-audit、backup-restore の単体試験、smoke-runtime の両DB退避 |
| 再同期 | 単独実行の外部記録と復元後の再同期を確認する | stage2-16、stage2-13a、stage3-22 のDB契約と復元E2E |
| CI | 未登録の直接更新または別の名前付き関数への移動で許可一覧と不一致になる | direct-writes.test.ts と check-direct-writes.mjs |

#### 更新契約の確認状況

| 操作 | 競合時の扱い | 再送時の扱い | 追跡 |
| --- | --- | --- | --- |
| MCPタスク更新 | update_task は事前に取得した expectedVersion が必須 | 競合時は再取得して差分を確認する | #143 |
| 通常承認 | 決定は承認の版と保留状態を確認。取消は版省略可 | 同時決定では1件だけ成立 | #142・#143 |
| 期限変更依頼 | 新規申請と承認後の適用条件を分ける | 応答不明時は同じキーを使用。キーなしの重複排除は同内容の保留中に限る | #197 |
| タスクの工数訂正 | 単独操作。別項目と混在したら全体を400で拒否 | 他人の工数に対する権限拒否は監査する | #145 |

[更新契約](mutation-contracts.md)と[33-H4の受入範囲](phase33-h4-acceptance.md)を参照。

#### 入口・表を変更する開発手順

1. 入口を追加・変更・廃止するPRでは、この台帳の認証、許可する操作、対応する業務処理を見直します。直接処理する場合は理由と記録先を記載します。CLIはサブコマンドごとに1行とし、更新処理には競合・再送の扱いも記載します。
2. [登録一覧](entry-points.md)は `pnpm exec vitest run --project unit project-profile -u` で更新し、差分を実装と照合してコミットします。通常のCIでは更新せず比較します。対象はサーバーの静的ルート登録、MCPカタログとワーカーの実行フェーズです。新しい登録方式・動的ルート・別の起動元を導入するときは抽出処理も更新します。ワイルドカード内部の分岐と実際の認可はコードレビューと個別試験で確認します。
3. 表を追加・改名・廃止するPRでは、移行と同時に正本の所有者、外部入力元、再生成元、保持・削除と復元への影響を確認します。全表の分類にDB別の適用範囲を記載し、各表は1回だけ列挙します。移行後の実表を両DBの契約試験で照合し、確認版を更新します。

```sh
pnpm exec vitest run --project unit project-profile
PROOD_TEST_DB=sqlite pnpm exec vitest run --project db-contracts migration-runner -t 'project profile'
# DATABASE_URL は専用のテスト用PostgreSQLに設定
PROOD_TEST_DB=postgres pnpm exec vitest run --project db-contracts migration-runner -t 'project profile'
```

---

## 3. OSS 採用と保守 (Adopted OSS & Reusable Kits)

Package manager: `pnpm@10.34.9` with committed `pnpm-lock.yaml`, Node.js `>=26.13.0 <27`, `pnpm.onlyBuiltDependencies: ["better-sqlite3", "esbuild"]`. Dependency isolation is enforced statically by [`scripts/check-boundaries.mjs`](../scripts/check-boundaries.mjs), and eager shell transfer size ([Phase 41-E](phase41-e-validation.md) Docker build: `8,269 B` gzip, target `<= 12,288 B`, hard limit `16,384 B`) is checked by [`scripts/measure-shell.mjs`](../scripts/measure-shell.mjs).

| OSS / Component | Adopted Version Spec | Role / Boundary | Notes / Upgrade / Exit Strategy |
| --- | --- | --- | --- |
| `hono` / `@hono/node-server` | `^4.13.23` / `^2.1.11` | HTTP routing & Node server adapter (`apps/server`) | Thin transport adapter; Node startup isolated to `apps/server/src/index.ts` |
| `kysely` | `^0.29.9` | Typed query builder inside `@prood/persistence-common` | Isolated from `@prood/domain`, `@prood/contracts`, `@prood/application` |
| `pg` / `better-sqlite3` | `^8.23.1` / `^13.2.0` | PostgreSQL & SQLite drivers (`@prood/persistence-{postgres,sqlite}`) | Tested separately on real PG 16/18 and real SQLite WAL files |
| `better-auth` / `@better-auth/oauth-provider` | `^1.7.28` / `^1.7.28` | Auth sessions & Standalone OAuth 2.1 / OIDC issuer (`@prood/integration-better-auth`) | Standalone default; Enterprise profile cleanly delegates via `@prood/integration-enterprise-oidc` (`SEC-05`, `PR 43`) |
| `jose` | `^6.0.0` | JWT / JWKS verification | Standard Web Crypto verification |
| `@modelcontextprotocol/sdk` | `^1.32.2` | Production `/mcp` transport adapter (`@prood/integration-mcp-sdk`) | Replaced `fastmcp` in Stage 5C `PR 42b` per `ADR-0013` (shared 76-tool registry & HTTP/session guard) |
| `zod` | `^4.1.13` | Boundary schema validation | Transport/integration schema validation |
| `nodemailer` | `^11.4.1` | SMTP notification adapter (`@prood/integration-email`) | External I/O strictly outside DB TX; verified against live Mailpit |
| `@accesskit-js/core`, `@accesskit-js/provider-casl`, `@accesskit-js/plan-kysely`, `@casl/ability` | npm `0.1.1` (Developer Preview) / `7.1.3` | Dual RBAC policy compilation, CASL rule matcher & Kysely pushdown (`@prood/integration-accesskit`) | Modes `off` / `shadow` / `dual` (`PROOD_ACCESSKIT_MODE`); status restricted to instance admins |
| `@prood/integration-otel` | `0.0.1` (workspace) | Zero-external-dep OTLP/HTTP JSON trace & metric exporter (`PR 41` / `Hardening-5Bb`) | Bounded cardinality/queues, PII scrubbing, isolated from audit outbox & core business TX |
| `gridstack` / `echarts` | `^14.1.1` / `^6.1.0` | Lazy-loaded Project Dashboard layout & charts | Excluded from eager shell bundle |
| `@nobita/core`, `@nobita/element` | vendored `0.1.1` | Lazy-loaded Knowledge editor & `@nobita/element/lite` task description Markdown editor (`PR 48`) | Host owns permissions, versions, conflicts, ADR-0004 media validation, and AI proposal separation |
| `@draflow/rules`, `@draflow/host-conformance` | vendored `0.1.0` / `0.6.0` | Automation graph rules & conformance suite (84/84 pass) | Host owns business commits, approvals, and idempotency |
| `@timelinekit/core`, `@timelinekit/element` | vendored [`0.5.1`](timelinekit-v0.5.1.md) | Lazy-loaded task timeline/comments UI | Host owns ACL, `audience`, `submissionId` receipts and personal bookmarks |
| External services | Retraced, LiteLLM, SMTP, S3-compatible | Optional/external audit store, LLM gateway, mail, object storage | Isolated behind `@prood/integration-*` packages; verified in `stage4-exit-integration` |

---

## 4. Fit & Gap (`01_Standard.md` 全規範照合)

L0の再評価は [Phase 33-H3 受入確認](phase33-h3-l0.md) を参照。

| Standard ID | Current Evidence | Verdict | Acceptance ID / Issue / Stage |
| --- | --- | --- | --- |
| `ARC-01` | Module boundaries & ownership documented in [`architecture-decisions.md`](./architecture-decisions.md) & this profile; vendored kits accessed via public exports | **Already Satisfied** | `AC-01`, `S0` |
| `ARC-02` | Node.js modular monolith (`apps/server`, `apps/worker`) + explicit ADRs ([`adr-0001`](./adr-0001-cloudflare-workers-portability.md), [`adr-0002`](./adr-0002-worker-and-draflow-boundary.md)) | **Already Satisfied** | `AC-02` |
| `ARC-03` | `packages/domain` has zero runtime dependencies; `check-boundaries.mjs` enforces zero reverse/node/driver imports | **Already Satisfied** | `AC-03` |
| `ARC-04` | No direct cross-app DB reads/writes; integration strictly via HTTP, MCP, Outbox/Retraced, and package ports | **Already Satisfied** | `AC-01` |
| `ARC-05` | Reuses Hono, Kysely, Better Auth, GridStack, ECharts, Nobita, Draflow, TimelineKit, and AccessKit (`@accesskit-js/*`, `@casl/ability`); Vanilla DOM List/Board preserves eager shell budget (`<= 12,288 B` gzip target) while rendering typed Custom Fields (`PR 38`) | **Already Satisfied** | `AC-02`, Stage 5B `PR 37–38` |
| `ARC-06` | Decisions governed by dual-DB contract suites and conformance gates (`benchmarks.md`), not completion claims alone | **Already Satisfied** | `AC-02`, `PR 28–32` |
| `ARC-07` | No universal runtime framework; thin domain-focused packages and recipes only | **Already Satisfied** | `AC-02` |
| `ARC-08` | Verified vs deferred/conditional vs unverified scopes explicitly declared in this Profile (`v44`), `benchmarks.md`, and `stage5c-implementation-plan.md` | **Already Satisfied** | `AC-03`, `S0`..`Stage 5C PR 50` |
| `SEC-01` | HTTP, MCP, Automation/Draflow, and Worker routes invoke shared `@prood/application` use cases with unified AuthZ and MCP scope gates | **Already Satisfied** | `AC-04`, `PR 28`, `PR 29b`, `Hardening-4.5a` |
| `SEC-02` | Default-deny, fail-closed checks, cross-workspace/private-project isolation, and AccessKit `off`/`shadow`/`dual` enforcement verified across SQLite & PG contracts and E2E (`PR 37`, `Hardening-5Ba/5Bc`) | **Already Satisfied** | `AC-05`, Stage 5B `PR 37`, `Hardening-5Ba/5Bc` |
| `SEC-03` | `(auth_provider, auth_subject)` mapped to internal `usr_*`; unverified email linking blocked; client/LLM claims untrusted | **Already Satisfied** | `AC-05`, `AC-06` |
| `SEC-04` | OAuth JWT/scope/audience/resource verified; H2-P1 human delegation bounded; MCP high-risk bulk delete withheld pending ADR-036 AI delegation contract | **Already Satisfied** | `AC-07`, `AC-08`, `PR 28`, `PR 29b`, `Hardening-4.5a` |
| `SEC-05` | `PROOD_AUTH_PROFILE=standalone\|enterprise` implemented with external OIDC + `/mcp` external JWKS RS + fail-closed break-glass audit (`PR 43`, [`adr-0014`](./adr-0014-stage5c-enterprise-idp.md)); verified across SQLite & PG 16/18 with local OIDC/JWKS server. Live Okta/Entra/Keycloak tenant checks & SAML/SCIM (`PR 44`) remain | **Partial / Validated (Local OIDC/JWKS)** — Live IdP & `PR 44` SAML/SCIM pending | `AC-06`, `AC-07`, Stage 5C `PR 43–44` |
| `SEC-06` | SQL pre-filter authorization before `COUNT`/`LIMIT`/search (`stage3-22-search-fts`, dashboard/portfolio parity `AC-37`, `ProjectSection`, view filters, Custom Fields, Dev Flow cycles/triage) | **Already Satisfied** | `AC-09`, `AC-10`, `PR 28`, `PR 29a`, `Hardening-4.5a`, Stage 5B `PR 38–40` |
| `SEC-07` | Explicit DTO mapping, private-project zero-leakage errors (`404` uniformity), `workspaceId`-bound attachment/link/subtask/triage/portfolio checks | **Already Satisfied** | `AC-10`, `AC-11`, `PR 29a/b`, `Hardening-4.5a`, `PR 36`, Stage 5B `PR 37–41` |
| `SEC-08` | Optimistic locking (`expectedVersion`), SSE live re-auth, atomic TX re-checks, full-set re-auth on `bulk` (`PR 29b` + `Hardening-4.5a` idempotent replay re-auth), and UI generation/role resets (`UI-01`) | **Already Satisfied** | `AC-12`, `AC-13`, `PR 29b`, `Hardening-4.5a/b`, `PR 36` |
| `SEC-09` | Published automation rule & approval policy revisions (`adr-0006`, `adr-0007`) plus AccessKit compiled policy revisioning (`PR 37`) bound to executions | **Already Satisfied** | `AC-14`, Stage 5B `PR 37` |
| `SEC-10` | AuthZ operates independently of Retraced, LiteLLM, SMTP outages; fail-closed on DB errors | **Already Satisfied** | `AC-15`, `AC-16` |
| `SEC-11` | AI prompts/search built after DB visibility filtering, never relying on post-generation DLP masking alone | **Already Satisfied** | `AC-17` |
| `SEC-12` | Bounded request/file/upload limits, MIME/SVG validation (`attachment.ts`), strict MCP schemas & bounded filter/layout limits (`PR 28`, `PR 29a/b`, `Hardening-4.5a`) | **Already Satisfied** | `AC-18`, `PR 28`, `PR 29a/b`, `Hardening-4.5a`, `PR 36` |
| `SEC-13` | `workspaceId` AAD v2 AES encryption for AI keys, hashed/scoped tokens, secret hygiene | **Already Satisfied** | `AC-07`, `AC-19` |
| `SEC-14` | All external integrations isolated behind `@prood/integration-*`; LLM SSRF/DNS protections (`PR 27H-1/3`) | **Already Satisfied** | `AC-19` |
| `DAT-01` | Enterprise PG + Standalone SQLite dual support maintained with separate independent CI & benchmarks | **Already Satisfied** | `AC-20` |
| `DAT-02` | `assertSafeMigrationSql` parent guards, PG `FOR UPDATE`/lock ordering, SQLite `BEGIN IMMEDIATE` + bounded retry, dual-DB migration tests | **Already Satisfied** | `AC-20`, `PR 28`, `PR 29a` |
| `DAT-03` | Atomic `UnitOfWork.run` persisting domain changes + `outbox_events` + `idempotency_records`, plus entry-point denial audit writes | **Already Satisfied** | `AC-22`, `PR 28`, `PR 29b` |
| `DAT-04` | Logical `operationId` / `Idempotency-Key`, conflict detection (`409`), leased worker backoff/reclaim, out-of-order SSE cursor resync | **Already Satisfied** | `AC-23`, `AC-24`, `PR 28`, `PR 29b` |
| `DAT-05` | Encrypted full-table backup (incl. Stage 5A/5B tables & topological self-FK ordering), `prood restore finalize`, SSE `resync`, and attachment/outbox/webhook reconciliation runbooks (`deployment-and-recovery.md`) | **Already Satisfied** | `AC-25`, `PR 28`, `PR 38`, `Hardening-5Ba/5Bc` |
| `DAT-06` | Proven existing leased transactional Outbox (`apps/worker`) on both PG and SQLite | **Already Satisfied** (equivalent) | `AC-24` |
| `OBS-01` | Distinct storage & semantics for Retraced audit log vs TimelineKit comments/activity | **Already Satisfied** | `AC-26` |
| `OBS-02` | Durable outbox delivery, duplicate protection, and fail-closed Capacity-Stop backlog protection (`PR 45`, [`adr-0015`](./adr-0015-stage5c-retraced-capacity-stop.md), verified across SQLite, PG 16/18, live Retraced v1.13.1, and Stage 5C Exit E2E/Backup) implemented; optional S3 Object Lock WORM archive (`PR 46`) remains conditional (`OD-05`) | **Satisfied (Core) / Conditional (WORM PR 46)** | `AC-27`, `AC-42`, Stage 5C `PR 45–46` |
| `OBS-03` | OpenTelemetry OTLP/HTTP traces, SLO metrics, W3C `traceparent`, sanitized `x-correlation-id`, PII stripping, low-cardinality labels, unsampled audit isolation (`PR 41`) | **Already Satisfied** | `AC-28`, `AC-29`, Stage 5B `PR 41` |
| `OPS-01` | Timeouts, rate limits (`PR 27H-3`), LLM/Retraced outage isolation, backpressure | **Already Satisfied** | `AC-29`, `AC-42` |
| `OPS-02` | Deployment profiles, recovery runbooks (`deployment-and-recovery.md`), and performance baselines (`benchmarks.md`) documented | **Already Satisfied** | `AC-29` |
| `AI-01` | Per-workspace AI config, model routing, key encryption, rate limits; strict local/no-egress boundary enforced when external AI disabled | **Already Satisfied** | `AC-30` |
| `AI-02` | Visibility pre-filtering & cross-project zero-leakage verified in AI search assist (`PR 27H-3`); Onyx CE not adopted | **Already Satisfied** | `AC-17`, `AC-31` |
| `AI-03` | AI outages preserve 100% manual task/note workflows; AI suggestions never auto-commit business mutations | **Already Satisfied** | `AC-32` |
| `ANA-01` / `ANA-02` | Shirokuma/Trino/Polaris Data Plane not applicable to Prood | **N/A** | — |
| `UI-01` | Server-authoritative AuthZ; centralized `WorkspaceGenerationGuard`, same-workspace user switch reset, viewer-demotion draft/queue cancellation (`Hardening-4.5b/c`), and `@mention` popover read-only / authority cleanup (`PR 47`) | **Already Satisfied** | `AC-34`, `Refactor-2`, `PR 30–32`, `Hardening-4.5b/c`, `PR 47` |
| `UI-02` | Standard DOM / Web Components (`Nobita`, `TimelineKit`), `en`/`ja` i18n, IME guards (`Nobita` + `@mention` popover), List `startOn`/view-layout controls (`PR 47`), strict CSP, Playwright Chromium full E2E suite, and Cross-browser Nobita IME checks (`WebKit` & `Firefox`); Safari real-device screen reader unverified | **Already Satisfied** | `AC-35`, `PR 30–32`, `PR 47` |
| `ENG-01` | `1 PR = 1 delta` enforced via roadmap split (`S0`..`Stage 5C PR 42–50`) + Codex/independent review gates | **Already Satisfied** | `AC-38` |
| `ENG-02` | Pinned `pnpm-lock.yaml`, `fastmcp` removed (`PR 42b`), minimal runtime deps, zero external runtime deps in core; CycloneDX SBOM & automated advisory SLA CI tracked as post-5C enhancement (`OD-07`) | **Minor Adjustment (Tracked `OD-07`)** | `AC-39`, `PR 42b`, `PR 50` |
| `ENG-03` | Versioned contracts (`CONTRACT_VERSION`), additive expand-only parent schema migrations (`assertSafeMigrationSql`), consumer & migration upgrade tests | **Already Satisfied** | `AC-40`, `PR 28`, `PR 29a` |
| `ENG-04` | Separate SQLite & PostgreSQL 16/18 unit/contract/SLA/integration/E2E evidence & explicit benchmark conditions in `benchmarks.md` (incl. Stage 5C Exit) | **Already Satisfied** | `AC-41`, `PR 50` |
| `ENG-05` | TypeScript ESM, `pnpm`, Vitest, Playwright, `tsc -b`, `check-boundaries.mjs` active | **Already Satisfied** | `AC-41` |

---

## 5. 例外・移行計画 (Exceptions & Transition Plan)

| Standard ID / Profile | Reason for Difference / Equivalent Guarantee | Residual Risk | Record / Owner / Re-evaluation Trigger |
| --- | --- | --- | --- |
| `DAT-01` (Dual SQLite + PostgreSQL Official Support) | Product Philosophy mandates parity on both embedded single-host SQLite WAL and multi-process PostgreSQL; both run full independent CI & migration suites | Higher migration & locking test surface across two SQL dialects | Recorded in [`architecture-decisions.md`](./architecture-decisions.md); owner: PO; re-evaluate only if standalone SQLite profile is retired |
| `DAT-06` (Existing Outbox vs `pg-boss`) | Prood already operates a verified, benchmarked transactional `outbox_events` + leased `apps/worker` implementation on both DBs (`05_Data_Async_Audit_Observability.md §3` permits retaining safe existing outboxes) | Custom worker lease/retry code maintained in-repo instead of upstream `pg-boss` | [`adr-0002`](./adr-0002-worker-and-draflow-boundary.md), [`adr-0003`](./adr-0003-retraced-delivery-and-scope.md); re-evaluate if PG job fan-out exceeds current worker capacity |
| `SEC-05` (Standalone Better Auth OAuth Issuer / Stage 5C OIDC Core) | Standalone self-contained auth supports independent deployments; `PR 43` adds standard OIDC 1.0 + `/mcp` external JWKS profile (`@prood/integration-enterprise-oidc`) | Live vendor-tenant quirk checks (Okta/Entra/Keycloak) and SAML 2.0 / SCIM 2.0 (`PR 44`) remain until target IdP requirements finalize | [`adr-0014`](./adr-0014-stage5c-enterprise-idp.md), Stage 5C `PR 43–44`; owner: PO |
| `ARC-05` (Vanilla DOM List/Board in Stage 4.5 / 5A / 5B) | Vanilla DOM `TaskList`/`TaskBoard` + typed Custom Fields preserve Eager Shell `<= 12,288 B` gzip ([measurement](phase41-e-validation.md)) without heavy grid framework overhead | Revisit virtualized grid engine if dynamic custom-field matrix views expand further in Stage 5C+ | Stage 5B `PR 38` (`Custom Fields`); owner: PO |

- **Existing Assets Stabilized**: Stage 0–5A core + Hardening-4.5a–c & Hardening-5Aa–c + Stage 5B PR 37–41 & Hardening-5Ba–c + Stage 5C Core PR 42 / 42b / 43 / 45 / 47 / 50 (`v44`), H2-P1 approvals, `@prood/integration-accesskit`, `@prood/integration-mcp-sdk`, `@prood/integration-enterprise-oidc`, `@prood/integration-otel`, `check-boundaries.mjs`, dual-DB contract/SLA/E2E harness, `measure-shell.mjs`.
- **Completed Delivery Path**: `S0 (docs/project-profile.md)` → `Refactor-1` → `PR 28` → `PR 29a` → `PR 29b` → `Refactor-2` → `PR 30–31` → `Refactor-3` → `PR 32` → `Hardening-4.5a–c` → `Stage 5A (PR 33–36)` → `Hardening-5Aa–c` → `Stage 5B (PR 37–41)` → `Hardening-5Ba–c` → `Stage 5C PR 42 / PR 42b (MCP Registry & Official SDK)` → `Stage 5C PR 43 (Enterprise OIDC/JWKS Separation)` → `Stage 5C PR 45 (Retraced Capacity-Stop)` → `Stage 5C PR 47 (Deferred UI Completion)` → `Stage 5C PR 50 (Exit Verification & Conditional Go Gate)`.
- **Completed Verification Scope**: Stage 5A UI (`PR 33–36`), `task_recurrence_runs` & Stage 5B (`v44`) dual-DB SQLite/PostgreSQL encrypted backup/restore, real-browser `Hardening-5Ac` & `Hardening-5Bc` E2E (`AccessKit dual`, `Viewer RO`, `required CF draft over SSE`, `UI-01` demotion draft reset, projectless Profile/OOO & multi-tab SSE), Stage 5B PR 37–41 (`AccessKit I3-02`, `Custom Fields`, `Portfolios`, `Dev Flow`, `Profile/OOO & OTel`), Stage 5C PR 42 / 42b (`@prood/integration-mcp-sdk` 76-tool catalog, `fastmcp` removal, BEFORE-removal OTel span parity & dual-DB OTLP), PR 43 (Enterprise OIDC/JWKS + break-glass across SQLite & PG 16/18), PR 45 (Retraced Capacity-Stop & recovery across SQLite, PG 16/18, and live Retraced), PR 47 (`@mention` IME/`readOnly`, List `startOn`, `createdBy`, `subGroupBy`/`columnOrder`/`showEmptyGroups`/`tab.icon`, Viewer lock across E2E & CI), and **Stage 5C PR 50 Exit Gate (`tests/contracts/stage5c-exit-backup.test.ts` & `tests/e2e/stage5c-exit.spec.ts`)** alongside `benchmarks.md`.
- **Current Gate (`Stage 5C Exit — PR 50` + Phase 28 PR-B / `PR 48`)**: **`Conditional Go`** — Core Stage 5C production requirements and `PR 48` (reactions & Markdown, Schema `v64`) verified across dual DBs and real Chromium E2E; customer/demand-conditional scope (`PR 44` SAML/SCIM, `PR 46` S3 Object Lock, `PR 49` public links/intake forms, live vendor IdP tenant verification, `OD-07` SBOM CI) remains explicitly gated prior to activation.
