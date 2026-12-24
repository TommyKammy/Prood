import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSystemIdGenerator, MAX_TASK_PROJECT_HOPS } from "@prood/application";
import { isTaskCompleted } from "@prood/domain";
import { buildTaskCompletionCaseSql, type KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { createPostgresDatabase, createPostgresSchema, dropPostgresSchema } from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { runAdminCli } from "@prood/server";

const driver = process.env.PROOD_TEST_DB;
if (driver !== "sqlite" && driver !== "postgres") throw new Error("Set PROOD_TEST_DB");

async function isolated(run: (db: KyselyBackedDatabaseClient, env: NodeJS.ProcessEnv) => Promise<void>) {
  if (driver === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-completion-"));
    const filePath = join(dir, "tasks.sqlite");
    const db = createSqliteDatabase({ filePath });
    try {
      await run(db, { PROOD_DB_DRIVER: driver, PROOD_SQLITE_PATH: filePath });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Missing test DATABASE_URL");
    const schema = `prood_completion_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await createPostgresSchema(connectionString, schema);
    const db = createPostgresDatabase({ connectionString, schema });
    try {
      await run(db, { PROOD_DB_DRIVER: driver, DATABASE_URL: connectionString, PROOD_PG_SCHEMA: schema });
    } finally {
      await db.close();
      await dropPostgresSchema(connectionString, schema);
    }
  }
}

async function inspect(env: NodeJS.ProcessEnv, ...args: string[]) {
  const lines: string[] = [];
  const code = await runAdminCli(["admin", "completion-preflight", ...args], {
    env, writeLine: line => lines.push(line),
  });
  expect(lines).toHaveLength(1);
  const report = JSON.parse(lines[0]!);
  return { code, report };
}

const now = "2026-12-13T00:00:00.000Z";

async function seed(db: KyselyBackedDatabaseClient) {
  const ids = createSystemIdGenerator();
  const workspace = ids.next("wks");
  const project = ids.next("prj");
  const other = ids.next("prj");
  const done = ids.next("sts");
  const progress = ids.next("sts");
  const sql = db.kysely;
  await sql.insertInto("workspaces").values({
    id: workspace, slug: "demo", name: "Workspace", created_at: now, updated_at: now,
  }).execute();
  await sql.insertInto("projects").values([project, other].map(id => ({
    id, workspace_id: workspace, name: id, description: "", kind: "general", visibility: "workspace",
    archived_at: null, created_at: now, updated_at: now,
  }))).execute();
  await sql.insertInto("project_statuses").values([done, progress].map((id, position) => ({
    id, workspace_id: workspace, project_id: project, name: id === done ? "Released" : "Done",
    category: id === done ? "done" : "in_progress", position, created_at: now, updated_at: now,
  }))).execute();
  const task = async (overrides: {
    project_id?: string | null; parent_task_id?: string; status_id?: string; completed_at?: string; deleted_at?: string;
  } = {}) => {
    const id = ids.next("tsk");
    await sql.insertInto("tasks").values({
      id, workspace_id: workspace, project_id: project, parent_task_id: null, status_id: null,
      title: "private title", description: "private description", assignee_id: null, created_by: null,
      due_on: null, completed_at: null, position: 0, subject_content_version: 1, version: 1,
      created_at: now, updated_at: now, ...overrides,
    }).execute();
    return id;
  };
  return { workspace, project, other, done, progress, task };
}

describe(`Phase 32-A1/A2 completion preflight and cutover (${driver})`, () => {
  it("requires an exact reviewed v66 inventory, rolls back stale input and never replays after cutover", () =>
    isolated(async (db, env) => {
      await db.migrate({ targetVersion: 66 });
      const { task, done, project } = await seed(db);
      const root = await task({ status_id: done });
      const child = await task({ status_id: done, parent_task_id: root, project_id: null, deleted_at: now });
      const dated = await task({ completed_at: now });
      const snapshot = () => db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute();
      const before = await snapshot();
      await expect(db.migrate()).rejects.toThrow("completion-preflight --details");
      expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(66);
      if (driver === "postgres") {
        // pg gives URL options priority over pool.options. Both admin commands
        // and the migration runner must still use the configured schema.
        const url = new URL(env.DATABASE_URL!);
        url.searchParams.set("options", "-c search_path=missing_review_schema");
        env.DATABASE_URL = url.href;
      }
      const { report } = await inspect(env, "--details");
      expect(report.review).toHaveLength(2);
      expect(report.review[1]).toMatchObject({ taskId: child, projectId: project, deleted: true, statusId: done });
      const dir = mkdtempSync(join(tmpdir(), "prood-review-"));
      const file = join(dir, "review.json");
      async function apply(rows: unknown[]) {
        writeFileSync(file, JSON.stringify(rows));
        const lines: string[] = [];
        const code = await runAdminCli(["admin", "completion-backfill", "--file", file], {
          env, writeLine: line => lines.push(line),
        });
        expect(lines).toHaveLength(1);
        return code;
      }
      try {
        const plan = report.review.map((row: object) => ({ ...row, completedAt: "2026-12-01T00:00:00Z" }));
        expect(await apply(plan.slice(0, 1))).toBe(1);
        expect(await apply([plan[0], plan[0]])).toBe(1);
        for (const stale of [{ version: 2 }, { statusId: null }, { source: "neither" }, { deleted: false }, { projectId: null },
          { completedAt: "2026-02-30T12:00:00Z" }]) {
          expect(await apply([plan[0], { ...plan[1], ...stale }])).toBe(1);
        }
        expect(await snapshot()).toEqual(before);
        expect(await apply(plan)).toBe(0);
        expect((await inspect(env)).code).toBe(0);
        const after = await snapshot();
        expect(after).toEqual(before.map(row => row.id === dated ? row : {
          ...row, completed_at: "2026-12-01T00:00:00Z", version: 2,
        }));
        expect(await db.kysely.selectFrom("outbox_events").select("id").execute()).toHaveLength(0);
        const runner = driver === "postgres"
          ? createPostgresDatabase({ connectionString: env.DATABASE_URL!, schema: env.PROOD_PG_SCHEMA! })
          : db;
        try {
          expect((await runner.migrate()).appliedVersions).toEqual([67]);
        } finally {
          if (runner !== db) await runner.close();
        }
        expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(67);
        const open = await task({ status_id: done });
        const post = await inspect(env, "--details");
        expect(await apply([{ ...post.report.review[0], completedAt: now }])).toBe(1);
        expect((await db.migrate()).appliedVersions).toEqual([]);
        expect((await snapshot()).find(t => t.id === open)).toMatchObject({ completed_at: null, version: 1 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }));

  it("fails closed on an uninitialized database and never bootstraps it", () => isolated(async (db, env) => {
    expect((await inspect(env)).code).toBe(1);
    expect((await inspect(env, "--apply")).code).toBe(1);
    if (driver === "postgres") {
      // Global introspection resolves sequences in other workers' transient schemas,
      // which may be dropped while the query runs. Only inspect our own schema.
      const tables = await db.kysely.withTables<{
        "information_schema.tables": { table_schema: string; table_name: string };
      }>().selectFrom("information_schema.tables")
        .select("table_name").where("table_schema", "=", env.PROOD_PG_SCHEMA!).execute();
      expect(tables).toEqual([]);
    } else {
      expect(await db.kysely.introspection.getTables()).toEqual([]);
      const missing = env.PROOD_SQLITE_PATH + ".missing";
      expect((await inspect({ ...env, PROOD_SQLITE_PATH: missing })).code).toBe(1);
      expect(existsSync(missing)).toBe(false);
    }
  }));

  it("retains legacy counts while active SQL and domain use only timestamps", () =>
    isolated(async (db, env) => {
      await db.migrate();
      expect(await inspect(env)).toMatchObject({ code: 0, report: { totals: { total: 0 }, groups: [] } });
      const { task, progress, done, project, workspace } = await seed(db);
      const open = await task({ status_id: progress });
      const dated = await task({ completed_at: now });
      const both = await task({ completed_at: now, status_id: done });
      expect((await inspect(env)).code).toBe(0);
      const legacy = await task({ status_id: done });
      const snapshot = () => db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute();
      const before = await snapshot();
      const rows = await db.kysely.selectFrom("tasks")
        .leftJoin("project_statuses", "project_statuses.id", "tasks.status_id")
        .select(["tasks.id", "tasks.completed_at", "project_statuses.category", buildTaskCompletionCaseSql().as("complete")])
        .execute();
      const expected = new Set<string>([dated, both]);
      for (const row of rows) {
        expect(Boolean(row.complete)).toBe(expected.has(row.id));
        expect(isTaskCompleted({ completedAt: row.completed_at }))
          .toBe(expected.has(row.id));
      }
      const totals = { total: 4, neither: 1, timestampOnly: 1, both: 1, doneOnly: 1,
        currentCompleted: 3, timestampCompleted: 2, subtasks: 0, reviewRequired: 1 };
      const summary = await inspect(env);
      expect(summary).toEqual({ code: 2, report: { driver, totals, groups: [
        { workspaceId: workspace, projectId: project, deleted: false, counts: totals },
      ] } });
      const detail = await inspect(env, "--details");
      expect(detail).toMatchObject({ code: 2, report: { totals, review: [{
        taskId: legacy, version: 1, source: "doneOnly", issue: "missingCompletedAt", deleted: false, subtask: false,
      }] } });
      for (const secret of [open, dated, both, "private title", "private description"]) {
        expect(JSON.stringify(detail)).not.toContain(secret);
      }
      expect(await inspect(env, "--details")).toEqual(detail);
      expect(await snapshot()).toEqual(before);
      expect(await db.kysely.selectFrom("outbox_events").select("id").execute()).toHaveLength(0);
    }));

  it("reports unusable timestamps while preserving the legacy SQL counts and withholding the raw values", () =>
    isolated(async (db, env) => {
      await db.migrate();
      const { task, done } = await seed(db);
      const valid = await task({ completed_at: "2024-02-29T23:30:45.123456+09:00" });
      const invalid = ["", "2026-02-30T00:00:00Z", "2026-02-28T12:00:00"];
      const ids = [];
      for (const [i, completed_at] of invalid.entries()) {
        ids.push(await task({ completed_at, ...(i === 1 ? { status_id: done } : {}) }));
      }
      const summary = await inspect(env);
      expect(summary.code).toBe(2);
      expect(summary.report.totals).toMatchObject({
        total: 4, timestampOnly: 3, both: 1, currentCompleted: 4, timestampCompleted: 4,
        doneOnly: 0, reviewRequired: 3,
      });
      const { report, code } = await inspect(env, "--details");
      expect(code).toBe(2);
      expect(report.totals).toEqual(summary.report.totals);
      expect(report.review).toHaveLength(3);
      expect(report.review).toEqual(expect.arrayContaining(ids.map(taskId =>
        expect.objectContaining({ taskId, issue: "invalidCompletedAt" }))));
      for (const secret of [valid, ...invalid.slice(1)]) expect(JSON.stringify(report)).not.toContain(secret);
    }));

  it.runIf(driver === "postgres")("rejects a partial inventory when row security applies", async context =>
    isolated(async (db, env) => {
      await db.migrate();
      const { task, done } = await seed(db);
      await task({ status_id: done });
      const execute = (sql: string) => db.kysely.executeQuery<{ rolsuper: boolean; rolbypassrls: boolean }>({
        sql, parameters: [], query: { kind: "RawNode" } as never, queryId: { queryId: "preflight-rls" },
      });
      const [role] = (await execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows;
      // The CI database owner is a superuser. Use a built-in reader for this connection only.
      if (role?.rolsuper) {
        const url = new URL(env.DATABASE_URL!);
        url.searchParams.set("options", "-c role=pg_read_all_data");
        env.DATABASE_URL = url.href;
      } else if (role?.rolbypassrls) {
        return context.skip();
      }
      expect((await inspect(env)).code).toBe(2);
      await execute("ALTER TABLE tasks ENABLE ROW LEVEL SECURITY");
      await execute("ALTER TABLE tasks FORCE ROW LEVEL SECURITY");
      const { code, report } = await inspect(env, "--details");
      expect(code).toBe(1);
      expect(report).not.toHaveProperty("totals");
      expect(report).not.toHaveProperty("review");
    }));

  it("resolves the last supported ancestor and flags the first task beyond it", () =>
    isolated(async (db, env) => {
      await db.migrate();
      const { task, project } = await seed(db);
      let parent = await task();
      for (let depth = 1; depth <= MAX_TASK_PROJECT_HOPS; depth++) {
        parent = await task({ parent_task_id: parent, project_id: null });
      }
      const { code, report } = await inspect(env, "--details");
      expect(code).toBe(2);
      expect(report.groups).toContainEqual(expect.objectContaining({
        projectId: project, counts: expect.objectContaining({ total: MAX_TASK_PROJECT_HOPS }),
      }));
      expect(report.review).toEqual([expect.objectContaining({ taskId: parent, issue: "unresolvedProject" })]);
    }));

  it("keeps deleted projects and rootless cycles in the inventory without counting any row twice", () =>
    isolated(async (db, env) => {
      await db.migrate();
      const { task, project, done } = await seed(db);
      const deleted = await task({ status_id: done });
      const a = await task({ project_id: null });
      const b = await task({ project_id: null, parent_task_id: a });
      await db.kysely.updateTable("tasks").set({ parent_task_id: b }).where("id", "=", a).execute();
      await db.kysely.updateTable("projects").set({ deleted_at: now }).where("id", "=", project).execute();
      const { report, code } = await inspect(env, "--details");
      expect(code).toBe(2);
      expect(report.totals).toMatchObject({ total: 3, reviewRequired: 3 });
      expect(report.review).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: deleted, deleted: true, issue: "missingCompletedAt" }),
        ...[a, b].map(taskId => expect.objectContaining({ taskId, issue: "unresolvedProject" })),
      ]));
    }));

  it("follows inheritance through deleted parents, respects explicit projects and flags broken references", () =>
    isolated(async (db, env) => {
      await db.migrate();
      const { task, project, other, done } = await seed(db);
      const parent = await task({ deleted_at: now, status_id: done });
      const child = await task({ parent_task_id: parent, project_id: null });
      const nested = await task({ parent_task_id: child, project_id: null, status_id: done });
      await task({ parent_task_id: child, project_id: other, completed_at: now });
      const mismatch = await task({ project_id: other, status_id: done });
      const orphan = await task({ project_id: null });
      const { report, code } = await inspect(env, "--details");
      expect(code).toBe(2);
      expect(report.totals).toMatchObject({ total: 6, subtasks: 3, reviewRequired: 4, doneOnly: 3 });
      expect(report.groups).toEqual(expect.arrayContaining([
        expect.objectContaining({ projectId: project, deleted: true, counts: expect.objectContaining({ total: 3, doneOnly: 2 }) }),
        expect.objectContaining({ projectId: other, deleted: false, counts: expect.objectContaining({ total: 2, subtasks: 1 }) }),
      ]));
      expect(report.review).toEqual(expect.arrayContaining([
        expect.objectContaining({ taskId: parent, deleted: true, issue: "missingCompletedAt" }),
        expect.objectContaining({ taskId: nested, projectId: project, deleted: true, subtask: true }),
        expect.objectContaining({ taskId: mismatch, issue: "invalidStatus" }),
        expect.objectContaining({ taskId: orphan, issue: "unresolvedProject" }),
      ]));
    }));
});
