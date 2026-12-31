import { timelineActions, type TimelineActions } from "./actions.js";
import { packCalendarWeekSpans, type CalendarSpanInput, type CalendarWeekSegment } from "./calendar-spans.js";
import { beginCalendarPointerDrag, resolveCalendarDayOffset } from "./calendar-drag.js";
import { axisRange, type DayRange } from "./axis-range.js";
import { scale, zoomOrder, renderAxis, panDays, type TimelineZoomLevel } from "./axis.js";
import type {
  CustomFieldDefinitionDto,
  ProjectDependenciesResponse,
  ProjectDto,
  TaskDependencyDto,
  TaskDependencyResponse,
  CreateTaskDependencyRequest,
  TaskDto,
  TaskPlacementDto,
  TaskResponse,
} from "@prood/contracts";
import { TimelineCellComposer, type CellTask } from "./cell-composer.js";
import { beginDateDrop } from "./date-drop.js";
import { beginRangeDrag, scrollTimelineAtEdge, type RangeAction } from "./range-drag.js";
import { dependencyLineActions } from "./dependency-line-actions.js";
import { beginDependencyDrag, dependencyPath } from "./dependency-drag.js";
import { barWidthPx, compactTracks, compactDrop } from "./compact.js";
import { actionSpace, externalLabels, labelGap, needsExternalLabel, statusTones, taskName, type TimelineColor } from "./bar-labels.js";
import { timelineRows, timelineDrop, type TimelineGroup, type TimelineMove } from "./rows.js";
import { MAX_BULK_TASK_IDS } from "@prood/domain";
import type { CustomFieldId, LocaleCode, SectionId, TaskPublicId } from "@prood/domain";
import {
  computeCriticalPath,
  dayNumberToIsoDate,
  dependencyEdgeKey,
  isoDateToDayNumber,
  resolveTaskSpanDays,
  shiftScheduleDates,
} from "@prood/domain/schedule";
import {
  addDaysToIsoDate,
  formatDateInTimezone,
} from "@prood/domain/task-filter";
import {
  DEFAULT_WORKSPACE_TIMEZONE,
  isValidIanaTimezone,
} from "@prood/domain/timezone";

export type ScheduleViewMode = "timeline" | "calendar";
export type { TimelineZoomLevel } from "./axis.js";
export { packCalendarWeekSpans, type CalendarSpanInput, type CalendarWeekSegment } from "./calendar-spans.js";
export type TimelineSort = "manual" | "start" | "due" | "assignee";
export interface TimelineTools {
  today: string;
  timezone: string;
  zoom: TimelineZoomLevel;
  levels: readonly TimelineZoomLevel[];
  setZoom(level: TimelineZoomLevel): void;
  pan(direction: -1 | 0 | 1): void;
  compact: boolean;
  setCompact(value: boolean): void;
  sort: TimelineSort;
  setSort(sort: TimelineSort): void;
  color: TimelineColor;
  setColor(value: TimelineColor): void;
  tones: ReturnType<typeof statusTones>;
  customFields?: readonly CustomFieldDefinitionDto[];
  critical: boolean;
  criticalDays: number;
  toggleCritical(): void;
  selection: HTMLElement;
  signal: AbortSignal;
}

export interface ScheduleViewOptions extends TimelineActions {
  onCalendarCreate?: (iso: string) => void;
  mode: ScheduleViewMode;
  project: ProjectDto;
  tasks: readonly TaskDto[];
  placements?: readonly TaskPlacementDto[];
  workspaceTimezone: string;
  canWrite: boolean;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onSelectTask: (taskId: TaskPublicId) => void;
  onTaskUpdated: (task: TaskDto) => void | Promise<void>;
  customFields?: readonly CustomFieldDefinitionDto[];
  onUpdateTaskCustomField?: (
    task: TaskDto,
    fieldId: CustomFieldId,
    value: string | null,
  ) => Promise<{ ok: boolean; messageKey?: string }>;
  onShiftSchedules?: (tasks: readonly TaskDto[], days: number) => Promise<{ ok: boolean; code?: string }>;
  newOperationKey?: () => string;
  onCreateTask?: (projectId: ProjectDto["id"], task: CellTask) => Promise<
    { ok: true; data: TaskResponse } | { ok: false; messageKey: string }
  >;
  timelinePreferenceKey?: string;
  selectedTaskId?: TaskPublicId | null;
  renderToolbar?: (toolbar: HTMLElement, tools: TimelineTools) => void;
  renderCalendarTools?: (toolbar: HTMLElement, signal: AbortSignal) => void;
  sectionControl?: HTMLElement;
  getTimelineGroups?: (move: TimelineMove | null, sort: TimelineSort, tasks: readonly TaskDto[]) => readonly TimelineGroup[];
  onReorder?: (id: TaskPublicId, placement: TimelineMove["placement"]) => Promise<{ ok: boolean; code?: string }>;
  onCreateDependency?: (id: TaskPublicId, body: CreateTaskDependencyRequest) => Promise<
    { ok: true; data: TaskDependencyResponse } | { ok: false; messageKey: string }
  >;
  onDeleteDependency?: (id: TaskPublicId, dependencyId: TaskDependencyDto["id"], expectedVersion: number) => Promise<
    { ok: true } | { ok: false; messageKey: string }
  >;
  onConflictReload?: () => void | Promise<void>;
}

export interface ScheduleViewController {
  element: HTMLElement;
  update(next: ScheduleViewOptions): void;
  handleRealtimeEvent(): void;
  destroy(): void;
}

const ROW_HEIGHT = 38;
const SVG_NS = "http://www.w3.org/2000/svg";

function isImeComposingKey(ev: KeyboardEvent): boolean {
  return ev.isComposing || ev.keyCode === 229;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
  }
  return node;
}

function effectiveTimezone(tz: string): string {
  return typeof tz === "string" && isValidIanaTimezone(tz)
    ? tz
    : DEFAULT_WORKSPACE_TIMEZONE;
}

function formatMonthHeading(year: number, month: number, locale: string): string {
  const utcDate = new Date(Date.UTC(year, month - 1, 1));
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(utcDate);
}

function formatWeekdayLabels(locale: string): string[] {
  const fmt = new Intl.DateTimeFormat(locale, {
    weekday: "short",
    timeZone: "UTC",
  });
  // 2023-01-01 is a Sunday
  return Array.from({ length: 7 }, (_, i) =>
    fmt.format(new Date(Date.UTC(2023, 0, 1 + i))),
  );
}

function daysInCivilMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOfCivilDate(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

interface PatchResult {
  ok: true;
  task: TaskDto;
}

interface PatchError {
  ok: false;
  status: number;
  code: string;
  messageKey: string;
}

async function patchTaskSchedule(
  taskId: TaskPublicId,
  patch: {
    startOn: string | null;
    dueOn: string | null;
    expectedVersion: number;
  },
): Promise<PatchResult | PatchError> {
  try {
    const res = await fetch(`/api/v1/tasks/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(patch),
    });
    const parsed = (await res.json().catch(() => null)) as
      | (TaskResponse & { error?: { code?: string; messageKey?: string } })
      | null;
    if (res.ok && parsed?.task) {
      return { ok: true, task: parsed.task };
    }
    return {
      ok: false,
      status: res.status,
      code:
        typeof parsed?.error?.code === "string"
          ? parsed.error.code
          : "INTERNAL_ERROR",
      messageKey:
        typeof parsed?.error?.messageKey === "string"
          ? parsed.error.messageKey
          : "error.generic",
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "error.generic",
    };
  }
}

export function createScheduleView(
  initialOptions: ScheduleViewOptions,
): ScheduleViewController {
  let opts = initialOptions;
  let destroyed = false;
  let zoom: TimelineZoomLevel = "day";
  let showCriticalPath = true;
  let sort: TimelineSort = "manual";
  let toolbarEvents: AbortController | null = null;
  let sizeObserver: ResizeObserver | null = null;
  let lastWidth = 0;
  let zoomAnchor: number | null = null;
  let reveal: TaskPublicId | null = opts.selectedTaskId ?? null;
  let dependencies: TaskDependencyDto[] = [];
  const pendingLinks = new Set<string>();
  let depFetchSeq = 0;
  let depFetchInFlight = false;
  let depFetchTrailing = false;
  let noticeText = "";
  const pendingDates = new Map<TaskPublicId, Pick<TaskDto, "startOn" | "dueOn">>();
  const queuedDateUpdates = new Map<
    TaskPublicId,
    {
      startOn: string | null;
      dueOn: string | null;
      onSuccess?: (startOn: string | null, dueOn: string | null) => void;
    }
  >();
  const pendingCustomDates = new Map<TaskPublicId, { fieldId: CustomFieldId; value: string }>();
  let calendarDragActive = false;
  let deferredCalendarRender = false;
  let savedCalendarScrollLeft: number | null = null;
  let lastAutoNavAnchor: number | null = null;
  let selectedBars = new Set<TaskPublicId>();
  let selectionAnchor: TaskPublicId | null = null;
  const collapsedSections = new Set<SectionId | null>();
  const collapsedParents = new Set<TaskPublicId>();
  let trayExpanded = false;
  let compact = false;
  let color: TimelineColor = "standard";
  let calendarDateField: "dueOn" | CustomFieldId = "dueOn";
  let calendarScale: "month" | "week" = "month";
  const expandedOverflowWeeks = new Set<number>();
  const expandedOverflowDays = new Set<string>();
  function restoreTree() {
    collapsedParents.clear();
    compact = false;
    color = "standard";
    calendarScale = "month";
    if (!opts.timelinePreferenceKey) return;
    try {
      const saved = localStorage.getItem(opts.timelinePreferenceKey + ":color");
      if (saved === "status" || saved === "none" || (saved && saved.startsWith("cf:"))) {
        color = saved as TimelineColor;
      }
      compact = localStorage.getItem(opts.timelinePreferenceKey + ":layout") === "compact";
      const savedCalScale = localStorage.getItem(opts.timelinePreferenceKey + ":calendar-scale");
      if (savedCalScale === "week" || savedCalScale === "month") {
        calendarScale = savedCalScale;
      }
      const ids: unknown = JSON.parse(localStorage.getItem(opts.timelinePreferenceKey + ":collapsed") ?? "[]");
      if (Array.isArray(ids)) for (const id of ids) {
        if (typeof id === "string") collapsedParents.add(id as TaskPublicId);
      }
    } catch { /* Storage may be disabled. Keep the in-memory state. */ }
  }
  function saveCalendarScale() {
    if (!opts.timelinePreferenceKey) return;
    try {
      localStorage.setItem(opts.timelinePreferenceKey + ":calendar-scale", calendarScale);
    } catch { /* Storage may be disabled. Keep in-memory scale. */ }
  }
  restoreTree();
  function saveTree() {
    if (opts.timelinePreferenceKey) {
      try {
        localStorage.setItem(opts.timelinePreferenceKey + ":collapsed", JSON.stringify([...collapsedParents]));
      } catch { /* Still allow folding without storage. */ }
    }
  }
  function toggleParent(id: TaskPublicId) {
    if (!collapsedParents.delete(id)) collapsedParents.add(id);
    saveTree();
    render();
  }
  let pendingMove: TimelineMove | null = null;
  let cancelTimelineDrag: (() => void) | null = null;
  let savedScrollLeft: number | null = null;
  let projectGeneration = 0;
  let windowFittedForProject = false;
  let userPanned = false;

  const composer = new TimelineCellComposer(async task => {
    if (!opts.canWrite || !opts.onCreateTask) return false;
    const generation = projectGeneration;
    setNotice("");
    const result = await opts.onCreateTask(opts.project.id, task);
    if (destroyed || generation !== projectGeneration) return false;
    if (!result.ok) {
      if (result.messageKey === "error.replayUnavailable") composer.resetSubmission();
      setNotice(opts.t(result.messageKey));
      return false;
    }
    collapsedSections.delete(task.sectionId);
    opts.onTaskUpdated(result.data.task);
    return true;
  }, opts.newOperationKey);

  const initTodayIso = formatDateInTimezone(
    new Date(),
    effectiveTimezone(opts.workspaceTimezone),
  );
  let windowStartDay = isoDateToDayNumber(initTodayIso) - 14;
  let windowSpanDays = 90;
  let calendarYear = Number(initTodayIso.slice(0, 4));
  let calendarMonth = Number(initTodayIso.slice(5, 7));
  let calendarAnchorDay = isoDateToDayNumber(initTodayIso);

  const root = el("section", "prood-schedule");
  root.setAttribute("data-schedule-view", opts.mode);

  const toolbar = el("div", "prood-schedule-toolbar");
  const noticeBar = el("div", "prood-schedule-notice");
  noticeBar.setAttribute("role", "status");
  noticeBar.hidden = true;
  const calendarLive = el("div", "prood-sr-only");
  calendarLive.setAttribute("role", "status");
  calendarLive.setAttribute("aria-live", "polite");
  calendarLive.setAttribute("data-calendar-live", "true");
  const bodyHost = el("div", "prood-schedule-body");
  root.append(toolbar, noticeBar, calendarLive, bodyHost);

  function announceCalendar(text: string): void {
    calendarLive.textContent = text;
  }

  function setNotice(text: string): void {
    noticeText = text;
    noticeBar.textContent = text;
    noticeBar.hidden = !text;
  }

  const directActions = timelineActions(bodyHost, () => opts, setNotice);

  function currentTodayIso(): string {
    return formatDateInTimezone(
      new Date(),
      effectiveTimezone(opts.workspaceTimezone),
    );
  }

  function ensureWindowCoversTasks(): void {
    const todayDay = isoDateToDayNumber(currentTodayIso());
    let minDay = todayDay - 14;
    let maxDay = todayDay + 45;
    for (const task of [...opts.tasks, ...(opts.placements ?? [])]) {
      const span = resolveTaskSpanDays(task);
      if (!span) continue;
      if (span.startDay - 7 < minDay) minDay = span.startDay - 7;
      if (span.endDay + 14 > maxDay) maxDay = span.endDay + 14;
    }
    // Keep window bounded for fast DOM rendering while ensuring today stays in range
    const spanDays = Math.min(Math.max(maxDay - minDay + 1, 60), 365);
    let startDay = minDay;
    if (todayDay > startDay + spanDays - 45) {
      startDay = Math.min(
        todayDay - 14,
        Math.max(minDay, todayDay - Math.floor(spanDays / 2)),
      );
    }
    windowStartDay = startDay;
    windowSpanDays = spanDays;
    if (opts.tasks.length || opts.placements?.length) {
      windowFittedForProject = true;
    }
  }

  async function runDependencyFetch(): Promise<void> {
    const seq = ++depFetchSeq;
    const projectId = opts.project.id;
    depFetchInFlight = true;
    try {
      const res = await fetch(
        `/api/v1/projects/${encodeURIComponent(projectId)}/dependencies`,
        {
          credentials: "same-origin",
          headers: { Accept: "application/json" },
        },
      );
      if (destroyed || seq !== depFetchSeq || opts.project.id !== projectId) {
        return;
      }
      if (!res.ok) return;
      const parsed = (await res.json().catch(() => null)) as
        | ProjectDependenciesResponse
        | null;
      if (destroyed || seq !== depFetchSeq || !parsed) return;
      const unchanged =
        parsed.dependencies.length === dependencies.length &&
        parsed.dependencies.every((d, i) => {
          const prev = dependencies[i];
          return (
            prev !== undefined &&
            prev.id === d.id &&
            prev.blockerTaskId === d.blockerTaskId &&
            prev.blockedTaskId === d.blockedTaskId
          );
        });
      dependencies = parsed.dependencies;
      if (!unchanged) {
        render();
      }
    } catch {
      // Non-fatal network error; retain previous dependency snapshot
    } finally {
      if (seq === depFetchSeq) {
        depFetchInFlight = false;
        if (depFetchTrailing && !destroyed) {
          depFetchTrailing = false;
          void runDependencyFetch();
        }
      }
    }
  }

  function fetchDependencies(force = false): void {
    if (destroyed) return;
    if (!force && depFetchInFlight) {
      depFetchTrailing = true;
      return;
    }
    depFetchTrailing = false;
    void runDependencyFetch();
  }

  async function createLink(source: TaskPublicId, target: TaskPublicId, type: CreateTaskDependencyRequest["type"]) {
    if (!opts.canWrite || !opts.onCreateDependency) return;
    const key = type === "blocks" ? dependencyEdgeKey(source, target) : dependencyEdgeKey(target, source);
    if (pendingLinks.has(key)) return;
    const generation = projectGeneration;
    pendingLinks.add(key);
    setNotice("");
    try {
      const expectedVersion = opts.tasks.find(task => task.id === source)?.version;
      if (expectedVersion === undefined) return;
      const result = await opts.onCreateDependency(source, { targetTaskId: target, type, expectedVersion });
      if (destroyed || projectGeneration !== generation) return;
      if (result.ok) {
        const saved = result.data.dependency;
        if (!dependencies.some((d) => d.id === saved.id)) {
          dependencies = [...dependencies, saved];
          render();
        }
      } else {
        setNotice(opts.t(result.messageKey));
      }
      fetchDependencies(true);
    } finally {
      if (generation === projectGeneration) pendingLinks.delete(key);
    }
  }

  async function removeLink(dep: TaskDependencyDto): Promise<void> {
    if (!opts.canWrite || !opts.onDeleteDependency) return;
    const key = dependencyEdgeKey(dep.blockerTaskId, dep.blockedTaskId);
    if (pendingLinks.has(key)) return;
    const generation = projectGeneration;
    pendingLinks.add(key);
    setNotice("");
    try {
      const anchor = opts.tasks.find(task => task.id === dep.blockerTaskId)
        ?? opts.tasks.find(task => task.id === dep.blockedTaskId);
      if (!anchor) return;
      const result = await opts.onDeleteDependency(anchor.id, dep.id, anchor.version);
      if (destroyed || projectGeneration !== generation) return;
      if (result.ok) {
        dependencies = dependencies.filter((edge) => edge.id !== dep.id);
        render();
      } else {
        setNotice(opts.t(result.messageKey));
      }
      fetchDependencies(true);
    } finally {
      if (generation === projectGeneration) pendingLinks.delete(key);
    }
  }

  function revealCalendarDateOnRollback(targetIso: string | null): void {
    if (opts.mode !== "calendar" || lastAutoNavAnchor === null || lastAutoNavAnchor !== calendarAnchorDay) {
      return;
    }
    lastAutoNavAnchor = null;
    if (!targetIso || !/^\d{4}-\d{2}-\d{2}$/.test(targetIso)) return;
    const targetDay = isoDateToDayNumber(targetIso);
    calendarAnchorDay = targetDay;
    calendarYear = Number(targetIso.slice(0, 4));
    calendarMonth = Number(targetIso.slice(5, 7));
  }

  async function commitScheduleUpdate(
    task: TaskDto,
    nextStartOn: string | null,
    nextDueOn: string | null,
    onSuccess?: (startOn: string | null, dueOn: string | null) => void,
    followEdge: "start" | "end" = "start",
  ): Promise<boolean> {
    if (!opts.canWrite) return false;
    if (nextStartOn && nextDueOn && nextStartOn > nextDueOn) {
      setNotice(opts.t("schedule.invalidDateRange"));
      return false;
    }
    if (pendingDates.has(task.id)) {
      if (opts.mode === "calendar") {
        const cur = pendingDates.get(task.id)!;
        if (cur.startOn !== nextStartOn || cur.dueOn !== nextDueOn) {
          pendingDates.set(task.id, { startOn: nextStartOn, dueOn: nextDueOn });
          queuedDateUpdates.set(task.id, {
            startOn: nextStartOn,
            dueOn: nextDueOn,
            ...(onSuccess ? { onSuccess } : {}),
          });
          setNotice("");
          render();
        }
      }
      return false;
    }
    if (nextStartOn === task.startOn && nextDueOn === task.dueOn) {
      return false;
    }
    const genAtStart = projectGeneration;
    const projectIdAtStart = opts.project.id;
    let currentTask = task;
    let targetStartOn = nextStartOn;
    let targetDueOn = nextDueOn;
    let targetOnSuccess = onSuccess;

    while (true) {
      pendingDates.set(currentTask.id, { startOn: targetStartOn, dueOn: targetDueOn });
      setNotice("");
      if (
        opts.mode === "calendar" ||
        (opts.mode === "timeline" && (compact || (!currentTask.startOn && !currentTask.dueOn)))
      ) {
        render();
      }
      const result = await patchTaskSchedule(currentTask.id, {
        startOn: targetStartOn,
        dueOn: targetDueOn,
        expectedVersion: currentTask.version,
      });
      if (
        destroyed ||
        genAtStart !== projectGeneration ||
        opts.project.id !== projectIdAtStart
      ) {
        if (genAtStart === projectGeneration) {
          pendingDates.delete(currentTask.id);
          queuedDateUpdates.delete(currentTask.id);
        }
        return false;
      }
      if (!result.ok) {
        pendingDates.delete(currentTask.id);
        queuedDateUpdates.delete(currentTask.id);
        const fallbackIso =
          followEdge === "end"
            ? (currentTask.dueOn ?? currentTask.startOn)
            : (currentTask.startOn ?? currentTask.dueOn);
        revealCalendarDateOnRollback(fallbackIso);
        if (result.status === 409 && result.code === "VERSION_CONFLICT") {
          setNotice(opts.t("schedule.conflictReload"));
          opts.onConflictReload?.();
        } else if (result.messageKey === "error.invalidDateRange") {
          setNotice(opts.t("schedule.invalidDateRange"));
        } else {
          setNotice(opts.t("schedule.updateError"));
        }
        render();
        return false;
      }
      const queued = queuedDateUpdates.get(currentTask.id);
      if (queued) {
        queuedDateUpdates.delete(currentTask.id);
        pendingDates.set(currentTask.id, { startOn: queued.startOn, dueOn: queued.dueOn });
        opts.onTaskUpdated(result.task);
        if (
          destroyed ||
          genAtStart !== projectGeneration ||
          opts.project.id !== projectIdAtStart
        ) {
          return false;
        }
        if (queued.startOn === result.task.startOn && queued.dueOn === result.task.dueOn) {
          pendingDates.delete(currentTask.id);
          lastAutoNavAnchor = null;
          queued.onSuccess?.(result.task.startOn, result.task.dueOn);
          render();
          return true;
        }
        currentTask = result.task;
        targetStartOn = queued.startOn;
        targetDueOn = queued.dueOn;
        targetOnSuccess = queued.onSuccess;
        continue;
      }
      pendingDates.delete(currentTask.id);
      lastAutoNavAnchor = null;
      opts.onTaskUpdated(result.task);
      targetOnSuccess?.(result.task.startOn, result.task.dueOn);
      return true;
    }
  }

  function shiftTaskDates(
    task: TaskDto,
    deltaDays: number,
    edge: "move" | "start" | "end",
  ): { startOn: string | null; dueOn: string | null } | null {
    const todayIso = currentTodayIso();
    const curStart = task.startOn;
    const curDue = task.dueOn;
    if (!curStart && !curDue) {
      const target = addDaysToIsoDate(todayIso, deltaDays);
      return { startOn: target, dueOn: target };
    }
    if (edge === "move") {
      return shiftScheduleDates(task, deltaDays);
    }
    const baseStart = curStart ?? curDue!;
    const baseDue = curDue ?? curStart!;
    if (edge === "start") {
      const nextStart = addDaysToIsoDate(baseStart, deltaDays);
      if (nextStart > baseDue) return null;
      return { startOn: nextStart, dueOn: baseDue };
    }
    const nextDue = addDaysToIsoDate(baseDue, deltaDays);
    if (nextDue < baseStart) return null;
    return { startOn: baseStart, dueOn: nextDue };
  }

  async function commitGroupShift(tasks: readonly TaskDto[], days: number): Promise<void> {
    if (!opts.canWrite || !opts.onShiftSchedules || tasks.some(task => pendingDates.has(task.id) || pendingMove?.taskId === task.id)) return;
    const generation = projectGeneration;
    const current = () => !destroyed && generation === projectGeneration;
    for (const task of tasks) pendingDates.set(task.id, shiftScheduleDates(task, days));
    setNotice("");
    render();
    try {
      const result = await opts.onShiftSchedules(tasks, days);
      if (!current()) return;
      if (!result.ok) setNotice(opts.t(result.code === "VERSION_CONFLICT" ? "schedule.conflictReload" : "schedule.updateError"));
      await opts.onConflictReload?.();
    } catch {
      if (current()) setNotice(opts.t("schedule.updateError"));
    } finally {
      if (current()) {
        for (const task of tasks) pendingDates.delete(task.id);
        render();
      }
    }
  }

  async function commitRowMove(task: TaskDto, placement: TimelineMove["placement"]): Promise<void> {
    if (pendingMove || !opts.canWrite || !opts.onReorder) return;
    const move = { taskId: task.id, placement };
    pendingMove = move;
    const current = () => !destroyed && pendingMove === move;
    setNotice("");
    render();
    try {
      const result = await opts.onReorder(task.id, placement);
      if (!current()) return;
      if (!result.ok) {
        setNotice(opts.t(result.code === "VERSION_CONFLICT" ? "list.reorderConflict" : "schedule.updateError"));
        pendingMove = null;
        render();
        await opts.onConflictReload?.();
      }
    } finally {
      if (current()) {
        pendingMove = null;
        render();
      }
    }
  }

  function beginBarDrag(
    event: PointerEvent, task: TaskDto, bar: HTMLElement, canvas: HTMLElement,
    scroller: HTMLElement, pxPerDay: number, duration: number,
    rows: ReturnType<typeof timelineRows>, lanes: HTMLElement, split: HTMLElement,
    selection: { task: TaskDto; bar: HTMLElement }[],
    range: DayRange, previewRange: (range?: DayRange) => void,
  ): void {
    if (event.button !== 0 || !event.isPrimary || cancelTimelineDrag || pendingMove?.taskId === task.id || pendingDates.has(task.id)) return;
    event.stopPropagation();
    const edge = event.target instanceof HTMLElement ? event.target.dataset.timelineResize : null;
    const mode = edge === "start" || edge === "end" ? edge : "move";
    if (selection.some(({ task }) => pendingDates.has(task.id) || pendingMove?.taskId === task.id)) return;
    const peers = selection.filter(entry => entry.bar !== bar).map(entry => ({ bar: entry.bar, left: entry.bar.offsetLeft }));
    const pointerId = event.pointerId;
    const originX = event.clientX;
    const originScroll = scroller.scrollLeft;
    const origLeft = bar.offsetLeft;
    const origWidth = bar.offsetWidth;
    const preview = el("div", "prood-timeline-date-preview");
    preview.setAttribute("role", "status");
    preview.setAttribute("aria-atomic", "true");
    preview.style.top = `${bar.getBoundingClientRect().top - canvas.getBoundingClientRect().top - 4}px`;
    if (bar.parentElement?.style.top === "0px") {
      preview.classList.add("is-first-track");
      preview.style.top = "0";
    }
    canvas.append(preview);
    bar.dataset.dragMode = mode;
    bar.classList.add("is-dragging");
    bar.focus({ preventScroll: true });
    bar.setPointerCapture(pointerId);

    let pointerX = originX;
    let pointerY = event.clientY;
    let axis: "row" | "date" | null = null;
    let drop: ReturnType<typeof timelineDrop> = null;
    let lastHalfRow = NaN;
    let verticalScroller: Element | null = null;
    const line = el("div", "prood-timeline-insertion");
    if (compact) line.classList.add("is-section-drop");
    const destination = el("span");
    line.append(destination);
    line.hidden = true;
    split.append(line);
    const ghost = el("div", "prood-timeline-row-ghost", task.title);
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.left = `${origLeft}px`;
    ghost.style.width = `${origWidth}px`;
    ghost.hidden = true;
    lanes.append(ghost);
    let moved = false;
    let frame = 0;
    let delta = 0;
    let dates: Pick<TaskDto, "startOn" | "dueOn"> = task;
    function paint(snap = false): void {
      const dx = pointerX - originX + scroller.scrollLeft - originScroll;
      const dy = pointerY - event.clientY;
      if (axis === null && Math.max(Math.abs(dx), Math.abs(dy)) > 5) {
        axis = peers.length === 0 && mode === "move" && Math.abs(dy) > Math.abs(dx) ? "row" : "date";
        moved = true;
        if (axis === "row") {
          bar.dataset.dragMode = "row";
          verticalScroller = document.scrollingElement;
          for (let node = split.parentElement; node; node = node.parentElement) {
            if (node.scrollHeight > node.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) {
              verticalScroller = node;
              break;
            }
          }
        }
      }
      if (axis === "row") {
        preview.hidden = true;
        const laneRect = lanes.getBoundingClientRect();
        const splitRect = split.getBoundingClientRect();
        const y = pointerY - laneRect.top;
        const halfRow = (compact || sort === "manual") && !pendingMove && opts.onReorder && pointerX >= splitRect.left && pointerX < splitRect.right
          ? Math.floor(2 * y / ROW_HEIGHT) : -1;
        if (halfRow !== lastHalfRow) {
          lastHalfRow = halfRow;
          drop = (compact ? compactDrop : timelineDrop)(rows, task, halfRow / 2);
          if (drop && destination.textContent !== drop.group.label) destination.textContent = drop.group.label;
        }
        line.hidden = !drop;
        ghost.hidden = !drop;
        if (drop) {
          if (compact) line.dataset.timelineDestination = drop.group.sectionId ?? "none";
          line.style.top = `${laneRect.top - splitRect.top - split.clientTop + drop.boundary * ROW_HEIGHT}px`;
          ghost.style.top = `${y - 13}px`;
        }
        return;
      }
      const limit = (duration - 1) * pxPerDay;
      const bounded = mode === "start" ? Math.min(dx, limit) : mode === "end" ? Math.max(dx, -limit) : dx;
      delta = moved ? Math.sign(bounded) * Math.round(Math.abs(bounded) / pxPerDay) : 0;
      dates = delta ? shiftTaskDates(task, delta, mode) ?? task : task;
      previewRange({
        startDay: range.startDay + (mode === "end" ? 0 : delta),
        endDay: range.endDay + (mode === "start" ? 0 : delta),
      });
      const offset = snap ? delta * pxPerDay : moved ? bounded : 0;
      for (const peer of peers) peer.bar.style.left = `${peer.left + offset}px`;
      if (mode !== "end") bar.style.left = `${origLeft + offset}px`;
      if (mode !== "move") {
        const width = duration * pxPerDay + (mode === "end" ? offset : -offset);
        bar.style.width = `${Math.max(18, width)}px`;
      }
      const label = task.taskKind === "milestone"
        ? dates.dueOn ?? dates.startOn ?? ""
        : `${opts.t("list.col.startOn")} ${dates.startOn ?? "—"}　${opts.t("list.col.dueOn")} ${dates.dueOn ?? "—"}`;
      const summary = peers.length
        ? opts.t("timeline.shiftPreview", { count: selection.length, days: delta > 0 ? `+${delta}` : delta, dates: label })
        : label;
      if (summary !== preview.textContent) preview.textContent = summary;
      const x = pointerX - scroller.getBoundingClientRect().left;
      const width = preview.offsetWidth;
      const left = Math.max(2, Math.min(x - width / 2, scroller.clientWidth - width - 2));
      preview.style.left = `${scroller.scrollLeft + left}px`;
    }

    function scrollAtEdge(): void {
      frame = 0;
      if (!moved) return;
      if (axis === "row") {
        if (!verticalScroller) return;
        const bounds = verticalScroller.getBoundingClientRect();
        const top = Math.max(0, bounds.top);
        const bottom = Math.min(window.innerHeight, bounds.bottom);
        const distance = Math.min(pointerY - top, bottom - pointerY);
        if (distance >= 32 || pointerX < split.getBoundingClientRect().left || pointerX > split.getBoundingClientRect().right) return;
        const speed = Math.min(18, Math.ceil((32 - distance) / 2));
        const before = verticalScroller.scrollTop;
        verticalScroller.scrollTop += pointerY < (top + bottom) / 2 ? -speed : speed;
        if (before !== verticalScroller.scrollTop) {
          paint();
          frame = requestAnimationFrame(scrollAtEdge);
        }
        return;
      }
      if (scrollTimelineAtEdge(scroller, pointerX)) {
        paint();
        frame = requestAnimationFrame(scrollAtEdge);
      }
    }
    function onMove(ev: PointerEvent): void {
      if (ev.pointerId !== pointerId) return;
      pointerX = ev.clientX;
      pointerY = ev.clientY;
      paint();
      if (!frame && moved) frame = requestAnimationFrame(scrollAtEdge);
    }
    function onScroll(): void { paint(); }
    function cleanup(): void {
      cancelTimelineDrag = null;
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("scroll", onScroll, true);
      bar.removeEventListener("pointermove", onMove);
      bar.removeEventListener("pointerup", onUp);
      bar.removeEventListener("pointercancel", onCancel);
      bar.removeEventListener("lostpointercapture", onCancel);
      if (bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
      bar.classList.remove("is-dragging");
      delete bar.dataset.dragMode;
      previewRange();
      preview.remove();
      line.remove();
      ghost.remove();
    }
    function cancel(): void {
      cleanup();
      for (const peer of peers) peer.bar.style.left = `${peer.left}px`;
      bar.style.left = `${origLeft}px`;
      bar.style.width = `${origWidth}px`;
    }
    function onCancel(ev: PointerEvent): void {
      if (ev.pointerId === pointerId) cancel();
    }
    function onKey(ev: KeyboardEvent): void {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    }
    function onUp(ev: PointerEvent): void {
      if (ev.pointerId !== pointerId) return;
      pointerX = ev.clientX;
      pointerY = ev.clientY;
      paint(true);
      cleanup();
      if (axis === "row") {
        if (compact && !drop) setNotice(opts.t(task.parentTaskId ? "timeline.moveParent" : "timeline.compactMove"));
        else if (!compact && sort !== "manual") setNotice(opts.t("timeline.manualOnly"));
        else if (drop) {
          collapsedSections.delete(drop.group.sectionId);
          void commitRowMove(task, drop.placement);
        }
      } else if (delta && peers.length) void commitGroupShift(selection.map(entry => entry.task), delta);
      else if (delta) void commitScheduleUpdate(task, dates.startOn, dates.dueOn);
      else if (!moved && mode === "move") opts.onSelectTask(task.id);
    }
    cancelTimelineDrag = cancel;
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", cancel);
    window.addEventListener("scroll", onScroll, true);
    bar.addEventListener("pointermove", onMove);
    bar.addEventListener("pointerup", onUp);
    bar.addEventListener("pointercancel", onCancel);
    bar.addEventListener("lostpointercapture", onCancel);
    paint();
  }

  function renderTimeline(): void {
    const todayIso = currentTodayIso();
    const todayDay = isoDateToDayNumber(todayIso);
    let pxPerDay = scale[zoom];
    const tones = statusTones(opts.project.statuses);
    const optionToneMap: Record<string, string> = {
      blue: "blue",
      green: "emerald",
      emerald: "emerald",
      amber: "amber",
      red: "rose",
      rose: "rose",
      purple: "violet",
      violet: "violet",
      pink: "rose",
      teal: "cyan",
      cyan: "cyan",
      indigo: "indigo",
      gray: "slate",
      slate: "slate",
    };
    const resolveBarTone = (task: TaskDto, activeColor: TimelineColor): string => {
      if (activeColor.startsWith("cf:")) {
        const cfId = activeColor.slice(3) as CustomFieldId;
        const cfDef = (opts.customFields ?? []).find(
          (f) => f.deletedAt === null && f.id === cfId,
        );
        const cfVal = task.customFields?.[cfId];
        if (cfDef?.fieldType === "boolean") {
          return cfVal === true ? "emerald" : cfVal === false ? "slate" : "neutral";
        }
        if (cfDef?.fieldType === "single_select" && typeof cfVal === "string") {
          const opt = cfDef.options.find((o) => o.id === cfVal);
          return (opt?.color && optionToneMap[opt.color]) || "blue";
        }
        return "neutral";
      }
      return (task.statusId && tones.get(task.statusId)) || "neutral";
    };
    const statuses = new Map(opts.project.statuses.map(s => [s.id, s.name]));
    const labels = externalLabels(opts.t);
    root.dataset.timelineColor = color;
    // Sorting, packing and the tray must agree on dates while a drop is saving.
    const tasks = pendingDates.size ? opts.tasks.map(task => {
      const dates = pendingDates.get(task.id);
      return dates ? { ...task, ...dates } : task;
    }) : opts.tasks;
    const cp = computeCriticalPath(tasks, dependencies);
    // Keep the current viewport and a buffer on each side, including wide
    // screens at low zoom. The axis renders calendar bands, not a cell grid.
    const viewport = lastWidth || (typeof window !== "undefined" && window.innerWidth) || 1280;
    const daysForWidth = () => Math.max(windowSpanDays, Math.ceil((lastWidth || viewport) / pxPerDay) + 42);
    let dayCount = daysForWidth();
    let totalWidth = dayCount * pxPerDay;
    const selected = reveal && tasks.find(task => task.id === reveal);
    const spanToShow = selected && resolveTaskSpanDays(selected);
    if (spanToShow && (spanToShow.endDay < windowStartDay ||
        spanToShow.startDay >= windowStartDay + dayCount)) {
      windowStartDay = spanToShow.startDay - 14;
      savedScrollLeft = null;
    }

    const scroller = el("div", "prood-timeline-scroller");
    const selectionCount = el("span", "prood-timeline-selection-count");
    selectionCount.setAttribute("role", "status");
    // Empty read-only views and active drafts still need the full render path.
    let refreshDates: (rescale: boolean) => void = render;
    function setZoom(next: TimelineZoomLevel): void {
      if (next === zoom) return;
      const width = scroller.clientWidth || viewport;
      // At year scale one CSS pixel represents a day. Carry the exact date
      // through consecutive zooms while the rounded scroll position still matches.
      const measured = windowStartDay + (scroller.scrollLeft + width / 2) / pxPerDay;
      if (zoomAnchor === null || Math.abs(zoomAnchor - measured) * pxPerDay > 0.50001) {
        zoomAnchor = measured;
      }
      zoom = next;
      const left = zoomAnchor - width / 2 / scale[next];
      windowStartDay = Math.floor(left) - 14;
      savedScrollLeft = (left - windowStartDay) * scale[next];
      userPanned = true;
      refreshDates(true);
    }
    function renderTools() {
      toolbar.className = "prood-schedule-toolbar prood-list-toolbar";
      toolbar.replaceChildren();
      toolbarEvents = new AbortController();
      opts.renderToolbar?.(toolbar, {
        today: todayIso, timezone: effectiveTimezone(opts.workspaceTimezone), zoom, levels: zoomOrder, setZoom, selection: selectionCount,
        signal: toolbarEvents.signal, sort, compact,
        setCompact(value) {
          if (value === compact) return;
          compact = value;
          if (opts.timelinePreferenceKey) {
            try {
              localStorage.setItem(opts.timelinePreferenceKey + ":layout", compact ? "compact" : "list");
            } catch { /* Preferences are optional. */ }
          }
          setNotice("");
          render();
        },
        setSort(next) {
          sort = next;
          setNotice("");
          render();
        },
        get color() { return color; }, tones, customFields: opts.customFields,
        setColor(next) {
          color = next;
          root.dataset.timelineColor = next;
          if (opts.timelinePreferenceKey) {
            try { localStorage.setItem(opts.timelinePreferenceKey + ":color", next); }
            catch { /* Keep the selected palette for this view. */ }
          }
          for (const entry of barGeometry.values()) {
            entry.bar.dataset.timelineTone = resolveBarTone(entry.task, next);
          }
        },
        critical: showCriticalPath, criticalDays: cp.totalDurationDays,
        toggleCritical() { showCriticalPath = !showCriticalPath; render(); },
        pan(direction) {
          zoomAnchor = null;
          userPanned = true;
          if (!direction) {
            windowStartDay = todayDay - 14;
            savedScrollLeft = Math.max(0, 14 * pxPerDay - 100);
          } else {
            const center = windowStartDay + Math.floor((scroller.scrollLeft + scroller.clientWidth / 2) / pxPerDay);
            const delta = panDays(center, zoom, direction, scroller.clientWidth);
            const left = scroller.scrollLeft + delta * pxPerDay;
            // Prefer native scrolling while the rendered dates still provide a
            // week's buffer on both sides. Rebase the axis near either edge.
            if (!cancelTimelineDrag && !composer.editing && currentTodayIso() === todayIso &&
                left >= 7 * pxPerDay && left + scroller.clientWidth <= totalWidth - 7 * pxPerDay) {
              scroller.scrollLeft = left;
              savedScrollLeft = scroller.scrollLeft;
              return;
            }
            savedScrollLeft = scroller.scrollLeft;
            windowStartDay += delta;
          }
          refreshDates(false);
        },
      });
    }
    renderTools();

    // Body
    bodyHost.replaceChildren();
    const canCreate = opts.canWrite && !!opts.onCreateTask;
    if (!opts.tasks.length && !opts.placements?.length && !canCreate) {
      bodyHost.append(el("div", "prood-empty", opts.t("schedule.emptyTasks")));
      return;
    }

    const split = el("div", "prood-timeline-split");
    split.dataset.layout = compact ? "compact" : "list";
    const rail = el("div", "prood-timeline-rail");
    const railHead = el("div", "prood-timeline-rail-head", opts.t(compact ? "timeline.sectionColumn" : "timeline.taskColumn"));
    rail.append(railHead);

    scroller.setAttribute("data-timeline-scroller", "true");
    const canvas = el("div", "prood-timeline-canvas");
    canvas.style.width = `${totalWidth}px`;

    // Date axis header
    const axis = el("div", "prood-timeline-axis");
    axis.setAttribute("data-timeline-axis", "true");
    const lanes = el("div", "prood-timeline-lanes");
    function drawAxis() {
      axis.replaceChildren();
      for (const line of lanes.querySelectorAll(".prood-timeline-month-line, .prood-timeline-today-line")) line.remove();
      renderAxis(axis, lanes, windowStartDay, dayCount, zoom, todayDay, opts.locale);
      paintToday();
      return axisRange(axis, scroller, windowStartDay, pxPerDay, opts.locale);
    }
    let range = drawAxis();
    const groups = opts.getTimelineGroups?.(pendingMove, sort, tasks) ?? [
      { sectionId: null, label: opts.t("sections.noSection"), tasks },
    ];
    // Details can navigate directly to a descendant of a folded task.
    if (selected) {
      collapsedSections.delete(selected.sectionId);
      if (selected.parentTaskId && collapsedParents.size) {
        const parents = new Map(opts.tasks.map(task => [task.id, task.parentTaskId]));
        const previousSize = collapsedParents.size;
        let id: TaskPublicId | null = selected.parentTaskId;
        while (id && parents.has(id)) {
          collapsedParents.delete(id);
          const next = parents.get(id);
          parents.delete(id);
          id = next ?? null;
        }
        if (collapsedParents.size !== previousSize) saveTree();
      }
      if (!spanToShow) reveal = null;
    }
    const visible = timelineRows(groups, collapsedSections, collapsedParents, compact);
    let packed = compact ? compactTracks(visible, pxPerDay, labels.width, sort !== "manual") : null;
    const rows = packed ? packed.tracks.map(track => track.first) : visible;
    if (rows.some(row => row.childCount)) rail.classList.add("has-subtasks");
    const blankProjectRow = canCreate && !rows.length && groups[0]
      ? { group: groups[0], task: null, depth: 0, childCount: 0 } : null;
    if (blankProjectRow) rows.push(blankProjectRow);
    const linked = opts.placements ?? [];
    lanes.style.height = `${(rows.length + linked.length) * ROW_HEIGHT}px`;

    function paintToday() {
      if (todayDay < windowStartDay || todayDay >= windowStartDay + dayCount) return;
      const line = el("div", "prood-timeline-today-line");
      line.setAttribute("data-timeline-today-line", todayIso);
      line.style.left = (todayDay - windowStartDay) * pxPerDay + "px";
      lanes.append(line);
    }

    // Track bar geometry for O(1) SVG dependency rendering without DOM reflow
    const barGeometry = new Map<
      TaskPublicId,
      { task: TaskDto; span: DayRange; left: number; right: number; labelSpace: number; centerY: number; bar: HTMLElement; railRow: HTMLElement; label: string }
    >();

    const indicators: Array<{
      left: number; right: number; hint: HTMLElement; bar: HTMLElement; start: string; end: string;
      canFlip: boolean; actionsBefore: boolean; index: number; railRow: HTMLElement; fold?: HTMLButtonElement;
    }> = [];
    const tooltip = el("div", "prood-timeline-hover-date");
    tooltip.hidden = true;
    tooltip.setAttribute("aria-hidden", "true");
    canvas.append(tooltip);

    let monthBands = Array.from(axis.querySelectorAll<HTMLElement>(".prood-timeline-axis-month"));
    function updateIndicators() {
      range.position();
      const min = scroller.scrollLeft;
      const max = min + scroller.clientWidth;
      for (const band of monthBands) {
        const left = parseFloat(band.style.left);
        const visible = Math.min(max, left + parseFloat(band.style.width)) - Math.max(min, left);
        band.classList.toggle("is-clipped", visible < (pxPerDay >= scale.month ? 86 : 46));
      }
      // Only one offscreen shortcut can occupy a shared track's left cell.
      const nearest = new Map<number, { distance: number; row: HTMLElement }>();
      for (const item of indicators) {
        const before = item.right <= min;
        const after = item.left >= max;
        const direction = before ? "earlier" : after ? "later" : "";
        if (item.hint.dataset.direction !== direction) {
          item.hint.dataset.direction = direction;
          item.bar.classList.toggle("is-offscreen", !!direction);
          item.hint.hidden = !direction;
          const date = before ? item.end : item.start;
          const label = date.startsWith(todayIso.slice(0, 4)) ? date.slice(5) : date;
          item.hint.textContent = before ? "← " + label : after ? label + " →" : "";
          item.hint.title = direction ? opts.t("timeline." + direction) + " · " + item.start + " – " + item.end : "";
        }
        if (item.fold) {
          // Leave the parent reachable when the control would be clipped on the left.
          item.fold.hidden = item.left - min < 46 || item.left >= max;
          item.railRow.classList.toggle("needs-fold", item.fold.hidden);
        }
        if (compact && direction) {
          const distance = before ? min - item.right : item.left - max;
          if (distance < (nearest.get(item.index)?.distance ?? Infinity)) {
            nearest.set(item.index, { distance, row: item.railRow });
          }
        }
        const nearEnd = !direction && max - item.right < 180 && item.left - min > max - item.right;
        item.bar.classList.toggle("label-before", nearEnd && item.canFlip);
        item.bar.classList.toggle("actions-before", item.actionsBefore && item.left - min >= actionSpace);
      }
      if (compact) for (const item of indicators) {
        item.railRow.classList.toggle("is-nearest", nearest.get(item.index)?.row === item.railRow);
      }
    }

    const canSelect = opts.canWrite && !!opts.onShiftSchedules;
    let selectionSpan: DayRange | undefined;
    function paintSelection() {
      selectionSpan = undefined;
      for (const [id, entry] of barGeometry) {
        if (selectedBars.has(id)) {
          const { startDay, endDay } = entry.span;
          selectionSpan = selectionSpan ? {
            startDay: Math.min(selectionSpan.startDay, startDay),
            endDay: Math.max(selectionSpan.endDay, endDay),
          } : entry.span;
        }
        if (canSelect) entry.bar.setAttribute("aria-pressed", String(selectedBars.has(id)));
        entry.railRow.classList.toggle("is-selected", selectedBars.has(id));
      }
      range.select(selectionSpan);
      selectionCount.textContent = selectedBars.size ? opts.t("bulk.selectedCount", { count: selectedBars.size }) : "";
      selectionCount.hidden = selectedBars.size === 0;
    }
    function clearSelection() {
      selectionAnchor = null;
      if (selectedBars.size) {
        selectedBars.clear();
        paintSelection();
      }
    }
    function selectBar(id: TaskPublicId, ev: MouseEvent | KeyboardEvent) {
      if (!canSelect || !(ev.metaKey || ev.ctrlKey || ev.shiftKey)) return false;
      const next = new Set(selectedBars);
      if (ev.shiftKey && selectionAnchor && barGeometry.has(selectionAnchor)) {
        const order = [...barGeometry.keys()];
        const start = order.indexOf(selectionAnchor);
        const end = order.indexOf(id);
        if (!ev.ctrlKey && !ev.metaKey) next.clear();
        for (const key of order.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(key);
      } else {
        if (!next.delete(id)) next.add(id);
        selectionAnchor = id;
      }
      if (next.size <= MAX_BULK_TASK_IDS) {
        selectedBars = next;
        paintSelection();
      } else setNotice(opts.t("timeline.selectionLimit", { count: MAX_BULK_TASK_IDS }));
      ev.preventDefault();
      ev.stopPropagation();
      return true;
    }
    const groupFor = (id: TaskPublicId) => selectedBars.has(id) && selectedBars.size > 1
      ? [...selectedBars].map(key => barGeometry.get(key)!) : [];
    lanes.addEventListener("pointerdown", ev => {
      if (ev.target instanceof Element && !ev.target.closest("[data-timeline-bar], [data-timeline-connector], [data-timeline-bar-fold], .prood-timeline-actions")) clearSelection();
    }, true);

    function drawRange(event: PointerEvent, surface: HTMLElement, action: RangeAction) {
      if (!event.isPrimary || event.button !== 0 || cancelTimelineDrag) return;
      cancelTimelineDrag = beginRangeDrag({
        ...action, event, surface, scroller, canvas, firstDay: windowStartDay, dayCount, pxPerDay,
        describe: (start, end) => `${opts.t("list.col.startOn")} ${start}　${opts.t("list.col.dueOn")} ${end}`,
        finish: suppress => { cancelTimelineDrag = null; action.finish(suppress); },
      });
    }

    const surfaces = new Map<TaskPublicId, HTMLElement | number | undefined>();
    const groupTracks = new Map<TimelineGroup, number>();
    function bindDateDrop(button: HTMLButtonElement, task: TaskDto, surface: HTMLElement, folded = false) {
      button.classList.add("can-place");
      button.title += " · " + opts.t("timeline.dragToDate");
      let suppressClick = false;
      button.addEventListener("pointerdown", event => {
        if (!event.isPrimary || event.button !== 0 || cancelTimelineDrag || pendingDates.has(task.id)) return;
        suppressClick = false;
        cancelTimelineDrag = beginDateDrop({
          event, surface, canvas, scroller, firstDay: windowStartDay, pxPerDay, title: task.title,
          finish(suppress) {
            suppressClick = suppress;
            cancelTimelineDrag = null;
          },
          save(date) {
            clearSelection();
            if (folded) reveal = task.id;
            void commitScheduleUpdate(task, date, date);
          },
        });
      });
      button.addEventListener("click", event => {
        if (suppressClick && event.detail !== 0) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }, true);
    }

    const sections = new Map<TimelineGroup, HTMLElement>();
    function sectionButton(group: TimelineGroup) {
      const existing = sections.get(group);
      if (existing) return existing;
      const header = el("button", "prood-timeline-section");
      header.type = "button";
      header.dataset.timelineSection = group.sectionId ?? "none";
      header.setAttribute("aria-expanded", String(!collapsedSections.has(group.sectionId)));
      header.textContent = group.label;
      if (compact) {
        header.title = group.label;
        header.append(el("span", "prood-count", String(group.tasks.length)));
      }
      header.addEventListener("click", () => {
        if (!collapsedSections.delete(group.sectionId)) collapsedSections.add(group.sectionId);
        render();
      });
      const button = directActions.section(group, header);
      sections.set(group, button);
      return button;
    }

    // Each bar keeps its own connector hit area, even if several share a track.
    // Only the first wrapper of each track is used as an empty-cell surface.
    type Entry = (typeof rows)[number];
    const placements = new Map<Entry, (index: number, host: HTMLElement, first: boolean) => void>();
    const positionBars: (() => void)[] = [];
    // Preserve tab order when repacking, without detaching unchanged lanes.
    let nextLane: Element | null = null;
    function placeLane(node: HTMLElement) {
      if (node === nextLane) nextLane = node.nextElementSibling;
      else lanes.insertBefore(node, nextLane);
    }
    function renderEntry(row: Entry, index: number, railHost: HTMLElement, first: boolean) {
      const reuse = placements.get(row);
      if (reuse) return reuse(index, railHost, first);
      const { task, group, depth, childCount } = row;
      const laneRow = el("div", "prood-timeline-lane-row");
      laneRow.style.height = `${ROW_HEIGHT}px`;
      laneRow.dataset.sectionId = group.sectionId ?? "none";
      function place(next: number, host: HTMLElement, lead: boolean) {
        index = next;
        if (lead) laneRow.dataset.timelineTrack = String(index);
        else delete laneRow.dataset.timelineTrack;
        laneRow.style.top = index * ROW_HEIGHT + "px";
        laneRow.classList.toggle("is-section-start", !!packed && !!task && lead && rows[index - 1]?.group !== group);
        host.append(railRow);
        if (task) {
          const entry = barGeometry.get(task.id);
          // Map order is also the keyboard/shift selection order.
          if (entry && packed) {
            barGeometry.delete(task.id);
            barGeometry.set(task.id, entry);
          }
          const surface = surfaces.get(task.id);
          if (surface instanceof HTMLElement) {
            surface.style.top = laneRow.style.top;
            placeLane(surface);
          }
        }
        placeLane(laneRow);
      }
      if (packed) placements.set(row, place);
      const railRow = task ? el("div", "prood-timeline-rail-row") :
        blankProjectRow ? el("div", "prood-timeline-section", group.label) : sectionButton(group);
      if (!task) {
        laneRow.classList.add("prood-timeline-section-lane");
        return place(index, railHost, first);
      }
      laneRow.dataset.timelineLane = task.id;
      const isMilestone = task.taskKind === "milestone";
      const isCritical = showCriticalPath && cp.criticalTaskIds.has(task.id);
      if (isCritical) railRow.classList.add("is-critical");
      if (isMilestone) railRow.classList.add("is-milestone");
      railRow.setAttribute("data-timeline-row", task.id);
      railRow.setAttribute("data-task-kind", task.taskKind);
      railRow.dataset.sectionId = group.sectionId ?? "none";
      const railBtn = el("button", "prood-timeline-rail-btn");
      railBtn.type = "button";
      const baseLabel = taskName(task);
      const label = isMilestone ? `◆ ${baseLabel}` : baseLabel;
      railBtn.append(el("span", "prood-timeline-name", label));
      if (opts.selectedTaskId === task.id) railBtn.setAttribute("aria-current", "true");
      const railDone = opts.completion?.(task).completed ?? !!task.completedAt;
      railBtn.classList.toggle("is-completed", railDone);
      railBtn.title = railDone ? opts.t("timeline.completed") + " · " + label : label;
      if (railDone) railBtn.setAttribute("aria-label", railBtn.title);
      railBtn.dataset.timelineTask = task.id;
      if (depth) railRow.style.paddingInlineStart = `min(${depth * 1.25}rem, 38%)`;
      const foldButton = (onBar: boolean) => {
        const expanded = !collapsedParents.has(task.id);
        const toggle = el("button", "prood-timeline-fold", String(childCount));
        toggle.type = "button";
        if (onBar) toggle.dataset.timelineBarFold = task.id;
        else toggle.dataset.timelineFold = task.id;
        toggle.setAttribute("aria-expanded", String(expanded));
        const action = opts.t(expanded ? "list.collapseSubtasks" : "list.expandSubtasks");
        toggle.title = action + " · " + opts.t("list.subtaskCount", { count: childCount });
        toggle.setAttribute("aria-label", label + " · " + toggle.title);
        toggle.addEventListener("click", () => toggleParent(task.id));
        toggle.addEventListener("keydown", ev => {
          if (ev.isComposing || (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight")) return;
          ev.preventDefault();
          ev.stopPropagation();
          if ((ev.key === "ArrowRight") !== expanded) toggleParent(task.id);
        });
        return toggle;
      };
      if (childCount) railRow.append(foldButton(false));
      railBtn.addEventListener("click", () => opts.onSelectTask(task.id));
      railRow.append(railBtn);

      const { startOn, dueOn } = task;
      const span = resolveTaskSpanDays({ taskKind: task.taskKind, startOn, dueOn });
      const deadline = !isMilestone && !startOn ? dueOn : null;
      if (span) {
        const fold = childCount ? foldButton(true) : undefined;
        if (fold) laneRow.append(fold);
        const ports: HTMLElement[] = [];
        const bar = el(
          "div",
          `prood-timeline-bar${isMilestone ? " is-milestone" : ""}${isCritical ? " is-critical" : ""}${task.completedAt ? " is-completed" : ""}`,
        );
        bar.id = `prood-tl-bar-${task.id}`;
        bar.setAttribute("data-timeline-bar", task.id);
        bar.setAttribute("data-task-kind", task.taskKind);
        bar.setAttribute("data-progress", String(task.progress));
        bar.setAttribute("data-start-on", startOn ?? "");
        bar.setAttribute("data-due-on", dueOn ?? "");
        bar.setAttribute("data-critical", isCritical ? "true" : "false");
        bar.setAttribute("tabindex", "0");
        bar.setAttribute("role", "button");
        const start = dayNumberToIsoDate(span.startDay);
        const end = dayNumberToIsoDate(span.endDay);
        const dates = start === end ? start : start + " – " + end;
        const kind = isMilestone ? opts.t("task.kind.milestone") : deadline ? labels.deadline(deadline) : "";
        const status = (task.statusId && statuses.get(task.statusId)) || opts.t("project.status.none");
        bar.dataset.timelineTone = resolveBarTone(task, color);
        if (deadline) bar.classList.add("is-deadline");
        const hint = el("span", "prood-timeline-locator");
        hint.hidden = true;
        railBtn.append(hint);
        const entry = { task, span, bar, railRow, hint, start, end, fold, index,
          label: baseLabel, left: 0, right: 0, centerY: 0, labelSpace: 0, canFlip: false, actionsBefore: false };
        barGeometry.set(task.id, entry);
        indicators.push(entry);
        if (packed) {
          const highlight = () => railRow.classList.add("is-inspecting");
          const unhighlight = () => railRow.classList.remove("is-inspecting");
          bar.addEventListener("pointerenter", highlight);
          bar.addEventListener("pointerleave", unhighlight);
          bar.addEventListener("focus", highlight);
          bar.addEventListener("blur", unhighlight);
        }
        if (opts.selectedTaskId === task.id) bar.setAttribute("aria-current", "true");
        const assignee = sort === "assignee"
          ? task.assigneeDisplayName ?? task.assigneeId ?? opts.t("taskPane.unassigned") : "";
        const showDates = () => {
          if (cancelTimelineDrag || bar.classList.contains("is-dragging")) return;
          range.inspect(span);
          const detail = [deadline ? opts.t("timeline.deadline", { date: start }) : dates,
            isMilestone && kind, assignee, stateText, isCritical && opts.t("timeline.criticalPath")].filter(Boolean).join(" · ");
          tooltip.classList.toggle("is-first-track", index === 0);
          tooltip.style.maxWidth = Math.max(0, scroller.clientWidth - 8) + "px";
          tooltip.replaceChildren(el("span", "", baseLabel), el("span", "", detail));
          tooltip.hidden = false;
          const left = scroller.scrollLeft;
          const width = tooltip.offsetWidth;
          const middle = (entry.left + entry.right) / 2;
          tooltip.style.left = Math.max(left + 2, Math.min(middle - width / 2,
            left + scroller.clientWidth - width - 2)) + "px";
          tooltip.style.top = index === 0 ? "0" : (axis.offsetHeight + index * ROW_HEIGHT + 1) + "px";
        };
        const hideDates = () => {
          range.inspect();
          tooltip.hidden = true;
        };
        bar.addEventListener("pointerenter", showDates);
        bar.addEventListener("focus", showDates);
        bar.addEventListener("pointerleave", hideDates);
        bar.addEventListener("blur", hideDates);
        bar.addEventListener("pointerdown", hideDates);

        if (!isMilestone && task.progress > 0) {
          const fill = el("div", "prood-timeline-bar-progress");
          fill.style.width = `${Math.min(100, Math.max(0, task.progress))}%`;
          bar.append(fill);
        }
        if (isMilestone) {
          const diamond = el("span", "prood-timeline-milestone-diamond");
          diamond.setAttribute("aria-hidden", "true");
          bar.append(diamond);
        }
        const textSpan = el("span", "prood-timeline-bar-label");
        textSpan.append(el("span", "prood-timeline-title", baseLabel));
        if (deadline) textSpan.append(el("span", "prood-timeline-deadline", kind));
        bar.append(textSpan);

        if (opts.canWrite) {
          bar.classList.add("is-editable");
          if (!isMilestone) {
            const leftHandle = el("span", "prood-timeline-handle prood-timeline-handle-start");
            leftHandle.setAttribute("data-timeline-resize", "start");
            const rightHandle = el("span", "prood-timeline-handle prood-timeline-handle-end");
            rightHandle.setAttribute("data-timeline-resize", "end");
            bar.append(leftHandle, rightHandle);
          }

          if (opts.onCreateDependency) {
            for (const edge of ["start", "end"] as const) {
              const port = el("span", "prood-timeline-connector");
              port.dataset.timelineConnector = edge;
              port.title = opts.t(edge === "end" ? "timeline.linkSuccessor" : "timeline.linkPredecessor");
              ports.push(port);
              laneRow.append(port);
            }
          }

          if (canSelect) bar.title = opts.t("timeline.selectBarsHint");
          bar.addEventListener("pointerdown", ev => {
            if (ev.button !== 0 || !ev.isPrimary || cancelTimelineDrag) return;
            if (selectBar(task.id, ev)) {
              bar.focus({ preventScroll: true });
              return;
            }
            if (!selectedBars.has(task.id) || (ev.target instanceof HTMLElement && ev.target.dataset.timelineResize)) clearSelection();
            beginBarDrag(ev, task, bar, canvas, scroller, pxPerDay, span.durationDays, rows, lanes, split,
              groupFor(task.id), selectionSpan ?? span, range.drag);
          });
        } else {
          bar.addEventListener("click", () => opts.onSelectTask(task.id));
        }

        // IME-safe keyboard schedule manipulation
        bar.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (isImeComposingKey(ev)) return;
          if (ev.key === " " && selectBar(task.id, ev)) return;
          if (ev.key === "Escape" && selectedBars.size) {
            ev.preventDefault();
            clearSelection();
            return;
          }
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            opts.onSelectTask(task.id);
            return;
          }
          if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
            ev.preventDefault();
            const allBars = Array.from(
              lanes.querySelectorAll<HTMLElement>("[data-timeline-bar]"),
            );
            const curIdx = allBars.indexOf(bar);
            const nextIdx = ev.key === "ArrowUp" ? curIdx - 1 : curIdx + 1;
            allBars[nextIdx]?.focus();
            return;
          }
          if (ev.key === "+" || ev.key === "=" || ev.key === "-") {
            ev.preventDefault();
            const next = zoomOrder[zoomOrder.indexOf(zoom) + (ev.key === "-" ? 1 : -1)];
            if (next) setZoom(next);
            return;
          }
          if (!opts.canWrite) return;
          if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
            ev.preventDefault();
            const delta = ev.key === "ArrowRight" ? 1 : -1;
            const mode: "move" | "start" | "end" =
              !isMilestone && ev.shiftKey
                ? "end"
                : !isMilestone && ev.altKey
                  ? "start"
                  : "move";
            const group = groupFor(task.id);
            if (group.length && mode === "move") {
              void commitGroupShift(group.map(entry => entry.task), delta);
              return;
            }
            clearSelection();
            const shifted = shiftTaskDates(task, delta, mode);
            if (!shifted) {
              setNotice(opts.t("schedule.invalidDateRange"));
              return;
            }
            void commitScheduleUpdate(task, shifted.startOn, shifted.dueOn);
          }
        });

        laneRow.append(bar);
        const controls = directActions.bindBar(task, bar, laneRow);
        const completed = bar.classList.contains("is-completed");
        const stateText = completed ? opts.t("timeline.completed") + " · " + status : status;
        bar.setAttribute("aria-label", [baseLabel + " (" + dates + ")", kind, assignee, stateText].filter(Boolean).join(" · "));
        if (completed) {
          const tick = el("span", "prood-timeline-done", "✓");
          tick.setAttribute("aria-hidden", "true");
          bar.prepend(tick);
        }
        positionBars.push(() => {
          const left = (span.startDay - windowStartDay) * pxPerDay;
          const width = barWidthPx(isMilestone, span.durationDays, pxPerDay);
          const short = needsExternalLabel(isMilestone, width);
          const outside = short ? labels.width(task, deadline) : 0;
          const space = short ? outside + labelGap : 0;
          const room = packed?.beforeRoom.get(task.id) ?? Infinity;
          const afterLabel = short && (room < actionSpace || !!fold);
          entry.index = index;
          entry.centerY = (index + 0.5) * ROW_HEIGHT;
          entry.left = left;
          entry.right = left + width;
          entry.labelSpace = space;
          entry.canFlip = !fold && room >= Math.max(actionSpace, space);
          entry.actionsBefore = short && !afterLabel;
          if (packed) bar.dataset.track = String(index);
          bar.style.left = left + "px";
          bar.style.width = width + "px";
          bar.classList.toggle("is-short", short);
          bar.classList.toggle("can-wrap", !deadline && (short || (width >= 108 && !isCritical)));
          bar.classList.toggle("actions-after-label", afterLabel);
          bar.style.setProperty("--tl-label-space", afterLabel ? space + "px" : "");
          textSpan.style.maxWidth = outside && (packed || fold) ? outside + "px" : "";
          controls.classList.toggle("is-outside", short);
          controls.style.left = (short ? entry.right : left) + (afterLabel ? space : 0) + "px";
          controls.style.width = short ? "" : width + "px";
          controls.style.setProperty("--tl-bar-width", short ? width + "px" : "");
          if (fold) fold.style.left = left + "px";
          const inset = Math.min(14, width / 3);
          for (const port of ports) {
            port.style.left = (port.dataset.timelineConnector === "end" ? entry.right - inset : left + inset) + "px";
          }
        });
        controls.addEventListener("pointerenter", showDates);
        controls.addEventListener("pointerleave", hideDates);
        controls.addEventListener("pointerdown", hideDates);
      } else if (opts.canWrite) {
        railRow.classList.add("is-undated");
        const schedBtn = el(
          "button",
          "prood-timeline-unscheduled-btn",
          opts.t("timeline.scheduleToday"),
        );
        schedBtn.type = "button";
        schedBtn.setAttribute("data-timeline-schedule", task.id);
        positionBars.push(() => {
          schedBtn.style.left = Math.max(0, (todayDay - windowStartDay) * pxPerDay) + "px";
        });
        const surface = el("div", "prood-timeline-range-surface");
        surfaces.set(task.id, surface);
        bindDateDrop(railBtn, task, surface);
        surface.dataset.timelineRange = task.id;
        surface.style.height = laneRow.style.height;
        surface.title = opts.t("timeline.drawDates");
        let suppressRangeClick = false;
        const begin = (event: PointerEvent) => {
          if (pendingDates.has(task.id)) return;
          suppressRangeClick = false;
          drawRange(event, surface, {
            milestone: isMilestone, title: task.title,
            finish: suppress => { suppressRangeClick = suppress; },
            save: (start, end) => { void commitScheduleUpdate(task, start, end); },
          });
        };
        surface.addEventListener("pointerdown", begin);
        surface.addEventListener("click", event => {
          if (suppressRangeClick) event.stopPropagation();
        });
        schedBtn.addEventListener("pointerdown", begin);
        schedBtn.addEventListener("click", (event) => {
          if (!suppressRangeClick || event.detail === 0) void commitScheduleUpdate(task, todayIso, todayIso);
        });
        laneRow.append(schedBtn);
      } else {
        railRow.classList.add("is-undated");
        surfaces.set(task.id, undefined);
      }

      place(index, railHost, first);
    }

    function placeTracks() {
      nextLane = placements.size ? lanes.querySelector(".prood-timeline-lane-row, .prood-timeline-range-surface") : null;
      groupTracks.clear();
      rows.forEach((row, index) => {
        if (!groupTracks.has(row.group)) groupTracks.set(row.group, index);
        const track = packed?.tracks[index];
        const host = track && row.task ? el("div", "prood-timeline-track-names") : rail;
        if (host !== rail) {
          if (row.group !== rows[index - 1]?.group) {
            host.classList.add("is-section-start");
            host.append(sectionButton(row.group));
          }
          rail.append(host);
        }
        renderEntry(row, index, host, true);
        for (const extra of track?.more ?? []) renderEntry(extra, index, host, false);
      });
      // Undated roots have no track in compact mode. Preview them on their section.
      for (const { task, index } of packed?.tray ?? []) surfaces.set(task.id, index);
    }
    placeTracks();
    // Separate lanes keep links out of tree moves, bulk shifts, dependency
    // editing, compact packing and the empty-cell task composer.
    for (const [i, link] of linked.entries()) {
      const span = resolveTaskSpanDays(link);
      const row = el("div", "prood-timeline-rail-row");
      const label = linkedButton(link, "prood-timeline-rail-btn");
      label.dataset.timelineTask = link.taskId;
      row.dataset.timelineRow = link.taskId;
      row.append(label);
      rail.append(row);
      const lane = el("div", "prood-timeline-lane-row");
      lane.dataset.timelineLane = link.taskId;
      lane.style.height = ROW_HEIGHT + "px";
      lane.style.top = (rows.length + i) * ROW_HEIGHT + "px";
      lanes.append(lane);
      if (!span) {
        lane.append(el("span", "prood-count", opts.t("placement.missing")));
        continue;
      }
      const bar = linkedButton(link, "prood-timeline-bar");
      bar.dataset.timelineTone = "neutral";
      bar.dataset.timelineBar = link.taskId;
      bar.dataset.startOn = link.startOn ?? "";
      bar.dataset.dueOn = link.dueOn ?? "";
      lane.append(bar);
      positionBars.push(() => {
        bar.style.left = (span.startDay - windowStartDay) * pxPerDay + "px";
        bar.style.width = Math.max(8, span.durationDays * pxPerDay - 2) + "px";
      });
    }
    for (const position of positionBars) position();

    for (const id of selectedBars) if (!barGeometry.has(id)) selectedBars.delete(id);
    paintSelection();

    // SVG Dependency Connectors Overlay
    const svg = svgEl("svg", {
      class: "prood-timeline-deps",
      width: String(totalWidth),
      height: String(rows.length * ROW_HEIGHT),
      viewBox: `0 0 ${totalWidth} ${rows.length * ROW_HEIGHT}`,
      "aria-hidden": "true",
    });
    const defs = svgEl("defs");
    for (const [id, cls] of [
      ["prood-dep-arrow", "prood-timeline-dep-marker"],
      ["prood-dep-arrow-preview", "prood-timeline-dep-marker-preview"],
      ["prood-dep-arrow-critical", "prood-timeline-dep-marker is-critical"],
      ["prood-dep-arrow-violated", "prood-timeline-dep-marker is-violated"],
    ] as const) {
      const marker = svgEl("marker", {
        id,
        viewBox: "0 0 8 8",
        refX: "7",
        refY: "4",
        markerWidth: "6",
        markerHeight: "6",
        orient: "auto",
      });
      marker.append(
        svgEl("path", { d: "M 0 1 L 7 4 L 0 7 z", class: cls }),
      );
      defs.append(marker);
    }
    svg.append(defs);

    const actions = opts.canWrite && opts.onDeleteDependency && dependencies.length
      ? dependencyLineActions(lanes, scroller, opts.t("taskPane.removeDependency"), removeLink)
      : null;
    const positionEdges: (() => void)[] = [];
    for (const dep of dependencies) {
      const from = barGeometry.get(dep.blockerTaskId);
      const to = barGeometry.get(dep.blockedTaskId);
      if (!from || !to) continue;
      const key = dependencyEdgeKey(dep.blockerTaskId, dep.blockedTaskId);
      const isCrit = showCriticalPath && cp.criticalEdgeKeys.has(key);
      const isViolated = cp.violatedEdgeKeys.has(key);
      const markerId = isViolated
        ? "prood-dep-arrow-violated"
        : isCrit
          ? "prood-dep-arrow-critical"
          : "prood-dep-arrow";
      const pathEl = svgEl("path", {
        class: `prood-timeline-dep-path${isCrit ? " is-critical" : ""}${isViolated ? " is-violated" : ""}`,
        "marker-end": `url(#${markerId})`,
        "data-timeline-dep": dep.id,
        "data-blocker-task-id": dep.blockerTaskId,
        "data-blocked-task-id": dep.blockedTaskId,
        "data-critical": isCrit ? "true" : "false",
        "data-violated": isViolated ? "true" : "false",
      });
      svg.append(pathEl);
      const hit = actions?.add(dep, pathEl, from, to);
      const position = () => {
        const d = dependencyPath(from.right, from.centerY, to.left, to.centerY,
          ROW_HEIGHT, !!(from.labelSpace || to.labelSpace));
        pathEl.setAttribute("d", d);
        hit?.setAttribute("d", d);
      };
      position();
      positionEdges.push(position);
    }
    lanes.append(svg);
    lanes.addEventListener("pointerdown", (event) => {
      const port = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-timeline-connector]") : null;
      if (!port || !opts.canWrite || !opts.onCreateDependency) return;
      event.stopPropagation();
      if (!event.isPrimary || event.button !== 0 || cancelTimelineDrag) return;
      const source = port.parentElement?.querySelector<HTMLElement>("[data-timeline-bar]");
      if (!source) return;
      cancelTimelineDrag = beginDependencyDrag({
        event, port, source, svg, canvas, scroller, rowHeight: ROW_HEIGHT, dependencies,
        t: opts.t, notify: setNotice, save: createLink, finish: () => { cancelTimelineDrag = null; },
      });
    });

    // Pan on the date axis and on background not claimed by an editing gesture.
    let panActive = false;
    let panStartX = 0;
    let panStartScroll = 0;
    scroller.addEventListener("pointerdown", (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest("[data-timeline-bar], [data-timeline-dep-hit], input, button")) return;
      panActive = true;
      panStartX = ev.clientX;
      panStartScroll = scroller.scrollLeft;
      scroller.classList.add("is-panning");
    });
    scroller.addEventListener("pointermove", (ev: PointerEvent) => {
      if (!panActive) return;
      scroller.scrollLeft = panStartScroll - (ev.clientX - panStartX);
    });
    const endPan = () => {
      if (!panActive) return;
      panActive = false;
      scroller.classList.remove("is-panning");
    };
    scroller.addEventListener("pointerup", endPan);
    scroller.addEventListener("pointercancel", endPan);
    scroller.addEventListener("pointerleave", endPan);

    canvas.append(axis, lanes);
    scroller.append(canvas);
    if (opts.sectionControl) rail.append(opts.sectionControl);
    split.append(rail, scroller);
    // Use filtered group order, independent of folding and compact packing.
    const unscheduled = groups.flatMap(group => group.tasks
      .filter(task => !task.startOn && !task.dueOn)
      .map(task => ({ group, task })));
    const previews = new Map<HTMLElement, TimelineGroup>();
    if (unscheduled.length) {
      const tray = el("div", "prood-timeline-tray");
      const toggle = el("button", "prood-timeline-tray-toggle", opts.t("timeline.unscheduled"));
      toggle.type = "button";
      toggle.dataset.timelineTray = "toggle";
      toggle.append(el("span", "prood-count", String(unscheduled.length)));
      const items = el("div", "prood-timeline-tray-items");
      function displayTray(open: boolean) {
        trayExpanded = open;
        toggle.setAttribute("aria-expanded", String(open));
        items.hidden = !open;
        if (!open || items.childElementCount) return;
        const names = new Map(groups.flatMap(group => group.tasks.map(task => [task.id, task.title] as const)));
        for (const { group, task } of unscheduled) {
          const folded = !surfaces.has(task.id);
          const title = task.issueKey ? task.issueKey + " " + task.title : task.title;
          const parent = task.parentTaskId && names.get(task.parentTaskId);
          const label = folded ? [group.label, parent, title].filter(Boolean).join(" › ") : title;
          const button = el("button", "prood-timeline-tray-task", label);
          button.type = "button";
          button.dataset.timelineUnscheduled = task.id;
          button.title = label;
          if (opts.canWrite) {
            const target = surfaces.get(task.id) ?? groupTracks.get(group);
            if (typeof target === "number") {
              const preview = el("div", "prood-timeline-tray-preview");
              previews.set(preview, group);
              preview.style.top = target * ROW_HEIGHT + "px";
              lanes.append(preview);
              bindDateDrop(button, task, preview, folded);
            } else if (target) bindDateDrop(button, task, target);
          }
          button.addEventListener("click", () => {
            if (folded) {
              reveal = task.id;
              render();
            }
            opts.onSelectTask(task.id);
          });
          items.append(button);
        }
      }
      toggle.addEventListener("click", () => displayTray(!trayExpanded));
      displayTray(trayExpanded);
      tray.append(toggle, items);
      bodyHost.append(tray);
    }
    bodyHost.append(split);

    const targetScrollLeft =
      savedScrollLeft !== null
        ? savedScrollLeft
        : Math.max(0, (todayDay - windowStartDay) * pxPerDay - 100);
    const revealBar = (id: TaskPublicId) => {
      const entry = barGeometry.get(id);
      if (!entry) return;
      const left = scroller.scrollLeft;
      const room = scroller.clientWidth;
      const width = entry.right - entry.left + entry.labelSpace;
      if (entry.left < left + 8 || entry.left + width > left + room - 8) {
        scroller.scrollLeft = Math.max(0, entry.left - Math.max(12, (room - width) / 2));
      }
    };
    const applyScroll = () => {
      if (destroyed || !scroller.isConnected || !scroller.clientWidth) return;
      scroller.scrollLeft = targetScrollLeft;
      if (reveal && barGeometry.has(reveal)) {
        revealBar(reveal);
        reveal = null;
      } else if (opts.selectedTaskId && scroller.clientWidth < lastWidth) {
        // A shell update can replace the scroller before its resize callback fires.
        revealBar(opts.selectedTaskId);
      }
      lastWidth = scroller.clientWidth;
      savedScrollLeft = scroller.scrollLeft;
      updateIndicators();
    };
    if (typeof ResizeObserver !== "undefined") {
      sizeObserver = new ResizeObserver(() => {
        if (destroyed || !scroller.isConnected || !scroller.clientWidth) return;
        const shrinking = scroller.clientWidth < lastWidth;
        lastWidth = scroller.clientWidth;
        if (lastWidth > totalWidth && !cancelTimelineDrag) {
          render();
          return;
        }
        if (shrinking && opts.selectedTaskId) {
          revealBar(opts.selectedTaskId);
          savedScrollLeft = scroller.scrollLeft;
        }
        updateIndicators();
      });
      sizeObserver.observe(scroller);
    }
    if (scroller.isConnected && scroller.clientWidth > 0) {
      applyScroll();
    } else if (typeof requestAnimationFrame === "function") {
      // Shell and realtime updates mount a detached chart synchronously.
      // Restore the date origin before the next pointer event can hit an
      // unrelated cell. Only defer to a frame if mounting is still pending.
      queueMicrotask(() => {
        if (destroyed || !bodyHost.contains(scroller)) return;
        if (scroller.isConnected && scroller.clientWidth) applyScroll();
        else requestAnimationFrame(applyScroll);
      });
    }
    const updateGrid = canCreate ? composer.bind({
      axis, lanes, scroller, rows, firstDay: windowStartDay, dayCount, pxPerDay,
      rowHeight: ROW_HEIGHT, placeholder: opts.t("task.titlePlaceholder"),
      beginSelection: (event, surface, finish, save) => drawRange(event, surface, {
        milestone: false, title: opts.t("action.createTask"), finish, save,
      }),
    }) : undefined;

    // Date navigation keeps task DOM, handlers, selection and dependency endpoints.
    // Only compact zoom can change vertical placement and the order of hit surfaces.
    refreshDates = rescale => {
      if (destroyed) return;
      if ((rescale && packed && linked.length) || composer.editing || cancelTimelineDrag || currentTodayIso() !== todayIso) return render();
      const scroll = savedScrollLeft ?? scroller.scrollLeft;
      const focus = rescale ? captureFocus() : null;
      actions?.close();
      tooltip.hidden = true;
      if (rescale) {
        pxPerDay = scale[zoom];
        dayCount = daysForWidth();
        totalWidth = dayCount * pxPerDay;
        canvas.style.width = totalWidth + "px";
        toolbarEvents?.abort();
        renderTools();
        if (packed) {
          packed = compactTracks(visible, pxPerDay, labels.width, sort !== "manual");
          rows.length = 0;
          for (const track of packed.tracks) rows.push(track.first);
          if (blankProjectRow) rows.push(blankProjectRow);
          rail.replaceChildren(railHead);
          placeTracks();
          if (opts.sectionControl) rail.append(opts.sectionControl);
          for (const [preview, group] of previews) {
            preview.style.top = (groupTracks.get(group) ?? 0) * ROW_HEIGHT + "px";
          }
          const height = rows.length * ROW_HEIGHT;
          lanes.style.height = height + "px";
          svg.setAttribute("height", String(height));
        }
        svg.setAttribute("width", String(totalWidth));
        svg.setAttribute("viewBox", `0 0 ${totalWidth} ${rows.length * ROW_HEIGHT}`);
      }
      range = drawAxis();
      monthBands = Array.from(axis.querySelectorAll<HTMLElement>(".prood-timeline-axis-month"));
      for (const position of positionBars) position();
      for (const position of positionEdges) position();
      updateGrid?.(windowStartDay, dayCount, pxPerDay, rescale && !!packed);
      scroller.scrollLeft = scroll;
      savedScrollLeft = scroller.scrollLeft;
      range.select(selectionSpan);
      updateIndicators();
      restoreFocus(focus);
    };
    scroller.addEventListener(
      "scroll",
      () => {
        tooltip.hidden = true;
        updateIndicators();
        if (scroller.isConnected && scroller.clientWidth > 0) {
          savedScrollLeft = scroller.scrollLeft;
        }
      },
      { passive: true },
    );
  }

  function linkedButton(link: TaskPlacementDto, cls: string) {
    const label = link.title + " · " + link.sourceProjectName;
    const button = el("button", cls + " prood-linked-schedule" + (link.completed ? " is-completed" : ""), label);
    button.type = "button";
    button.dataset.placement = link.taskId;
    if (link.completed) button.setAttribute("aria-label", opts.t("timeline.completed") + " · " + label);
    button.title = [label, link.startOn, link.dueOn].filter(Boolean).join(" · ");
    button.addEventListener("click", () => opts.onSelectTask(link.taskId));
    return button;
  }

  function renderCalendar(): void {
    const MAX_MONTH_SPAN_LANES = 4;
    const MAX_MONTH_DAY_CHIPS = 4;
    const todayIso = currentTodayIso();
    const tz = effectiveTimezone(opts.workspaceTimezone);
    toolbarEvents = new AbortController();
    toolbar.className = "prood-schedule-toolbar prood-list-toolbar";
    const syncMonthFromAnchor = (): void => {
      const anchorIso = dayNumberToIsoDate(calendarAnchorDay);
      calendarYear = Number(anchorIso.slice(0, 4));
      calendarMonth = Number(anchorIso.slice(5, 7));
    };
    if (calendarScale === "week") {
      syncMonthFromAnchor();
    }
    const monthStr = `${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}`;

    const anchorIso = dayNumberToIsoDate(calendarAnchorDay);
    const anchorY = Number(anchorIso.slice(0, 4));
    const anchorM = Number(anchorIso.slice(5, 7));
    const anchorD = Number(anchorIso.slice(8, 10));
    const weekGridStartDay = calendarAnchorDay - weekdayOfCivilDate(anchorY, anchorM, anchorD);
    const weekStartIso = dayNumberToIsoDate(weekGridStartDay);
    const weekEndIso = dayNumberToIsoDate(weekGridStartDay + 6);

    const formatWeekHeading = (): string => {
      try {
        const startDate = new Date(`${weekStartIso}T00:00:00Z`);
        const endDate = new Date(`${weekEndIso}T00:00:00Z`);
        const fmt = new Intl.DateTimeFormat(opts.locale, {
          year: "numeric",
          month: "short",
          day: "numeric",
          timeZone: "UTC",
        });
        if (typeof fmt.formatRange === "function") {
          return fmt.formatRange(startDate, endDate);
        }
        return `${fmt.format(startDate)} – ${fmt.format(endDate)}`;
      } catch {
        return `${weekStartIso} – ${weekEndIso}`;
      }
    };

    const clearOverflow = (): void => {
      expandedOverflowWeeks.clear();
      expandedOverflowDays.clear();
    };

    toolbar.replaceChildren();
    const navGroup = el("div", "prood-schedule-toolbar-group");
    const prevBtn = el(
      "button",
      "prood-list-tool prood-schedule-nav-btn",
      opts.t(calendarScale === "week" ? "calendar.prevWeek" : "calendar.prevMonth"),
    );
    prevBtn.type = "button";
    prevBtn.setAttribute("data-calendar-nav", "prev");
    prevBtn.addEventListener("click", () => {
      clearOverflow();
      lastAutoNavAnchor = null;
      if (calendarScale === "week") {
        calendarAnchorDay -= 7;
        syncMonthFromAnchor();
      } else if (calendarMonth === 1) {
        calendarYear -= 1;
        calendarMonth = 12;
        calendarAnchorDay = isoDateToDayNumber(`${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}-01`);
      } else {
        calendarMonth -= 1;
        calendarAnchorDay = isoDateToDayNumber(`${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}-01`);
      }
      render();
    });

    const heading = el(
      "strong",
      "prood-calendar-heading",
      calendarScale === "week"
        ? formatWeekHeading()
        : formatMonthHeading(calendarYear, calendarMonth, opts.locale),
    );
    heading.setAttribute("data-calendar-month", monthStr);
    if (calendarScale === "week") {
      heading.setAttribute("data-calendar-week-range", `${weekStartIso}/${weekEndIso}`);
    }

    const todayBtn = el("button", "prood-list-tool prood-schedule-nav-btn", opts.t("schedule.today"));
    todayBtn.type = "button";
    todayBtn.setAttribute("data-calendar-nav", "today");
    todayBtn.addEventListener("click", () => {
      clearOverflow();
      lastAutoNavAnchor = null;
      const fresh = currentTodayIso();
      calendarYear = Number(fresh.slice(0, 4));
      calendarMonth = Number(fresh.slice(5, 7));
      calendarAnchorDay = isoDateToDayNumber(fresh);
      render();
    });

    const nextBtn = el(
      "button",
      "prood-list-tool prood-schedule-nav-btn",
      opts.t(calendarScale === "week" ? "calendar.nextWeek" : "calendar.nextMonth"),
    );
    nextBtn.type = "button";
    nextBtn.setAttribute("data-calendar-nav", "next");
    nextBtn.addEventListener("click", () => {
      clearOverflow();
      lastAutoNavAnchor = null;
      if (calendarScale === "week") {
        calendarAnchorDay += 7;
        syncMonthFromAnchor();
      } else if (calendarMonth === 12) {
        calendarYear += 1;
        calendarMonth = 1;
        calendarAnchorDay = isoDateToDayNumber(`${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}-01`);
      } else {
        calendarMonth += 1;
        calendarAnchorDay = isoDateToDayNumber(`${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}-01`);
      }
      render();
    });

    const scaleToggle = el("div", "prood-calendar-scale-toggle");
    scaleToggle.setAttribute("role", "group");
    scaleToggle.setAttribute("aria-label", opts.t("calendar.scaleLabel"));
    for (const sc of ["month", "week"] as const) {
      const btn = el(
        "button",
        undefined,
        opts.t(sc === "month" ? "calendar.scaleMonth" : "calendar.scaleWeek"),
      );
      btn.type = "button";
      btn.setAttribute("data-calendar-scale", sc);
      btn.setAttribute("aria-pressed", String(calendarScale === sc));
      btn.addEventListener("click", () => {
        if (calendarScale === sc) return;
        calendarScale = sc;
        clearOverflow();
        lastAutoNavAnchor = null;
        if (sc === "week") {
          if (dayNumberToIsoDate(calendarAnchorDay).slice(0, 7) !== monthStr) {
            const todayDay = isoDateToDayNumber(todayIso);
            const todayMonthStr = todayIso.slice(0, 7);
            calendarAnchorDay = todayMonthStr === monthStr ? todayDay : isoDateToDayNumber(`${monthStr}-01`);
          }
        } else {
          syncMonthFromAnchor();
        }
        saveCalendarScale();
        render();
      });
      scaleToggle.append(btn);
    }

    navGroup.append(prevBtn, heading, todayBtn, nextBtn, scaleToggle);

    const tzBadge = el("span", "prood-count prood-schedule-tz", `${tz} · ${todayIso}`);
    tzBadge.setAttribute("data-schedule-timezone", tz);
    tzBadge.setAttribute("data-schedule-today", todayIso);

    const dateFields = (opts.customFields ?? []).filter(
      (f) => f.deletedAt === null && f.fieldType === "date",
    );
    if (
      calendarDateField !== "dueOn" &&
      !dateFields.some((f) => f.id === calendarDateField)
    ) {
      calendarDateField = "dueOn";
    }
    const activeCustomDateDef =
      calendarDateField === "dueOn"
        ? undefined
        : dateFields.find((f) => f.id === calendarDateField);
    const rightGroup = el("div", "prood-schedule-toolbar-group prood-schedule-toolbar-right");
    const dateFieldWrap = el("div", "prood-calendar-date-field-bar");
    if (dateFields.length > 0) {
      const dfSelect = el("select", "prood-select prood-select-compact");
      dfSelect.setAttribute("data-testid", "calendar-date-field-select");
      dfSelect.setAttribute("aria-label", opts.t("calendar.dateField.label"));
      const dueOpt = el("option", undefined, opts.t("calendar.dateField.dueOn"));
      dueOpt.value = "dueOn";
      dueOpt.selected = calendarDateField === "dueOn";
      dfSelect.append(dueOpt);
      for (const df of dateFields) {
        const opt = el("option", undefined, df.name);
        opt.value = df.id;
        opt.selected = calendarDateField === df.id;
        dfSelect.append(opt);
      }
      dfSelect.addEventListener("change", () => {
        calendarDateField = dfSelect.value === "dueOn" ? "dueOn" : (dfSelect.value as CustomFieldId);
        render();
      });
      dateFieldWrap.append(dfSelect);
      if (activeCustomDateDef) {
        const ind = el(
          "span",
          "prood-calendar-date-field-indicator",
          opts.t("calendar.dateField.indicator", { name: activeCustomDateDef.name }),
        );
        ind.setAttribute("data-testid", "calendar-date-field-indicator");
        dateFieldWrap.append(ind);
      }
      rightGroup.append(dateFieldWrap);
    }
    rightGroup.append(tzBadge);
    opts.renderCalendarTools?.(rightGroup, toolbarEvents.signal);
    toolbar.append(navGroup, rightGroup);

    const prevCalScroll = bodyHost.querySelector<HTMLElement>(".prood-calendar-scroll");
    if (prevCalScroll) {
      savedCalendarScrollLeft = prevCalScroll.scrollLeft;
    }
    bodyHost.replaceChildren();
    const gridWrap = el("div", "prood-calendar-wrap");
    const gridScroll = el("div", "prood-calendar-scroll");
    gridScroll.addEventListener("scroll", () => {
      savedCalendarScrollLeft = gridScroll.scrollLeft;
    });
    const grid = el("div", "prood-calendar-grid");
    grid.setAttribute("role", "region");
    grid.setAttribute("aria-label", heading.textContent ?? opts.t("calendar.scaleLabel"));
    grid.setAttribute("data-calendar-scale", calendarScale);

    const weekdaysRow = el("div", "prood-calendar-weekdays");
    weekdaysRow.setAttribute("aria-hidden", "true");
    for (const wd of formatWeekdayLabels(opts.locale)) {
      const wdEl = el("div", "prood-calendar-weekday", wd);
      weekdaysRow.append(wdEl);
    }
    grid.append(weekdaysRow);

    const firstWeekday = weekdayOfCivilDate(calendarYear, calendarMonth, 1);
    const firstOfMonthDay = isoDateToDayNumber(`${monthStr}-01`);
    const totalDaysInMonth = daysInCivilMonth(calendarYear, calendarMonth);
    const gridStartDay = calendarScale === "week" ? weekGridStartDay : firstOfMonthDay - firstWeekday;
    const totalCells = calendarScale === "week" ? 7 : firstWeekday + totalDaysInMonth > 35 ? 42 : 35;
    const weekCount = totalCells / 7;

    type MultiDayEntry =
      | { kind: "task"; task: TaskDto }
      | { kind: "linked"; link: TaskPlacementDto };

    // Separate multi-day spans (week bars) from single-day chips (inside day cells).
    const multiDayItems: CalendarSpanInput<MultiDayEntry>[] = [];
    const linkedByDay = new Map<number, TaskPlacementDto[]>();
    const undated: TaskPlacementDto[] = [];
    for (const link of opts.placements ?? []) {
      if (activeCustomDateDef) { undated.push(link); continue; }
      const span = resolveTaskSpanDays(link);
      if (!span) { undated.push(link); continue; }
      if (span.endDay > span.startDay) {
        multiDayItems.push({
          id: `lnk:${link.taskId}`,
          item: { kind: "linked", link },
          startDay: span.startDay,
          endDay: span.endDay,
        });
      } else if (span.startDay >= gridStartDay && span.startDay < gridStartDay + totalCells) {
        const bucket = linkedByDay.get(span.startDay) ?? [];
        bucket.push(link);
        linkedByDay.set(span.startDay, bucket);
      }
    }
    const tasksByDay = new Map<number, TaskDto[]>();
    const unscheduled: TaskDto[] = [];
    for (const rawTask of opts.tasks) {
      const pending = pendingDates.get(rawTask.id);
      const task = pending ? { ...rawTask, startOn: pending.startOn, dueOn: pending.dueOn } : rawTask;
      let span: { startDay: number; endDay: number } | null;
      if (activeCustomDateDef) {
        const pendingCf = pendingCustomDates.get(rawTask.id);
        const rawDate =
          pendingCf && pendingCf.fieldId === activeCustomDateDef.id
            ? pendingCf.value
            : task.customFields?.[activeCustomDateDef.id];
        if (typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
          const dn = isoDateToDayNumber(rawDate);
          span = { startDay: dn, endDay: dn };
        } else {
          span = null;
        }
      } else {
        span = resolveTaskSpanDays(task);
      }
      if (!span) {
        unscheduled.push(task);
        continue;
      }
      if (span.endDay > span.startDay) {
        multiDayItems.push({
          id: `tsk:${task.id}`,
          item: { kind: "task", task },
          startDay: span.startDay,
          endDay: span.endDay,
        });
      } else if (span.startDay >= gridStartDay && span.startDay < gridStartDay + totalCells) {
        let bucket = tasksByDay.get(span.startDay);
        if (!bucket) {
          bucket = [];
          tasksByDay.set(span.startDay, bucket);
        }
        bucket.push(task);
      }
    }

    const commitCustomDateUpdate = async (
      task: TaskDto,
      fieldId: CustomFieldId,
      iso: string,
    ): Promise<boolean> => {
      if (!opts.canWrite || !opts.onUpdateTaskCustomField) return false;
      const pendingCf = pendingCustomDates.get(task.id);
      const currentVal =
        pendingCf && pendingCf.fieldId === fieldId
          ? pendingCf.value
          : task.customFields?.[fieldId];
      if (currentVal === iso) return false;
      if (pendingCf) return false;
      const genAtStart = projectGeneration;
      const projectIdAtStart = opts.project.id;
      pendingCustomDates.set(task.id, { fieldId, value: iso });
      setNotice("");
      render();
      try {
        const res = await opts.onUpdateTaskCustomField(task, fieldId, iso);
        if (
          destroyed ||
          genAtStart !== projectGeneration ||
          opts.project.id !== projectIdAtStart
        ) {
          return false;
        }
        if (!res.ok) {
          const origVal = task.customFields?.[fieldId];
          revealCalendarDateOnRollback(typeof origVal === "string" ? origVal : null);
          setNotice(opts.t(res.messageKey ?? "error.generic"));
          return false;
        }
        lastAutoNavAnchor = null;
        setNotice("");
        announceCalendar(opts.t("calendar.movedNotice", { title: task.title, range: iso }));
        return true;
      } catch {
        if (
          !destroyed &&
          genAtStart === projectGeneration &&
          opts.project.id === projectIdAtStart
        ) {
          const origVal = task.customFields?.[fieldId];
          revealCalendarDateOnRollback(typeof origVal === "string" ? origVal : null);
          setNotice(opts.t("error.generic"));
        }
        return false;
      } finally {
        if (genAtStart === projectGeneration) {
          pendingCustomDates.delete(task.id);
        }
        if (
          !destroyed &&
          genAtStart === projectGeneration &&
          opts.project.id === projectIdAtStart
        ) {
          render();
        }
      }
    };

    const ensureCalendarDateVisible = (
      taskId: TaskPublicId,
      targetIso: string | null,
      targetStartIso: string | null,
      targetEndIso: string | null,
    ): void => {
      if (!targetIso || !/^\d{4}-\d{2}-\d{2}$/.test(targetIso)) return;
      const targetDay = isoDateToDayNumber(targetIso);
      if (targetDay < gridStartDay || targetDay >= gridStartDay + totalCells) {
        calendarAnchorDay = targetDay;
        calendarYear = Number(targetIso.slice(0, 4));
        calendarMonth = Number(targetIso.slice(5, 7));
        lastAutoNavAnchor = targetDay;
      }
      if (calendarScale !== "month") return;
      const isMulti = Boolean(targetStartIso && targetEndIso && targetEndIso > targetStartIso);
      if (isMulti && targetStartIso && targetEndIso) {
        const y = Number(targetIso.slice(0, 4));
        const m = Number(targetIso.slice(5, 7));
        const d = Number(targetIso.slice(8, 10));
        const targetWeekStart = targetDay - weekdayOfCivilDate(y, m, d);
        const projected = multiDayItems.filter((item) => item.id !== `tsk:${taskId}`);
        projected.push({
          id: `tsk:${taskId}`,
          item: { kind: "task", task: opts.tasks.find((t) => t.id === taskId)! },
          startDay: isoDateToDayNumber(targetStartIso),
          endDay: isoDateToDayNumber(targetEndIso),
        });
        if (packCalendarWeekSpans(projected, targetWeekStart).length > MAX_MONTH_SPAN_LANES) {
          expandedOverflowWeeks.add(targetWeekStart);
        }
      } else {
        let singleCount = 1;
        for (const rawTask of opts.tasks) {
          if (rawTask.id === taskId) continue;
          if (activeCustomDateDef) {
            const pendingCf = pendingCustomDates.get(rawTask.id);
            const val =
              pendingCf && pendingCf.fieldId === activeCustomDateDef.id
                ? pendingCf.value
                : rawTask.customFields?.[activeCustomDateDef.id];
            if (val === targetIso) singleCount += 1;
          } else {
            const pending = pendingDates.get(rawTask.id);
            const t = pending ? { ...rawTask, startOn: pending.startOn, dueOn: pending.dueOn } : rawTask;
            const sp = resolveTaskSpanDays(t);
            if (sp && sp.startDay === sp.endDay && sp.startDay === targetDay) {
              singleCount += 1;
            }
          }
        }
        if (!activeCustomDateDef) {
          singleCount += linkedByDay.get(targetDay)?.length ?? 0;
        }
        if (singleCount > MAX_MONTH_DAY_CHIPS) {
          expandedOverflowDays.add(targetIso);
        }
      }
    };

    const announceScheduleChange = (task: TaskDto, startOn: string | null, dueOn: string | null): void => {
      const range =
        startOn && dueOn && startOn !== dueOn
          ? `${startOn} – ${dueOn}`
          : (dueOn ?? startOn ?? "");
      if (range) {
        announceCalendar(opts.t("calendar.movedNotice", { title: task.title, range }));
      }
    };

    const attachLinkedHover = (node: HTMLElement, taskId: TaskPublicId): void => {
      const toggle = (active: boolean) => {
        for (const segEl of grid.querySelectorAll<HTMLElement>(`[data-calendar-task="${escapeAttr(taskId)}"]`)) {
          segEl.classList.toggle("is-linked-hover", active);
        }
      };
      node.addEventListener("pointerenter", () => toggle(true));
      node.addEventListener("pointerleave", () => toggle(false));
      node.addEventListener("focus", () => toggle(true));
      node.addEventListener("blur", () => toggle(false));
    };

    const attachPointerAction = (
      sourceEl: HTMLButtonElement,
      task: TaskDto,
      resolveModeAndSource: (ev: PointerEvent) => { mode: "move" | "resize-start" | "resize-end" | "place"; sourceDay: number },
    ): void => {
      let suppressClick = false;
      sourceEl.addEventListener("click", (ev) => {
        if (suppressClick && ev.detail !== 0) {
          ev.preventDefault();
          ev.stopPropagation();
          suppressClick = false;
          return;
        }
        suppressClick = false;
        opts.onSelectTask(task.id);
      });
      if (!opts.canWrite) return;
      sourceEl.classList.add("is-editable");
      sourceEl.addEventListener("pointerdown", (ev: PointerEvent) => {
        if (ev.button !== 0 || !ev.isPrimary) return;
        suppressClick = false;
        if (
          ev.pointerType === "touch" ||
          cancelTimelineDrag ||
          pendingDates.has(task.id) ||
          pendingCustomDates.has(task.id)
        ) {
          return;
        }
        const { mode, sourceDay } = resolveModeAndSource(ev);
        const shiftMode = mode === "resize-start" ? "start" : mode === "resize-end" ? "end" : "move";
        calendarDragActive = true;
        const cancel = beginCalendarPointerDrag({
          event: ev,
          sourceEl,
          grid,
          mode,
          sourceDay,
          ...(mode !== "place" ? { taskId: task.id } : {}),
          onPreviewRange: (hoverDay, delta) => {
            if (activeCustomDateDef || mode === "place") {
              return { startDay: hoverDay, endDay: hoverDay };
            }
            const latestTask = opts.tasks.find((item) => item.id === task.id) ?? task;
            const shifted = shiftTaskDates(latestTask, delta, shiftMode);
            if (!shifted) return null;
            const s = shifted.startOn ?? shifted.dueOn;
            const e = shifted.dueOn ?? shifted.startOn;
            if (!s || !e) return null;
            return { startDay: isoDateToDayNumber(s), endDay: isoDateToDayNumber(e) };
          },
          onCommit: (_hoverDay, hoverIso, delta) => {
            const latestTask = opts.tasks.find((item) => item.id === task.id);
            if (!latestTask) return;
            if (activeCustomDateDef && opts.onUpdateTaskCustomField) {
              if (pendingCustomDates.has(latestTask.id)) return;
              if (latestTask.customFields?.[activeCustomDateDef.id] === hoverIso) return;
              ensureCalendarDateVisible(latestTask.id, hoverIso, hoverIso, hoverIso);
              void commitCustomDateUpdate(latestTask, activeCustomDateDef.id, hoverIso);
              return;
            }
            if (mode === "place") {
              ensureCalendarDateVisible(latestTask.id, hoverIso, hoverIso, hoverIso);
              void commitScheduleUpdate(latestTask, hoverIso, hoverIso, (s, d) =>
                announceScheduleChange(latestTask, s, d),
              );
              return;
            }
            if (delta === 0) return;
            if (
              (shiftMode === "start" || shiftMode === "end") &&
              latestTask.taskKind === "milestone"
            ) {
              return;
            }
            const shifted = shiftTaskDates(latestTask, delta, shiftMode);
            if (!shifted) {
              setNotice(opts.t("schedule.invalidDateRange"));
              return;
            }
            const followIso =
              shiftMode === "end"
                ? (shifted.dueOn ?? shifted.startOn)
                : (shifted.startOn ?? shifted.dueOn);
            ensureCalendarDateVisible(latestTask.id, followIso, shifted.startOn, shifted.dueOn);
            void commitScheduleUpdate(
              latestTask,
              shifted.startOn,
              shifted.dueOn,
              (s, d) => announceScheduleChange(latestTask, s, d),
              shiftMode === "end" ? "end" : "start",
            );
          },
          onDragCompleted: () => {
            suppressClick = true;
          },
          onCleanup: () => {
            calendarDragActive = false;
            if (cancelTimelineDrag === cancel) {
              cancelTimelineDrag = null;
            }
            if (deferredCalendarRender && !destroyed) {
              deferredCalendarRender = false;
              render();
            }
          },
        });
        cancelTimelineDrag = cancel;
      });
    };

    const bindTaskKeydown = (chip: HTMLButtonElement, task: TaskDto, fallbackDay: number): void => {
      chip.addEventListener("keydown", (ev: KeyboardEvent) => {
        if (isImeComposingKey(ev)) return;
        if (ev.metaKey || ev.ctrlKey) return;
        if (ev.shiftKey && ev.altKey) return;
        if (!opts.canWrite) return;
        let delta = 0;
        if (ev.key === "ArrowRight") delta = 1;
        else if (ev.key === "ArrowLeft") delta = -1;
        else if (ev.key === "ArrowDown") delta = 7;
        else if (ev.key === "ArrowUp") delta = -7;
        if (delta === 0) return;
        ev.preventDefault();
        if (activeCustomDateDef && opts.onUpdateTaskCustomField) {
          const pendingCf = pendingCustomDates.get(task.id);
          if (pendingCf) return;
          const cur = task.customFields?.[activeCustomDateDef.id];
          const baseDay =
            typeof cur === "string" && /^\d{4}-\d{2}-\d{2}$/.test(cur)
              ? isoDateToDayNumber(cur)
              : fallbackDay;
          const nextIso = dayNumberToIsoDate(baseDay + delta);
          if (cur === nextIso) return;
          ensureCalendarDateVisible(task.id, nextIso, nextIso, nextIso);
          void commitCustomDateUpdate(task, activeCustomDateDef.id, nextIso);
          return;
        }
        const canResize = task.taskKind !== "milestone";
        const mode: "move" | "start" | "end" =
          canResize && ev.shiftKey && !ev.altKey
            ? "end"
            : canResize && ev.altKey && !ev.shiftKey
              ? "start"
              : "move";
        const shifted = shiftTaskDates(task, delta, mode);
        if (shifted) {
          const followIso =
            mode === "end"
              ? (shifted.dueOn ?? shifted.startOn)
              : (shifted.startOn ?? shifted.dueOn);
          ensureCalendarDateVisible(task.id, followIso, shifted.startOn, shifted.dueOn);
          void commitScheduleUpdate(
            task,
            shifted.startOn,
            shifted.dueOn,
            (s, d) => announceScheduleChange(task, s, d),
            mode === "end" ? "end" : "start",
          );
        }
      });
    };

    for (let w = 0; w < weekCount; w += 1) {
      const weekStartDay = gridStartDay + w * 7;
      const allLanes = packCalendarWeekSpans(multiDayItems, weekStartDay);
      const hasWeekOverflow = calendarScale === "month" && allLanes.length > MAX_MONTH_SPAN_LANES;
      const weekExpanded = expandedOverflowWeeks.has(weekStartDay);
      const weekOverflow = hasWeekOverflow && !weekExpanded;
      const visibleLanes = weekOverflow ? allLanes.slice(0, MAX_MONTH_SPAN_LANES) : allLanes;
      const hiddenSpanCount = allLanes
        .slice(MAX_MONTH_SPAN_LANES)
        .reduce((sum, lane) => sum + lane.length, 0);

      const weekEl = el("div", "prood-calendar-week");
      weekEl.setAttribute("data-calendar-week", String(w));
      const daysRow = el("div", "prood-calendar-week-days");

      for (let dIdx = 0; dIdx < 7; dIdx += 1) {
        const dayNum = weekStartDay + dIdx;
        const iso = dayNumberToIsoDate(dayNum);
        const inCurrentMonth = calendarScale === "week" || iso.startsWith(monthStr);
        const isToday = iso === todayIso;
        const cell = el(
          "div",
          `prood-calendar-day${inCurrentMonth ? "" : " is-outside"}${isToday ? " is-today" : ""}`,
        );
        cell.setAttribute("role", "group");
        cell.setAttribute("aria-label", iso);
        cell.setAttribute("data-calendar-day", iso);
        if (isToday) cell.setAttribute("data-is-today", "true");

        const dayHead = el("div", "prood-calendar-day-head");
        const dayNumEl = el("div", "prood-calendar-day-num", String(Number(iso.slice(8, 10))));
        dayHead.append(dayNumEl);
        if (opts.canWrite && opts.onCalendarCreate && !activeCustomDateDef) {
          const add = el("button", "prood-icon-btn", "+");
          add.type = "button";
          add.setAttribute("data-calendar-add", iso);
          add.setAttribute("aria-label", opts.t("calendar.addDate", { date: iso }));
          add.title = add.getAttribute("aria-label")!;
          add.onclick = () => opts.onCalendarCreate?.(iso);
          dayHead.append(add);
        }
        cell.append(dayHead);

        if (visibleLanes.length > 0) {
          const spacer = el("div", "prood-calendar-span-spacer");
          spacer.setAttribute("aria-hidden", "true");
          for (let l = 0; l < visibleLanes.length; l += 1) {
            spacer.append(el("div", "prood-calendar-span-slot"));
          }
          cell.append(spacer);
        }

        const dayTasks = tasksByDay.get(dayNum) ?? [];
        const dayLinks = linkedByDay.get(dayNum) ?? [];
        const allSingleChips: HTMLElement[] = [];
        for (const task of dayTasks) {
          const isMilestone = task.taskKind === "milestone";
          const baseLabel = task.issueKey ? `${task.issueKey} ${task.title}` : task.title;
          const completed = opts.completion?.(task).completed ?? !!task.completedAt;
          const chip = el(
            "button",
            `prood-calendar-chip${isMilestone ? " is-milestone" : ""}${completed ? " is-completed" : ""}`,
            isMilestone ? `◆ ${baseLabel}` : baseLabel,
          );
          chip.type = "button";
          if (completed) chip.setAttribute("aria-label", opts.t("timeline.completed") + " · " + chip.textContent);
          chip.setAttribute("data-calendar-task", task.id);
          chip.setAttribute("data-task-kind", task.taskKind);
          chip.setAttribute("data-calendar-task-day", iso);
          attachPointerAction(chip, task, () => ({ mode: "move", sourceDay: dayNum }));
          bindTaskKeydown(chip, task, dayNum);
          allSingleChips.push(chip);
        }
        for (const link of dayLinks) {
          const chip = linkedButton(link, "prood-calendar-chip");
          chip.dataset.calendarTask = link.taskId;
          chip.dataset.calendarTaskDay = iso;
          allSingleChips.push(chip);
        }

        const list = el("div", "prood-calendar-day-tasks");
        const hasDayOverflow = calendarScale === "month" && allSingleChips.length > MAX_MONTH_DAY_CHIPS;
        const dayExpanded = expandedOverflowDays.has(iso);
        const dayOverflow = hasDayOverflow && !dayExpanded;
        const shownChips = dayOverflow ? allSingleChips.slice(0, MAX_MONTH_DAY_CHIPS) : allSingleChips;
        for (const chip of shownChips) {
          list.append(chip);
        }
        if (hasDayOverflow) {
          const moreBtn = el(
            "button",
            "prood-calendar-more-btn",
            dayExpanded
              ? opts.t("calendar.showLess")
              : opts.t("calendar.moreCount", { count: allSingleChips.length - shownChips.length }),
          );
          moreBtn.type = "button";
          moreBtn.setAttribute("data-calendar-day-more", iso);
          moreBtn.setAttribute("aria-expanded", String(dayExpanded));
          moreBtn.addEventListener("click", () => {
            if (!expandedOverflowDays.delete(iso)) {
              expandedOverflowDays.add(iso);
            }
            render();
          });
          list.append(moreBtn);
        }
        cell.append(list);
        daysRow.append(cell);
      }

      weekEl.append(daysRow);

      if (visibleLanes.length > 0) {
        const spansLayer = el("div", "prood-calendar-week-spans");
        for (const lane of visibleLanes) {
          const laneEl = el("div", "prood-calendar-span-lane");
          for (const seg of lane) {
            const segStartIso = dayNumberToIsoDate(seg.segStartDay);
            const segEndIso = dayNumberToIsoDate(seg.segEndDay);
            let bar: HTMLButtonElement;
            if (seg.item.kind === "task") {
              const task = seg.item.task;
              const isMilestone = task.taskKind === "milestone";
              const baseLabel = task.issueKey ? `${task.issueKey} ${task.title}` : task.title;
              const completed = opts.completion?.(task).completed ?? !!task.completedAt;
              const fullSpan = resolveTaskSpanDays(task);
              const fullRange = fullSpan
                ? `${dayNumberToIsoDate(fullSpan.startDay)} – ${dayNumberToIsoDate(fullSpan.endDay)}`
                : `${segStartIso} – ${segEndIso}`;
              bar = el(
                "button",
                `prood-calendar-chip prood-calendar-span-bar${isMilestone ? " is-milestone" : ""}${completed ? " is-completed" : ""}`,
                isMilestone ? `◆ ${baseLabel}` : baseLabel,
              );
              bar.type = "button";
              bar.setAttribute(
                "aria-label",
                `${completed ? opts.t("timeline.completed") + " · " : ""}${baseLabel} (${fullRange})`,
              );
              bar.setAttribute("data-calendar-task", task.id);
              bar.setAttribute("data-task-kind", task.taskKind);
              attachLinkedHover(bar, task.id);
              if (opts.canWrite && !activeCustomDateDef && !isMilestone) {
                if (!seg.continuesLeft) {
                  const startHandle = el("span", "prood-calendar-resize-handle prood-calendar-resize-handle-start");
                  startHandle.setAttribute("data-calendar-resize", "start");
                  startHandle.setAttribute("aria-hidden", "true");
                  bar.append(startHandle);
                }
                if (!seg.continuesRight) {
                  const endHandle = el("span", "prood-calendar-resize-handle prood-calendar-resize-handle-end");
                  endHandle.setAttribute("data-calendar-resize", "end");
                  endHandle.setAttribute("aria-hidden", "true");
                  bar.append(endHandle);
                }
              }
              attachPointerAction(bar, task, (ev) => {
                const handle =
                  ev.target instanceof Element
                    ? ev.target.closest<HTMLElement>("[data-calendar-resize]")
                    : null;
                const resizeSide = handle?.getAttribute("data-calendar-resize");
                if (resizeSide === "start" && fullSpan) {
                  return { mode: "resize-start", sourceDay: fullSpan.startDay };
                }
                if (resizeSide === "end" && fullSpan) {
                  return { mode: "resize-end", sourceDay: fullSpan.endDay };
                }
                const offset = resolveCalendarDayOffset(bar, ev.clientX, seg.colSpan);
                return { mode: "move", sourceDay: seg.segStartDay + offset };
              });
              bindTaskKeydown(bar, task, seg.segStartDay);
            } else {
              bar = linkedButton(seg.item.link, "prood-calendar-chip prood-calendar-span-bar");
              bar.dataset.calendarTask = seg.item.link.taskId;
              attachLinkedHover(bar, seg.item.link.taskId);
            }
            bar.setAttribute("data-calendar-task-day", segStartIso);
            bar.setAttribute("data-calendar-span-start", segStartIso);
            bar.setAttribute("data-calendar-span-end", segEndIso);
            bar.setAttribute("data-col-start", String(seg.colStart));
            bar.setAttribute("data-col-span", String(seg.colSpan));
            if (seg.continuesLeft) {
              bar.setAttribute("data-continues-left", "true");
              const arrowLeft = el("span", "prood-calendar-cont-arrow prood-calendar-cont-arrow-left", "‹");
              arrowLeft.setAttribute("aria-hidden", "true");
              bar.prepend(arrowLeft);
            }
            if (seg.continuesRight) {
              bar.setAttribute("data-continues-right", "true");
              const arrowRight = el("span", "prood-calendar-cont-arrow prood-calendar-cont-arrow-right", "›");
              arrowRight.setAttribute("aria-hidden", "true");
              bar.append(arrowRight);
            }
            laneEl.append(bar);
          }
          spansLayer.append(laneEl);
        }
        weekEl.append(spansLayer);
      }

      if (hasWeekOverflow) {
        const moreWrap = el("div", "prood-calendar-week-more");
        const moreBtn = el(
          "button",
          "prood-calendar-more-btn",
          weekExpanded
            ? opts.t("calendar.showLess")
            : opts.t("calendar.moreCount", { count: hiddenSpanCount }),
        );
        moreBtn.type = "button";
        moreBtn.setAttribute("data-calendar-week-more", String(weekStartDay));
        moreBtn.setAttribute("aria-expanded", String(weekExpanded));
        moreBtn.addEventListener("click", () => {
          if (!expandedOverflowWeeks.delete(weekStartDay)) {
            expandedOverflowWeeks.add(weekStartDay);
          }
          render();
        });
        moreWrap.append(moreBtn);
        weekEl.append(moreWrap);
      }

      grid.append(weekEl);
    }

    gridScroll.append(grid);
    gridWrap.append(gridScroll);

    if (unscheduled.length || undated.length) {
      const tray = el("div", "prood-calendar-unscheduled");
      tray.setAttribute("data-calendar-unscheduled", "true");
      tray.append(
        el(
          "h3",
          "prood-calendar-unscheduled-title",
          opts.t("calendar.unscheduledCount", { count: unscheduled.length + undated.length }),
        ),
      );
      const trayList = el("div", "prood-calendar-unscheduled-list");
      for (const link of undated) {
        const chip = linkedButton(link, "prood-calendar-chip");
        chip.dataset.calendarTask = link.taskId;
        trayList.append(chip);
      }
      for (const task of unscheduled) {
        const row = el("div", "prood-calendar-unscheduled-item");
        const btn = el(
          "button",
          "prood-calendar-chip",
          task.issueKey ? `${task.issueKey} ${task.title}` : task.title,
        );
        btn.type = "button";
        btn.setAttribute("data-calendar-unscheduled-task", task.id);
        attachPointerAction(btn, task, () => ({ mode: "place", sourceDay: calendarAnchorDay }));
        row.append(btn);
        if (opts.canWrite) {
          const sched = el("button", "prood-btn", opts.t("timeline.scheduleToday"));
          sched.type = "button";
          sched.setAttribute("data-calendar-schedule", task.id);
          sched.addEventListener("click", () => {
            if (activeCustomDateDef && opts.onUpdateTaskCustomField) {
              void commitCustomDateUpdate(task, activeCustomDateDef.id, todayIso);
              return;
            }
            void commitScheduleUpdate(task, todayIso, todayIso, (s, d) =>
              announceScheduleChange(task, s, d),
            );
          });
          row.append(sched);
        }
        trayList.append(row);
      }
      tray.append(trayList);
      gridWrap.append(tray);
    }

    bodyHost.append(gridWrap);
    if (savedCalendarScrollLeft !== null) {
      gridScroll.scrollLeft = savedCalendarScrollLeft;
    }
  }

  interface CapturedFocus {
    primary: string;
    fallback?: string;
  }

  function escapeAttr(val: string): string {
    return val.replace(/["\\]/g, "\\$&");
  }

  function captureFocus(): CapturedFocus | null {
    if (typeof document === "undefined") return null;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
    if (active.hasAttribute("data-timeline-unlink") && active.dataset.blocker) {
      return { primary: '[data-timeline-bar="' + escapeAttr(active.dataset.blocker) + '"]' };
    }
    const barId = active.getAttribute("data-timeline-bar");
    if (barId) {
      return { primary: `[data-timeline-bar="${escapeAttr(barId)}"]` };
    }
    const calTaskId = active.getAttribute("data-calendar-task");
    if (calTaskId) {
      const calDay = active.getAttribute("data-calendar-task-day");
      return {
        primary: calDay
          ? `[data-calendar-task="${escapeAttr(calTaskId)}"][data-calendar-task-day="${escapeAttr(calDay)}"]`
          : `[data-calendar-task="${escapeAttr(calTaskId)}"]`,
        fallback: `[data-calendar-task="${escapeAttr(calTaskId)}"]`,
      };
    }
    const attrs = [
      "data-timeline-rename",
      "data-timeline-section-more",
      "data-timeline-bar-fold",
      "data-timeline-fold",
      "data-timeline-task",
      "data-timeline-tray",
      "data-timeline-unscheduled",
      "data-timeline-section",
      "data-timeline-layout",
      "data-timeline-scale",
      "data-timeline-tool",
      "data-zoom-step",
      "data-timeline-pan",
      "data-timeline-today",
      "data-timeline-critical-toggle",
      "data-calendar-nav",
      "data-calendar-scale",
      "data-calendar-add",
      "data-calendar-week-more",
      "data-calendar-day-more",
      "data-calendar-unscheduled-task",
      "data-calendar-tool",
      "data-calendar-clear",
      "data-shortcuts-trigger",
      "data-timeline-schedule",
      "data-calendar-schedule",
    ] as const;
    for (const attr of attrs) {
      const val = active.getAttribute(attr);
      if (val !== null) {
        return { primary: `[${attr}="${escapeAttr(val)}"]` };
      }
    }
    return null;
  }

  function restoreFocus(captured: CapturedFocus | null): void {
    if (!captured || typeof document === "undefined") return;
    const target =
      root.querySelector<HTMLElement>(captured.primary) ??
      (captured.fallback ? root.querySelector<HTMLElement>(captured.fallback) : null);
    if (target && typeof target.focus === "function") {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    }
  }

  function render(): void {
    if (destroyed) return;
    deferredCalendarRender = false;
    cancelTimelineDrag?.();
    const savedFocus = captureFocus();
    toolbarEvents?.abort();
    sizeObserver?.disconnect();
    root.setAttribute("data-schedule-view", opts.mode);
    if (opts.mode === "timeline") {
      renderTimeline();
    } else {
      renderCalendar();
    }
    restoreFocus(savedFocus);
  }

  const onRefreshEvent = () => {
    if (!destroyed) {
      fetchDependencies();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:timeline-refresh", onRefreshEvent);
  }

  ensureWindowCoversTasks();
  render();
  fetchDependencies(true);

  return {
    element: root,
    update(next: ScheduleViewOptions): void {
      const projectChanged = next.project.id !== opts.project.id;
      const tzChanged = next.workspaceTimezone !== opts.workspaceTimezone;
      const mustCancelDrag = projectChanged || next.mode !== opts.mode || next.canWrite !== opts.canWrite;
      if (mustCancelDrag) {
        directActions.reset();
        setNotice("");
      }
      if (projectChanged || next.mode !== "timeline" || !next.canWrite || !next.onCreateTask) composer.close();
      if (projectChanged || next.mode !== "timeline" || !next.canWrite || !next.onShiftSchedules) {
        selectedBars.clear();
        selectionAnchor = null;
      }
      if (projectChanged || next.selectedTaskId !== opts.selectedTaskId) reveal = next.selectedTaskId ?? null;
      if (next.selectedTaskId && !reveal) {
        const selected = next.tasks.find(task => task.id === next.selectedTaskId);
        const previous = opts.tasks.find(task => task.id === next.selectedTaskId);
        if (selected && (previous?.startOn !== selected.startOn || previous?.dueOn !== selected.dueOn)) {
          reveal = next.selectedTaskId;
        }
      }
      const treeChanged = projectChanged || opts.timelinePreferenceKey !== next.timelinePreferenceKey;
      opts = next;
      if (treeChanged) {
        restoreTree();
        sort = "manual";
        trayExpanded = false;
      }
      if (tzChanged) {
        const fresh = currentTodayIso();
        calendarYear = Number(fresh.slice(0, 4));
        calendarMonth = Number(fresh.slice(5, 7));
        calendarAnchorDay = isoDateToDayNumber(fresh);
      }
      if (projectChanged) {
        projectGeneration += 1;
        expandedOverflowWeeks.clear();
        expandedOverflowDays.clear();
        lastWidth = 0;
        zoomAnchor = null;
        pendingDates.clear();
        queuedDateUpdates.clear();
        pendingCustomDates.clear();
        pendingLinks.clear();
        pendingMove = null;
        collapsedSections.clear();
        savedScrollLeft = null;
        savedCalendarScrollLeft = null;
        lastAutoNavAnchor = null;
        windowFittedForProject = false;
        userPanned = false;
        dependencies = [];
        ensureWindowCoversTasks();
        fetchDependencies(true);
      } else if (!windowFittedForProject && !userPanned && (opts.tasks.length || opts.placements?.length)) {
        ensureWindowCoversTasks();
        savedScrollLeft = null;
      }
      if (calendarDragActive && !mustCancelDrag) {
        deferredCalendarRender = true;
      } else {
        render();
      }
    },
    handleRealtimeEvent(): void {
      if (!destroyed) {
        fetchDependencies();
      }
    },
    destroy(): void {
      directActions.reset();
      composer.close();
      deferredCalendarRender = false;
      cancelTimelineDrag?.();
      toolbarEvents?.abort();
      sizeObserver?.disconnect();
      destroyed = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:timeline-refresh", onRefreshEvent);
      }
      root.replaceChildren();
    },
  };
}
