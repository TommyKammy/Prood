import { sql, type Transaction } from "kysely";
import type { DbDriverKind } from "@prood/contracts";
import { evaluateReplayWindow, ReplayRejected, REPLAY_CLOCK_SKEW_MS, REPLAY_WINDOW_MS, type ReplayWindow } from "@prood/domain";
import type { MigrationDefinition } from "./migrations.js";
import type { ProodDatabase } from "./schema.js";

import type { DbExecutor } from "./repositories/shared.js";

type Tx = Transaction<ProodDatabase>;
const epoch = "1970-01-01T00:00:00.000Z";
const hour = 3_600_000;
const batch = 500;

// Keep UTC timestamps in the same fixed-width format for both engines. PostgreSQL
// current_timestamp would reflect BEGIN, even after waiting for a row lock.
function clock(driver: DbDriverKind) {
  return driver === "postgres"
    ? `to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`
    : "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
}

function generationSql(driver: DbDriverKind) {
  return driver === "postgres"
    ? "replace(gen_random_uuid()::text,'-','')" : "lower(hex(randomblob(16)))";
}

export function replayMigration(driver: DbDriverKind): MigrationDefinition {
  const generation = generationSql(driver);
  return {
    version: 87,
    name: "0087_replay_policy",
    statements: [
      `CREATE TABLE replay_policy (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation TEXT NOT NULL,
        started_at TEXT NOT NULL, legacy_cutover TEXT, collected_through TEXT NOT NULL,
        last_collection TEXT)`,
      `INSERT INTO replay_policy VALUES(1, ${generation}, ${clock(driver)}, NULL, '${epoch}', NULL)`,
      "ALTER TABLE idempotency_records ADD COLUMN replay_expires_at TEXT",
      "ALTER TABLE idempotency_records ADD COLUMN replay_retain_until TEXT CHECK (replay_retain_until IS NULL OR (replay_expires_at IS NOT NULL AND replay_retain_until >= replay_expires_at))",
      "CREATE INDEX replay_retention_idx ON idempotency_records(replay_retain_until) WHERE replay_retain_until IS NOT NULL",
      "CREATE INDEX replay_expiry_idx ON idempotency_records(replay_expires_at) WHERE replay_expires_at IS NOT NULL",
    ],
  };
}

export const replayCutoverMigration: MigrationDefinition = {
  version: 88,
  name: "0088_replay_cutover",
  statements: [
    "ALTER TABLE replay_policy ADD COLUMN enforce_legacy INTEGER NOT NULL DEFAULT 0 CHECK(enforce_legacy IN (0,1))",
    // Form receipts use a server-assembled token:user:key identity. Keep them independent.
    "UPDATE idempotency_records SET operation='task.create.form' WHERE operation='task.create' AND substr(idempotency_key,1,4)='req_' AND substr(idempotency_key,31,5)=':usr_' AND substr(idempotency_key,62,1)=':'",
  ],
};

export const dedicatedReplayMigration: MigrationDefinition = {
  version: 89,
  name: "0089_dedicated_replay",
  statements: [
    "ALTER TABLE replay_policy ADD COLUMN integration_cutover TEXT",
    "ALTER TABLE replay_policy ADD COLUMN worker_cutover TEXT",
    // v88 databases finalized after restore must not reopen legacy access on upgrade.
    "UPDATE replay_policy SET integration_cutover='1970-01-01T00:00:00.000Z', worker_cutover='1970-01-01T00:00:00.000Z' WHERE enforce_legacy=1 AND legacy_cutover IS NULL",
    ...["business_app_requests", "worker_operations"].flatMap(table => [
      `ALTER TABLE ${table} ADD COLUMN replay_format TEXT NOT NULL DEFAULT 'unknown' CHECK(replay_format IN ('unknown','legacy','p1'))`,
      `ALTER TABLE ${table} ADD COLUMN accepted_at TEXT`,
    ]),
    `CREATE TABLE legacy_replay_guards (
      service TEXT NOT NULL CHECK(service IN ('integration','worker')),
      principal TEXT NOT NULL, operation TEXT NOT NULL, key_digest TEXT NOT NULL, retire_at TEXT NOT NULL,
      PRIMARY KEY(service, principal, operation, key_digest))`,
    "CREATE INDEX legacy_replay_retirement ON legacy_replay_guards(retire_at)",
  ],
};

