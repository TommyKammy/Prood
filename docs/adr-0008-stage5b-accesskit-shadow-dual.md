# ADR-0008: Stage 5B AccessKit Integration (`I3-02`: Shadow → Dual Enforcement)

- **Status**: Accepted
- **Date**: 2026-12-07
- **Stage / PR**: Stage 5B / PR 37 (`I3-02`)
- **Upstream Pin**: [AccessKit v0.1.1 Developer Preview](https://github.com/TommyKammy/AccessKit/releases/tag/v0.1.1) (MIT). Phase 41-D pins all three npm packages to 0.1.1 in the [adapter manifest](../packages/integrations/accesskit/package.json) and verifies distribution integrity via [pnpm-lock.yaml](../pnpm-lock.yaml).

## 1. Context

Prood enforces server-side workspace and project authorization across HTTP, FastMCP (`/mcp`), List/Filter, Workspace Search, Dashboard Aggregation, SSE Realtime polling, Worker, and Draflow entry points, with strict fail-closed and private-project zero-leakage guarantees (`SEC-01`, `SEC-02`, `SEC-06`, `SEC-07`, `SEC-08`).

Per [`11_Adoption_Roadmap.md §3`](../docs/project-profile.md) (`I3-02`), Prood adopts AccessKit (`@accesskit-js/core`, `@accesskit-js/provider-casl`, `@accesskit-js/plan-kysely`) behind a pure application port without disturbing Prood's domain invariants or weakening legacy enforcement.

## 2. Decision

1. **Port & Boundary Isolation (`ARC-03`)**:
   - [`packages/application/src/authz-port.ts`](../packages/application/src/authz-port.ts) defines the pure `AuthorizationEvaluatorPort`, `AuthzEvaluationInput`, and `AuthzEvaluationResult` interfaces with zero runtime or `@accesskit-js/*` imports, preserving Cloudflare Workers portability (`ADR-0001`).
   - [`packages/integrations/accesskit`](../packages/integrations/accesskit/src/index.ts) wraps `@accesskit-js/core`, `@accesskit-js/provider-casl` (`@casl/ability@7.1.3`), and `@accesskit-js/plan-kysely` (`I3-01a/b`).

2. **Bounded `strict/1` Policies & Exact Role/Visibility Parity**:
   - Prood's `resolveEffectiveProjectRole`, `canReadProject`, `canWriteProjectTasks`, and `canManageProject` semantics (`ws_admin` override, `ws_viewer` write cap via `mandatoryDenies`, `workspace` vs `private` project membership scoping, and soft-deleted `mandatoryDenies`) are compiled per `resourceType` (39 rules each, strictly within AccessKit's `MAX_RULES = 256` and `MAX_POLICY_BYTES = 64 KiB` bounds) with allowlisted DTO fields and `hardProhibitedFields`.

3. **3-Stage Operational Modes (`PROOD_ACCESSKIT_MODE`)**:
   - **`off`** (default when unset): Legacy authorization path only; zero extra queries or overhead.
   - **`shadow`**: Evaluates AccessKit alongside Prood's legacy AuthZ across all central chokepoints (`web`, `mcp`, `list`, `search`, `aggregate`, `sse`, `api`, `worker`), recording match/mismatch/error counters and bounded zero-PII mismatch entries. Never weakens or alters the legacy decision.
   - **`dual`**: Enforces `legacyAllowed && accessKitAllowed` (strict AND composition, fail-closed on `STALE_CONTEXT`, `MANDATORY_DENY`, `NO_GRANT`, `TENANT_MISMATCH`, `INACTIVE`, or provider errors). Dual denials append a `ACCESSKIT_DUAL_DENY` denied audit outbox record in write transactions.

4. **SQL `QueryPlan` & RLS Verification (`I3-01a/b`)**:
   - [`sql-plan.ts`](../packages/integrations/accesskit/src/sql-plan.ts) connects `@accesskit-js/core`'s `planAccess` to `@accesskit-js/plan-kysely` (`whereOf`, `pageOf`, `checkMapping`, `checkRls`, `withAuthzContext`) on PostgreSQL 16/18 and a bound-parameter `sqliteWhereOf` compiler matching AccessKit's reference SQLite adapter on SQLite, verifying set-level equivalence against per-row `authorize()` and Prood list/search/dashboard queries.

5. **Admin Visibility & Rollback**:
   - `GET /api/v1/admin/accesskit/status` (requires authenticated active `isInstanceAdmin`) reports current `mode`, compiled `policyRef` / `catalogRef` / `providerVersion`, and per-entrypoint parity stats with `Cache-Control: no-store`.
   - Instant rollback requires setting `PROOD_ACCESSKIT_MODE=off` (or leaving unset).

## 3. Rollout Gate Criteria (Shadow → Dual)

Before enabling `PROOD_ACCESSKIT_MODE=dual` in production:
1. `shadow` mode runs under representative workload with `mismatches === 0` and `errors === 0` across `web`, `mcp`, `list`, `search`, `aggregate`, and `sse`.
2. Dual-DB unit, contract, and SQL `QueryPlan` equivalence suites pass on SQLite and PostgreSQL 16/18.
3. Invalid `PROOD_ACCESSKIT_MODE` values fail fast at startup rather than silently disabling enforcement.
