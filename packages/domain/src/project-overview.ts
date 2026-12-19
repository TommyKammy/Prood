export const MAX_OVERVIEW_GOALS = 20;
export const MAX_OVERVIEW_SUCCESS_CRITERIA = 20;
export const MAX_OVERVIEW_RESOURCES = 30;
export const MAX_OVERVIEW_ITEM_TITLE = 200;
export const MAX_OVERVIEW_ITEM_DETAIL = 1000;
export const MAX_OVERVIEW_URL_LENGTH = 2048;

export type ProjectOverviewRiskReason = "blocked" | "overdue" | "report_concern";

const RISK_REASON_ORDER: Record<ProjectOverviewRiskReason, number> = {
  blocked: 0,
  overdue: 1,
  report_concern: 2,
};

/**
 * Validates that a resource URL is an absolute `http:` or `https:` URL within
 * length bounds. Rejects `javascript:`, `data:`, `file:`, and malformed URLs.
 */
export function isSafeExternalHttpUrl(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OVERVIEW_URL_LENGTH) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface ProjectOverviewTaskDateInput {
  readonly startOn: string | null;
  readonly dueOn: string | null;
}

export interface ProjectOverviewDateSummary {
  readonly explicitStartDate: string | null;
  readonly explicitDueDate: string | null;
  readonly inferredStartDate: string | null;
  readonly inferredDueDate: string | null;
}

/**
 * Keeps user-configured explicit project dates separate from dates inferred
 * from visible project tasks and placements.
 */
export function computeProjectOverviewDateSummary(
  explicitStartDate: string | null,
  explicitDueDate: string | null,
  taskDates: readonly ProjectOverviewTaskDateInput[],
): ProjectOverviewDateSummary {
  let inferredStartDate: string | null = null;
  let inferredDueDate: string | null = null;

  for (const entry of taskDates) {
    const startCandidate = entry.startOn ?? entry.dueOn;
    if (
      startCandidate !== null &&
      (inferredStartDate === null || startCandidate < inferredStartDate)
    ) {
      inferredStartDate = startCandidate;
    }
    if (
      entry.dueOn !== null &&
      (inferredDueDate === null || entry.dueOn > inferredDueDate)
    ) {
      inferredDueDate = entry.dueOn;
    }
  }

  return {
    explicitStartDate,
    explicitDueDate,
    inferredStartDate,
    inferredDueDate,
  };
}

export interface ProjectOverviewBlockedRiskInput {
  readonly taskId: string;
  readonly title: string;
  readonly dueOn: string | null;
  readonly blockerCount: number;
  readonly blockerTitles: readonly string[];
  readonly hasRestrictedBlocker: boolean;
}

export interface ProjectOverviewOverdueRiskInput {
  readonly taskId: string;
  readonly title: string;
  readonly dueOn: string | null;
}

export interface ProjectOverviewReportConcernTaskInput {
  readonly taskId: string;
  readonly title: string;
  readonly dueOn: string | null;
  readonly reportWeek: string;
}

export interface ProjectOverviewReportConcernTextInput {
  readonly reportId: string;
  readonly reportWeek: string;
  readonly text: string;
}

export interface ProjectOverviewRiskItem {
  readonly key: string;
  readonly kind: "task" | "report_concern";
  readonly taskId?: string;
  readonly title: string;
  readonly detail: string;
  readonly dueOn?: string | null;
  readonly reasons: ProjectOverviewRiskReason[];
  readonly blockerCount?: number;
  readonly blockerTitles?: string[];
  readonly hasRestrictedBlocker?: boolean;
  readonly reportWeek?: string;
}

/**
 * Merges dependency-blocked tasks, overdue tasks, and weekly-report concern
 * highlights into one deduplicated item per `taskId` with deterministic reason
 * ordering (`blocked` > `overdue` > `report_concern`). Report free-text concerns
 * are emitted separately keyed by `reportId`.
 */
