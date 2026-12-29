import { validSourceFilter, matchesSource, type SourceTag } from "./task-source.js";
import type { StatusCategory } from "./access.js";
import {
  isValidEntityId,
  type CycleId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
} from "./id.js";
import { isValidIsoDate } from "./iso-date.js";
import { TASK_SECTION_NONE_TOKEN } from "./project-sections.js";
import {
  isTaskTriageState,
  TASK_CYCLE_NONE_TOKEN,
  TASK_TRIAGE_STATES,
  type TaskTriageState,
} from "./dev-flow.js";
import { isTaskKind, TASK_KINDS, type TaskKind } from "./task-kind.js";
import type {
  CustomFieldValue,
  ResolvedCustomFieldFilter,
} from "./custom-fields.js";
import {
  DEFAULT_WORKSPACE_TIMEZONE,
  isValidIanaTimezone,
} from "./timezone.js";

export { isValidIsoDate };

export const TASK_DUE_BUCKETS = [
  "overdue",
  "today",
  "next_7_days",
  "later",
  "none",
] as const;

export type TaskDueBucket = (typeof TASK_DUE_BUCKETS)[number];

/** Calendar weeks overlap the reporting buckets. Only filters may use them. */
export const TASK_DUE_FILTERS = [
  "overdue",
  "today",
  "this_week",
  "next_week",
  "next_7_days",
  "later",
  "none",
] as const;

export type TaskDueFilter = (typeof TASK_DUE_FILTERS)[number];

export const TASK_DUE_QUICK_FILTERS = TASK_DUE_FILTERS.filter(
  (filter) => filter !== "next_7_days" && filter !== "later",
);

export function isTaskDueFilter(value: unknown): value is TaskDueFilter {
  return (
    typeof value === "string" &&
    (TASK_DUE_FILTERS as readonly string[]).includes(value)
  );
}

export const TASK_COMPLETION_FILTERS = [
  "all",
  "incomplete",
  "completed",
] as const;

export type TaskCompletionFilter = (typeof TASK_COMPLETION_FILTERS)[number];

/** Filter token selecting tasks whose `status_id IS NULL`. */
export const TASK_STATUS_NONE_TOKEN = "none" as const;

/** Filter token selecting tasks whose `assignee_id IS NULL`. */
export const TASK_ASSIGNEE_UNASSIGNED_TOKEN = "unassigned" as const;

/** Filter token resolving to the requesting actor's `userId`. */
export const TASK_ASSIGNEE_ME_TOKEN = "me" as const;

/** Filter token resolving to the requesting actor's `userId` for `createdBy`. */
export const TASK_CREATED_BY_ME_TOKEN = "me" as const;

/** Maximum distinct tokens allowed per multi-value task filter dimension. */
export const MAX_TASK_FILTER_TOKENS = 100;

const TASK_COMPLETION_FILTER_SET = /*#__PURE__*/ new Set<string>(TASK_COMPLETION_FILTERS);

const ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;
const MS_PER_DAY = 86_400_000;

/**
 * Validates a `YYYY-MM-DDTHH:mm:ss(.sss...)?(Z|[+-]HH:MM)` timestamp with a
 * real calendar date, explicit time zone designator, and in-range time and
 * offset components. Strings without a time zone (`2026-11-30T12:00:00`) and
 * impossible dates (`2026-02-30T12:00:00Z`) are rejected.
 */
export function isValidIsoTimestamp(value: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const match = ISO_TIMESTAMP_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  if (!isValidIsoDate(`${match[1]}-${match[2]}-${match[3]}`)) {
    return false;
  }
  const hours = Number(match[4]);
  const minutes = Number(match[5]);
  const seconds = Number(match[6]);
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return false;
  }
  if (match[8] !== "Z") {
    const offsetHours = Number(match[9]);
    const offsetMinutes = Number(match[10]);
    if (offsetHours > 23 || offsetMinutes > 59) {
      return false;
    }
  }
  return true;
}

/**
 * Formats the calendar date of `now` in a workspace IANA time zone as
 * `YYYY-MM-DD`. Invalid or missing IANA names fall back to UTC so filter
 * resolution can never depend on host-local time.
 */
