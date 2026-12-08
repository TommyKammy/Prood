# ADR-0012: Stage 5B User Profile / Out-of-Office & OpenTelemetry Observability (`Schema v43`, `OBS-03`)

- **Status**: Accepted (`2026-12-08`)
- **Scope**: Stage 5B PR 41 (`users` profile/OOO expansion, `user_workspace_ooo_delegations`, `@prood/integration-otel`, `TelemetryPort`)

## Context

To complete Stage 5B, Prood requires two complementary capabilities:
1. **User Profile & Out-of-Office (OOO) availability**: Workspace members need editable profile metadata (`displayName`, `title`, `department`, `bio`, `timezone`, `avatarColor`) and an Out-of-Office schedule/message that integrates directly with H2-P1 approval delegation without duplicating delegation rules or leaking cross-workspace delegation state.
2. **OpenTelemetry Observability (`OBS-03`, `AC-28` / `AC-29`)**: Production HTTP/MCP/Webhook requests and `apps/worker` phases need W3C Trace Context (`traceparent`), sanitized `x-correlation-id` propagation, SLO histograms, and OTLP/HTTP export while preserving zero Node/external-SDK imports inside Cloudflare-portable core layers, zero PII/secret leakage in spans/metrics, bounded cardinality, unsampled audit events, and complete independence when an OTel Collector is unreachable or down.

## Decision

1. **Schema `v43` (`sqlite` & `postgres` migrations)**:
   - Additive column expansion on `users` (preserving `assertSafeMigrationSql` parent-table guarantees): `title`, `department`, `bio`, `timezone`, `avatar_color`, `ooo_enabled` (`INTEGER NOT NULL DEFAULT 0`), `ooo_starts_at`, `ooo_ends_at`, `ooo_message`.
   - Workspace-scoped link table `user_workspace_ooo_delegations (workspace_id, user_id, delegation_id, updated_at)` referencing `approval_delegations(id)` so toggling OOO creates/updates/revokes only OOO-managed H2-P1 delegations while never disturbing manually created `approval_delegations` rows or leaking across workspaces.
2. **Application & MCP Boundaries**:
   - `GET / PATCH /api/v1/me/profile` and `PUT /api/v1/me/out-of-office` validate inputs in `@prood/domain/profile.ts`, lock `users.findByIdForUpdate`, update OOO + linked `approval_delegations` atomically in a single `runWorkTx`, and emit unsampled audit events (`user.profile.updated`, `user.out_of_office.updated`, `approval.delegation.created` / `revoked`) into `outbox_events`.
   - `listWorkspaceMembers` and `listProjectMembers` project workspace-local active OOO state (`outOfOffice`) into member lists and TaskPane assignee selectors.
   - FastMCP adds read-scoped tools `get_my_profile` and `get_workspace_member_availability`.
3. **Pure-Port `@prood/integration-otel` (`OBS-03`)**:
   - `@prood/application/telemetry.ts` defines the pure `TelemetryPort` interface (`createNoopTelemetryPort`), imported by `apps/server/src/app.ts`, `apps/worker/src/worker.ts`, and `@prood/integration-fastmcp`.
   - `@prood/integration-otel` implements OTLP/HTTP JSON export (`/v1/traces` and `/v1/metrics` using Web-Standard `fetch` + `AbortSignal.timeout`, with zero external npm dependencies) and is wired only at `apps/server/src/index.ts` and `apps/worker/src/index.ts`.
   - Every span attribute passes `sanitizeTelemetryAttributes` (stripping secrets, tokens, emails, and free-text fields); every metric passes `sanitizeMetricAttributes` (allowlisted low-cardinality tags + `routePath(c)`/`/unmatched` + capped series maps); queues drop oldest under backpressure (`maxQueuedSpans = 1024`); and `OTEL_TRACES_SAMPLER_ARG` never samples `outbox_events` / Retraced audit trails.
   - HTTP/Worker/Outbox error paths catch all telemetry errors so Collector outages (`503`, timeouts, connection refused) have zero impact on core application availability.
4. **Lazy Web UI**:
   - `apps/web/src/profile-ooo-section.ts` is imported exclusively from lazy-loaded `settings-panel.ts`, preserving the `<= 12,288 B` gzip Eager Shell budget (`6,283 B`) and strict CSP (class-based avatar swatches, zero inline styles).
