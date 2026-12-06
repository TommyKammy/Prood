import { isValidIsoDate } from "./iso-date.js";
import { dayNumberToIsoDate, isoDateToDayNumber, parseIsoDateParts } from "./schedule.js";
import { DEFAULT_WORKSPACE_TIMEZONE, isValidIanaTimezone } from "./timezone.js";

/**
 * Pure, zero-dependency 5-field cron parser, IANA timezone evaluator, and
 * workspace-timezone relative due-date trigger calculator (Stage 4 PR 24).
 */

export type ScheduledJobKind =
  | "cron_rule"
  | "due_reminder"
  | "stalled_task"
  | "recurring_task";

export type ScheduleMisfirePolicy = "fire_once" | "skip";

export type DueReminderTriggerKind =
  | "due_before_1h"
  | "due_today"
  | "due_overdue";

export type ScheduledJobRunStatus =
  | "succeeded"
  | "skipped"
  | "denied"
  | "failed";

export interface ParsedCronField {
  readonly wildcard: boolean;
  readonly values: ReadonlySet<number>;
}

export interface ParsedCronExpression {
  readonly raw: string;
  readonly minute: ParsedCronField;
  readonly hour: ParsedCronField;
  readonly dayOfMonth: ParsedCronField;
  readonly month: ParsedCronField;
  readonly dayOfWeek: ParsedCronField;
}

export interface ZonedDateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly dayOfWeek: number; // 0 = Sunday .. 6 = Saturday
  readonly isoDate: string; // YYYY-MM-DD
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATTER_CACHE = 64;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MAX_LOOKAHEAD_MS = 4 * 366 * 24 * MS_PER_HOUR;

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = isValidIanaTimezone(timeZone)
    ? timeZone
    : DEFAULT_WORKSPACE_TIMEZONE;
  let fmt = FORMATTER_CACHE.get(tz);
  if (!fmt) {
    if (FORMATTER_CACHE.size >= MAX_FORMATTER_CACHE) {
      const oldest = FORMATTER_CACHE.keys().next().value;
      if (oldest !== undefined) {
        FORMATTER_CACHE.delete(oldest);
      }
    }
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    FORMATTER_CACHE.set(tz, fmt);
  }
  return fmt;
}

/**
 * Extracts deterministic calendar & wall-clock parts of `date` in `timeZone`.
 */
export function getZonedDateTimeParts(
  date: Date,
  timeZone: string = DEFAULT_WORKSPACE_TIMEZONE,
): ZonedDateTimeParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
      case "weekday":
        dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
        break;
    }
  }

  const isoDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, hour, minute, second, dayOfWeek, isoDate };
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const zoned = getZonedDateTimeParts(new Date(utcMs), timeZone);
  const zonedAsUtcMs = Date.UTC(
    zoned.year,
    zoned.month - 1,
    zoned.day,
    zoned.hour,
    zoned.minute,
    zoned.second,
    0,
  );
  return zonedAsUtcMs - utcMs;
}

/**
 * Resolves a civil wall-clock timestamp in an IANA `timeZone` into a UTC `Date`.
 * - For DST fall-back overlaps (ambiguous wall times), deterministically picks
 *   the first occurrence (pre-transition offset), matching Temporal "compatible".
 * - For DST spring-forward gaps (nonexistent wall times, e.g. 02:00 Europe/Berlin
 *   on 2026-03-29), explicitly resolves forward into the post-transition offset
 *   (03:00 CEST / 01:00Z) rather than oscillating backward before the transition.
 */
