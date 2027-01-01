import { sql, type AliasedExpression, type Kysely } from "kysely";
import type { TaskActivityRecord } from "@prood/application";
import { businessEvents } from "./business-events.js";
import type { MigrationDefinition } from "./migrations.js";
import type { ProodDatabase, OutboxEventTable } from "./schema.js";
import type { KyselyRepoContext } from "./repositories/shared.js";

type Activity = ProodDatabase["task_activity_events"];

// Retain only task history. Do not extend the lifetime of e.g. comment bodies,
// notification previews, AI inputs, delivery state or the audit archive.
function projectActivity(row: OutboxEventTable): Activity | undefined {
  const { id, workspace_id, event_id, event_type, action, actor_user_id, target_type, target_id, occurred_at } = row;
  // The operation receipt is audit-only. The task mutation emits its own activity.
  if (event_type === "business_app.operation.succeeded") return;
  // This audit type lacks a .denied suffix. Email suppressions still belong in history.
  if (event_type === "task.custom_fields.update" && row.outcome === "denied") return;
  if (!workspace_id || event_type.startsWith("note.") || event_type.endsWith(".denied") ||
      event_type === "inbox.created" || event_type === "inbox.updated" ||
      event_type === "task.purged") return;
  const data = JSON.parse(row.payload_json);
  // Post-purge suppressions have only an audit projection (no business snapshot).
  if (event_type === "notification.email.suppressed" && !data?.emailNotificationId) return;
  if (!(target_type === "task" && target_id) && !data?.taskId &&
      !Array.isArray(data?.taskIds) && !Array.isArray(data?.deletedDescendantIds)) return;
  const fields = [
    "taskId", "taskIds", "taskVersion", "version", "commentId", "approvalId", "status", "decision",
    "deletedBatchId", "deletedDescendantIds", "fromProjectId", "projectId", "issueKey",
    "operationId", "bulkAction", "count", "noteId", "attachmentId", "ownerId",
  ];
  if (event_type.startsWith("task.")) fields.push("changes", "before", "after", "taskTransitions");
  const payload_json = JSON.stringify(Object.fromEntries(fields.filter(key => data?.[key] !== undefined)
    .map(key => [key, data[key]])));
  // The legacy activity list also includes comment/reaction events omitted from the timeline.
  const task_id = typeof data?.taskId === "string" ? data.taskId : target_type === "task" ? target_id : null;
  return { id, workspace_id, task_id, event_id, event_type, action, actor_user_id, target_type, target_id, occurred_at, payload_json };
}

export async function saveActivity(db: Kysely<ProodDatabase>, event: OutboxEventTable) {
  const row = projectActivity(event);
  if (row) await db.insertInto("task_activity_events").values(row).execute();
  return row;
}

// A v73 purge removed timeline links but intentionally kept IDs in the audit
// envelope. For shared events only the surviving links are authoritative.
async function migrateBatch(db: Kysely<ProodDatabase>, batch: OutboxEventTable[]) {
  const candidates = batch.map(projectActivity).filter((row): row is Activity => !!row);
  if (!candidates.length) return;
  const links = await db.selectFrom("timeline_task_events")
    .select(["workspace_id", "event_id", "task_id"])
    .where("event_id", "in", candidates.map(row => row.event_id)).execute();
  const keyOf = (row: { workspace_id: string; event_id: string }) =>
    JSON.stringify([row.workspace_id, row.event_id]);
  const memberships = new Map<string, Set<string>>();
  for (const link of links) {
    const key = keyOf(link);
    const group = memberships.get(key) ?? new Set<string>();
    group.add(link.task_id);
    memberships.set(key, group);
  }
  // Comments and reactions appear only in the activity list. Check their
  // parent directly, including soft-deleted tasks that may still be restored.
  const directIds = candidates.flatMap(row => row.task_id && !memberships.has(keyOf(row)) ? [row.task_id] : []);
  const tasks = directIds.length ? await db.selectFrom("tasks").select(["id", "workspace_id"])
    .where("id", "in", directIds).execute() : [];
  const parents = new Map(tasks.map(task => [task.id, task.workspace_id]));
  const rows: Activity[] = [];
  for (const row of candidates) {
    const linked = memberships.get(keyOf(row));
    if (!linked) {
      if (row.task_id && parents.get(row.task_id) === row.workspace_id) rows.push(row);
      continue;
    }
    const data = JSON.parse(row.payload_json);
    const subjects = [row.task_id, row.target_type === "task" ? row.target_id : null,
      ...(Array.isArray(data.taskIds) ? data.taskIds : []),
      ...(Array.isArray(data.deletedDescendantIds) ? data.deletedDescendantIds : [])];
    const known = new Set(subjects.filter(Boolean));
    if (known.size !== linked.size || subjects.some(id => id && !linked.has(id))) {
      rows.push({ ...row, task_id: null, target_id: null, payload_json: JSON.stringify({ taskIds: [...linked].sort() }) });
    } else {
      rows.push(row);
    }
  }
  if (rows.length) await db.insertInto("task_activity_events").values(rows).execute();
}

