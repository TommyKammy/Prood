import {
  Kysely,
  PostgresIntrospector,
  PostgresQueryCompiler,
  SqliteIntrospector,
  SqliteQueryCompiler,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from "kysely";
import type { DatabaseHealthPort, UnitOfWork } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import {
  createMonotonicIdGenerator,
  generateInitialSortOrders,
  normalizeSearchText,
} from "@prood/domain";
import { PersistenceError } from "./errors.js";
import type { ProodDatabase } from "./schema.js";

/**
 * Core parent tables that MUST NEVER be dropped/recreated during migrations
 * (especially under SQLite `PRAGMA foreign_keys = OFF`). Extend them strictly
 * via `ALTER TABLE ... ADD COLUMN`.
 */
export const PARENT_TABLES_NO_RECREATE = [
  "workspaces",
  "projects",
  "users",
  "tasks",
] as const;

const FORBIDDEN_PARENT_DROP_PATTERN =
  /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:(?:["`\[]?[a-zA-Z0-9_]+["`\]]?\.)?["`\[]?[a-zA-Z0-9_]+["`\]]?\s*,\s*)*(?:["`\[]?[a-zA-Z0-9_]+["`\]]?\.)?["`\[]?(workspaces|projects|users|tasks)["`\]]?(?=[\s;,]|$)/i;

const FORBIDDEN_PARENT_RENAME_PATTERN =
  /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:["`\[]?[a-zA-Z0-9_]+["`\]]?\.)?["`\[]?(workspaces|projects|users|tasks)["`\]]?\s+RENAME\s+TO\b/i;

function stripSqlComments(sqlText: string): string {
  return sqlText
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ");
}

export function assertSafeMigrationSql(
  sqlText: string,
  migration: Pick<MigrationDefinition, "version" | "name">,
  driver: DbDriverKind,
): void {
  const normalized = stripSqlComments(sqlText);
  const dropMatch = FORBIDDEN_PARENT_DROP_PATTERN.exec(normalized);
  if (dropMatch) {
    throw new PersistenceError(
      `Migration v${migration.version} (${migration.name}) attempted to DROP protected parent table "${dropMatch[1]}". Use ALTER TABLE ADD COLUMN on parent tables instead.`,
      {
        code: "UNKNOWN_DB_ERROR",
        driver,
        retryable: false,
      },
    );
  }
  const renameMatch = FORBIDDEN_PARENT_RENAME_PATTERN.exec(normalized);
  if (renameMatch) {
    throw new PersistenceError(
      `Migration v${migration.version} (${migration.name}) attempted to RENAME protected parent table "${renameMatch[1]}". Use ALTER TABLE ADD COLUMN on parent tables instead.`,
      {
        code: "UNKNOWN_DB_ERROR",
        driver,
        retryable: false,
      },
    );
  }
}

export interface MigrationContext {
  readonly db: Kysely<ProodDatabase>;
  readonly driver: DbDriverKind;
}

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
  /**
   * Optional TypeScript data/DDL migration executed inside the same migration
   * transaction after `statements`. All queries executed through `ctx.db` are
   * checked by `assertSafeMigrationSql` so protected parent tables cannot be
   * dropped or renamed from `up()`.
   */
  readonly up?: (ctx: MigrationContext) => Promise<void>;
  /**
   * SQLite-only: run this migration in its own transaction with
   * `PRAGMA foreign_keys = OFF` set outside `BEGIN IMMEDIATE`, followed by
   * `PRAGMA foreign_key_check` before commit and `PRAGMA foreign_keys = ON`
   * in a `finally` block. Reserved strictly for child-table FK rebuilds.
   */
  readonly disableForeignKeys?: boolean;
}

export function assertSafeMigrationDefinition(
  migration: MigrationDefinition,
  driver: DbDriverKind,
): void {
  for (const statement of migration.statements) {
    assertSafeMigrationSql(statement, migration, driver);
  }
}

