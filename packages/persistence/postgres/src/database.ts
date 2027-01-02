import { AsyncLocalStorage } from "node:async_hooks";
import { Pool } from "pg";
import { Kysely, PostgresDialect, sql } from "kysely";
import type { TransactionRepositories, UnitOfWork } from "@prood/application";
import {
  assertSafeMigrationDefinition,
  readCompletionPreflight,
  readPurgePreflight,
  createGuardedMigrationDb,
  createKyselyRepositories,
  executeWithTransientRetry,
  isPersistenceError,
  PersistenceError,
  type KyselyBackedDatabaseClient,
  type KyselySchemaCapabilities,
  type MigrationDefinition,
  type MigrationRunOptions,
  type MigrationRunResult,
  type ProodDatabase,
} from "@prood/persistence-common";
import { isPostgresConflictCode, mapPostgresError } from "./errors.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";

export interface PostgresDatabaseOptions {
  connectionString: string;
  schema?: string;
  maxPoolSize?: number;
  readMaxPoolSize?: number;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
  onPoolError?: (error: Error) => void;
  migrations?: readonly MigrationDefinition[];
}

const VALID_PG_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export async function readPostgresCompletionPreflight(
  connectionString: string, schema: string | undefined, details: boolean,
) {
  if (schema && (!VALID_PG_IDENTIFIER.test(schema) || schema.length > 63)) {
    throw new Error("Invalid PROOD_PG_SCHEMA");
  }
  const kysely = new Kysely<ProodDatabase>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString, max: 1 }) }),
  });
  try {
    return await readCompletionPreflight({ driver: "postgres", kysely }, details, schema);
  } finally {
    await kysely.destroy();
  }
}

export async function readPostgresPurgePreflight(
  connectionString: string, schema: string | undefined,
) {
  if (schema && (!VALID_PG_IDENTIFIER.test(schema) || schema.length > 63)) {
    throw new Error("Invalid PROOD_PG_SCHEMA");
  }
  const kysely = new Kysely<ProodDatabase>({
    dialect: new PostgresDialect({ pool: new Pool({ connectionString, max: 1 }) }),
  });
  try {
    return await readPurgePreflight({ driver: "postgres", kysely }, schema);
  } finally {
    await kysely.destroy();
  }
}

