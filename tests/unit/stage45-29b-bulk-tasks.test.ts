import { describe, expect, it } from "vitest";
import {
  BULK_TASK_ACTIONS,
  isBulkTaskAction,
  MAX_BULK_TASK_IDS,
  OUTBOX_SCHEMA_VERSION,
  type EventId,
  type OutboxId,
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { resolveRetracedCrud } from "@prood/integration-retraced";
import type { OutboxEventRecord } from "@prood/application";

function makeOutboxRecord(
  eventType: string,
  action: string,
): OutboxEventRecord {
  return {
    id: "out_00000000000000000000000001" as OutboxId,
    eventId: "evt_00000000000000000000000001" as EventId,
    schemaVersion: OUTBOX_SCHEMA_VERSION,
    workspaceId: "wks_00000000000000000000000001" as WorkspaceId,
    projectId: "prj_00000000000000000000000001" as ProjectId,
    eventType,
    action,
    outcome: "succeeded",
    actorUserId: "usr_00000000000000000000000001" as UserId,
    actorType: "user",
    channel: "web",
    targetType: "project",
    targetId: "prj_00000000000000000000000001",
    reasonCode: null,
    payload: {},
    occurredAt: "2026-12-06T15:00:00.000Z",
    deliveryStatus: "pending",
    attempts: 1,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: "2026-12-06T15:00:00.000Z",
    deliveredAt: null,
    lastError: null,
    createdAt: "2026-12-06T15:00:00.000Z",
  };
}

describe("Stage 4.5 PR 29b: Bulk task domain & Retraced CRUD mapping", () => {
  it("validates BULK_TASK_ACTIONS, MAX_BULK_TASK_IDS, and isBulkTaskAction", () => {
    expect(MAX_BULK_TASK_IDS).toBe(100);
    expect(BULK_TASK_ACTIONS).toEqual([
      "complete",
      "reopen",
      "setSection",
      "setStatus",
      "setAssignee",
      "shiftSchedule",
      "delete",
    ]);

    for (const action of BULK_TASK_ACTIONS) {
      expect(isBulkTaskAction(action)).toBe(true);
    }

    for (const invalid of ["", "archive", "move", "purge", null, undefined, 123, {}]) {
      expect(isBulkTaskAction(invalid), String(invalid)).toBe(false);
    }
  });

  it("maps task.bulk_update to CRUD 'u' and task.bulk_delete to CRUD 'd' in Retraced", () => {
    expect(
      resolveRetracedCrud(
        makeOutboxRecord("task.bulk_updated", "task.bulk_update"),
      ),
    ).toBe("u");
    expect(
      resolveRetracedCrud(
        makeOutboxRecord("task.bulk_deleted", "task.bulk_delete"),
      ),
    ).toBe("d");
    expect(
      resolveRetracedCrud(
        makeOutboxRecord("task.bulk_edit.denied", "task.bulk_delete"),
      ),
    ).toBe("d");
    expect(
      resolveRetracedCrud(
        makeOutboxRecord("task.bulk_edit.denied", "task.bulk_update"),
      ),
    ).toBe("u");
  });
});
