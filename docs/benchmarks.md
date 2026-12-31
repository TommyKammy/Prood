# Prood Performance Benchmarks & Measurement Conditions

PR 01 fixes the benchmark conditions and baseline transfer metrics so subsequent PRs can compare performance under identical rules.

[Phase 41-E](phase41-e-validation.md) compares Node.js 22.23.5 and 26.13.0 with the corresponding AccessKit packages. The original measurements below retain their historical environments.

## 1. Fixed Measurement Conditions

| Dimension | Standard Condition |
|---|---|
| Reference machine | Apple M3 Ultra (macOS arm64), Node.js v22.23.0; CI reference on GitHub-hosted `ubuntu-latest` (x64, Node.js 22) |
| Seed dataset (for Stage 1–2) | 2 workspaces, 4 projects (general + development, mixed visibility), 1,000 tasks across 5 statuses |
| Cache conditions | **Cold**: fresh browser context / cleared cache, newly opened DB connection. **Warm**: in-session navigation with cached shell assets |
| Databases | Measured separately on **SQLite** (local file with WAL) and **PostgreSQL** (Docker/service container) — never substituted for each other |

## 2. Measured Intervals

1. **Common Shell Transfer (`shell.js` + `shell.css`)**: Raw bytes and gzip level-9 bytes produced by `pnpm measure:shell`. Heavy feature modules (dashboard, knowledge, timeline, automation) must remain excluded from the shell bundle.
2. **Initial Task Display**: Time from navigation start / request initiation to first List render containing task rows (introduced in PR 08).
3. **Start Task Latency (`start_task`)**: Server + DB transaction round-trip time from MCP `start_task` request receipt to committed response (introduced in PR 10).
4. **Audit Delivery Delay**: Elapsed time from `outbox` commit timestamp to confirmed Retraced ingestion acknowledgment (introduced in PR 13).

## 3. Baseline Records

### PR 01 — Common Web Shell Baseline
Measured on 2026-11-27 (macOS arm64, Apple M3 Ultra, Node.js v22.23.0) after `pnpm build` via `pnpm measure:shell`:

- `shell.js`: `3,207` bytes raw (`1,352` bytes gzip level-9)
- `shell.css`: `1,340` bytes raw (`584` bytes gzip level-9)
- Total: `4,547` bytes raw (`1,936` bytes gzip level-9)

### Phase 0 Exit (PR 04 Hardening) — Common Web Shell Baseline
Measured on 2026-11-27 (macOS arm64, Apple M3 Ultra, Node.js v22.23.0) after `pnpm build` via `pnpm measure:shell` (enforced budget `<= 16,384` bytes gzip):

- `index.html`: `340` bytes raw (`221` bytes gzip level-9)
- `shell.js`: `17,309` bytes raw (`5,118` bytes gzip level-9)
- `shell.css`: `3,325` bytes raw (`979` bytes gzip level-9)
- Total: `20,974` bytes raw (`6,318` bytes gzip level-9)

The Phase 8 rule review page is a separate HTML/JS entry point at `/automation/review`. The common shell does not import its script or the Draflow runtime.

### Stage 2 Initial Release (PR 16) — Full Dual-DB Release Evidence

Measured on 2026-12-01 (Apple M3 Ultra, macOS arm64, Node.js v22.23.0, schema `v12`) after `pnpm build` via `pnpm measure:shell` and `PROOD_BENCH_BOTH=1 DATABASE_URL=... node scripts/bench-stage2.mjs`:

#### 1. Common Web Shell Critical-Path Transfer (Including Default `en` Locale Catalog)

| Asset | Raw (B) | Gzip-9 (B) | Brotli-11 (B) |
|---|---:|---:|---:|
| `index.html` | 372 | 250 | 157 |
| `assets/shell-KDJVKJGK.js` | 43,561 | 10,368 | 9,310 |
| Eager chunks (7 chunks, incl. `src/i18n/shell-en.ts` = 1,237 B) | 8,451 | 4,382 | 3,777 |
| `assets/shell-PK4VMN5C.css` | 3,479 | 1,219 | 1,001 |
| **TOTAL** | **55,863** | **16,219** | **14,245** |