export function formatDateInTimezone(
  now: Date,
  timeZone?: string | null,
): string {
  const effectiveTimeZone =
    typeof timeZone === "string" && isValidIanaTimezone(timeZone)
      ? timeZone
      : DEFAULT_WORKSPACE_TIMEZONE;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: effectiveTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") {
      year = part.value;
    } else if (part.type === "month") {
      month = part.value;
    } else if (part.type === "day") {
      day = part.value;
    }
  }
  if (!year || !month || !day) {
    throw new Error("Unable to format date parts for time zone");
  }
  return `${year.padStart(4, "0")}-${month}-${day}`;
}

/**
 * Adds calendar days to an ISO date using UTC day arithmetic, so the result is
 * independent of DST transitions in any local time zone.
 */
export function addDaysToIsoDate(isoDate: string, days: number): string {
  if (!isValidIsoDate(isoDate)) {
    throw new RangeError(`Invalid ISO date: ${String(isoDate)}`);
  }
  if (!Number.isSafeInteger(days)) {
    throw new RangeError(`Days must be a safe integer: ${String(days)}`);
  }
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  const day = Number(isoDate.slice(8, 10));
  const base = new Date(0);
  base.setUTCHours(0, 0, 0, 0);
  base.setUTCFullYear(year, month - 1, day);
  const shifted = new Date(base.getTime() + days * MS_PER_DAY);
  const shiftedYear = shifted.getUTCFullYear();
  const shiftedMonth = shifted.getUTCMonth() + 1;
  const shiftedDay = shifted.getUTCDate();
  const yearText =
    shiftedYear >= 0 && shiftedYear <= 9999
      ? String(shiftedYear).padStart(4, "0")
      : String(shiftedYear);
  return `${yearText}-${String(shiftedMonth).padStart(2, "0")}-${String(
    shiftedDay,
  ).padStart(2, "0")}`;
}

/** Workflow status never completes or reopens a task. */
export function isTaskCompleted(task: { completedAt: string | null }): boolean {
  return task.completedAt !== null;
}

/**
 * Returns the exclusive due-date bounds used by both the domain predicate and
 * the SQL filter: `today` is the as-of date and `next7DaysEnd` is as-of + 7.
 */
export function getDueBucketDateBounds(asOfDate: string): {
  today: string;
  next7DaysEnd: string;
} {
  return {
    today: asOfDate,
    next7DaysEnd: addDaysToIsoDate(asOfDate, 7),
  };
}

/**
 * Classifies a task due date into exactly one of the five buckets. Dates are
 * compared as ISO strings so the result matches SQL lexicographic comparison
 * on both SQLite and PostgreSQL.
 */
export function classifyTaskDueBucket(
  dueOn: string | null,
  asOfDate: string,
): TaskDueBucket {
  if (dueOn === null) {
    return "none";
  }
  if (!isValidIsoDate(asOfDate)) {
    throw new RangeError(`Invalid as-of ISO date: ${String(asOfDate)}`);
  }
  if (dueOn < asOfDate) {
    return "overdue";
  }
  if (dueOn === asOfDate) {
    return "today";
  }
  const { next7DaysEnd } = getDueBucketDateBounds(asOfDate);
  if (dueOn <= next7DaysEnd) {
    return "next_7_days";
  }
  return "later";
}

/** Inclusive Sunday–Saturday, matching the calendar and timeline week axis. */
export function getTaskDueWeekBounds(
  asOfDate: string,
  week: "this_week" | "next_week",
): { start: string; end: string } {
  const weekday = new Date(`${asOfDate}T00:00:00Z`).getUTCDay();
  const offset = (week === "next_week" ? 7 : 0) - weekday;
  return {
    start: addDaysToIsoDate(asOfDate, offset),
    end: addDaysToIsoDate(asOfDate, offset + 6),
  };
}

export function matchesTaskDueFilter(
  dueOn: string | null,
  asOfDate: string,
  filter: TaskDueFilter,
): boolean {
  if (filter === "this_week" || filter === "next_week") {
    if (dueOn === null) return false;
    const { start, end } = getTaskDueWeekBounds(asOfDate, filter);
    return dueOn >= start && dueOn <= end;
  }
  return classifyTaskDueBucket(dueOn, asOfDate) === filter;
}

