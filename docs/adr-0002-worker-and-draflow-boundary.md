# ADR-0002: Unified Worker (`apps/worker`) and Draflow Integration Boundary

- **Status**: Accepted (extended by [ADR-0006](./adr-0006-stage4-draflow-phase9-10-and-schema.md), [ADR-0007](./adr-0007-draflow-r2-rule-publication.md))
- **Date**: 2026-11-30 (cross-referenced 2026-12-05)
- **Scope**: Stage 2 (`13a`) – Stage 4 (`23a`/`23b`)

## Context

Stage 2 introduced two lease-based queues (`outbox_events` and
`automation_deliveries`) plus independent retention windows. Running separate
ad-hoc loops risks duplicate leases, inconsistent expiry recovery, and retention
purges that race active delivery work.

Historically, Draflow's `apps/server/src/prood-worker.mjs` imported Prood's built
`dist` directly and drove `deliverNext` from the Draflow side (reverse
dependency). That couples Draflow's deployment to Prood's internal build layout
and makes the direction of ownership unclear.

## Decision

1. **Unified worker**: `apps/worker` (`@prood/worker`) owns lease acquisition,
   lease-expiry recovery, retry/backoff, and retention purges for both
   `outbox_events` and `automation_deliveries`.
   - SQLite single-host installs start and stop the worker embedded in
     `apps/server` (default), with shutdown completing `worker.stop()` before
     `db.close()`.
   - PostgreSQL deployments run the same binary as one or more independent
     processes (`pnpm worker`) against the shared database. Leases use
     `FOR UPDATE SKIP LOCKED`; delivery is at-least-once with durable receipts.
   - Outbox delivery is only attempted when an outbox dispatcher is configured
     (Retraced integration in `13b`); an unconfigured worker never claims or
     fails outbox rows. The same rule applies to automation dispatch until a
     Draflow endpoint is configured.
2. **Forward Draflow dispatch**: Prood's worker calls Draflow over HTTP
   (`POST /api/v1/prood/deliveries` by default) instead of Draflow importing
   Prood's `dist` and driving `deliverNext`. Draflow returns a durable
   receipt/run id that Prood confirms inside its automation delivery record.
3. **Scoped service-token authentication**: Prood -> Draflow dispatch (and the
   Stage 4 `23a` Draflow -> Prood business callback) uses a scope-limited service
   token via `Authorization: Bearer <token>`
   (`PROOD_DRAFLOW_SERVICE_TOKEN`). Business authorization and audit ownership
   (Outbox/Retraced) remain authoritative in Prood; Draflow does not become the
   source of truth for permissions or audit state.
4. **Pinned Draflow baseline**: The reference revision is Draflow `main`
   `@ 2eff784` (PR #60, compatible with Phase 8 `prood-worker.mjs`). During
   migration, Prood keeps its public symbols (`createWorkUseCases`,
   `deliverNext`, `createSystemIdGenerator`, `selectDatabaseClient`) compatible
   for existing two-checkout deployments. Stage 4 `23a` switches to the Draflow
   Phase 9–10 integration layer and removes the reverse `dist` import path.

## Consequences

- Lease expiry, retry policy, and retention become one testable code path with
  no server -> worker -> server dependency cycle.
- PostgreSQL can scale delivery horizontally by running multiple `pnpm worker`
  processes; SQLite keeps a single embedded worker on the host that owns the
  database file.
- Draflow can evolve its API independently behind the pinned HTTP contract and
  service token. Until `23a`, the legacy reverse-import deployment remains
  supported but is deprecated.

## Phase 33-F1

[現行の配送契約と対応版](draflow-delivery.md)を参照。HTTP経路には別途受信アダプターが必要。
