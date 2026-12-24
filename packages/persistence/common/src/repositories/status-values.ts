import { sql } from "kysely";
import type { StatusId } from "@prood/domain";
import { IN_CLAUSE_BATCH_SIZE, type KyselyRepoContext } from "./shared.js";

// The compatibility ID is a projection. The legacy column is used only by
// repositories explicitly opened against a pre-v68 migration target.
export function statusExpression(enabled = true) {
  return enabled ? sql<string | null>`(SELECT st.id FROM task_custom_field_values sv
    JOIN project_statuses st ON st.field_id = sv.field_id AND st.option_id = sv.option_id
      AND st.project_id = sv.project_id AND st.workspace_id = sv.workspace_id
    WHERE sv.task_id = tasks.id AND sv.workspace_id = tasks.workspace_id
      AND (tasks.project_id IS NULL OR tasks.project_id = sv.project_id))`
    : sql<string | null>`tasks.status_id`;
}

export const isStatusValue = sql<boolean>`EXISTS (SELECT 1 FROM custom_field_definitions d
  WHERE d.id = task_custom_field_values.field_id AND d.status_role = 1)`;

export function statusFieldsEnabled(ctx: KyselyRepoContext) {
  return ctx.schemaCapabilities?.hasStatusFields !== false;
}

// Always part of the task mutation's transaction. Inheriting subtasks have a
// null project_id, so the checked status mapping supplies the effective owner.
export async function setStatusValues(ctx: KyselyRepoContext, taskIds: readonly string[],
  statusId: StatusId | null, updatedAt: string) {
  if (!statusFieldsEnabled(ctx) || !taskIds.length) return;
  const db = ctx.executor;
  const mapping = statusId ? await db.selectFrom("project_statuses")
    .select(["field_id","option_id","workspace_id","project_id"]).where("id","=",statusId).executeTakeFirstOrThrow() : null;
  if (mapping && (!mapping.field_id || !mapping.option_id)) throw new Error("Missing status field mapping");
  for (let i = 0; i < taskIds.length; i += IN_CLAUSE_BATCH_SIZE) {
    const chunk = taskIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
    await db.deleteFrom("task_custom_field_values").where("task_id","in",chunk)
      .where(isStatusValue).execute();
    if (!mapping) continue;
    const inserted = await db.insertInto("task_custom_field_values")
      .columns(["task_id","workspace_id","project_id","field_id","option_id","updated_at"])
      .expression(db.selectFrom("tasks").select(["id as task_id","workspace_id",
        sql<string>`${mapping.project_id}`.as("project_id"), sql<string>`${mapping.field_id}`.as("field_id"),
        sql<string>`${mapping.option_id}`.as("option_id"), sql<string>`${updatedAt}`.as("updated_at")])
        .where("id","in",chunk).where("workspace_id","=",mapping.workspace_id)
        .where(eb => eb.or([eb("project_id","=",mapping.project_id), eb("project_id","is",null)])))
      .executeTakeFirstOrThrow();
    if (Number(inserted.numInsertedOrUpdatedRows) !== chunk.length) throw new Error("Invalid status field owner");
  }
}
