import type { TaskTriageState } from "./dev-flow.js";
import { isValidEntityId, type EventId, type TaskPublicId } from "./id.js";

interface Snapshot {
  id: TaskPublicId;
  version: number;
  deletedAt: string | null;
  completedAt: string | null;
  triageState: TaskTriageState;
}

/** Same public classification for v1 reads and notifications. Resolve merged IDs before calling. */
export function integrationTaskState(task: Snapshot) {
  if (task.deletedAt) return "removed";
  if (task.triageState === "declined") return "declined";
  if (task.completedAt) return "done";
  if (task.triageState === "pending" || task.triageState === "snoozed") return "triage";
  return "open";
}

/** Pure projection only. The caller owns authorization, durable identity and delivery. */
export function integrationTaskEvent(before: Snapshot, after: Snapshot, id: EventId, occurredAt: Date) {
  if (before.id !== after.id || !isValidEntityId("tsk", after.id) || !isValidEntityId("evt", id)
      || !Number.isSafeInteger(before.version) || before.version < 1
      || !Number.isSafeInteger(after.version) || after.version <= before.version) {
    throw new RangeError("Invalid integration task transition");
  }
  if (integrationTaskState(before) === integrationTaskState(after)) return null;
  return taskChangeEnvelope(id, after.id, after.version, occurredAt);
}

export function taskChangeEnvelope(id: EventId, taskId: TaskPublicId, version: number, occurredAt: Date) {
  if (!isValidEntityId("evt", id) || !isValidEntityId("tsk", taskId)
      || !Number.isSafeInteger(version) || version < 1) throw new RangeError("Invalid task event");
  return {
    specversion: "1.0",
    id,
    source: "/prood",
    type: "prood.task.state_changed.v1",
    subject: "task/" + taskId,
    time: occurredAt.toISOString(),
    datacontenttype: "application/json",
    data: { version },
  } as const;
}
