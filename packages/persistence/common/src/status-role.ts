import { createSystemIdGenerator } from "@prood/application";
import { isValidEntityId, validateCustomFieldName, validateCustomFieldOptions,
  type CustomFieldOptionDefinition } from "@prood/domain";
import { sql } from "kysely";
import type { KyselyBackedDatabaseClient } from "./migrations.js";
import { migrateStatusFilters, pinLegacyBoardLayouts } from "./status-fields.js";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Offline role changes never copy or erase task values. Every legacy reference
 * must be explicitly mapped. While detached its ID is reserved but inactive.
 */
export async function changeStatusRole(client: KyselyBackedDatabaseClient, plan: unknown) {
  if (!object(plan) || typeof plan.projectId !== "string" || !isValidEntityId("prj", plan.projectId) ||
      !Object.hasOwn(plan, "expectedFieldId") || !Object.hasOwn(plan, "fieldId")) throw new Error("Invalid role plan");
  const projectId = plan.projectId;
  const now = new Date().toISOString();
  return client.kysely.transaction().execute(async db => {
    if (client.driver === "postgres") {
      await sql`SET LOCAL row_security = off`.execute(db);
      await sql`LOCK TABLE projects, project_statuses, tasks, custom_field_definitions, task_custom_field_values, project_view_tabs
        IN SHARE ROW EXCLUSIVE MODE`.execute(db);
    }
    const project = await db.selectFrom("projects").selectAll().where("id","=",projectId)
      .where("deleted_at","is",null).where("archived_at","is",null).executeTakeFirstOrThrow();
    const fields = await db.selectFrom("custom_field_definitions").selectAll().where("project_id","=",projectId)
      .where("workspace_id","=",project.workspace_id).where("deleted_at","is",null).execute();
    const active = fields.find(f => f.status_role === 1);
    if ((active?.id ?? null) !== plan.expectedFieldId || plan.fieldId === plan.expectedFieldId ||
        (active && active.version !== plan.expectedVersion)) throw new Error("Stale assignment");
    const stages = await db.selectFrom("project_statuses").selectAll().where("project_id","=",projectId).execute();
    if (active) {
      await pinLegacyBoardLayouts(db, projectId, active.id, now, client.driver);
      const name = validateCustomFieldName(plan.releasedName ?? active.name);
      if (!name) throw new Error("Invalid released field name");
      await db.updateTable("custom_field_definitions").set({ status_role: 0, name,
        updated_at: now, version: active.version + 1 }).where("id","=",active.id).execute();
    }
    // Reserve legacy foreign keys during detachment. Nulling field_id prevents
    // accidental writes from old automation, start settings and integrations.
    await db.updateTable("project_statuses").set({ field_id: null }).where("project_id","=",projectId).execute();
    if (plan.fieldId !== null) {
      const target = fields.find(f => f.id === plan.fieldId);
      if (!target || target.version !== plan.targetVersion || target.field_type !== "single_select" ||
          target.library_field_id || target.required || !object(plan.mapping)) throw new Error("Invalid target field");
      const options: CustomFieldOptionDefinition[] = JSON.parse(target.options_json);
      const valid = validateCustomFieldOptions(options, () => { throw new Error("Missing option ID"); }, options, "legacyWorkflow");
      if (!valid.ok || options.some(o => o.archived) || options.length !== Object.keys(plan.mapping).length)
        throw new Error("Expected all active options");
      const invalid = await db.selectFrom("task_custom_field_values").select("task_id")
        .where("field_id", "=", target.id)
        .where(eb => eb.or([
          eb("option_id", "is", null), eb("option_id", "not in", valid.options.map(o => o.id)),
          eb("project_id", "!=", projectId), eb("workspace_id", "!=", project.workspace_id),
        ])).executeTakeFirst();
      if (invalid) throw new Error("Invalid existing option value");
      const pending = new Map(stages.map(s => [s.id, s]));
      const tokens = new Map<string, string>();
      // Make label swaps safe under the legacy UNIQUE(project_id, name).
      const ids = createSystemIdGenerator();
      for (const s of stages) await db.updateTable("project_statuses").set({ name: ids.next("sts") })
        .where("id","=",s.id).execute();
      for (const option of valid.options) {
        const entry = plan.mapping[option.id];
        if (!object(entry)) throw new Error("Missing option mapping");
        const stage = typeof entry.statusId === "string" ? pending.get(entry.statusId) : undefined;
        const values = { field_id: target.id, option_id: option.id, name: option.label, position: option.position, updated_at: now };
        if (stage) {
          pending.delete(stage.id);
          if (stage.option_id) tokens.set(stage.option_id, option.id);
          await db.updateTable("project_statuses").set(values).where("id","=",stage.id).execute();
        } else {
          const category = entry.category;
          if (entry.statusId !== null || (category !== "todo" && category !== "in_progress" && category !== "done"))
            throw new Error("Unmapped legacy reference");
          await db.insertInto("project_statuses").values({ ...values, id: ids.next("sts"), category,
            created_at: now, workspace_id: project.workspace_id, project_id: projectId }).execute();
        }
      }
      if (pending.size) throw new Error("Incomplete mapping");
      await migrateStatusFilters(db, projectId, tokens);
      await db.updateTable("custom_field_definitions").set({ status_role: 1, version: target.version + 1,
        updated_at: now }).where("id","=",target.id).execute();
    }
    await db.updateTable("projects").set({ version: sql<number>`version + 1`, updated_at: now }).where("id","=",projectId).execute();
    return { projectId, statusFieldId: plan.fieldId };
  });
}
