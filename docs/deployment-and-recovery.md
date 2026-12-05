# Prood Deployment, Encrypted Backup, Restore & Disaster Recovery Runbook

This runbook defines the production deployment topologies, secret/key custody rules, encrypted online backup and full-table restore procedures, mandatory `prood restore finalize` execution, and post-disaster event-ID reconciliation (updated through Stage 4 `23a`, schema v26).

---

## 1. Supported Deployment Topologies

Prood ships two officially verified production topologies (both tested in CI and release E2E):

| Topology | Compose Template | Database | Worker Process | Default SSE Guard |
|---|---|---|---|---|
| **Single-Host SQLite** | `deploy/sqlite/docker-compose.yml` | Local SQLite WAL file (`/data/prood.sqlite`) | Embedded in server (`PROOD_EMBEDDED_WORKER=true`) | Backup pre-rotated `epoch` + `restore finalize` |
| **Multi-Process PostgreSQL** | `deploy/postgres/docker-compose.yml` | PostgreSQL **16** or **18** | Separate `pnpm worker` replica(s) (`PROOD_EMBEDDED_WORKER=false`) | `MAX(txid) >= pg_snapshot_xmax(pg_current_snapshot())` (`PROOD_PG_TXID_GUARD_MODE=refuse`) + `restore finalize` |

### First-Time Bootstrap (Zero Manual DB Edits)

After bringing up the server (`PROOD_SIGNUP_MODE=invite_only` default):

```bash
# 1. Generate a single-use, short-lived, hash-stored bootstrap token
pnpm admin bootstrap-token --ttl-minutes 15

# 2. Redeem the token via POST /api/v1/bootstrap/admin (or the initial setup flow)
#    to create the first instance admin, then sign in and invite workspace members.
```

---

## 2. Secret & Backup Encryption Key Custody Requirements

Backup archives contain **all** Prood persistence tables, including `users`, `auth_account` (password hashes), `auth_session`, `jwks` (OAuth signing private keys), `oauthAccessToken`/`oauthRefreshToken`, `tasks`, `outbox_events`, and `automation_*`. Treat every backup artifact as sensitive production credential material.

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
     - `PROOD_DRAFLOW_SERVICE_TOKEN` and `PROOD_RETRACED_API_TOKEN`
3. **File Permissions & Transport**:
   - Backup CLI writes archives atomically with `0600` permissions and removes temporary staging files even on error.
   - Replicate encrypted archives off-host over TLS only, with object-versioning / immutability retention enabled.

---

## 3. Online Backup Procedures

Always record **App Version**, **Schema Version** (`MAX(version)` from `prood_schema_migrations`, currently `v26`), and **UTC Timestamp** alongside each backup bundle.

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

### 4.1 Pre-Restore Checklist

1. Stop all `prood-server` and `prood-worker` processes targeting the restore destination.
2. Verify the target backup archive decrypts and matches the expected app/schema version.
3. Confirm `PROOD_AUTH_SECRET` matches the backed-up deployment (or be prepared to invalidate active sessions).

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

`pnpm restore finalize` executes a single transaction that:
1. Deletes all rows from `realtime_events` (`deletedCount`).
2. Resets `realtime_retention_state.pruned_through_txid = '0'`, `pruned_through_seq = 0`, and rotates `realtime_retention_state.epoch` to a fresh UUID (`previousEpoch` → `epoch`).

**Defense-in-Depth Guards if `finalize` Is Forgotten**:
- **PostgreSQL (`txid` wrap/epoch mismatch)**: On server startup (and SSE read-only polls), Prood checks `MAX(txid) >= pg_snapshot_xmax(pg_current_snapshot())` without consuming an XID. If restored rows carry a `txid` from a higher-XID source cluster:
  - `PROOD_PG_TXID_GUARD_MODE=refuse` (**default**): Server startup fails closed with an explicit error instructing the operator to run `pnpm restore finalize`.
  - `PROOD_PG_TXID_GUARD_MODE=auto-finalize`: Server automatically executes `finalizeRestore()` during startup before opening traffic.
- **SQLite (pre-rotated backup `epoch`)**: Because `pnpm backup sqlite` rotated `epoch` inside the backup copy, any existing browser tab reconnecting with its pre-restore `Last-Event-ID` cursor sees an `epoch` mismatch and immediately receives `event: resync`, performing a full state reload with zero missed updates.

### 4.5 Post-Restore Verification Checklist

1. Confirm `prood_schema_migrations` matches the deployed app build (`pnpm restore finalize` runs `db.migrate()` idempotently).
2. Confirm `issue_key_counters` and `task_issue_keys` survived intact: creating a new task in a development project issues `PREFIX-(N+1)` with **zero** key collisions.
3. Confirm an existing browser/SSE session holding a pre-restore cursor receives `resync` and converges to post-restore mutations without loss.
4. Restore the Draflow ledger DB (if enabled) and start `prood-server` + `prood-worker`.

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
   - When `prood-worker` starts after restore, any `pending` / `failed` rows within the retry budget (`PROOD_WORKER_OUTBOX_MAX_ATTEMPTS=25`) are automatically re-dispatched to Retraced.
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

## 7. Attachment Binary Storage & Restore Reconciliation (Stage 3 / PR 17)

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