export function activityEvents(ctx: KyselyRepoContext): AliasedExpression<Omit<Activity, "workspace_id" | "task_id"> & { workspace_id: string | null }, "e"> {
  if (ctx.schemaCapabilities?.hasTaskActivity === false) return businessEvents(ctx).as("e");
  return ctx.executor.selectFrom("task_activity_events").selectAll().as("e");
}

export function toActivity(row: Omit<Activity, "workspace_id" | "task_id">): TaskActivityRecord {
  return {
    id: row.id as TaskActivityRecord["id"], eventId: row.event_id as TaskActivityRecord["eventId"],
    actorUserId: row.actor_user_id as TaskActivityRecord["actorUserId"], eventType: row.event_type,
    action: row.action, targetType: row.target_type, targetId: row.target_id,
    occurredAt: row.occurred_at, payload: JSON.parse(row.payload_json),
  };
}

export const taskActivityMigration: MigrationDefinition = {
  version: 74,
  name: "0074_task_activity_retention",
  statements: [
    `CREATE TABLE task_activity_events (
      event_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, task_id TEXT, id TEXT NOT NULL,
      event_type TEXT NOT NULL, action TEXT NOT NULL, actor_user_id TEXT,
      target_type TEXT NOT NULL, target_id TEXT, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL
    )`,
    "CREATE INDEX task_activity_workspace ON task_activity_events(workspace_id, task_id, occurred_at, id)",
    `CREATE TABLE timeline_activity_v74 (
      workspace_id TEXT NOT NULL, task_id TEXT NOT NULL,
      event_id TEXT NOT NULL REFERENCES task_activity_events(event_id) ON DELETE CASCADE,
      occurred_at TEXT NOT NULL, event_type TEXT NOT NULL,
      PRIMARY KEY (workspace_id, task_id, event_id)
    )`,
  ],
  async up({ db }) {
    // Only surviving business data is eligible. Never rehydrate from audit backups.
    let after: string | undefined;
    for (;;) {
      let query = db.selectFrom(businessEvents({ executor: db }).as("e")).selectAll();
      if (after !== undefined) query = query.where("event_id", ">", after);
      const batch = await query.orderBy("event_id").limit(80).execute();
      await migrateBatch(db, batch);
      if (batch.length < 80) break;
      after = batch[batch.length - 1]!.event_id;
    }
    await sql`INSERT INTO timeline_activity_v74
      SELECT t.workspace_id, t.task_id, t.event_id, t.occurred_at, t.event_type
      FROM timeline_task_events t JOIN task_activity_events a
      ON a.event_id=t.event_id AND a.workspace_id=t.workspace_id`.execute(db);
    await sql`DROP TABLE timeline_task_events`.execute(db);
    await sql`ALTER TABLE timeline_activity_v74 RENAME TO timeline_task_events`.execute(db);
    await sql`CREATE INDEX timeline_event_page ON timeline_task_events(workspace_id, task_id, occurred_at, event_id)`.execute(db);
    await sql`CREATE INDEX timeline_event_source ON timeline_task_events(event_id)`.execute(db);
  },
};
