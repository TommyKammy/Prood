import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDto, ProjectViewTabDto, TaskDto } from "@prood/contracts";
import {
  computeCriticalPath,
  isTaskKind,
  isValidTaskProgress,
  matchesTaskFilter,
  resolveTaskFilter,
  resolveTaskSpanDays,
  type ProjectId,
  type ProjectViewTabId,
  type StatusId,
  type TaskFilterableTask,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import {
  taskFiltersToViewTabFilters,
  viewTabFiltersToTaskFilters,
} from "../../apps/web/src/project-view-tabs.js";
import { renderBoardView } from "../../apps/web/src/task-board.js";
import { renderTaskListView, resetTaskListState } from "../../apps/web/src/task-list.js";
import { TaskPaneController } from "../../apps/web/src/task-pane.js";
import {
  buildSyncedUrlHref,
  hasActiveTaskFilters,
  parseRouteState,
} from "../../apps/web/src/workspace/routing.js";
import { sortTasksForView } from "../../apps/web/src/workspace/task-view-model.js";
import { createScheduleView } from "../../packages/features/timeline/browser/index.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_ID = "prj_00000000000000000000000001" as ProjectId;
const STS_TODO = "sts_00000000000000000000000001" as StatusId;
const USR_1 = "usr_00000000000000000000000001" as UserId;

function makeProject(): ProjectDto {
  return {
    id: PRJ_ID,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "Release",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      { id: STS_TODO, projectId: PRJ_ID, name: "Todo", category: "todo", position: 0 },
    ],
    devSettings: null,
    myRole: "admin",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeTask(overrides: Partial<TaskDto> & { id: string; title: string }): TaskDto {
  return {
    workspaceId: WS_ID,
    projectId: PRJ_ID,
    effectiveProjectId: PRJ_ID,
    parentTaskId: null,
    statusId: STS_TODO,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    issueKey: null,
    branchName: null,
    description: "",
    assigneeId: USR_1,
    assigneeDisplayName: "Alice",
    createdBy: USR_1,
    startOn: null,
    dueOn: null,
    completedAt: null,
    position: 0,
    sortOrder: "a0",
    taskKind: "task",
    progress: 0,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
    id: overrides.id as TaskPublicId,
  };
}

function makeI18n(locale: "en" | "ja" = "en") {
  return createI18n({
    locale,
    catalogs: {
      en: { ...shellEnMessages, ...viewsEnMessages },
      ja: { ...shellJaMessages, ...viewsJaMessages },
    },
  });
}

function setupDom() {
  const win = new Window({ url: "http://127.0.0.1/" });
  const doc = win.document as unknown as Document;
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("HTMLElement", win.HTMLElement);
  vi.stubGlobal("Event", win.Event);
  vi.stubGlobal("KeyboardEvent", win.KeyboardEvent);
  vi.stubGlobal("Element", win.Element);
  return { win, doc };
}

afterEach(() => {
  vi.useRealTimers();
  resetTaskListState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Stage 5A PR 33 unit: taskKind, progress, filter, sort, routing, UI", () => {
  it("validates taskKind & progress and filters/sorts deterministically in domain + routing + tabs", () => {
    expect(isTaskKind("task")).toBe(true);
    expect(isTaskKind("milestone")).toBe(true);
    expect(isTaskKind("epic")).toBe(false);

    expect(isValidTaskProgress(0)).toBe(true);
    expect(isValidTaskProgress(100)).toBe(true);
    expect(isValidTaskProgress(55)).toBe(true);
    expect(isValidTaskProgress(-1)).toBe(false);
    expect(isValidTaskProgress(101)).toBe(false);
    expect(isValidTaskProgress(42.5)).toBe(false);
    expect(isValidTaskProgress("50")).toBe(false);

    const resolved = resolveTaskFilter(
      { taskKind: "milestone" },
      { now: new Date("2026-12-07T00:00:00.000Z"), timezone: "UTC", actorUserId: USR_1 },
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.filter.taskKinds).toEqual(["milestone"]);

    const bad = resolveTaskFilter(
      { taskKind: "invalid" },
      { now: new Date("2026-12-07T00:00:00.000Z"), timezone: "UTC", actorUserId: USR_1 },
    );
    expect(bad).toEqual({ ok: false, reason: "invalid_task_kind" });

    const baseTask: TaskFilterableTask = {
      statusId: STS_TODO,
      assigneeId: USR_1,
      dueOn: null,
      completedAt: null,
      parentTaskId: null,
      deletedAt: null,
      taskKind: "task",
    };
    expect(matchesTaskFilter(baseTask, resolved.filter)).toBe(false);
    expect(
      matchesTaskFilter({ ...baseTask, taskKind: "milestone" }, resolved.filter),
    ).toBe(true);

    const tLow = makeTask({ id: "tsk_00000000000000000000000001", title: "Low", progress: 15, sortOrder: "a0" });
    const tHigh = makeTask({ id: "tsk_00000000000000000000000002", title: "High", progress: 90, sortOrder: "a1" });
    const prj = makeProject();
    expect(sortTasksForView([tHigh, tLow], prj, "progress", "asc").map((t) => t.id)).toEqual([
      tLow.id,
      tHigh.id,
    ]);
    expect(sortTasksForView([tLow, tHigh], prj, "progress", "desc").map((t) => t.id)).toEqual([
      tHigh.id,
      tLow.id,
    ]);

    const parsed = parseRouteState({
      pathname: "/",
      search: `?workspace=${WS_ID}&project=${PRJ_ID}&view=list&taskKind=milestone`,
    });
    expect(parsed.filters.taskKind).toBe("milestone");
    expect(hasActiveTaskFilters(parsed.filters)).toBe(true);
    const href = buildSyncedUrlHref(
      { pathname: "/", search: "" },
      {
        workspaceId: WS_ID,
        projectId: PRJ_ID,
        view: "list",
        customViewTabId: "vtb_00000000000000000000000001" as ProjectViewTabId,
        taskId: null,
        filters: parsed.filters,
      },
    );
    expect(href).toContain("taskKind=milestone");

    const dtoFilters: ProjectViewTabDto["filters"] = { taskKind: ["milestone"] };
    const uiFilters = viewTabFiltersToTaskFilters(dtoFilters);
    expect(uiFilters.taskKind).toBe("milestone");
    expect(taskFiltersToViewTabFilters(uiFilters).taskKind).toEqual(["milestone"]);
  });

  it("renders milestone cues, inline progress editing, filter chip, Board progress & Timeline diamond", async () => {
    const { doc } = setupDom();
    const prj = makeProject();
    const milestone = makeTask({
      id: "tsk_00000000000000000000000001",
      title: "Launch Gate",
      taskKind: "milestone",
      progress: 40,
      dueOn: "2026-12-10",
    });
    const regular = makeTask({
      id: "tsk_00000000000000000000000002",
      title: "Build Docs",
      taskKind: "task",
      progress: 70,
      startOn: "2026-12-08",
      dueOn: "2026-12-11",
    });

    const onSubmitCreate = vi.fn();
    const onDraftChange = vi.fn();
    const onFiltersChange = vi.fn();
    let listEl = renderTaskListView({
      project: prj,
      tasks: [milestone, regular],
      i18n: makeI18n("en"),
      draftTitle: "",
      draftStatusId: "",
      draftTaskKind: "milestone",
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      filters: {
        status: "",
        assignee: "",
        dueBucket: "",
        taskKind: "milestone",
        completion: "all",
        includeSubtasks: true,
        asOfDate: "",
      },
      onDraftChange,
      onSubmitCreate,
      onFiltersChange,
    });
    doc.body.appendChild(listEl);

    expect(
      listEl.querySelector(`[data-task-row="${milestone.id}"] [data-task-kind-badge="milestone"]`),
    ).not.toBeNull();
    expect(
      listEl.querySelector(`[data-task-row="${regular.id}"] [data-task-kind-badge="milestone"]`),
    ).toBeNull();
    expect(
      listEl.querySelector(`[data-task-row="${regular.id}"] [data-task-progress="70"]`),
    ).not.toBeNull();
    listEl.querySelector<HTMLButtonElement>('[data-list-tool="filter"]')!.click();
    expect(listEl.querySelector('[data-filter-chip="taskKind"]')).not.toBeNull();

    // Quick create preserves draftTaskKind across rerenders and notifies on change
    listEl.querySelector<HTMLButtonElement>("[data-list-add]")!.click();
    listEl = doc.querySelector<HTMLElement>(".prood-list-panel")!;
    const titleInput = doc.querySelector<HTMLInputElement>("[data-task-title-input]")!;
    const kindSelect = doc.querySelector<HTMLSelectElement>("[data-create-task-kind]")!;
    expect(kindSelect.value).toBe("milestone");
    kindSelect.value = "task";
    kindSelect.dispatchEvent(new Event("change"));
    expect(onDraftChange).toHaveBeenCalledWith("", STS_TODO, "task");
    const form = doc.querySelector<HTMLFormElement>("[data-create-task-form]")!;
    titleInput.value = "GA Date";
    kindSelect.value = "milestone";
    kindSelect.dispatchEvent(new Event("change"));
    form.dispatchEvent(new Event("submit"));
    expect(onSubmitCreate).toHaveBeenCalledWith("GA Date", STS_TODO, "milestone");

    // Inline progress edit opens input
    const editBtn = doc.body.querySelector<HTMLButtonElement>(
      `[data-inline-edit-progress="${regular.id}"]`,
    )!;
    editBtn.click();
    const inlineInput = doc.body.querySelector<HTMLInputElement>(
      `[data-inline-progress-input="${regular.id}"]`,
    );
    expect(inlineInput?.value).toBe("70");

    // Board view renders milestone badge + progress bar
    const boardEl = renderBoardView({
      project: prj,
      tasks: [milestone, regular],
      i18n: makeI18n("en"),
      selectedTaskId: null,
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    expect(
      boardEl.querySelector(`[data-board-card="${milestone.id}"] [data-task-kind-badge="milestone"]`),
    ).not.toBeNull();
    expect(
      boardEl.querySelector(`[data-board-card="${regular.id}"] [data-task-progress="70"]`),
    ).not.toBeNull();

    // Timeline view renders milestone diamond without resize handles + regular bar progress fill
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ dependencies: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const tl = createScheduleView({
      mode: "timeline",
      project: prj,
      tasks: [milestone, regular],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
    });
    const mBar = tl.element.querySelector(`[data-timeline-bar="${milestone.id}"]`)!;
    expect(mBar.classList.contains("is-milestone")).toBe(true);
    expect(mBar.querySelector(".prood-timeline-milestone-diamond")).not.toBeNull();
    expect(mBar.querySelector("[data-timeline-resize]")).toBeNull();

    const rBar = tl.element.querySelector(`[data-timeline-bar="${regular.id}"]`)!;
    const fill = rBar.querySelector<HTMLElement>(".prood-timeline-bar-progress");
    expect(fill?.style.width).toBe("70%");
    tl.destroy();

    // Calendar anchors milestones with distinct startOn & dueOn solely to dueOn ?? startOn
    const rangedMilestone = makeTask({
      id: "tsk_00000000000000000000000003",
      title: "Single Date Anchor",
      taskKind: "milestone",
      startOn: "2026-12-08",
      dueOn: "2026-12-12",
    });
    // The calendar opens on today in the workspace timezone. Keep the fixture month in view.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-07T12:00:00Z") });
    const cal = createScheduleView({
      mode: "calendar",
      project: prj,
      tasks: [rangedMilestone],
      workspaceTimezone: "UTC",
      canWrite: true,
      locale: "en",
      t: (k) => k,
      onSelectTask: () => {},
      onTaskUpdated: () => {},
    });
    expect(
      cal.element.querySelector(
        `[data-calendar-day="2026-12-12"] [data-calendar-task="${rangedMilestone.id}"].is-milestone`,
      ),
    ).not.toBeNull();
    expect(
      cal.element.querySelector(
        `[data-calendar-day="2026-12-08"] [data-calendar-task="${rangedMilestone.id}"]`,
      ),
    ).toBeNull();
    cal.destroy();

    // Critical path & dependency violation use single-date milestone anchor (dueOn ?? startOn)
    expect(resolveTaskSpanDays(rangedMilestone)).toEqual({
      startDay: resolveTaskSpanDays({ startOn: "2026-12-12", dueOn: "2026-12-12" })!.startDay,
      endDay: resolveTaskSpanDays({ startOn: "2026-12-12", dueOn: "2026-12-12" })!.endDay,
      durationDays: 1,
    });
    const blockerTask = makeTask({
      id: "tsk_00000000000000000000000004",
      title: "Predecessor",
      startOn: "2026-12-08",
      dueOn: "2026-12-10",
    });
    const cp = computeCriticalPath(
      [blockerTask, rangedMilestone],
      [{ blockerTaskId: blockerTask.id, blockedTaskId: rangedMilestone.id }],
    );
    expect(cp.violatedEdgeKeys.size).toBe(0);
    expect(cp.totalDurationDays).toBe(4); // 3d predecessor + 1d milestone
  });

  it("edits taskKind and progress in TaskPaneController and marks dirty/saves cleanly", async () => {
    setupDom();
    const prj = makeProject();
    const t = makeTask({ id: "tsk_00000000000000000000000009", title: "Pane Target", progress: 10 });
    const patchBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/api/v1/tasks/${t.id}`) && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ contractVersion: 1, task: t }), { status: 200 });
      }
      if (url.endsWith(`/api/v1/tasks/${t.id}`) && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchBodies.push(body);
        return new Response(
          JSON.stringify({
            contractVersion: 1,
            task: { ...t, ...body, version: t.version + 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/dependencies")) {
        return new Response(JSON.stringify({ blockers: [], blocking: [] }), { status: 200 });
      }
      if (url.includes("/members")) {
        return new Response(JSON.stringify({ members: [] }), { status: 200 });
      }
      if (url.includes("/sections")) {
        return new Response(JSON.stringify({ sections: [] }), { status: 200 });
      }
      if (url.endsWith(`/projects/${prj.id}/tasks`)) {
        return new Response(JSON.stringify({ contractVersion: 1, tasks: [t] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          contractVersion: 1,
          tasks: [],
          entries: [],
          nextCursor: null,
          comments: [],
          items: [],
          dependencies: [],
          attachments: [],
          approvals: [],
          operations: [],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const onSaved = vi.fn();
    const pane = new TaskPaneController({
      taskId: t.id,
      project: prj,
      projects: [prj],
      canWrite: true,
      currentUserId: USR_1,
      i18n: makeI18n("en"),
      onClose: () => {},
      onTaskSaved: onSaved,
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });

    await vi.waitFor(() => {
      expect(pane.element.querySelector("[data-task-pane-kind]")).not.toBeNull();
    });

    const kindSel = pane.element.querySelector<HTMLSelectElement>("[data-task-pane-kind]")!;
    const progInput = pane.element.querySelector<HTMLInputElement>("[data-task-pane-progress]")!;
    kindSel.value = "milestone";
    kindSel.dispatchEvent(new Event("change"));
    progInput.value = "85";
    progInput.dispatchEvent(new Event("input"));
    expect(pane.hasUnsavedChanges()).toBe(true);

    expect(pane.element.querySelector<HTMLElement>("[data-task-pane-dirty-bar]")!.hidden).toBe(true);
    await vi.waitFor(() => {
      expect(patchBodies.length).toBe(1);
      expect(onSaved).toHaveBeenCalled();
    });
    expect(patchBodies[0]).toMatchObject({ taskKind: "milestone", progress: 85 });
    pane.destroy();
  });
});
