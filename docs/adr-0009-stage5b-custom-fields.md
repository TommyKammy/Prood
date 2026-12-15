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

## Phase 19 — List column order and sizing

The task title stays first. Drag a heading to move a standard or custom column, or use Alt and the left or right arrow. Drag its right edge to resize it. With the edge focused, the arrow keys adjust the width by 8 pixels. Enter or a double-click fits the visible content. Escape cancels a drag. The Options panel also accepts numeric widths and lets users reorder hidden fields.

Only a direct change to the title width disables its automatic sizing. Resizing another column preserves the compact detail layout and any unfinished progress input. An empty progress input leaves the saved percentage unchanged. Tab and Shift+Tab from a custom field follow visible editable cells in row order, with focus retained at the boundary.

The browser stores one layout per user, project and list view. It still reads the older array of custom columns. A personal layout remembers hidden custom fields and their widths. A new list tab inherits the creator’s personal layout in that browser. Resetting clears that override and follows the view’s current defaults. If field definitions fail to load, the user can retry and both personal and shared column settings remain protected until the definitions are available.

Only an explicit save on a writable saved view publishes column settings. Each share carries the view version captured when editing began, even if a live update refreshes the view while the dialog stays open. A version conflict reloads the shared view and preserves the local draft. The client keeps the personal copy until the server accepts the save and keeps newer local edits made while the request was pending.

Shared layouts store the built-in order in `columnOrder` and non-default widths in `columnWidths`. Each visible custom column stores its ID, width and a `slot` counting preceding built-in columns, including hidden ones and excluding the title. Columns in the same slot retain array order. Older entries without a slot follow the built-in columns. Storing each field ID once keeps 50 fields within the existing 4096-byte limit.