export function deduplicateProjectOverviewRisks(inputs: {
  readonly blocked: readonly ProjectOverviewBlockedRiskInput[];
  readonly overdue: readonly ProjectOverviewOverdueRiskInput[];
  readonly reportConcernTasks: readonly ProjectOverviewReportConcernTaskInput[];
  readonly reportConcernTexts: readonly ProjectOverviewReportConcernTextInput[];
}): ProjectOverviewRiskItem[] {
  type TaskAcc = {
    taskId: string;
    title: string;
    dueOn: string | null;
    reasons: Set<ProjectOverviewRiskReason>;
    blockerCount: number;
    blockerTitles: string[];
    hasRestrictedBlocker: boolean;
    reportWeek: string | undefined;
  };

  const byTask = new Map<string, TaskAcc>();
  const ensure = (taskId: string, title: string, dueOn: string | null): TaskAcc => {
    let acc = byTask.get(taskId);
    if (!acc) {
      acc = {
        taskId,
        title,
        dueOn,
        reasons: new Set(),
        blockerCount: 0,
        blockerTitles: [],
        hasRestrictedBlocker: false,
        reportWeek: undefined,
      };
      byTask.set(taskId, acc);
    } else if (acc.dueOn === null && dueOn !== null) {
      acc.dueOn = dueOn;
    }
    return acc;
  };

  for (const item of inputs.blocked) {
    const acc = ensure(item.taskId, item.title, item.dueOn);
    acc.reasons.add("blocked");
    acc.blockerCount = Math.max(acc.blockerCount, item.blockerCount);
    acc.blockerTitles = [...item.blockerTitles];
    acc.hasRestrictedBlocker = acc.hasRestrictedBlocker || item.hasRestrictedBlocker;
  }

  for (const item of inputs.overdue) {
    const acc = ensure(item.taskId, item.title, item.dueOn);
    acc.reasons.add("overdue");
  }

  for (const item of inputs.reportConcernTasks) {
    const acc = ensure(item.taskId, item.title, item.dueOn);
    acc.reasons.add("report_concern");
    acc.reportWeek = acc.reportWeek ?? item.reportWeek;
  }

  const taskItems: ProjectOverviewRiskItem[] = Array.from(byTask.values())
    .map((acc) => {
      const reasons = Array.from(acc.reasons).sort(
        (a, b) => RISK_REASON_ORDER[a] - RISK_REASON_ORDER[b],
      );
      return {
        key: `task:${acc.taskId}`,
        kind: "task" as const,
        taskId: acc.taskId,
        title: acc.title,
        detail: "",
        dueOn: acc.dueOn,
        reasons,
        ...(acc.blockerCount > 0 ? { blockerCount: acc.blockerCount } : {}),
        ...(acc.blockerTitles.length > 0 ? { blockerTitles: acc.blockerTitles } : {}),
        ...(acc.hasRestrictedBlocker ? { hasRestrictedBlocker: true } : {}),
        ...(acc.reportWeek ? { reportWeek: acc.reportWeek } : {}),
      };
    })
    .sort((a, b) => {
      const ra = RISK_REASON_ORDER[a.reasons[0] ?? "report_concern"];
      const rb = RISK_REASON_ORDER[b.reasons[0] ?? "report_concern"];
      if (ra !== rb) return ra - rb;
      if (b.reasons.length !== a.reasons.length) return b.reasons.length - a.reasons.length;
      const da = a.dueOn ?? "9999-12-31";
      const db = b.dueOn ?? "9999-12-31";
      if (da !== db) return da.localeCompare(db);
      return a.key.localeCompare(b.key);
    });

  const textItems: ProjectOverviewRiskItem[] = inputs.reportConcernTexts
    .filter((entry) => entry.text.trim().length > 0)
    .map((entry) => ({
      key: `report:${entry.reportId}`,
      kind: "report_concern" as const,
      title: entry.reportWeek,
      detail: entry.text.trim(),
      reasons: ["report_concern" as const],
      reportWeek: entry.reportWeek,
    }));

  return [...taskItems, ...textItems];
}
