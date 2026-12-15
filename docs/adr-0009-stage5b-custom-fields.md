# ADR-0009: Stage 5B Custom Fields (`Schema v40`)

- **Status**: Accepted (`2026-12-08`)
- **Scope**: Stage 5B PR 38 (`custom_field_definitions`, `task_custom_field_values`, `task_custom_field_multi_options`)

## Context

Projects in Prood require typed custom properties beyond fixed core task fields (`text`, `number`, `single_select`, `multi_select`, `date`, `user`, `boolean`) that work identically across SQLite and PostgreSQL, support SQL pre-filtering with zero `SEC-06`/`SEC-07` leakage, preserve historical task data cleanly, and keep the eager Web shell budget (`<= 12,288 B` gzip) untouched.

## Decision

1. **Schema v40 Relational Storage (`sqlite` & `postgres` migrations)**:
   - `custom_field_definitions`: project-scoped typed definitions with `id` (`cfd_*`), `field_type`, `required` (`0`/`1`), `options_json` (ordered `cfo_*` options with `color`, `position`, `archived`), `position`, `version`, and `deleted_at` soft-delete lifecycle. Uniqueness is enforced on active definitions via partial unique index `(project_id, lower(name)) WHERE deleted_at IS NULL`.
   - `task_custom_field_values`: primary key `(task_id, field_id)` storing typed columns (`text_value`, `number_value`, `date_value`, `user_value`, `bool_value`, `option_id`, `multi_option_ids_json`) with driver-matched numeric columns (`REAL` on SQLite, `DOUBLE PRECISION` on PostgreSQL) and composite indexes per typed column for `SEC-06` SQL pre-filtering.
   - `task_custom_field_multi_options`: junction table `(task_id, field_id, option_id)` indexed by `(field_id, option_id, task_id)` so `multi_select` `cf=` queries execute cleanly in SQL without `LIKE`/JSON-table dialect divergence.
2. **AccessKit Dual RBAC & Lifecycle**:
   - Definition reads require `project:read`; creation, updates, reordering, soft-deletion, and restoration require `project:admin`; task value mutations require `task:write` on the task's effective project.
   - Optimistic concurrency (`expectedVersion`) protects definition updates/deletes/restores; duplicate active names and stale versions roll back transactions (`RollbackWorkResultError`) before any subsequent queries (safe for PostgreSQL `25P02` aborted-transaction semantics).
   - `user`-type values verify workspace membership and non-disabled status; `createTask` enforces all active `required: true` project custom fields; removing options on `updateCustomField` cleans stale option references; `moveTask` changing effective project clears prior project custom field values across the moved task and inherited descendants.
3. **`SEC-06` & `SEC-07` Projection Parity**:
   - Repeatable `cf=<fieldId>:<value>` query tokens (including `__empty__`) resolve active definitions in the readable project scope and compile into SQL `EXISTS`/`NOT EXISTS` predicates matching `matchesTaskFilter`.
   - `hydrateTasksCustomFieldsInTx` batch-loads active custom field values for all `TaskDto` projections (`getTask`, `listTasks`, search, bulk edit, start, copy, template replay, realtime SSE).
4. **Lazy Web UI & MCP**:
   - Added `/api/v1/projects/:projectId/custom-fields*` and `/api/v1/tasks/:taskId/custom-fields` REST routes, FastMCP tools (`list_custom_fields`, `create_custom_field`, `update_custom_field`, `set_task_custom_fields`), and lazy Web UI views (`settings-panel.ts`, `task-pane/custom-fields-section.ts`, `task-list/*`) with EN/JA localization solely in lazy bundles.

## Phase 18.2 — Removing fields from a project

Column visibility belongs to the local view. Removing a field hides its definition for the entire project while retaining its ID and values. Administrators can restore it from the column manager or Settings. Restoring in the manager also shows the column in the current browser. Undo of removal preserves prior visibility.

The admin preview at `GET /api/v1/projects/:projectId/custom-fields?usageFor=:fieldId` returns a readable task count and a removal guard. The web client supplies `expectedVersion` and `removalGuard` to DELETE. The server checks usage again under project and definition locks. Used fields and shared columns require a matching guard. Published request routing blocks removal. Saved filters block removal unless the administrator explicitly chooses to clear them and can edit every affected view. The guard covers the affected views and their versions. Clearing only the matching filters and removing the field happen in one transaction. Restoring the field does not recreate cleared filters. A stale preview returns HTTP 409.

Required fields block regular removal. The 12-second creation undo action can remove an unused, unchanged required field only for its creator. The server verifies creation within 30 seconds, allowing for network delay. The client blocks removal during conflicting or pending edits and offers to save or discard unfinished list values before continuing.

Migration 56 records the last writer of each task field value. Old values have an unknown writer and receive the detailed review. No task or writer IDs are returned in the preview.
