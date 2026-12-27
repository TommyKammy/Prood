/** Shared by HTTP validation and direct application callers. */
export function workLogInputFields(action: unknown): readonly string[] {
  if (action === "cancel") return ["id", "action", "reason"];
  if (action === "correct") return ["id", "action", "reason", "date", "hours"];
  return ["id", "date", "hours"];
}