- **Stage 2 Hard Gate (`<= 16,384 B` gzip)**: **PASS** (`16,219 B`, `165 B` headroom; Brotli `14,245 B`).
- **Stage 3 Target (`<= 12,288 B` gzip)**: Tracked for Stage 3 shell optimization.
- Heavy feature views (`dashboard` / GridStack + ECharts, `audit-viewer`, `task-board`, `task-pane`, `settings`, `automation`) remain dynamically loaded outside the eager shell critical path (enforced by `pnpm check:boundaries`).

#### 2. End-to-End Runtime Benchmarks (Fixed 1,000-Task Dataset)

Dataset: **2 workspaces**, **4 projects** (general + development, workspace + private visibility), **5 statuses/project**, **1,000 tasks** (250 tasks/project).

| Metric | SQLite (Local WAL) | PostgreSQL (Docker PG 16) | Target / SLA |
|---|---:|---:|---|
| Initial task display — Cold (fresh DB connection, 250 project tasks) | `2.89 ms` | `14.48 ms` | Recorded baseline |
| Initial task display — Warm (`n = 30`, p50 / p95) | `1.19 ms` / `1.76 ms` | `6.33 ms` / `7.27 ms` | Recorded baseline |
| MCP `start_task` latency (`n = 50`, p50 / p95) | `0.69 ms` / `1.04 ms` | `7.75 ms` / `9.67 ms` | Recorded baseline |
| SSE 50-connection live write tx (`n = 40`, p50 / p95) | `0.80 ms` / **`2.82 ms`** | `14.35 ms` / **`17.15 ms`** | **PASS** (`13a` SLA `<= 50 ms` p95) |
| Audit delivery delay (`outbox` commit → Retraced HTTP sink ack, `n = 20`, p50 / p95) | `2.54 ms` / `3.19 ms` | `14.28 ms` / `16.33 ms` | Recorded baseline |

#### 3. Reproducible Release Evidence Suites

- **Encrypted Backup, Full-Table Restore, Unfinalized Guards & SSE `resync`**: `tests/contracts/stage2-16-backup-restore.test.ts` (both SQLite and PostgreSQL 16/18) + `tests/unit/backup-restore.test.ts`.
- **Cross-Cutting Initial-Release Playwright E2E**: `tests/e2e/stage2-16-release-journey.spec.ts` (real Chromium against both SQLite embedded-worker and PostgreSQL separate-worker topologies: bootstrap admin → workspace → invites → custom status → Web task create → concurrent MCP `start_task` contention → Board / right-fixed `TaskPane` / URL-filtered List / GridStack+ECharts Dashboard / Audit Viewer parity → Viewer/private/deleted/`sys:entry`/disabled-user isolation → encrypted backup/restore + `prood restore finalize` + live browser SSE `resync` + zero key collisions + zero CSP/console/page errors).
- **Deployment & Recovery Runbook**: `docs/deployment-and-recovery.md`, `deploy/sqlite/`, `deploy/postgres/`, `Dockerfile`.

### Stage 3 PR 19 — Timeline / Calendar & Task Dependencies

Measured on 2026-12-02 (Apple M3 Ultra, macOS arm64, Node.js v22.23.0, schema `v17`, Chromium via Playwright) via `pnpm measure:shell` and `tests/e2e/stage3-19-timeline-calendar.spec.ts` on both SQLite (local file WAL) and PostgreSQL:

#### 1. Common Web Shell Critical-Path Transfer (Lazy `@prood/feature-timeline` Excluded)

| Asset | Raw (B) | Gzip-9 (B) | Brotli-11 (B) |
|---|---:|---:|---:|
| `index.html` | 372 | 250 | 157 |
| `assets/shell-NQRV64A5.js` | 44,511 | 10,699 | 9,662 |
| Eager chunks (8 chunks, incl. `src/i18n/shell-en.ts` = 1,309 B) | 7,818 | 4,182 | 3,568 |
| `assets/shell-PK4VMN5C.css` | 3,479 | 1,219 | 1,001 |
| **TOTAL** | **56,180** | **16,350** | **14,388** |

