import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemIdGenerator } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import {
  isPersistenceError,
  type KyselyBackedDatabaseClient,
  type MigrationDefinition,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  POSTGRES_MIGRATIONS,
} from "@prood/persistence-postgres";
import {
  createSqliteDatabase,
  SQLITE_MIGRATIONS,
} from "@prood/persistence-sqlite";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const repoRoot = resolve(import.meta.dirname, "../..");
const baseMigrations: readonly MigrationDefinition[] =
  targetDb === "sqlite" ? SQLITE_MIGRATIONS : POSTGRES_MIGRATIONS;
const maxBaseVersion = Math.max(...baseMigrations.map((m) => m.version));

interface IsolatedMigrationDb {
  readonly filePath?: string;
  readonly schema?: string;
  readonly connectionString?: string;
  openClient(migrations?: readonly MigrationDefinition[]): KyselyBackedDatabaseClient;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedMigrationDb(): Promise<IsolatedMigrationDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-mig-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    const ctx: IsolatedMigrationDb = {
      filePath,
      openClient(migrations) {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: 5000,
          maxRetryAttempts: 6,
          retryBaseDelayMs: 25,
          ...(migrations ? { migrations } : {}),
        });
        opened.push(client);
        return client;
      },
      async cleanup() {
        for (const client of opened.splice(0)) {
          await client.close();
        }
        rmSync(dir, { recursive: true, force: true });
      },
    };
    cleanups.push(() => ctx.cleanup());
    return ctx;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_mig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);
  const ctx: IsolatedMigrationDb = {
    schema,
    connectionString,
    openClient(migrations) {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        lockTimeoutMs: 10000,
        statementTimeoutMs: 15000,
        maxRetryAttempts: 6,
        retryBaseDelayMs: 25,
        ...(migrations ? { migrations } : {}),
      });
      opened.push(client);
      return client;
    },
    async cleanup() {
      for (const client of opened.splice(0)) {
        await client.close();
      }
      await dropPostgresSchema(connectionString, schema);
    },
  };
  cleanups.push(() => ctx.cleanup());
  return ctx;
}

