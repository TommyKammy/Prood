import type {
  CustomFieldId,
  CustomFieldType,
  StatusCategory,
  StatusId,
  TaskCompletionFilter,
  TaskDueBucket,
  UserId,
  WorkspaceCustomFieldId,
} from "@prood/domain";

/** Fixed, browser-safe widget whitelist for the project dashboard. */
export const DASHBOARD_WIDGET_TYPES = [
  "summary_kpi",
  "status_chart",
  "due_bucket_chart",
  "completion_chart",
  "assignee_chart",
  "custom_field_chart",
] as const;

export type DashboardWidgetType = (typeof DASHBOARD_WIDGET_TYPES)[number];

export const DASHBOARD_LAYOUT_VERSION = 1 as const;
export const MAX_DASHBOARD_WIDGETS = 24;
export const MAX_DASHBOARD_LAYOUT_BYTES = 16_384;
export const MAX_DASHBOARD_WIDGET_TITLE_LENGTH = 1_024;
export const DASHBOARD_GRID_COLUMNS = 12;
export const MAX_DASHBOARD_WIDGET_HEIGHT = 12;
export const MAX_DASHBOARD_WIDGET_Y = 100;

const WIDGET_TYPES = new Set<string>(DASHBOARD_WIDGET_TYPES);
const WIDGET_ID_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const WIDGET_ALLOWED_KEYS = new Set([
  "id",
  "type",
  "x",
  "y",
  "w",
  "h",
  "title",
]);
const UPDATE_REQUEST_ALLOWED_KEYS = new Set(["widgets", "expectedUpdatedAt"]);

/**
 * Structured drill-down filter mirroring the `15a` task-list filter contract.
 * Every dashboard breakdown item carries one of these so the browser can open
 * the exact same task set in the List view.
 */
export interface DashboardTaskFilterDto {
  asOfDate: string;
  includeSubtasks: boolean;
  statusIds?: StatusId[];
  includeNoStatus?: boolean;
  assigneeIds?: UserId[];
  includeUnassigned?: boolean;
  dueBuckets?: TaskDueBucket[];
  completion?: TaskCompletionFilter;
  cf?: string[];
}

export interface DashboardWidgetLayoutDto {
  id: string;
  type: DashboardWidgetType;
  x: number;
  y: number;
  w: number;
  h: number;
  title?: string;
}

export interface DashboardLayoutDto {
  version: typeof DASHBOARD_LAYOUT_VERSION;
  projectId: string;
  userId: string;
  widgets: DashboardWidgetLayoutDto[];
  updatedAt: string | null;
  isDefault: boolean;
}

export interface UpdateDashboardLayoutRequest {
  expectedUpdatedAt?: string | null;
  widgets: DashboardWidgetLayoutDto[];
}

export interface DashboardStatusBreakdownItemDto {
  statusId: StatusId | null;
  name: string;
  category: StatusCategory | null;
  position: number | null;
  count: number;
  filter: DashboardTaskFilterDto;
}

export interface DashboardDueBucketBreakdownItemDto {
  bucket: TaskDueBucket;
  labelKey: string;
  count: number;
  filter: DashboardTaskFilterDto;
}

export interface DashboardCompletionBreakdownItemDto {
  completion: "open" | "completed";
  labelKey: string;
  count: number;
  filter: DashboardTaskFilterDto;
}

export interface DashboardAssigneeBreakdownItemDto {
  assigneeId: UserId | null;
  displayName: string | null;
  labelKey: string | null;
  count: number;
  filter: DashboardTaskFilterDto;
}

export interface DashboardCustomFieldBucketDto {
  key: string;
  label: string;
  count: number;
  cfFilter?: string;
}

export interface DashboardCustomFieldSummaryDto {
  fieldId: CustomFieldId;
  libraryFieldId: WorkspaceCustomFieldId | null;
  name: string;
  fieldType: CustomFieldType;
  unit: string | null;
  populatedCount: number;
  emptyCount: number;
  totalCount: number;
  numeric?: {
    sum: number;
    avg: number | null;
    min: number | null;
    max: number | null;
  };
  buckets?: DashboardCustomFieldBucketDto[];
}

export interface ProjectDashboardSummaryDto {
  projectId: string;
  workspaceId: string;
  asOfDate: string;
  timezone: string;
  includeSubtasks: boolean;
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  byStatus: DashboardStatusBreakdownItemDto[];
  byDueBucket: DashboardDueBucketBreakdownItemDto[];
  byCompletion: DashboardCompletionBreakdownItemDto[];
  byAssignee: DashboardAssigneeBreakdownItemDto[];
  customFieldSummaries?: DashboardCustomFieldSummaryDto[];
}

