import type { MigrationDefinition } from "./migrations.js";

// Match integrationTaskState for every update path, including bulk writes and trash.
function category(row: "OLD" | "NEW") {
  return `CASE WHEN ${row}.deleted_at IS NOT NULL THEN 'removed'
    WHEN ${row}.triage_state = 'declined' THEN 'declined'
    WHEN ${row}.completed_at IS NOT NULL THEN 'done'
    WHEN ${row}.triage_state IN ('pending','snoozed') THEN 'triage' ELSE 'open' END`;
}

export function taskDeliveryMigration(pg: boolean): MigrationDefinition {
  const id = pg ? "substr(replace(gen_random_uuid()::text, '-', ''),1,25)" : "substr(lower(hex(randomblob(13))),1,25)";
  const contains = (field: string, value: string) => pg
    ? `a.${field}::jsonb @> jsonb_build_array(${value}::text)`
    : `EXISTS (SELECT 1 FROM json_each(a.${field}) WHERE value = ${value})`;
  const insert = `INSERT INTO task_deliveries
      (id, app_id, app_version, task_id, task_version, occurred_at, status, attempts, available_at)
    SELECT 'evt_0' || ${id}, a.id, a.version, NEW.id, NEW.version, NEW.updated_at, 'pending', 0, NEW.updated_at
    FROM business_apps a JOIN projects p ON p.id = NEW.project_id AND p.workspace_id = a.workspace_id
    WHERE a.workspace_id = NEW.workspace_id AND a.status = 'active' AND p.deleted_at IS NULL
      AND a.id IN (SELECT app_id FROM task_source_links WHERE task_id = NEW.id)
      AND ${contains("operations_json", "'task.notify'")} AND ${contains("operations_json", "'task.read'")}
      AND ${contains("project_ids_json", "NEW.project_id")};`;
  const trigger = `CREATE TRIGGER queue_task_change AFTER UPDATE OF completed_at, deleted_at, triage_state ON tasks
    FOR EACH ROW WHEN (NEW.version > OLD.version AND NEW.triage_state <> 'merged'
      AND ${category("OLD")} <> ${category("NEW")})`;
  return { version: 81, name: "0081_task_deliveries", statements: [
    `CREATE TABLE task_deliveries (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES business_apps(id) ON DELETE CASCADE,
      app_version INTEGER NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      task_version INTEGER NOT NULL, occurred_at TEXT NOT NULL, status TEXT NOT NULL,
      attempts INTEGER NOT NULL, available_at TEXT NOT NULL, lease TEXT,
      UNIQUE(app_id, task_id, task_version))`,
    "CREATE INDEX delivery_ready ON task_deliveries(status, available_at, app_id)",
    "CREATE INDEX delivery_task ON task_deliveries(task_id)",
    "CREATE INDEX delivery_admin ON task_deliveries(app_id, app_version, status)",
    ...(pg ? [
      `CREATE FUNCTION prood_queue_task_change() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN ${insert} RETURN NEW; END; $$`,
      trigger + " EXECUTE FUNCTION prood_queue_task_change()",
    ] : [trigger + " BEGIN " + insert + " END"]),
  ] };
}
