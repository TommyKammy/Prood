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

async function verifyMinimalReceipt(
  db: KyselyBackedDatabaseClient, eventId: string, expected: Denial, minimalAction: string,
) {
  const receipt = await db.kysely.selectFrom("outbox_events")
    .select(["action", "target_type", "project_id", "payload_json"])
    .where("event_id", "=", eventId).executeTakeFirstOrThrow();
  const workspaceOnly = expected.target_id === expected.workspace_id;
  expect(receipt.action).toBe(minimalAction);
  const projectOnly = !workspaceOnly && (minimalAction === "automation.decide" || minimalAction.startsWith("project.") || minimalAction === "task.triage.decide");
  const portfolio = !workspaceOnly && minimalAction === "portfolio.projects.update";
  expect(receipt.target_type).toBe(workspaceOnly ? "workspace" : projectOnly ? "project" : portfolio ? "portfolio" : "task");
  if (projectOnly) expect(receipt.project_id).toBe(expected.target_id);
  if (workspaceOnly || portfolio) expect(receipt.project_id).toBeNull();
  // Compare only a digest on failure, so assertion output cannot disclose the submitted body.
  const allowed: Record<string, unknown> = {
    schemaVersion: 1, actorUserId: expected.actor_user_id,
    workspaceId: expected.workspace_id, projectId: receipt.project_id,
  };
  if (portfolio) allowed.portfolioId = expected.target_id;
  if (minimalAction.startsWith("task_recurrence.")) allowed.taskId = expected.target_id;
  const payload = JSON.parse(receipt.payload_json);
  expect(fingerprint([Object.entries(payload).sort()])).toEqual(fingerprint([
    Object.entries(allowed).filter(([key]) => Object.hasOwn(payload, key)).sort(),
  ]));
}

export async function guardRejectedWrite(
  db: KyselyBackedDatabaseClient,
  targets: readonly (keyof ProodDatabase)[],
  // null explicitly requires zero denial events. Omission only compares business effects.
  expected?: Denial | null,
  minimalAction?: string,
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
      const added = after.filter(row => !ids.has(row.event_id));
      expect(added).toEqual([{
        ...expected, outcome: "denied", event_id: expect.any(String),
      }]);
      if (minimalAction) await verifyMinimalReceipt(db, added[0]!.event_id, expected, minimalAction);
    }
  };
}

// Worker operations record denials in worker_audit, separately from the outbox.
// Each fixture uses a fresh principal/operation pair in the current minute.
export async function guardWorkerDenial(
  db: KyselyBackedDatabaseClient, operation: "assign" | "extend" | "register" | "grant" | "stop" | "restart",
  workspaceId: string, userId: string, targetId?: string,
) {
  const verify = await guardRejectedWrite(db, [
    "ai_workers", "worker_duties", "worker_grants", "worker_tokens", "worker_credentials",
    "worker_assignments", "worker_results", "worker_operations", ...taskTargets,
  ], null);
  const read = () => db.kysely.selectFrom("worker_audit").selectAll().execute();
  const before = await read();
  const ids = new Set(before.map(row => row.id));
  return async () => {
    await verify();
    const after = await read();
    expect(fingerprint(after.filter(row => ids.has(row.id)))).toEqual(fingerprint(before));
    const added = after.filter(row => !ids.has(row.id));
    expect(added).toHaveLength(1);
    const row = added[0]!;
    expect(row).toMatchObject({ operation, attempts: 1, workspace_id: workspaceId });
    if (operation === "extend") expect(row.worker_id).toBe(targetId);
    expect(JSON.parse(row.details_json)).toMatchObject({
      actor: "human", userId, workspaceId, outcome: "denied", code: "WORKER_FORBIDDEN",
      ...(operation === "assign" ? { taskId: targetId } : {}),
    });
  };
}