export type TaskFilterValidationError =
  | "invalid_status"
  | "invalid_section"
  | "invalid_assignee"
  | "invalid_created_by"
  | "invalid_due_bucket"
  | "invalid_task_kind"
  | "invalid_cycle"
  | "invalid_source"
  | "invalid_triage"
  | "invalid_as_of_date"
  | "invalid_completion"
  | "invalid_include_subtasks";

export interface ResolvedStatusFilter {
  statusIds: StatusId[];
  includeNoStatus: boolean;
}

export interface ResolvedSectionFilter {
  sectionIds: SectionId[];
  includeNoSection: boolean;
}

export interface ResolvedAssigneeFilter {
  assigneeIds: UserId[];
  includeUnassigned: boolean;
}

export interface ResolvedCreatedByFilter {
  userIds: UserId[];
}

export interface ResolvedCycleFilter {
  cycleIds: CycleId[];
  includeNoCycle: boolean;
}

/**
 * Normalized task filter contract shared by HTTP, application, domain, and SQL.
 * Empty arrays mean "no restriction" for that dimension.
 */
export interface ResolvedTaskFilter {
  source?: string;
  asOfDate: string;
  timezone: string;
  status: ResolvedStatusFilter | null;
  section: ResolvedSectionFilter | null;
  cycle?: ResolvedCycleFilter | null;
  triageStates?: readonly TaskTriageState[];
  assignee: ResolvedAssigneeFilter | null;
  createdBy: ResolvedCreatedByFilter | null;
  /** OR across due conditions, including calendar weeks. */
  dueBuckets: TaskDueFilter[];
  taskKinds: readonly TaskKind[];
  completion: TaskCompletionFilter;
  includeSubtasks: boolean;
  customFields?: readonly ResolvedCustomFieldFilter[];
}

export type RawTaskFilterValue =
  | string
  | boolean
  | readonly (string | boolean)[]
  | null
  | undefined;

/**
 * Untrusted filter input as received from query parameters or callers. Each
 * scalar dimension accepts repeated values; comma-separated tokens are split
 * as well.
 */
export interface RawTaskFilterInput {
  source?: string;
  status?: RawTaskFilterValue;
  section?: RawTaskFilterValue;
  assignee?: RawTaskFilterValue;
  createdBy?: RawTaskFilterValue;
  dueBucket?: RawTaskFilterValue;
  taskKind?: RawTaskFilterValue;
  cycle?: RawTaskFilterValue;
  triage?: RawTaskFilterValue;
  asOfDate?: RawTaskFilterValue;
  completion?: RawTaskFilterValue;
  includeSubtasks?: RawTaskFilterValue;
  cf?: string | readonly string[];
}

export interface ResolveTaskFilterContext {
  now: Date;
  timezone?: string | null;
  actorUserId: UserId | null;
}

export type ResolveTaskFilterResult =
  | { ok: true; filter: ResolvedTaskFilter }
  | { ok: false; reason: TaskFilterValidationError };

type TokenParseResult =
  | { ok: true; tokens: string[] }
  | { ok: false };

function collectTokens(value: RawTaskFilterValue): TokenParseResult {
  if (value === undefined || value === null) {
    return { ok: true, tokens: [] };
  }
  const entries = Array.isArray(value) ? value : [value];
  const tokens: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      return { ok: false };
    }
    for (const piece of entry.split(",")) {
      const trimmed = piece.trim();
      if (trimmed !== "") {
        tokens.push(trimmed);
      }
    }
  }
  return { ok: true, tokens };
}

function resolveAsOfDate(
  value: RawTaskFilterValue,
  now: Date,
  timezone: string,
): { ok: true; asOfDate: string } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const unique = Array.from(new Set(parsed.tokens));
  if (unique.length === 0) {
    return { ok: true, asOfDate: formatDateInTimezone(now, timezone) };
  }
  if (unique.length > 1) {
    return { ok: false };
  }
  const asOfDate = unique[0]!;
  if (!isValidIsoDate(asOfDate)) {
    return { ok: false };
  }
  return { ok: true, asOfDate };
}

