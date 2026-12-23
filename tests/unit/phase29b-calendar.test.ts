// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomFieldDefinitionDto, ProjectDto, TaskDto } from "@prood/contracts";
import {
  addDaysToIsoDate,
  type CustomFieldId,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createScheduleView } from "../../packages/features/timeline/browser/index.js";

const WS = "wks_01J00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01J00000000000000000000001" as ProjectId;
const STS_TODO = "sts_01J00000000000000000000001" as StatusId;
const USR = "usr_01J00000000000000000000001" as UserId;
const CF_DATE = "cfd_01J00000000000000000000001" as CustomFieldId;

function makeProject(): ProjectDto {
  return {
    id: PRJ,
    workspaceId: WS,
    name: "Calendar P29B",
    description: "",
    kind: "standard",
    visibility: "workspace",
    myRole: "admin",
    color: "blue",
    icon: null,
    projectStatus: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    devSettings: null,
    statuses: [{ id: STS_TODO, name: "To Do", category: "todo", position: 0 }],
  } as unknown as ProjectDto;
}

function makeTask(idNum: number, partial: Partial<TaskDto> & { title: string }): TaskDto {
  const id = `tsk_01J00000000000000000000${String(idNum).padStart(3, "0")}` as TaskPublicId;
  return {
    id,
    workspaceId: WS,
    projectId: PRJ,
    effectiveProjectId: PRJ,
    sectionId: null,
    parentTaskId: null,
    issueKey: null,
    description: "",
    statusId: STS_TODO,
    assigneeId: null,
    assigneeDisplayName: null,
    createdBy: USR,
    taskKind: "task",
    startOn: null,
    dueOn: null,
    completedAt: null,
    progress: 0,
    sortOrder: "a0",
    position: 0,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    ...partial,
  } as unknown as TaskDto;
}

function makeDateField(): CustomFieldDefinitionDto {
  return {
    id: CF_DATE,
    workspaceId: WS,
    projectId: PRJ,
    name: "Launch Date",
    fieldType: "date",
    options: [],
    position: 0,
    deletedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  } as unknown as CustomFieldDefinitionDto;
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  init: Partial<PointerEventInit> & { clientX?: number; clientY?: number },
) {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
    clientX: 0,
    clientY: 0,
    ...init,
  });
  target.dispatchEvent(ev);
  return ev;
}

function stubElementFromPoint(hitRef: { el: Element | null }) {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    writable: true,
    value: () => hitRef.el,
  });
}

