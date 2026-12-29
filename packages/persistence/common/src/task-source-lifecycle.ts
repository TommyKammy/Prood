import { holdsTaskSourceKey, TaskSourceConflict, type TaskTriageState } from "@prood/domain";
import type { KyselyRepoContext } from "./repositories/shared.js";

// Called inside the task write transaction. The triage use case locks both tasks.
export async function syncTaskSources(ctx: KyselyRepoContext, task: {
  id: string; workspace_id: string; completed_at: string | null; triage_state: TaskTriageState;
}, mergeInto?: string | null) {
  const db = ctx.executor;
  const transfer = task.triage_state === "merged" && mergeInto;
  if (!transfer && !holdsTaskSourceKey({ completedAt: task.completed_at, triageState: task.triage_state })) return;
  const links = await db.selectFrom("task_source_links").select("app_id").distinct().where("task_id", "=", task.id).execute();
  if (!links.length) return;

  // Business app creation locks app -> task. We already hold task locks, so
  // never wait in the opposite order. A competing writer can retry the change.
  if (ctx.driver === "postgres") {
    const apps = links.map(link => link.app_id);
    const locked = await db.selectFrom("business_apps").select("id").where("id", "in", apps)
      .orderBy("id").forUpdate().skipLocked().execute();
    if (locked.length !== apps.length) throw new TaskSourceConflict();
  }

  const destination = transfer || task.id;
  if (transfer) {
    const target = await db.selectFrom("tasks").select(["workspace_id", "triage_state", "deleted_at", "completed_at"])
      .where("id", "=", transfer).executeTakeFirst();
    if (!target || target.workspace_id !== task.workspace_id || target.deleted_at || target.triage_state === "merged") {
      throw new TaskSourceConflict();
    }
    // Aliases follow the surviving task independently of per-record deduplication.
    // Flatten chains so purging an intermediate task cannot break earlier IDs.
    await db.updateTable("task_source_aliases").set({ task_id: transfer })
      .where("task_id", "=", task.id).execute();
    await db.insertInto("task_source_aliases")
      .values(links.map(link => ({ app_id: link.app_id, original_task_id: task.id, task_id: transfer })))
      .onConflict(oc => oc.columns(["app_id", "original_task_id"]).doUpdateSet({ task_id: transfer }))
      .execute();
    // Preserve the destination identity/URL, but never roll back a newer notice.
    await db.insertInto("task_source_links")
        .columns(["task_id", "app_id", "record_type", "record_id", "purpose", "record_label", "url", "source_state", "source_version"])
        .expression(db.selectFrom("task_source_links").select(eb => [
          eb.val(transfer).as("task_id"), "app_id", "record_type", "record_id", "purpose", "record_label", "url", "source_state", "source_version",
        ]).where("task_id", "=", task.id))
        .onConflict(oc => oc.columns(["app_id", "record_type", "record_id", "purpose", "task_id"])
          .doUpdateSet(eb => ({
            source_state: eb.ref("excluded.source_state"),
            source_version: eb.ref("excluded.source_version"),
          })).whereRef("excluded.source_version", ">", "task_source_links.source_version"))
        .execute();
    await db.deleteFrom("task_source_links").where("task_id", "=", task.id).execute();
    if (!holdsTaskSourceKey({ completedAt: target.completed_at, triageState: target.triage_state })) return;
  }

  const conflict = await db.selectFrom("task_source_links as own")
    .innerJoin("task_source_links as other", join => join
      .onRef("own.app_id", "=", "other.app_id").onRef("own.record_type", "=", "other.record_type")
      .onRef("own.record_id", "=", "other.record_id").onRef("own.purpose", "=", "other.purpose")
      .onRef("own.task_id", "!=", "other.task_id"))
    .innerJoin("tasks as t", "t.id", "other.task_id")
    .select("t.id").where("own.task_id", "=", destination)
    .where("t.completed_at", "is", null).where("t.triage_state", "not in", ["merged", "declined"])
    .limit(1).executeTakeFirst();
  if (conflict) throw new TaskSourceConflict();
}
