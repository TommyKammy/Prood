import { AsyncLocalStorage } from "node:async_hooks";
import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql } from "kysely";
import type { TransactionRepositories, UnitOfWork } from "@prood/application";
import {
  assertSafeMigrationDefinition,
  readCompletionPreflight,
  readPurgePreflight,
  readStatusFieldPreflight,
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
import { mapSqliteError } from "./errors.js";
import { SQLITE_MIGRATIONS } from "./migrations.js";

export interface SqliteDatabaseOptions {
  filePath: string;
  busyTimeoutMs?: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
  migrations?: readonly MigrationDefinition[];
}

// The usual SQLite factory changes journal mode and may create a missing file.
export async function readSqliteCompletionPreflight(filePath: string, details: boolean) {
  const database = new Database(filePath, { readonly: true, fileMustExist: true });
  const kysely = new Kysely<ProodDatabase>({ dialect: new SqliteDialect({ database }) });
  try {
    return await readCompletionPreflight({ driver: "sqlite", kysely }, details);
  } finally {
    await kysely.destroy();
  }
}

export async function readSqlitePurgePreflight(filePath: string) {
  const database = new Database(filePath, { readonly: true, fileMustExist: true });
  const kysely = new Kysely<ProodDatabase>({ dialect: new SqliteDialect({ database }) });
  try {
    return await readPurgePreflight({ driver: "sqlite", kysely });
  } finally {
    await kysely.destroy();
  }
}

export async function readSqliteStatusFieldPreflight(filePath: string) {
  const database = new Database(filePath, { readonly: true, fileMustExist: true });
  const kysely = new Kysely<ProodDatabase>({ dialect: new SqliteDialect({ database }) });
  try {
    return await readStatusFieldPreflight({ driver: "sqlite", kysely });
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

/**
 * Opens a SQLite connection with per-connection PRAGMAs required by Prood:
 * bounded busy timeout first, then foreign key enforcement and WAL mode.
 */
export function openSqliteConnection(
  filePath: string,
  busyTimeoutMs = 5000,
): Database.Database {
  const safeTimeout = assertValidNonNegativeNumber("busyTimeoutMs", busyTimeoutMs);
  const db = new Database(filePath);
  const sleepSync = new Int32Array(new SharedArrayBuffer(4));
  try {
    db.pragma(`busy_timeout = ${safeTimeout}`);
    db.pragma("foreign_keys = ON");

    const deadlineMs = Date.now() + Math.max(250, safeTimeout);
    let delayMs = 10;
    while (true) {
      try {
        const mode = String(
          db.pragma("journal_mode", { simple: true }) ?? "",
        ).toLowerCase();
        if (mode !== "wal") {
          db.pragma("journal_mode = WAL");
        }
        break;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (
          (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") &&
          Date.now() < deadlineMs
        ) {
          Atomics.wait(sleepSync, 0, 0, delayMs);
          delayMs = Math.min(100, delayMs * 2);
          continue;
        }
        throw error;
      }
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Preserve initial PRAGMA error
    }
    throw error;
  }
}

/**
 * Creates a Kysely-backed SQLite DatabaseClient with `BEGIN IMMEDIATE`
 * transaction isolation, bounded transient conflict retry, and migration tracking.
 */
export function createSqliteDatabase(
  options: SqliteDatabaseOptions,
): KyselyBackedDatabaseClient {
  const busyTimeoutMs = assertValidNonNegativeNumber(
    "busyTimeoutMs",
    options.busyTimeoutMs ?? 5000,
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

  const nativeDb = openSqliteConnection(options.filePath, busyTimeoutMs);
  const db = new Kysely<ProodDatabase>({
    dialect: new SqliteDialect({ database: nativeDb }),
  });

  // Dedicated WAL reader used by SSE polling. A separate connection keeps
  // `BEGIN IMMEDIATE` writers (and their fsync/lock latency) off the read path.
  // `:memory:` databases cannot be shared across connections, so they fall back
  // to the writer connection without `query_only` (still without BEGIN IMMEDIATE).
  const isInMemory = options.filePath === ":memory:";
  const readNativeDb = isInMemory
    ? nativeDb
    : openSqliteConnection(options.filePath, busyTimeoutMs);
  if (readNativeDb !== nativeDb) {
    readNativeDb.pragma("query_only = ON");
  }
  const readDb =
    readNativeDb === nativeDb
      ? db
      : new Kysely<ProodDatabase>({
          dialect: new SqliteDialect({ database: readNativeDb }),
        });
  const txStorage = new AsyncLocalStorage<boolean>();
  let closePromise: Promise<void> | null = null;

  function isSqliteDriverError(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "string" && code.startsWith("SQLITE_");
  }

  async function runImmediateTx<T>(
    conn: Kysely<ProodDatabase>,
    fn: (txConn: Kysely<ProodDatabase>, assertActive: () => void) => Promise<T>,
  ): Promise<T> {
    let inTx = false;
    let txActive = true;
    const assertActive = (): void => {
      if (!txActive) {
        throw new PersistenceError("Transaction is already finished", {
          code: "UNKNOWN_DB_ERROR",
          driver: "sqlite",
          retryable: false,
        });
      }
    };

    try {
      try {
        await sql`BEGIN IMMEDIATE`.execute(conn);
        inTx = true;
      } catch (error) {
        mapSqliteError(error);
      }

      const result = await fn(conn, assertActive);
      txActive = false;

      try {
        await sql`COMMIT`.execute(conn);
        inTx = false;
      } catch (error) {
        mapSqliteError(error);
      }
      return result;
    } catch (error) {
      txActive = false;
      if (inTx) {
        try {
          await sql`ROLLBACK`.execute(conn);
        } catch {
          // Preserve original error if rollback also fails
        }
      }
      throw error;
    }
  }

  async function runDeferredReadTx<T>(
    conn: Kysely<ProodDatabase>,
    fn: (txConn: Kysely<ProodDatabase>, assertActive: () => void) => Promise<T>,
  ): Promise<T> {
    let inTx = false;
    let txActive = true;
    const assertActive = (): void => {
      if (!txActive) {
        throw new PersistenceError("Transaction is already finished", {
          code: "UNKNOWN_DB_ERROR",
          driver: "sqlite",
          retryable: false,
        });
      }
    };

    try {
      try {
        await sql`BEGIN DEFERRED`.execute(conn);
        inTx = true;
      } catch (error) {
        mapSqliteError(error);
      }

      const result = await fn(conn, assertActive);
      txActive = false;

      try {
        await sql`COMMIT`.execute(conn);
        inTx = false;
      } catch (error) {
        mapSqliteError(error);
      }
      return result;
    } catch (error) {
      txActive = false;
      if (inTx) {
        try {
          await sql`ROLLBACK`.execute(conn);
        } catch {
          // Preserve original error if rollback also fails
        }
      }
      throw error;
    }
  }

  const schemaCapabilities: KyselySchemaCapabilities = {};

  const uow: UnitOfWork = {
    async run<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T> {
      if (txStorage.getStore() === true) {
        throw new PersistenceError("Reentrant UnitOfWork.run() is not supported", {
          code: "UNKNOWN_DB_ERROR",
          driver: "sqlite",
          retryable: false,
        });
      }

      return executeWithTransientRetry(retryPolicy, async () => {
        let hasBusinessError = false;
        let businessError: unknown;
        try {
          return await db.connection().execute(async (conn) =>
            runImmediateTx(conn, async (txConn, assertActive) =>
              txStorage.run(true, async () => {
                try {
                  return await fn(
                    createKyselyRepositories(
                      txConn,
                      mapSqliteError,
                      assertActive,
                      "sqlite",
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
              }),
            ),
          );
        } catch (error) {
          if ((hasBusinessError && error === businessError) || isPersistenceError(error)) {
            throw error;
          }
          return mapSqliteError(error);
        }
      });
    },

    async runReadOnly<T>(
      fn: (repos: TransactionRepositories) => Promise<T>,
    ): Promise<T> {
      if (txStorage.getStore() === true) {
        throw new PersistenceError("Reentrant UnitOfWork.runReadOnly() is not supported", {
          code: "UNKNOWN_DB_ERROR",
          driver: "sqlite",
          retryable: false,
        });
      }
      let hasBusinessError = false;
      let businessError: unknown;
      try {
        // A DEFERRED read transaction on the dedicated query_only WAL reader
        // pins a single snapshot across all queries without acquiring the
        // writer lock.
        return await readDb.connection().execute(async (conn) =>
          runDeferredReadTx(conn, async (txConn, assertActive) =>
            txStorage.run(true, async () => {
              try {
                return await fn(
                  createKyselyRepositories(
                    txConn,
                    mapSqliteError,
                    assertActive,
                    "sqlite",
                    schemaCapabilities,
                  ),
                );
              } catch (error) {
                if (!isPersistenceError(error) && !isSqliteDriverError(error)) {
                  hasBusinessError = true;
                  businessError = error;
                }
                throw error;
              }
            }),
          ),
        );
      } catch (error) {
        if (
          (hasBusinessError && error === businessError) ||
          isPersistenceError(error) ||
          !isSqliteDriverError(error)
        ) {
          throw error;
        }
        return mapSqliteError(error);
      }
    },
  };

  async function ensureMigrationTable(conn: Kysely<ProodDatabase>): Promise<void> {
    try {
      await sql`
        CREATE TABLE IF NOT EXISTS prood_schema_migrations (
          version INTEGER NOT NULL PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TEXT NOT NULL
        )
      `.execute(conn);
    } catch (error) {
      mapSqliteError(error);
    }
  }

  async function readAppliedVersions(
    conn: Kysely<ProodDatabase>,
  ): Promise<number[]> {
    try {
      const rows = await conn
        .selectFrom("prood_schema_migrations")
        .select("version")
        .orderBy("version", "asc")
        .execute();
      return rows.map((row) => Number(row.version));
    } catch (error) {
      mapSqliteError(error);
    }
  }

  return {
    driver: "sqlite",
    kysely: db,
    async runWorkerTransaction(fn) {
      if (txStorage.getStore()) throw new Error("Nested worker transaction");
      return executeWithTransientRetry(retryPolicy, async () => {
        try {
          return await db.connection().execute(conn =>
            runImmediateTx(conn, tx => txStorage.run(true, () => fn(tx))),
          );
        } catch (error) {
          if (isSqliteDriverError(error)) mapSqliteError(error);
          throw error;
        }
      });
    },
    uow,

    async ping(): Promise<{ ok: true }> {
      try {
        const res = await sql<{ ok: number }>`SELECT 1 AS ok`.execute(db);
        if (Number(res.rows[0]?.ok) !== 1) {
          throw new Error("SQLite health ping failed");
        }
        return { ok: true };
      } catch (error) {
        if (isPersistenceError(error)) {
          throw error;
        }
        mapSqliteError(error);
      }
    },

    async migrate(runOptions?: MigrationRunOptions): Promise<MigrationRunResult> {
      const targetVersion = runOptions?.targetVersion;
      const allMigrations = [...(options.migrations ?? SQLITE_MIGRATIONS)]
        .filter((m) => targetVersion === undefined || m.version <= targetVersion)
        .sort((a, b) => a.version - b.version);

      for (const migration of allMigrations) {
        assertSafeMigrationDefinition(migration, "sqlite");
      }

      // Partition into contiguous normal batches and isolated FK-off migrations.
      // SQLite ignores `PRAGMA foreign_keys = OFF` inside transactions, so any
      // child-table rebuild migration must toggle the PRAGMA outside BEGIN IMMEDIATE.
      type MigrationBatch =
        | { disableForeignKeys: false; migrations: MigrationDefinition[] }
        | { disableForeignKeys: true; migration: MigrationDefinition };

      const batches: MigrationBatch[] = [];
      for (const migration of allMigrations) {
        if (migration.disableForeignKeys) {
          batches.push({ disableForeignKeys: true, migration });
          continue;
        }
        const prev = batches[batches.length - 1];
        if (prev && !prev.disableForeignKeys) {
          prev.migrations.push(migration);
        } else {
          batches.push({ disableForeignKeys: false, migrations: [migration] });
        }
      }

      const newlyApplied: number[] = [];

      if (batches.length === 0) {
        await executeWithTransientRetry(retryPolicy, async () => {
          await db.connection().execute((conn) =>
            runImmediateTx(conn, async (txConn) => {
              await ensureMigrationTable(txConn);
            }),
          );
        });
      }

      for (const batch of batches) {
        const appliedInBatch = await executeWithTransientRetry(
          retryPolicy,
          async () => {
            try {
              return await db.connection().execute(async (conn) => {
                if (batch.disableForeignKeys) {
                  const migration = batch.migration;
                  // Fast-path check: avoid toggling foreign_keys OFF on steady-state
                  // startups when this migration is already recorded. We still re-read
                  // inside BEGIN IMMEDIATE below to serialize concurrent migrators.
                  const tableCheck = await sql<{ name: string }>`
                    SELECT name FROM sqlite_master
                    WHERE type = 'table' AND name = 'prood_schema_migrations'
                  `.execute(conn);
                  if (tableCheck.rows.length > 0) {
                    const alreadyApplied = await readAppliedVersions(conn);
                    if (alreadyApplied.includes(migration.version)) {
                      return [] as number[];
                    }
                  }

                  await sql.raw("PRAGMA foreign_keys = OFF").execute(conn);
                  try {
                    return await runImmediateTx(conn, async (txConn) => {
                      await ensureMigrationTable(txConn);
                      const appliedSet = new Set(await readAppliedVersions(txConn));
                      if (appliedSet.has(migration.version)) {
                        return [] as number[];
                      }

                      try {
                        for (const statement of migration.statements) {
                          await sql.raw(statement).execute(txConn);
                        }
                        if (migration.up) {
                          await migration.up({
                            db: createGuardedMigrationDb(txConn, migration, "sqlite"),
                            driver: "sqlite",
                          });
                        }
                        const fkCheck = await sql
                          .raw("PRAGMA foreign_key_check")
                          .execute(txConn);
                        if (fkCheck.rows.length > 0) {
                          throw new PersistenceError(
                            `SQLite foreign_key_check failed after migration v${migration.version} (${migration.name}): ${fkCheck.rows.length} violation(s)`,
                            {
                              code: "FOREIGN_KEY_VIOLATION",
                              driver: "sqlite",
                              retryable: false,
                            },
                          );
                        }
                        await txConn
                          .insertInto("prood_schema_migrations")
                          .values({
                            version: migration.version,
                            name: migration.name,
                            applied_at: new Date().toISOString(),
                          })
                          .execute();
                      } catch (error) {
                        if (isPersistenceError(error)) {
                          throw error;
                        }
                        mapSqliteError(error);
                      }
                      return [migration.version];
                    });
                  } finally {
                    await sql.raw("PRAGMA foreign_keys = ON").execute(conn);
                  }
                }

                return await runImmediateTx(conn, async (txConn) => {
                  await ensureMigrationTable(txConn);
                  const appliedSet = new Set(await readAppliedVersions(txConn));
                  const appliedHere: number[] = [];

                  for (const migration of batch.migrations) {
                    if (appliedSet.has(migration.version)) {
                      continue;
                    }
                    try {
                      for (const statement of migration.statements) {
                        await sql.raw(statement).execute(txConn);
                      }
                      if (migration.up) {
                        await migration.up({
                          db: createGuardedMigrationDb(txConn, migration, "sqlite"),
                          driver: "sqlite",
                        });
                      }
                      await txConn
                        .insertInto("prood_schema_migrations")
                        .values({
                          version: migration.version,
                          name: migration.name,
                          applied_at: new Date().toISOString(),
                        })
                        .execute();
                    } catch (error) {
                      if (isPersistenceError(error)) {
                        throw error;
                      }
                      mapSqliteError(error);
                    }
                    appliedSet.add(migration.version);
                    appliedHere.push(migration.version);
                  }
                  return appliedHere;
                });
              });
            } catch (error) {
              if (isPersistenceError(error)) {
                throw error;
              }
              mapSqliteError(error);
            }
          },
        );
        newlyApplied.push(...appliedInBatch);
      }

      const finalVersions = await executeWithTransientRetry(retryPolicy, () =>
        db.connection().execute((conn) => readAppliedVersions(conn)),
      );
      const currentVersion =
        finalVersions.length > 0 ? finalVersions[finalVersions.length - 1]! : 0;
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
    },

    async getAppliedMigrationVersions(): Promise<number[]> {
      try {
        return await db.connection().execute(async (conn) => {
          const tableCheck = await sql<{ name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name = 'prood_schema_migrations'
          `.execute(conn);
          if (tableCheck.rows.length === 0) {
            return [];
          }
          return readAppliedVersions(conn);
        });
      } catch (error) {
        if (isPersistenceError(error)) {
          throw error;
        }
        mapSqliteError(error);
      }
    },

    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          if (readDb !== db) {
            await readDb.destroy();
          }
          if (readNativeDb !== nativeDb && readNativeDb.open) {
            readNativeDb.close();
          }
          await db.destroy();
          if (nativeDb.open) {
            nativeDb.close();
          }
        })();
      }
      return closePromise;
    },
  };
}
