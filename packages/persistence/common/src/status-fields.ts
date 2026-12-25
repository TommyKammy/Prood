import { createSystemIdGenerator, MAX_TASK_PROJECT_HOPS } from "@prood/application";
import { MAX_CUSTOM_FIELDS_PER_PROJECT, MAX_CUSTOM_FIELD_OPTIONS, MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH,
  type CustomFieldOptionColor, type CustomFieldOptionDefinition } from "@prood/domain";
import type { DbDriverKind } from "@prood/contracts";
import { sql, type Selectable } from "kysely";
import type { KyselyBackedDatabaseClient, MigrationDefinition } from "./migrations.js";
import type { ProjectStatusTable } from "./schema.js";
import type { DbExecutor } from "./repositories/shared.js";

const ids = createSystemIdGenerator();
const colors: Record<string, CustomFieldOptionColor> = { todo: "slate", in_progress: "indigo", done: "green" };

type Stage = Selectable<ProjectStatusTable>;
function issue(stages: Stage[]) {
  if (stages.length > MAX_CUSTOM_FIELD_OPTIONS) return "optionLimit";
  const names = new Set<string>();
  for (const s of stages) {
    // Legacy workflows permit "Review" and "review" (CSV matches exact case).
    // These choices are managed through the status API, not the ordinary editor.
    const key = s.name.trim();
    if (!key || s.name !== s.name.trim() || s.name.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH) return "invalidLabel";
    if (names.has(key)) return "duplicateLabel";
    names.add(key);
  }
  return null;
}

// Preserve the field a legacy board referred to before its role changes.
// Reading a board alone must never mutate shared views.
export async function pinLegacyBoardLayouts(db: DbExecutor, projectId: string, fieldId: string, now: string, driver: DbDriverKind) {
  // Layout edits use tab versions independently of the project write lock.
  const query = db.selectFrom("project_view_tabs").select(["id", "layout_json"])
    .where("project_id", "=", projectId).where("view_kind", "=", "board").orderBy("id");
  const rows = await (driver === "postgres" ? query.forUpdate() : query).execute();
  for (const row of rows) {
    if (!row.layout_json) continue;
    let layout;
    try { layout = JSON.parse(row.layout_json); } catch { continue; }
    if (layout?.groupBy !== "status" && layout?.subGroupBy !== "status") continue;
    if (layout.groupBy === "status") {
      layout.groupBy = "custom_field";
      layout.groupByFieldId = fieldId;
    }
    if (layout.subGroupBy === "status") {
      layout.subGroupBy = "custom_field";
      layout.subGroupByFieldId = fieldId;
    }
    await db.updateTable("project_view_tabs").set({
      layout_json: JSON.stringify(layout),
      version: sql<number>`version + 1`, updated_at: now,
    }).where("id", "=", row.id).execute();
  }
}

// Run under the project write lock or the migration's database locks. Legacy
// IDs remain stable foreign keys for integrations, rules and historical URLs.
export async function syncStatusDefinition(db: DbExecutor, projectId: string, now: string, driver: DbDriverKind,
  tint?: { id: string; color?: CustomFieldOptionColor }) {
  const stages = await db.selectFrom("project_statuses").selectAll().where("project_id", "=", projectId)
    .orderBy("position").orderBy("id").execute();
  const error = issue(stages);
  if (error) throw new Error("Invalid workflow options: " + error);
  const current = await db.selectFrom("custom_field_definitions").select(["id", "options_json"])
    .where("project_id", "=", projectId).where("status_role", "=", 1).executeTakeFirst();
  if (!stages.length) {
    // Deleting the last choice via the legacy API retires the empty definition.
    // Detaching a populated field is instead handled by changeStatusRole.
    if (current) {
      await pinLegacyBoardLayouts(db, projectId, current.id, now, driver);
      await db.updateTable("custom_field_definitions")
        .set({ status_role: 0, deleted_at: now, updated_at: now, version: sql<number>`version + 1` })
        .where("id", "=", current.id).execute();
    }
    return;
  }
  const previous: CustomFieldOptionDefinition[] = JSON.parse(current?.options_json ?? "[]");
  const fieldId = current?.id ?? ids.next("cfd");
  const options = stages.map((s, position) => ({
    id: s.option_id ?? ids.next("cfo"), label: s.name, position,
    color: (tint?.id === s.id ? tint.color : undefined) ??
      previous.find(o => o.id === s.option_id)?.color ?? colors[s.category] ?? "slate",
    archived: false,
  }));
  const options_json = JSON.stringify(options);
  if (current) {
    if (current.options_json !== options_json) await db.updateTable("custom_field_definitions")
      .set({ options_json, version: sql<number>`version + 1`, updated_at: now }).where("id", "=", fieldId).execute();
  } else {
    await db.insertInto("custom_field_definitions").values({
      id: fieldId, project_id: projectId, workspace_id: stages[0]!.workspace_id, status_role: 1,
      name: "Status", description: "", field_type: "single_select", unit: null, library_field_id: null,
      options_json, position: 0, required: 0, version: 1, created_at: now, updated_at: now, deleted_at: null,
    }).execute();
  }
  for (const [i, stage] of stages.entries()) {
    if (!stage.option_id) await db.updateTable("project_statuses").set({ field_id: fieldId, option_id: options[i]!.id })
      .where("id", "=", stage.id).execute();
    else if (stage.field_id !== fieldId) throw new Error("Inconsistent status mapping");
  }
}

