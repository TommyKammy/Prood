import type {
  ProjectDependenciesResponse,
  ProjectDto,
  TaskDependencyDto,
  TaskDto,
  TaskResponse,
} from "@prood/contracts";
import type { LocaleCode, TaskPublicId } from "@prood/domain";
import {
  computeCriticalPath,
  dayNumberToIsoDate,
  dependencyEdgeKey,
  isoDateToDayNumber,
  resolveTaskSpanDays,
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
export type TimelineZoomLevel = "day" | "week" | "month";

export interface ScheduleViewOptions {
  mode: ScheduleViewMode;
  project: ProjectDto;
  tasks: readonly TaskDto[];
  workspaceTimezone: string;
  canWrite: boolean;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onSelectTask: (taskId: TaskPublicId) => void;
  onTaskUpdated: (task: TaskDto) => void;
  onConflictReload?: () => void;
}

export interface ScheduleViewController {
  element: HTMLElement;
  update(next: ScheduleViewOptions): void;
  handleRealtimeEvent(): void;
  destroy(): void;
}

const ZOOM_PX_PER_DAY: Record<TimelineZoomLevel, number> = {
  day: 36,
  week: 18,
  month: 7,
};

const ZOOM_ORDER: readonly TimelineZoomLevel[] = ["month", "week", "day"];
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

function formatAxisLabel(
  dayNumber: number,
  locale: string,
  zoom: TimelineZoomLevel,
): string {
  const iso = dayNumberToIsoDate(dayNumber);
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = Number(iso.slice(8, 10));
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (zoom === "month") {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      timeZone: "UTC",
    }).format(utcDate);
  }
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(utcDate);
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

function resolveScheduleItemSpan(
  task: Pick<TaskDto, "taskKind" | "startOn" | "dueOn">,
): { startDay: number; endDay: number; durationDays: number } | null {
  if (task.taskKind === "milestone") {
    const milestoneIso = task.dueOn ?? task.startOn;
    if (!milestoneIso) return null;
    const anchorDay = isoDateToDayNumber(milestoneIso);
    return { startDay: anchorDay, endDay: anchorDay, durationDays: 1 };
  }
  return resolveTaskSpanDays(task);
}