function resolveCompletion(
  value: RawTaskFilterValue,
): { ok: true; completion: TaskCompletionFilter } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const unique = Array.from(new Set(parsed.tokens));
  if (unique.length === 0) {
    return { ok: true, completion: "all" };
  }
  if (unique.length > 1) {
    return { ok: false };
  }
  const completion = unique[0]!;
  if (!TASK_COMPLETION_FILTER_SET.has(completion)) {
    return { ok: false };
  }
  return { ok: true, completion: completion as TaskCompletionFilter };
}

function resolveIncludeSubtasks(
  value: RawTaskFilterValue,
): { ok: true; includeSubtasks: boolean } | { ok: false } {
  if (value === undefined || value === null) {
    return { ok: true, includeSubtasks: true };
  }
  const entries = Array.isArray(value) ? value : [value];
  let resolved: boolean | null = null;
  for (const entry of entries) {
    let candidate: boolean;
    if (typeof entry === "boolean") {
      candidate = entry;
    } else if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed === "true") {
        candidate = true;
      } else if (trimmed === "false") {
        candidate = false;
      } else {
        return { ok: false };
      }
    } else {
      return { ok: false };
    }
    if (resolved !== null && resolved !== candidate) {
      return { ok: false };
    }
    resolved = candidate;
  }
  return { ok: true, includeSubtasks: resolved ?? true };
}

function resolveStatusFilter(
  value: RawTaskFilterValue,
): { ok: true; status: ResolvedStatusFilter | null } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const statusIds: StatusId[] = [];
  const seen = new Set<string>();
  let includeNoStatus = false;
  for (const token of parsed.tokens) {
    if (token === TASK_STATUS_NONE_TOKEN) {
      includeNoStatus = true;
      continue;
    }
    if (!isValidEntityId("sts", token)) {
      return { ok: false };
    }
    if (!seen.has(token)) {
      seen.add(token);
      statusIds.push(token);
    }
  }
  if (statusIds.length === 0 && !includeNoStatus) {
    return { ok: true, status: null };
  }
  if (statusIds.length > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return { ok: true, status: { statusIds, includeNoStatus } };
}

function resolveSectionFilter(
  value: RawTaskFilterValue,
): { ok: true; section: ResolvedSectionFilter | null } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const sectionIds: SectionId[] = [];
  const seen = new Set<string>();
  let includeNoSection = false;
  for (const token of parsed.tokens) {
    if (token === TASK_SECTION_NONE_TOKEN) {
      includeNoSection = true;
      continue;
    }
    if (!isValidEntityId("sec", token)) {
      return { ok: false };
    }
    if (!seen.has(token)) {
      seen.add(token);
      sectionIds.push(token);
    }
  }
  if (sectionIds.length === 0 && !includeNoSection) {
    return { ok: true, section: null };
  }
  if (sectionIds.length > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return { ok: true, section: { sectionIds, includeNoSection } };
}

function resolveAssigneeFilter(
  value: RawTaskFilterValue,
  actorUserId: UserId | null,
): { ok: true; assignee: ResolvedAssigneeFilter | null } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const assigneeIds: UserId[] = [];
  const seen = new Set<string>();
  let includeUnassigned = false;
  for (const token of parsed.tokens) {
    if (token === TASK_ASSIGNEE_UNASSIGNED_TOKEN) {
      includeUnassigned = true;
      continue;
    }
    if (token === TASK_ASSIGNEE_ME_TOKEN) {
      if (actorUserId === null) {
        return { ok: false };
      }
      if (!seen.has(actorUserId)) {
        seen.add(actorUserId);
        assigneeIds.push(actorUserId);
      }
      continue;
    }
    if (!isValidEntityId("usr", token)) {
      return { ok: false };
    }
    if (!seen.has(token)) {
      seen.add(token);
      assigneeIds.push(token);
    }
  }
  if (assigneeIds.length === 0 && !includeUnassigned) {
    return { ok: true, assignee: null };
  }
  if (assigneeIds.length > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return { ok: true, assignee: { assigneeIds, includeUnassigned } };
}