export function zonedWallTimeToUtc(
  wall: {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second?: number;
  },
  timeZone: string = DEFAULT_WORKSPACE_TIMEZONE,
): Date {
  const targetAsUtcMs = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second ?? 0,
    0,
  );
  const initialOffset = getTimeZoneOffsetMs(targetAsUtcMs, timeZone);
  const approxUtcMs = targetAsUtcMs - initialOffset;
  const offsetEarlier = getTimeZoneOffsetMs(
    approxUtcMs - 4 * MS_PER_HOUR,
    timeZone,
  );
  const offsetLater = getTimeZoneOffsetMs(
    approxUtcMs + 4 * MS_PER_HOUR,
    timeZone,
  );

  const candEarlier = targetAsUtcMs - offsetEarlier;
  if (
    candEarlier + getTimeZoneOffsetMs(candEarlier, timeZone) === targetAsUtcMs
  ) {
    return new Date(candEarlier);
  }

  const candLater = targetAsUtcMs - offsetLater;
  if (candLater + getTimeZoneOffsetMs(candLater, timeZone) === targetAsUtcMs) {
    return new Date(candLater);
  }

  // Nonexistent wall time inside a spring-forward gap: push forward into the
  // post-transition timeline so deadlines never fire early before the transition.
  return new Date(candEarlier);
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  isDayOfWeek: boolean,
): ParsedCronField | null {
  if (!token || token.length > 64) {
    return null;
  }
  const values = new Set<number>();
  const segments = token.split(",");
  if (segments.length === 0 || segments.length > 64) {
    return null;
  }
  // Standard Vixie-cron wildcard semantics: both `*` and stepped wildcards (`*/N`)
  // count as wildcard fields so `0 9 */1 * 1` does not activate the DOM/DOW OR branch.
  const wildcard = segments.every(
    (segment) => segment === "*" || segment.startsWith("*/"),
  );

  const normalize = (v: number): number =>
    isDayOfWeek && v === 7 ? 0 : v;

  for (const segment of segments) {
    if (!segment) return null;
    const stepParts = segment.split("/");
    if (stepParts.length > 2) return null;

    let step = 1;
    if (stepParts.length === 2) {
      if (!/^\d{1,2}$/.test(stepParts[1]!)) return null;
      step = Number(stepParts[1]);
      if (!Number.isInteger(step) || step <= 0 || step > max - min + 1) {
        return null;
      }
    }

    const rangeToken = stepParts[0]!;
    let start: number;
    let end: number;
    if (rangeToken === "*") {
      start = min;
      end = isDayOfWeek ? 6 : max;
    } else if (rangeToken.includes("-")) {
      const bounds = rangeToken.split("-");
      if (
        bounds.length !== 2 ||
        !/^\d{1,2}$/.test(bounds[0]!) ||
        !/^\d{1,2}$/.test(bounds[1]!)
      ) {
        return null;
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) {
        return null;
      }
    } else {
      if (!/^\d{1,2}$/.test(rangeToken)) return null;
      start = Number(rangeToken);
      if (start < min || start > max) {
        return null;
      }
      if (isDayOfWeek && start === 7 && stepParts.length === 2) {
        start = 0;
      }
      end = stepParts.length === 2 ? (isDayOfWeek ? 6 : max) : start;
      if (start > end) {
        return null;
      }
    }

    for (let current = start; current <= end; current += step) {
      values.add(normalize(current));
    }
  }

  if (values.size === 0) {
    return null;
  }
  return { wildcard, values };
}

/**
 * Parses a standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`).
 * Returns `null` if invalid.
 */
export function parseCronExpression(expr: string): ParsedCronExpression | null {
  if (typeof expr !== "string") {
    return null;
  }
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > 120) {
    return null;
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return null;
  }

  const minute = parseCronField(fields[0]!, 0, 59, false);
  const hour = parseCronField(fields[1]!, 0, 23, false);
  const dayOfMonth = parseCronField(fields[2]!, 1, 31, false);
  const month = parseCronField(fields[3]!, 1, 12, false);
  const dayOfWeek = parseCronField(fields[4]!, 0, 7, true);

  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) {
    return null;
  }

  return {
    raw: fields.join(" "),
    minute,
    hour,
    dayOfMonth,
    month,
    dayOfWeek,
  };
}

export function isValidCronExpression(expr: unknown): expr is string {
  return typeof expr === "string" && parseCronExpression(expr) !== null;
}