export async function rotateReplayGeneration(tx: Tx, driver: DbDriverKind) {
  await tx.deleteFrom("legacy_replay_guards").execute();
  await tx.updateTable("replay_policy").set({
    integration_cutover: epoch, worker_cutover: epoch,
    generation: sql.raw<string>(generationSql(driver)),
    started_at: sql.raw<string>(clock(driver)),
    legacy_cutover: null, enforce_legacy: 1, last_collection: null,
  }).where("singleton", "=", 1).returning("singleton").executeTakeFirstOrThrow();
}

async function policyRow(tx: DbExecutor, driver: DbDriverKind, exclusive: boolean | "preview") {
  const query = tx.selectFrom("replay_policy").selectAll().where("singleton", "=", 1);
  const locked = driver === "sqlite" || exclusive === "preview" ? query : exclusive ? query.forUpdate() : query.forShare();
  const row = await locked.executeTakeFirstOrThrow();
  const { time } = await tx.selectNoFrom(sql.raw<string>(clock(driver)).as("time")).executeTakeFirstOrThrow();
  return { row, time };
}

function dedicatedTime(value: string | null | undefined) {
  if (value == null) return null;
  const ms = Date.parse(value);
  if (value.length !== 24 || !Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new Error("Invalid dedicated replay policy");
  return ms;
}

export async function readReplayWindow(tx: DbExecutor, driver: DbDriverKind, mode?: "preview"): Promise<ReplayWindow & { enforceLegacy: boolean }> {
  const { row, time } = await policyRow(tx, driver, mode ?? false);
  return {
    integrationCutoverMs: dedicatedTime(row.integration_cutover),
    workerCutoverMs: dedicatedTime(row.worker_cutover),
    enforceLegacy: row.enforce_legacy === 1,
    generation: row.generation, generationStartMs: Date.parse(row.started_at),
    legacyCutoverMs: row.legacy_cutover === null ? null : Date.parse(row.legacy_cutover),
    dbNowMs: Date.parse(time), collectedThroughMs: Date.parse(row.collected_through),
  };
}

// Only final receipts with explicit deadlines participate. Legacy and in-flight
// records have NULL deadlines. Never infer a deadline from the old key text.
export async function collectReplayReceipts(tx: DbExecutor, driver: DbDriverKind) {
  const { row, time } = await policyRow(tx, driver, true);
  const now = Date.parse(time);
  if (!Number.isFinite(now) || now > Date.now() + REPLAY_CLOCK_SKEW_MS) {
    throw new Error("Replay collection stopped: database clock ahead");
  }
  if (time < row.collected_through ||
      (row.last_collection && now - Date.parse(row.last_collection) < hour)) return;
  const key = sql`(actor_user_id,operation,idempotency_key)`;
  const removed = await sql`DELETE FROM idempotency_records WHERE ${key} IN (
    SELECT actor_user_id,operation,idempotency_key FROM idempotency_records
    WHERE replay_retain_until <= ${time} ORDER BY replay_retain_until LIMIT ${batch}
  ) AND replay_retain_until <= ${time}`.execute(tx);
  const redacted = await sql`UPDATE idempotency_records SET response_json='{}',
    request_fingerprint='purged', target_id='purged', project_id=NULL
    WHERE ${key} IN (
      SELECT actor_user_id,operation,idempotency_key FROM idempotency_records
      WHERE replay_expires_at <= ${time} AND replay_retain_until > ${time}
        AND (target_id <> 'purged' OR request_fingerprint <> 'purged' OR response_json <> '{}') ORDER BY replay_expires_at LIMIT ${batch}
    ) AND replay_expires_at <= ${time} AND replay_retain_until > ${time}`.execute(tx);
  // Retire the lookup key only. An active delegation can outlive its receipt.
  const retired = await sql`UPDATE approval_delegations SET request_key=${"\u0001retired:"} || id
    WHERE id IN (SELECT id FROM approval_delegations
      WHERE (request_key LIKE ${"\u0001p1:%"} AND substr(request_key,5,13) <= ${String(now)})
        OR (request_key LIKE ${"\u0001l1:%"} AND ${row.legacy_cutover ?? epoch} <= ${time}
          AND created_at <= ${new Date(now - REPLAY_WINDOW_MS).toISOString()})
      ORDER BY request_key LIMIT ${batch})`.execute(tx);
  // Collect idle integrations too, without requiring another authenticated request.
  const integrations = await sql`DELETE FROM business_app_requests
    WHERE (app_id, operation, key_digest) IN (
      SELECT app_id, operation, key_digest FROM business_app_requests
      WHERE expires_at <= ${time} ORDER BY expires_at LIMIT ${batch}
    ) AND expires_at <= ${time}`.execute(tx);
  const guards = await sql`DELETE FROM legacy_replay_guards
    WHERE (service, principal, operation, key_digest) IN (
      SELECT service, principal, operation, key_digest FROM legacy_replay_guards
      WHERE retire_at <= ${time} ORDER BY retire_at LIMIT ${batch}
    ) AND retire_at <= ${time}`.execute(tx);
  const deleted = Number(removed.numAffectedRows) + Number(integrations.numAffectedRows) + Number(guards.numAffectedRows);
  const scrubbed = Number(redacted.numAffectedRows);
  // A full batch may have a backlog. Continue at the next worker tick.
  await tx.updateTable("replay_policy").set({
    collected_through: time,
    last_collection: deleted >= batch || scrubbed >= batch || Number(retired.numAffectedRows) >= batch ? null : time,
  }).where("singleton", "=", 1).execute();
  return { deleted, scrubbed };
}

// Count only work that still needs collection, not tombstones kept until cutover.
export async function replayBacklog(db: DbExecutor, driver: DbDriverKind) {
  const { time } = await db
    .selectNoFrom(sql.raw<string>(clock(driver)).as("time"))
    .executeTakeFirstOrThrow();
  const { count, oldest } = (await sql<{ count: string | number; oldest: string | null }>`
    SELECT count(*) AS count, min(deadline) AS oldest FROM (
      SELECT replay_retain_until AS deadline FROM idempotency_records
        WHERE replay_retain_until <= ${time}
      UNION ALL
      SELECT replay_expires_at AS deadline FROM idempotency_records
        WHERE replay_expires_at <= ${time} AND replay_retain_until > ${time}
          AND (target_id <> 'purged' OR request_fingerprint <> 'purged' OR response_json <> '{}')
      UNION ALL
      SELECT expires_at AS deadline FROM business_app_requests WHERE expires_at <= ${time}
      UNION ALL
      SELECT retire_at AS deadline FROM legacy_replay_guards WHERE retire_at <= ${time}
    ) pending`.execute(db)).rows[0]!;
  return { count: Number(count), oldest };
}

// Shared receipts and the two dedicated reservation/delegation paths.
const operations = new Set(["task.create.form", "task.create", "note.create", "project.section.create",
  "task.comment.create", "task.approval.request", "task_template.apply", "attachment.upload", "approval.delegate",
  "attachment.delete", "attachment.restore", "note.update", "note.delete", "note.restore",
  "task.bulk_edit", "project.view_tab.create", "project.message.convert",
  "task.dependency.create", "task.dependency.delete"]);

function managed(operation: string) {
  return operations.has(operation) || operation.startsWith("due-change.request:") ||
    operation.startsWith("change-set.request:");
}

async function storedKey(key: string, prefix: string) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return "\u0001" + prefix + ":" +
    Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function timeKey(operation: string, key: string) {
  return operation === "task.create.form" && key.startsWith("p1.") && /:[a-f0-9]{32}$/.test(key)
    ? key.slice(0, -33) : key;
}

export async function prepareReplayKey(
  tx: DbExecutor, driver: DbDriverKind, operation: string, key: string, supported = true,
) {
  if (!supported || !managed(operation)) return { key };
  const policy = await readReplayWindow(tx, driver);
  if (!/^p1\./i.test(key)) {
    if (!policy.enforceLegacy) return { key };
    return { key: await storedKey(key, "l1"), legacy: policy };
  }
  const decision = checkTime(policy, timeKey(operation, key));
  const prefix = operation === "approval.delegate" ? "p1:" + decision.expiresAtMs : "p1";
  return { key: await storedKey(key, prefix), window: decision, timeKey: timeKey(operation, key) };
}

export function checkTime(window: ReplayWindow, key: string, created?: string) {
  const decision = evaluateReplayWindow(key, window, created === undefined ? null :
    { createdAtMs: Date.parse(created), invalidated: false });
  if (decision.action === "reject") throw new ReplayRejected(decision.code);
  return decision;
}

export async function validateReplayTime(tx: DbExecutor, driver: DbDriverKind, key: string, created?: string) {
  return checkTime(await readReplayWindow(tx, driver), key, created);
}

// Run once before serving writes. The policy lock serializes startup and receipt
// creation. Never shorten a published window or revive a restored generation.
export async function scheduleReplayCutover(tx: Tx, driver: DbDriverKind, iso: string) {
  const cutoff = Date.parse(iso);
  if (iso.length !== 24 || !Number.isFinite(cutoff) || new Date(cutoff).toISOString() !== iso) {
    throw new Error("Expected a UTC replay cutover including milliseconds");
  }
  const { row, time } = await policyRow(tx, driver, true);
  if (row.enforce_legacy) {
    if (row.legacy_cutover === null || row.legacy_cutover === iso) return;
    throw new Error("Replay cutover already scheduled");
  }
  if (cutoff < Math.max(Date.parse(time), Date.parse(row.collected_through)) + REPLAY_WINDOW_MS) {
    throw new Error("Replay cutover needs at least 30 days of notice");
  }
  if (await tx.selectFrom("attachments").select("id").where("upload_status", "!=", "ready")
      .where("idempotency_key", "is not", null).executeTakeFirst()) {
    throw new Error("Settle pending uploads before replay migration");
  }
  const deadline = (key: string, created: string) => {
    if (/^p1\./i.test(key)) throw new Error("Reserved replay prefix in legacy receipts");
    const start = Date.parse(created);
    if (!Number.isFinite(start) || start > Date.parse(time)) throw new Error("Unverified receipt timestamp");
    return { replay_expires_at: new Date(start + REPLAY_WINDOW_MS).toISOString(),
      replay_retain_until: new Date(Math.max(start + REPLAY_WINDOW_MS, cutoff)).toISOString() };
  };
  // Only unconverted rows are selected. A failed conversion rolls the whole transition back.
  for (;;) {
    const rows = await tx.selectFrom("idempotency_records")
      .select(["actor_user_id", "operation", "idempotency_key", "created_at"])
      .where("replay_expires_at", "is", null)
      .where(eb => eb.or([eb("operation", "in", [...operations]),
        eb("operation", "like", "due-change.request:%"), eb("operation", "like", "change-set.request:%")]))
      .limit(batch).execute();
    if (!rows.length) break;
    for (const r of rows) {
      const dates = deadline(r.idempotency_key, r.created_at);
      await tx.updateTable("idempotency_records").set({
        ...dates, idempotency_key: await storedKey(r.idempotency_key, "l1"),
        ...(dates.replay_expires_at <= time ? {
          request_fingerprint: "purged", target_id: "purged", project_id: null, response_json: "{}",
        } : {}),
      }).where("actor_user_id", "=", r.actor_user_id).where("operation", "=", r.operation)
        .where("idempotency_key", "=", r.idempotency_key).execute();
    }
  }
  await tx.updateTable("attachments").set({ idempotency_key: null, idempotency_actor_id: null })
    .where("upload_status", "=", "ready").where("idempotency_key", "is not", null).execute();
  for (;;) {
    const rows = await tx.selectFrom("approval_delegations").select(["id", "request_key", "created_at"])
      .where("request_key", "not like", "\u0001%").limit(batch).execute();
    if (!rows.length) break;
    for (const r of rows) {
      deadline(r.request_key, r.created_at);
      await tx.updateTable("approval_delegations").set({ request_key: await storedKey(r.request_key, "l1") })
        .where("id", "=", r.id).execute();
    }
  }
  await tx.updateTable("replay_policy").set({ legacy_cutover: iso, enforce_legacy: 1, last_collection: null })
    .where("singleton", "=", 1).execute();
}

type Service = "worker" | "integration";

// Keep the digest independently of the receipt's lifetime and assignment FK.
// Old digests do not identify the wire format. Protect unknown rows as well.
export async function scheduleDedicatedCutover(tx: Tx, driver: DbDriverKind, service: Service, iso: string) {
  const cutoff = Date.parse(iso);
  if (iso.length !== 24 || !Number.isFinite(cutoff) || new Date(cutoff).toISOString() !== iso)
    throw new Error("Expected a UTC replay cutover including milliseconds");
  const { row, time } = await policyRow(tx, driver, true);
  const previous = service === "worker" ? row.worker_cutover : row.integration_cutover;
  if (previous != null) {
    if (previous === epoch || previous === iso) return;
    throw new Error("Dedicated replay cutover already scheduled");
  }
  if (cutoff < Math.max(Date.parse(time), Date.parse(row.collected_through)) + REPLAY_WINDOW_MS)
    throw new Error("Dedicated replay cutover needs at least 30 days of notice");

  const source = service === "worker"
    ? sql`SELECT duty_id AS principal, '' AS operation, key_digest, expires_at FROM worker_operations WHERE replay_format <> 'p1'`
    : sql`SELECT app_id AS principal, operation, key_digest, expires_at FROM business_app_requests WHERE replay_format <> 'p1'`;
  // Validate each distinct expiry in bounded batches before changing policy.
  let after: string | undefined;
  for (;;) {
    const dates = await sql<{expires_at: string}>`SELECT DISTINCT expires_at FROM (${source}) r
      ${after === undefined ? sql`` : sql`WHERE expires_at > ${after}`}
      ORDER BY expires_at LIMIT ${batch}`.execute(tx);
    for (const { expires_at } of dates.rows) {
      const ms = Date.parse(expires_at);
      if (expires_at.length !== 24 || !Number.isFinite(ms) || new Date(ms).toISOString() !== expires_at || ms > cutoff)
        throw new Error("Invalid or outstanding dedicated receipt deadline");
      after = expires_at;
    }
    if (dates.rows.length < batch) break;
  }
  await sql`INSERT INTO legacy_replay_guards(service, principal, operation, key_digest, retire_at)
    SELECT ${service}, principal, operation, key_digest, ${iso} FROM (${source}) r`.execute(tx);
  if (service === "worker") {
    await tx.deleteFrom("worker_operations").where("expires_at", "<=", time).execute();
  } else {
    await tx.deleteFrom("business_app_requests").where("expires_at", "<=", time).execute();
  }
  await tx.updateTable("replay_policy").set({
    ...(service === "worker" ? { worker_cutover: iso } : { integration_cutover: iso }),
    last_collection: null,
  }).where("singleton", "=", 1).execute();
}

export async function hasLegacyGuard(db: DbExecutor, service: Service, principal: string,
  operation: string, digest: string) {
  return !!await db.selectFrom("legacy_replay_guards").select("service")
    .where("service", "=", service).where("principal", "=", principal)
    .where("operation", "=", operation).where("key_digest", "=", digest).executeTakeFirst();
}