function resolveCreatedByFilter(
  value: RawTaskFilterValue,
  actorUserId: UserId | null,
): { ok: true; createdBy: ResolvedCreatedByFilter | null } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  if (parsed.tokens.length === 0) {
    return { ok: true, createdBy: null };
  }
  const userIds: UserId[] = [];
  const seen = new Set<string>();
  for (const rawToken of parsed.tokens) {
    const token =
      rawToken === TASK_CREATED_BY_ME_TOKEN ? actorUserId : rawToken;
    if (token === null || !isValidEntityId("usr", token)) {
      return { ok: false };
    }
    if (!seen.has(token)) {
      seen.add(token);
      userIds.push(token);
    }
  }
  if (userIds.length === 0) {
    return { ok: true, createdBy: null };
  }
  if (userIds.length > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return { ok: true, createdBy: { userIds } };
}

function resolveDueBuckets(
  value: RawTaskFilterValue,
): { ok: true; dueBuckets: TaskDueFilter[] } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const selected = new Set<TaskDueFilter>();
  for (const token of parsed.tokens) {
    if (!isTaskDueFilter(token)) {
      return { ok: false };
    }
    selected.add(token);
  }
  return {
    ok: true,
    dueBuckets: TASK_DUE_FILTERS.filter((bucket) => selected.has(bucket)),
  };
}

function resolveTaskKinds(
  value: RawTaskFilterValue,
): { ok: true; taskKinds: TaskKind[] } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const selected = new Set<TaskKind>();
  for (const token of parsed.tokens) {
    if (!isTaskKind(token)) {
      return { ok: false };
    }
    selected.add(token);
  }
  if (selected.size > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return {
    ok: true,
    taskKinds: TASK_KINDS.filter((kind) => selected.has(kind)),
  };
}

function resolveCycleFilter(
  value: RawTaskFilterValue,
): { ok: true; cycle: ResolvedCycleFilter | null } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const cycleIds: CycleId[] = [];
  const seen = new Set<string>();
  let includeNoCycle = false;
  for (const token of parsed.tokens) {
    if (token === TASK_CYCLE_NONE_TOKEN) {
      includeNoCycle = true;
      continue;
    }
    if (!isValidEntityId("cyc", token)) {
      return { ok: false };
    }
    if (!seen.has(token)) {
      seen.add(token);
      cycleIds.push(token);
    }
  }
  if (cycleIds.length === 0 && !includeNoCycle) {
    return { ok: true, cycle: null };
  }
  if (cycleIds.length > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return { ok: true, cycle: { cycleIds, includeNoCycle } };
}

function resolveTriageStates(
  value: RawTaskFilterValue,
): { ok: true; triageStates: TaskTriageState[] } | { ok: false } {
  const parsed = collectTokens(value);
  if (!parsed.ok) {
    return { ok: false };
  }
  const selected = new Set<TaskTriageState>();
  for (const token of parsed.tokens) {
    if (!isTaskTriageState(token)) {
      return { ok: false };
    }
    selected.add(token);
  }
  if (selected.size > MAX_TASK_FILTER_TOKENS) {
    return { ok: false };
  }
  return {
    ok: true,
    triageStates: TASK_TRIAGE_STATES.filter((st) => selected.has(st)),
  };
}

/**
 * Normalizes and validates untrusted filter input. The workspace time zone
 * determines the default `asOfDate`; explicit `asOfDate` values must be real
 * calendar dates. Repeated `asOfDate`, `completion`, and `includeSubtasks`
 * values are accepted only when they agree.
 */
