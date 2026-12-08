# ADR-0011: Stage 5B Dev Flow — Triage, Cycles, Similar Issues & GitHub Webhook (`Schema v42`)

- **Status**: Accepted (`2026-12-08`)
- **Scope**: Stage 5B PR 40 (`project_cycles`, `project_github_webhooks`, `github_webhook_deliveries`, `task_github_links`, and additive `tasks` Triage/Cycle columns)

## Context

Development teams using Prood's Dev Projects (`issue_key_namespaces`) need an integrated Linear-style triage-to-cycle-to-PR delivery loop: incoming issues enter a Triage inbox (`pending` / `snoozed` / `accepted` / `declined` / `merged`), accepted work is scheduled into numbered sprint Cycles with automatic carry-over of incomplete work, potential duplicates are surfaced deterministically before triage/creation, and GitHub Pull Request / Issue webhooks automatically link PRs and transition task statuses.

All capabilities must preserve Prood's architectural boundaries: strict `SQL WHERE` pre-filtering across private projects (`SEC-06`/`SEC-07`), AccessKit Dual enforcement (`project` & `task` actions), fail-closed HMAC-SHA256 webhook verification with body size bounds (`SEC-12`) and idempotency replay protection (`DAT-04`), encrypted secret storage (`SEC-13`), atomic status updates routing through `outbox_events` and Draflow `routeTaskEvent` (`DAT-03`), and lazy Web UI chunk loading (`<= 12,288 B` gzip).

## Decision

1. **Schema `v42` (`sqlite` & `postgres` migrations)**:
   - `project_cycles`: per-project numbered cycles (`cyc_*`, monotonic `number` per project, `starts_on`, `ends_on`, `status` in `upcoming | active | completed`, partial unique index `(project_id) WHERE status = 'active' AND deleted_at IS NULL` enforcing at most one active cycle per project).
   - Additive `ALTER TABLE tasks ADD COLUMN` expansion (preserving `assertSafeMigrationSql` parent table rules): `cycle_id`, `triage_state`, `triage_snoozed_until`, `triage_merged_into_task_id`, `triage_decided_by`, `triage_decided_at`.
   - `project_github_webhooks`: per-project GitHub integration config (`ghw_*`) storing AES-GCM encrypted webhook secret (`secret_encrypted` bound to AAD `prood:github-webhook:v1:${workspaceId}:${projectId}`), masked `secret_hint`, normalized `repository_full_name`, and target transition status IDs (`pr_opened_status_id`, `pr_merged_status_id`, `issue_closed_status_id`, `triage_new_issues`). Raw secrets are returned **once** on generation/rotation and excluded from MCP entirely.
   - `github_webhook_deliveries`: durable deduplication & history log keyed uniquely by `(webhook_id, delivery_id)` with `payload_sha256` verification via `.onConflict.doNothing()` to avoid PostgreSQL `25P02` aborts.
   - `task_github_links`: deduplicated `(task_id, kind, repository_full_name, number)` PR/Issue links storing validated `https://` URLs only.
2. **Triage, Cycles & Draflow Integration**:
   - `decideTriageTask` and `receiveGithubWebhook` auto-transitions commit inside a single `runWorkTx`, synchronize `completed_at` and single-task recurrence (`v38`), and emit standard `task.updated` outbox events with `before`/`after` snapshots so `@draflow/rules` (`routeTaskEvent`) fires seamlessly without bypassing Outbox boundaries.
   - Cross-project `moveTask` clears source-project `cycle_id` and `triage_merged_into_task_id` links across both the root task and inherited descendants.
3. **Deterministic Bilingual Similar Issues (`SEC-06` / `UI-02`)**:
   - Candidate retrieval pre-filters `allowedProjectIds` by `canReadProject` + AccessKit Dual `(project:search, task:search)` before querying DB (`SIMILAR_TASKS_CANDIDATE_CAP = 200`), and re-verifies effective projects for inherited subtasks (`project_id IS NULL`). Scoring uses ASCII word + CJK character-bigram Dice similarity with zero external LLM calls (`AI-03`).
4. **GitHub Webhook Trust Boundary & FastMCP Scope**:
   - `POST /api/webhooks/github/:webhookId` validates `X-Hub-Signature-256` via constant-time Web Crypto HMAC-SHA256 outside DB transactions, caps raw bodies at 256 KiB (`413`), rejects payload mismatches for replayed `X-GitHub-Delivery` headers (`409 IDEMPOTENCY_CONFLICT`), and ignores mismatches cleanly.
   - Added 7 scoped FastMCP tools (`list_project_cycles`, `create_project_cycle`, `complete_project_cycle`, `list_triage_tasks`, `decide_triage_task`, `find_similar_tasks`, `list_task_github_links`); GitHub webhook secret configuration remains HTTP Admin-only.
