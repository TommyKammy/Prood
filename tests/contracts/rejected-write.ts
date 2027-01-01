import { createHash } from "node:crypto";
import { expect } from "vitest";
import type { KyselyBackedDatabaseClient, ProodDatabase } from "@prood/persistence-common";

// Use only with isolated, idle fixtures. A concurrent winner legitimately changes these tables.
const effects = [
  "realtime_events", "task_activity_events", "timeline_task_events", "inbox_items",
  "email_notifications", "user_notification_preferences", "automation_deliveries",
  "workflow_deliveries", "task_deliveries", "idempotency_records",
] as const;

export const noteTargets = ["notes", "note_revisions", "attachments"] as const;
export const taskTargets = [
  "tasks", "task_project_placements", "task_issue_keys", "task_custom_field_values",
  "task_custom_field_multi_options", "task_recurrences", "task_recurrence_runs",
  "task_followers", "task_dependencies",
] as const;
export const fieldTargets = [
  ...taskTargets, "custom_field_definitions", "workspace_custom_fields", "project_statuses",
  "project_view_tabs", "project_tab_settings",
] as const;
export const approvalTargets = [
  ...taskTargets, "task_approvals", "task_approval_answers", "task_approval_assignees",
  "task_approval_receipts", "approval_operations", "approval_operation_changes",
  "task_approval_reassignments", "approval_delegations", "workflow_command_results",
  "approval_operation_reflections", "approval_snapshots", "approval_command_results",
] as const;

// Compare complete rows, including updates that keep IDs and counts unchanged.
// Keep payloads (comments, notes, notification text) out of assertion output.
function fingerprint(rows: unknown[]) {
  const encoded = rows.map(row => JSON.stringify(row, (_, value) =>
    typeof value === "bigint" ? { bigint: String(value) } : value)).sort();
  return { count: rows.length, digest: createHash("sha256").update(JSON.stringify(encoded)).digest("hex") };
}

export async function mutationState(db: KyselyBackedDatabaseClient, targets: readonly (keyof ProodDatabase)[]) {
  const sql = db.kysely;
  const state: Record<string, ReturnType<typeof fingerprint>> = {};
  for (const table of new Set([...targets, ...effects])) {
    state[table] = fingerprint(await sql.selectFrom(table).selectAll().execute());
  }
  // Rejection audit entries are legitimate. Only successful audit rows and their
  // linked business snapshots belong in the success comparison.
  state.outbox_events = fingerprint(await sql.selectFrom("outbox_events").selectAll()
    .where("outcome", "=", "succeeded").execute());
  state.business_event_data = fingerprint(await sql.selectFrom("business_event_data")
    .innerJoin("outbox_events", "outbox_events.event_id", "business_event_data.event_id")
    .selectAll("business_event_data").where("outbox_events.outcome", "=", "succeeded").execute());
  return state;
}

type Denial = {
  workspace_id: string | null;
  event_type: string;
  actor_user_id: string | null;
  channel: "web" | "mcp" | "api";
  target_id: string | null;
  reason_code: string;
};

// A prior denial must neither satisfy a new request nor be overwritten.
// Compare the immutable receipt fields, without printing the audit payload.
async function deniedEvents(db: KyselyBackedDatabaseClient) {
  return db.kysely.selectFrom("outbox_events")
    .select(["event_id", "workspace_id", "event_type", "actor_user_id", "channel",
      "target_id", "reason_code", "outcome"])
    .where("outcome", "=", "denied").execute();
}

export async function guardRejectedWrite(
  db: KyselyBackedDatabaseClient,
  targets: readonly (keyof ProodDatabase)[],
  // null explicitly requires zero denial events. Omission only compares business effects.
  expected?: Denial | null,
) {
  const receipts = expected !== undefined ? await deniedEvents(db) : [];
  const ids = new Set(receipts.map(row => row.event_id));
  const prior = fingerprint(receipts);
  const before = await mutationState(db, targets);
  return async () => {
    expect(await mutationState(db, targets)).toEqual(before);
    if (expected === null) {
      expect(fingerprint(await deniedEvents(db))).toEqual(prior);
    } else if (expected) {
      const after = await deniedEvents(db);
      expect(fingerprint(after.filter(row => ids.has(row.event_id)))).toEqual(prior);
      expect(after.filter(row => !ids.has(row.event_id))).toEqual([{
        ...expected, outcome: "denied", event_id: expect.any(String),
      }]);
    }
  };
}
