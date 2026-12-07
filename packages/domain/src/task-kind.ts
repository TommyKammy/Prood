export const TASK_KINDS = ["task", "milestone"] as const;

export type TaskKind = (typeof TASK_KINDS)[number];

/** Returns `true` when `value` is a recognized task kind (`"task"` or `"milestone"`). */
export function isTaskKind(value: unknown): value is TaskKind {
  return value === "task" || value === "milestone";
}

/**
 * Returns `true` when `value` is an integer percentage in `[0, 100]`.
 */
export function isValidTaskProgress(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 100
  );
}