- **Hard Gate (`<= 16,384 B` gzip)**: **PASS** (`16,350 B`, `34 B` headroom; Brotli `14,388 B`). `@prood/feature-timeline/browser` and `apps/web/src/timeline-view.ts` remain dynamically imported outside the eager shell critical path (verified by `pnpm check:boundaries` and Playwright network assertions).

#### 2. Timeline Render, Pan & Zoom Benchmark (Fixed 250-Task + 80-Dependency Dataset)

Dataset: **1 project**, **250 scheduled tasks** (1–5 day spans staggered across 40 days), **80 directed `blocks` dependencies** forming an 81-task critical-path chain, real Chromium DOM + SVG connector rendering + next-frame paint (`requestAnimationFrame`), zero CSP / console / page errors:

| Metric | SQLite (Local WAL) | PostgreSQL (PG 16) | Notes |
|---|---:|---:|---|
| Initial Timeline render (lazy chunk + API fetch + 250 bars + 80 SVG edges) | `174.18 ms` | `467.47 ms` | Cold first open of Timeline view |
| Horizontal pan (`prev` / `next`, `n = 6`, p50 / max) | `124.62 ms` / `133.74 ms` | `118.40 ms` / `133.45 ms` | Includes Playwright click + full re-render + paint |
| Zoom switch (`week` / `month` / `day`, `n = 5`, p50 / max) | `117.56 ms` / `133.86 ms` | `116.83 ms` / `134.22 ms` | Includes Playwright click + full re-render + paint |

- **Reproducible E2E & Benchmark Spec**: `tests/e2e/stage3-19-timeline-calendar.spec.ts` (`[PR19_TIMELINE_BENCH]`).

### Stage 3 Exit (PR 22) — Full-Text Search, FTS5 / pg_trgm and Exit Evidence

Measured on 2026-12-03 (Apple M3 Ultra, macOS arm64, Node.js v22.23.0, schema `v20`) after `pnpm build` via `pnpm measure:shell`, `PROOD_BENCH_BOTH=1 DATABASE_URL=... node scripts/bench-stage3.mjs`, and `tests/e2e/stage3-22-exit-journey.spec.ts` on both SQLite (local file WAL) and PostgreSQL 16.

#### 1. Common Web Shell Critical-Path Transfer (Stage 3 Target)

| Asset | Raw (B) | Gzip-9 (B) | Brotli-11 (B) |
|---|---:|---:|---:|
| `index.html` | 372 | 250 | 158 |
| `assets/shell-OPBPSVKR.js` | 6,156 | 1,920 | 1,686 |
| Eager chunks (3 chunks) | 4,271 | 2,122 | 1,840 |
| `assets/shell-VW6BYR4M.css` | 3,968 | 1,381 | 1,134 |
| **TOTAL** | **14,767** | **5,673** | **4,818** |

- **Stage 3 Target (`<= 12,288 B` gzip)**: **PASS** (`5,673 B`, `6,615 B` headroom; Brotli `4,818 B`).
- **Stage 2 Hard Gate (`<= 16,384 B` gzip)**: **PASS**.
- `search-dialog`, `knowledge-view`, Timeline, Dashboard, Board and TaskPane remain dynamically imported outside the eager shell graph (`pnpm check:boundaries` verified).

#### 2. Cross-Entity Search & Note Save Benchmarks (Fixed 1,000-Task + 300-Note Dataset)

Dataset: **2 workspaces**, **4 projects** (general + development, workspace + private), **1,000 tasks** (including 1 issue-key task and 19 soft-deleted tasks), **300 notes** with Japanese, English, NFKC full-width, deleted, and private rows. Cold = fresh DB handle; Warm = `n = 20` (`n = 30` for initial display).

