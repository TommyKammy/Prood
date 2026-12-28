import { isValidIsoDate } from "./iso-date.js";
import { isoDateToDayNumber } from "./schedule.js";
import { addDaysToIsoDate } from "./task-filter.js";

export const RECURRENCE_FREQUENCIES = [
  "daily",
  "weekly",
  "monthly",
  "yearly",
] as const;

export type RecurrenceFrequency = (typeof RECURRENCE_FREQUENCIES)[number];

export const RECURRENCE_END_MODES = [
  "never",
  "until_date",
  "max_occurrences",
] as const;

export type RecurrenceEndMode = (typeof RECURRENCE_END_MODES)[number];

export const MAX_RECURRENCE_INTERVAL = 365;
export const MAX_RECURRENCE_OCCURRENCES = 1000;

export interface TaskRecurrenceRuleInput {
  frequency: RecurrenceFrequency;
  interval?: number;
  daysOfWeek?: number[];
  dayOfMonth?: number | null;
  endMode?: RecurrenceEndMode;
  endDate?: string | null;
  maxOccurrences?: number | null;
  enabled?: boolean;
}

export interface NormalizedTaskRecurrenceRule {
  frequency: RecurrenceFrequency;
  interval: number;
  daysOfWeek: number[];
  dayOfMonth: number | null;
  endMode: RecurrenceEndMode;
  endDate: string | null;
  maxOccurrences: number | null;
  enabled: boolean;
}

const VALID_FREQUENCY_SET = new Set<string>(RECURRENCE_FREQUENCIES);
const VALID_END_MODE_SET = new Set<string>(RECURRENCE_END_MODES);
const ALLOWED_RULE_KEYS = new Set([
  "frequency",
  "interval",
  "daysOfWeek",
  "dayOfMonth",
  "endMode",
  "endDate",
  "maxOccurrences",
  "enabled",
  "expectedVersion",
  "expectedRecurrenceId",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function daysInCalendarMonth(year: number, month: number): number {
  switch (month) {
    case 2:
      return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default:
      return 31;
  }
}

function formatCalendarDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function parseIsoCalendarParts(iso: string): {
  year: number;
  month: number;
  day: number;
} {
  return {
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
  };
}

/**
 * Validates and normalizes a single-task recurrence rule (`v38`).
 */
export function validateTaskRecurrenceRule(
  raw: unknown,
): { ok: true; value: NormalizedTaskRecurrenceRule } | { ok: false } {
  if (!isPlainRecord(raw)) {
    return { ok: false };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      return { ok: false };
    }
  }
  if (typeof raw.frequency !== "string" || !VALID_FREQUENCY_SET.has(raw.frequency)) {
    return { ok: false };
  }
  const frequency = raw.frequency as RecurrenceFrequency;

  const interval = raw.interval === undefined ? 1 : raw.interval;
  if (
    typeof interval !== "number" ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    interval > MAX_RECURRENCE_INTERVAL
  ) {
    return { ok: false };
  }

  let daysOfWeek: number[] = [];
  if (raw.daysOfWeek !== undefined) {
    if (!Array.isArray(raw.daysOfWeek) || raw.daysOfWeek.length > 7) {
      return { ok: false };
    }
    const set = new Set<number>();
    for (const entry of raw.daysOfWeek) {
      if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0 || entry > 6) {
        return { ok: false };
      }
      set.add(entry);
    }
    if (frequency === "weekly") {
      daysOfWeek = Array.from(set).sort((a, b) => a - b);
    } else if (set.size > 0) {
      return { ok: false };
    }
  }

  let dayOfMonth: number | null = null;
  if (raw.dayOfMonth !== undefined && raw.dayOfMonth !== null) {
    if (
      frequency !== "monthly" ||
      typeof raw.dayOfMonth !== "number" ||
      !Number.isInteger(raw.dayOfMonth) ||
      raw.dayOfMonth < 1 ||
      raw.dayOfMonth > 31
    ) {
      return { ok: false };
    }
    dayOfMonth = raw.dayOfMonth;
  }

  const endModeRaw = raw.endMode === undefined ? "never" : raw.endMode;
  if (typeof endModeRaw !== "string" || !VALID_END_MODE_SET.has(endModeRaw)) {
    return { ok: false };
  }
  const endMode = endModeRaw as RecurrenceEndMode;

  let endDate: string | null = null;
  if (endMode === "until_date") {
    if (typeof raw.endDate !== "string" || !isValidIsoDate(raw.endDate)) {
      return { ok: false };
    }
    endDate = raw.endDate;
  } else if (raw.endDate !== undefined && raw.endDate !== null) {
    return { ok: false };
  }

  let maxOccurrences: number | null = null;
  if (endMode === "max_occurrences") {
    if (
      typeof raw.maxOccurrences !== "number" ||
      !Number.isInteger(raw.maxOccurrences) ||
      raw.maxOccurrences < 1 ||
      raw.maxOccurrences > MAX_RECURRENCE_OCCURRENCES
    ) {
      return { ok: false };
    }
    maxOccurrences = raw.maxOccurrences;
  } else if (raw.maxOccurrences !== undefined && raw.maxOccurrences !== null) {
    return { ok: false };
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      return { ok: false };
    }
    enabled = raw.enabled;
  }

  return {
    ok: true,
    value: {
      frequency,
      interval,
      daysOfWeek,
      dayOfMonth,
      endMode,
      endDate,
      maxOccurrences,
      enabled,
    },
  };
}

