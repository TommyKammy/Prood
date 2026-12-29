import { isValidEntityId, type CustomFieldId } from "./id.js";
import { MAX_CUSTOM_FIELDS_PER_PROJECT } from "./custom-fields.js";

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

export const PROJECT_TAB_KEYS = [
  "list",
  "board",
  "timeline",
  "overview",
  "calendar",
  "dashboard",
  "notes",
  "messages",
  "files",
  "automation",
  "dev-flow",
] as const;
export type ProjectTabLayout = {
  order: string[];
  hidden: string[];
  defaultKey: string | null;
};

type TabCatalog = readonly { id: string; isDefault: boolean }[];

/** Keep null as inheritance in storage. Never freeze a resolved default on read. */
export function normalizeProjectTabs(tabs: TabCatalog, layout?: ProjectTabLayout | null): ProjectTabLayout {
  const remaining = new Set<string>([...PROJECT_TAB_KEYS, ...tabs.map(tab => tab.id)]);
  const order = [...(layout?.order ?? []).filter(key => remaining.delete(key)), ...remaining];
  const hidden = order.filter(key => layout?.hidden.includes(key));
  if (hidden.length === order.length) hidden.splice(hidden.indexOf("list"), 1);
  const key = layout?.defaultKey;
  return { order, hidden, defaultKey: key && order.includes(key) && !hidden.includes(key) ? key : null };
}

function visibleDefault(layout: ProjectTabLayout, inherited: string | null): string | null {
  const key = layout.defaultKey ?? inherited;
  if (key && layout.order.includes(key) && !layout.hidden.includes(key)) return key;
  return layout.hidden.includes("list") ? layout.order.find(k => !layout.hidden.includes(k))! : null;
}

export function resolveProjectTabs(
  tabs: TabCatalog,
  personal?: ProjectTabLayout | null,
  shared?: ProjectTabLayout | null,
): ProjectTabLayout {
  const project = normalizeProjectTabs(tabs, shared);
  const fallback = visibleDefault(project, tabs.find(tab => tab.isDefault)?.id ?? null);
  if (!personal) return { ...project, defaultKey: fallback };
  const layout = normalizeProjectTabs(tabs, personal);
  return { ...layout, defaultKey: visibleDefault(layout, fallback) };
}

export type ProjectViewKind = (typeof PROJECT_VIEW_KINDS)[number];

const PROJECT_VIEW_KIND_SET = /*#__PURE__*/ new Set<string>(PROJECT_VIEW_KINDS);

export function isProjectViewKind(value: unknown): value is ProjectViewKind {
  return typeof value === "string" && PROJECT_VIEW_KIND_SET.has(value);
}

export const MAX_PROJECT_VIEW_TABS = 20;
export const MAX_PROJECT_VIEW_TAB_NAME_LENGTH = 80;

export const MAX_PROJECT_VIEW_ICON_LENGTH = 32;
export const MAX_PROJECT_VIEW_LAYOUT_JSON_BYTES = 4096;
export const MAX_PROJECT_VIEW_FILTER_JSON_BYTES = 4096;

const PROJECT_VIEW_ICON_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const PROJECT_VIEW_GROUP_BY_VALUES = [
  "section",
  "status",
  "assignee",
  "due",
  "completion",
  "sourceApp", "sourceType", "sourcePurpose",
  "custom_field",
  "none",
] as const;

export type ProjectViewGroupBy = (typeof PROJECT_VIEW_GROUP_BY_VALUES)[number];

const PROJECT_VIEW_GROUP_BY_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_VIEW_GROUP_BY_VALUES,
);

export const PROJECT_VIEW_SUB_GROUP_BY_VALUES = [
  "none",
  "status",
  "assignee",
  "due",
  "completion",
  "custom_field",
] as const;

export type ProjectViewSubGroupBy =
  (typeof PROJECT_VIEW_SUB_GROUP_BY_VALUES)[number];

const PROJECT_VIEW_SUB_GROUP_BY_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_VIEW_SUB_GROUP_BY_VALUES,
);

export const PROJECT_VIEW_SORT_BY_VALUES = [
  "manual",
  "due",
  "start",
  "assignee",
  "status",
  "progress",
  "title",
  "createdAt",
  "updatedAt",
  "completedAt",
] as const;

export type ProjectViewSortBy = (typeof PROJECT_VIEW_SORT_BY_VALUES)[number];

const PROJECT_VIEW_SORT_BY_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_VIEW_SORT_BY_VALUES,
);

