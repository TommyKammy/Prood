import { sql, type Transaction } from "kysely";
import type { DbDriverKind } from "@prood/contracts";
import { REPLAY_CLOCK_SKEW_MS, type ReplayWindow } from "@prood/domain";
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

export async function rotateReplayGeneration(tx: Tx, driver: DbDriverKind) {
  await tx.updateTable("replay_policy").set({
    generation: sql.raw<string>(generationSql(driver)),
    started_at: sql.raw<string>(clock(driver)),
    legacy_cutover: null, last_collection: null,
  }).where("singleton", "=", 1).returning("singleton").executeTakeFirstOrThrow();
}

async function policyRow(tx: DbExecutor, driver: DbDriverKind, exclusive: boolean) {
  const query = tx.selectFrom("replay_policy").selectAll().where("singleton", "=", 1);
  const locked = driver === "sqlite" ? query : exclusive ? query.forUpdate() : query.forShare();
  const row = await locked.executeTakeFirstOrThrow();
  const { time } = await tx.selectNoFrom(sql.raw<string>(clock(driver)).as("time")).executeTakeFirstOrThrow();
  return { row, time };
}

export async function readReplayWindow(tx: DbExecutor, driver: DbDriverKind): Promise<ReplayWindow> {
  const { row, time } = await policyRow(tx, driver, false);
  return {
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
  const deleted = Number(removed.numAffectedRows);
  const scrubbed = Number(redacted.numAffectedRows);
  // A full batch may have a backlog. Continue at the next worker tick.
  await tx.updateTable("replay_policy").set({
    collected_through: time,
    last_collection: deleted >= batch || scrubbed >= batch ? null : time,
  }).where("singleton", "=", 1).execute();
  return { deleted, scrubbed };
}

// Count only work that still needs collection, not tombstones kept until cutover.
export async function replayBacklog(db: DbExecutor, driver: DbDriverKind) {
  const clockSql = sql.raw<string>(clock(driver));
  const { count, oldest } = (await sql<{ count: string | number; oldest: string | null }>`
    SELECT count(*) AS count, min(deadline) AS oldest FROM (
      SELECT replay_retain_until AS deadline FROM idempotency_records
        WHERE replay_retain_until <= ${clockSql}
      UNION ALL
      SELECT replay_expires_at AS deadline FROM idempotency_records
        WHERE replay_expires_at <= ${clockSql} AND replay_retain_until > ${clockSql}
          AND (target_id <> 'purged' OR request_fingerprint <> 'purged' OR response_json <> '{}')
    ) pending`.execute(db)).rows[0]!;
  return { count: Number(count), oldest };
}