| Metric | SQLite (Local WAL) | PostgreSQL (PG 16) | Notes |
|---|---:|---:|---|
| Initial task display — Cold (246 visible tasks) | `2.79 ms` | `17.96 ms` | Fresh connection |
| Initial task display — Warm p50 / p95 | `1.23 ms` / `1.77 ms` | `8.87 ms` / `10.59 ms` | Recorded baseline |
| Cross search, Japanese partial (`日本語`) Cold / Warm p50 / p95 | `3.39 ms` / `1.95 ms` / `2.22 ms` | `30.42 ms` / `19.64 ms` / `22.60 ms` | 20 ranked results |
| Cross search, NFKC full-width (`ＡＢＣ`) Cold / Warm p50 / p95 | `1.19 ms` / `0.89 ms` / `1.05 ms` | `19.71 ms` / `10.17 ms` / `11.80 ms` | 12 ranked results |
| Cross search, exact issue key (`APP-1`) Cold / Warm p50 / p95 | `1.00 ms` / `0.50 ms` / `0.56 ms` | `13.60 ms` / `6.00 ms` / `7.13 ms` | 1 exact-key result |
| Cross search, note body (`ノート本文`) Cold / Warm p50 / p95 | `0.78 ms` / `0.41 ms` / `0.53 ms` | `11.70 ms` / `4.66 ms` / `4.96 ms` | 18 notes |
| Nobita note save HTTP — create p50 / p95 | `3.35 ms` / `5.10 ms` | `9.03 ms` / `10.09 ms` | `POST /api/v1/workspaces/:id/notes` |
| Nobita note save HTTP — update p50 / p95 | `3.09 ms` / `4.00 ms` | `10.02 ms` / `11.03 ms` | `PATCH /api/v1/notes/:id` |

Index evidence recorded by the benchmark:

- **SQLite**: `EXPLAIN QUERY PLAN` reports `SCAN tasks_fts VIRTUAL TABLE INDEX 0:M2` (external-content FTS5 trigram); `notes_fts` is created with the same `content=`/`trigram` contract.
- **PostgreSQL**: `pg_trgm` is installed in `public`; `tasks_search_{title,body}_trgm_idx`, `notes_search_{title,body}_trgm_idx`, `tasks_search_tsv_idx`, and `notes_search_tsv_idx` exist. `EXPLAIN` shows `Bitmap Index Scan on tasks_search_title_trgm_idx` for `search_title_norm LIKE '%日本語%'`.

#### 3. Stage 3 Exit Timeline Evidence

The Stage 3 exit Playwright journey (`tests/e2e/stage3-22-exit-journey.spec.ts`) re-verifies the PR 19 Timeline keyboard contract on both databases: ArrowRight shifts `start_on`/`due_on`, the IME composition guard blocks the same key while composing, and a second tab receives the SSE-updated bar without reload. The PR 19 measured Timeline numbers remain the fixed baseline:

| Metric | SQLite (Local WAL) | PostgreSQL (PG 16) |
|---|---:|---:|
| Initial Timeline render (250 bars + 80 SVG edges) | `174.18 ms` | `467.47 ms` |
| Horizontal pan p50 / max | `124.62 ms` / `133.74 ms` | `118.40 ms` / `133.45 ms` |
| Zoom switch p50 / max | `117.56 ms` / `133.86 ms` | `116.83 ms` / `134.22 ms` |

- **Reproducible exit evidence**: `tests/unit/stage3-22-search.test.ts`, `tests/contracts/stage3-22-search-fts.test.ts`, `tests/e2e/stage3-22-exit-journey.spec.ts`, `scripts/bench-stage3.mjs`.

---

### Stage 4 Exit Verification Evidence (PR 27, Schema v30)

Verified across **SQLite** and **PostgreSQL 16 / 18** before entering Stage 4.5 (UI/UX convergence):