/**
 * Wraps the active migration transaction connection so every SQL query executed
 * inside `MigrationDefinition.up(ctx)` (via Kysely builders, `schema`, `sql.raw`,
 * `executeQuery`, or `stream`, even after `withoutPlugins()`) is validated by
 * `assertSafeMigrationSql` before reaching the database driver.
 */
export function createGuardedMigrationDb(
  txDb: Kysely<ProodDatabase>,
  migration: Pick<MigrationDefinition, "version" | "name">,
  driver: DbDriverKind,
): Kysely<ProodDatabase> {
  const executor = txDb.getExecutor();
  const guardedConnection: DatabaseConnection = {
    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
      assertSafeMigrationSql(compiledQuery.sql, migration, driver);
      return executor.provideConnection((conn) =>
        conn.executeQuery<R>(compiledQuery),
      );
    },
    async *streamQuery<R>(
      compiledQuery: CompiledQuery,
      chunkSize?: number,
    ): AsyncIterableIterator<QueryResult<R>> {
      assertSafeMigrationSql(compiledQuery.sql, migration, driver);
      for await (const chunk of executor.stream<R>(
        compiledQuery,
        chunkSize ?? 100,
      )) {
        yield chunk;
      }
    },
  };

  const rejectNestedTx = (): never => {
    throw new PersistenceError(
      `Nested transactions are not supported inside migration v${migration.version} (${migration.name}) up() hook`,
      {
        code: "UNKNOWN_DB_ERROR",
        driver,
        retryable: false,
      },
    );
  };

  return new Kysely<ProodDatabase>({
    dialect: {
      createAdapter: () => executor.adapter,
      createDriver: () => ({
        async init() {},
        async acquireConnection() {
          return guardedConnection;
        },
        async beginTransaction() {
          rejectNestedTx();
        },
        async commitTransaction() {
          rejectNestedTx();
        },
        async rollbackTransaction() {
          rejectNestedTx();
        },
        async releaseConnection() {},
        async destroy() {},
      }),
      createIntrospector: (db) =>
        driver === "sqlite"
          ? new SqliteIntrospector(db)
          : new PostgresIntrospector(db),
      createQueryCompiler: () =>
        driver === "sqlite"
          ? new SqliteQueryCompiler()
          : new PostgresQueryCompiler(),
    },
  });
}

export interface MigrationRunOptions {
  targetVersion?: number;
}

export interface MigrationRunResult {
  appliedVersions: number[];
  currentVersion: number;
}

export interface DatabaseClient extends DatabaseHealthPort {
  readonly uow: UnitOfWork;
  migrate(options?: MigrationRunOptions): Promise<MigrationRunResult>;
  getAppliedMigrationVersions(): Promise<number[]>;
  close(): Promise<void>;
}

export interface KyselyBackedDatabaseClient extends DatabaseClient {
  readonly kysely: Kysely<ProodDatabase>;
  runWorkerTransaction<T>(
    fn: (tx: Kysely<ProodDatabase>) => Promise<T>,
    repeatableRead?: boolean,
  ): Promise<T>;
}

export const automationMigration: MigrationDefinition = {
  version: 8,
  name: "0008_project_automation",
  statements: [
    "ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
    "CREATE TABLE automation_rules(project TEXT NOT NULL REFERENCES projects(id),rule TEXT NOT NULL,revision INTEGER NOT NULL,delegation INTEGER NOT NULL,actor TEXT NOT NULL REFERENCES users(id),enabled INTEGER NOT NULL,definition TEXT NOT NULL,PRIMARY KEY(project,rule))",
    "CREATE TABLE automation_deliveries(workspace TEXT NOT NULL REFERENCES workspaces(id),project TEXT NOT NULL REFERENCES projects(id),event TEXT NOT NULL REFERENCES outbox_events(event_id),rule TEXT NOT NULL,envelope TEXT NOT NULL,token TEXT,expires TEXT,run TEXT,reason TEXT,PRIMARY KEY(event,rule),UNIQUE(workspace,run))",
    "CREATE TABLE automation_checks(event TEXT NOT NULL,rule TEXT NOT NULL,run TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(event,rule,run,status),FOREIGN KEY(event,rule) REFERENCES automation_deliveries(event,rule))",
    "CREATE INDEX automation_pending ON automation_deliveries(workspace,expires,event,rule) WHERE run IS NULL AND reason IS NULL",
  ],
};