export function resolveTaskFilter(
  raw: RawTaskFilterInput | undefined,
  context: ResolveTaskFilterContext,
): ResolveTaskFilterResult {
  const timezone =
    typeof context.timezone === "string" &&
    isValidIanaTimezone(context.timezone)
      ? context.timezone
      : DEFAULT_WORKSPACE_TIMEZONE;

  const resolvedAsOfDate = resolveAsOfDate(raw?.asOfDate, context.now, timezone);
  if (!resolvedAsOfDate.ok) {
    return { ok: false, reason: "invalid_as_of_date" };
  }

  const resolvedCompletion = resolveCompletion(raw?.completion);
  if (!resolvedCompletion.ok) {
    return { ok: false, reason: "invalid_completion" };
  }

  const resolvedIncludeSubtasks = resolveIncludeSubtasks(raw?.includeSubtasks);
  if (!resolvedIncludeSubtasks.ok) {
    return { ok: false, reason: "invalid_include_subtasks" };
  }

  const resolvedStatus = resolveStatusFilter(raw?.status);
  if (!resolvedStatus.ok) {
    return { ok: false, reason: "invalid_status" };
  }

  const resolvedSection = resolveSectionFilter(raw?.section);
  if (!resolvedSection.ok) {
    return { ok: false, reason: "invalid_section" };
  }

  const resolvedAssignee = resolveAssigneeFilter(
    raw?.assignee,
    context.actorUserId,
  );
  if (!resolvedAssignee.ok) {
    return { ok: false, reason: "invalid_assignee" };
  }

  const resolvedCreatedBy = resolveCreatedByFilter(
    raw?.createdBy,
    context.actorUserId,
  );
  if (!resolvedCreatedBy.ok) {
    return { ok: false, reason: "invalid_created_by" };
  }

  const resolvedDueBuckets = resolveDueBuckets(raw?.dueBucket);
  if (!resolvedDueBuckets.ok) {
    return { ok: false, reason: "invalid_due_bucket" };
  }

  const resolvedTaskKinds = resolveTaskKinds(raw?.taskKind);
  if (!resolvedTaskKinds.ok) {
    return { ok: false, reason: "invalid_task_kind" };
  }

  const resolvedCycle = resolveCycleFilter(raw?.cycle);
  if (!resolvedCycle.ok) {
    return { ok: false, reason: "invalid_cycle" };
  }

  if (raw?.source && !validSourceFilter(raw.source)) return { ok: false, reason: "invalid_source" };
  const resolvedTriage = resolveTriageStates(raw?.triage);
  if (!resolvedTriage.ok) {
    return { ok: false, reason: "invalid_triage" };
  }

  return {
    ok: true,
    filter: {
      asOfDate: resolvedAsOfDate.asOfDate,
      timezone,
      ...(raw?.source && { source: raw.source }),
      status: resolvedStatus.status,
      section: resolvedSection.section,
      ...(resolvedCycle.cycle ? { cycle: resolvedCycle.cycle } : {}),
      ...(resolvedTriage.triageStates.length > 0
        ? { triageStates: resolvedTriage.triageStates }
        : {}),
      assignee: resolvedAssignee.assignee,
      createdBy: resolvedCreatedBy.createdBy,
      dueBuckets: resolvedDueBuckets.dueBuckets,
      taskKinds: resolvedTaskKinds.taskKinds,
      completion: resolvedCompletion.completion,
      includeSubtasks: resolvedIncludeSubtasks.includeSubtasks,
    },
  };
}

/**
 * Minimal task shape required by the pure filter predicate. `statusCategory`
 * is accepted for compatibility and has no effect on completion.
 */
export interface TaskFilterableTask {
  sourceTags?: SourceTag[];
  statusId: StatusId | null;
  sectionId?: SectionId | null;
  cycleId?: CycleId | null;
  triageState?: TaskTriageState;
  triageSnoozedUntil?: string | null;
  taskKind?: TaskKind;
  assigneeId: UserId | null;
  createdBy?: UserId | null;
  dueOn: string | null;
  completedAt: string | null;
  parentTaskId: TaskPublicId | null;
  deletedAt: string | null;
  statusCategory?: StatusCategory | null;
  customFields?: Record<string, CustomFieldValue>;
}

/**
 * Pure predicate that mirrors the SQL filter one-to-one. Always excludes
 * soft-deleted tasks, never performs project-scope resolution (that belongs to
 * the repository SQL), and treats an empty filter dimension as unrestricted.
 */
