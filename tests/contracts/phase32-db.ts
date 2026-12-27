import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSystemIdGenerator } from "@prood/application";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { createPostgresDatabase, createPostgresSchema, dropPostgresSchema } from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";

export const driver = process.env.PROOD_TEST_DB;
if (driver !== "sqlite" && driver !== "postgres") throw new Error("Set PROOD_TEST_DB");

export async function isolated(run: (db: KyselyBackedDatabaseClient, env: NodeJS.ProcessEnv) => Promise<void>) {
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

export const now = "2026-12-13T00:00:00.000Z";

export async function seed(db: KyselyBackedDatabaseClient) {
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
  const admin = ids.next("usr");
  await sql.insertInto("users").values({
    id: admin, email: "operator@example.test", display_name: "Operator", disabled_at: null,
    is_instance_admin: 1, tokens_valid_after: null, created_at: now, updated_at: now,
  }).execute();
  return { workspace, project, other, done, progress, task, admin };
}
