import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Pool } from "pg";
import {
  decryptBackupBytes,
  encryptBackupBytes,
  isEncryptedBackupBytes,
  type BackupKeyMaterial,
} from "@prood/persistence-common";
import { createPostgresDatabase, createPostgresSchema } from "./database.js";
import { POSTGRES_MIGRATIONS } from "./migrations.js";

const VALID_PG_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const SNAPSHOT_FORMAT = "prood-pg-snapshot-v1";

export interface PostgresBackupOptions {
  readonly connectionString: string;
  readonly outputPath: string;
  readonly schema?: string;
  readonly encryptionKey?: BackupKeyMaterial;
  readonly pgDumpBin?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PostgresBackupResult {
  readonly driver: "postgres";
  readonly outputPath: string;
  readonly schema: string | null;
  readonly encrypted: boolean;
  readonly byteLength: number;
}

export interface PostgresRestoreOptions {
  readonly connectionString: string;
  readonly inputPath: string;
  readonly schema?: string;
  readonly decryptionKey?: BackupKeyMaterial;
  readonly pgRestoreBin?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface PostgresRestoreResult {
  readonly driver: "postgres";
  readonly inputPath: string;
  readonly schema: string | null;
  readonly encrypted: boolean;
  readonly byteLength: number;
}

export interface PostgresLogicalSnapshot {
  readonly format: typeof SNAPSHOT_FORMAT;
  readonly exportedAt: string;
  readonly schema: string;
  readonly schemaVersion: number | null;
  readonly tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
  readonly tableOrder: readonly string[];
}

export interface PostgresSnapshotExportResult {
  readonly driver: "postgres";
  readonly outputPath: string;
  readonly schema: string;
  readonly schemaVersion: number | null;
  readonly encrypted: boolean;
  readonly tableCount: number;
  readonly rowCount: number;
  readonly byteLength: number;
}

export interface PostgresSnapshotImportResult {
  readonly driver: "postgres";
  readonly inputPath: string;
  readonly schema: string;
  readonly schemaVersion: number | null;
  readonly encrypted: boolean;
  readonly tableCount: number;
  readonly rowCount: number;
}

function assertValidSchema(schema: string | undefined): string | undefined {
  if (schema === undefined) {
    return undefined;
  }
  if (!VALID_PG_IDENTIFIER.test(schema)) {
    throw new RangeError(`Invalid PostgreSQL schema identifier: ${schema}`);
  }
  return schema;
}

function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

function safeUnlink(filePath: string | null): void {
  if (!filePath) {
    return;
  }
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

/**
 * Extracts libpq `PG*` environment variables from a PostgreSQL connection URL
 * so credentials are never passed on child-process argv (avoiding `ps` leaks).
 */
export function buildPostgresConnectionEnv(
  connectionString: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("Invalid PostgreSQL connectionString URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(
      `Unsupported PostgreSQL URL protocol: ${url.protocol}`,
    );
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (!database) {
    throw new Error("PostgreSQL connectionString must include a database name");
  }

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  // Clear inherited PG* vars that might conflict with the explicit connectionString.
  delete nextEnv.PGHOST;
  delete nextEnv.PGPORT;
  delete nextEnv.PGUSER;
  delete nextEnv.PGPASSWORD;
  delete nextEnv.PGDATABASE;
  delete nextEnv.PGSSLMODE;
  delete nextEnv.PGSSLROOTCERT;
  delete nextEnv.PGSSLCERT;
  delete nextEnv.PGSSLKEY;
  delete nextEnv.PGSSLCRL;

  if (url.hostname) {
    // Strip URI brackets around IPv6 literals (e.g. `[::1]` -> `::1`) for libpq PGHOST.
    nextEnv.PGHOST =
      url.hostname.startsWith("[") && url.hostname.endsWith("]")
        ? url.hostname.slice(1, -1)
        : url.hostname;
  }
  if (url.port) {
    nextEnv.PGPORT = url.port;
  }
  if (url.username) {
    nextEnv.PGUSER = decodeURIComponent(url.username);
  }
  if (url.password) {
    nextEnv.PGPASSWORD = decodeURIComponent(url.password);
  }
  nextEnv.PGDATABASE = database;
  const sslParamMap: ReadonlyArray<readonly [string, string]> = [
    ["sslmode", "PGSSLMODE"],
    ["sslrootcert", "PGSSLROOTCERT"],
    ["sslcert", "PGSSLCERT"],
    ["sslkey", "PGSSLKEY"],
    ["sslcrl", "PGSSLCRL"],
  ];
  for (const [param, envKey] of sslParamMap) {
    const val = url.searchParams.get(param);
    if (val) {
      nextEnv[envKey] = val;
    }
  }
  return nextEnv;
}

export function buildPgDumpArgs(options: {
  readonly outputFile: string;
  readonly schema?: string;
}): string[] {
  const schema = assertValidSchema(options.schema);
  const args = ["--format=custom", "--no-owner", "--no-privileges"];
  if (schema) {
    args.push("--schema", schema);
  }
  // An archive must never grant permission to bring its own contents online.
  args.push("--exclude-table-data=*.recovery_permit");
  args.push("--file", options.outputFile);
  return args;
}

export function buildPgRestoreArgs(options: {
  readonly inputFile: string;
  readonly database: string;
  readonly schema?: string;
  readonly clean?: boolean;
}): string[] {
  if (!options.database || !options.database.trim()) {
    throw new Error("PostgreSQL target database name is required for pg_restore");
  }
  const schema = assertValidSchema(options.schema);
  // pg_restore does NOT read PGDATABASE unless -d/--dbname is supplied explicitly.
  const args = [
    "--dbname",
    options.database,
    "--no-owner",
    "--no-privileges",
    "--single-transaction",
    "--exit-on-error",
  ];
  if (options.clean !== false) {
    args.unshift("--clean", "--if-exists");
  }
  if (schema) {
    args.push("--schema", schema);
  }
  args.push(options.inputFile);
  return args;
}

function runBinary(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      binary,
      [...args],
      { env, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            rejectPromise(
              new Error(
                `Required PostgreSQL client binary "${binary}" was not found in PATH`,
              ),
            );
            return;
          }
          const detail = stderr?.trim() || error.message;
          rejectPromise(new Error(`${binary} failed: ${detail}`));
          return;
        }
        resolvePromise({ stdout, stderr });
      },
    );
  });
}