function advanceAnchorDate(
  rule: NormalizedTaskRecurrenceRule,
  anchorIso: string,
): string {
  switch (rule.frequency) {
    case "daily":
      return addDaysToIsoDate(anchorIso, rule.interval);
    case "weekly": {
      if (rule.daysOfWeek.length === 0) {
        return addDaysToIsoDate(anchorIso, 7 * rule.interval);
      }
      const { year, month, day } = parseIsoCalendarParts(anchorIso);
      const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
      const nextSameWeek = rule.daysOfWeek.find((d) => d > weekday);
      if (nextSameWeek !== undefined) {
        return addDaysToIsoDate(anchorIso, nextSameWeek - weekday);
      }
      const deltaDays = -weekday + 7 * rule.interval + rule.daysOfWeek[0]!;
      return addDaysToIsoDate(anchorIso, deltaDays);
    }
    case "monthly": {
      const { year, month, day } = parseIsoCalendarParts(anchorIso);
      const totalMonths = year * 12 + (month - 1) + rule.interval;
      const nextYear = Math.floor(totalMonths / 12);
      const nextMonth = (totalMonths % 12) + 1;
      const desiredDay = rule.dayOfMonth ?? day;
      const clampedDay = Math.min(desiredDay, daysInCalendarMonth(nextYear, nextMonth));
      return formatCalendarDate(nextYear, nextMonth, clampedDay);
    }
    case "yearly": {
      const { year, month, day } = parseIsoCalendarParts(anchorIso);
      const nextYear = year + rule.interval;
      const clampedDay = Math.min(day, daysInCalendarMonth(nextYear, month));
      return formatCalendarDate(nextYear, month, clampedDay);
    }
  }
}

/**
 * Computes `{ startOn, dueOn }` for the next recurring occurrence triggered when
 * completing a task. Returns `null` if end bounds (`until_date` / `max_occurrences`)
 * prevent spawning another occurrence.
 */
export function computeNextOccurrenceDates(
  rule: NormalizedTaskRecurrenceRule & { occurrencesCreated: number },
  current: { startOn: string | null; dueOn: string | null },
  fallbackIsoDate: string,
): { startOn: string | null; dueOn: string | null } | null {
  if (!rule.enabled) {
    return null;
  }
  if (
    rule.endMode === "max_occurrences" &&
    rule.maxOccurrences !== null &&
    rule.occurrencesCreated >= rule.maxOccurrences
  ) {
    return null;
  }

  let nextStartOn: string | null = null;
  let nextDueOn: string | null = null;

  if (current.dueOn !== null) {
    nextDueOn = advanceAnchorDate(rule, current.dueOn);
    if (current.startOn !== null) {
      const durationDays =
        isoDateToDayNumber(current.dueOn) - isoDateToDayNumber(current.startOn);
      nextStartOn = addDaysToIsoDate(nextDueOn, -durationDays);
    }
  } else if (current.startOn !== null) {
    nextStartOn = advanceAnchorDate(rule, current.startOn);
  } else {
    nextDueOn = advanceAnchorDate(rule, fallbackIsoDate);
  }

  if (
    (nextStartOn !== null && !isValidIsoDate(nextStartOn)) ||
    (nextDueOn !== null && !isValidIsoDate(nextDueOn))
  ) {
    return null;
  }

  const comparisonDate = nextDueOn ?? nextStartOn;
  if (
    rule.endMode === "until_date" &&
    rule.endDate !== null &&
    comparisonDate !== null &&
    comparisonDate > rule.endDate
  ) {
    return null;
  }

  return { startOn: nextStartOn, dueOn: nextDueOn };
}