export interface ProjectDashboardSummaryResponse {
  contractVersion: 1;
  summary: ProjectDashboardSummaryDto;
}

export interface DashboardLayoutResponse {
  contractVersion: 1;
  layout: DashboardLayoutDto;
}

export type DashboardLayoutValidationReason =
  | "invalid_payload"
  | "unknown_field"
  | "invalid_widgets"
  | "too_many_widgets"
  | "duplicate_widget_id"
  | "invalid_widget_id"
  | "unknown_widget_type"
  | "invalid_coordinate"
  | "invalid_size"
  | "invalid_title"
  | "too_many_bytes";

export type DashboardLayoutValidationResult =
  | { ok: true; widgets: DashboardWidgetLayoutDto[] }
  | { ok: false; reason: DashboardLayoutValidationReason };

const DEFAULT_WIDGET_DEFINITIONS: readonly DashboardWidgetLayoutDto[] = [
  { id: "summary_kpi", type: "summary_kpi", x: 0, y: 0, w: 12, h: 2 },
  { id: "status_chart", type: "status_chart", x: 0, y: 2, w: 6, h: 4 },
  { id: "due_bucket_chart", type: "due_bucket_chart", x: 6, y: 2, w: 6, h: 4 },
  { id: "completion_chart", type: "completion_chart", x: 0, y: 6, w: 4, h: 4 },
  { id: "assignee_chart", type: "assignee_chart", x: 4, y: 6, w: 8, h: 4 },
];

export function isDashboardWidgetType(value: unknown): value is DashboardWidgetType {
  return typeof value === "string" && WIDGET_TYPES.has(value);
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function validateWidget(value: unknown): DashboardWidgetLayoutDto | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!WIDGET_ALLOWED_KEYS.has(key)) return null;
  }
  const { id, type, x, y, w, h, title } = value;
  if (typeof id !== "string" || !WIDGET_ID_PATTERN.test(id)) return null;
  if (!isDashboardWidgetType(type)) return null;
  const nx = typeof x === "number" && Number.isSafeInteger(x) ? x : null;
  const ny = typeof y === "number" && Number.isSafeInteger(y) ? y : null;
  const nw = typeof w === "number" && Number.isSafeInteger(w) ? w : null;
  const nh = typeof h === "number" && Number.isSafeInteger(h) ? h : null;
  if (nx === null || ny === null || nw === null || nh === null) return null;
  if (
    nx < 0 ||
    nx > DASHBOARD_GRID_COLUMNS - 1 ||
    ny < 0 ||
    ny > MAX_DASHBOARD_WIDGET_Y
  ) {
    return null;
  }
  if (
    nw < 1 ||
    nw > DASHBOARD_GRID_COLUMNS ||
    nh < 1 ||
    nh > MAX_DASHBOARD_WIDGET_HEIGHT
  ) {
    return null;
  }
  if (nx + nw > DASHBOARD_GRID_COLUMNS) return null;
  if (
    title !== undefined &&
    (typeof title !== "string" ||
      title.length > MAX_DASHBOARD_WIDGET_TITLE_LENGTH ||
      title.trim() !== title)
  ) {
    return null;
  }
  return {
    id,
    type,
    x: nx,
    y: ny,
    w: nw,
    h: nh,
    ...(title !== undefined ? { title } : {}),
  };
}

/**
 * Strictly validates a persisted or client-supplied widget layout. Rejects
 * unknown fields, unknown widget types, unsafe integers, out-of-grid
 * coordinates, duplicate ids, and oversized payloads.
 */
