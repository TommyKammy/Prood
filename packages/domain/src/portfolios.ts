import { getTaskDueWeekBounds } from "./task-filter.js";
export const PORTFOLIO_COLORS = [
  "slate",
  "red",
  "amber",
  "green",
  "blue",
  "indigo",
  "purple",
  "pink",
] as const;

export type PortfolioColor = (typeof PORTFOLIO_COLORS)[number];

const PORTFOLIO_COLOR_SET = /*#__PURE__*/ new Set<string>(PORTFOLIO_COLORS);

export const MAX_PORTFOLIO_NAME_LENGTH = 100;
export const MAX_PORTFOLIO_DESCRIPTION_LENGTH = 500;
export const MAX_PORTFOLIOS_PER_WORKSPACE = 100;
export const MAX_PROJECTS_PER_PORTFOLIO = 100;

export const DEFAULT_USER_WEEKLY_CAPACITY_TASKS = 10;
export const DEFAULT_USER_WEEKLY_CAPACITY_HOURS = 40;
export const DEFAULT_TASK_HOURS = 4;

export const MIN_CAPACITY_TASKS = 1;
export const MAX_CAPACITY_TASKS = 500;
export const MIN_CAPACITY_HOURS = 1;
export const MAX_CAPACITY_HOURS = 168;
export const MIN_DEFAULT_TASK_HOURS = 0.25;
export const MAX_DEFAULT_TASK_HOURS = 40;

/** Checks whether `value` is a supported portfolio badge color token. */
export function isPortfolioColor(value: unknown): value is PortfolioColor {
  return typeof value === "string" && PORTFOLIO_COLOR_SET.has(value);
}

/** Validates and normalizes a portfolio name (`1..100` chars after trim). */
export function validatePortfolioName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_PORTFOLIO_NAME_LENGTH
  ) {
    return null;
  }
  return normalized;
}

/** Validates and normalizes a portfolio description (`0..500` chars after trim). */
export function validatePortfolioDescription(value: unknown): string | null {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  if (normalized.length > MAX_PORTFOLIO_DESCRIPTION_LENGTH) {
    return null;
  }
  return normalized;
}

/** Validates and normalizes user weekly capacity settings. */
export function validateUserCapacityInput(input: {
  readonly weeklyCapacityTasks?: unknown;
  readonly weeklyCapacityHours?: unknown;
  readonly defaultTaskHours?: unknown;
}):
  | {
      readonly ok: true;
      readonly weeklyCapacityTasks: number;
      readonly weeklyCapacityHours: number;
      readonly defaultTaskHours: number;
    }
  | { readonly ok: false } {
  const { weeklyCapacityTasks, weeklyCapacityHours, defaultTaskHours } = input;
  if (
    typeof weeklyCapacityTasks !== "number" ||
    !Number.isInteger(weeklyCapacityTasks) ||
    weeklyCapacityTasks < MIN_CAPACITY_TASKS ||
    weeklyCapacityTasks > MAX_CAPACITY_TASKS
  ) {
    return { ok: false };
  }
  if (
    typeof weeklyCapacityHours !== "number" ||
    !Number.isFinite(weeklyCapacityHours) ||
    weeklyCapacityHours < MIN_CAPACITY_HOURS ||
    weeklyCapacityHours > MAX_CAPACITY_HOURS
  ) {
    return { ok: false };
  }
  let resolvedTaskHours = DEFAULT_TASK_HOURS;
  if (defaultTaskHours !== undefined) {
    if (
      typeof defaultTaskHours !== "number" ||
      !Number.isFinite(defaultTaskHours) ||
      defaultTaskHours < MIN_DEFAULT_TASK_HOURS ||
      defaultTaskHours > MAX_DEFAULT_TASK_HOURS
    ) {
      return { ok: false };
    }
    resolvedTaskHours = Math.round(defaultTaskHours * 100) / 100;
  }
  return {
    ok: true,
    weeklyCapacityTasks,
    weeklyCapacityHours: Math.round(weeklyCapacityHours * 100) / 100,
    defaultTaskHours: resolvedTaskHours,
  };
}

/**
 * Computes estimated workload hours, utilization percentage (max of task-cap
 * and hour-cap percentages, rounded to 1 decimal), and overload status.
 */
export function computeCapacityUtilization(
  openTasks: number,
  weeklyCapacityTasks: number,
  weeklyCapacityHours: number,
  defaultTaskHours: number,
  effortHours?: number,
): {
  readonly estimatedHours: number;
  readonly utilizationPct: number;
  readonly overloaded: boolean;
} {
  const safeOpen = Math.max(0, openTasks);
  const estimatedHours = Math.round((effortHours ?? safeOpen * defaultTaskHours) * 100) / 100;
  const taskRatio =
    weeklyCapacityTasks > 0 ? (safeOpen / weeklyCapacityTasks) * 100 : 0;
  const hourRatio =
    weeklyCapacityHours > 0 ? (estimatedHours / weeklyCapacityHours) * 100 : 0;
  const rawPct = Math.max(taskRatio, hourRatio);
  const utilizationPct = Math.round(rawPct * 10) / 10;
  const overloaded =
    safeOpen > weeklyCapacityTasks || estimatedHours > weeklyCapacityHours;
  return {
    estimatedHours,
    utilizationPct,
    overloaded,
  };
}

// Work in hundredths of an hour. Cumulative rounding conserves the estimate
// across week boundaries even for very small estimates and long spans.
export function workloadHours(hours: number, startOn: string | null, dueOn: string | null,
  asOfDate: string, period: "this_week" | "next_week" | "none" | "all", distribute: boolean) {
  if (period === "all") return hours;
  if (period === "none") return dueOn ? 0 : hours;
  if (!dueOn) return 0;
  const { start, end } = getTaskDueWeekBounds(asOfDate, period);
  const deadline = dueOn >= start && dueOn <= end ? hours : 0;
  if (!distribute || !startOn || startOn > dueOn) return deadline;
  if (dueOn < start || startOn > end) return 0;
  // Complete weeks plus at most six remaining days, inclusive, in UTC.
  const first = Date.parse(startOn);
  const weekday = new Date(first).getUTCDay();
  const count = (until: string, inclusive: number) => {
    const days = Math.max(0, (Date.parse(until) - first) / 86400000 + inclusive);
    let n = Math.floor(days / 7) * 5;
    for (let i = 0; i < days % 7; i++) {
      const day = (weekday + i) % 7;
      if (day !== 0 && day !== 6) n++;
    }
    return n;
  };
  const total = count(dueOn, 1);
  if (!total) return deadline;
  const through = (date: string, inclusive: number) =>
    Math.round(Math.round(hours * 100) * Math.min(count(date, inclusive), total) / total);
  return (through(end, 1) - through(start, 0)) / 100;
}
