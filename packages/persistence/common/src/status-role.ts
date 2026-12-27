import { createSystemIdGenerator, type TransactionRepositories } from "@prood/application";
import { OUTBOX_SCHEMA_VERSION, type UserId, type WorkspaceId, isValidEntityId, validateCustomFieldName, validateCustomFieldOptions,
  type CustomFieldOptionDefinition } from "@prood/domain";
import { sql } from "kysely";
import { createKyselyRepositories } from "./repositories.js";
import type { KyselyBackedDatabaseClient } from "./migrations.js";
import { migrateStatusFilters, pinLegacyBoardLayouts } from "./status-fields.js";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class InvalidPlan extends Error {
  constructor(message: string, readonly reasonCode = "INVALID_PLAN") {
    super(message);
  }
}
const action = "maintenance.statusFieldRole";

/** Offline only. A valid operator ID is required even for direct callers.
 * Never copy or erase task values. All legacy references must be mapped. */
export async function changeStatusRole(client: KyselyBackedDatabaseClient, plan: unknown, actorId: string) {
  const actor = typeof actorId === "string" && isValidEntityId("usr", actorId) ? actorId : null;
  const projectId = object(plan) && typeof plan.projectId === "string" && isValidEntityId("prj", plan.projectId)
    ? plan.projectId : null;
  const ids = createSystemIdGenerator();
  async function record(repos: TransactionRepositories, userId: UserId | null,
    workspaceId: WorkspaceId | null, reasonCode: string | null, changes: Record<string, unknown> = {}) {
    await repos.outbox.append({
      id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId, projectId: workspaceId ? projectId : null, action,
      eventType: reasonCode ? "maintenance.statusFieldRole.denied" : "maintenance.statusFieldRole.succeeded",
      outcome: reasonCode ? "denied" : "succeeded", reasonCode,
      actorType: userId ? "user" : "anonymous", actorUserId: userId, channel: "system",
      targetType: "project", targetId: projectId,
      payload: { projectId, ...(!userId && actor ? { principalId: actor } : {}), ...changes },
      occurredAt: new Date().toISOString(),
    });
  }

  let reason = "EXECUTION_FAILED";
  try {
    return await client.kysely.transaction().execute(async db => {
      const repos = createKyselyRepositories(db, error => { throw error; }, undefined, client.driver);
      const lookup = actor && db.selectFrom("users").select(["id", "is_instance_admin", "disabled_at"])
        .where("id", "=", actor);
      const operator = lookup && await (client.driver === "postgres" ? lookup.forUpdate() : lookup).executeTakeFirst();
      if (!actor || !operator || operator.disabled_at !== null || operator.is_instance_admin !== 1) {
        reason = "FORBIDDEN";
        throw new Error("Active instance administrator required");
      }
      if (!projectId || !object(plan) || !Object.hasOwn(plan, "expectedFieldId") || !Object.hasOwn(plan, "fieldId")) {
        throw new InvalidPlan("Invalid role plan");
      }
      const now = new Date().toISOString();
      if (client.driver === "postgres") {
        await sql`SET LOCAL row_security = off`.execute(db);
        await sql`LOCK TABLE projects, project_statuses, tasks, custom_field_definitions, task_custom_field_values, project_view_tabs
          IN SHARE ROW EXCLUSIVE MODE`.execute(db);
      }
      const project = await db.selectFrom("projects").selectAll().where("id","=",projectId)
        .where("deleted_at","is",null).where("archived_at","is",null).executeTakeFirst();
      if (!project) throw new InvalidPlan("Unavailable project");
      const fields = await db.selectFrom("custom_field_definitions").selectAll().where("project_id","=",projectId)
        .where("workspace_id","=",project.workspace_id).where("deleted_at","is",null).execute();
      const active = fields.find(f => f.status_role === 1);
      if ((active?.id ?? null) !== plan.expectedFieldId || plan.fieldId === plan.expectedFieldId ||
          (active && active.version !== plan.expectedVersion)) throw new InvalidPlan("Stale assignment", "VERSION_CONFLICT");
      const stages = await db.selectFrom("project_statuses").selectAll().where("project_id","=",projectId).execute();
      let renamed = false;
      if (active) {
        await pinLegacyBoardLayouts(db, projectId, active.id, now, client.driver);
        const name = validateCustomFieldName(plan.releasedName ?? active.name);
        if (!name) throw new InvalidPlan("Invalid released field name");
        renamed = name !== active.name;
        await db.updateTable("custom_field_definitions").set({ status_role: 0, name,
          updated_at: now, version: active.version + 1 }).where("id","=",active.id).execute();
      }
      // Reserve legacy foreign keys during detachment. Nulling field_id prevents
      // accidental writes from old automation, start settings and integrations.
      await db.updateTable("project_statuses").set({ field_id: null }).where("project_id","=",projectId).execute();
      if (plan.fieldId !== null) {
        const target = fields.find(f => f.id === plan.fieldId);
        if (!target || target.version !== plan.targetVersion || target.field_type !== "single_select" ||
            target.library_field_id || target.required || !object(plan.mapping)) throw new InvalidPlan("Invalid target field");
        const options: CustomFieldOptionDefinition[] = JSON.parse(target.options_json);
        const valid = validateCustomFieldOptions(options, () => { throw new InvalidPlan("Missing option ID"); }, options, "legacyWorkflow");
        if (!valid.ok || options.some(o => o.archived) || options.length !== Object.keys(plan.mapping).length)
          throw new InvalidPlan("Expected all active options");
        const invalid = await db.selectFrom("task_custom_field_values").select("task_id")
          .where("field_id", "=", target.id)
          .where(eb => eb.or([
            eb("option_id", "is", null), eb("option_id", "not in", valid.options.map(o => o.id)),
            eb("project_id", "!=", projectId), eb("workspace_id", "!=", project.workspace_id),
          ])).executeTakeFirst();
        if (invalid) throw new InvalidPlan("Invalid existing option value");
        const pending = new Map(stages.map(s => [s.id, s]));
        const tokens = new Map<string, string>();
        // Make label swaps safe under the legacy UNIQUE(project_id, name).
        const ids = createSystemIdGenerator();
        for (const s of stages) await db.updateTable("project_statuses").set({ name: ids.next("sts") })
          .where("id","=",s.id).execute();
        for (const option of valid.options) {
          const entry = plan.mapping[option.id];
          if (!object(entry)) throw new InvalidPlan("Missing option mapping");
          const stage = typeof entry.statusId === "string" ? pending.get(entry.statusId) : undefined;
          const values = { field_id: target.id, option_id: option.id, name: option.label, position: option.position, updated_at: now };
          if (stage) {
            pending.delete(stage.id);
            if (stage.option_id) tokens.set(stage.option_id, option.id);
            await db.updateTable("project_statuses").set(values).where("id","=",stage.id).execute();
          } else {
            const category = entry.category;
            if (entry.statusId !== null || (category !== "todo" && category !== "in_progress" && category !== "done"))
              throw new InvalidPlan("Unmapped legacy reference");
            await db.insertInto("project_statuses").values({ ...values, id: ids.next("sts"), category,
              created_at: now, workspace_id: project.workspace_id, project_id: projectId }).execute();
          }
        }
        if (pending.size) throw new InvalidPlan("Incomplete mapping");
        await migrateStatusFilters(db, projectId, tokens);
        await db.updateTable("custom_field_definitions").set({ status_role: 1, version: target.version + 1,
          updated_at: now }).where("id","=",target.id).execute();
      }
      await db.updateTable("projects").set({ version: sql<number>`version + 1`, updated_at: now }).where("id","=",projectId).execute();
      reason = "AUDIT_FAILED";
      await record(repos, actor, project.workspace_id as WorkspaceId, null, {
        previousFieldId: active?.id, fieldId: plan.fieldId,
        changedFields: renamed ? ["statusRole", "name"] : ["statusRole"],
        previousVersion: project.version, version: project.version + 1,
      });
      return { projectId, statusFieldId: plan.fieldId };
    });
  } catch (error) {
    // A rejected plan may already have staged writes. Record only after rollback.
    if (error instanceof InvalidPlan) reason = error.reasonCode;
    await client.uow.run(async repos => {
      const user = actor && await repos.users.findById(actor);
      const project = projectId && await repos.projects.findById(projectId);
      await record(repos, user?.id ?? null, project?.workspaceId ?? null, reason);
    });
    throw error;
  }
}