/**
 * Creates a PostgreSQL custom-format backup using `pg_dump` (with credentials
 * passed via `PG*` env, never argv) and optionally encrypts it with AES-256-GCM.
 */
export async function backupPostgresDatabase(
  options: PostgresBackupOptions,
): Promise<PostgresBackupResult> {
  const schema = assertValidSchema(options.schema);
  if (!options.outputPath) {
    throw new Error("outputPath is required");
  }

  const resolvedOutput = resolve(options.outputPath);
  const outputDir = dirname(resolvedOutput);
  mkdirSync(outputDir, { recursive: true });
  const stagingDir = mkdtempSync(join(outputDir, ".prood-pg-backup-"));
  chmodSync(stagingDir, 0o700);
  const stagingDump = join(stagingDir, "dump.bin");
  let encryptedStaging: string | null = null;

  try {
    const pgEnv = buildPostgresConnectionEnv(
      options.connectionString,
      options.env,
    );
    const args = buildPgDumpArgs({
      outputFile: stagingDump,
      ...(schema ? { schema } : {}),
    });
    await runBinary(options.pgDumpBin ?? "pg_dump", args, pgEnv);
    chmodSync(stagingDump, 0o600);

    let encrypted = false;
    if (options.encryptionKey) {
      const plaintext = readFileSync(stagingDump);
      const ciphertext = await encryptBackupBytes(
        plaintext,
        options.encryptionKey,
      );
      encryptedStaging = join(stagingDir, "dump.enc");
      writeFileSync(encryptedStaging, ciphertext, { mode: 0o600 });
      chmodSync(encryptedStaging, 0o600);
      renameSync(encryptedStaging, resolvedOutput);
      encryptedStaging = null;
      encrypted = true;
    } else {
      renameSync(stagingDump, resolvedOutput);
    }

    return {
      driver: "postgres",
      outputPath: resolvedOutput,
      schema: schema ?? null,
      encrypted,
      byteLength: statSync(resolvedOutput).size,
    };
  } finally {
    safeUnlink(encryptedStaging);
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

/**
 * Restores a PostgreSQL custom-format backup (encrypted or plain) using
 * `pg_restore`. Callers MUST run `prood restore finalize` immediately after
 * restore before opening traffic.
 */
export async function restorePostgresDatabase(
  options: PostgresRestoreOptions,
): Promise<PostgresRestoreResult> {
  const schema = assertValidSchema(options.schema);
  if (!options.inputPath) {
    throw new Error("inputPath is required");
  }
  if (!existsSync(options.inputPath)) {
    throw new Error(`Backup archive does not exist: ${options.inputPath}`);
  }

  const resolvedInput = resolve(options.inputPath);
  const raw = readFileSync(resolvedInput);
  let dumpBytes: Uint8Array;
  let encrypted = false;

  if (isEncryptedBackupBytes(raw)) {
    if (!options.decryptionKey) {
      throw new Error(
        "Backup archive is encrypted; provide decryptionKey (--key-file or PROOD_BACKUP_PASSPHRASE)",
      );
    }
    dumpBytes = await decryptBackupBytes(raw, options.decryptionKey);
    encrypted = true;
  } else {
    if (options.decryptionKey) {
      throw new Error(
        "Expected an encrypted Prood backup archive because decryption key material was provided",
      );
    }
    dumpBytes = raw;
  }

  const stagingDir = mkdtempSync(join(tmpdir(), "prood-pg-restore-"));
  chmodSync(stagingDir, 0o700);
  const stagingDump = join(stagingDir, "restore.dump");
  try {
    writeFileSync(stagingDump, dumpBytes, { mode: 0o600 });
    chmodSync(stagingDump, 0o600);
    const pgEnv = buildPostgresConnectionEnv(
      options.connectionString,
      options.env,
    );
    // Validate before pg_restore --clean touches the target. Older dumps have
    // no lineage, and external dumps may accidentally include live permits.
    const toc = join(stagingDir, "contents.txt");
    await runBinary(options.pgRestoreBin ?? "pg_restore", ["--list", "--file", toc, stagingDump], pgEnv);
    const entries = readFileSync(toc, "utf8").split("\n");
    if (!entries.some(line => / TABLE [^ ]+ recovery_permit /.test(line) &&
          (!schema || line.includes(" TABLE " + schema + " recovery_permit "))) ||
        entries.some(line => / TABLE DATA [^ ]+ recovery_permit /.test(line))) {
      throw new Error("PostgreSQL dump missing recovery guard or includes startup permission");
    }
    const args = buildPgRestoreArgs({
      inputFile: stagingDump,
      database: pgEnv.PGDATABASE!,
      ...(schema ? { schema } : {}),
    });
    await runBinary(options.pgRestoreBin ?? "pg_restore", args, pgEnv);
    return {
      driver: "postgres",
      inputPath: resolvedInput,
      schema: schema ?? null,
      encrypted,
      byteLength: dumpBytes.byteLength,
    };
  } finally {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

function topologicalSortTables(
  tables: readonly string[],
  dependencies: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const tableSet = new Set(tables);
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const t of tables) {
    inDegree.set(t, 0);
    dependents.set(t, []);
  }
  for (const t of tables) {
    const deps = dependencies.get(t);
    if (!deps) {
      continue;
    }
    for (const parent of deps) {
      if (parent === t || !tableSet.has(parent)) {
        continue;
      }
      inDegree.set(t, (inDegree.get(t) ?? 0) + 1);
      dependents.get(parent)!.push(t);
    }
  }

  const queue = [...tables]
    .filter((t) => (inDegree.get(t) ?? 0) === 0)
    .sort();
  const ordered: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    ordered.push(current);
    for (const child of dependents.get(current) ?? []) {
      const next = (inDegree.get(child) ?? 0) - 1;
      inDegree.set(child, next);
      if (next === 0) {
        queue.push(child);
        queue.sort();
      }
    }
  }
  for (const t of tables) {
    if (!ordered.includes(t)) {
      ordered.push(t);
    }
  }
  return ordered;
}

function serializeSnapshotValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Buffer.isBuffer(value)) {
    return { __prood_bytes_b64: value.toString("base64") };
  }
  return value;
}