| Gate | Target | Measured Result |
|---|---|---|
| Eager shell critical path (`pnpm measure:shell`) | `<= 12,288 B` gzip (`<= 16,384 B` hard gate) | **`5,793 B` gzip** (`4,923 B` brotli, `0 B` added across Stage 4 PRs 24–27) |
| Boundary & CSP static audit (`pnpm check:boundaries`) | 0 violations | **Pass** (Cloudflare Workers portable core, `@prood/integration-{email,llm,retraced,draflow,storage}` isolated from browser bundles) |
| Draflow Conformance Kit 0.4.0 (`p1-01-draflow-conformance.test.ts`) | 66/66 passed, 0 skipped (both DBs) | **66/66 passed, 0 skipped** (SQLite & PostgreSQL) |
| SSE 50-connection live write p95 (`db-sla`) | `<= 50 ms` | **~8.95 ms** (PostgreSQL) / **< 10 ms** (SQLite) |
| Longitudinal Stage 4 chain + DR replay + total outage isolation | Zero duplicates, zero unauthorized leakage, 100% core uptime | **Pass** (`tests/contracts/stage4-27-exit-verification.test.ts` + live `tests/integration/stage4-exit/stage4-exit-live.test.ts` against real Retraced, real Mailpit SMTP, and real OpenAI-compatible HTTP server) |

---

### Stage 4.5 Exit & Hardening Verification Evidence (PR 32 + Hardening-4.5a–c, Schema v34)

Measured on 2026-12-07 (Apple M3 Ultra, macOS arm64, Node.js v22.23.0, schema `v34`) after `pnpm build` via `pnpm measure:shell`, `node scripts/bench-stage45.mjs`, `pnpm test:unit`, `pnpm test:db:sqlite`, and Playwright Chromium E2E:

#### 1. Concept A "Quiet Precision" Eager Shell Critical-Path Transfer

| Asset | Raw (B) | Gzip-9 (B) | Brotli-11 (B) |
|---|---:|---:|---:|
| `index.html` | 372 | 252 | 156 |
| `assets/shell-TC4WUYO5.js` | 6,192 | 1,931 | 1,699 |
| Eager chunks (4 chunks, incl. `src/i18n/shell-en.ts` = 1,284 B) | 4,371 | 2,226 | 1,932 |
| `assets/shell-3I3FEM77.css` | 5,244 | 1,694 | 1,402 |
| **TOTAL** | **16,179** | **6,103** | **5,189** |

- **Stage 3/4.5 Target (`<= 12,288 B` gzip)**: **PASS** (`6,103 B`, `6,185 B` headroom; Brotli `5,189 B`).
- **Hard Gate (`<= 16,384 B` gzip)**: **PASS**.
- `task-list` (+ `task-list/*` submodules), `task-board`, `task-pane` (+ `task-pane/*` submodules), `project-view-tabs`, `search-dialog`, `dashboard`, `knowledge`, `timeline`, `automation`, and `audit-viewer` remain dynamically loaded outside the eager shell graph (`pnpm check:boundaries` 0 violations).

#### 2. Fixed 1,000-Task + 20-Section Stage 4.5 Benchmark & SSE SLA

Dataset: **2 workspaces**, **4 projects** (general + development, workspace + private visibility), **20 sections** (5/project), **1,000 tasks** (250/project distributed across sections).

| Metric | SQLite (Local WAL) | PostgreSQL | Status / Notes |
|---|---|---|---|
| Initial Section + List read — Cold (250 tasks + 5 sections, fresh DB handle) | `3.88 ms` | `NOT RUN` locally | Verified via `scripts/bench-stage45.mjs` |
| Initial Section + List HTTP (`GET /tasks` + `GET /sections`, `n = 30`, p50 / p95) | `5.48 ms` / `9.53 ms` | `NOT RUN` locally | Includes cookies + JSON serialization |
| Cross-section task reorder (`POST /tasks/:id/reorder`, `n = 20`, p50 / p95) | `3.80 ms` / `5.16 ms` | `NOT RUN` locally | Atomic fractional-index move across sections |
| Bulk edit 50 tasks (`POST /tasks/bulk` `setSection`, `n = 5`, p50 / p95) | `7.84 ms` / `15.63 ms` | `NOT RUN` locally | Single transactional batch with idempotency key & per-item re-auth |
| SSE 50-connection live write tx (`db-sla`, p50 / p95) | `1.31 ms` / **`1.92 ms`** | CI verified (`postgres 16` / `18`) | **PASS** (`13a` SLA `<= 50 ms` p95; e2e p95 `2.22 ms`) |