export function matchesTaskFilter(
  task: TaskFilterableTask,
  filter: ResolvedTaskFilter,
): boolean {
  if (task.deletedAt !== null) {
    return false;
  }
  if (!filter.includeSubtasks && task.parentTaskId !== null) {
    return false;
  }

  const completed = isTaskCompleted(task);
  if (filter.completion === "completed" && !completed) {
    return false;
  }
  if (filter.completion === "incomplete" && completed) {
    return false;
  }

  if (filter.status !== null) {
    const matchesStatusId =
      task.statusId !== null && filter.status.statusIds.includes(task.statusId);
    const matchesNoStatus =
      filter.status.includeNoStatus && task.statusId === null;
    if (!matchesStatusId && !matchesNoStatus) {
      return false;
    }
  }

  if (filter.source && !matchesSource(task.sourceTags ?? [], filter.source)) return false;
  if (filter.section !== null) {
    const sectionId = task.sectionId ?? null;
    const matchesSectionId =
      sectionId !== null && filter.section.sectionIds.includes(sectionId);
    const matchesNoSection =
      filter.section.includeNoSection && sectionId === null;
    if (!matchesSectionId && !matchesNoSection) {
      return false;
    }
  }

  if (filter.assignee !== null) {
    const matchesAssigneeId =
      task.assigneeId !== null &&
      filter.assignee.assigneeIds.includes(task.assigneeId);
    const matchesUnassigned =
      filter.assignee.includeUnassigned && task.assigneeId === null;
    if (!matchesAssigneeId && !matchesUnassigned) {
      return false;
    }
  }

  if (filter.createdBy !== null) {
    if (
      task.createdBy == null ||
      !filter.createdBy.userIds.includes(task.createdBy)
    ) {
      return false;
    }
  }

  if (
    filter.dueBuckets.length > 0 &&
    !filter.dueBuckets.some((due) =>
      matchesTaskDueFilter(task.dueOn, filter.asOfDate, due),
    )
  ) {
    return false;
  }

  if (filter.taskKinds.length > 0) {
    const kind = task.taskKind ?? "task";
    if (!filter.taskKinds.includes(kind)) {
      return false;
    }
  }

  if (filter.cycle !== undefined && filter.cycle !== null) {
    const cycleId = task.cycleId ?? null;
    const matchesCycleId =
      cycleId !== null && filter.cycle.cycleIds.includes(cycleId);
    const matchesNoCycle = filter.cycle.includeNoCycle && cycleId === null;
    if (!matchesCycleId && !matchesNoCycle) {
      return false;
    }
  }

  if (filter.triageStates && filter.triageStates.length > 0) {
    const rawTriageState = task.triageState ?? "none";
    const effectiveTriageState: TaskTriageState =
      rawTriageState === "snoozed" &&
      typeof task.triageSnoozedUntil === "string" &&
      task.triageSnoozedUntil <= filter.asOfDate
        ? "pending"
        : rawTriageState;
    if (!filter.triageStates.includes(effectiveTriageState)) {
      return false;
    }
  }

  if (filter.customFields && filter.customFields.length > 0) {
    const cfMap = task.customFields ?? {};
    for (const clause of filter.customFields) {
      const val = cfMap[clause.fieldId];
      if (clause.isEmpty) {
        if (
          val !== undefined &&
          !(Array.isArray(val) && val.length === 0)
        ) {
          return false;
        }
        continue;
      }
      if (val === undefined) {
        return false;
      }
      switch (clause.fieldType) {
        case "text":
          if (val !== clause.textValue) return false;
          break;
        case "number":
          if (val !== clause.numberValue) return false;
          break;
        case "date":
          if (val !== clause.dateValue) return false;
          break;
        case "user":
          if (val !== clause.userValue) return false;
          break;
        case "boolean":
          if (val !== clause.boolValue) return false;
          break;
        case "single_select":
          if (val !== clause.optionId) return false;
          break;
        case "multi_select":
          if (
            !Array.isArray(val) ||
            !clause.optionId ||
            !val.includes(clause.optionId)
          ) {
            return false;
          }
          break;
      }
    }
  }

  return true;
}

/** Bucket actual timestamps only. A Done status alone has no calendar date. */
export function completionWeek(asOfDate: string, timezone: string) {
  const { start, end } = getTaskDueWeekBounds(asOfDate, "this_week");
  const format = new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  function date(timestamp: string | null) {
    if (!timestamp) return null;
    const instant = new Date(timestamp);
    return Number.isFinite(instant.getTime()) ? format.format(instant) : null;
  }
  function includes(timestamp: string | null) {
    const day = date(timestamp);
    return !!day && day >= start && day <= end;
  }
  return { start, end, date, includes };
}
