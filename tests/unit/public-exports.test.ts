import { describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
} from "@prood/application";
import {
  assertSafeMigrationDefinition,
  isPersistenceError,
  PARENT_TABLES_NO_RECREATE,
  type MigrationDefinition,
} from "@prood/persistence-common";
import { selectDatabaseClient } from "@prood/server";

describe("Public exports contract (Draflow / external consumers)", () => {
  it("preserves public runtime exports consumed by Draflow prood-worker", () => {
    expect(typeof createWorkUseCases).toBe("function");
    expect(typeof deliverNext).toBe("function");
    expect(typeof createSystemIdGenerator).toBe("function");
    expect(typeof selectDatabaseClient).toBe("function");
  });
});

describe("assertSafeMigrationDefinition", () => {
  it("rejects DROP TABLE on every protected parent table across quoting styles", () => {
    expect(PARENT_TABLES_NO_RECREATE).toEqual([
      "workspaces",
      "projects",
      "users",
      "tasks",
    ]);

    for (const table of PARENT_TABLES_NO_RECREATE) {
      for (const stmt of [
        `DROP TABLE ${table}`,
        `DROP TABLE IF EXISTS ${table};`,
        `DROP TABLE "${table}"`,
        `DROP TABLE public."${table}"`,
        `drop table [${table}]`,
        `DROP /* bypass */ TABLE ${table}`,
        `DROP TABLE other_table, "${table}"`,
      ]) {
        const migration: MigrationDefinition = {
          version: 99,
          name: `9999_bad_drop_${table}`,
          statements: [stmt],
        };
        for (const driver of ["sqlite", "postgres"] as const) {
          expect(() => assertSafeMigrationDefinition(migration, driver)).toThrowError(
            new RegExp(`DROP protected parent table "${table}"`, "i"),
          );
          try {
            assertSafeMigrationDefinition(migration, driver);
          } catch (error) {
            expect(isPersistenceError(error)).toBe(true);
            if (isPersistenceError(error)) {
              expect(error.driver).toBe(driver);
              expect(error.retryable).toBe(false);
            }
          }
        }
      }
    }
  });

  it("rejects ALTER TABLE RENAME TO on protected parent tables", () => {
    for (const table of PARENT_TABLES_NO_RECREATE) {
      const migration: MigrationDefinition = {
        version: 99,
        name: `9999_bad_rename_${table}`,
        statements: [`ALTER TABLE "${table}" RENAME TO ${table}_old`],
      };
      expect(() => assertSafeMigrationDefinition(migration, "sqlite")).toThrowError(
        new RegExp(`RENAME protected parent table "${table}"`, "i"),
      );
      expect(() => assertSafeMigrationDefinition(migration, "postgres")).toThrowError(
        new RegExp(`RENAME protected parent table "${table}"`, "i"),
      );
    }
  });

  it("allows ALTER TABLE ADD COLUMN on parent tables and child-table rebuild drops", () => {
    const safeMigration: MigrationDefinition = {
      version: 11,
      name: "0011_safe_example",
      disableForeignKeys: true,
      statements: [
        "ALTER TABLE tasks ADD COLUMN deleted_at TEXT",
        "ALTER TABLE projects ADD COLUMN deleted_at TEXT",
        "ALTER TABLE workspaces ADD COLUMN deleted_at TEXT",
        "ALTER TABLE users ADD COLUMN deleted_at TEXT",
        "CREATE TABLE automation_deliveries_new (id TEXT PRIMARY KEY)",
        "DROP TABLE automation_deliveries",
        "ALTER TABLE automation_deliveries_new RENAME TO automation_deliveries",
      ],
    };

    expect(() => assertSafeMigrationDefinition(safeMigration, "sqlite")).not.toThrow();
    expect(() => assertSafeMigrationDefinition(safeMigration, "postgres")).not.toThrow();
  });
});