#### 3. Verification Matrix & Unverified Scope (`ARC-08` / `ENG-04`)

| Suite / Scope | SQLite | PostgreSQL 16 / 18 | Notes |
|---|---|---|---|
| Unit suite (`pnpm test:unit`, 46 files / 531 tests) | PASS | — | DOM, Concept A shell, List/Board/Detail, generation/authority guards, i18n parity, boundaries |
| DB Contract & Migration suite (`pnpm test:db:sqlite` + CI PG jobs) | PASS (46/46, `346 passed / 2 skipped`) | PASS in CI (`postgres 16` & `18`) | Sections `v33`, view layouts/tabs `v34`, bulk ops, Hardening-4.5a invariants, `AC-37` parity, SSE, backup/restore |
| PR 30–31 Real-Browser Shell, List & Board Journey (`stage45-30-31-shell-list-board.spec.ts`) | PASS (Chromium) | PASS in CI (`e2e postgres 16` & `18`) | Sidebar collapse persistence, Invite/Shortcuts/Search modals, section CRUD/order, inline status/assignee edits, List reorder, Columns Escape isolation, filter chips, bulk delete confirm reset, Board groupBy/quick-add/move, Timeline section filter (`L-6`) |
| Stage 4.5 Exit Playwright Journey (`stage45-32-exit-journey.spec.ts`) | PASS (Chromium) | PASS in CI (`e2e postgres 16` & `18`) | Section List/inline edit, Board cross-section move, Bulk edit, Detail expand/overflow/crumb/focus return, MCP `start_task` SSE, dirty-draft Escape guard + `UI-01` downgrade, Dashboard parity, encrypted backup/restore `project_sections` & `tasks.section_id` |
| Accessibility & Light/Dark contrast (`stage3-21-workbench-polish-wcag.spec.ts`) | PASS (Chromium) | PASS in CI | Automated axe / contrast & keyboard navigation |
| Local PostgreSQL benchmark (`bench-stage45.mjs`) | — | NOT RUN locally | Local host has no standalone PG `DATABASE_URL`; CI runs full PG 16/18 contract + E2E suites |
| Explicit unverified scope | — | — | Real-device Safari/VoiceOver/NVDA screen-reader passes, physical mobile touch D&D ergonomics, and multi-node horizontal scaling benchmarks |

- **Reproducible exit evidence**: `tests/unit/stage45-32-task-detail.test.ts`, `tests/unit/stage45-hardening-b.test.ts`, `tests/contracts/stage45-hardening-a.test.ts`, `tests/e2e/stage45-30-31-shell-list-board.spec.ts`, `tests/e2e/stage45-32-exit-journey.spec.ts`, `scripts/bench-stage45.mjs`.

---

### Stage 5C Exit Verification Evidence (PR 50, Schema v44)

Measured on 2026-12-10 (Apple M3 Ultra, macOS arm64, Node.js v22.23.0, schema `v44`) after `pnpm build` via `pnpm measure:shell`, `pnpm check:boundaries`, `pnpm test:unit`, `pnpm test:db:sqlite`, and `tests/e2e/stage5c-exit.spec.ts`:

#### 1. Eager Web Shell Critical-Path Transfer (0 B Growth vs `1551f7a` Stage 5B Baseline)

| Asset | Raw (B) | Gzip-9 (B) | Brotli-11 (B) |
|---|---:|---:|---:|
| `index.html` | 372 | 250 | 157 |
| `assets/shell-2QC3NFWV.js` | 6,192 | 1,933 | 1,698 |
| Eager chunks (4 chunks, incl. `src/i18n/shell-en.ts` = 1,340 B) | 4,451 | 2,269 | 1,976 |
| `assets/shell-CO77D7XZ.css` | 5,694 | 1,834 | 1,510 |
| **TOTAL** | **16,709** | **6,286** | **5,341** |