async function inspect(db: DbExecutor) {
  const stages = await db.selectFrom("project_statuses").selectAll().orderBy("project_id").orderBy("position").execute();
  const groups = new Map<string, Stage[]>();
  for (const s of stages) {
    const group = groups.get(s.project_id) ?? [];
    group.push(s);
    groups.set(s.project_id, group);
  }
  const counts = new Map<string, number>();
  const collisions = new Set<string>();
  let deletedFields = 0;
  for (const f of await db.selectFrom("custom_field_definitions").select(["project_id", "name", "deleted_at"]).execute()) {
    if (f.deleted_at !== null) { deletedFields++; continue; }
    counts.set(f.project_id, (counts.get(f.project_id) ?? 0) + 1);
    if (["status", "ステータス"].includes(f.name.trim().toLowerCase())) collisions.add(f.project_id);
  }
  const blockers: { projectId: string; reason: string }[] = [];
  for (const [projectId, options] of groups) {
    const reason = (counts.get(projectId) ?? 0) >= MAX_CUSTOM_FIELDS_PER_PROJECT ? "fieldLimit" : issue(options);
    if (reason) blockers.push({ projectId, reason });
  }
  const mismatches = await sql<{ n: number }>`WITH RECURSIVE scope(id, workspace_id, project_id, depth) AS (
    SELECT t.id, t.workspace_id, p.id, 0 FROM tasks t JOIN projects p ON t.project_id = p.id AND p.workspace_id = t.workspace_id
    UNION ALL SELECT c.id, c.workspace_id, s.project_id, s.depth + 1 FROM tasks c JOIN scope s
      ON s.id = c.parent_task_id AND c.workspace_id = s.workspace_id
    WHERE c.project_id IS NULL AND s.depth + 1 < ${MAX_TASK_PROJECT_HOPS}
  ) SELECT count(*) AS n FROM tasks t LEFT JOIN scope ON scope.id = t.id
    LEFT JOIN project_statuses s ON s.id = t.status_id AND s.project_id = scope.project_id AND s.workspace_id = t.workspace_id
    WHERE t.status_id IS NOT NULL AND s.id IS NULL`.execute(db);
  const invalidTasks = Number(mismatches.rows[0]!.n);
  const wrongOwner = await db.selectFrom("project_statuses as s").innerJoin("projects as p", "p.id", "s.project_id")
    .select("s.project_id").whereRef("s.workspace_id","!=","p.workspace_id").distinct().execute();
  for (const row of wrongOwner) blockers.push({ projectId: row.project_id, reason: "workspaceMismatch" });
  const assigned = await db.selectFrom("tasks").select(sql<number>`count(*)`.as("n")).where("status_id", "is not", null).executeTakeFirstOrThrow();
  return { groups, report: { projects: groups.size, options: stages.length, assigned: Number(assigned.n),
    sameNameProjects: collisions.size, deletedFields, invalidTasks, blockers } };
}

export async function readStatusFieldPreflight(client: Pick<KyselyBackedDatabaseClient, "driver" | "kysely">) {
  return client.kysely.transaction().execute(async tx => {
    if (client.driver === "postgres") {
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx);
      await sql`SET LOCAL row_security = off`.execute(tx);
    }
    const latest = await tx.selectFrom("prood_schema_migrations").select("version").orderBy("version","desc").executeTakeFirst();
    if (Number(latest?.version) !== 67) throw new Error("Expected schema v67");
    return (await inspect(tx)).report;
  });
}

// Only the status token array is translated. Unknown tokens and independent
// fields, including lookalike strings in text filters, survive unchanged.
export function translateStatusTokens(raw: string, mapping: ReadonlyMap<string, string>) {
  let filters;
  try { filters = JSON.parse(raw); } catch { return raw; }
  if (!Array.isArray(filters?.status) || !filters.status.some((id: string) => mapping.has(id))) return raw;
  filters.status = [...new Set(filters.status.map((id: string) => mapping.get(id) ?? id))];
  return JSON.stringify(filters);
}

