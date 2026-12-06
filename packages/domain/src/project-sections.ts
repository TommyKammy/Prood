export const MAX_PROJECT_SECTIONS = 100;
export const MAX_PROJECT_SECTION_NAME_LENGTH = 80;
export const TASK_SECTION_NONE_TOKEN = "none" as const;

/**
 * Trims and validates a project section name. Returns `null` when empty,
 * non-string, or longer than `MAX_PROJECT_SECTION_NAME_LENGTH`.
 */
export function normalizeProjectSectionName(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PROJECT_SECTION_NAME_LENGTH) {
    return null;
  }
  return trimmed;
}