function assertValidNonNegativeNumber(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${name}: ${value}`);
  }
  return Math.trunc(value);
}

function joinSqlStatements(statements: readonly string[]): string {
  return statements
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0)
    .map((statement) => (statement.endsWith(";") ? statement : `${statement}\n;`))
    .join("\n");
}

function attachPoolErrorHandler(
  pool: Pool,
  onPoolError?: (error: Error) => void,
): void {
  pool.on("error", (error) => {
    if (onPoolError) {
      onPoolError(error);
      return;
    }
    console.error("[prood:postgres] idle pool client error:", error);
  });
}

export async function createPostgresSchema(
  connectionString: string,
  schema: string,
): Promise<void> {
  if (!VALID_PG_IDENTIFIER.test(schema)) {
    throw new RangeError(`Invalid PostgreSQL schema identifier: ${schema}`);
  }
  const pool = new Pool({ connectionString });
  attachPoolErrorHandler(pool);
  try {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  } finally {
    await pool.end();
  }
}

export async function dropPostgresSchema(
  connectionString: string,
  schema: string,
): Promise<void> {
  if (!VALID_PG_IDENTIFIER.test(schema)) {
    throw new RangeError(`Invalid PostgreSQL schema identifier: ${schema}`);
  }
  const pool = new Pool({ connectionString });
  attachPoolErrorHandler(pool);
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await pool.end();
  }
}

/**
 * Creates a Kysely-backed PostgreSQL DatabaseClient with per-transaction
 * lock/statement timeouts, bounded transient conflict retry, pool error handling,
 * and advisory-locked migration tracking.
 */
export function createPostgresDatabase(
  options: PostgresDatabaseOptions,
): KyselyBackedDatabaseClient {
  if (options.schema !== undefined && (!VALID_PG_IDENTIFIER.test(options.schema) || options.schema.length > 63)) {
    throw new RangeError(`Invalid PostgreSQL schema identifier: ${options.schema}`);
  }

  const lockTimeoutMs = assertValidNonNegativeNumber(
    "lockTimeoutMs",
    options.lockTimeoutMs ?? 5000,
  );
  const statementTimeoutMs = assertValidNonNegativeNumber(
    "statementTimeoutMs",
    options.statementTimeoutMs ?? 15000,
  );
  const retryPolicy = {
    maxRetryAttempts: assertValidNonNegativeNumber(
      "maxRetryAttempts",
      options.maxRetryAttempts ?? 3,
    ),
    retryBaseDelayMs: assertValidNonNegativeNumber(
      "retryBaseDelayMs",
      options.retryBaseDelayMs ?? 25,
    ),
  };

  const writeMaxPoolSize = options.maxPoolSize ?? 10;
  const readMaxPoolSize = options.readMaxPoolSize ?? Math.min(writeMaxPoolSize, 8);

  // pg gives URL "options" precedence over Pool.options. Preserve URL settings
  // (e.g. role) but apply Prood's schema last, matching the preflight search_path.
  // Otherwise v66 backfill and v67 migration can target a different database schema.
  let connectionString = options.connectionString;
  let urlOptions = "";
  if (connectionString.includes("?")) {
    const url = new URL(connectionString);
    if (url.searchParams.has("options")) {
      urlOptions = url.searchParams.get("options") ?? "";
      url.searchParams.delete("options");
      connectionString = url.href;
    }
  }
  const schemaOption =
    options.schema !== undefined ? `-c search_path=${options.schema}` : "";
  const writeSessionOptions = [
    urlOptions,
    schemaOption,
    `-c lock_timeout=${lockTimeoutMs}ms`,
    `-c statement_timeout=${statementTimeoutMs}ms`,
  ]
    .filter(Boolean)
    .join(" ");
  const readSessionOptions = [
    urlOptions,
    schemaOption,
    "-c default_transaction_read_only=on",
    `-c statement_timeout=${statementTimeoutMs}ms`,
  ]
    .filter(Boolean)
    .join(" ");

  const pool = new Pool({
    connectionString,
    max: writeMaxPoolSize,
    options: writeSessionOptions,
  });
  attachPoolErrorHandler(pool, options.onPoolError);

  // Separate read-only pool enforces READ ONLY and statement_timeout at session
  // startup so SSE fan-out reads avoid per-transaction SET round-trips and never
  // queue behind or starve write transactions on the primary pool.
  const readPool = new Pool({
    connectionString,
    max: readMaxPoolSize,
    options: readSessionOptions,
  });
  attachPoolErrorHandler(readPool, options.onPoolError);

  const db = new Kysely<ProodDatabase>({
    dialect: new PostgresDialect({ pool }),
  });
  const readDb = new Kysely<ProodDatabase>({
    dialect: new PostgresDialect({ pool: readPool }),
  });
  const txStorage = new AsyncLocalStorage<boolean>();
  const schemaCapabilities: KyselySchemaCapabilities = {};
  let closePromise: Promise<void> | null = null;

  const uow: UnitOfWork = {
    async run<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T> {
      if (txStorage.getStore() === true) {
        throw new PersistenceError("Reentrant UnitOfWork.run() is not supported", {
          code: "UNKNOWN_DB_ERROR",
          driver: "postgres",
          retryable: false,
        });
      }

      return executeWithTransientRetry(retryPolicy, async () => {
        let hasBusinessError = false;
        let businessError: unknown;
        try {
          return await db.transaction().execute(async (trx) => {
            return txStorage.run(true, async () => {
              try {
                return await fn(
                  createKyselyRepositories(
                    trx,
                    mapPostgresError,
                    undefined,
                    "postgres",
                    schemaCapabilities,
                  ),
                );
              } catch (error) {
                if (!isPersistenceError(error)) {
                  hasBusinessError = true;
                  businessError = error;
                }
                throw error;
              }
            });
          });
        } catch (error) {
          if ((hasBusinessError && error === businessError) || isPersistenceError(error)) {
            throw error;
          }
          return mapPostgresError(error);
        }
      });
    },

    async runReadOnly<T>(
      fn: (repos: TransactionRepositories) => Promise<T>,
    ): Promise<T> {
      if (txStorage.getStore() === true) {
        throw new PersistenceError("Reentrant UnitOfWork.runReadOnly() is not supported", {
          code: "UNKNOWN_DB_ERROR",
          driver: "postgres",
          retryable: false,
        });
      }

      return executeWithTransientRetry(retryPolicy, async () => {
        let hasBusinessError = false;
        let businessError: unknown;
        try {
          return await readDb.transaction().execute(async (trx) => {
            return txStorage.run(true, async () => {
              try {
                return await fn(
                  createKyselyRepositories(
                    trx,
                    mapPostgresError,
                    undefined,
                    "postgres",
                    schemaCapabilities,
                  ),
                );
              } catch (error) {
                if (!isPersistenceError(error)) {
                  hasBusinessError = true;
                  businessError = error;
                }
                throw error;
              }
            });
          });
        } catch (error) {
          if ((hasBusinessError && error === businessError) || isPersistenceError(error)) {
            throw error;
          }
          return mapPostgresError(error);
        }
      });
    },
  };

  async function ensureMigrationTable(executor: Kysely<ProodDatabase>): Promise<void> {
    try {
      await sql`
        CREATE TABLE IF NOT EXISTS prood_schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `.execute(executor);
    } catch (error) {
      mapPostgresError(error);
    }
  }

  async function readAppliedVersions(
    executor: Kysely<ProodDatabase> = db,
  ): Promise<number[]> {
    try {
      const rows = await executor
        .selectFrom("prood_schema_migrations")
        .select("version")
        .orderBy("version", "asc")
        .execute();
      return rows.map((row) => Number(row.version));
    } catch (error) {
      mapPostgresError(error);
    }
  }

  return {
    driver: "postgres",
    kysely: db,
    async runWorkerTransaction(fn, repeatableRead = false) {
      if (txStorage.getStore()) throw new Error("Nested worker transaction");
      return executeWithTransientRetry(retryPolicy, async () => {
        try {
          const transaction = db.transaction();
          const scoped = repeatableRead ? transaction.setIsolationLevel("repeatable read") : transaction;
          return await scoped.execute(tx => txStorage.run(true, () => fn(tx)));
        } catch (error) {
          if (isPostgresConflictCode((error as { code?: unknown })?.code))
            mapPostgresError(error);
          throw error;
        }
      });
    },
    uow,

    async ping(): Promise<{ ok: true }> {
      try {
        const res = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db);
        if (Number(res.rows[0]?.ok) !== 1) {
          throw new Error("PostgreSQL health ping failed");
        }
        return { ok: true };
      } catch (error) {
        if (isPersistenceError(error)) {
          throw error;
        }
        mapPostgresError(error);
      }
    },

    async migrate(runOptions?: MigrationRunOptions): Promise<MigrationRunResult> {
      const targetVersion = runOptions?.targetVersion;
      const migrationSource = options.migrations ?? POSTGRES_MIGRATIONS;
      for (const migration of migrationSource) {
        if (targetVersion === undefined || migration.version <= targetVersion) {
          assertSafeMigrationDefinition(migration, "postgres");
        }
      }

      return executeWithTransientRetry(retryPolicy, async () => {
        try {
          return await db.transaction().execute(async (trx) => {
            // Allow long backfills but bound lock waits, including migration serialization.
            // A lock timeout rolls back the transaction before the transient retry.
            await sql`
              SELECT
                set_config('lock_timeout', '5s', true),
                set_config('statement_timeout', '0', true)
            `.execute(trx);
            await sql`SELECT pg_advisory_xact_lock(hashtext('prood_migrations:' || current_schema())::bigint)`.execute(
              trx,
            );
            await ensureMigrationTable(trx);

            const appliedList = await readAppliedVersions(trx);
            const appliedSet = new Set(appliedList);

            const pending = migrationSource
              .filter(
                (m) =>
                  !appliedSet.has(m.version) &&
                  (targetVersion === undefined || m.version <= targetVersion),
              )
              .sort((a, b) => a.version - b.version);

            const newlyApplied: number[] = [];
            const flushPureBatch = async (
              batch: MigrationDefinition[],
            ): Promise<void> => {
              if (batch.length === 0) return;
              const combined = joinSqlStatements(batch.flatMap((m) => m.statements));
              if (combined.length > 0) {
                await sql.raw(combined).execute(trx);
              }
              const appliedAt = new Date().toISOString();
              await trx
                .insertInto("prood_schema_migrations")
                .values(
                  batch.map((m) => ({
                    version: m.version,
                    name: m.name,
                    applied_at: appliedAt,
                  })),
                )
                .execute();
              for (const m of batch) {
                newlyApplied.push(m.version);
              }
              batch.length = 0;
            };

            const pureBatch: MigrationDefinition[] = [];
            for (const migration of pending) {
              if (!migration.up) {
                pureBatch.push(migration);
                continue;
              }
              await flushPureBatch(pureBatch);
              const combined = joinSqlStatements(migration.statements);
              if (combined.length > 0) {
                await sql.raw(combined).execute(trx);
              }
              await migration.up({
                db: createGuardedMigrationDb(trx, migration, "postgres"),
                driver: "postgres",
              });
              await trx
                .insertInto("prood_schema_migrations")
                .values({
                  version: migration.version,
                  name: migration.name,
                  applied_at: new Date().toISOString(),
                })
                .execute();
              newlyApplied.push(migration.version);
            }
            await flushPureBatch(pureBatch);

            const finalVersions = await readAppliedVersions(trx);
            const currentVersion =
              finalVersions.length > 0
                ? finalVersions[finalVersions.length - 1]!
                : 0;
            if (currentVersion >= 36) {
              schemaCapabilities.hasProjectLifecycleColumns = true;
            }
            if (currentVersion >= 40) {
              schemaCapabilities.hasCustomFieldTables = true;
            }
            if (currentVersion >= 41) {
              schemaCapabilities.hasPortfolioTables = true;
            }
            schemaCapabilities.hasSidebarProjectOrder = currentVersion >= 45;
            schemaCapabilities.hasTaskTimelineIndex = currentVersion >= 57;
            schemaCapabilities.hasStatusFields = currentVersion >= 68;
            schemaCapabilities.hasTaskActivity = currentVersion >= 74;
            schemaCapabilities.hasDedicatedReplay = currentVersion >= 89;
            schemaCapabilities.hasReplayCutover = currentVersion >= 88;
            schemaCapabilities.hasRetentionGrace = currentVersion >= 90;
            schemaCapabilities.hasBusinessEvents = currentVersion >= 69;
            return {
              appliedVersions: newlyApplied,
              currentVersion,
            };
          });
        } catch (error) {
          if (isPersistenceError(error)) {
            throw error;
          }
          mapPostgresError(error);
        }
      });
    },

    async getAppliedMigrationVersions(): Promise<number[]> {
      try {
        const res = await sql<{ table_name: string | null }>`
          SELECT to_regclass('prood_schema_migrations') AS table_name
        `.execute(db);
        if (!res.rows[0]?.table_name) {
          return [];
        }
        return readAppliedVersions(db);
      } catch (error) {
        if (isPersistenceError(error)) {
          throw error;
        }
        mapPostgresError(error);
      }
    },

    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          await Promise.allSettled([readDb.destroy(), db.destroy()]);
          if (!readPool.ended) {
            await readPool.end().catch(() => undefined);
          }
          if (!pool.ended) {
            await pool.end();
          }
        })();
      }
      return closePromise;
    },
  };
}
