import type { Kysely } from "kysely";
import type { ProodDatabase } from "./schema.js";
import type { MigrationDefinition } from "./migrations.js";

type Source = Pick<
  ProodDatabase["outbox_events"],
  | "event_id"
  | "workspace_id"
  | "target_type"
  | "target_id"
  | "occurred_at"
  | "event_type"
  | "payload_json"
> & Partial<Pick<ProodDatabase["outbox_events"], "outcome">>;

// Keep the projection narrow. Use the business snapshot, before audit projection.
export async function indexTimelineEvents(db: Kysely<ProodDatabase>, events: Source[]) {
  const rows: ProodDatabase["timeline_task_events"][] = [];
  for (const event of events) {
    const { workspace_id, event_id, occurred_at, event_type } = event;
    if (
      !workspace_id ||
      (event_type === "task.custom_fields.update" && event.outcome === "denied") ||
      event_type.endsWith(".denied") ||
      [
        "inbox.created",
        "inbox.updated",
        "task.comment.created",
        "task.comment.updated",
        "task.comment.deleted",
        "task.followers.updated",
        "task.reaction.updated",
        "task.comment.reaction.updated",
      ].includes(event_type)
    )
      continue;
    const payload = JSON.parse(event.payload_json);
    const ids = new Set<unknown>([event.target_type === "task" && event.target_id, payload?.taskId]);
    for (const group of [payload?.taskIds, payload?.deletedDescendantIds]) {
      if (Array.isArray(group)) for (const id of group) ids.add(id);
    }
    for (const task_id of ids) {
      if (typeof task_id === "string" && task_id) {
        rows.push({ workspace_id, task_id, event_id, occurred_at, event_type });
      }
    }
  }
  for (let i = 0; i < rows.length; i += 150) {
    await db
      .insertInto("timeline_task_events")
      .values(rows.slice(i, i + 150))
      .execute();
  }
}

export const timelineIndexMigration: MigrationDefinition = {
  version: 57,
  name: "0057_task_timeline_index",
  statements: [
    `CREATE TABLE timeline_task_events (
      workspace_id TEXT NOT NULL, task_id TEXT NOT NULL,
      event_id TEXT NOT NULL REFERENCES outbox_events(event_id) ON DELETE CASCADE,
      occurred_at TEXT NOT NULL, event_type TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, event_id)
    )`,
    "CREATE INDEX timeline_event_page ON timeline_task_events(workspace_id, task_id, occurred_at, event_id)",
    "CREATE INDEX timeline_event_source ON timeline_task_events(event_id)",
    "CREATE INDEX timeline_comment_page ON task_comments(task_id, created_at, id)",
    "CREATE INDEX timeline_deleted ON task_comments(task_id, id, version) WHERE deleted_at IS NOT NULL",
  ],
  async up({ db }) {
    let after: string | undefined;
    for (;;) {
      let query = db
        .selectFrom("outbox_events")
        .select([
          "event_id",
          "workspace_id",
          "target_type",
          "target_id",
          "occurred_at",
          "event_type",
          "outcome",
          "payload_json",
        ]);
      if (after !== undefined) query = query.where("event_id", ">", after);
      const batch = await query.orderBy("event_id").limit(250).execute();
      await indexTimelineEvents(db, batch);
      if (batch.length < 250) break;
      after = batch[batch.length - 1]!.event_id;
    }
  },
};
