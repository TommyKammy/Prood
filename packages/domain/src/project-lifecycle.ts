export const PROJECT_HEALTH_STATUSES = [
  "on_track",
  "at_risk",
  "off_track",
  "on_hold",
  "complete",
  "dropped",
] as const;

export type ProjectHealthStatus = (typeof PROJECT_HEALTH_STATUSES)[number];

const PROJECT_HEALTH_STATUS_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_HEALTH_STATUSES,
);

/** Returns true when `value` is a supported project lifecycle health status. */
export function isProjectHealthStatus(
  value: unknown,
): value is ProjectHealthStatus {
  return typeof value === "string" && PROJECT_HEALTH_STATUS_SET.has(value);
}

export const PROJECT_COLORS = [
  "slate",
  "blue",
  "indigo",
  "violet",
  "emerald",
  "amber",
  "rose",
  "cyan",
] as const;

export type ProjectColor = (typeof PROJECT_COLORS)[number];

const PROJECT_COLOR_SET = /*#__PURE__*/ new Set<string>(PROJECT_COLORS);

/** Returns true when `value` is a supported token-backed project badge color. */
export function isProjectColor(value: unknown): value is ProjectColor {
  return typeof value === "string" && PROJECT_COLOR_SET.has(value);
}

export const MAX_PROJECT_NAME_LENGTH = 120;
export const MAX_PROJECT_DESCRIPTION_LENGTH = 4000;
export const MAX_PROJECT_ICON_LENGTH = 32;
export const PROJECT_ICON_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Returns true when `value` is a safe ASCII identifier for a project icon. */
export function isValidProjectIcon(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_PROJECT_ICON_LENGTH &&
    PROJECT_ICON_PATTERN.test(value)
  );
}

export const USER_FAVORITE_TARGET_TYPES = ["project", "task"] as const;

export type UserFavoriteTargetType =
  (typeof USER_FAVORITE_TARGET_TYPES)[number];

const USER_FAVORITE_TARGET_TYPE_SET = /*#__PURE__*/ new Set<string>(
  USER_FAVORITE_TARGET_TYPES,
);

/** Returns true when `value` is a supported user favorite or recent target kind. */
export function isUserFavoriteTargetType(
  value: unknown,
): value is UserFavoriteTargetType {
  return typeof value === "string" && USER_FAVORITE_TARGET_TYPE_SET.has(value);
}

export const MAX_USER_FAVORITES_PER_WORKSPACE = 100;
export const MAX_USER_RECENT_ITEMS_PER_WORKSPACE = 50;
export const MAX_CLONE_PROJECT_TASKS = 500;