export function cronMatchesZonedParts(
  parsed: ParsedCronExpression,
  parts: ZonedDateTimeParts,
): boolean {
  if (!parsed.month.values.has(parts.month)) return false;
  if (!parsed.hour.values.has(parts.hour)) return false;
  if (!parsed.minute.values.has(parts.minute)) return false;

  const domMatch = parsed.dayOfMonth.values.has(parts.day);
  const dowMatch = parsed.dayOfWeek.values.has(parts.dayOfWeek);
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function dayMatches(
  parsed: ParsedCronExpression,
  parts: ZonedDateTimeParts,
): boolean {
  if (!parsed.month.values.has(parts.month)) return false;
  const domMatch = parsed.dayOfMonth.values.has(parts.day);
  const dowMatch = parsed.dayOfWeek.values.has(parts.dayOfWeek);
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

/**
 * Computes the next UTC `Date` strictly after `afterDate` matching `cronExpr`
 * in the given IANA `timeZone`.
 */
export function computeNextCronFireAt(
  cronExpr: string,
  afterDate: Date,
  timeZone: string = DEFAULT_WORKSPACE_TIMEZONE,
): Date | null {
  const parsed = parseCronExpression(cronExpr);
  if (!parsed || !isValidIanaTimezone(timeZone)) {
    return null;
  }
  const startMs =
    Math.floor(afterDate.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE +
    MS_PER_MINUTE;
  const limitMs = startMs + MAX_LOOKAHEAD_MS;
  let cursorMs = startMs;

  while (cursorMs <= limitMs) {
    const parts = getZonedDateTimeParts(new Date(cursorMs), timeZone);
    if (!dayMatches(parsed, parts)) {
      // DST-proof forward jump that never skips 00:00 of the next calendar day
      if (parts.hour < 21) {
        const jumpMinutes = (21 - parts.hour) * 60 - parts.minute;
        cursorMs += Math.max(1, jumpMinutes) * MS_PER_MINUTE;
      } else if (parts.hour < 23) {
        const jumpMinutes = 60 - parts.minute;
        cursorMs += Math.max(1, jumpMinutes) * MS_PER_MINUTE;
      } else {
        const stepMinutes = 15 - (parts.minute % 15);
        cursorMs += stepMinutes * MS_PER_MINUTE;
      }
      continue;
    }
    if (!parsed.hour.values.has(parts.hour)) {
      // Align to next 15-minute local boundary so :00 of matching hours is never skipped,
      // while preserving 30-/45-minute timezone offsets & DST transitions.
      const stepMinutes = 15 - (parts.minute % 15);
      cursorMs += stepMinutes * MS_PER_MINUTE;
      continue;
    }
    if (parsed.minute.values.has(parts.minute)) {
      // On DST fall-back ambiguous hours, a fixed-hour (non-wildcard) cron
      // expression would otherwise fire twice for the same local wall-clock
      // time (e.g. 01:30 EDT and 01:30 EST). Skip the second occurrence to
      // match `zonedWallTimeToUtc`'s "first occurrence" policy.
      if (!parsed.hour.wildcard) {
        const oneHourEarlier = getZonedDateTimeParts(
          new Date(cursorMs - 60 * MS_PER_MINUTE),
          timeZone,
        );
        if (
          oneHourEarlier.year === parts.year &&
          oneHourEarlier.month === parts.month &&
          oneHourEarlier.day === parts.day &&
          oneHourEarlier.hour === parts.hour &&
          oneHourEarlier.minute === parts.minute
        ) {
          cursorMs += MS_PER_MINUTE;
          continue;
        }
      }
      return new Date(cursorMs);
    }
    cursorMs += MS_PER_MINUTE;
  }
  return null;
}

/**
 * Computes the latest UTC `Date` in `[notBeforeDate, atOrBeforeDate]` matching
 * `cronExpr` in the given IANA `timeZone`. Used for bounded `fire_once` misfire
 * recovery after worker downtime without firing a storm of missed slots.
 */
export function computeLatestCronFireAt(
  cronExpr: string,
  atOrBeforeDate: Date,
  notBeforeDate: Date,
  timeZone: string = DEFAULT_WORKSPACE_TIMEZONE,
): Date | null {
  const parsed = parseCronExpression(cronExpr);
  if (!parsed || !isValidIanaTimezone(timeZone)) {
    return null;
  }
  const endMs =
    Math.floor(atOrBeforeDate.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE;
  const minMs = Math.max(
    Math.floor(notBeforeDate.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE,
    endMs - MAX_LOOKAHEAD_MS,
  );
  let cursorMs = endMs;

  while (cursorMs >= minMs) {
    const parts = getZonedDateTimeParts(new Date(cursorMs), timeZone);
    if (!dayMatches(parsed, parts)) {
      // DST-proof backward jump that never skips 23:59 of the previous calendar day
      if (parts.hour > 2) {
        const jumpMinutes = (parts.hour - 2) * 60 + parts.minute;
        cursorMs -= Math.max(1, jumpMinutes) * MS_PER_MINUTE;
      } else if (parts.hour > 0) {
        const jumpMinutes = parts.minute + 1;
        cursorMs -= jumpMinutes * MS_PER_MINUTE;
      } else {
        const stepMinutes = (parts.minute % 15) + 1;
        cursorMs -= stepMinutes * MS_PER_MINUTE;
      }
      continue;
    }
    if (!parsed.hour.values.has(parts.hour)) {
      // Align to previous :59/:44/:29/:14 local boundary so :59 of matching hours is never skipped.
      const stepMinutes = (parts.minute % 15) + 1;
      cursorMs -= stepMinutes * MS_PER_MINUTE;
      continue;
    }
    if (parsed.minute.values.has(parts.minute)) {
      // On DST fall-back ambiguous hours, a fixed-hour (non-wildcard) cron
      // expression would otherwise fire twice for the same local wall-clock
      // time (e.g. 01:30 EDT and 01:30 EST). Skip the second occurrence to
      // match `zonedWallTimeToUtc`'s "first occurrence" policy.
      if (!parsed.hour.wildcard) {
        const oneHourEarlier = getZonedDateTimeParts(
          new Date(cursorMs - 60 * MS_PER_MINUTE),
          timeZone,
        );
        if (
          oneHourEarlier.year === parts.year &&
          oneHourEarlier.month === parts.month &&
          oneHourEarlier.day === parts.day &&
          oneHourEarlier.hour === parts.hour &&
          oneHourEarlier.minute === parts.minute
        ) {
          cursorMs += MS_PER_MINUTE;
          continue;
        }
      }
      return new Date(cursorMs);
    }
    cursorMs -= MS_PER_MINUTE;
  }
  return null;
}

/**
 * Formats a UTC minute instant as a deterministic slot key token (`YYYY-MM-DDTHH:MMZ`).
 */
export function formatUtcMinuteSlot(date: Date): string {
  return date.toISOString().slice(0, 16) + "Z";
}

export interface DueReminderEvaluation {
  readonly deadlineUtc: Date;
  readonly oneHourBeforeUtc: Date;
  readonly activeTriggers: DueReminderTriggerKind[];
}

/**
 * Deterministically evaluates workspace-timezone relative due-date triggers
 * (`due_before_1h`, `due_today`, `due_overdue`) for a task's `dueOn` (`YYYY-MM-DD`).
 *
 * - Default `cutoffHour` is `24` (end of the `dueOn` calendar day, i.e. `00:00` of `dueOn + 1` in `timeZone`).
 * - When `cutoffHour` is `1..23`, the deadline is `cutoffHour:00` on `dueOn` in `timeZone`.
 * - `due_before_1h` is active in `[deadline - 1h, deadline)`.
 * - `due_today` is active on the `dueOn` calendar day (at/after optional `notifyHour`) before `deadline`.
 * - `due_overdue` is active at/after `deadline`.
 */
export function evaluateDueReminderTriggers(input: {
  dueOn: string;
  now: Date;
  timeZone: string;
  cutoffHour?: number;
  notifyHour?: number;
}): DueReminderEvaluation | null {
  if (!isValidIsoDate(input.dueOn)) {
    return null;
  }
  const tz = isValidIanaTimezone(input.timeZone)
    ? input.timeZone
    : DEFAULT_WORKSPACE_TIMEZONE;
  const cutoffHour = input.cutoffHour ?? 24;
  if (!Number.isInteger(cutoffHour) || cutoffHour < 1 || cutoffHour > 24) {
    return null;
  }
  const notifyHour = input.notifyHour;
  if (
    notifyHour !== undefined &&
    (!Number.isInteger(notifyHour) || notifyHour < 0 || notifyHour > 23)
  ) {
    return null;
  }

  let deadlineUtc: Date;
  if (cutoffHour === 24) {
    const nextIso = dayNumberToIsoDate(isoDateToDayNumber(input.dueOn) + 1);
    const nextParts = parseIsoDateParts(nextIso)!;
    deadlineUtc = zonedWallTimeToUtc(
      {
        year: nextParts.year,
        month: nextParts.month,
        day: nextParts.day,
        hour: 0,
        minute: 0,
        second: 0,
      },
      tz,
    );
  } else {
    const dueParts = parseIsoDateParts(input.dueOn)!;
    deadlineUtc = zonedWallTimeToUtc(
      {
        year: dueParts.year,
        month: dueParts.month,
        day: dueParts.day,
        hour: cutoffHour,
        minute: 0,
        second: 0,
      },
      tz,
    );
  }

  const oneHourBeforeUtc = new Date(deadlineUtc.getTime() - MS_PER_HOUR);
  const nowMs = input.now.getTime();
  const nowParts = getZonedDateTimeParts(input.now, tz);
  const activeTriggers: DueReminderTriggerKind[] = [];

  if (nowMs >= deadlineUtc.getTime()) {
    activeTriggers.push("due_overdue");
  } else {
    if (
      nowParts.isoDate === input.dueOn &&
      (notifyHour === undefined || nowParts.hour >= notifyHour)
    ) {
      activeTriggers.push("due_today");
    }
    if (nowMs >= oneHourBeforeUtc.getTime()) {
      activeTriggers.push("due_before_1h");
    }
  }

  return { deadlineUtc, oneHourBeforeUtc, activeTriggers };
}