export const PROJECT_VIEW_SORT_DIR_VALUES = ["asc", "desc"] as const;

export type ProjectViewSortDir = (typeof PROJECT_VIEW_SORT_DIR_VALUES)[number];

const PROJECT_VIEW_SORT_DIR_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_VIEW_SORT_DIR_VALUES,
);

export const PROJECT_VIEW_COLUMN_IDS = [
  "issueKey",
  "status",
  "section",
  "assignee",
  "startOn",
  "dueOn",
  "progress",
  "createdBy",
  "createdAt",
  "updatedAt",
  "completedAt",
] as const;

export type ProjectViewColumnId = (typeof PROJECT_VIEW_COLUMN_IDS)[number];

const PROJECT_VIEW_COLUMN_ID_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_VIEW_COLUMN_IDS,
);

const PROJECT_VIEW_LAYOUT_KEYS = /*#__PURE__*/ new Set<string>([
  "groupBy",
  "subGroupBy",
  "sortBy",
  "sortDir",
  "hiddenColumns",
  "columnOrder",
  "columnWidths",
  "customColumns",
  "boardCardFields",
  "groupByFieldId",
  "subGroupByFieldId",
  "subtasksExpanded",
  "showEmptyGroups",
]);

export const LIST_COLUMN_WIDTHS = {
  title: [220, 1200, 340], issueKey: [88, 400, 120], section: [96, 480, 156],
  status: [88, 400, 130], assignee: [96, 400, 150], startOn: [100, 320, 130],
  dueOn: [100, 320, 130], progress: [88, 400, 130],
} as const;
export type ListColumnKey = keyof typeof LIST_COLUMN_WIDTHS;
export type ListColumnWidths = Partial<Record<ListColumnKey, number>>;

export interface CustomFieldColumn {
  /** Number of preceding built-in data columns, including hidden ones. Legacy fields follow all built-ins. */
  slot?: number;
  id: CustomFieldId;
  width: number;
}

export function parseCustomColumns(value: unknown): CustomFieldColumn[] | null {
  if (!Array.isArray(value) || value.length > MAX_CUSTOM_FIELDS_PER_PROJECT) return null;
  const seen = new Set<string>();
  const columns: CustomFieldColumn[] = [];
  for (const col of value) {
    if (!col || typeof col !== "object" || Object.keys(col).some(k => k !== "id" && k !== "width" && k !== "slot") ||
        typeof col.id !== "string" || !isValidEntityId("cfd", col.id) || seen.has(col.id) ||
        !Number.isInteger(col.width) || col.width < 96 || col.width > 480) return null;
    if (col.slot !== undefined && (!Number.isInteger(col.slot) || col.slot < 0 ||
        col.slot >= Object.keys(LIST_COLUMN_WIDTHS).length)) return null;
    seen.add(col.id);
    columns.push({ id: col.id, width: col.width, ...(col.slot !== undefined ? { slot: col.slot } : {}) });
  }
  return columns;
}

export interface ProjectViewLayout {
  customColumns?: CustomFieldColumn[];
  boardCardFields?: CustomFieldId[];
  groupByFieldId?: CustomFieldId | null;
  subGroupByFieldId?: CustomFieldId | null;
  groupBy?: ProjectViewGroupBy;
  subGroupBy?: ProjectViewSubGroupBy;
  sortBy?: ProjectViewSortBy;
  sortDir?: ProjectViewSortDir;
  hiddenColumns?: ProjectViewColumnId[];
  columnOrder?: ProjectViewColumnId[];
  columnWidths?: ListColumnWidths;
  subtasksExpanded?: boolean;
  showEmptyGroups?: boolean;
}

/**
 * Validates and normalizes an optional project view tab icon identifier.
 * Accepts `null` or a lowercase alphanumeric/hyphen/underscore token up to 32 chars.
 */
export function normalizeProjectViewIcon(
  value: unknown,
): { ok: true; icon: string | null } | { ok: false } {
  if (value === null) {
    return { ok: true, icon: null };
  }
  if (
    typeof value === "string" &&
    value.length <= MAX_PROJECT_VIEW_ICON_LENGTH &&
    PROJECT_VIEW_ICON_PATTERN.test(value)
  ) {
    return { ok: true, icon: value };
  }
  return { ok: false };
}

function parseColumnIdArray(value: unknown): ProjectViewColumnId[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const result: ProjectViewColumnId[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !PROJECT_VIEW_COLUMN_ID_SET.has(entry)) {
      return null;
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      result.push(entry as ProjectViewColumnId);
    }
  }
  return result;
}

