import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import type { ProjectDto, TaskDto } from "@prood/contracts";
import {
  generateEntityId,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { shellJaMessages } from "../../apps/web/src/i18n/shell-ja.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import { canWriteProject } from "../../apps/web/src/project-permissions.js";
import { renderProjectSidebar } from "../../apps/web/src/project-sidebar.js";
import { renderSettingsPanel } from "../../apps/web/src/settings-panel.js";
import { renderBoardView } from "../../apps/web/src/task-board.js";
import { renderTaskListView } from "../../apps/web/src/task-list.js";
import {
  milestoneBadge,
  renderTaskProgressBar,
} from "../../apps/web/src/task-list/state.js";
import { TaskPaneController } from "../../apps/web/src/task-pane.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_1 = "prj_00000000000000000000000001" as ProjectId;
const STS_1 = "sts_00000000000000000000000001" as StatusId;
const TSK_1 = "tsk_00000000000000000000000001" as TaskPublicId;
const USR_1 = "usr_00000000000000000000000001" as UserId;

function setupDom() {
  const win = new Window();
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
  });
  return win;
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

function makeProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: PRJ_1,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "Hardening 5Ab Project",
    description: "",
    color: "blue",
    icon: "rocket",
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    statuses: [
      { id: STS_1, projectId: PRJ_1, name: "To Do", category: "todo", position: 0 },
    ],
    devSettings: null,
    myRole: "admin",
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id: TSK_1,
    workspaceId: WS_ID,
    projectId: PRJ_1,
    effectiveProjectId: PRJ_1,
    parentTaskId: null,
    sectionId: null,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    sortOrder: "0",
    position: 0,
    title: "Recurring Task",
    description: "",
    statusId: STS_1,
    taskKind: "task",
    progress: 0,
    assigneeId: null,
    startOn: null,
    dueOn: "2026-12-10",
    completedAt: null,
    issueKey: null,
    branchName: null,
    version: 1,
    createdBy: USR_1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("Stage 5A Hardening-5Ab Web Unit", () => {
  it("routes task_recurrence.* and template SSE events without workspace reload storms while refreshing on task.csv_imported", async () => {
    setupDom();
    const { createShellRealtimeController } = await import(
      "../../apps/web/src/realtime.js"
    );
    const wksA = generateEntityId("wks", 1_795_000_000_000, new Uint8Array(10).fill(71));
    const projA = generateEntityId("prj", 1_795_000_000_000, new Uint8Array(10).fill(72));
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const OriginalEventSource = globalThis.EventSource;
    class FakeEventSource {
      readyState = 1;
      constructor(_url: string) {}
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
      close() {
        this.readyState = 2;
      }
    }
    (globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

    let reloadWorkspaceCount = 0;
    let adminRefreshCount = 0;
    let workbenchRefreshCount = 0;
    let timelineRefreshCount = 0;
    let templatesRefreshCount = 0;
    const taskChangeEvents: string[] = [];

    document.addEventListener("prood:admin-refresh", () => {
      adminRefreshCount += 1;
    });
    window.addEventListener("prood:workbench-refresh", () => {
      workbenchRefreshCount += 1;
    });
    window.addEventListener("prood:timeline-refresh", () => {
      timelineRefreshCount += 1;
    });
    window.addEventListener("prood:templates-refresh", () => {
      templatesRefreshCount += 1;
    });

    try {
      const controller = createShellRealtimeController({
        getActiveWorkspaceId: () => wksA,
        getActiveProjectId: () => projA,
        getTasks: () => [],
        setTasks: () => undefined,
        pushPendingEvent: () => undefined,
        reloadWorkspace: () => {
          reloadWorkspaceCount += 1;
        },
        reloadProject: () => undefined,
        refreshSession: () => undefined,
        formatTaskNotice: (title) => title,
        onTaskChange: (ev) => {
          taskChangeEvents.push(ev.eventType);
          return undefined;
        },
      });
      controller.connect(wksA);

      const emit = (cursor: string, eventType: string) => {
        for (const fn of listeners.get("change") ?? []) {
          fn({
            lastEventId: cursor,
            data: JSON.stringify({
              cursor,
              workspaceId: wksA,
              projectId: projA,
              eventType,
              occurredAt: "2026-12-07T00:00:00.000Z",
            }),
          });
        }
      };

      emit("1:1", "task_recurrence.upserted");
      emit("1:2", "task_recurrence.triggered");
      expect(reloadWorkspaceCount).toBe(0);
      expect(adminRefreshCount).toBe(0);
      expect(workbenchRefreshCount).toBe(0);
      expect(timelineRefreshCount).toBe(0);
      expect(taskChangeEvents).toEqual([
        "task_recurrence.upserted",
        "task_recurrence.triggered",
      ]);

      emit("1:3", "task_template.created");
      emit("1:4", "project_template.deleted");
      expect(reloadWorkspaceCount).toBe(0);
      expect(adminRefreshCount).toBe(0);
      expect(templatesRefreshCount).toBe(2);

      emit("1:5", "task.csv_imported");
      expect(workbenchRefreshCount).toBe(1);
      expect(timelineRefreshCount).toBe(1);

      controller.close();
    } finally {
      (globalThis as unknown as { EventSource: unknown }).EventSource =
        OriginalEventSource;
    }
  });

  it("tracks dirty recurrence drafts, resets on UI-01 demotion, and localizes weekday labels in JA", async () => {
    setupDom();
    const prj = makeProject();
    let projects: ProjectDto[] = [prj];
    const task = makeTask();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/api/v1/tasks/${task.id}/recurrence`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, recurrence: null }),
          { status: 200 },
        );
      }
      if (url.includes(`/api/v1/tasks/${task.id}`) && !url.includes("/")) {
        return new Response(
          JSON.stringify({ contractVersion: 1, task }),
          { status: 200 },
        );
      }
      if (url.endsWith(`/api/v1/tasks/${task.id}`)) {
        return new Response(
          JSON.stringify({ contractVersion: 1, task }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          contractVersion: 1,
          tasks: [],
          entries: [],
          nextCursor: null,
          comments: [],
          items: [],
          blockers: [],
          blocking: [],
          dependencies: [],
          attachments: [],
          approvals: [],
          operations: [],
          sections: [],
          members: [],
          delegations: [],
          granted: [],
          received: [],
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const pane = new TaskPaneController({
      taskId: task.id,
      project: prj,
      projects,
      getProjects: () => projects,
      canWrite: true,
      currentUserId: USR_1,
      i18n: makeI18n("ja"),
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });

    await vi.waitFor(() => {
      expect(pane.element.querySelector("[data-recurrence-frequency]")).not.toBeNull();
    });

    const freqSelect = pane.element.querySelector<HTMLSelectElement>(
      "[data-recurrence-frequency]",
    )!;
    freqSelect.value = "weekly";
    freqSelect.dispatchEvent(new Event("change"));

    const daysGroup = pane.element.querySelector(".prood-recurrence-days");
    expect(daysGroup?.getAttribute("role")).toBe("group");
    expect(pane.element.textContent).toContain("日");
    expect(pane.element.textContent).toContain("土");
    expect(pane.hasUnsavedChanges()).toBe(true);

    // Returning to "none" clears dirtiness when no saved rule exists
    const freqBack = pane.element.querySelector<HTMLSelectElement>(
      "[data-recurrence-frequency]",
    )!;
    freqBack.value = "none";
    freqBack.dispatchEvent(new Event("change"));
    expect(pane.hasUnsavedChanges()).toBe(false);

    // Modifying again reveals recurrence Discard button and clicking it resets draft
    const freqAgain = pane.element.querySelector<HTMLSelectElement>(
      "[data-recurrence-frequency]",
    )!;
    freqAgain.value = "daily";
    freqAgain.dispatchEvent(new Event("change"));
    expect(pane.hasUnsavedChanges()).toBe(true);
    const recDiscard = pane.element.querySelector<HTMLButtonElement>(
      "[data-recurrence-discard]",
    )!;
    expect(recDiscard.hidden).toBe(false);
    recDiscard.click();
    expect(pane.hasUnsavedChanges()).toBe(false);

    // Re-dirty and demote user to viewer -> reconcileTask calls rebindProject & discards dirty recurrence draft
    const freqDemote = pane.element.querySelector<HTMLSelectElement>(
      "[data-recurrence-frequency]",
    )!;
    freqDemote.value = "weekly";
    freqDemote.dispatchEvent(new Event("change"));
    expect(pane.hasUnsavedChanges()).toBe(true);

    // Demote user to viewer -> reconcileTask calls rebindProject & discards dirty recurrence draft
    projects = [makeProject({ myRole: "viewer" })];
    pane.reconcileTask(
      makeTask({ version: 2, updatedAt: "2026-12-02T00:00:00.000Z" }),
    );
    expect(pane.hasUnsavedChanges()).toBe(false);
    expect(
      pane.element.querySelector<HTMLSelectElement>("[data-recurrence-frequency]")?.value,
    ).toBe("none");
    pane.destroy();
  });

  it("enforces unified archived-project write gating, safe project.icon rendering, ARIA attributes, and JA CSV row errors", async () => {
    setupDom();
    const ja = makeI18n("ja");
    const archived = makeProject({
      archivedAt: "2026-12-05T00:00:00.000Z",
      icon: `<img src=x onerror=alert(1)>`,
    });
    expect(canWriteProject(makeProject())).toBe(true);
    expect(canWriteProject(makeProject({ myRole: "viewer" }))).toBe(false);
    expect(canWriteProject(archived)).toBe(false);
    expect(canWriteProject(makeProject({ deletedAt: "2026-12-05T00:00:00.000Z" }))).toBe(
      false,
    );

    const listEl = renderTaskListView({
      project: archived,
      tasks: [],
      i18n: ja,
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      filters: {
        status: "",
        assignee: "",
        dueBucket: "",
        taskKind: "",
        completion: "all",
        includeSubtasks: true,
        asOfDate: "",
      },
      onRefresh: () => {},
      onFiltersChange: () => {},
      onResetFilters: () => {},
      onSelectTask: () => {},
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    expect(listEl.querySelector("[data-list-csv-import]")).toBeNull();
    expect(listEl.querySelector("[data-create-task-title]")).toBeNull();
    const headerIcon = listEl.querySelector("[data-project-header-icon]")!;
    expect(headerIcon.textContent).toBe(`<img src=x onerror=alert(1)>`);
    expect(headerIcon.querySelector("img")).toBeNull();

    const boardEl = renderBoardView({
      project: archived,
      tasks: [],
      i18n: ja,
      selectedTaskId: null,
      onQuickAddTask: () => {},
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    expect(boardEl.querySelector("[data-board-add-title]")).toBeNull();

    const settingsEl = renderSettingsPanel({
      userId: USR_1,
      workspaceRole: "admin",
      workspaceId: WS_ID,
      workspaceSettings: null,
      project: archived,
      devSettings: {
        contractVersion: 1,
        allowed: false,
        canManage: true,
        dev: null,
        statuses: [],
      },
      i18n: ja,
      savingWorkspace: false,
      savingProject: false,
      workspaceNotice: "",
      workspaceError: "",
      projectNotice: "",
      projectError: "",
      prefixDraft: "",
      startStatusDraft: "",
      workspaceDevDraft: null,
      onPrefixDraftChange: () => {},
      onStartStatusDraftChange: () => {},
      onWorkspaceDevDraftChange: () => {},
      onSaveWorkspaceSettings: () => {},
      onEnableDevProject: () => {},
      onUpdateDevProjectSettings: () => {},
      onUpdateProjectGeneral: () => {},
      onCreateTaskTemplate: () => {},
      onRestoreProject: () => {},
    });
    expect(settingsEl.querySelector("[data-task-template-create]")).toBeNull();
    expect(settingsEl.querySelector("[data-proj-restore-btn]")).not.toBeNull();

    const sidebar = renderProjectSidebar({
      i18n: ja,
      role: "admin",
      projects: [makeProject({ icon: "🧪" })],
      archivedProjects: [archived],
      showArchivedProjects: true,
      restoringProject: true,
      restoreProjectError: "Restore failed",
      activeProjectId: null,
      pendingDevRetry: false,
      newProjectOpen: false,
      newProjectName: "",
      newProjectVisibility: "workspace",
      newProjectEnableDev: false,
      newProjectPrefix: "",
      creatingProject: false,
      newProjectError: "",
      workspaceDevEnabled: false,
      onToggleNewProject: () => {},
      onSelectProject: () => {},
      onNewProjectSubmit: () => {},
      onCancelNewProject: () => {},
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
      onToggleArchivedProjects: () => {},
      onRestoreArchivedProject: () => {},
    });
    expect(sidebar.querySelector(`[data-project-icon="${PRJ_1}"]`)?.textContent).toBe("🧪");
    expect(
      sidebar.querySelector(".prood-project-color-dot")?.getAttribute("aria-hidden"),
    ).toBe("true");
    const restoreBtn = sidebar.querySelector<HTMLButtonElement>(
      `[data-restore-project="${PRJ_1}"]`,
    )!;
    expect(restoreBtn.disabled).toBe(true);
    expect(sidebar.querySelector("[data-restore-project-error]")?.textContent).toBe(
      "Restore failed",
    );

    const progressEl = renderTaskProgressBar(50);
    expect(progressEl.getAttribute("role")).toBe("progressbar");
    expect(progressEl.getAttribute("aria-valuenow")).toBe("50");
    expect(progressEl.getAttribute("aria-valuemin")).toBe("0");
    expect(progressEl.getAttribute("aria-valuemax")).toBe("100");

    const badge = milestoneBadge(makeTask({ taskKind: "milestone" }), ja.t)!;
    expect(badge.getAttribute("role")).toBe("img");
    expect(badge.getAttribute("aria-label")).toBe("マイルストーン");

    expect(
      ja.t("list.csv.rowError", { row: 3, field: "section", message: "bad" }),
    ).toBe("3行目（section）: bad");
  });
});