function runNodeScript(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

describe(`Migration runner extensions (${targetDb})`, () => {
  it("matches the project profile classification against every migrated table", async () => {
    const env = await createIsolatedMigrationDb();
    const db = env.openClient();
    await db.migrate();
    // Filter in PostgreSQL itself. Global introspection can race with other
    // test workers dropping their schemas before the JS filter runs.
    const tables = env.schema
      ? await db.kysely.withTables<{
          "pg_catalog.pg_tables": { schemaname: string; tablename: string };
        }>().selectFrom("pg_catalog.pg_tables")
          .select("tablename as name")
          .where("schemaname", "=", env.schema)
          .execute()
      : await db.kysely.introspection.getTables();
    const actual = tables.map((table) => table.name);
    const profile = readFileSync(join(repoRoot, "docs/project-profile.md"), "utf8");
    const documented: string[] = [];
    for (const row of profile.split("\n")) {
      const match = /^\| (共通|SQLite|PostgreSQL) \| (正本|再生成|その他) \| [^|]+ \| (.+) \|$/.exec(row);
      if (!match || (match[1] !== "共通" && match[1]?.toLowerCase() !== targetDb)) continue;
      for (const name of match[3]!.split("、")) {
        expect(name).toMatch(/^`\w+`$/);
        documented.push(name.slice(1, -1));
      }
    }
    expect(actual.length).toBeGreaterThan(0);
    // Keep duplicates so double classification also fails.
    expect(documented.sort()).toEqual(actual.sort());
  });

  it("runs TypeScript up(ctx) data backfill inside the migration transaction and is idempotent", async () => {
    const env = await createIsolatedMigrationDb();
    const ids = createSystemIdGenerator();

    // First migrate up to base schema and seed two workspaces.
    const baseClient = env.openClient(baseMigrations);
    const baseRes = await baseClient.migrate();
    expect(baseRes.currentVersion).toBe(maxBaseVersion);

    const ws1 = ids.next("wks");
    const ws2 = ids.next("wks");
    await baseClient.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: ws1,
        slug: "alpha-ws",
        name: "Alpha Workspace",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await repos.workspaces.create({
        id: ws2,
        slug: "beta-ws",
        name: "Beta Workspace",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
    });

    let upExecutions = 0;
    const backfillMigration: MigrationDefinition = {
      version: maxBaseVersion + 1,
      name: "9001_ts_data_backfill",
      statements: [
        "CREATE TABLE mig_ws_audit (workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id), slug_upper TEXT NOT NULL)",
      ],
      async up(ctx) {
        upExecutions += 1;
        expect(ctx.driver).toBe(targetDb);
        const rows = await ctx.db
          .selectFrom("workspaces")
          .select(["id", "slug"])
          .orderBy("id", "asc")
          .execute();
        for (const row of rows) {
          await ctx.db
            .insertInto("mig_ws_audit" as never)
            .values({
              workspace_id: row.id,
              slug_upper: row.slug.toUpperCase(),
            } as never)
            .execute();
        }
      },
    };

    const nextClient = env.openClient([...baseMigrations, backfillMigration]);
    const res1 = await nextClient.migrate();
    expect(res1.appliedVersions).toEqual([maxBaseVersion + 1]);
    expect(res1.currentVersion).toBe(maxBaseVersion + 1);
    expect(upExecutions).toBe(1);

    // Second run must be a no-op (up() must NOT re-execute).
    const res2 = await nextClient.migrate();
    expect(res2.appliedVersions).toEqual([]);
    expect(res2.currentVersion).toBe(maxBaseVersion + 1);
    expect(upExecutions).toBe(1);

    const auditRows = (await nextClient.kysely
      .selectFrom("mig_ws_audit" as never)
      .select(["workspace_id", "slug_upper"] as never)
      .orderBy("slug_upper" as never, "asc")
      .execute()) as Array<{ workspace_id: string; slug_upper: string }>;
    expect(auditRows).toEqual([
      { workspace_id: ws1, slug_upper: "ALPHA-WS" },
      { workspace_id: ws2, slug_upper: "BETA-WS" },
    ]);
  });

  it("rolls back DDL and does not record version when TypeScript up(ctx) throws", async () => {
    const env = await createIsolatedMigrationDb();
    const baseClient = env.openClient(baseMigrations);
    await baseClient.migrate();

    const failingMigration: MigrationDefinition = {
      version: maxBaseVersion + 1,
      name: "9002_failing_up",
      statements: [
        "CREATE TABLE mig_should_rollback (id TEXT PRIMARY KEY)",
      ],
      async up() {
        throw new Error("simulated backfill failure");
      },
    };

    const client = env.openClient([...baseMigrations, failingMigration]);
    await expect(client.migrate()).rejects.toThrow("simulated backfill failure");

    const applied = await client.getAppliedMigrationVersions();
    expect(applied).not.toContain(maxBaseVersion + 1);
    expect(applied[applied.length - 1]).toBe(maxBaseVersion);

    // Table created before up() threw must have been rolled back atomically.
    await expect(
      client.kysely.selectFrom("mig_should_rollback" as never).selectAll().execute(),
    ).rejects.toThrow();
  });

  it("rejects migrations that attempt to DROP or RENAME protected parent tables", async () => {
    const env = await createIsolatedMigrationDb();
    const badDropClient = env.openClient([
      ...baseMigrations,
      {
        version: maxBaseVersion + 1,
        name: "9003_bad_drop_tasks",
        statements: ["DROP TABLE tasks"],
      },
    ]);
    await expect(badDropClient.migrate()).rejects.toThrow(
      /DROP protected parent table "tasks"/i,
    );

    const badRenameClient = env.openClient([
      ...baseMigrations,
      {
        version: maxBaseVersion + 1,
        name: "9004_bad_rename_projects",
        statements: ["ALTER TABLE projects RENAME TO projects_old"],
      },
    ]);
    await expect(badRenameClient.migrate()).rejects.toThrow(
      /RENAME protected parent table "projects"/i,
    );
  });

  it("enforces protected parent-table guard for SQL executed inside up(ctx) via schema, withoutPlugins, and executeQuery", async () => {
    const env = await createIsolatedMigrationDb();
    const ids = createSystemIdGenerator();

    const baseClient = env.openClient(baseMigrations);
    await baseClient.migrate();

    const wsId = ids.next("wks");
    await baseClient.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "guarded-up-ws",
        name: "Guarded Up Workspace",
        createdAt: "2026-01-01T00:00:00.000Z",
      });
    });

    const cases: Array<{
      name: string;
      disableForeignKeys?: boolean;
      expected: RegExp;
      up: NonNullable<MigrationDefinition["up"]>;
    }> = [
      {
        name: "9005_up_schema_drop_tasks",
        disableForeignKeys: targetDb === "sqlite",
        expected: /DROP protected parent table "tasks"/i,
        async up(ctx) {
          await ctx.db.schema.dropTable("tasks").execute();
        },
      },
      {
        name: "9006_up_schema_rename_projects",
        expected: /RENAME protected parent table "projects"/i,
        async up(ctx) {
          await ctx.db.schema.alterTable("projects").renameTo("projects_old").execute();
        },
      },
      {
        name: "9007_up_without_plugins_drop_users",
        expected: /DROP protected parent table "users"/i,
        async up(ctx) {
          await ctx.db.withoutPlugins().schema.dropTable("users").execute();
        },
      },
      {
        name: "9008_up_execute_query_drop_workspaces",
        expected: /DROP protected parent table "workspaces"/i,
        async up(ctx) {
          await ctx.db.executeQuery({
            sql: "DROP TABLE workspaces",
            parameters: [],
            query: {
              kind: "RawNode",
              sqlFragments: ["DROP TABLE workspaces"],
              parameters: [],
            },
          } as never);
        },
      },
    ];

    for (const testCase of cases) {
      const client = env.openClient([
        ...baseMigrations,
        {
          version: maxBaseVersion + 1,
          name: testCase.name,
          disableForeignKeys: testCase.disableForeignKeys,
          statements: [
            "CREATE TABLE mig_up_guard_rollback (id TEXT PRIMARY KEY)",
          ],
          up: testCase.up,
        },
      ]);

      await expect(client.migrate()).rejects.toThrow(testCase.expected);

      // Version must NOT be recorded and preceding DDL must be rolled back.
      const applied = await client.getAppliedMigrationVersions();
      expect(applied).not.toContain(maxBaseVersion + 1);
      await expect(
        client.kysely.selectFrom("mig_up_guard_rollback" as never).selectAll().execute(),
      ).rejects.toThrow();

      // Seeded parent data remains intact.
      const wsRows = await client.kysely
        .selectFrom("workspaces")
        .select("id")
        .where("id", "=", wsId)
        .execute();
      expect(wsRows).toHaveLength(1);

      if (targetDb === "sqlite") {
        const pragmaRes = await client.kysely.executeQuery<{ foreign_keys: number }>({
          sql: "PRAGMA foreign_keys",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: ["PRAGMA foreign_keys"], parameters: [] },
        } as never);
        expect(Number(pragmaRes.rows[0]?.foreign_keys)).toBe(1);
      }
    }
  });

  if (targetDb === "sqlite") {
    it("rebuilds a child table safely under SQLite disableForeignKeys=true and restores PRAGMA foreign_keys = ON", async () => {
      const env = await createIsolatedMigrationDb();
      const ids = createSystemIdGenerator();

      const createChildTable: MigrationDefinition = {
        version: maxBaseVersion + 1,
        name: "9010_create_child_table",
        statements: [
          "CREATE TABLE mig_child_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), label TEXT NOT NULL)",
        ],
      };

      const client1 = env.openClient([...baseMigrations, createChildTable]);
      await client1.migrate();

      const wsId = ids.next("wks");
      const projId = ids.next("prj");
      await client1.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wsId,
          slug: "fk-rebuild-ws",
          name: "FK Rebuild Workspace",
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        await repos.projects.create({
          id: projId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "FK Rebuild Project",
          description: "",
          createdAt: "2026-01-01T00:00:01.000Z",
        });
      });

      await client1.kysely
        .insertInto("mig_child_items" as never)
        .values({
          id: "child_1",
          project_id: projId,
          label: "existing-row",
        } as never)
        .execute();

      const rebuildChildMigration: MigrationDefinition = {
        version: maxBaseVersion + 2,
        name: "9011_rebuild_child_fk",
        disableForeignKeys: true,
        statements: [
          "CREATE TABLE mig_child_items_new (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, label TEXT NOT NULL, migrated INTEGER NOT NULL DEFAULT 0)",
          "INSERT INTO mig_child_items_new (id, project_id, label, migrated) SELECT id, project_id, label, 0 FROM mig_child_items",
          "DROP TABLE mig_child_items",
          "ALTER TABLE mig_child_items_new RENAME TO mig_child_items",
        ],
        async up(ctx) {
          await ctx.db
            .updateTable("mig_child_items" as never)
            .set({ migrated: 1 } as never)
            .execute();
        },
      };

      const client2 = env.openClient([
        ...baseMigrations,
        createChildTable,
        rebuildChildMigration,
      ]);
      const res = await client2.migrate();
      expect(res.appliedVersions).toEqual([maxBaseVersion + 2]);
      expect(res.currentVersion).toBe(maxBaseVersion + 2);

      // Existing data preserved and TS up() ran inside the same transaction.
      const rows = (await client2.kysely
        .selectFrom("mig_child_items" as never)
        .select(["id", "project_id", "label", "migrated"] as never)
        .execute()) as Array<{
        id: string;
        project_id: string;
        label: string;
        migrated: number;
      }>;
      expect(rows).toEqual([
        {
          id: "child_1",
          project_id: projId,
          label: "existing-row",
          migrated: 1,
        },
      ]);

      // PRAGMA foreign_keys MUST be restored to 1 on the SAME connection.
      const pragmaRes = await client2.kysely.executeQuery<{ foreign_keys: number }>({
        sql: "PRAGMA foreign_keys",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: ["PRAGMA foreign_keys"], parameters: [] },
      } as never);
      expect(Number(pragmaRes.rows[0]?.foreign_keys)).toBe(1);

      // Inserting an orphan child row MUST fail FK enforcement on the same connection.
      await expect(
        client2.kysely
          .insertInto("mig_child_items" as never)
          .values({
            id: "child_orphan",
            project_id: "prj_nonexistent_000000000000",
            label: "orphan",
            migrated: 0,
          } as never)
          .execute(),
      ).rejects.toThrow(/FOREIGN KEY/i);

      // Re-running migrate() on an already-migrated DB is a no-op and keeps FK ON.
      const resRepeat = await client2.migrate();
      expect(resRepeat.appliedVersions).toEqual([]);
      const pragmaRepeat = await client2.kysely.executeQuery<{ foreign_keys: number }>({
        sql: "PRAGMA foreign_keys",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: ["PRAGMA foreign_keys"], parameters: [] },
      } as never);
      expect(Number(pragmaRepeat.rows[0]?.foreign_keys)).toBe(1);
    });

    it("rolls back and restores PRAGMA foreign_keys = ON when PRAGMA foreign_key_check fails", async () => {
      const env = await createIsolatedMigrationDb();

      const createChildTable: MigrationDefinition = {
        version: maxBaseVersion + 1,
        name: "9020_create_child_table",
        statements: [
          "CREATE TABLE mig_fk_fail_child (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id))",
        ],
      };

      const client1 = env.openClient([...baseMigrations, createChildTable]);
      await client1.migrate();

      const brokenRebuild: MigrationDefinition = {
        version: maxBaseVersion + 2,
        name: "9021_broken_fk_rebuild",
        disableForeignKeys: true,
        statements: [
          "CREATE TABLE mig_fk_fail_child_new (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id))",
          "INSERT INTO mig_fk_fail_child_new (id, project_id) VALUES ('bad_row', 'prj_missing_0000000000000000')",
          "DROP TABLE mig_fk_fail_child",
          "ALTER TABLE mig_fk_fail_child_new RENAME TO mig_fk_fail_child",
        ],
      };

      const client2 = env.openClient([
        ...baseMigrations,
        createChildTable,
        brokenRebuild,
      ]);

      let caught: unknown;
      try {
        await client2.migrate();
      } catch (error) {
        caught = error;
      }

      expect(isPersistenceError(caught)).toBe(true);
      if (isPersistenceError(caught)) {
        expect(caught.code).toBe("FOREIGN_KEY_VIOLATION");
        expect(caught.driver).toBe("sqlite");
      }

      // Version must NOT be recorded and the corrupt row must NOT exist.
      const applied = await client2.getAppliedMigrationVersions();
      expect(applied).not.toContain(maxBaseVersion + 2);
      const rows = await client2.kysely
        .selectFrom("mig_fk_fail_child" as never)
        .selectAll()
        .execute();
      expect(rows).toEqual([]);

      // PRAGMA foreign_keys MUST still be restored to 1 in the finally block!
      const pragmaRes = await client2.kysely.executeQuery<{ foreign_keys: number }>({
        sql: "PRAGMA foreign_keys",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: ["PRAGMA foreign_keys"], parameters: [] },
      } as never);
      expect(Number(pragmaRes.rows[0]?.foreign_keys)).toBe(1);
    });
  }

  it("serializes multi-process concurrent db.migrate() calls so migrations apply exactly once", async () => {
    const env = await createIsolatedMigrationDb();
    const sqlitePkgUrl = pathToFileURL(
      resolve(repoRoot, "packages/persistence/sqlite/dist/index.js"),
    ).href;
    const pgPkgUrl = pathToFileURL(
      resolve(repoRoot, "packages/persistence/postgres/dist/index.js"),
    ).href;

    const workerScript = `
      const targetDb = process.env.PROOD_TEST_DB;
      const workerId = process.env.WORKER_ID;
      let db;
      let baseMigrations;
      if (targetDb === "sqlite") {
        const mod = await import(${JSON.stringify(sqlitePkgUrl)});
        baseMigrations = mod.SQLITE_MIGRATIONS;
        const maxBase = Math.max(...baseMigrations.map((m) => m.version));
        const extra = [
          {
            version: maxBase + 1,
            name: "9100_race_setup",
            statements: [
              "CREATE TABLE mig_race_log (id TEXT PRIMARY KEY, worker_id TEXT NOT NULL)",
              "CREATE TABLE mig_race_child (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id))",
            ],
          },
          {
            version: maxBase + 2,
            name: "9101_race_fk_rebuild_and_up",
            disableForeignKeys: true,
            statements: [
              "CREATE TABLE mig_race_child_new (id TEXT PRIMARY KEY, workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE)",
              "INSERT INTO mig_race_child_new (id, workspace_id) SELECT id, workspace_id FROM mig_race_child",
              "DROP TABLE mig_race_child",
              "ALTER TABLE mig_race_child_new RENAME TO mig_race_child",
            ],
            async up(ctx) {
              await ctx.db
                .insertInto("mig_race_log")
                .values({ id: "once_" + workerId, worker_id: workerId })
                .execute();
            },
          },
        ];
        db = mod.createSqliteDatabase({
          filePath: process.env.TEST_SQLITE_PATH,
          busyTimeoutMs: 10000,
          maxRetryAttempts: 10,
          retryBaseDelayMs: 25,
          migrations: [...baseMigrations, ...extra],
        });
      } else {
        const mod = await import(${JSON.stringify(pgPkgUrl)});
        baseMigrations = mod.POSTGRES_MIGRATIONS;
        const maxBase = Math.max(...baseMigrations.map((m) => m.version));
        const extra = [
          {
            version: maxBase + 1,
            name: "9100_race_setup",
            statements: [
              "CREATE TABLE mig_race_log (id TEXT PRIMARY KEY, worker_id TEXT NOT NULL)",
            ],
          },
          {
            version: maxBase + 2,
            name: "9101_race_up",
            statements: [],
            async up(ctx) {
              await ctx.db
                .insertInto("mig_race_log")
                .values({ id: "once_" + workerId, worker_id: workerId })
                .execute();
            },
          },
        ];
        db = mod.createPostgresDatabase({
          connectionString: process.env.DATABASE_URL,
          schema: process.env.TEST_PG_SCHEMA,
          lockTimeoutMs: 15000,
          statementTimeoutMs: 15000,
          maxRetryAttempts: 10,
          retryBaseDelayMs: 25,
          migrations: [...baseMigrations, ...extra],
        });
      }

      try {
        const res = await db.migrate();
        let fkState = null;
        if (targetDb === "sqlite") {
          const pragma = await db.kysely.executeQuery({
            sql: "PRAGMA foreign_keys",
            parameters: [],
            query: { kind: "RawNode", sqlFragments: ["PRAGMA foreign_keys"], parameters: [] },
          });
          fkState = Number(pragma.rows[0]?.foreign_keys);
        }
        process.stdout.write(JSON.stringify({ workerId, res, fkState }));
      } finally {
        await db.close();
      }
    `;

    const workerCount = 4;
    const runs = await Promise.all(
      Array.from({ length: workerCount }, (_, index) =>
        runNodeScript(workerScript, {
          PROOD_TEST_DB: targetDb,
          WORKER_ID: `w${index + 1}`,
          ...(env.filePath ? { TEST_SQLITE_PATH: env.filePath } : {}),
          ...(env.schema ? { TEST_PG_SCHEMA: env.schema } : {}),
          ...(env.connectionString ? { DATABASE_URL: env.connectionString } : {}),
        }),
      ),
    );

    for (const run of runs) {
      if (run.code !== 0) {
        throw new Error(
          `Child migration process exited with ${run.code}:\nSTDOUT: ${run.stdout}\nSTDERR: ${run.stderr}`,
        );
      }
    }

    const parsed = runs.map(
      (r) =>
        JSON.parse(r.stdout) as {
          workerId: string;
          res: { appliedVersions: number[]; currentVersion: number };
          fkState: number | null;
        },
    );

    const targetFinalVersion = maxBaseVersion + 2;
    for (const item of parsed) {
      expect(item.res.currentVersion).toBe(targetFinalVersion);
      if (targetDb === "sqlite") {
        expect(item.fkState).toBe(1);
      }
    }

    // Exactly ONE of the 4 concurrent processes must have applied the final migration.
    const appliedFinalCount = parsed.filter((item) =>
      item.res.appliedVersions.includes(targetFinalVersion),
    ).length;
    expect(appliedFinalCount).toBe(1);

    // Verify mig_race_log has strictly 1 row in the database.
    const verifyClient = env.openClient();
    const logRows = await verifyClient.kysely
      .selectFrom("mig_race_log" as never)
      .selectAll()
      .execute();
    expect(logRows).toHaveLength(1);
  });

  it("bounds migration lock waits at five seconds and restores normal query timeouts", async () => {
    if (targetDb !== "postgres") {
      return;
    }

    const env = await createIsolatedMigrationDb();
    const slowMigration: MigrationDefinition = {
      version: maxBaseVersion + 1,
      name: "9200_slow_migration_timeout_exemption",
      statements: [
        "SELECT 1 / (current_setting('lock_timeout')::interval = interval '5 seconds')::int",
        "SELECT pg_sleep(0.15)",
        "CREATE TABLE mig_timeout_exempt_check (id TEXT PRIMARY KEY)",
      ],
    };

    const client = createPostgresDatabase({
      connectionString: env.connectionString!,
      schema: env.schema!,
      maxPoolSize: 1,
      lockTimeoutMs: 50,
      statementTimeoutMs: 50,
      maxRetryAttempts: 0,
      migrations: [...baseMigrations, slowMigration],
    });
    cleanups.push(() => client.close());

    // Must complete even though pg_sleep(0.15) exceeds statementTimeoutMs (50ms).
    const res = await client.migrate();
    expect(res.appliedVersions).toContain(maxBaseVersion + 1);
    expect(res.currentVersion).toBe(maxBaseVersion + 1);

    // After the migration transaction commits, the same pooled connection must
    // automatically restore its session lock_timeout and statement_timeout.
    const timeouts = await client.kysely.executeQuery<{
      lock_timeout: string;
      statement_timeout: string;
    }>({
      queryId: { queryId: "check-session-timeouts" },
      sql: "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
      parameters: [],
      query: {
        kind: "RawNode",
        sqlFragments: [
          "SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout",
        ],
        parameters: [],
      },
    });
    expect(timeouts.rows[0]).toEqual({
      lock_timeout: "50ms",
      statement_timeout: "50ms",
    });

    await expect(
      client.kysely.executeQuery({
        queryId: { queryId: "check-statement-timeout-active" },
        sql: "SELECT pg_sleep(0.15)",
        parameters: [],
        query: {
          kind: "RawNode",
          sqlFragments: ["SELECT pg_sleep(0.15)"],
          parameters: [],
        },
      }),
    ).rejects.toThrow(/statement timeout|canceling statement/i);
  });
});