export function validateDashboardLayoutWidgets(
  value: unknown,
): DashboardLayoutValidationResult {
  if (!Array.isArray(value)) {
    return { ok: false, reason: "invalid_widgets" };
  }
  if (value.length > MAX_DASHBOARD_WIDGETS) {
    return { ok: false, reason: "too_many_widgets" };
  }
  const widgets: DashboardWidgetLayoutDto[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (isPlainObject(entry)) {
      for (const key of Object.keys(entry)) {
        if (!WIDGET_ALLOWED_KEYS.has(key)) {
          return { ok: false, reason: "unknown_field" };
        }
      }
    }
    const widget = validateWidget(entry);
    if (!widget) {
      if (isPlainObject(entry)) {
        if (typeof entry.id !== "string") return { ok: false, reason: "invalid_widget_id" };
        if (!WIDGET_ID_PATTERN.test(entry.id)) {
          return { ok: false, reason: "invalid_widget_id" };
        }
        if (!isDashboardWidgetType(entry.type)) {
          return { ok: false, reason: "unknown_widget_type" };
        }
        if (
          entry.title !== undefined &&
          (typeof entry.title !== "string" ||
            entry.title.length > MAX_DASHBOARD_WIDGET_TITLE_LENGTH ||
            entry.title.trim() !== entry.title)
        ) {
          return { ok: false, reason: "invalid_title" };
        }
        const validX =
          typeof entry.x === "number" &&
          Number.isSafeInteger(entry.x) &&
          entry.x >= 0 &&
          entry.x <= DASHBOARD_GRID_COLUMNS - 1;
        const validY =
          typeof entry.y === "number" &&
          Number.isSafeInteger(entry.y) &&
          entry.y >= 0 &&
          entry.y <= MAX_DASHBOARD_WIDGET_Y;
        if (!validX || !validY) {
          return { ok: false, reason: "invalid_coordinate" };
        }
        const widgetWidth =
          typeof entry.w === "number" ? entry.w : null;
        const widgetHeight =
          typeof entry.h === "number" ? entry.h : null;
        if (
          widgetWidth === null ||
          widgetHeight === null ||
          !Number.isSafeInteger(widgetWidth) ||
          !Number.isSafeInteger(widgetHeight) ||
          widgetWidth < 1 ||
          widgetWidth > DASHBOARD_GRID_COLUMNS ||
          widgetHeight < 1 ||
          widgetHeight > MAX_DASHBOARD_WIDGET_HEIGHT ||
          typeof entry.x !== "number" ||
          entry.x + widgetWidth > DASHBOARD_GRID_COLUMNS
        ) {
          return { ok: false, reason: "invalid_size" };
        }
      }
      return { ok: false, reason: "invalid_payload" };
    }
    if (seen.has(widget.id)) {
      return { ok: false, reason: "duplicate_widget_id" };
    }
    seen.add(widget.id);
    widgets.push(widget);
  }
  if (utf8ByteLength(JSON.stringify(widgets)) > MAX_DASHBOARD_LAYOUT_BYTES) {
    return { ok: false, reason: "too_many_bytes" };
  }
  return { ok: true, widgets };
}

/** Validates the whole `PUT /dashboard/layout` request body. */
export function validateUpdateDashboardLayoutRequest(
  value: unknown,
): DashboardLayoutValidationResult {
  if (!isPlainObject(value)) {
    return { ok: false, reason: "invalid_payload" };
  }
  for (const key of Object.keys(value)) {
    if (!UPDATE_REQUEST_ALLOWED_KEYS.has(key)) {
      return { ok: false, reason: "unknown_field" };
    }
  }
  if (!("widgets" in value)) {
    return { ok: false, reason: "invalid_payload" };
  }
  return validateDashboardLayoutWidgets(value.widgets);
}

/** Returns fresh copies so callers can never mutate the shared default. */
export function createDefaultDashboardWidgets(): DashboardWidgetLayoutDto[] {
  return DEFAULT_WIDGET_DEFINITIONS.map((widget) => ({ ...widget }));
}

export function createDefaultDashboardLayout(
  projectId: string,
  userId: string,
): DashboardLayoutDto {
  return {
    version: DASHBOARD_LAYOUT_VERSION,
    projectId,
    userId,
    widgets: createDefaultDashboardWidgets(),
    updatedAt: null,
    isDefault: true,
  };
}

/**
 * Serializes a structured dashboard filter into the exact query string consumed
 * by `GET /api/v1/projects/:projectId/tasks` (`15a`).
 */
export function buildDashboardTaskFilterQuery(
  filter: DashboardTaskFilterDto,
): string {
  const params = new URLSearchParams();
  for (const statusId of filter.statusIds ?? []) params.append("status", statusId);
  if (filter.includeNoStatus) params.append("status", "none");
  for (const assigneeId of filter.assigneeIds ?? []) {
    params.append("assignee", assigneeId);
  }
  if (filter.includeUnassigned) params.append("assignee", "unassigned");
  for (const bucket of filter.dueBuckets ?? []) params.append("dueBucket", bucket);
  if (filter.completion && filter.completion !== "all") {
    params.append("completion", filter.completion);
  }
  if (!filter.includeSubtasks) params.append("includeSubtasks", "false");
  params.append("asOfDate", filter.asOfDate);
  return params.toString();
}