describe("Phase 29 PR-B: Calendar week view & Pointer/keyboard unification", () => {
  const origElementFromPoint = Object.getOwnPropertyDescriptor(document, "elementFromPoint");

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => {
        store.clear();
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() {
        return store.size;
      },
    } satisfies Storage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (origElementFromPoint) {
      Object.defineProperty(document, "elementFromPoint", origElementFromPoint);
    } else {
      delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    }
    document.body.replaceChildren();
  });

  it("toggles Month/Week scale, preserves anchor week, shows year, persists preference, and drops invalid ARIA grid roles", () => {
    const prefKey = "prood:timeline:u1:p1";
    const today = new Date().toISOString().slice(0, 10);
    const cal = createScheduleView({
      mode: "calendar",
      project: makeProject(),
      tasks: [makeTask(1, { title: "Today Task", startOn: today, dueOn: today })],
      workspaceTimezone: "UTC",
      timelinePreferenceKey: prefKey,
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
    });
    document.body.append(cal.element);

    // M9: invalid grid/gridcell roles removed
    expect(cal.element.querySelectorAll('[role="grid"], [role="gridcell"], [role="row"], [role="columnheader"]')).toHaveLength(0);
    expect(cal.element.querySelector('[role="region"]')).not.toBeNull();
    expect(cal.element.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    expect(cal.element.querySelectorAll("[style]")).toHaveLength(0);
    expect(cal.element.querySelector("[data-calendar-scale='month']")?.getAttribute("aria-pressed")).toBe("true");
    expect(cal.element.querySelectorAll("[data-calendar-week]").length).toBeGreaterThanOrEqual(5);

    // Switch to Week view & verify 4-digit year in heading (L2)
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="week"]')!.click();
    expect(localStorage.getItem(`${prefKey}:calendar-scale`)).toBe("week");
    expect(cal.element.querySelectorAll("[data-calendar-week]")).toHaveLength(1);
    expect(cal.element.querySelectorAll("[data-calendar-day]")).toHaveLength(7);
    expect(cal.element.querySelector(".prood-calendar-heading")!.textContent).toMatch(/\b20\d{2}\b/);
    expect(cal.element.querySelectorAll("[style]")).toHaveLength(0);

    const range1 = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-nav="next"]')!.click();
    const range2 = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    expect(range2.split("/")[0]).toBe(addDaysToIsoDate(range1.split("/")[0]!, 7));

    // L1: Week -> Month -> Week preserves the same week when still in displayed month
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="month"]')!.click();
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="week"]')!.click();
    expect(cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")).toBe(range2);

    cal.destroy();

    // Re-mounting restores saved week scale
    const cal2 = createScheduleView({
      mode: "calendar",
      project: makeProject(),
      tasks: [],
      workspaceTimezone: "UTC",
      timelinePreferenceKey: prefKey,
      canWrite: false,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
    });
    expect(cal2.element.querySelectorAll("[data-calendar-week]")).toHaveLength(1);
    cal2.destroy();
  });

  it("uses elementFromPoint from source, blocks touch/outside drops, suppresses Escape click, defers update during drag, and reports invalid resize (H1, M4, M5, M6, L6, T1)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthPrefix = today.slice(0, 7);
    const multiStart = `${monthPrefix}-10`;
    const multiEnd = `${monthPrefix}-12`;
    const singleDay = `${monthPrefix}-15`;
    const dropDay = `${monthPrefix}-17`;

    const hitRef: { el: Element | null } = { el: null };
    stubElementFromPoint(hitRef);

    const patched: Array<{ url: string; body: Record<string, unknown> }> = [];
    const selected: string[] = [];
    let taskList = [
      makeTask(1, { title: "Single", startOn: singleDay, dueOn: singleDay }),
      makeTask(2, { title: "Span", startOn: multiStart, dueOn: multiEnd }),
      makeTask(3, { title: "NoDate" }),
    ];

    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        patched.push({ url, body });
        const matched = taskList.find((t) => url.includes(t.id)) ?? taskList[0]!;
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            task: { ...matched, startOn: body.startOn, dueOn: body.dueOn, version: matched.version + 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ contractVersion: 1, dependencies: [] }), { status: 200 });
    });

    const baseOpts = {
      mode: "calendar" as const,
      project: makeProject(),
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en" as const,
      t: (k: string) => k,
      onSelectTask: (id: string) => {
        selected.push(id);
      },
      onTaskUpdated: (updated: TaskDto) => {
        taskList = taskList.map((t) => (t.id === updated.id ? updated : t));
        cal.update({ ...baseOpts, tasks: taskList });
      },
    };
    const cal = createScheduleView({ ...baseOpts, tasks: taskList });
    document.body.append(cal.element);

    const singleTask = taskList[0]!;
    const multiTask = taskList[1]!;
    const unschedTask = taskList[2]!;
    const dropCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${dropDay}"]`)!;
    let chip = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${singleTask.id}"]`)!;

    // H1: Touch pointer drag is ignored -> 0 PATCH calls
    hitRef.el = dropCell;
    dispatchPointer(chip, "pointerdown", { pointerType: "touch", clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointermove", { pointerType: "touch", clientX: 80, clientY: 10 });
    dispatchPointer(chip, "pointerup", { pointerType: "touch", clientX: 80, clientY: 10 });
    expect(patched).toHaveLength(0);

    // M4: Dropping outside the grid (elementFromPoint -> document.body) -> 0 PATCH calls
    hitRef.el = document.body;
    dispatchPointer(chip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointermove", { clientX: 80, clientY: 10 });
    dispatchPointer(chip, "pointerup", { clientX: 80, clientY: 10 });
    expect(patched).toHaveLength(0);

    // M5: Escape cancels active drag -> 0 PATCH calls, suppresses trailing click, next click works
    hitRef.el = dropCell;
    dispatchPointer(chip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointermove", { clientX: 60, clientY: 10 });
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    dispatchPointer(chip, "pointerup", { clientX: 60, clientY: 10 });
    chip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(patched).toHaveLength(0);
    expect(selected).toHaveLength(0);

    // Subsequent fresh tap opens task
    dispatchPointer(chip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointerup", { clientX: 10, clientY: 10 });
    chip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    expect(selected).toEqual([singleTask.id]);

    // T1 + M6 + Codex P2: Single-day chip pointer move uses latest task version after deferred update() mid-drag
    hitRef.el = dropCell;
    dispatchPointer(chip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointermove", { clientX: 80, clientY: 10 });
    // Live update mid-drag bumps version 1 -> 5 and must NOT cancel the drag
    taskList = taskList.map((t) => (t.id === singleTask.id ? { ...t, version: 5 } : t));
    cal.update({ ...baseOpts, tasks: [...taskList] });
    dispatchPointer(chip, "pointerup", { clientX: 80, clientY: 10 });
    await vi.waitFor(() => expect(patched).toHaveLength(1));
    expect(patched[0]!.url).toContain(singleTask.id);
    expect(patched[0]!.body).toMatchObject({ startOn: dropDay, dueOn: dropDay, expectedVersion: 5 });

    // L6: Invalid resize-end (before startOn) shows invalidDateRange notice and sends 0 PATCHes
    const beforeStartCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${monthPrefix}-08"]`)!;
    const endHandle = cal.element.querySelector<HTMLElement>(
      `[data-calendar-task="${multiTask.id}"] [data-calendar-resize="end"]`,
    )!;
    hitRef.el = beforeStartCell;
    dispatchPointer(endHandle, "pointerdown", { clientX: 100, clientY: 10 });
    dispatchPointer(endHandle, "pointermove", { clientX: 40, clientY: 10 });
    dispatchPointer(endHandle, "pointerup", { clientX: 40, clientY: 10 });
    expect(patched).toHaveLength(1);
    expect(cal.element.querySelector(".prood-schedule-notice")!.textContent).toBe("schedule.invalidDateRange");

    // Valid resize-end handle -> +2 days (re-query live DOM after move re-render)
    const resizeTargetDay = `${monthPrefix}-14`;
    const resizeCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${resizeTargetDay}"]`)!;
    const liveEndHandle = cal.element.querySelector<HTMLElement>(
      `[data-calendar-task="${multiTask.id}"] [data-calendar-resize="end"]`,
    )!;
    hitRef.el = resizeCell;
    dispatchPointer(liveEndHandle, "pointerdown", { clientX: 100, clientY: 10 });
    dispatchPointer(liveEndHandle, "pointermove", { clientX: 180, clientY: 10 });
    dispatchPointer(liveEndHandle, "pointerup", { clientX: 180, clientY: 10 });
    await vi.waitFor(() => expect(patched).toHaveLength(2));
    expect(patched[1]!.url).toContain(multiTask.id);
    expect(patched[1]!.body).toMatchObject({ startOn: multiStart, dueOn: resizeTargetDay });

    // Unscheduled tray task pointer drag-place onto dropDay (re-query live DOM after resize re-render)
    const liveDropCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${dropDay}"]`)!;
    const trayBtn = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-unscheduled-task="${unschedTask.id}"]`)!;
    hitRef.el = liveDropCell;
    dispatchPointer(trayBtn, "pointerdown", { clientX: 10, clientY: 300 });
    dispatchPointer(trayBtn, "pointermove", { clientX: 80, clientY: 100 });
    dispatchPointer(trayBtn, "pointerup", { clientX: 80, clientY: 100 });
    await vi.waitFor(() => expect(patched).toHaveLength(3));
    expect(patched[2]!.url).toContain(unschedTask.id);
    expect(patched[2]!.body).toMatchObject({ startOn: dropDay, dueOn: dropDay });

    // Verify chip rendered at dropDay
    chip = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-day="${dropDay}"] [data-calendar-task="${singleTask.id}"]`)!;
    expect(chip).not.toBeNull();

    cal.destroy();
  });

  it("handles optimistic queued rapid keys, announces only on success, rolls back 409/500, follows focus off-grid, and toggles overflow Show less (H2, M1, M2, M7, M8, M10, L7)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthPrefix = today.slice(0, 7);
    const resolvers: Array<(res: Response) => void> = [];
    const patched: Array<Record<string, unknown>> = [];

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        patched.push(JSON.parse(String(init.body)));
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return new Response(JSON.stringify({ contractVersion: 1, dependencies: [] }), { status: 200 });
    });

    const singleTask = makeTask(1, { title: "Rapid", startOn: `${monthPrefix}-10`, dueOn: `${monthPrefix}-10` });
    // M8: Completed multi-week span bar
    const completedSpan = makeTask(2, {
      title: "DoneSpan",
      startOn: `${monthPrefix}-01`,
      dueOn: `${monthPrefix}-20`,
      completedAt: "2026-12-02T00:00:00.000Z",
    });
    // M7: Week overflow — 5 overlapping lanes + extra span in lane 6
    const manySpans = [1, 2, 3, 4, 5, 6].map((i) =>
      makeTask(20 + i, { title: `Long ${i}`, startOn: `${monthPrefix}-05`, dueOn: `${monthPrefix}-12` }),
    );
    const manySingle = [1, 2, 3, 4, 5].map((i) =>
      makeTask(10 + i, { title: `Chip ${i}`, startOn: `${monthPrefix}-15`, dueOn: `${monthPrefix}-15` }),
    );
    let taskList = [singleTask, completedSpan, ...manySpans, ...manySingle];

    const baseOpts = {
      mode: "calendar" as const,
      project: makeProject(),
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en" as const,
      t: (k: string, p?: Record<string, string | number>) => (p ? `${k}:${JSON.stringify(p)}` : k),
      onSelectTask: () => {},
      onTaskUpdated: (updated: TaskDto) => {
        taskList = taskList.map((t) => (t.id === updated.id ? updated : t));
        cal.update({ ...baseOpts, tasks: taskList });
      },
    };
    const cal = createScheduleView({ ...baseOpts, tasks: taskList });
    document.body.append(cal.element);

    // M8: Completed bar continuing from previous week renders aria-hidden arrow span
    expect(cal.element.querySelector('.prood-calendar-span-bar.is-completed[data-continues-left="true"] .prood-calendar-cont-arrow-left')).not.toBeNull();

    // M7: Day overflow toggles +1 more <-> calendar.showLess keeping focus
    const dayMoreBtn = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-day-more="${monthPrefix}-15"]`)!;
    expect(dayMoreBtn.getAttribute("aria-expanded")).toBe("false");
    dayMoreBtn.focus();
    dayMoreBtn.click();
    const dayLessBtn = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-day-more="${monthPrefix}-15"]`)!;
    expect(dayLessBtn.getAttribute("aria-expanded")).toBe("true");
    expect(dayLessBtn.textContent).toBe("calendar.showLess");
    expect(document.activeElement).toBe(dayLessBtn);
    dayLessBtn.click();
    expect(cal.element.querySelectorAll(`[data-calendar-day="${monthPrefix}-15"] [data-calendar-task]`)).toHaveLength(4);

    // M7: Week overflow toggles aria-expanded & counts hidden spans
    const weekMoreBtn = cal.element.querySelector<HTMLButtonElement>("[data-calendar-week-more]")!;
    expect(weekMoreBtn.textContent).toContain("3"); // 7 overlapping bars (completedSpan + 6) - 4 visible lanes = 3 hidden tasks
    weekMoreBtn.click();
    expect(cal.element.querySelector<HTMLButtonElement>("[data-calendar-week-more]")!.getAttribute("aria-expanded")).toBe("true");

    // M10 + L7: Cmd/Ctrl/Shift+Alt shortcuts ignored
    const chip0 = () => cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${singleTask.id}"]`)!;
    chip0().focus();
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", isComposing: true, bubbles: true }));
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", metaKey: true, bubbles: true }));
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", ctrlKey: true, bubbles: true }));
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, altKey: true, bubbles: true }));
    expect(patched).toHaveLength(0);

    // M1 + M2: Rapid ArrowRight x2 updates optimistically, queues PATCH #2 with version 2, announces only on success
    const live = cal.element.querySelector<HTMLElement>("[data-calendar-live]")!;
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(cal.element.querySelector(`[data-calendar-day="${monthPrefix}-11"] [data-calendar-task="${singleTask.id}"]`)).not.toBeNull();
    expect(live.textContent).toBe("");

    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(cal.element.querySelector(`[data-calendar-day="${monthPrefix}-12"] [data-calendar-task="${singleTask.id}"]`)).not.toBeNull();
    expect(patched).toHaveLength(1);
    expect(patched[0]).toMatchObject({ startOn: `${monthPrefix}-11`, dueOn: `${monthPrefix}-11`, expectedVersion: 1 });

    resolvers[0]!(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          task: { ...singleTask, startOn: `${monthPrefix}-11`, dueOn: `${monthPrefix}-11`, version: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() => expect(patched).toHaveLength(2));
    expect(patched[1]).toMatchObject({ startOn: `${monthPrefix}-12`, dueOn: `${monthPrefix}-12`, expectedVersion: 2 });

    // M2: Failing PATCH #2 rolls back DOM and does NOT announce success
    resolvers[1]!(
      new Response(JSON.stringify({ error: { code: "VERSION_CONFLICT", message: "conflict" } }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    await vi.waitFor(() =>
      expect(cal.element.querySelector(".prood-schedule-notice")!.textContent).toBe("schedule.conflictReload"),
    );
    expect(live.textContent).toBe("");
    expect(cal.element.querySelector(`[data-calendar-day="${monthPrefix}-11"] [data-calendar-task="${singleTask.id}"]`)).not.toBeNull();

    // H2: In Week view, navigate to the week containing singleTask (the 11th), then ArrowDown (+7d) advances week range and keeps focus
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="week"]')!.click();
    const navDir = `${monthPrefix}-11` < today ? "prev" : "next";
    for (let i = 0; i < 6 && !chip0(); i += 1) {
      cal.element.querySelector<HTMLButtonElement>(`[data-calendar-nav="${navDir}"]`)!.click();
    }
    const beforeRange = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    chip0().focus();
    chip0().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const afterRange = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    expect(afterRange).not.toBe(beforeRange);
    expect(document.activeElement?.getAttribute("data-calendar-task")).toBe(singleTask.id);
    await vi.waitFor(() => expect(patched).toHaveLength(3));
    resolvers[2]!(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          task: { ...singleTask, startOn: `${monthPrefix}-18`, dueOn: `${monthPrefix}-18`, version: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    await vi.waitFor(() => expect(live.textContent).toContain("calendar.movedNotice"));

    cal.destroy();
  });

  it("guards custom date field mode against same-day no-op and rapid in-flight saves (M3, M4)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthPrefix = today.slice(0, 7);
    const cfDay = `${monthPrefix}-15`;
    let resolveCf!: (v: { ok: boolean }) => void;
    const calls: Array<string | null> = [];
    const cfTask = makeTask(1, {
      title: "Custom",
      customFields: { [CF_DATE]: cfDay },
    } as Partial<TaskDto> & { title: string });

    const cal = createScheduleView({
      mode: "calendar",
      project: makeProject(),
      tasks: [cfTask],
      customFields: [makeDateField()],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
      onUpdateTaskCustomField: (_t, _f, val) => {
        calls.push(val);
        return new Promise((resolve) => {
          resolveCf = resolve;
        });
      },
    });
    document.body.append(cal.element);

    const select = cal.element.querySelector<HTMLSelectElement>('[data-testid="calendar-date-field-select"]')!;
    select.value = CF_DATE;
    select.dispatchEvent(new Event("change", { bubbles: true }));

    // Same-day drop via elementFromPoint is a no-op
    const sameCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${cfDay}"]`)!;
    stubElementFromPoint({ el: sameCell });
    const chip = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${cfTask.id}"]`)!;
    dispatchPointer(chip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(chip, "pointermove", { clientX: 30, clientY: 10 });
    dispatchPointer(chip, "pointerup", { clientX: 30, clientY: 10 });
    expect(calls).toHaveLength(0);

    // Rapid ArrowRight x2 only sends one in-flight call
    chip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${cfTask.id}"]`)!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    expect(calls).toEqual([`${monthPrefix}-16`]);
    resolveCf({ ok: true });
    await vi.waitFor(() =>
      expect(cal.element.querySelector("[data-calendar-live]")!.textContent).toBe("calendar.movedNotice"),
    );

    // Codex P2 #1: In Week view, ArrowDown x2 while custom-date save is pending only advances 1 week
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="week"]')!.click();
    const navDir = `${monthPrefix}-15` < today ? "prev" : "next";
    for (let i = 0; i < 6 && !cal.element.querySelector(`[data-calendar-task="${cfTask.id}"]`); i += 1) {
      cal.element.querySelector<HTMLButtonElement>(`[data-calendar-nav="${navDir}"]`)!.click();
    }
    const week0Range = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    const cfChip = () => cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${cfTask.id}"]`)!;
    cfChip().focus();
    cfChip().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const week1Range = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    expect(week1Range).not.toBe(week0Range);
    // Second ArrowDown while in-flight must NOT advance to week 2
    cfChip().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")).toBe(week1Range);
    // Failing the save restores week 0 viewport so the task remains visible & focused (Codex P2 #2)
    resolveCf({ ok: false });
    await vi.waitFor(() =>
      expect(cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")).toBe(week0Range),
    );
    expect(cal.element.querySelector(`[data-calendar-task="${cfTask.id}"]`)).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-calendar-task")).toBe(cfTask.id);

    // Codex P2 #3: Horizontal scrollLeft is preserved across update() rerenders
    const scroller = cal.element.querySelector<HTMLElement>(".prood-calendar-scroll")!;
    scroller.scrollLeft = 180;
    cal.update({
      mode: "calendar",
      project: makeProject(),
      tasks: [cfTask],
      customFields: [makeDateField()],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
      onUpdateTaskCustomField: async () => ({ ok: true }),
    });
    expect(cal.element.querySelector<HTMLElement>(".prood-calendar-scroll")!.scrollLeft).toBe(180);

    cal.destroy();
  });

  it("restores the week range and focus when an optimistic ArrowDown move fails (Codex P2 #2)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const task = makeTask(9, { title: "Rollback", startOn: today, dueOn: today });
    let rejectFetch!: (res: Response) => void;
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        return new Promise<Response>((resolve) => {
          rejectFetch = resolve;
        });
      }
      return new Response(JSON.stringify({ contractVersion: 1, dependencies: [] }), { status: 200 });
    });

    const cal = createScheduleView({
      mode: "calendar",
      project: makeProject(),
      tasks: [task],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
    });
    document.body.append(cal.element);
    cal.element.querySelector<HTMLButtonElement>('[data-calendar-scale="week"]')!.click();
    const initialRange = cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")!;
    const btn = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${task.id}"]`)!;
    btn.focus();
    btn.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")).not.toBe(initialRange);

    rejectFetch(new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 }));
    await vi.waitFor(() =>
      expect(cal.element.querySelector("[data-calendar-week-range]")!.getAttribute("data-calendar-week-range")).toBe(initialRange),
    );
    expect(cal.element.querySelector(`[data-calendar-task="${task.id}"]`)).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-calendar-task")).toBe(task.id);

    cal.destroy();
  });

  it("expands destination day overflow when pointer-moving a task onto a full day (Codex P2 #5026135691)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const monthPrefix = today.slice(0, 7);
    const fullDay = `${monthPrefix}-15`;
    const sourceDay = `${monthPrefix}-10`;
    const hitRef: { el: Element | null } = { el: null };
    stubElementFromPoint(hitRef);

    const existing = [1, 2, 3, 4].map((i) =>
      makeTask(30 + i, { title: `Full ${i}`, startOn: fullDay, dueOn: fullDay }),
    );
    const mover = makeTask(40, { title: "Mover", startOn: sourceDay, dueOn: sourceDay });
    let taskList = [...existing, mover];

    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            task: { ...mover, startOn: body.startOn, dueOn: body.dueOn, version: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ contractVersion: 1, dependencies: [] }), { status: 200 });
    });

    const baseOpts = {
      mode: "calendar" as const,
      project: makeProject(),
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en" as const,
      t: (k: string) => k,
      onSelectTask: () => {},
      onTaskUpdated: (updated: TaskDto) => {
        taskList = taskList.map((t) => (t.id === updated.id ? updated : t));
        cal.update({ ...baseOpts, tasks: taskList });
      },
    };
    const cal = createScheduleView({ ...baseOpts, tasks: taskList });
    document.body.append(cal.element);

    const targetCell = cal.element.querySelector<HTMLElement>(`[data-calendar-day="${fullDay}"]`)!;
    const moverChip = cal.element.querySelector<HTMLButtonElement>(`[data-calendar-task="${mover.id}"]`)!;
    hitRef.el = targetCell;
    dispatchPointer(moverChip, "pointerdown", { clientX: 10, clientY: 10 });
    dispatchPointer(moverChip, "pointermove", { clientX: 80, clientY: 10 });
    dispatchPointer(moverChip, "pointerup", { clientX: 80, clientY: 10 });

    await vi.waitFor(() =>
      expect(cal.element.querySelector(`[data-calendar-day="${fullDay}"] [data-calendar-task="${mover.id}"]`)).not.toBeNull(),
    );
    expect(cal.element.querySelector(`[data-calendar-day-more="${fullDay}"]`)?.getAttribute("aria-expanded")).toBe("true");

    cal.destroy();
  });
});