/**
 * Validates and normalizes a closed project view layout configuration.
 * Returns `null` when any field has an unknown key, wrong type, invalid enum/column,
 * or exceeds the serialized layout size limit.
 */
export function sanitizeProjectViewLayout(
  value: unknown,
): ProjectViewLayout | null {
  if (value === undefined) {
    return {};
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!PROJECT_VIEW_LAYOUT_KEYS.has(key)) {
      return null;
    }
  }

  const layout: ProjectViewLayout = {};

  if (source.groupBy !== undefined) {
    if (
      typeof source.groupBy !== "string" ||
      !PROJECT_VIEW_GROUP_BY_SET.has(source.groupBy)
    ) {
      return null;
    }
    layout.groupBy = source.groupBy as ProjectViewGroupBy;
  }

  if (source.subGroupBy !== undefined) {
    if (
      typeof source.subGroupBy !== "string" ||
      !PROJECT_VIEW_SUB_GROUP_BY_SET.has(source.subGroupBy)
    ) {
      return null;
    }
    layout.subGroupBy = source.subGroupBy as ProjectViewSubGroupBy;
  }

  if (source.sortBy !== undefined) {
    if (
      typeof source.sortBy !== "string" ||
      !PROJECT_VIEW_SORT_BY_SET.has(source.sortBy)
    ) {
      return null;
    }
    layout.sortBy = source.sortBy as ProjectViewSortBy;
  }

  if (source.sortDir !== undefined) {
    if (
      typeof source.sortDir !== "string" ||
      !PROJECT_VIEW_SORT_DIR_SET.has(source.sortDir)
    ) {
      return null;
    }
    layout.sortDir = source.sortDir as ProjectViewSortDir;
  }

  if (source.hiddenColumns !== undefined) {
    const parsed = parseColumnIdArray(source.hiddenColumns);
    if (parsed === null) {
      return null;
    }
    layout.hiddenColumns = parsed;
  }

  if (source.columnOrder !== undefined) {
    const parsed = parseColumnIdArray(source.columnOrder);
    if (parsed === null) {
      return null;
    }
    layout.columnOrder = parsed;
  }

  if (source.columnWidths !== undefined) {
    const widths = source.columnWidths;
    if (!widths || typeof widths !== "object" || Array.isArray(widths)) return null;
    layout.columnWidths = {};
    for (const [key, width] of Object.entries(widths)) {
      if (!Object.hasOwn(LIST_COLUMN_WIDTHS, key)) return null;
      const name = key as ListColumnKey;
      const [min, max] = LIST_COLUMN_WIDTHS[name];
      if (!Number.isInteger(width) || width < min || width > max) return null;
      layout.columnWidths[name] = width;
    }
  }

  if (source.customColumns !== undefined) {
    const parsed = parseCustomColumns(source.customColumns);
    if (!parsed) return null;
    layout.customColumns = parsed;
  }

  if (source.boardCardFields !== undefined) {
    if (!Array.isArray(source.boardCardFields) || source.boardCardFields.length > 10) {
      return null;
    }
    const unique: CustomFieldId[] = [];
    const seen = new Set<string>();
    for (const entry of source.boardCardFields) {
      if (typeof entry !== "string" || !isValidEntityId("cfd", entry)) {
        return null;
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        unique.push(entry as CustomFieldId);
      }
    }
    layout.boardCardFields = unique;
  }

  for (const key of ["groupByFieldId", "subGroupByFieldId"] as const) {
    const id = source[key];
    if (id === undefined) continue;
    if (id !== null && (typeof id !== "string" || !isValidEntityId("cfd", id))) return null;
    layout[key] = id as CustomFieldId | null;
  }

  if (source.subtasksExpanded !== undefined) {
    if (typeof source.subtasksExpanded !== "boolean") {
      return null;
    }
    layout.subtasksExpanded = source.subtasksExpanded;
  }

  if (source.showEmptyGroups !== undefined) {
    if (typeof source.showEmptyGroups !== "boolean") {
      return null;
    }
    layout.showEmptyGroups = source.showEmptyGroups;
  }

  if (JSON.stringify(layout).length > MAX_PROJECT_VIEW_LAYOUT_JSON_BYTES) {
    return null;
  }

  return layout;
}

export function hasNonEmptyViewTabLayout(layout: ProjectViewLayout): boolean {
  return Object.keys(layout).length > 0;
}