export const effectMigration: MigrationDefinition = {
  version: 9,
  name: "0009_automation_operation_receipts",
  statements: [
    "CREATE TABLE automation_receipts(workspace TEXT NOT NULL, run TEXT NOT NULL, event TEXT NOT NULL, rule TEXT NOT NULL, result TEXT NOT NULL, decision TEXT, PRIMARY KEY(workspace,run), UNIQUE(event,rule), FOREIGN KEY(event,rule) REFERENCES automation_deliveries(event,rule))",
  ],
};

/**
 * Shared v11 TypeScript data migration executed inside the migration transaction
 * on both SQLite and PostgreSQL:
 * 1. Backfills `tasks.sort_order` per sibling group in `(position, created_at, id)`
 *    order using Base62 fractional index keys (without bumping `version`).
 * 2. Initializes `realtime_retention_state.epoch` with a fresh opaque ULID epoch
 *    if empty.
 */
export const RETENTION_CREATED_AT_DEFAULT = "1970-01-01T00:00:00.000Z";

/**
 * Shared v13 data migration executed inside the migration transaction on both
 * SQLite and PostgreSQL. Best-effort backfill of automation delivery/receipt
 * timestamps from the immutable `outbox_events.occurred_at` snapshot, then
 * switches future inserts that omit `created_at` (e.g. from a rolling-upgrade
 * v12 server) to stamp the current UTC ISO-8601 timestamp instead of the 1970
 * backfill sentinel.
 */
export async function backfillV13Data(ctx: MigrationContext): Promise<void> {
  await sql`
    UPDATE automation_deliveries
    SET created_at = (
      SELECT o.occurred_at
      FROM outbox_events o
      WHERE o.event_id = automation_deliveries.event
    )
    WHERE created_at = ${RETENTION_CREATED_AT_DEFAULT}
      AND EXISTS (
        SELECT 1
        FROM outbox_events o
        WHERE o.event_id = automation_deliveries.event
      )
  `.execute(ctx.db);

  await sql`
    UPDATE automation_receipts
    SET created_at = (
      SELECT o.occurred_at
      FROM outbox_events o
      WHERE o.event_id = automation_receipts.event
    )
    WHERE created_at = ${RETENTION_CREATED_AT_DEFAULT}
      AND EXISTS (
        SELECT 1
        FROM outbox_events o
        WHERE o.event_id = automation_receipts.event
      )
  `.execute(ctx.db);

  if (ctx.driver === "postgres") {
    await sql.raw(
      `ALTER TABLE automation_deliveries ALTER COLUMN created_at SET DEFAULT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    ).execute(ctx.db);
    await sql.raw(
      `ALTER TABLE automation_receipts ALTER COLUMN created_at SET DEFAULT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    ).execute(ctx.db);
    return;
  }

  // SQLite ALTER TABLE ADD COLUMN forbids non-constant defaults, so replace the
  // 1970 sentinel with the current UTC ISO-8601 timestamp on subsequent inserts
  // that omit `created_at` (while leaving explicit historical timestamps alone).
  await sql.raw(
    `CREATE TRIGGER IF NOT EXISTS automation_deliveries_default_created_at
     AFTER INSERT ON automation_deliveries
     WHEN NEW.created_at = '${RETENTION_CREATED_AT_DEFAULT}'
     BEGIN
       UPDATE automation_deliveries
       SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE event = NEW.event AND rule = NEW.rule;
     END`,
  ).execute(ctx.db);
  await sql.raw(
    `CREATE TRIGGER IF NOT EXISTS automation_receipts_default_created_at
     AFTER INSERT ON automation_receipts
     WHEN NEW.created_at = '${RETENTION_CREATED_AT_DEFAULT}'
     BEGIN
       UPDATE automation_receipts
       SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE workspace = NEW.workspace AND run = NEW.run;
     END`,
  ).execute(ctx.db);
}