export async function migrateStatusFilters(
  db: DbExecutor, projectId: string, mapping: ReadonlyMap<string, string>,
  deletion?: { fieldId: string; last: boolean; updatedAt: string },
) {
  const tabs = await db.selectFrom("project_view_tabs").select(["id","filter_json"])
    .where("project_id","=",projectId).execute();
  for (const tab of tabs) {
    let next = translateStatusTokens(tab.filter_json, mapping);
    // A promoted field may already have filters saved in the ordinary cf form.
    if (deletion && next.includes(deletion.fieldId)) {
      let filters;
      try { filters = JSON.parse(next); } catch { continue; }
      if (Array.isArray(filters?.cf)) {
        const prefix = deletion.fieldId + ":";
        const rewritten = filters.cf.flatMap((token: unknown) => {
          if (typeof token !== "string" || !token.startsWith(prefix)) return [token];
          if (deletion.last) return [];
          const value = mapping.get(token.slice(prefix.length).trim());
          return [value ? prefix + (value === "none" ? "__empty__" : value) : token];
        });
        if (JSON.stringify(rewritten) !== JSON.stringify(filters.cf)) {
          if (rewritten.length) filters.cf = [...new Set(rewritten)];
          else delete filters.cf;
          next = JSON.stringify(filters);
        }
      }
    }
    // Cutover and rebinding are ID translations only. Deleting a choice
    // changes what a tab matches, so invalidate stale writers on affected tabs.
    if (next !== tab.filter_json) await db.updateTable("project_view_tabs").set({
      filter_json: next,
      ...(deletion ? { version: sql<number>`version + 1`, updated_at: deletion.updatedAt } : {}),
    }).where("id","=",tab.id).execute();
  }
}

export const statusFieldMigration: MigrationDefinition = {
  version: 68, name: "0068_status_single_select", statements: [],
  async up({ db, driver }) {
    if (driver === "postgres") {
      await sql`SET LOCAL row_security = off`.execute(db);
      await sql`LOCK TABLE projects, project_statuses, tasks, custom_field_definitions, task_custom_field_values, project_view_tabs IN SHARE ROW EXCLUSIVE MODE`.execute(db);
    }
    const { groups, report } = await inspect(db);
    if (report.invalidTasks || report.blockers.length) throw new Error("Status migration blocked. Run admin status-field-preflight on v67.");
    await sql`ALTER TABLE custom_field_definitions ADD COLUMN status_role INTEGER NOT NULL DEFAULT 0
      CHECK (status_role = 0 OR (status_role = 1 AND field_type = 'single_select' AND required = 0 AND deleted_at IS NULL))`.execute(db);
    await sql`CREATE UNIQUE INDEX one_status_field ON custom_field_definitions(project_id) WHERE status_role = 1`.execute(db);
    // A regular field named Status remains independent, even on restoration.
    await sql`DROP INDEX custom_field_defs_active_name_idx`.execute(db);
    await sql`CREATE UNIQUE INDEX custom_field_defs_active_name_idx ON custom_field_definitions(project_id, lower(name))
      WHERE deleted_at IS NULL AND status_role = 0`.execute(db);
    await sql`ALTER TABLE project_statuses ADD COLUMN field_id TEXT REFERENCES custom_field_definitions(id) ON DELETE CASCADE`.execute(db);
    await sql`ALTER TABLE project_statuses ADD COLUMN option_id TEXT`.execute(db);
    await sql`CREATE UNIQUE INDEX status_field_mapping ON project_statuses(field_id, option_id)`.execute(db);
    for (const [id, stages] of groups) {
      await syncStatusDefinition(db, id, stages[0]!.created_at, driver);
      const links = await db.selectFrom("project_statuses").select(["id", "option_id"]).where("project_id","=",id).execute();
      await migrateStatusFilters(db, id, new Map(links.map(s => [s.id, s.option_id!])));
    }
    await sql`INSERT INTO task_custom_field_values (task_id, field_id, option_id, workspace_id, project_id, updated_at)
      SELECT t.id, s.field_id, s.option_id, t.workspace_id, s.project_id, t.updated_at
      FROM tasks t JOIN project_statuses s ON s.id = t.status_id`.execute(db);
    const verified = await sql<{ n: number }>`SELECT COUNT(*) AS n FROM tasks t JOIN project_statuses s ON s.id = t.status_id
      JOIN task_custom_field_values v ON v.task_id = t.id AND v.field_id = s.field_id AND v.option_id = s.option_id
        AND v.workspace_id = t.workspace_id AND v.project_id = s.project_id`.execute(db);
    if (Number(verified.rows[0]!.n) !== report.assigned) throw new Error("Status value verification failed");
    await db.updateTable("tasks").set({ status_id: null }).where("status_id","is not",null).execute();
  },
};
