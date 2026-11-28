# ADR-0001: Cloudflare Workers Portability & Supported Production Runtime

- **Status**: Accepted
- **Date**: 2026-11-29
- **Scope**: Stages 0–4 (`PR 11b-1` onward)

## Context

In PR 01 (`docs/architecture-decisions.md` Section 2), Prood introduced strict layer boundaries (`scripts/check-boundaries.mjs`) prohibiting `node:*`, database drivers, `better-auth`, and `fastmcp` inside `packages/domain`, `packages/contracts`, `packages/application`, `packages/persistence/common`, and `apps/server/src/**` (excluding `apps/server/src/index.ts`), with the stated goal of enabling future deployment to Cloudflare Workers with a D1 or Hyperdrive adapter.

However, as Stage 1 matured and Stage 2–4 requirements were finalized, several critical runtime realities diverged from the Cloudflare Workers isolate execution model:

1. **No Workers / `workerd` CI verification exists**: Prood has never been built, bundled, or tested against `workerd` / Wrangler, D1, or Hyperdrive. Keeping an untested "Cloudflare Workers deployable" claim risks silent drift and misleading architectural assumptions.
2. **Stateful / long-lived Node.js runtime features are central to Stages 1–4**:
   - **SQLite WAL** (`better-sqlite3` with dedicated read-only / read-write connections, `BEGIN IMMEDIATE`, and online backup) requires local filesystem + native addon access.
   - **PostgreSQL `LISTEN/NOTIFY` & long-lived SSE fan-out** (Stage 2 `13a`) rely on persistent server processes and stateful in-process hub connections.
   - **Background worker loops** (`apps/worker`, outbox delivery, retention/purge jobs, automation dispatch) are long-running Node.js processes.
   - **Better Auth + FastMCP + local/S3 attachment proxy** run inside the Node.js server entrypoint (`apps/server/src/index.ts`).

## Decision

1. **Supported Production Runtime (Stages 0–4)**:
   - **Node.js >= 22** is the sole officially supported production runtime for `apps/server` and `apps/worker` across Stages 0–4 (both SQLite and PostgreSQL deployments).
   - We explicitly drop the implicit requirement that full end-to-end Prood (`apps/server/src/index.ts`, `apps/worker`, SQLite WAL, PG `LISTEN/NOTIFY`, or Better Auth/FastMCP wiring) must execute inside Cloudflare Workers isolates.
2. **Retain Clean Layer Purity (`scripts/check-boundaries.mjs`)**:
   - We **keep** the existing boundary enforcement for `packages/domain`, `packages/contracts`, `packages/application`, `packages/persistence/common`, and Web-Standard HTTP modules (`apps/server/src/app.ts`, `middleware.ts`, `routes/**`).
   - Keeping these core layers free of `node:*` and concrete DB/auth/MCP drivers remains high-value even on Node.js: it enforces hexagonal architecture, makes unit tests fast and deterministic without I/O mocks, prevents driver/runtime coupling from leaking into business rules, and preserves clean portability if an edge runtime is ever revisited.
3. **Criteria to Revisit Edge / Cloudflare Workers Support**:
   - Any future attempt to support Cloudflare Workers (e.g., via Hyperdrive + Durable Objects for SSE / background queues) MUST be introduced via a dedicated successor ADR that defines the edge adapter architecture and adds automated `workerd` / Wrangler CI verification before claiming runtime compatibility.

## Consequences

- **Positive**:
  - Stage 2+ features (`13a` PG `LISTEN/NOTIFY` & SQLite dedicated read-only pool, `13b` Draflow/Atlas real-environment verification, `14b` attachment streaming proxy, `16` backup/restore tooling) can be designed directly for Node.js >= 22 without artificial Workers workarounds.
  - Core business logic and Hono route modules remain cleanly isolated and verified on every PR by `pnpm check:boundaries`.
- **Negative / Trade-offs**:
  - Direct deployment of the full Prood server to Cloudflare Workers is unsupported until a dedicated edge adapter ADR and CI job are implemented.