/**
 * Shared v20 data migration executed inside the migration transaction on both
 * SQLite and PostgreSQL. Backfills NFKC/lowercase normalized search columns for
 * every existing task and note so v19 -> v20 upgrades become immediately
 * searchable through the new LIKE/FTS indexes.
 */
export async function backfillV20SearchData(
  ctx: MigrationContext,
): Promise<void> {
  const tasks = await ctx.db
    .selectFrom("tasks")
    .select(["id", "title", "description"])
    .execute();
  for (const task of tasks) {
    await ctx.db
      .updateTable("tasks")
      .set({
        search_title_norm: normalizeSearchText(task.title),
        search_body_norm: normalizeSearchText(task.description),
      })
      .where("id", "=", task.id)
      .execute();
  }

  const notes = await ctx.db
    .selectFrom("notes")
    .select(["id", "title", "search_text"])
    .execute();
  for (const note of notes) {
    await ctx.db
      .updateTable("notes")
      .set({
        search_title_norm: normalizeSearchText(note.title),
        search_body_norm: normalizeSearchText(note.search_text),
      })
      .where("id", "=", note.id)
      .execute();
  }
}

export async function backfillV11Data(ctx: MigrationContext): Promise<void> {  const existingTasks = await ctx.db
    .selectFrom("tasks")
    .select([
      "id",
      "workspace_id",
      "project_id",
      "parent_task_id",
      "position",
      "sort_order",
      "created_at",
    ])
    .where("sort_order", "=", "")
    .orderBy("position", "asc")
    .orderBy("created_at", "asc")
    .orderBy("id", "asc")
    .execute();

  if (existingTasks.length > 0) {
    const groups = new Map<string, string[]>();
    for (const row of existingTasks) {
      const groupKey =
        row.parent_task_id !== null
          ? `parent:${row.parent_task_id}`
          : row.project_id !== null
            ? `project:${row.project_id}`
            : `workspace:${row.workspace_id}`;
      let list = groups.get(groupKey);
      if (!list) {
        list = [];
        groups.set(groupKey, list);
      }
      list.push(row.id);
    }

    for (const taskIds of groups.values()) {
      const keys = generateInitialSortOrders(taskIds.length);
      for (let i = 0; i < taskIds.length; i += 1) {
        await ctx.db
          .updateTable("tasks")
          .set({ sort_order: keys[i]! })
          .where("id", "=", taskIds[i]!)
          .execute();
      }
    }
  }

  const retention = await ctx.db
    .selectFrom("realtime_retention_state")
    .select(["id", "epoch"])
    .where("id", "=", 1)
    .executeTakeFirst();

  if (!retention || !retention.epoch) {
    const idGen = createMonotonicIdGenerator({
      now: () => Date.now(),
      randomBytes: (len) => {
        const bytes = new Uint8Array(len);
        globalThis.crypto.getRandomValues(bytes);
        return bytes;
      },
    });
    const epoch = idGen.next("epc");
    if (!retention) {
      await ctx.db
        .insertInto("realtime_retention_state")
        .values({
          id: 1,
          pruned_through_txid: "0",
          pruned_through_seq: 0,
          epoch,
          updated_at: "1970-01-01T00:00:00.000Z",
        })
        .execute();
    } else {
      await ctx.db
        .updateTable("realtime_retention_state")
        .set({ epoch })
        .where("id", "=", 1)
        .where("epoch", "=", "")
        .execute();
    }
  }
}

export const projectTabSettingsMigration: MigrationDefinition = {
  version: 58,
  name: "0058_project_tab_settings",
  statements: [
    `CREATE TABLE project_tab_settings (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      scope_key TEXT NOT NULL,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      layout_json TEXT,
      revision INTEGER NOT NULL,
      PRIMARY KEY (project_id, scope_key),
      CHECK ((user_id IS NULL AND scope_key = 'shared') OR
             (user_id IS NOT NULL AND scope_key = user_id))
    )`,
    "CREATE INDEX project_tab_settings_user ON project_tab_settings(user_id)",
  ],
};

