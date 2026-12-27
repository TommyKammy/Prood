import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { Clock } from "@prood/application";
import {
  decryptBackupBytes,
  encryptBackupBytes,
  isEncryptedBackupBytes,
  type BackupKeyMaterial,
} from "@prood/persistence-common";
import { openSqliteConnection } from "./database.js";

const SQLITE_HEADER_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

export interface SqliteBackupOptions {
  readonly sourcePath: string;
  readonly outputPath: string;
  readonly encryptionKey?: BackupKeyMaterial;
  readonly busyTimeoutMs?: number;
  readonly clock?: Clock;
  /** Optional deterministic epoch override for tests. */
  readonly nextEpoch?: string;
}

export interface SqliteBackupResult {
  readonly driver: "sqlite";
  readonly sourcePath: string;
  readonly outputPath: string;
  readonly encrypted: boolean;
  readonly previousEpoch: string | null;
  readonly rotatedEpoch: string | null;
  readonly schemaVersion: number | null;
  readonly byteLength: number;
}

export interface SqliteRestoreOptions {
  readonly inputPath: string;
  readonly targetPath: string;
  readonly decryptionKey?: BackupKeyMaterial;
  readonly overwrite?: boolean;
}

export interface SqliteRestoreResult {
  readonly driver: "sqlite";
  readonly inputPath: string;
  readonly targetPath: string;
  readonly encrypted: boolean;
  readonly schemaVersion: number | null;
  readonly epoch: string | null;
  readonly byteLength: number;
}

function escapeSqlStringLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new Error("Path must not contain NUL bytes");
  }
  return value.replaceAll("'", "''");
}

function safeUnlink(filePath: string | null): void {
  if (!filePath) {
    return;
  }
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup of temp/sidecar files.
  }
}

function canonicalPath(filePath: string): string {
  const resolved = resolve(filePath);
  if (existsSync(resolved)) {
    return realpathSync(resolved);
  }
  const parent = dirname(resolved);
  if (existsSync(parent)) {
    return join(realpathSync(parent), resolved.slice(parent.length).replace(/^[/\\]+/, ""));
  }
  return resolved;
}

function tableExists(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(tableName) as { present?: number } | undefined;
  return row?.present === 1;
}

function readSchemaVersion(db: Database.Database): number | null {
  if (!tableExists(db, "prood_schema_migrations")) {
    return null;
  }
  const row = db
    .prepare("SELECT MAX(version) AS version FROM prood_schema_migrations")
    .get() as { version?: number | null } | undefined;
  return typeof row?.version === "number" ? row.version : null;
}

function assertSqliteIntegrity(db: Database.Database): void {
  const integrityRows = db.pragma("integrity_check") as Array<{
    integrity_check?: string;
  }>;
  if (
    integrityRows.length !== 1 ||
    integrityRows[0]?.integrity_check !== "ok"
  ) {
    throw new Error(
      `SQLite integrity_check failed: ${JSON.stringify(integrityRows)}`,
    );
  }
  const fkViolations = db.pragma("foreign_key_check") as unknown[];
  if (fkViolations.length > 0) {
    throw new Error(
      `SQLite foreign_key_check failed with ${fkViolations.length} violation(s)`,
    );
  }
}

/**
 * Takes an online SQLite backup via `VACUUM INTO`, verifies integrity and foreign keys
 * on the backup copy, pre-rotates `realtime_retention_state.epoch` inside the backup
 * copy ONLY (leaving the live primary database untouched), and optionally encrypts the
 * output with AES-256-GCM.
 */
