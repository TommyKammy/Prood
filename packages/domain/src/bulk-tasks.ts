export const MAX_BULK_TASK_IDS = 100;

export const BULK_TASK_ACTIONS = [
  "complete",
  "reopen",
  "setSection",
  "setStatus",
  "setAssignee",
  "shiftSchedule",
  "delete",
] as const;

export type BulkTaskAction = (typeof BULK_TASK_ACTIONS)[number];

const BULK_TASK_ACTION_SET = /*#__PURE__*/ new Set<string>(BULK_TASK_ACTIONS);

/**
 * Type guard validating whether a raw value is a supported bulk task action.
 */
export function isBulkTaskAction(value: unknown): value is BulkTaskAction {
  return typeof value === "string" && BULK_TASK_ACTION_SET.has(value);
}
