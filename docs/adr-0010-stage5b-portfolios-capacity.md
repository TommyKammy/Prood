# ADR-0010: Stage 5B Portfolios & Capacity (`Schema v41`)

- **Status**: Accepted (`2026-12-08`)
- **Scope**: Stage 5B PR 39 (`portfolios`, `portfolio_projects`, `user_capacities`)

## Context

Workspaces managing multiple parallel initiatives need cross-project Portfolios (aggregating health status, open/completed/overdue counts, and average progress across selected projects) alongside a Workspace Workload & Capacity view (comparing each member's open task load against configurable weekly limits). Rollup counts must stay strictly identical to single-project Dashboard metrics (`AC-37`), enforce AccessKit Dual authorization on both `project:aggregate` and `task:aggregate`, never leak hidden private project IDs, and keep the eager Web shell budget (`<= 12,288 B` gzip) untouched.

## Decision

1. **Schema v41 Relational Storage (`sqlite` & `postgres` migrations)**:
   - `portfolios`: workspace-scoped portfolio records (`ptf_*` public IDs) with `name`, `description`, `color`, `owner_user_id`, `version`, and `deleted_at` soft-delete lifecycle. Active name uniqueness is enforced via partial unique index `(workspace_id, lower(name)) WHERE deleted_at IS NULL`.
   - `portfolio_projects`: ordered many-to-many links `(portfolio_id, project_id)` with `position` and composite index `(workspace_id, project_id)` for clean cross-project lookup and cascade cleanup.
   - `user_capacities`: `(workspace_id, user_id)` capacity overrides (`weekly_capacity_tasks`, `weekly_capacity_hours`, `default_task_hours`, `version`) with fallback to domain defaults (`10` tasks, `40` hours, `4` hours/task) when uncustomized.
2. **AccessKit Dual `aggregate` & Privacy Isolation**:
   - Portfolio rollups and workspace workload queries evaluate BOTH `(resourceType: "project", action: "aggregate")` and `(resourceType: "task", action: "aggregate")` for every candidate project, matching `DashboardUseCases` (`AC-37`) 1:1.
   - Private projects unreadable by an actor are never disclosed in `projectIds` or rollup rows, and `setPortfolioProjects` merges new actor-selected readable projects with any pre-existing unreadable private links so a member cannot silently strip another user's private project membership.
   - `user_capacities` writes allow `admin` on any active member and `member` on self only, while `viewer` is read-only everywhere; `expectedVersion` prevents silent lost updates (including first-time `UNIQUE_VIOLATION` race handling).
3. **`AC-37` Single-Snapshot Multi-Project Aggregation**:
   - `PortfolioRepository.aggregateProjectsTasks` mirrors `buildProjectTaskScopeCondition`'s `WITH RECURSIVE project_scope` + `dedup_scope` CTE across all requested projects in one query, supporting both `includeSubtasks=true` (inherited `project_id IS NULL` descendants under `MAX_PARENT_HOPS`) and `includeSubtasks=false`.
4. **Realtime, MCP & Lazy Web UI**:
   - Workspace SSE broadcasts `portfolio.created`, `portfolio.updated`, `portfolio.deleted`, `portfolio.projects.updated`, and `user_capacity.updated`, triggering targeted `"prood:portfolios-refresh"` updates without full workspace reloads.
   - Added 9 `/api/v1/workspaces/:workspaceId/...` routes, 6 FastMCP tools (`list_portfolios`, `create_portfolio`, `set_portfolio_projects`, `get_portfolio_rollup`, `get_workspace_workload`, `upsert_user_capacity`), and lazy `portfolios-view.ts` UI guarded by `UI-01` sequence counters.