function deserializeSnapshotValue(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { __prood_bytes_b64?: unknown }).__prood_bytes_b64 === "string"
  ) {
    return Buffer.from(
      (value as { __prood_bytes_b64: string }).__prood_bytes_b64,
      "base64",
    );
  }
  return value;
}

/**
 * Exports a consistent `REPEATABLE READ` full-table logical snapshot of every
 * table in a PostgreSQL schema (useful for portable dual-version PG 16/18 test
 * restores and environments without a matching `pg_dump` client binary).
 */
export async function exportPostgresSchemaSnapshot(options: {
  readonly connectionString: string;
  readonly schema?: string;
  readonly outputPath: string;
  readonly encryptionKey?: BackupKeyMaterial;
}): Promise<PostgresSnapshotExportResult> {
  const schema = assertValidSchema(options.schema) ?? "public";
  const resolvedOutput = resolve(options.outputPath);
  mkdirSync(dirname(resolvedOutput), { recursive: true });

  const pool = new Pool({
    connectionString: options.connectionString,
    options: `-c search_path=${schema}`,
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    try {
      const tableRes = await client.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = $1 AND table_type = 'BASE TABLE'
         ORDER BY table_name`,
        [schema],
      );
      const tableNames = tableRes.rows.map((r) => r.table_name);

      const fkRes = await client.query<{
        child_table: string;
        parent_table: string;
      }>(
        `SELECT
           c.relname AS child_table,
           p.relname AS parent_table
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace cn ON cn.oid = c.relnamespace
         JOIN pg_class p ON p.oid = con.confrelid
         JOIN pg_namespace pn ON pn.oid = p.relnamespace
         WHERE con.contype = 'f'
           AND cn.nspname = $1
           AND pn.nspname = $1`,
        [schema],
      );
      const deps = new Map<string, Set<string>>();
      for (const edge of fkRes.rows) {
        if (!deps.has(edge.child_table)) {
          deps.set(edge.child_table, new Set());
        }
        deps.get(edge.child_table)!.add(edge.parent_table);
      }

      const tableOrder = topologicalSortTables(tableNames, deps);
      const tables: Record<string, Array<Record<string, unknown>>> = {};
      let rowCount = 0;
      let schemaVersion: number | null = null;

      for (const table of tableOrder) {
        const res = await client.query<Record<string, unknown>>(
          `SELECT * FROM ${quoteIdent(schema)}.${quoteIdent(table)}`,
        );
        const serializedRows = (table === "recovery_permit" ? [] : res.rows).map((row) => {
          const out: Record<string, unknown> = {};
          for (const [col, val] of Object.entries(row)) {
            out[col] = serializeSnapshotValue(val);
          }
          return out;
        });
        tables[table] = serializedRows;
        rowCount += serializedRows.length;
        if (table === "prood_schema_migrations") {
          for (const row of serializedRows) {
            const v = Number(row.version);
            if (Number.isFinite(v) && (schemaVersion === null || v > schemaVersion)) {
              schemaVersion = v;
            }
          }
        }
      }

      await client.query("COMMIT");

      const snapshot: PostgresLogicalSnapshot = {
        format: SNAPSHOT_FORMAT,
        exportedAt: new Date().toISOString(),
        schema,
        schemaVersion,
        tables,
        tableOrder,
      };
      const jsonBytes = new TextEncoder().encode(JSON.stringify(snapshot));
      const payload = options.encryptionKey
        ? await encryptBackupBytes(jsonBytes, options.encryptionKey)
        : jsonBytes;

      const staging = join(
        dirname(resolvedOutput),
        `.prood-pg-snap-${randomUUID()}.tmp`,
      );
      try {
        writeFileSync(staging, payload, { mode: 0o600 });
        renameSync(staging, resolvedOutput);
      } finally {
        safeUnlink(staging);
      }

      return {
        driver: "postgres",
        outputPath: resolvedOutput,
        schema,
        schemaVersion,
        encrypted: Boolean(options.encryptionKey),
        tableCount: tableOrder.length,
        rowCount,
        byteLength: payload.byteLength,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
    await pool.end();
  }
}

/**
 * Restores a full-table logical snapshot exported by `exportPostgresSchemaSnapshot`
 * into a target PostgreSQL schema (creating/migrating the schema first, then
 * replacing all table rows in FK-safe topological order and resetting serial sequences).
 */
export async function importPostgresSchemaSnapshot(options: {
  readonly connectionString: string;
  readonly schema: string;
  readonly inputPath: string;
  readonly decryptionKey?: BackupKeyMaterial;
}): Promise<PostgresSnapshotImportResult> {
  const schema = assertValidSchema(options.schema)!;
  const resolvedInput = resolve(options.inputPath);
  if (!existsSync(resolvedInput)) {
    throw new Error(`Snapshot archive does not exist: ${resolvedInput}`);
  }

  const raw = readFileSync(resolvedInput);
  let jsonBytes: Uint8Array;
  let encrypted = false;
  if (isEncryptedBackupBytes(raw)) {
    if (!options.decryptionKey) {
      throw new Error("Snapshot archive is encrypted; provide decryptionKey");
    }
    jsonBytes = await decryptBackupBytes(raw, options.decryptionKey);
    encrypted = true;
  } else {
    if (options.decryptionKey) {
      throw new Error(
        "Expected an encrypted snapshot archive because decryptionKey was provided",
      );
    }
    jsonBytes = raw;
  }

  const parsed = JSON.parse(
    new TextDecoder().decode(jsonBytes),
  ) as PostgresLogicalSnapshot;
  if (parsed?.format !== SNAPSHOT_FORMAT || !Array.isArray(parsed.tableOrder)) {
    throw new Error("Invalid Prood PostgreSQL logical snapshot payload");
  }

  const maxKnownVersion = Math.max(...POSTGRES_MIGRATIONS.map((m) => m.version));
  if (typeof parsed.schemaVersion === "number") {
    if (
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 1 ||
      parsed.schemaVersion > maxKnownVersion
    ) {
      throw new Error(
        `Snapshot schema version ${parsed.schemaVersion} exceeds supported version ${maxKnownVersion}`,
      );
    }
  }
  const bootstrapMigrations =
    typeof parsed.schemaVersion === "number"
      ? POSTGRES_MIGRATIONS.filter((m) => m.version <= parsed.schemaVersion!)
      : undefined;

  await createPostgresSchema(options.connectionString, schema);
  const bootstrapDb = createPostgresDatabase({
    connectionString: options.connectionString,
    schema,
    ...(bootstrapMigrations ? { migrations: bootstrapMigrations } : {}),
  });
  try {
    await bootstrapDb.migrate();
  } finally {
    await bootstrapDb.close();
  }

  const pool = new Pool({
    connectionString: options.connectionString,
    options: `-c search_path=${schema}`,
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const dataTables = parsed.tableOrder.filter(
        (t) => t !== "prood_schema_migrations",
      );

      // Clear migrated seed rows in reverse FK order before restoring snapshot rows.
      for (let i = dataTables.length - 1; i >= 0; i--) {
        const table = dataTables[i]!;
        await client.query(
          `DELETE FROM ${quoteIdent(schema)}.${quoteIdent(table)}`,
        );
      }

      // Discover JSON/JSONB columns so node-postgres receives valid JSON strings
      // (otherwise JS arrays get formatted as PG array literals `{...}` instead of `[...]`).
      const colTypesRes = await client.query<{
        table_name: string;
        column_name: string;
        data_type: string;
      }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = $1`,
        [schema],
      );
      const jsonColumnsByTable = new Map<string, Set<string>>();
      for (const col of colTypesRes.rows) {
        if (col.data_type === "json" || col.data_type === "jsonb") {
          if (!jsonColumnsByTable.has(col.table_name)) {
            jsonColumnsByTable.set(col.table_name, new Set());
          }
          jsonColumnsByTable.get(col.table_name)!.add(col.column_name);
        }
      }

      let rowCount = 0;
      for (const table of dataTables) {
        const rawRows = parsed.tables[table] ?? [];
        if (rawRows.length === 0) {
          continue;
        }
        const jsonCols = jsonColumnsByTable.get(table);
        const deferredTaskRefs: Array<{
          id: unknown;
          parentTaskId: unknown;
          triageMergedIntoTaskId: unknown;
        }> = [];

        for (const row of rawRows) {
          const columns = Object.keys(row);
          if (columns.length === 0) {
            continue;
          }
          const isTaskRow = table === "tasks";
          const rawParentId = isTaskRow ? row["parent_task_id"] : undefined;
          const rawMergedIntoId = isTaskRow
            ? row["triage_merged_into_task_id"]
            : undefined;
          if (
            isTaskRow &&
            (rawParentId != null || rawMergedIntoId != null) &&
            row["id"] !== undefined
          ) {
            deferredTaskRefs.push({
              id: deserializeSnapshotValue(row["id"]),
              parentTaskId: deserializeSnapshotValue(rawParentId ?? null),
              triageMergedIntoTaskId: deserializeSnapshotValue(
                rawMergedIntoId ?? null,
              ),
            });
          }

          const colList = columns.map(quoteIdent).join(", ");
          const placeholders = columns.map((_, idx) => `$${idx + 1}`).join(", ");
          const values = columns.map((col) => {
            if (
              isTaskRow &&
              (col === "parent_task_id" || col === "triage_merged_into_task_id")
            ) {
              return null;
            }
            const val = deserializeSnapshotValue(row[col]);
            if (jsonCols?.has(col) && val !== null && val !== undefined) {
              return JSON.stringify(val);
            }
            return val;
          });
          const overrideClause =
            table === "realtime_events" ? " OVERRIDING SYSTEM VALUE" : "";
          await client.query(
            `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(table)} (${colList})${overrideClause} VALUES (${placeholders})`,
            values,
          );
          rowCount += 1;
        }

        if (deferredTaskRefs.length > 0) {
          for (const ref of deferredTaskRefs) {
            await client.query(
              `UPDATE ${quoteIdent(schema)}.${quoteIdent("tasks")} SET parent_task_id = $1, triage_merged_into_task_id = $2 WHERE id = $3`,
              [ref.parentTaskId, ref.triageMergedIntoTaskId, ref.id],
            );
          }
        }
      }

      // Sync all serial / identity sequences across restored tables (including
      // realtime_events.seq, workflow_deliveries.seq, approval_operation_reflections.seq,
      // and any future serial/identity columns) so subsequent inserts never collide.
      for (const table of dataTables) {
        const qualifiedTable = `${quoteIdent(schema)}.${quoteIdent(table)}`;
        const seqColumns = await client.query<{
          column_name: string;
          seq_name: string;
        }>(
          `WITH cols AS MATERIALIZED (
             SELECT a.attname AS column_name
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $2
               AND c.relname = $3
               AND a.attnum > 0
               AND NOT a.attisdropped
           )
           SELECT column_name, seq_name
           FROM (
             SELECT column_name, pg_catalog.pg_get_serial_sequence($1, column_name) AS seq_name
             FROM cols
           ) s
           WHERE seq_name IS NOT NULL`,
          [qualifiedTable, schema, table],
        );
        for (const seqCol of seqColumns.rows) {
          await client.query(
            `SELECT setval(
               $1,
               COALESCE((SELECT MAX(${quoteIdent(seqCol.column_name)}) FROM ${qualifiedTable}), 1),
               (SELECT COUNT(*) > 0 FROM ${qualifiedTable})
             )`,
            [seqCol.seq_name],
          );
        }
      }

      if ((parsed.schemaVersion ?? 0) >= 73) {
        await client.query(`DELETE FROM ${quoteIdent(schema)}.recovery_permit`);
      } else {
        await client.query(`CREATE TABLE ${quoteIdent(schema)}.recovery_origin (singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL, generation INTEGER NOT NULL)`);
        await client.query(`INSERT INTO ${quoteIdent(schema)}.recovery_origin VALUES (1, 'legacy', 0)`);
      }
      await client.query("COMMIT");
      return {
        driver: "postgres",
        inputPath: resolvedInput,
        schema,
        schemaVersion: parsed.schemaVersion,
        encrypted,
        tableCount: dataTables.length,
        rowCount,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
    await pool.end();
  }
}
