import { isValidEntityId } from "@prood/domain";
import { sql } from "kysely";
import { auditProjection, auditTarget } from "./audit-projection.js";
import type { MigrationDefinition } from "./migrations.js";
import type { KyselyRepoContext } from "./repositories/shared.js";
import type { OutboxEventTable, ProodDatabase } from "./schema.js";

// Existing activity/automation readers need the event-time snapshot, whereas
// the audit worker must always claim the projected outbox row directly.
export function businessEvents({ executor, schemaCapabilities }: KyselyRepoContext) {
  const base = executor.selectFrom("outbox_events as o");
  if (schemaCapabilities?.hasBusinessEvents === false) return base.selectAll();
  return base.leftJoin("business_event_data as b", "b.event_id", "o.event_id")
    .select([
      "o.id", "o.event_id", "o.schema_version", "o.workspace_id", "o.project_id",
      "o.event_type", "o.action", "o.outcome", "o.actor_user_id", "o.actor_type", "o.channel",
      "o.target_type", "o.target_id", "o.reason_code", "o.occurred_at", "o.delivery_status",
      "o.attempts", "o.lease_owner", "o.lease_expires_at", "o.next_attempt_at", "o.delivered_at",
      "o.last_error", "o.created_at",
      sql<string>`coalesce(b.snapshot_json, o.payload_json)`.as("payload_json"),
    ]);
}

export function businessSnapshot(
  type: string, eventId: string, target: string | null, data: unknown, original: string, projected: string,
): ProodDatabase["business_event_data"] | undefined {
  if (original === projected || /^(auth\.|user\.password|workspace\.invitation|ai\.settings\.)/.test(type)
      || type === "task.purged" || type === "note.purged") return;
  const payload = data as Record<string, unknown> | null;
  // Notification suppression is recorded after the subtree is gone.
  if (type === "notification.email.suppressed" && payload?.purged === true) return;
  const subject = [target, payload?.taskId, payload?.noteId].find((id): id is string =>
    typeof id === "string" && (isValidEntityId("tsk", id) || isValidEntityId("not", id)));
  return { event_id: eventId, subject_id: subject ?? null, snapshot_json: original };
}

export async function purgeBusinessSnapshots(ctx: KyselyRepoContext, ids: string[]) {
  if (ids.length && ctx.schemaCapabilities?.hasBusinessEvents !== false) {
    await ctx.executor.deleteFrom("business_event_data").where("subject_id", "in", ids).execute();
  }
}

export const businessEventMigration: MigrationDefinition = {
  version: 69,
  name: "0069_business_event_data",
  statements: [
    `CREATE TABLE business_event_data (
       event_id TEXT PRIMARY KEY REFERENCES outbox_events(event_id) ON DELETE CASCADE,
       subject_id TEXT, snapshot_json TEXT NOT NULL
     )`,
    "CREATE INDEX business_event_subject ON business_event_data(subject_id)",
  ],
  async up({ db }) {
    let after: string | undefined;
    for (;;) {
      let query = db.selectFrom("outbox_events")
        .select(["event_id", "event_type", "target_id", "payload_json", "last_error"]);
      if (after !== undefined) query = query.where("event_id", ">", after);
      const rows: Pick<OutboxEventTable, "event_id" | "event_type" | "target_id" | "payload_json" | "last_error">[] =
        await query.orderBy("event_id").limit(200).execute();
      if (!rows.length) break;
      for (const row of rows) {
        const data: unknown = JSON.parse(row.payload_json);
        const projected = JSON.stringify(auditProjection(data, row.event_type));
        const snapshot = businessSnapshot(row.event_type, row.event_id, row.target_id, data, row.payload_json, projected);
        if (snapshot) await db.insertInto("business_event_data").values(snapshot).execute();
        await db.updateTable("outbox_events").set({
          payload_json: projected, target_id: auditTarget(row.target_id, row.event_type),
          last_error: row.last_error === null ? null : "DELIVERY_FAILED",
        }).where("event_id", "=", row.event_id).execute();
      }
      after = rows[rows.length - 1]!.event_id;
    }
    await db.deleteFrom("business_event_data").where("subject_id", "in",
      db.selectFrom("outbox_events").select("target_id")
        .where("event_type", "in", ["task.purged", "note.purged"]).where("target_id", "is not", null),
    ).execute();
  },
};