- **Stage 3/5C Target (`<= 12,288 B` gzip)**: **PASS** (`6,286 B`, `6,002 B` headroom; Brotli `5,341 B`, unchanged across Stage 5C PR 42 / 42b / 43 / 45 / 47 / 50).
- **Hard Gate (`<= 16,384 B` gzip)**: **PASS**.
- TimelineKit `@mention` popover (`apps/web/src/task-pane/mention-popover.ts`), List `startOn` inline edit, `subGroupBy` / `columnOrder` / `tab.icon` / `createdBy` UI, and `views-{en,ja}.ts` remain strictly inside lazy chunks outside the eager shell critical path (`pnpm check:boundaries` 0 violations).

#### 2. Local Verification Measurements (`PROOD_TEST_DB=sqlite`) & Dual-DB Matrix

| Suite / Gate | SQLite (Local WAL) | PostgreSQL 16 / 18 | Notes |
|---|---|---|---|
| Build, Typecheck & Boundary Check (`pnpm build && pnpm typecheck && pnpm check:boundaries`) | **PASS** (0 violations) | Shared CI (`CI/common`) | Enforces AST boundary rules, zero-dep `@prood/domain`, and strict CSP web bundle |
| Unit Suite (`pnpm test:unit`) | **61 files / 614 passed** | Shared CI (`CI/common`) | Includes 76-tool MCP catalog, OIDC/JWKS helpers, Capacity-Stop policy, and PR 47 UI DOM/IME tests |
| DB Contracts (`pnpm test:db:sqlite` / `CI postgres 16 & 18`) | **64 files: 424 passed \| 4 skipped** | **PASS in CI (`postgres 16` & `18`)** | Includes `tests/contracts/stage5c-exit-backup.test.ts` (4 PG-only contracts skipped on SQLite) |
| SSE 50-conn live write tx SLA (`db-sla`) | **`p95 2.37 ms`** (`median 1.57 ms`, `max 3.66 ms`; e2e `p95 2.77 ms`) | **PASS in CI (`postgres 16` & `18`, `<= 50 ms`)** | Target `<= 50 ms` p95 with 50 concurrent live SSE streams |
| Stage 5C Exit Cross-Cutting Playwright E2E (`tests/e2e/stage5c-exit.spec.ts`) | **1 passed (5.9 s)** | **PASS in CI (`e2e postgres 16` & `18`)** | Enterprise OIDC PKCE browser login, AccessKit `dual`, PR 47 UI, external JWKS `@modelcontextprotocol/sdk`, Capacity-Stop `503` + drain recovery, 0 CSP/page/console errors |
| Full Playwright E2E Corpus (`27` `.spec.ts` files + WebKit/Firefox Nobita IME) | **PASS in CI (`e2e sqlite` + `cross-browser`)** | **PASS in CI (`e2e postgres 16` & `18`)** | Includes `stage5c-47-deferred-ui.spec.ts` (`3/3` local SQLite pass) |
| MCP SDK OTel Span Parity (`ADR-0013`) | **Verified (`PR 42b`)** | Verified (`PR 42b` dual-DB OTLP tests) | Direct span count/name/parent-child/attribute/redaction parity recorded against `fastmcp` before removal |
| Explicit unverified scope (`ARC-08` / `ENG-04`) | — | — | Live external IdP tenant verification (`Okta` / `Entra ID` / `Keycloak`), `SAML 2.0` / `SCIM 2.0` (`PR 44`), `S3 Object Lock` WORM archive (`PR 46`), Safari real-device assistive technology, and production OTel Collector SLOs |

- **Reproducible Stage 5C Exit Evidence**: `docs/adr-0013-mcp-sdk-evaluation.md`, `docs/adr-0014-stage5c-enterprise-idp.md`, `docs/adr-0015-stage5c-retraced-capacity-stop.md`, `tests/contracts/stage5c-exit-backup.test.ts`, `tests/e2e/stage5c-exit.spec.ts`.