export async function backupSqliteDatabase(
  options: SqliteBackupOptions,
): Promise<SqliteBackupResult> {
  if (!options.sourcePath || options.sourcePath === ":memory:") {
    throw new Error("SQLite online backup requires a file-backed sourcePath");
  }
  if (!options.outputPath) {
    throw new Error("outputPath is required");
  }
  if (!existsSync(options.sourcePath)) {
    throw new Error(`Source SQLite database does not exist: ${options.sourcePath}`);
  }

  const resolvedSource = canonicalPath(options.sourcePath);
  const outputDir = dirname(resolve(options.outputPath));
  mkdirSync(outputDir, { recursive: true });
  const resolvedOutput = canonicalPath(options.outputPath);
  if (resolvedSource === resolvedOutput) {
    throw new Error("Backup outputPath must not overwrite the live sourcePath");
  }

  const busyTimeoutMs = Math.max(
    0,
    Math.trunc(options.busyTimeoutMs ?? 5000),
  );
  // Create a private 0700 staging directory BEFORE VACUUM INTO so the plaintext
  // SQLite snapshot (containing password hashes, sessions, and JWKS keys) is
  // never readable by other local users even under a permissive 022 umask.
  const stagingDir = mkdtempSync(
    join(dirname(resolvedOutput), ".prood-sqlite-backup-"),
  );
  chmodSync(stagingDir, 0o700);
  const stagingPath = join(stagingDir, "snapshot.sqlite");
  let encryptedStagingPath: string | null = null;

  try {
    const sourceDb = openSqliteConnection(resolvedSource, busyTimeoutMs);
    try {
      sourceDb.exec(`VACUUM INTO '${escapeSqlStringLiteral(stagingPath)}'`);
    } finally {
      sourceDb.close();
    }
    chmodSync(stagingPath, 0o600);

    // Open the standalone backup copy without switching it into WAL mode so
    // the resulting file has no -wal/-shm sidecars.
    let previousEpoch: string | null = null;
    let rotatedEpoch: string | null = null;
    let schemaVersion: number | null = null;
    const backupDb = new Database(stagingPath);
    try {
      backupDb.pragma(`busy_timeout = ${busyTimeoutMs}`);
      backupDb.pragma("foreign_keys = ON");
      assertSqliteIntegrity(backupDb);
      schemaVersion = readSchemaVersion(backupDb);
      if (tableExists(backupDb, "recovery_permit")) backupDb.exec("DELETE FROM recovery_permit");

      if (tableExists(backupDb, "realtime_retention_state")) {
        const nowIso = (options.clock?.now() ?? new Date()).toISOString();
        const rotateTx = backupDb.transaction(() => {
          const existing = backupDb
            .prepare("SELECT epoch FROM realtime_retention_state WHERE id = 1")
            .get() as { epoch?: string } | undefined;
          const prev = existing?.epoch ?? null;
          let next = options.nextEpoch ?? randomUUID();
          while (next === prev) {
            next = randomUUID();
          }
          if (existing) {
            backupDb
              .prepare(
                "UPDATE realtime_retention_state SET epoch = ?, updated_at = ? WHERE id = 1",
              )
              .run(next, nowIso);
          } else {
            backupDb
              .prepare(
                "INSERT INTO realtime_retention_state (id, pruned_through_txid, pruned_through_seq, epoch, updated_at) VALUES (1, '0', 0, ?, ?)",
              )
              .run(next, nowIso);
          }
          return { prev, next };
        });
        const rotated = rotateTx();
        previousEpoch = rotated.prev;
        rotatedEpoch = rotated.next;
      }

      assertSqliteIntegrity(backupDb);
    } finally {
      backupDb.close();
    }

    // Remove any rollback journal left behind by closing the staging DB.
    safeUnlink(`${stagingPath}-journal`);
    safeUnlink(`${stagingPath}-wal`);
    safeUnlink(`${stagingPath}-shm`);

    let encrypted = false;
    if (options.encryptionKey) {
      const plaintext = readFileSync(stagingPath);
      const ciphertext = await encryptBackupBytes(
        plaintext,
        options.encryptionKey,
      );
      encryptedStagingPath = join(stagingDir, "snapshot.enc");
      writeFileSync(encryptedStagingPath, ciphertext, { mode: 0o600 });
      chmodSync(encryptedStagingPath, 0o600);
      renameSync(encryptedStagingPath, resolvedOutput);
      encryptedStagingPath = null;
      encrypted = true;
    } else {
      chmodSync(stagingPath, 0o600);
      renameSync(stagingPath, resolvedOutput);
    }

    const byteLength = statSync(resolvedOutput).size;
    return {
      driver: "sqlite",
      sourcePath: resolvedSource,
      outputPath: resolvedOutput,
      encrypted,
      previousEpoch,
      rotatedEpoch,
      schemaVersion,
      byteLength,
    };
  } finally {
    safeUnlink(encryptedStagingPath);
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp directory cleanup.
    }
  }
}

