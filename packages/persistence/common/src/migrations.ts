import type { Kysely } from "kysely";
import type { DatabaseHealthPort, UnitOfWork } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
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
  /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:["`\[]?[a-zA-Z0-9_]+["`\]]?\.)?["`\[]?(workspaces|projects|users|tasks)["`\]]?(?=[\s;]|$)/i;

const FORBIDDEN_PARENT_RENAME_PATTERN =
  /\bALTER\s+TABLE\s+(?:["`\[]?[a-zA-Z0-9_]+["`\]]?\.)?["`\[]?(workspaces|projects|users|tasks)["`\]]?\s+RENAME\s+TO\b/i;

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
   * transaction after `statements`.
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
    const dropMatch = FORBIDDEN_PARENT_DROP_PATTERN.exec(statement);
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
    const renameMatch = FORBIDDEN_PARENT_RENAME_PATTERN.exec(statement);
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