export function createScheduleView(
  initialOptions: ScheduleViewOptions,
): ScheduleViewController {
  let opts = initialOptions;
  let destroyed = false;
  let zoom: TimelineZoomLevel = "day";
  let showCriticalPath = true;
  let dependencies: TaskDependencyDto[] = [];
  let depFetchSeq = 0;
  let depFetchInFlight = false;
  let depFetchTrailing = false;
  let noticeText = "";
  let savingTaskIds = new Set<TaskPublicId>();
  let savedScrollLeft: number | null = null;
  let projectGeneration = 0;
  let windowFittedForProject = false;
  let userPanned = false;

  const initTodayIso = formatDateInTimezone(
    new Date(),
    effectiveTimezone(opts.workspaceTimezone),
  );
  let windowStartDay = isoDateToDayNumber(initTodayIso) - 14;
  let windowSpanDays = 90;
  let calendarYear = Number(initTodayIso.slice(0, 4));
  let calendarMonth = Number(initTodayIso.slice(5, 7));

  const root = el("section", "prood-schedule");
  root.setAttribute("data-schedule-view", opts.mode);

  const toolbar = el("div", "prood-schedule-toolbar");
  const noticeBar = el("div", "prood-schedule-notice");
  noticeBar.setAttribute("role", "status");
  noticeBar.hidden = true;
  const bodyHost = el("div", "prood-schedule-body");
  root.append(toolbar, noticeBar, bodyHost);

  function setNotice(text: string): void {
    noticeText = text;
    noticeBar.textContent = text;
    noticeBar.hidden = !text;
  }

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
    for (const task of opts.tasks) {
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
    if (opts.tasks.length > 0) {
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

  async function commitScheduleUpdate(
    task: TaskDto,
    nextStartOn: string | null,
    nextDueOn: string | null,
  ): Promise<void> {
    if (!opts.canWrite) return;
    if (nextStartOn && nextDueOn && nextStartOn > nextDueOn) {
      setNotice(opts.t("schedule.invalidDateRange"));
      return;
    }
    if (nextStartOn === task.startOn && nextDueOn === task.dueOn) {
      return;
    }
    if (savingTaskIds.has(task.id)) return;
    const genAtStart = projectGeneration;
    const projectIdAtStart = opts.project.id;
    savingTaskIds.add(task.id);
    setNotice("");
    const result = await patchTaskSchedule(task.id, {
      startOn: nextStartOn,
      dueOn: nextDueOn,
      expectedVersion: task.version,
    });
    if (genAtStart === projectGeneration) {
      savingTaskIds.delete(task.id);
    }
    if (
      destroyed ||
      genAtStart !== projectGeneration ||
      opts.project.id !== projectIdAtStart
    ) {
      return;
    }
    if (!result.ok) {
      if (result.status === 409 && result.code === "VERSION_CONFLICT") {
        setNotice(opts.t("schedule.conflictReload"));
        opts.onConflictReload?.();
      } else if (result.messageKey === "error.invalidDateRange") {
        setNotice(opts.t("schedule.invalidDateRange"));
      } else {
        setNotice(opts.t("schedule.updateError"));
      }
      render();
      return;
    }
    opts.onTaskUpdated(result.task);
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
      return {
        startOn: curStart ? addDaysToIsoDate(curStart, deltaDays) : null,
        dueOn: curDue ? addDaysToIsoDate(curDue, deltaDays) : null,
      };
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

  function renderTimeline(): void {
    const todayIso = currentTodayIso();
    const todayDay = isoDateToDayNumber(todayIso);
    const pxPerDay = ZOOM_PX_PER_DAY[zoom];
    const totalWidth = windowSpanDays * pxPerDay;
    const tz = effectiveTimezone(opts.workspaceTimezone);

    const cp = computeCriticalPath(opts.tasks, dependencies);

    // Toolbar
    toolbar.replaceChildren();
    const leftGroup = el("div", "prood-schedule-toolbar-group");
    const zoomGroup = el("div", "prood-schedule-zoom-group");
    zoomGroup.setAttribute("role", "group");
    for (const level of ["day", "week", "month"] as const) {
      const btn = el(
        "button",
        `prood-btn prood-schedule-zoom-btn${zoom === level ? " is-active" : ""}`,
        opts.t(`timeline.zoom.${level}`),
      );
      btn.type = "button";
      btn.setAttribute("data-timeline-zoom", level);
      btn.setAttribute("aria-pressed", zoom === level ? "true" : "false");
      btn.addEventListener("click", () => {
        if (zoom === level) return;
        zoom = level;
        savedScrollLeft = null;
        render();
      });
      zoomGroup.append(btn);
    }

    const prevBtn = el("button", "prood-btn", opts.t("timeline.panPrev"));
    prevBtn.type = "button";
    prevBtn.setAttribute("data-timeline-pan", "prev");
    prevBtn.addEventListener("click", () => {
      const step = zoom === "month" ? 30 : zoom === "week" ? 14 : 7;
      userPanned = true;
      windowStartDay -= step;
      render();
    });

    const todayBtn = el("button", "prood-btn", opts.t("schedule.today"));
    todayBtn.type = "button";
    todayBtn.setAttribute("data-timeline-today", "true");
    todayBtn.addEventListener("click", () => {
      userPanned = true;
      windowStartDay = todayDay - 14;
      savedScrollLeft = Math.max(0, (todayDay - windowStartDay) * pxPerDay - 100);
      render();
    });

    const nextBtn = el("button", "prood-btn", opts.t("timeline.panNext"));
    nextBtn.type = "button";
    nextBtn.setAttribute("data-timeline-pan", "next");
    nextBtn.addEventListener("click", () => {
      const step = zoom === "month" ? 30 : zoom === "week" ? 14 : 7;
      userPanned = true;
      windowStartDay += step;
      render();
    });

    const cpBtn = el(
      "button",
      `prood-btn${showCriticalPath ? " is-active" : ""}`,
      cp.totalDurationDays > 0
        ? opts.t("timeline.criticalPathDays", { days: cp.totalDurationDays })
        : opts.t("timeline.criticalPath"),
    );
    cpBtn.type = "button";
    cpBtn.setAttribute("data-timeline-critical-toggle", "true");
    cpBtn.setAttribute("aria-pressed", showCriticalPath ? "true" : "false");
    cpBtn.addEventListener("click", () => {
      showCriticalPath = !showCriticalPath;
      render();
    });

    leftGroup.append(zoomGroup, prevBtn, todayBtn, nextBtn, cpBtn);

    const tzBadge = el("span", "prood-count prood-schedule-tz", `${tz} · ${todayIso}`);
    tzBadge.setAttribute("data-schedule-timezone", tz);
    tzBadge.setAttribute("data-schedule-today", todayIso);
    toolbar.append(leftGroup, tzBadge);

    // Body
    bodyHost.replaceChildren();
    if (opts.tasks.length === 0) {
      bodyHost.append(el("div", "prood-empty", opts.t("schedule.emptyTasks")));
      return;
    }

    const split = el("div", "prood-timeline-split");
    const rail = el("div", "prood-timeline-rail");
    const railHead = el("div", "prood-timeline-rail-head", opts.t("timeline.taskColumn"));
    rail.append(railHead);

    const scroller = el("div", "prood-timeline-scroller");
    scroller.setAttribute("data-timeline-scroller", "true");
    const canvas = el("div", "prood-timeline-canvas");
    canvas.style.width = `${totalWidth}px`;

    // Date axis header
    const axis = el("div", "prood-timeline-axis");
    axis.setAttribute("data-timeline-axis", "true");
    const tickStep = zoom === "month" ? 14 : zoom === "week" ? 7 : 1;
    for (let offset = 0; offset < windowSpanDays; offset += tickStep) {
      const dayNum = windowStartDay + offset;
      const tick = el(
        "div",
        `prood-timeline-tick${dayNum === todayDay ? " is-today" : ""}`,
        formatAxisLabel(dayNum, opts.locale, zoom),
      );
      tick.style.left = `${offset * pxPerDay}px`;
      tick.style.width = `${tickStep * pxPerDay}px`;
      tick.setAttribute("data-timeline-day", dayNumberToIsoDate(dayNum));
      axis.append(tick);
    }

    const lanes = el("div", "prood-timeline-lanes");
    lanes.style.height = `${opts.tasks.length * ROW_HEIGHT}px`;

    // Today marker line
    if (todayDay >= windowStartDay && todayDay < windowStartDay + windowSpanDays) {
      const todayLine = el("div", "prood-timeline-today-line");
      todayLine.setAttribute("data-timeline-today-line", todayIso);
      todayLine.style.left = `${(todayDay - windowStartDay) * pxPerDay}px`;
      lanes.append(todayLine);
    }

    // Track bar geometry for O(1) SVG dependency rendering without DOM reflow
    const barGeometry = new Map<
      TaskPublicId,
      { left: number; right: number; centerY: number }
    >();

    opts.tasks.forEach((task, index) => {
      const isMilestone = task.taskKind === "milestone";
      const isCritical = showCriticalPath && cp.criticalTaskIds.has(task.id);
      const railRow = el(
        "div",
        `prood-timeline-rail-row${isCritical ? " is-critical" : ""}${isMilestone ? " is-milestone" : ""}`,
      );
      railRow.setAttribute("data-timeline-row", task.id);
      railRow.setAttribute("data-task-kind", task.taskKind);
      const railBtn = el("button", "prood-timeline-rail-btn");
      railBtn.type = "button";
      const baseLabel = task.issueKey ? `${task.issueKey} ${task.title}` : task.title;
      const label = isMilestone ? `◆ ${baseLabel}` : baseLabel;
      railBtn.textContent = label;
      railBtn.title = label;
      railBtn.addEventListener("click", () => opts.onSelectTask(task.id));
      railRow.append(railBtn);
      rail.append(railRow);

      const laneRow = el("div", "prood-timeline-lane-row");
      laneRow.style.top = `${index * ROW_HEIGHT}px`;
      laneRow.style.height = `${ROW_HEIGHT}px`;

      const span = resolveScheduleItemSpan(task);
      const milestoneIso = isMilestone ? (task.dueOn ?? task.startOn) : null;
      if (span) {
        const barLeft = (span.startDay - windowStartDay) * pxPerDay;
        const barWidth = isMilestone
          ? Math.max(pxPerDay, 24)
          : Math.max(span.durationDays * pxPerDay, 18);
        const centerY = index * ROW_HEIGHT + ROW_HEIGHT / 2;
        barGeometry.set(task.id, {
          left: barLeft,
          right: barLeft + barWidth,
          centerY,
        });

        const bar = el(
          "div",
          `prood-timeline-bar${isMilestone ? " is-milestone" : ""}${isCritical ? " is-critical" : ""}${task.completedAt ? " is-completed" : ""}`,
        );
        bar.id = `prood-tl-bar-${task.id}`;
        bar.setAttribute("data-timeline-bar", task.id);
        bar.setAttribute("data-task-kind", task.taskKind);
        bar.setAttribute("data-progress", String(task.progress));
        bar.setAttribute("data-start-on", task.startOn ?? "");
        bar.setAttribute("data-due-on", task.dueOn ?? "");
        bar.setAttribute("data-critical", isCritical ? "true" : "false");
        bar.setAttribute("tabindex", "0");
        bar.setAttribute("role", "button");
        bar.setAttribute(
          "aria-label",
          isMilestone
            ? `${label} (${milestoneIso})`
            : `${label} (${task.startOn ?? task.dueOn} - ${task.dueOn ?? task.startOn})`,
        );
        bar.style.left = `${barLeft}px`;
        bar.style.width = `${barWidth}px`;

        if (!isMilestone && task.progress > 0) {
          const fill = el("div", "prood-timeline-bar-progress");
          fill.style.width = `${Math.min(100, Math.max(0, task.progress))}%`;
          bar.append(fill);
        }
        if (isMilestone) {
          bar.append(el("span", "prood-timeline-milestone-diamond"));
        }
        const textSpan = el("span", "prood-timeline-bar-label", label);
        bar.append(textSpan);

        if (opts.canWrite) {
          if (!isMilestone) {
            const leftHandle = el("span", "prood-timeline-handle prood-timeline-handle-start");
            leftHandle.setAttribute("data-timeline-resize", "start");
            const rightHandle = el("span", "prood-timeline-handle prood-timeline-handle-end");
            rightHandle.setAttribute("data-timeline-resize", "end");
            bar.append(leftHandle, rightHandle);
          }

          let dragMode: "move" | "start" | "end" | null = null;
          let dragStartX = 0;
          let draggedDeltaDays = 0;
          let moved = false;

          bar.addEventListener("pointerdown", (ev: PointerEvent) => {
            if (ev.button !== 0) return;
            const target = ev.target as HTMLElement | null;
            const resizeAttr = isMilestone ? null : target?.getAttribute("data-timeline-resize");
            dragMode =
              resizeAttr === "start"
                ? "start"
                : resizeAttr === "end"
                  ? "end"
                  : "move";
            dragStartX = ev.clientX;
            draggedDeltaDays = 0;
            moved = false;
            bar.classList.add("is-dragging");
            if (typeof bar.setPointerCapture === "function") {
              try {
                bar.setPointerCapture(ev.pointerId);
              } catch {
                // Synthetic pointer events in tests may not have an active pointer
              }
            }
            ev.stopPropagation();
          });

          bar.addEventListener("pointermove", (ev: PointerEvent) => {
            if (!dragMode) return;
            const dx = ev.clientX - dragStartX;
            if (Math.abs(dx) >= 3) moved = true;
            const deltaDays = Math.round(dx / pxPerDay);
            draggedDeltaDays = deltaDays;
            if (dragMode === "move") {
              bar.style.transform = `translateX(${deltaDays * pxPerDay}px)`;
            } else if (dragMode === "end") {
              const nextDays = Math.max(1, span.durationDays + deltaDays);
              bar.style.width = `${Math.max(nextDays * pxPerDay, 18)}px`;
            } else if (dragMode === "start") {
              const clampedDelta = Math.min(deltaDays, span.durationDays - 1);
              bar.style.transform = `translateX(${clampedDelta * pxPerDay}px)`;
              const nextDays = Math.max(1, span.durationDays - clampedDelta);
              bar.style.width = `${Math.max(nextDays * pxPerDay, 18)}px`;
            }
          });

          const finishDrag = (ev: PointerEvent, cancel = false) => {
            if (!dragMode) return;
            const mode = dragMode;
            const delta = draggedDeltaDays;
            const didMove = moved;
            dragMode = null;
            bar.classList.remove("is-dragging");
            bar.style.transform = "";
            if (typeof bar.releasePointerCapture === "function") {
              try {
                bar.releasePointerCapture(ev.pointerId);
              } catch {
                // Ignore if capture was not set
              }
            }
            if (cancel || !didMove || delta === 0) {
              bar.style.width = `${barWidth}px`;
              if (!cancel && !didMove) {
                opts.onSelectTask(task.id);
              }
              return;
            }
            const shifted = shiftTaskDates(task, delta, mode);
            if (!shifted) {
              bar.style.width = `${barWidth}px`;
              setNotice(opts.t("schedule.invalidDateRange"));
              return;
            }
            void commitScheduleUpdate(task, shifted.startOn, shifted.dueOn);
          };

          bar.addEventListener("pointerup", (ev) => finishDrag(ev, false));
          bar.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
        } else {
          bar.addEventListener("click", () => opts.onSelectTask(task.id));
        }

        // IME-safe keyboard schedule manipulation
        bar.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (isImeComposingKey(ev)) return;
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
          if (ev.key === "+" || ev.key === "=") {
            ev.preventDefault();
            const idx = ZOOM_ORDER.indexOf(zoom);
            if (idx < ZOOM_ORDER.length - 1) {
              zoom = ZOOM_ORDER[idx + 1]!;
              render();
            }
            return;
          }
          if (ev.key === "-") {
            ev.preventDefault();
            const idx = ZOOM_ORDER.indexOf(zoom);
            if (idx > 0) {
              zoom = ZOOM_ORDER[idx - 1]!;
              render();
            }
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
            const shifted = shiftTaskDates(task, delta, mode);
            if (!shifted) {
              setNotice(opts.t("schedule.invalidDateRange"));
              return;
            }
            void commitScheduleUpdate(task, shifted.startOn, shifted.dueOn);
          }
        });

        laneRow.append(bar);
      } else if (opts.canWrite) {
        const schedBtn = el(
          "button",
          "prood-timeline-unscheduled-btn",
          opts.t("timeline.scheduleToday"),
        );
        schedBtn.type = "button";
        schedBtn.setAttribute("data-timeline-schedule", task.id);
        schedBtn.style.left = `${Math.max(0, (todayDay - windowStartDay) * pxPerDay)}px`;
        schedBtn.addEventListener("click", () => {
          void commitScheduleUpdate(task, todayIso, todayIso);
        });
        laneRow.append(schedBtn);
      }

      lanes.append(laneRow);
    });

    // SVG Dependency Connectors Overlay
    const svg = svgEl("svg", {
      class: "prood-timeline-deps",
      width: String(totalWidth),
      height: String(opts.tasks.length * ROW_HEIGHT),
      viewBox: `0 0 ${totalWidth} ${opts.tasks.length * ROW_HEIGHT}`,
      "aria-hidden": "true",
    });
    const defs = svgEl("defs");
    for (const [id, cls] of [
      ["prood-dep-arrow", "prood-timeline-dep-marker"],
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

    for (const dep of dependencies) {
      const from = barGeometry.get(dep.blockerTaskId);
      const to = barGeometry.get(dep.blockedTaskId);
      if (!from || !to) continue;
      const key = dependencyEdgeKey(dep.blockerTaskId, dep.blockedTaskId);
      const isCrit = showCriticalPath && cp.criticalEdgeKeys.has(key);
      const isViolated = cp.violatedEdgeKeys.has(key);
      const x1 = from.right;
      const y1 = from.centerY;
      const x2 = to.left;
      const y2 = to.centerY;
      let d: string;
      if (x2 >= x1 + 12) {
        const midX = Math.round((x1 + x2) / 2);
        d = `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`;
      } else {
        const jogY = y1 < y2 ? y1 + ROW_HEIGHT / 2 : y1 - ROW_HEIGHT / 2;
        d = `M ${x1} ${y1} L ${x1 + 10} ${y1} L ${x1 + 10} ${jogY} L ${x2 - 10} ${jogY} L ${x2 - 10} ${y2} L ${x2} ${y2}`;
      }
      const markerId = isViolated
        ? "prood-dep-arrow-violated"
        : isCrit
          ? "prood-dep-arrow-critical"
          : "prood-dep-arrow";
      const pathEl = svgEl("path", {
        d,
        class: `prood-timeline-dep-path${isCrit ? " is-critical" : ""}${isViolated ? " is-violated" : ""}`,
        "marker-end": `url(#${markerId})`,
        "data-timeline-dep": dep.id,
        "data-critical": isCrit ? "true" : "false",
        "data-violated": isViolated ? "true" : "false",
      });
      svg.append(pathEl);
    }
    lanes.append(svg);

    // Drag-to-pan on empty timeline background
    let panActive = false;
    let panStartX = 0;
    let panStartScroll = 0;
    scroller.addEventListener("pointerdown", (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      const target = ev.target as HTMLElement | null;
      if (target?.closest("[data-timeline-bar], button")) return;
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
    split.append(rail, scroller);
    bodyHost.append(split);

    const targetScrollLeft =
      savedScrollLeft !== null
        ? savedScrollLeft
        : Math.max(0, (todayDay - windowStartDay) * pxPerDay - 100);
    const applyScroll = () => {
      if (destroyed || !scroller.isConnected) return;
      scroller.scrollLeft = targetScrollLeft;
      if (scroller.clientWidth > 0) {
        savedScrollLeft = scroller.scrollLeft;
      }
    };
    if (scroller.isConnected && scroller.clientWidth > 0) {
      applyScroll();
    } else if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(applyScroll);
    }
    scroller.addEventListener(
      "scroll",
      () => {
        if (scroller.isConnected && scroller.clientWidth > 0) {
          savedScrollLeft = scroller.scrollLeft;
        }
      },
      { passive: true },
    );
  }

  function renderCalendar(): void {
    const todayIso = currentTodayIso();
    const tz = effectiveTimezone(opts.workspaceTimezone);
    const monthStr = `${String(calendarYear).padStart(4, "0")}-${String(calendarMonth).padStart(2, "0")}`;

    toolbar.replaceChildren();
    const navGroup = el("div", "prood-schedule-toolbar-group");
    const prevBtn = el("button", "prood-btn", opts.t("calendar.prevMonth"));
    prevBtn.type = "button";
    prevBtn.setAttribute("data-calendar-nav", "prev");
    prevBtn.addEventListener("click", () => {
      if (calendarMonth === 1) {
        calendarYear -= 1;
        calendarMonth = 12;
      } else {
        calendarMonth -= 1;
      }
      render();
    });

    const heading = el(
      "strong",
      "prood-calendar-heading",
      formatMonthHeading(calendarYear, calendarMonth, opts.locale),
    );
    heading.setAttribute("data-calendar-month", monthStr);

    const todayBtn = el("button", "prood-btn", opts.t("schedule.today"));
    todayBtn.type = "button";
    todayBtn.setAttribute("data-calendar-nav", "today");
    todayBtn.addEventListener("click", () => {
      const fresh = currentTodayIso();
      calendarYear = Number(fresh.slice(0, 4));
      calendarMonth = Number(fresh.slice(5, 7));
      render();
    });

    const nextBtn = el("button", "prood-btn", opts.t("calendar.nextMonth"));
    nextBtn.type = "button";
    nextBtn.setAttribute("data-calendar-nav", "next");
    nextBtn.addEventListener("click", () => {
      if (calendarMonth === 12) {
        calendarYear += 1;
        calendarMonth = 1;
      } else {
        calendarMonth += 1;
      }
      render();
    });

    navGroup.append(prevBtn, heading, todayBtn, nextBtn);

    const tzBadge = el("span", "prood-count prood-schedule-tz", `${tz} · ${todayIso}`);
    tzBadge.setAttribute("data-schedule-timezone", tz);
    tzBadge.setAttribute("data-schedule-today", todayIso);
    toolbar.append(navGroup, tzBadge);

    bodyHost.replaceChildren();
    const gridWrap = el("div", "prood-calendar-wrap");
    const grid = el("div", "prood-calendar-grid");
    grid.setAttribute("role", "grid");

    for (const wd of formatWeekdayLabels(opts.locale)) {
      grid.append(el("div", "prood-calendar-weekday", wd));
    }

    const firstWeekday = weekdayOfCivilDate(calendarYear, calendarMonth, 1);
    const firstOfMonthDay = isoDateToDayNumber(`${monthStr}-01`);
    const gridStartDay = firstOfMonthDay - firstWeekday;
    const totalDaysInMonth = daysInCivilMonth(calendarYear, calendarMonth);
    const totalCells = firstWeekday + totalDaysInMonth > 35 ? 42 : 35;

    // Index scheduled tasks by day within the visible grid
    const tasksByDay = new Map<number, TaskDto[]>();
    const unscheduled: TaskDto[] = [];
    for (const task of opts.tasks) {
      const span = resolveScheduleItemSpan(task);
      if (!span) {
        unscheduled.push(task);
        continue;
      }
      const clampedStart = Math.max(span.startDay, gridStartDay);
      const clampedEnd = Math.min(span.endDay, gridStartDay + totalCells - 1);
      for (let d = clampedStart; d <= clampedEnd; d += 1) {
        let bucket = tasksByDay.get(d);
        if (!bucket) {
          bucket = [];
          tasksByDay.set(d, bucket);
        }
        bucket.push(task);
      }
    }

    let draggedTaskId: TaskPublicId | null = null;
    let draggedSourceDay: number | null = null;

    for (let i = 0; i < totalCells; i += 1) {
      const dayNum = gridStartDay + i;
      const iso = dayNumberToIsoDate(dayNum);
      const inCurrentMonth = iso.startsWith(monthStr);
      const isToday = iso === todayIso;
      const cell = el(
        "div",
        `prood-calendar-day${inCurrentMonth ? "" : " is-outside"}${isToday ? " is-today" : ""}`,
      );
      cell.setAttribute("data-calendar-day", iso);
      if (isToday) cell.setAttribute("data-is-today", "true");

      const dayNumEl = el("div", "prood-calendar-day-num", String(Number(iso.slice(8, 10))));
      cell.append(dayNumEl);

      if (opts.canWrite) {
        cell.addEventListener("dragover", (ev) => {
          ev.preventDefault();
          cell.classList.add("is-drop-target");
        });
        cell.addEventListener("dragleave", () => {
          cell.classList.remove("is-drop-target");
        });
        cell.addEventListener("drop", (ev) => {
          ev.preventDefault();
          cell.classList.remove("is-drop-target");
          const droppedId =
            (ev.dataTransfer?.getData("text/plain") as TaskPublicId | "") ||
            draggedTaskId;
          const rawDay = ev.dataTransfer?.getData("application/x-prood-calendar-day");
          const parsedDay = rawDay ? Number(rawDay) : NaN;
          const sourceDay =
            draggedSourceDay !== null
              ? draggedSourceDay
              : Number.isFinite(parsedDay)
                ? parsedDay
                : null;
          draggedTaskId = null;
          draggedSourceDay = null;
          if (!droppedId) return;
          const task = opts.tasks.find((item) => item.id === droppedId);
          if (!task) return;
          const span = resolveScheduleItemSpan(task);
          if (!span) {
            void commitScheduleUpdate(task, iso, iso);
            return;
          }
          const delta = dayNum - (sourceDay ?? span.startDay);
          if (delta === 0) return;
          const shifted = shiftTaskDates(task, delta, "move");
          if (shifted) {
            void commitScheduleUpdate(task, shifted.startOn, shifted.dueOn);
          }
        });
      }

      const dayTasks = tasksByDay.get(dayNum) ?? [];
      const list = el("div", "prood-calendar-day-tasks");
      for (const task of dayTasks) {
        const isMilestone = task.taskKind === "milestone";
        const baseLabel = task.issueKey ? `${task.issueKey} ${task.title}` : task.title;
        const chip = el(
          "button",
          `prood-calendar-chip${isMilestone ? " is-milestone" : ""}${task.completedAt ? " is-completed" : ""}`,
          isMilestone ? `◆ ${baseLabel}` : baseLabel,
        );
        chip.type = "button";
        chip.setAttribute("data-calendar-task", task.id);
        chip.setAttribute("data-task-kind", task.taskKind);
        chip.setAttribute("data-calendar-task-day", iso);
        if (opts.canWrite) {
          chip.draggable = true;
          chip.addEventListener("dragstart", (ev) => {
            draggedTaskId = task.id;
            draggedSourceDay = dayNum;
            ev.dataTransfer?.setData("text/plain", task.id);
            ev.dataTransfer?.setData("application/x-prood-calendar-day", String(dayNum));
          });
        }
        chip.addEventListener("click", () => opts.onSelectTask(task.id));
        chip.addEventListener("keydown", (ev: KeyboardEvent) => {
          if (isImeComposingKey(ev)) return;
          if (!opts.canWrite) return;
          if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
            ev.preventDefault();
            const delta = ev.key === "ArrowRight" ? 1 : -1;
            const shifted = shiftTaskDates(task, delta, "move");
            if (shifted) {
              void commitScheduleUpdate(task, shifted.startOn, shifted.dueOn);
            }
          }
        });
        list.append(chip);
      }
      cell.append(list);
      grid.append(cell);
    }

    gridWrap.append(grid);

    if (unscheduled.length > 0) {
      const tray = el("div", "prood-calendar-unscheduled");
      tray.setAttribute("data-calendar-unscheduled", "true");
      tray.append(
        el(
          "h3",
          "prood-calendar-unscheduled-title",
          opts.t("calendar.unscheduledCount", { count: unscheduled.length }),
        ),
      );
      const trayList = el("div", "prood-calendar-unscheduled-list");
      for (const task of unscheduled) {
        const row = el("div", "prood-calendar-unscheduled-item");
        const btn = el(
          "button",
          "prood-calendar-chip",
          task.issueKey ? `${task.issueKey} ${task.title}` : task.title,
        );
        btn.type = "button";
        btn.addEventListener("click", () => opts.onSelectTask(task.id));
        row.append(btn);
        if (opts.canWrite) {
          const sched = el("button", "prood-btn", opts.t("timeline.scheduleToday"));
          sched.type = "button";
          sched.setAttribute("data-calendar-schedule", task.id);
          sched.addEventListener("click", () => {
            void commitScheduleUpdate(task, todayIso, todayIso);
          });
          row.append(sched);
        }
        trayList.append(row);
      }
      tray.append(trayList);
      gridWrap.append(tray);
    }

    bodyHost.append(gridWrap);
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
      "data-timeline-zoom",
      "data-timeline-pan",
      "data-timeline-today",
      "data-timeline-critical-toggle",
      "data-calendar-nav",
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
    const savedFocus = captureFocus();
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
      opts = next;
      if (tzChanged) {
        const fresh = currentTodayIso();
        calendarYear = Number(fresh.slice(0, 4));
        calendarMonth = Number(fresh.slice(5, 7));
      }
      if (projectChanged) {
        projectGeneration += 1;
        savingTaskIds.clear();
        savedScrollLeft = null;
        windowFittedForProject = false;
        userPanned = false;
        dependencies = [];
        ensureWindowCoversTasks();
        fetchDependencies(true);
      } else if (!windowFittedForProject && !userPanned && opts.tasks.length > 0) {
        ensureWindowCoversTasks();
        savedScrollLeft = null;
      }
      render();
    },
    handleRealtimeEvent(): void {
      if (!destroyed) {
        fetchDependencies();
      }
    },
    destroy(): void {
      destroyed = true;
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:timeline-refresh", onRefreshEvent);
      }
      root.replaceChildren();
    },
  };
}
