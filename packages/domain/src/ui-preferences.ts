export const UI_THEMES = ["light", "dark"] as const;

export type UiTheme = (typeof UI_THEMES)[number];

export const DEFAULT_UI_THEME: UiTheme = "light";

const UI_THEME_SET = /*#__PURE__*/ new Set<string>(UI_THEMES);

export function isUiTheme(value: unknown): value is UiTheme {
  return typeof value === "string" && UI_THEME_SET.has(value);
}

export const MIN_SIDEBAR_WIDTH = 180;
export const MAX_SIDEBAR_WIDTH = 420;
export const DEFAULT_SIDEBAR_WIDTH = 240;

/**
 * Clamps a sidebar width into the supported integer range. Non-finite inputs
 * fall back to the default width so persisted values can never break layout.
 */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return Math.min(
    MAX_SIDEBAR_WIDTH,
    Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)),
  );
}

export function isValidSidebarWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_SIDEBAR_WIDTH &&
    value <= MAX_SIDEBAR_WIDTH
  );
}

export const SUPPORTED_UI_LOCALES = ["en", "ja"] as const;

export type SupportedUiLocale = (typeof SUPPORTED_UI_LOCALES)[number];

const SUPPORTED_UI_LOCALE_SET = /*#__PURE__*/ new Set<string>(
  SUPPORTED_UI_LOCALES,
);

export function isSupportedUiLocale(value: unknown): value is SupportedUiLocale {
  return typeof value === "string" && SUPPORTED_UI_LOCALE_SET.has(value);
}

export const PROJECT_VIEW_KINDS = [
  "list",
  "board",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
] as const;

export type ProjectViewKind = (typeof PROJECT_VIEW_KINDS)[number];

const PROJECT_VIEW_KIND_SET = /*#__PURE__*/ new Set<string>(PROJECT_VIEW_KINDS);

export function isProjectViewKind(value: unknown): value is ProjectViewKind {
  return typeof value === "string" && PROJECT_VIEW_KIND_SET.has(value);
}

export const MAX_PROJECT_VIEW_TABS = 20;
export const MAX_PROJECT_VIEW_TAB_NAME_LENGTH = 80;
