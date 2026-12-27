# Prood Deployment, Encrypted Backup, Restore & Disaster Recovery Runbook

**導入前の確認**　1環境は1社専用です。会社ごとにProodとDBを分け、ワークスペースは社内の区切りにだけ使います。社外ユーザーのログインを計画する前に[会社の境界と分離方針](project-profile.md#company-boundary)を確認してください。

**v74への移行**　[活動履歴の移行手順](audit-separation.md)を確認し、旧サーバーとワーカーを停止してからバックアップを取得する。移行後は活動一覧とタイムラインの両方を確認する。

**Before upgrading** — Only exact `NODE_ENV=development` and `NODE_ENV=test` enable local defaults. Missing, empty or unknown values use production checks. Set a persistent `PROOD_AUTH_SECRET` (at least 32 characters) for the server and authentication CLI before starting. Preserve the encryption key separately. If an environment previously used a development fallback, plan for new sessions, AI credential re-entry and GitHub webhook secret regeneration on both sides. See the [local setup](../README.md).

This runbook defines the production deployment topologies, secret/key custody rules, encrypted online backup and full-table restore procedures, mandatory `prood restore finalize` execution, post-disaster event-ID reconciliation, and monitoring/recovery procedures (schema `v74`).

---

<a id="operations-readiness"></a>
## 本番導入前の運用体制チェックリスト

[運用の責任分界](project-profile.md#operations-ownership)に沿って、導入組織が環境ごとに確認します。結果は[運用体制・障害連絡票](operations-template.md)の非公開の写しに記録し、この公開文書には書き込みません。

- [ ] 運用責任者が一次対応、復旧作業、再開判断、利用者窓口を割り当て、代理の有無、対応時間と未応答時の対応を決めた。
- [ ] 一次対応担当と代理（いる場合）が、Prood停止時にも連絡先と利用中の版の手順書を参照できることを確認した。代理を置かない場合は不在時の案内と保留する操作を決めた。
- [ ] 利用者窓口が通常時と停止時の通報方法を周知し、代替経路から試験通報を受け付けた。
- [ ] 一次対応担当が第7章の監視項目に沿って導入先の監視システムに通知先を設定し、障害・復旧の試験通知を受領した。未応答時の引き継ぎ、または代理を置かない場合の案内と操作保留も試した。監視指標の取得だけでは到達確認を完了としない。
- [ ] 復旧作業担当が隔離環境で第4〜6章の復旧訓練を行い、判断者が照合結果と再開可否を記録した。
- [ ] 運用責任者が未確認事項の担当と期限、連絡票の見直し担当と次回確認日を記録した。

## 1. Supported Deployment Topologies

Prood ships two officially verified production topologies (both tested in CI and release E2E):

| Topology | Compose Template | Database | Worker Process | Default SSE Guard |
|---|---|---|---|---|
| **Single-Host SQLite** | `deploy/sqlite/docker-compose.yml` | Local SQLite WAL file (`/data/prood.sqlite`) | Embedded in server (`PROOD_EMBEDDED_WORKER=true`) | Backup pre-rotated `epoch` + `restore finalize` |
| **Multi-Process PostgreSQL** | `deploy/postgres/docker-compose.yml` | PostgreSQL **16** or **18** | Separate `pnpm worker` replica(s) (`PROOD_EMBEDDED_WORKER=false`) | `MAX(txid) >= pg_snapshot_xmax(pg_current_snapshot())` (`PROOD_PG_TXID_GUARD_MODE=refuse`) + `restore finalize` |

### Building and checking the runtime image

Docker compiles the entire workspace, then installs the server and worker dependency graph into a fresh directory offline using the same frozen lockfile. Commit changes to `.pnpmfile.cjs` and the lockfile together. The hook keeps Better Auth's optional Vitest peer out of production. Browser libraries bundled by esbuild belong in the feature's development dependencies when no server code imports them.

The image build checks for broken links, unexpected build tools and missing entry-point imports. To inventory an image and run the integration checks from a checkout with Node 22, pnpm and Docker, use the following commands.

```sh
pnpm install --frozen-lockfile
pnpm build:ts
docker build -t prood:local .
docker run --rm -i --network none prood:local node --input-type=module - /app --inventory < scripts/check-runtime.mjs
node --experimental-strip-types scripts/smoke-runtime.mjs prood:local
```

The inventory counts logical bytes of regular files in `/app` and distinct installed package name/version pairs. It excludes symlinks and does not count libraries embedded in browser bundles as installed packages. The smoke test creates disposable SQLite and PostgreSQL 16 environments, tests authentication, OAuth, MCP, both worker modes and encrypted backup, then removes the test containers and their volumes.

### First-Time Bootstrap (Zero Manual DB Edits)

After bringing up the server (`PROOD_SIGNUP_MODE=invite_only` default):

```bash
# 1. Generate a single-use, short-lived, hash-stored bootstrap token
pnpm admin bootstrap-token --ttl-minutes 15

# 2. Redeem the token via POST /api/v1/bootstrap/admin (or the initial setup flow)
#    to create the first instance admin, then sign in and invite workspace members.
```

### Checking task completion before migration

Before starting a server or worker that applies schema v67, stop writers, back up the v66 database and follow the [Phase 32-A2 upgrade procedure](phase32-a2-independent-completion.md). Run `pnpm -s admin completion-preflight` to compare the legacy and timestamp-only rules across all workspaces. Exit code 2 flags rows for review on v66. Exit code 1 means the check failed. After v67 a task in a Done workflow stage may legitimately remain open. Do not backfill those tasks.

---

## 2. Secret & Backup Encryption Key Custody Requirements

Backup archives contain **all** Prood persistence tables, including `users` (incl. profile & out-of-office fields), `auth_account` (password hashes), `auth_session`, `jwks` (OAuth signing private keys), `oauthAccessToken`/`oauthRefreshToken`, `tasks`, `inbox_items`, `user_task_priorities`, `user_favorites`, `user_sidebar_project_order`, `user_recent_items`, `task_templates`, `project_templates`, `task_recurrences`, `task_recurrence_runs`, `csv_export_jobs`, `custom_field_definitions`, `task_custom_field_values`, `task_custom_field_multi_options`, `portfolios`, `portfolio_projects`, `user_capacities`, `project_cycles`, `project_github_webhooks` (incl. `secret_encrypted`), `github_webhook_deliveries`, `task_github_links`, `approval_delegations`, `user_workspace_ooo_delegations`, `outbox_events`, and `automation_*`. Treat every backup artifact as sensitive production credential material.

1. **Authenticated Encryption Required by Default**:
   - `pnpm backup sqlite` and `pnpm backup postgres` **refuse** to produce plaintext backups unless `--allow-unencrypted` is explicitly passed.
   - Archives use the `PROODBAK` v1 binary envelope: **AES-256-GCM** with a 42-byte header bound as Additional Authenticated Data (AAD), random 16-byte salt, and random 12-byte IV.
   - **Recommended for automated backups**: 256-bit key file (`PROOD_BACKUP_KEY_FILE` or `--key-file`, 32 raw bytes or 64 hex / base64 chars), deriving a per-archive AES-256-GCM key via **HKDF-SHA256**.
   - **Passphrase mode**: `PROOD_BACKUP_PASSPHRASE` (or `--passphrase-env <VAR>`, minimum 12 chars), deriving keys via **PBKDF2-HMAC-SHA256** (600,000 iterations). Passphrases are never accepted on CLI argv to prevent `ps` / shell-history exposure.
2. **Strict Separation of Keys and Backup Media**:
   - Store the backup key file (`0400` or `0600`, owned by UID `1000:1000` to match the container `node` user when bind-mounted on Linux, or provisioned with `fsGroup: 1000` / Swarm secret `uid: "1000"`) in a dedicated KMS, hardware vault, or separate secrets store — **never** in the same object bucket, volume, or host directory as encrypted backup archives.
   - Maintain an offline break-glass copy of:
     - `PROOD_BACKUP_KEY_FILE` (or backup passphrase)
     - `PROOD_AUTH_SECRET`
     - `PROOD_AI_ENCRYPTION_KEY` (required outside explicit development and test modes to decrypt `workspace_ai_settings.api_key_encrypted` and `project_github_webhooks.secret_encrypted`)
     - `PROOD_SMTP_HOST`, `PROOD_SMTP_USER`, `PROOD_SMTP_PASS` (when SMTP notifications are enabled)
     - `PROOD_DRAFLOW_SERVICE_TOKEN` and `PROOD_RETRACED_API_TOKEN`
3. **File Permissions & Transport**:
   - Backup CLI writes archives atomically with `0600` permissions and removes temporary staging files even on error.
   - Replicate encrypted archives off-host over TLS only, with object-versioning / immutability retention enabled.

---

<a id="maintenance-journal"></a>
## Maintenance journal

Before running any backup, restore or standalone finalize, mount a persistent audit directory outside the restored database and archive location. Use a dedicated directory owned by the CLI account with mode 0700. Set both variables in the process running the CLI, including inside containers.

```sh
export PROOD_MAINTENANCE_AUDIT_DIR=/var/lib/prood-audit
export PROOD_OPERATOR_ID=usr_…  # replace with the operator's actual ID
```

An explicit `--actor-id` overrides the environment. An offline restore can start without a database. The operator ID is a declaration, validated for format only. Retain host authentication logs to establish identity and restrict access to this directory. Each run creates an exclusive 0600 JSONL file. The journal records the run ID, command, operator ID, available OS UID, UTC timestamp, step and outcome. SQLite paths and archive paths are SHA-256 digests of absolute paths. The PostgreSQL identifier is a digest of host, database path and schema. These identify locations, not contents. No plan, key, password, raw path or exception message is copied.

- If the start record cannot be flushed, the CLI exits before the operation. An invalid operator produces a denial when the journal is available. Syntax errors before command dispatch can occur before a journal exists.
- A progress record indicates entry into a step. For a combined restore, reaching finalize means the database restore returned successfully. With `--no-finalize`, run standalone finalize before reopening traffic.
- The filesystem, external tools and journal cannot commit atomically. A missing terminal record, interrupted restore or failed final write requires manual reconciliation. Keep traffic stopped, inspect the target and host logs, verify the archive and database, then decide whether only finalize remains. Never retry a destructive restore solely because the command exited nonzero. Archive journals separately from the restored data.

## 3. Online Backup Procedures

Always record **App Version**, **Schema Version** (`MAX(version)` from `prood_schema_migrations`, currently `v46`), and **UTC Timestamp** alongside each backup bundle.

### 3.1 SQLite Online Backup (with Pre-Rotated Backup `epoch`)

```bash
PROOD_SQLITE_PATH=/data/prood.sqlite \
PROOD_BACKUP_KEY_FILE=/run/secrets/backup.key \
pnpm backup sqlite --output /backups/prood-sqlite-$(date -u +%Y%m%dT%H%M%SZ).bak
```

What `pnpm backup sqlite` guarantees:
1. Runs `VACUUM INTO` on a live WAL connection (consistent online snapshot without blocking readers or requiring downtime; no `-wal`/`-shm` sidecars are needed to restore).
2. Opens **only the copied staging file**, runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`, and **pre-rotates `realtime_retention_state.epoch`** inside the backup copy while leaving the live primary DB completely untouched.
3. Encrypts the verified copy with AES-256-GCM (`0600`) and atomically moves it to `--output`.

> Because the backup copy already carries a fresh `epoch`, even if an operator restores an older SQLite file directly and forgets `prood restore finalize`, every connected SSE client presenting a pre-backup cursor is immediately forced to `resync` rather than silently missing updates.

### 3.2 PostgreSQL Online Backup (`pg_dump`)

```bash
DATABASE_URL="postgres://prood:***@postgres:5432/prood" \
PROOD_BACKUP_KEY_FILE=/run/secrets/backup.key \
pnpm backup postgres --output /backups/prood-pg-$(date -u +%Y%m%dT%H%M%SZ).bak
```

What `pnpm backup postgres` guarantees:
1. Extracts connection credentials into libpq `PG*` environment variables (never placing passwords on CLI argv).
2. Runs `pg_dump --format=custom --no-owner --no-privileges` (consistent snapshot across all tables in the target database/schema).
3. Encrypts the custom dump archive with AES-256-GCM (`0600`) and atomically moves it to `--output`.

### 3.3 Co-Backing Up External Ledgers (Draflow & Retraced)

- **Draflow Ledger DB**: When Draflow automation is enabled (`PROOD_DRAFLOW_URL` or `PROOD_DRAFLOW_OPERATOR_URL`), back up Draflow's persistent ledger database (SQLite ledger file or shared PostgreSQL ledger DB) at the same checkpoint window and encrypt it under the same key custody policy so Prood's `automation_rules` (`draflow_workflow_id`, `draflow_revision`), `automation_deliveries` (`event_id`, `rule_id`, `run_id`), `automation_receipts`, and `workflow_deliveries` align cleanly on restore.
  - On restore into a new host/environment, restore the Draflow ledger DB alongside the Prood DB, run Draflow's restore marker (`mark-restored` / ledger restore finalization) before starting Draflow workers, and verify operator visibility via `PROOD_DRAFLOW_OPERATOR_URL` (`/operator/`).
- **Retraced Audit Store**: Back up Retraced's internal PostgreSQL/Elasticsearch storage according to the Retraced deployment specification. Prood treats Retraced as an idempotent external sink keyed by `external_id = outbox_events.event_id`.

---

## 4. Full-Table Restore & Mandatory `prood restore finalize`

> **CRITICAL**: Every restore into a new or recovered environment MUST restore **all** Prood tables (plus the Draflow ledger DB if automation is enabled) and execute **`prood restore finalize`** before accepting user or worker traffic.

### Recovery exports (Phase 33-F4, #195)

Before taking the first production backup, configure the same dedicated
`PROOD_RECOVERY_DIR` for every worker and the restore CLI. Docker defaults to
`/backups/recovery` on the persistent backup volume, other hosts to
`~/.prood/recovery`. Replicate it off-host independently of DB snapshots.
Restrict writers to trusted workers, encrypt the volume and replicas, and
mount it read-only during recovery. Each DB origin has its own directory
(0700). A 0600 snapshot contains IDs, roles, visibility, MCP policy and
deletion/disable state, including unrevoked approval delegation IDs, OAuth client IDs and task parent/project IDs, without document bodies or bearer tokens. SHA-256
detects corruption only. Protect the directory against rollback and tampering.
Never let a drill or a fork publish to the production directory.

The embedded or standalone worker writes on startup and every 10 minutes.
The worker reserves and commits a generation before reading the snapshot.
A backup taken during that read already includes the reservation, so the
overlapping export cannot be used to finalize that backup. Wait for the next
successful export or run the source capture below. Failed exports can leave
gaps. The worker keeps files within the latest two generation numbers.
Use format v2 exports. The earlier v1 preview did not guarantee snapshot
ordering and is rejected. After upgrading, capture again on the live source
before relying on its backups. Alert on a missing worker,
a failed start, worker `/healthz` returning 503, or worker `/metrics` JSON
`recoveryExport.failed` or `recoveryExport.stale`. Monitor the off-host copy
independently: page if its latest capture is missing or 15 minutes old.
Check disk space, mount ownership, replication lag and DB availability.
A backup becomes usable only after a newer export exists. During planned
cutovers stop writes first, then capture once on the **source** with the
same DB and storage variables from the application root:

```bash
node --input-type=module -e '
  import { selectWorkerDatabaseClient, exportRecovery } from "./apps/worker/dist/index.js";
  const db = selectWorkerDatabaseClient();
  try { console.log(await exportRecovery(db)); } finally { await db.close(); }
'
```

### 4.1 Pre-Restore Checklist

1. Stop all `prood-server` and `prood-worker` processes targeting the restore destination.
2. Verify the target backup archive decrypts and matches the expected app/schema version.
3. Confirm `PROOD_AUTH_SECRET` matches the deployment. All sessions will be invalidated.
4. Isolate both hosts. Record the last possible write time from independent logs. If recovery is delayed, set `PROOD_RECOVERY_STOPPED_AT` to that verified UTC timestamp (ISO 8601). Default is now. The newest export must follow the backup and be within 15 minutes of the stop or later. Do not infer stop time from the export. Reconcile any intervening changes from audit and IdP logs under isolation. If a gap cannot be accounted for, keep traffic and workers off.
5. Use a v73+ Prood backup. Legacy restores lack lineage and cannot be brought online by this procedure. Upgrade a trusted live DB and create fresh backups and exports before retiring the original. A raw disk copy, PITR or provider snapshot carries its live permit and cannot be detected automatically. For such a v73+ copy, while isolated remove the permit on the **target only** with `DELETE FROM recovery_permit;` and verify the table is empty before running any Prood process. Never insert a permit manually.
6. Restore attachment objects into a separate protected location. Compare storage keys, size and digest against surviving metadata after finalize. Quarantine unreferenced or newer objects, leave deleted objects inaccessible, and recover missing or mismatched objects only from matching verified versions. Keep downloads and GC disabled until reconciliation is complete. Expire quarantined copies under the backup retention policy.

### 4.2 SQLite Restore

```bash
# Restores decrypted SQLite DB, deletes any stale -wal/-shm sidecars, verifies
# integrity_check + foreign_key_check, AND automatically runs `restore finalize`:
PROOD_BACKUP_KEY_FILE=/run/secrets/backup.key \
pnpm restore sqlite \
  --input /backups/prood-sqlite-20261201T000000Z.bak \
  --target /data/prood.sqlite \
  --force
```

If restoring a SQLite file manually (e.g. from disk snapshot or with `--no-finalize`), remove any stale `-wal`/`-shm` files next to the target path and **explicitly run**:

```bash
PROOD_DB_DRIVER=sqlite PROOD_SQLITE_PATH=/data/prood.sqlite pnpm restore finalize
```

### 4.3 PostgreSQL Restore

```bash
# Restores decrypted pg_dump custom archive via pg_restore (--clean --if-exists
# --single-transaction --exit-on-error) AND automatically runs `restore finalize`:
DATABASE_URL="postgres://prood:***@new-postgres:5432/prood" \
PROOD_BACKUP_KEY_FILE=/run/secrets/backup.key \
pnpm restore postgres \
  --input /backups/prood-pg-20261201T000000Z.bak
```

If restoring via native `pg_restore` / cloud snapshot / PITR (or with `--no-finalize`), **explicitly run** before starting `prood-server` or `prood-worker`:

```bash
PROOD_DB_DRIVER=postgres DATABASE_URL="postgres://prood:***@new-postgres:5432/prood" \
pnpm restore finalize
```

### 4.4 What `prood restore finalize` Does & Unfinalized Restore Guards

For Prood archives the server and worker require a startup permit, including
when PostgreSQL automatic SSE repair is enabled. `--no-finalize` leaves it
absent. The first transaction of `pnpm restore finalize` resets delivery leases and:
1. Deletes all rows from `realtime_events` (`deletedCount`).
2. Resets `realtime_retention_state.pruned_through_txid = '0'`, `pruned_through_seq = 0`, and rotates `realtime_retention_state.epoch` to a fresh UUID (`previousEpoch` → `epoch`).

A second transaction on a pending target intersects membership and role
grants, restricts project visibility and MCP policy, disables removed users,
revokes obsolete approval delegations and disabled or removed OAuth clients,
reapplies task/note purges and attachment deletions, clears CSV exports,
invalidates credentials and all sessions, and writes the startup permit last.
Recovery checks changes to both parent and project, including moves of root
tasks and project access inherited by their children. For a project change,
source placements, section, cycle and custom field values are cleared, status
is mapped to a destination status by category (falling back to its first
status), and recurrence and GitHub links follow the destination. Verify the
destination and review those fields before enabling automation.
When a task was detached or moved after backup, its new parent (if any)
and any explicit destination project must exist in the same workspace in
the archive. Otherwise keep the target isolated and use a newer backup
that contains those destinations. Reissue invitations and password reset links as needed. Verify external IdP
assignments, revoke upstream sessions and rotate any credentials changed
since backup before reopening. A permitted DB only repeats the delivery and
SSE reset. For a missing, stale, damaged or mismatched export, inspect the
maintenance journal, restore the authentic latest export and rerun standalone
`restore finalize` on the same target. Never export from the target to fill a gap.
Repeated epoch rotation is safe. Verify the permit and journal outcome, then
complete the offline checks before starting either service.

**Defense-in-Depth Guards if `finalize` Is Forgotten**:
- **PostgreSQL (`txid` wrap/epoch mismatch)**: On server startup (and SSE read-only polls), Prood checks `MAX(txid) >= pg_snapshot_xmax(pg_current_snapshot())` without consuming an XID. If restored rows carry a `txid` from a higher-XID source cluster:
  - `PROOD_PG_TXID_GUARD_MODE=refuse` (**default**): Server startup fails closed with an explicit error instructing the operator to run `pnpm restore finalize`.
  - `PROOD_PG_TXID_GUARD_MODE=auto-finalize`: Server automatically executes `finalizeRestore()` during startup before opening traffic.
- **SQLite (pre-rotated backup `epoch`)**: Because `pnpm backup sqlite` rotated `epoch` inside the backup copy, any existing browser tab reconnecting with its pre-restore `Last-Event-ID` cursor sees an `epoch` mismatch and immediately receives `event: resync`, performing a full state reload with zero missed updates.

### F4 isolated restore drill (2026-12-27)

- SQLite and PostgreSQL 18, `tests/contracts/stage2-16-backup-restore.test.ts`:
  encrypted backup, removal of workspace and private project membership,
  disabled user, admin demotion, new viewer restriction on an open project,
  MCP allowlist change, revoked OAuth token and delegation, disabled OAuth
  client, deleted task and note, and surviving detached and reparented
  children. Moving a root from a workspace-visible project to a private
  project denied the former reader access to both root and inherited child
  (404) while the admin retained access. A missing parent or destination
  project blocked startup. PostgreSQL simultaneous
  captures yielded distinct generations. A backup made after inserting a
  task during an in-flight capture refused that export and preserved the
  new task after a fresh capture. A stale export was also refused. An invalid role midway through
  reconciliation left user state unchanged and startup blocked. Retrying
  with a fresh source export removed the purged IDs, applied restrictions,
  cleared the token and sessions, returned 401 for the old cookie and
  allowed a new login. PostgreSQL used the portable schema snapshot.
- Runtime image `prood:phase33-f4-review`, SQLite and PostgreSQL 16,
  `node --experimental-strip-types scripts/smoke-runtime.mjs prood:phase33-f4-review`:
  authenticated, issued a real MCP token and called whoami, made an encrypted
  backup and revoked the MCP client. Restored to a distinct DB with
  `--no-finalize` (native pg_dump and pg_restore for PostgreSQL). Both server and
  worker refused startup. Captured the source, finalized and started the
  restored server. Both prior credentials returned HTTP 401 on their
  respective endpoints. Containers and test volumes were discarded.
- Worker unit test with a simulated clock: failed write at 10 minutes,
  stale at 15, successful retry at 20. Off-host replication, operator paging,
  production IdP and object storage recovery require site-specific drills.

### 4.5 Post-Restore Verification Checklist

1. Confirm `prood_schema_migrations` matches the deployed app build (`pnpm restore finalize` runs `db.migrate()` idempotently).
2. Confirm `issue_key_counters` and `task_issue_keys` survived intact: creating a new task in a development project issues `PREFIX-(N+1)` with **zero** key collisions.
3. Confirm an existing browser/SSE session holding a pre-restore cursor receives `resync` and converges to post-restore mutations without loss.
4. Confirm Stage 5B records and encrypted secrets survived restore: existing `custom_field_definitions` / `task_custom_field_values`, `portfolios` / `user_capacities`, `project_cycles`, `user_workspace_ooo_delegations` / `approval_delegations`, and `project_github_webhooks.secret_encrypted` decrypt cleanly under `PROOD_AI_ENCRYPTION_KEY` so replayed or new GitHub webhooks authenticate without 401/decryption errors.
5. Restore the Draflow ledger DB (if enabled) and start `prood-server` + `prood-worker`.
6. For backups from v45 or later, verify that a user who reordered projects sees the same sidebar and favorite order in the same workspace after reloading. When upgrading a v44 backup, `user_sidebar_project_order` starts empty and existing favorites keep their positions in `user_favorites`.
7. For v46 backups, check that archived inbox items retain their read state and that personal task priorities appear for the correct user. Upgrading an older backup leaves existing notifications active and creates an empty `user_task_priorities` table.
8. **v47–v62 (Phase 20–26) entities & constraints**: Confirm multi-home `task_project_placements`, `personal_lists`, `project_planning`, `tasks` (`estimate_hours`, `actual_hours`, `work_logs_json`), `investment_comparisons` / `investment_workflows` / `portfolio_briefings`, archived `portfolios` active-name reuse (`portfolios_active_name_idx`), `timeline_task_events` + `task_timeline_bookmarks`, `project_tab_settings` (shared & personal), `project_overviews`, `workspace_custom_fields` library links (`custom_field_definitions.library_field_id`, `unit`, `task_custom_field_values.updated_by`), and `project_template_versions` + `projects.source_template_id` / `source_template_version` all survive restore with optimistic-concurrency revisions and unique indexes intact.
9. **Phase 27 AI Gateway**: Confirm `workspace_ai_settings.api_key_encrypted` decrypts cleanly under `PROOD_AI_ENCRYPTION_KEY`, and that `prood restore finalize` finalized any pre-backup `in_progress` rows in `ai_execution_logs` to `outcome = 'failed'`, `error_code = 'RESTORE_INTERRUPTED'`, `lease_expires_at = NULL`.
10. **Upgrading pre-v62 backups (e.g. v46 → v62)**: Confirm `v47..v62` migrations apply atomically, including the `timeline_task_events` backfill from `outbox_events` (v57), `portfolios_active_name_idx` partial unique index recreation (v53), and `project_template_versions` backfill from `project_templates` (v62). Use `tests/contracts/v62-backup-restore.test.ts` as the automated rehearsal gate across SQLite, PostgreSQL 16, and PostgreSQL 18.

---

## 5. Disaster Event-ID Reconciliation (Prood ↔ Retraced ↔ Draflow)

Because Prood commits business mutations, `outbox_events` (`event_id`), and `automation_deliveries` (`event_id`, `rule_id`) in the same ACID database transaction, disaster recovery reconciliation is deterministic by `event_id`:

### 5.1 Reconciling Prood `outbox_events` with Retraced

1. **Pending / Failed Outbox Rows**:
   - Inspect undelivered rows in Prood:
     ```sql
     SELECT event_id, event_type, workspace_id, project_id, delivery_status, attempts, last_error, created_at
     FROM outbox_events
     WHERE delivery_status <> 'delivered'
     ORDER BY created_at ASC;
     ```
   - When `prood-worker` starts after restore, any `pending` / `failed` rows within the retry budget (`PROOD_WORKER_MAX_OUTBOX_ATTEMPTS=25`) are automatically re-dispatched to Retraced.
   - Retraced deduplicates by `external_id = outbox_events.event_id`, so re-delivering an event that Retraced already ingested before the crash is **idempotent** and safe.
2. **Post-Backup Events Already in Retraced (RPO Window Gap)**:
   - Query Retraced for events whose `created` timestamp is newer than the restored backup timestamp.
   - Compare Retraced `external_id` values against `SELECT event_id FROM outbox_events`:
     - Present in Retraced **and** absent in restored Prood DB ⇒ committed after the backup cutoff (RPO delta); review with workspace admins to decide whether to replay business changes manually.
     - Present in restored Prood DB (`delivery_status = 'delivered'`) **and** absent in Retraced (if Retraced was restored to an older point) ⇒ reset those rows' `delivery_status = 'pending', attempts = 0, delivered_at = NULL, next_attempt_at = '<current_utc_iso>'` so `prood-worker` replays them into Retraced with identical `event_id`.

### 5.2 Reconciling Prood `automation_*` with Draflow Ledger DB

1. Check Prood's `automation_deliveries` and `automation_receipts` against Draflow's restored ledger by `(event_id, rule_id, run_id)` (schema v26+):
   ```sql
   SELECT d.workspace_id, d.project_id, d.event_id, d.rule_id, d.run_id, d.reason, r.result_json, r.decision
   FROM automation_deliveries d
   LEFT JOIN automation_receipts r
     ON r.event_id = d.event_id AND r.rule_id = d.rule_id
   ORDER BY d.created_at DESC;
   ```
2. **Unacknowledged Deliveries (`d.run_id IS NULL AND d.reason IS NULL`)**: Once `prood-worker` resumes, leased deliveries retry against Draflow using the same `(event_id, rule_id)` idempotency identity.
3. **Completed Receipts (`r.run_id IS NOT NULL`)**: `automation_receipts` retains `(workspace_id, run_id)` and `(event_id, rule_id)` uniqueness across its independent retention window (30 days), preventing duplicate rule executions even if an automation callback is replayed after recovery.
4. **Published Rules & Draflow Revisions**: Compare `automation_rules` (`workspace_id`, `project_id`, `rule_id`, `revision`, `draflow_workflow_id`, `draflow_revision`, `draflow_review_digest`) against Draflow's active publications via `PROOD_DRAFLOW_OPERATOR_URL` before resuming edits; any drift is safely surfaced as `409 CONFLICT` (revision/review mismatch) or `422 HTTP_GRANT_DRIFT` (credential grant mismatch) on the next publication attempt.

---

## 6. Attachment Binary Storage & Restore Reconciliation (Stage 3 / PR 17)

Prood stores attachment metadata (including `storage_key`, `sha256`, `verified_mime`, `upload_status`, `version`, and `deleted_at`) in the `attachments` database table, which is automatically included in encrypted full-table backups and restores.

Attachment binary payloads live outside the database in either:

- **Local filesystem** (`PROOD_ATTACHMENT_STORAGE_BACKEND=local`, `PROOD_ATTACHMENT_LOCAL_DIR=/data/attachments`), or
- **S3-compatible object storage** (`PROOD_ATTACHMENT_STORAGE_BACKEND=s3`, `PROOD_S3_ENDPOINT`, `PROOD_S3_BUCKET`, `PROOD_S3_REGION`, `PROOD_S3_ACCESS_KEY_ID`, `PROOD_S3_SECRET_ACCESS_KEY`).

### Backup & Restore Guidelines for Attachment Payloads

1. **Snapshot Ordering & Versioning (Consistent Backup Procedure)**:
   - **Never take the object storage snapshot *before* the DB backup while uploads are active** — an upload completing between the two snapshots would leave a committed `upload_status = 'ready'` row in the DB backup whose bytes are missing from the object snapshot (permanent data loss on restore).
   - **Option A — Quiesced backup (recommended for local filesystem storage)**: Quiesce writes/uploads and stop `prood-worker` (attachment GC) for the snapshot window, then take the encrypted DB backup and encrypted snapshot of `PROOD_ATTACHMENT_LOCAL_DIR` (`ws/<workspaceId>/att/<attachmentId>`).
   - **Option B — Online DB-first backup (zero-downtime local or S3)**:
     1. Pause `prood-worker` (or disable attachment GC) so no object referenced by the upcoming DB snapshot can be physically purged before object archival completes.
     2. Take the encrypted DB backup **first**.
     3. Take the encrypted object storage snapshot (or verify S3 replication/versioning watermark) **second**.
     4. Resume `prood-worker` / attachment GC.
     Because the object snapshot is strictly newer than the DB backup while GC is paused, every `upload_status = 'ready'` row in the DB backup is guaranteed to have its object present; any extra objects uploaded *after* the DB backup are safely ignored on restore and reclaimed later by the worker's unregistered-object sweep.
   - For S3-compatible buckets, enable bucket versioning and cross-region/off-site replication, and keep object deletion protection / lifecycle retention aligned with `PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS`.
2. **Credential Isolation**:
   - Store `PROOD_S3_ACCESS_KEY_ID` and `PROOD_S3_SECRET_ACCESS_KEY` exclusively in server/worker runtime secrets. They are never exposed to `apps/web`, and presigned URLs are never issued to browsers (all reads go through the same-origin `/api/v1/attachments/:attachmentId` authorization proxy).
3. **Post-Restore Consistency Check**:
   - After restoring both the DB (including `prood restore finalize`) and the attachment storage directory/bucket, verify that every active row (`SELECT id, storage_key, sha256 FROM attachments WHERE upload_status = 'ready' AND deleted_at IS NULL`) resolves in storage and matches its recorded `sha256`.
   - Any extra objects written after the DB backup point without a matching DB row are safely reclaimed by the worker's periodic unregistered-object sweep after `PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS` (default 3600 s).

---

## 7. Stage 4 Monitoring Metrics, Alert Thresholds & Fault Recovery Runbook (PR 27)

G2-2実装前の[監視指標の棚卸しと不足項目](phase33-g2-monitoring-inventory.md)に、以下の表を利用する際の注意点、配備構成ごとの取得範囲、未検証の項目を整理しています。

障害時は、導入組織が事前に記入した[障害連絡票](operations-template.md)の非公開の写しで、一次対応担当と未応答時の対応手順を確認します。復元や利用再開の判断は、連絡票に指定した判断者に依頼します。

All Stage 4 external integrations (Draflow automation, cron/due-date schedules, SMTP email notifications, OpenAI-compatible AI gateway, and Retraced audit delivery) execute **strictly outside core Prood DB transactions** and expose a unified operational snapshot via `worker.getMetrics()` (`ProodWorkerMetrics`).

When `PROOD_WORKER_METRICS_PORT` is configured (default `9091` on loopback `PROOD_WORKER_METRICS_HOST=127.0.0.1` in `deploy/*/docker-compose.yml`), both standalone `prood-worker` and embedded-worker `prood-server` expose:
- `GET http://127.0.0.1:<port>/healthz` — liveness check (`200` while running with healthy recovery export when configured, `503` for unhealthy state, no response after process exit)
- `GET http://127.0.0.1:<port>/metrics` — filtered JSON snapshot of `ProodWorkerMetrics` (`Cache-Control: no-store`)

<a id="worker-observation"></a>
#### Worker HTTP fields (33-G2-2)

- Both endpoints report `poll.enabled` (approvalExpiry, schedules, email, outbox, automation), `intervalMs`, `lastCompletedAt` (UTC, null until the first full cycle) and `overdueSeconds` (whole seconds since the scheduled start of the outstanding cycle, zero during the normal wait, null when stopped). A slow cycle also accumulates time. Monitor sustained delay independently of HTTP status. Completion does not imply job success.
- On both endpoints, `lastError` is null or contains only `phase` and `code: "worker_error"`. In `/metrics`, `telemetry.lastExportError` is null or `"export_failed"`; collectors must no longer depend on exception messages or `telemetry.serviceName`. Use the monitored target to identify the service.
- In `/metrics`, each of `automation`, `schedules` and `email` exposes `oldestDueAgeSeconds`. This is the maximum whole seconds since an item became claimable, including expired leases and excluding active leases, future retries and scheduled waits. A due item starts at zero. Null indicates no eligible timestamp. A missing subsystem is unavailable. Evaluate each queue against the workers enabled for it. A claim removes an item from the eligible backlog before success, so check failures and held deliveries separately.

### 7.1 Unified Worker & Subsystem Metrics (`ProodWorkerMetrics`)

| Subsystem | Metric Field | Healthy Baseline | Warning / Page Threshold | Operational Meaning |
|---|---|---|---|---|
| **Retraced Outbox** | `outbox.pending`, `outbox.undelivered`, `outbox.oldestUndeliveredAgeSeconds`, `outbox.expiredLeases`, `outbox.failed`, `outbox.backpressureActive` | `failed = 0`, `expiredLeases = 0`, `backpressureActive = false` | `pending > 500` for >5m or `failed > 0`; hard Capacity-Stop triggers at `undelivered >= 10000`, `oldestUndeliveredAgeSeconds >= 1800`, or `failed >= 100` | Retraced sink unreachable, backlog age exceeded, or retry budget (`PROOD_WORKER_MAX_OUTBOX_ATTEMPTS=25`) exhausted |
| **Draflow Automation** | `automation.pending`, `automation.expiredLeases`, `counters.automationFailed` | `pending` drains within seconds | `pending > 100` for >5m or `expiredLeases > 0` | Draflow unreachable, token mismatch, or worker crashed mid-dispatch |
| **Scheduled Jobs** | `schedules.due`, `schedules.leased`, `counters.scheduleJobsFailed` | `due = 0` after tick | `due > 0` for >2m or `counters.scheduleJobsFailed` rising | Schedule worker stalled or failing (`schedules.due` counts enabled overdue jobs whose lease is unset or expired) |
| **SMTP Notifications** | `email.pending`, `email.digestPending`, `email.failed`, `email.bounced`, `email.suppressed` | `failed = 0`, `pending` drains cleanly | `pending > 200` for >5m or `failed > 0` | SMTP relay outage, credential error (`535`), or hard bounce spike |
| **AI Gateway** | `ai.inFlight`, `ai.expiredInFlight`, `ai.failed`, `ai.timeout`, `ai.budgetExceeded`, `ai.totalTokens`, `ai.estimatedCostMicros` | `expiredInFlight = 0` | `expiredInFlight > 0` or sudden spike in `timeout` / `failed` / `budgetExceeded` | Upstream LiteLLM/local LLM latency, outage, crashed in-flight request, or exhausted workspace monthly cap |

### 7.2 Fault Isolation Guarantees (Zero Core Business Downtime)

During any combination of Draflow, SMTP, AI Gateway, or Retraced outages:
- Core task CRUD, status transitions, comments, approvals, Nobita note CRUD, full-text search, MCP reads/writes, and SSE realtime **continue operating at 100% availability** because all external calls happen outside DB transactions.
- Failed or throttled AI calls return deterministic `503 SERVICE_UNAVAILABLE` / `429 BUDGET_EXCEEDED` / `429 RATE_LIMITED` responses and never mutate source tasks, source notes, or `automation_rules`.

### 7.3 Subsystem Fault Recovery Playbooks

1. **Draflow Outage / Callback Replay / Publication Drift**:
   - Pending `automation_deliveries` retry automatically once Draflow recovers; `(event_id, rule_id)` and `automation_receipts` enforce exactly-once side-effect application on callback replay.
   - If publication returns `409 CONFLICT` (revision/review mismatch) or `422 HTTP_GRANT_DRIFT` (credential grant changed), re-run Phase 9 `preview` and re-confirm Phase 10 `publish` after checking `PROOD_DRAFLOW_OPERATOR_URL`.
2. **Scheduled Job Worker Crash / Misfire**:
   - Leases expire automatically (`lease_expires_at`); surviving workers reclaim due jobs without duplicates because `scheduled_job_runs` enforces `UNIQUE(job_id, slot_key)`.
   - Jobs configured with `misfire_policy = 'fire_once'` fire at most once for the latest missed slot; `skip` advances cleanly to the next future slot.
3. **SMTP Outage / Hard Bounce Recovery**:
   - Transient SMTP failures (`4xx` / network timeouts) back off exponentially and drain automatically on relay recovery; `535` authentication errors never mark recipients as bounced.
   - Recipients auto-stopped by a `5xx` hard bounce (`delivery_stopped = true`) can be inspected and re-enabled by a workspace admin once the mailbox is fixed.
   - Before every send, the worker re-checks workspace/project read authorization and task existence, suppressing revoked items (`notification.email.suppressed`) with zero data leakage.
4. **AI Gateway Outage / Budget Exhaustion / Crashed `in_progress` Slot**:
   - If the server crashes mid-LLM call, the workspace's `in_progress` reservation automatically expires after `timeout_ms + 30s` (`lease_expires_at`), preventing permanent workspace lockouts.
   - Operators can inspect stale leases via `ai.expiredInFlight` (`SELECT id, workspace_id, created_at, lease_expires_at FROM ai_execution_logs WHERE outcome = 'in_progress' AND lease_expires_at <= '<now_iso>'`) and mark abandoned rows `failed` if needed for clean accounting.
   - Monthly caps (`monthly_budget_micros` / `monthly_token_limit`) reset automatically at day 1 `00:00:00` in the workspace's IANA timezone, or can be adjusted immediately by a workspace admin via `PATCH /api/v1/workspaces/:workspaceId/ai/settings`.
   - Always preserve `PROOD_AI_ENCRYPTION_KEY` across restarts/restores; rotating or losing it requires admins to re-enter workspace AI API keys (`PATCH .../ai/settings`) and regenerate project GitHub webhook secrets (`PUT /api/v1/projects/:projectId/github-webhook`).
   - Before upgrading, list every primary and fallback AI gateway in `PROOD_AI_ALLOWED_HOSTS` (comma-separated host or host:port). Empty denies all AI gateways. The previous strict-mode switch no longer disables enforcement. For enterprise OIDC, explicitly configure token, JWKS and userinfo endpoints on origins other than the issuer. OAuth clients must use local keys and cannot register remote logout services.
   - Running `prood restore finalize` automatically releases stale worker leases across `outbox_events`, `automation_deliveries`, `workflow_deliveries`, `scheduled_jobs`, and `email_notifications`, and finalizes interrupted `ai_execution_logs` (`in_progress` -> `failed` with `RESTORE_INTERRUPTED`) so restored instances resume immediately.
5. **Retraced Audit Outage & Capacity-Stop Recovery (`PR 45` / `ADR-0015`)**:
   - `outbox_events` buffers all `schedule.*`, `task.*`, `automation.*`, `approval.*`, `notification.email.*`, `note.*`, and `ai.*` events durably in the primary DB and replays them idempotently (`external_id = event_id`) once Retraced returns.
   - **Capacity-Stop Hard-Stop (`PROOD_AUDIT_BACKPRESSURE_*`)**: When `PROOD_RETRACED_URL` is configured, `PROOD_AUDIT_BACKPRESSURE_MODE` defaults to `"enforce"` (`PROOD_AUDIT_BACKPRESSURE_MAX_PENDING=10000`, `PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS=1800`, `PROOD_AUDIT_BACKPRESSURE_MAX_FAILED=100`, `PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS=2000`, `PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS=30`). While active, **high-risk mutations** (permissions/members/invitations, project visibility/lifecycle/clone, automation publish/rule publish, webhooks, schedules, AI settings, approval confirmations/delegations, bulk edits, CSV export/import, destructive deletes) fail closed with **`503 AUDIT_BACKPRESSURE`** (`Retry-After`, `Cache-Control: no-store`) and leave DB rows untouched without appending more `outbox_events`.
   - **Always-Allowed Operations During Capacity-Stop**: Reads, search, SSE, `GET /api/v1/admin/audit-backpressure`, `setUserDisabled`, `revokeWorkspaceInvitation`, `revokeApprovalDelegation`, `cancelOperation`, `sign-out`, automation `stop`, normal task edits, and worker outbox draining continue uninterrupted.
   - **Automatic Recovery & Operator Triage**:
     1. Inspect live backlog status via instance-admin `GET /api/v1/admin/audit-backpressure` or Worker `/metrics` (`outbox.backpressureActive`, `outbox.backpressureReasons`, `outbox.undelivered`, `outbox.oldestUndeliveredAgeSeconds`, `outbox.failed`).
     2. Restore Retraced connectivity/storage so `apps/worker` (or embedded worker) drains `outbox_events`; embedded worker invalidates the guard cache on delivery and separate processes clear within `PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS` (default `2s`).
     3. If `backpressureReasons` includes `"max_failed_exceeded"` due to dead-lettered rows after Retraced remediation, inspect/re-drive or triage terminal `'failed'` rows before traffic resumes; only as a last-resort emergency bypass, set `PROOD_AUDIT_BACKPRESSURE_MODE=off` and restart `prood-server` (while keeping Retraced outage triage open).

---

## 8. Stage 5A CSV Export / Import & Task Recurrence Security Boundaries (PR 36)

1. **Three-Stage Re-Authorized CSV Export (`SEC-08` / `AC-13`)**:
   - Project CSV exports (`csv_export_jobs`) require live session and project-read authorization at all three stages:
     - **Start** (`POST /api/v1/projects/:projectId/csv-exports`): issues a short-lived job (5-minute TTL) and cryptographically random one-time `downloadToken` stored only as a SHA-256 `token_hash`.
     - **Generate** (`POST /api/v1/projects/:projectId/csv-exports/:exportId/generate`): re-verifies the requesting user still holds active project-read permission and owns the job, validates `downloadToken`, serializes tasks, and atomically transitions `pending -> ready`.
     - **Deliver** (`POST /api/v1/projects/:projectId/csv-exports/:exportId/download`): re-verifies live permission and job ownership a third time, atomically consumes `ready -> delivered` (`downloaded_at IS NULL` and `expires_at > now`, preventing replay or expired download), and delivers with `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`.
   - Every stage records durable outbox audit events (`csv_export.started`, `csv_export.generated`, `csv_export.delivered`, or `csv_export.denied`). MCP tools intentionally omit CSV export so bulk project extraction stays bounded to explicit interactive sessions.

2. **Spreadsheet Formula Injection Defense (`SEC-08`)**:
   - Exported string cells whose raw text or whitespace/control-stripped prefix starts with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with a leading single quote (`'`) before RFC 4180 CSV quoting.

3. **Explicit Post-Delivery Non-Revocability**:
   - Revoking a user's workspace or project membership blocks **pending or ready** export jobs at Stage 2 (Generate) or Stage 3 (Deliver).
   - **Once Stage 3 completes delivery**, the exported `.csv` bytes reside outside Prood's access-control boundary on the client device; **Prood cannot revoke, recall, expire, or redact CSV copies already downloaded prior to membership revocation or role demotion.** Operators handling sensitive exports must pair Prood role offboarding with endpoint/DLP controls where required.

4. **Bounded Atomic CSV Import (`SEC-12` / `AC-18`)**:
   - `POST /api/v1/projects/:projectId/tasks/import-csv` requires `Content-Type: text/csv`, `X-Prood-Upload: 1`, and an active writable project role (non-viewer, non-archived, non-deleted).
   - The server enforces a strict **`1 MiB` (`1,048,576` bytes)** cap by counting actual streamed request bytes (ignoring forged or missing `Content-Length`, returning `413 PAYLOAD_TOO_LARGE`), **`500` data rows max**, and **`8,000` characters per cell max** under strict UTF-8 + RFC 4180 parsing.
   - All imported tasks run inside a single DB transaction using shared `createTask` semantics; any syntax, header, status/section resolution, or domain failure rolls back the entire batch atomically so zero partial tasks are committed.

5. **Completion-Triggered Recurrence (`task_recurrences` / `task_recurrence_runs`)**:
   - Completing a task with an enabled recurrence rule spawns the next occurrence inside the completion transaction using shared `createTask` + durable `UNIQUE (recurrence_id, slot_key)` tracking in `task_recurrence_runs` (preventing duplicate spawns on retries or uncomplete/re-complete toggles). Missing/disabled assignees or deleted sections degrade safely to unassigned/unsectioned rather than blocking task completion.

---

## 9. Stage 5B OpenTelemetry Observability (`@prood/integration-otel`, PR 41)

1. **OTLP/HTTP JSON Environment Configuration**:
   - `OTEL_SDK_DISABLED`: Set `"true"` or `"1"` to force no-op telemetry regardless of endpoints.
   - `OTEL_SERVICE_NAME`: Overrides the default `service.name` resource attribute (`prood-server` / `prood-worker`).
   - `OTEL_EXPORTER_OTLP_ENDPOINT`: Base collector URL (automatically appends `/v1/traces` and `/v1/metrics`), or override individually via `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`.
   - `OTEL_EXPORTER_OTLP_HEADERS`: Optional comma-separated `key=value` headers for collector auth (never logged or emitted into spans/metrics).
   - `OTEL_EXPORTER_OTLP_TIMEOUT_MS`: Per-export HTTP timeout (default `2000`, bounded `50..30000` ms).
   - `OTEL_TRACES_SAMPLER_ARG`: Trace head-sampling ratio `0..1` (default `1`). **Never affects audit recording**: `outbox_events` and Retraced delivery remain 100% unsampled (`prood.audit.unsampled: true`).
   - `PROOD_OTEL_EXPORT_INTERVAL_MS`: Periodic background flush interval in ms (default `5000`).

2. **PII Redaction & Low-Cardinality Guarantees**:
   - Every span attribute runs through `sanitizeTelemetryAttributes` (strips secrets, tokens, emails, free-text fields, and redacts embedded Bearer/JWT/`sk-`/`whsec_` patterns).
   - HTTP responses echo sanitized `x-correlation-id` and `traceparent` headers.
   - Metrics enforce `METRIC_ATTRIBUTE_ALLOWLIST` (`service.name`, `http.request.method`, `http.route` matched via Hono route templates or `/unmatched`, `http.response.status_class`, `prood.channel`, `prood.worker.phase`, `prood.outcome`, `prood.audit.unsampled`) with bounded in-memory series maps (`512`, overflowing into `metricSeriesDropped`) and span queues (`1024`). Error spans capture redacted error metadata via `exception.message_redacted` (allowlisted string attribute with credentials scrubbed).

3. **Collector Outage Isolation (`AC-29`)**:
   - All OTLP exports execute asynchronously with bounded timeouts and swallow network/5xx errors into `TelemetryHealthSnapshot.exportErrors` / `lastExportError` (exposed on `ProodWorkerMetrics.telemetry`). Collector outages never block or fail HTTP APIs, MCP calls, SSE streams, background worker phases, or Retraced audit delivery.

---

## 10. Stage 5B AccessKit Dual Authorization Enforcement (`PROOD_ACCESSKIT_MODE`, PR 37 / Hardening-5Ba)

Prood evaluates authorization across HTTP, MCP, Approvals, Dev Flow, and Custom Fields using `@prood/integration-accesskit` (`@accesskit/core` + `@accesskit/provider-casl` + `@accesskit/plan-kysely`):

1. **Modes (`PROOD_ACCESSKIT_MODE`)**:
   - `off` (**default**): AccessKit evaluation is disabled; legacy Prood RBAC/membership gates execute alone.
   - `shadow`: Evaluates AccessKit policies alongside legacy RBAC and records any parity discrepancies (`mismatches`, `recentMismatches`) without altering allow/deny responses.
   - `dual`: Fail-closed dual enforcement (`I3-02`) — requests are permitted only when both legacy RBAC and AccessKit allow; any mismatch denies the request and increments mismatch/denial counters.
   - Invalid values fail server startup fast with an explicit validation error.

2. **Instance-Admin Diagnostics & Rollout Runbook**:
   - `GET /api/v1/admin/accesskit/status` is strictly restricted to authenticated **instance administrators** (`403 FORBIDDEN` for workspace admins, members, and viewers; verified in `Hardening-5Ba`).
   - Safe staged rollout: start with `PROOD_ACCESSKIT_MODE=shadow` -> soak representative HTTP/MCP traffic while checking `GET /api/v1/admin/accesskit/status` for `mismatches === 0` and `errors === 0` -> promote to `PROOD_ACCESSKIT_MODE=dual`.
   - Rollback: switch `PROOD_ACCESSKIT_MODE=shadow` (or `off`) and restart `prood-server` if an unexpected policy mismatch occurs while preserving audit/outbox continuity.

---

## 11. Stage 5C MCP Transport Migration (`5C-01b`: Official `@modelcontextprotocol/sdk`) Release Notes & Rollback

Per [`docs/adr-0013-mcp-sdk-evaluation.md`](./adr-0013-mcp-sdk-evaluation.md), `PR 42b` switched production `/mcp` from `fastmcp` to `@prood/integration-mcp-sdk` (`@modelcontextprotocol/sdk 1.32.2`, `McpServer` + `WebStandardStreamableHTTPServerTransport`) while preserving the shared 76-tool registry, OAuth 2.1 JWKS/scope verification, `ownerSubject` + `ownerClientId` session binding, bounded session eviction, and `OTel` span/scrubbing behavior.

1. **Release Notes (Known Client-Visible Wire Differences)**:
   - **Input Validation Error Prefix**: `.strict()` / Zod input errors still return HTTP `200` + JSON-RPC `result.isError: true`, with text prefixed `"MCP error -32602: Input validation error: Invalid arguments for tool <name>: ..."` (replacing `fastmcp`'s `"Tool '<name>' parameter validation failed: ..."`).
   - **`DELETE /mcp` HTTP Status**: Explicit session teardown (`DELETE /mcp`) returns HTTP `200` (previously `204` under `fastmcp`); subsequent reuse returns `404` as before.

2. **Zero-Migration Rollback Runbook**:
   - Because `apps/server/src/app.ts` (`McpHttpHandler`), `@prood/application`, and database schema (`v44`) were unchanged:
     1. Revert the `5C-01b` merge commit (`git revert -m 1 <merge_sha>`) or repoint `apps/server/src/index.ts` back to the pre-`5C-01b` `fastmcp` handler commit (`f1b9fc8`), then run `pnpm install --frozen-lockfile && pnpm build`.
     2. Restart `prood-server` (no DB restore or OAuth client re-registration required).
     3. Verify `GET /.well-known/oauth-protected-resource`, `POST /mcp` (`initialize` + `whoami`), and `GET /api/v1/admin/accesskit/status`.

---

## 12. Stage 5C Enterprise IdP Separation & Break-Glass Runbook (`5C-02` / `ADR-0014`)

1. **Auth Profile Selection (`PROOD_AUTH_PROFILE`)**:
   - `standalone` (**default**): Enables local Better Auth email/password login, local DCR, and embedded OAuth 2.1 AS (`/api/auth`).
   - `enterprise`: Delegates Web login to an external OIDC Provider (`GET /api/auth/enterprise/login` with PKCE `S256` + `state` + `nonce`, surfaced automatically by `ProodLoginFormElement` via `GET /api/v1/auth/profile`), configures `/mcp` as a strict OAuth 2.1 Resource Server against the external IdP's JWKS (`/.well-known/oauth-protected-resource` advertising `PROOD_OIDC_MCP_SCOPES`, pointing to `PROOD_OIDC_ISSUER`, with `/.well-known/oauth-authorization-server*` & `/api/auth/jwks` returning `404`), persists `sign-out` revocation via `users.tokens_valid_after`, and blocks local sign-up, local sign-in, local DCR (`/api/auth/oauth2/*`), HTTP bootstrap, unauthenticated invite accept, and password reset (`403` + `auth.failed` audit events).
   - **Initial Enterprise Instance Admin Provisioning**: Run `pnpm admin external-admin --email <admin-email> --name "<Admin Name>" [--provider <providerId> --subject <sub>]` before serving Enterprise traffic (`pnpm admin -- external-admin ...` is also accepted). When `--provider`/`--subject` are omitted, the initial `is_instance_admin = true` user is created without any `"better-auth"` credential so their first verified OIDC SSO login links cleanly without cross-IdP conflict.
   - Required env in Enterprise mode: `PROOD_OIDC_ISSUER` (`https://` in production; exact identifier including trailing slash is preserved) and `PROOD_OIDC_CLIENT_ID`; optional `PROOD_OIDC_CLIENT_SECRET`, `PROOD_OIDC_PROVIDER_ID`, `PROOD_OIDC_MCP_SCOPES`, `PROOD_OIDC_MCP_AUDIENCE`, `PROOD_OIDC_REQUIRED_ACR_VALUES`, `PROOD_OIDC_REQUIRED_AMR_VALUES`, `PROOD_OIDC_SESSION_TTL_SECONDS`.
   - Identity conflict protection: verified email matches NEVER auto-link across different IdPs/subjects (`403 error.identityConflict` / MCP `401` + `IDENTITY_CONFLICT` audit), and unverified external emails are rejected.

2. **Emergency Break-Glass Administrator Runbook (`OD-03`)**:
   - **Disabled by default** (`PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=false`, returning `403` + `auth.break_glass.denied`).
   - **Emergency activation**: Set `PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=true`, list pre-seeded instance-admin email(s) in `PROOD_ENTERPRISE_BREAK_GLASS_EMAILS` (startup fails closed if empty), optionally tighten `PROOD_ENTERPRISE_BREAK_GLASS_SESSION_TTL_SECONDS` (default `1800`, max `14400`), and restart `prood-server`.
   - Authenticate via `POST /api/auth/enterprise/break-glass` (CSRF-guarded via `Origin` / `Sec-Fetch-Site`; enforces allowlist, `disabled_at IS NULL`, `is_instance_admin = true`, and matching `"better-auth"` credential binding).
   - **Immediate revocation & post-incident cleanup**: Set `PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=false` and restart `prood-server`, revoke active admin sessions (updating `users.tokens_valid_after`), and audit every `auth.break_glass.succeeded` and `auth.break_glass.denied` event in `outbox_events` / Retraced.

---

## 13. Stage 5C Production Readiness Checklist & Exit Gate Summary (`PR 50`)

本番切り替え時には[運用体制チェックリスト](#operations-readiness)も確認します。

Before cutting traffic to a Stage 5C release (`Conditional Go` per [`docs/project-profile.md`](./project-profile.md) and [`docs/stage5c-implementation-plan.md`](./stage5c-implementation-plan.md)):

1. **Auth Profile & IdP Boundary Pre-Flight**:
   - Confirm `PROOD_AUTH_PROFILE` matches topology (`standalone` for embedded Better Auth/OAuth AS, `enterprise` for external OIDC + JWKS).
   - In `enterprise` mode, verify `PROOD_OIDC_ISSUER` (HTTPS, exact trailing-slash match), `PROOD_OIDC_CLIENT_ID`, `PROOD_OIDC_MCP_RESOURCE` / `PROOD_OIDC_MCP_AUDIENCE`, and optional MFA requirements (`PROOD_OIDC_REQUIRED_ACR_VALUES` / `PROOD_OIDC_REQUIRED_AMR_VALUES`), seed the first instance admin with `pnpm admin external-admin`, keep `PROOD_ENTERPRISE_BREAK_GLASS_ENABLED=false` during normal operation, and confirm `GET /.well-known/oauth-protected-resource` points to the external issuer while `POST /api/auth/sign-up/email` and `/.well-known/oauth-authorization-server` are rejected/disabled.
   - Before first production rollout against a specific vendor tenant (`Okta`, `Entra ID`, `Keycloak`), execute a live smoke test verifying ID-token/UserInfo claims (`email_verified`, `acr`/`amr`), JWKS key rotation, and `sign-out` token cutoff.
2. **Official MCP SDK & AccessKit `dual` Pre-Flight**:
   - Confirm `POST /mcp` serves the shared 76-tool catalog via `@prood/integration-mcp-sdk` (note client-visible validation prefix & `DELETE /mcp` `200` status in §11) and verify instance-admin diagnostics on `GET /api/v1/admin/accesskit/status` before enabling `PROOD_ACCESSKIT_MODE=dual`.
3. **Retraced Capacity-Stop & Restore Readiness**:
   - Verify `PROOD_AUDIT_BACKPRESSURE_MODE=enforce` is active when `PROOD_RETRACED_URL` is configured, monitor `GET /api/v1/admin/audit-backpressure` and worker `/metrics` (`outbox.backpressureActive`, `outbox.oldestUndeliveredAgeSeconds`), and rehearse backup/restore using `tests/contracts/stage5c-exit-backup.test.ts` (confirming `prood restore finalize` clears stale leases, restores PR 47 task/view-tab state, preserves Enterprise OIDC identities & `tokens_valid_after`, and drains outbox backlog cleanly).
4. **Strict CSP & Web Shell Budget Gate**:
   - Re-verify `pnpm measure:shell` remains `<= 12,288 B` gzip (`6,286 B` measured) and run `tests/e2e/stage5c-exit.spec.ts` against target DB to confirm 0 CSP violations, 0 console/page errors, and TimelineKit `@mention` / `startOn` / view-layout / OIDC SSO parity.