// A clear retains the revision so that delayed writes cannot resurrect a bookmark.
export const taskBookmarkMigration: MigrationDefinition = {
  version: 59,
  name: "0059_task_timeline_bookmarks",
  statements: [
    `CREATE TABLE task_timeline_bookmarks (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      comment_id TEXT,
      projection_version INTEGER,
      revision INTEGER NOT NULL CHECK (revision > 0),
      operation_id TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, user_id),
      CHECK ((comment_id IS NULL AND projection_version IS NULL) OR
             (comment_id IS NOT NULL AND projection_version IS NOT NULL AND projection_version > 0))
    )`,
    "CREATE INDEX task_timeline_bookmarks_user ON task_timeline_bookmarks(user_id)",
    "CREATE INDEX task_timeline_bookmarks_task ON task_timeline_bookmarks(task_id)",
  ],
};

export const projectOverviewsMigration: MigrationDefinition = {
  version: 60,
  name: "0060_project_overviews",
  statements: [
    `CREATE TABLE project_overviews (
      project_id TEXT NOT NULL PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK (revision > 0),
      content_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
  ],
};

export const workspaceCustomFieldLibraryMigration: MigrationDefinition = {
  version: 61,
  name: "0061_workspace_custom_field_library",
  statements: [
    `CREATE TABLE workspace_custom_fields (
      id TEXT NOT NULL PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      field_type TEXT NOT NULL,
      unit TEXT,
      required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
      options_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX idx_workspace_custom_fields_ws_name ON workspace_custom_fields (workspace_id, LOWER(name)) WHERE deleted_at IS NULL`,
    `CREATE INDEX idx_workspace_custom_fields_ws ON workspace_custom_fields (workspace_id, deleted_at)`,
    `ALTER TABLE custom_field_definitions ADD COLUMN library_field_id TEXT REFERENCES workspace_custom_fields(id)`,
    `ALTER TABLE custom_field_definitions ADD COLUMN unit TEXT`,
    `CREATE UNIQUE INDEX idx_custom_field_defs_project_library ON custom_field_definitions (project_id, library_field_id) WHERE library_field_id IS NOT NULL AND deleted_at IS NULL`,
    `CREATE INDEX idx_custom_field_defs_library ON custom_field_definitions (library_field_id) WHERE library_field_id IS NOT NULL`,
  ],
};

export const projectTemplateVersioningMigration: MigrationDefinition = {
  version: 62,
  name: "0062_project_template_versioning",
  statements: [
    `ALTER TABLE project_templates ADD COLUMN visibility TEXT NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('workspace', 'private'))`,
    `ALTER TABLE project_templates ADD COLUMN latest_version INTEGER NOT NULL DEFAULT 1 CHECK (latest_version >= 1)`,
    `UPDATE project_templates SET latest_version = version`,
    `CREATE TABLE project_template_versions (
      id TEXT NOT NULL PRIMARY KEY,
      template_id TEXT NOT NULL REFERENCES project_templates(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK (version >= 1),
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      visibility TEXT NOT NULL DEFAULT 'workspace' CHECK (visibility IN ('workspace', 'private')),
      payload_json TEXT NOT NULL,
      change_note TEXT NOT NULL DEFAULT '',
      created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      UNIQUE (template_id, version)
    )`,
    `CREATE INDEX idx_project_template_versions_tpl ON project_template_versions (template_id, version DESC)`,
    `INSERT INTO project_template_versions (id, template_id, workspace_id, version, name, description, visibility, payload_json, change_note, created_by_user_id, created_at) SELECT 'ptv_' || substr(id, 5), id, workspace_id, version, name, description, visibility, payload_json, '', created_by_user_id, updated_at FROM project_templates`,
    `ALTER TABLE projects ADD COLUMN source_template_id TEXT REFERENCES project_templates(id) ON DELETE SET NULL`,
    `ALTER TABLE projects ADD COLUMN source_template_version INTEGER`,
    `CREATE INDEX idx_projects_source_template ON projects (workspace_id, source_template_id) WHERE source_template_id IS NOT NULL`,
  ],
};