/**
 * Restores a SQLite backup (encrypted or plain) into `targetPath`, verifying
 * SQLite integrity and foreign keys and clearing stale `-wal`/`-shm` sidecars.
 *
 * Callers must still run `prood restore finalize` against the restored database
 * before serving production traffic (the backup's pre-rotated epoch provides an
 * additional safety net if `finalize` is accidentally skipped).
 */
export async function restoreSqliteDatabase(
  options: SqliteRestoreOptions,
): Promise<SqliteRestoreResult> {
  if (!options.inputPath) {
    throw new Error("inputPath is required");
  }
  if (!options.targetPath || options.targetPath === ":memory:") {
    throw new Error("targetPath must be a file-backed SQLite path");
  }
  if (!existsSync(options.inputPath)) {
    throw new Error(`Backup archive does not exist: ${options.inputPath}`);
  }

  const resolvedInput = canonicalPath(options.inputPath);
  const targetDir = dirname(resolve(options.targetPath));
  mkdirSync(targetDir, { recursive: true });
  const resolvedTarget = canonicalPath(options.targetPath);
  if (resolvedInput === resolvedTarget) {
    throw new Error("Restore targetPath must differ from inputPath");
  }
  if (!options.overwrite && existsSync(resolvedTarget)) {
    throw new Error(
      `Target SQLite database already exists: ${resolvedTarget} (pass overwrite: true / --force to replace)`,
    );
  }

  const raw = readFileSync(resolvedInput);
  let sqliteBytes: Uint8Array;
  let encrypted = false;
  if (isEncryptedBackupBytes(raw)) {
    if (!options.decryptionKey) {
      throw new Error(
        "Backup archive is encrypted; provide decryptionKey (--key-file or PROOD_BACKUP_PASSPHRASE)",
      );
    }
    sqliteBytes = await decryptBackupBytes(raw, options.decryptionKey);
    encrypted = true;
  } else {
    if (options.decryptionKey) {
      throw new Error(
        "Expected an encrypted Prood backup archive because decryption key material was provided",
      );
    }
    sqliteBytes = raw;
  }

  if (
    sqliteBytes.byteLength < SQLITE_HEADER_MAGIC.length ||
    !Buffer.from(
      sqliteBytes.subarray(0, SQLITE_HEADER_MAGIC.length),
    ).equals(SQLITE_HEADER_MAGIC)
  ) {
    throw new Error("Backup payload is not a valid SQLite 3 database file");
  }

  const stagingDir = mkdtempSync(
    join(dirname(resolvedTarget), ".prood-sqlite-restore-"),
  );
  chmodSync(stagingDir, 0o700);
  const stagingPath = join(stagingDir, "restored.sqlite");
  try {
    writeFileSync(stagingPath, sqliteBytes, { mode: 0o600 });
    chmodSync(stagingPath, 0o600);

    let schemaVersion: number | null = null;
    let epoch: string | null = null;
    const verifyDb = new Database(stagingPath);
    try {
      assertSqliteIntegrity(verifyDb);
      schemaVersion = readSchemaVersion(verifyDb);
      if ((schemaVersion ?? 0) >= 73) {
        verifyDb.exec("DELETE FROM recovery_permit");
      } else {
        // Preserve offline migration support without granting a legacy restore startup permission.
        verifyDb.exec("CREATE TABLE recovery_origin (singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL, generation INTEGER NOT NULL); INSERT INTO recovery_origin VALUES (1, 'legacy', 0)");
      }
      if (tableExists(verifyDb, "realtime_retention_state")) {
        const row = verifyDb
          .prepare("SELECT epoch FROM realtime_retention_state WHERE id = 1")
          .get() as { epoch?: string } | undefined;
        epoch = row?.epoch ?? null;
      }
    } finally {
      verifyDb.close();
    }

    // Clear stale WAL/SHM sidecars before swapping in the restored file so
    // old frames from a previous database at targetPath can never be replayed.
    safeUnlink(`${resolvedTarget}-wal`);
    safeUnlink(`${resolvedTarget}-shm`);
    safeUnlink(`${resolvedTarget}-journal`);
    renameSync(stagingPath, resolvedTarget);

    return {
      driver: "sqlite",
      inputPath: resolvedInput,
      targetPath: resolvedTarget,
      encrypted,
      schemaVersion,
      epoch,
      byteLength: sqliteBytes.byteLength,
    };
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp directory cleanup.
    }
  }
}
