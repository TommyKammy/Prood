import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectDto,
  ProjectMemberDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  ProjectViewTabDto,
  TaskDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectViewTabId,
  SectionId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { viewsJaMessages } from "../../apps/web/src/i18n/views-ja.js";
import { renderProjectViewTabs } from "../../apps/web/src/project-view-tabs.js";
import { renderBoardView, resetBoardViewState } from "../../apps/web/src/task-board.js";
import { renderFilterBar, renderTaskListView, resetTaskListState } from "../../apps/web/src/task-list.js";
import { invalidateProjectMembersCache } from "../../apps/web/src/task-api.js";
import {
  applyMentionSelection,
  detectMentionQuery,
  filterMentionCandidates,
  MentionPopoverController,
} from "../../apps/web/src/task-pane/mention-popover.js";
import {
  normalizeViewLayout,
  resolveOrderedListColumns,
  subGroupTasksForView,
} from "../../apps/web/src/workspace/task-view-model.js";

const WS_ID = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_ID = "prj_00000000000000000000000001" as ProjectId;
const STS_TODO = "sts_00000000000000000000000001" as StatusId;
const STS_DONE = "sts_00000000000000000000000002" as StatusId;
const SEC_1 = "sec_00000000000000000000000001" as SectionId;
const SEC_2 = "sec_00000000000000000000000002" as SectionId;
const USR_ADMIN = "usr_00000000000000000000000001" as UserId;
const USR_ALICE = "usr_00000000000000000000000002" as UserId;
const USR_BOB = "usr_00000000000000000000000003" as UserId;
const TSK_1 = "tsk_00000000000000000000000001" as TaskPublicId;
const TSK_2 = "tsk_00000000000000000000000002" as TaskPublicId;
const TAB_1 = "pvt_00000000000000000000000001" as ProjectViewTabId;

function makeI18n(locale: "en" | "ja" = "en") {
  return createI18n({
    locale,
    catalogs: { en: viewsEnMessages, ja: viewsJaMessages },
  });
}

function makeProject(myRole: ProjectDto["myRole"] = "admin"): ProjectDto {
  return {
    id: PRJ_ID,
    workspaceId: WS_ID,
    kind: "general",
    visibility: "workspace",
    name: "PR47 Test Project",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      { id: STS_TODO, projectId: PRJ_ID, name: "Todo", category: "todo", position: 10 },
      { id: STS_DONE, projectId: PRJ_ID, name: "Done", category: "done", position: 20 },
    ],
    myRole,
    devSettings: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeMembers(): ProjectMemberDto[] {
  return [
    {
      userId: USR_ADMIN,
      email: "admin@example.com",
      displayName: "Admin Lead",
      workspaceRole: "admin",
      projectRole: "admin",
      effectiveRole: "admin",
      assignable: true,
    },
    {
      userId: USR_ALICE,
      email: "alice@example.com",
      displayName: "Alice Tan",
      workspaceRole: "member",
      projectRole: "member",
      effectiveRole: "member",
      assignable: true,
      outOfOffice: {
        enabled: true,
        status: "active",
        startsAt: "2026-12-09T00:00:00.000Z",
        endsAt: "2026-12-15T00:00:00.000Z",
        message: "On leave",
      },
    },
    {
      userId: USR_BOB,
      email: "bob@example.com",
      displayName: "Bob Viewer",
      workspaceRole: "viewer",
      projectRole: "viewer",
      effectiveRole: "viewer",
      assignable: false,
    },
    {
      userId: "usr_00000000000000000000000099" as UserId,
      email: "outsider@example.com",
      displayName: "Outsider",
      workspaceRole: "member",
      projectRole: null,
      effectiveRole: null,
      assignable: false,
    },
  ];
}

function makeTask(overrides: Partial<TaskDto> & { id: TaskPublicId; title: string }): TaskDto {
  return {
    workspaceId: WS_ID,
    projectId: PRJ_ID,
    effectiveProjectId: PRJ_ID,
    parentTaskId: null,
    sectionId: SEC_1,
    cycleId: null,
    triageState: "none",
    triageSnoozedUntil: null,
    triageMergedIntoTaskId: null,
    taskKind: "task",
    issueKey: null,
    branchName: null,
    description: "",
    statusId: STS_TODO,
    assigneeId: USR_ALICE,
    assigneeDisplayName: "Alice Tan",
    startOn: null,
    dueOn: null,
    position: 10,
    sortOrder: "00010",
    progress: 0,
    approvalStatus: null,
    completedAt: null,
    version: 1,
    createdBy: USR_ADMIN,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalEvent = globalThis.Event;
const originalFetch = globalThis.fetch;

function installDom(): Window {
  const win = new Window({ url: "http://localhost/" });
  globalThis.window = win as unknown as typeof globalThis.window;
  globalThis.document = win.document as unknown as typeof globalThis.document;
  globalThis.Event = win.Event as unknown as typeof globalThis.Event;
  return win;
}

afterEach(() => {
  resetTaskListState();
  resetBoardViewState();
  invalidateProjectMembersCache(PRJ_ID);
  globalThis.window = originalWindow;
  globalThis.document = originalDocument;
  globalThis.Event = originalEvent;
  globalThis.fetch = originalFetch;
});

describe("Stage 5C PR 47 Deferred UI Unit Tests", () => {
  it("detects valid @mention queries, filters only active project members with OOO tag, and skips bare emails", () => {
    expect(detectMentionQuery("Hello @ali", 10)).toEqual({
      start: 6,
      end: 10,
      query: "ali",
    });
    expect(detectMentionQuery("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(detectMentionQuery("alice@example", 13)).toBeNull();
    expect(detectMentionQuery("hello @world next", 17)).toBeNull();

    const filtered = filterMentionCandidates(makeMembers(), "al");
    // Only effectiveRole !== null matching "al" (Alice Tan; excludes Outsider)
    expect(filtered.map((m) => m.email)).toEqual(["alice@example.com"]);
    const allActive = filterMentionCandidates(makeMembers(), "");
    expect(allActive.map((m) => m.email)).toEqual([
      "admin@example.com",
      "alice@example.com",
      "bob@example.com",
    ]);

    const applied = applyMentionSelection("Ping @ali today", 5, 9, {
      email: "alice@example.com",
    });
    expect(applied.value).toBe("Ping @alice@example.com today");
    expect(applied.caret).toBe("Ping @alice@example.com ".length);
  });

  it("handles MentionPopoverController keyboard navigation, IME suppression, and UI-01 readonly disable", () => {
    const win = installDom();
    const t = makeI18n("ja").t;
    const host = win.document.createElement("div") as unknown as HTMLElement;
    const ta = win.document.createElement("textarea") as unknown as HTMLTextAreaElement;
    win.document.body.append(ta as unknown as never, host as unknown as never);

    let disabled = false;
    const inputEvents: string[] = [];
    ta.addEventListener("input", () => inputEvents.push(ta.value));

    const ctrl = new MentionPopoverController({
      textarea: ta,
      host,
      t,
      getMembers: () => makeMembers(),
      isDisabled: () => disabled,
    });

    // Japanese IME composition must suppress popover and key interception
    ta.dispatchEvent(new win.Event("compositionstart") as unknown as Event);
    ta.value = "こんにちは @ali";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new win.Event("input") as unknown as Event);
    const pop = host.querySelector<HTMLElement>("[data-mention-popover]")!;
    expect(pop.hidden).toBe(true);

    // Finish composition -> popover opens with candidates
    ta.dispatchEvent(new win.Event("compositionend") as unknown as Event);
    expect(pop.hidden).toBe(false);
    expect(host.querySelector('[data-mention-option="alice@example.com"]')).not.toBeNull();
    expect(pop.textContent).toContain("不在");

    // Enter with isComposing or keyCode 229 must NOT accept candidate
    const imeEnter = new win.KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      cancelable: true,
    }) as unknown as KeyboardEvent;
    ta.dispatchEvent(imeEnter);
    expect(pop.hidden).toBe(false);
    expect(ta.value).toBe("こんにちは @ali");

    // Normal Enter accepts active candidate & fires input event
    const normalEnter = new win.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    }) as unknown as KeyboardEvent;
    ta.dispatchEvent(normalEnter);
    expect(pop.hidden).toBe(true);
    expect(ta.value).toBe("こんにちは @alice@example.com ");
    expect(inputEvents).toContain("こんにちは @alice@example.com ");

    // Escape closes on subsequent @query and readonly/UI-01 disables immediately
    ta.value = "@";
    ta.selectionStart = 1;
    ta.selectionEnd = 1;
    ta.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(pop.hidden).toBe(false);
    disabled = true;
    ctrl.refresh();
    expect(pop.hidden).toBe(true);

    ctrl.destroy();
  });

  it("supports inline List startOn editing, validation against dueOn, clear action, and viewer lock", async () => {
    const win = installDom();
    const i18n = makeI18n("en");
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/members")) {
        return new Response(
          JSON.stringify({
            contractVersion: "v1",
            projectId: PRJ_ID,
            visibility: "workspace",
            members: makeMembers().filter((m) => m.effectiveRole !== null),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(
        JSON.stringify({
          contractVersion: "v1",
          task: makeTask({
            id: TSK_1,
            title: "Task One",
            startOn: body.startOn ?? null,
            dueOn: "2026-12-20",
            version: 2,
          }),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const taskPatchCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/api/v1/tasks/"));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.append(host as unknown as never);

    const task = makeTask({
      id: TSK_1,
      title: "Task One",
      startOn: "2026-12-10",
      dueOn: "2026-12-20",
    });

    const mount = () => {
      const view = renderTaskListView({
        project: makeProject("admin"),
        tasks: [task],
        i18n,
        draftTitle: "",
        draftStatusId: "",
        creating: false,
        createError: "",
        createNotice: "",
        loadError: "",
        highlightedTaskId: null,
        layout: {},
        onDraftChange: () => undefined,
        onSubmitCreate: () => undefined,
      });
      host.replaceChildren(view);
    };
    mount();

    // Open inline startOn edit
    host.querySelector<HTMLButtonElement>(`[data-inline-edit-start="${TSK_1}"]`)!.click();
    const input = host.querySelector<HTMLInputElement>(`[data-inline-start-input="${TSK_1}"]`)!;
    expect(input).not.toBeNull();
    expect(input.value).toBe("2026-12-10");

    // Start date > dueOn must reject locally without calling fetch
    input.value = "2026-12-25";
    input.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    expect(taskPatchCalls()).toHaveLength(0);
    expect(host.querySelector("[data-list-mutation-error]")?.textContent).toBe(
      i18n.t("error.invalidDateRange"),
    );

    // Valid startOn calls PATCH
    host.querySelector<HTMLButtonElement>(`[data-inline-edit-start="${TSK_1}"]`)!.click();
    const input2 = host.querySelector<HTMLInputElement>(`[data-inline-start-input="${TSK_1}"]`)!;
    input2.value = "2026-12-08";
    input2.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    await new Promise((r) => setTimeout(r, 10));
    expect(taskPatchCalls()).toHaveLength(1);
    const patchBody = JSON.parse(String(taskPatchCalls()[0]![1]!.body));
    expect(patchBody).toEqual({ startOn: "2026-12-08", expectedVersion: 1 });

    // Clear button sets startOn: null
    host.querySelector<HTMLButtonElement>(`[data-inline-edit-start="${TSK_1}"]`)!.click();
    host.querySelector<HTMLButtonElement>(`[data-inline-clear-start="${TSK_1}"]`)!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(taskPatchCalls()).toHaveLength(2);
    const clearBody = JSON.parse(String(taskPatchCalls()[1]![1]!.body));
    expect(clearBody).toEqual({ startOn: null, expectedVersion: 2 });

    // Viewer role hides all inline startOn controls
    const viewerView = renderTaskListView({
      project: makeProject("viewer"),
      tasks: [task],
      i18n,
      draftTitle: "",
      draftStatusId: "",
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      layout: {},
      onDraftChange: () => undefined,
      onSubmitCreate: () => undefined,
    });
    expect(viewerView.querySelector("[data-inline-edit-start]")).toBeNull();
  });

  it("renders createdBy filter dropdown, subGroupBy/columnOrder/showEmptyGroups in List & Board, and view tab icons", async () => {
    const win = installDom();
    const i18n = makeI18n("en");
    const members = makeMembers().filter((m) => m.effectiveRole !== null);
    invalidateProjectMembersCache(PRJ_ID);
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          contractVersion: "v1",
          projectId: PRJ_ID,
          visibility: "workspace",
          members,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;

    // 1. Filter bar createdBy select
    const onFiltersChange = vi.fn();
    const filterBar = renderFilterBar({
      project: makeProject("admin"),
      i18n,
      filters: {
        status: "",
        assignee: "",
        dueBucket: "",
        completion: "all",
        includeSubtasks: true,
        asOfDate: "",
      },
      sections: [],
      customFields: [],
      onFiltersChange,
    });
    win.document.body.append(filterBar as unknown as never);
    await new Promise((r) => setTimeout(r, 10));
    const createdBySelect = filterBar.querySelector<HTMLSelectElement>(
      '[data-task-filter="createdBy"]',
    )!;
    expect(createdBySelect).not.toBeNull();
    createdBySelect.value = USR_ADMIN;
    createdBySelect.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    expect(onFiltersChange).toHaveBeenCalledWith(
      expect.objectContaining({ createdBy: USR_ADMIN }),
    );

    // 2. View model & List subGroupBy + columnOrder + showEmptyGroups
    const sections: ProjectSectionDto[] = [
      {
        id: SEC_1,
        workspaceId: WS_ID,
        projectId: PRJ_ID,
        name: "Alpha Section",
        sortOrder: "00010",
        version: 1,
        createdBy: USR_ADMIN,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: SEC_2,
        workspaceId: WS_ID,
        projectId: PRJ_ID,
        name: "Empty Section",
        sortOrder: "00020",
        version: 1,
        createdBy: USR_ADMIN,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];
    const tasks = [
      makeTask({ id: TSK_1, title: "Task Alpha", sectionId: SEC_1, statusId: STS_TODO }),
      makeTask({ id: TSK_2, title: "Task Beta", sectionId: SEC_1, statusId: STS_DONE }),
    ];

    const normalized = normalizeViewLayout({
      groupBy: "section",
      subGroupBy: "status",
      columnOrder: ["dueOn", "status", "assignee", "startOn", "progress"],
      showEmptyGroups: false,
    });
    expect(normalized.subGroupBy).toBe("status");
    expect(normalized.columnOrder).toEqual([
      "dueOn",
      "status",
      "assignee",
      "startOn",
      "progress",
    ]);
    expect(normalized.showEmptyGroups).toBe(false);
    expect(
      resolveOrderedListColumns(normalized.columnOrder, {
        section: false,
        status: true,
        assignee: true,
        startOn: true,
        dueOn: true,
        progress: true,
      }),
    ).toEqual(["dueOn", "status", "assignee", "startOn", "progress"]);

    const subGroups = subGroupTasksForView(tasks, makeProject("admin"), normalized, i18n);
    expect(subGroups?.map((g) => g.statusId)).toEqual([STS_TODO, STS_DONE]);

    const onLayoutChange = vi.fn();
    const listView = renderTaskListView({
      project: makeProject("admin"),
      tasks,
      sections,
      i18n,
      draftTitle: "",
      draftStatusId: "",
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      layout: {
        groupBy: "section",
        subGroupBy: "status",
        columnOrder: ["dueOn", "status", "assignee", "startOn", "progress"],
        showEmptyGroups: false,
      },
      onLayoutChange,
      onDraftChange: () => undefined,
      onSubmitCreate: () => undefined,
    });

    // Empty Section hidden when showEmptyGroups === false
    expect(listView.querySelector(`[data-list-group="${SEC_2}"]`)).toBeNull();
    // Sub-group header rows present inside Alpha Section
    expect(listView.querySelector(`[data-list-subgroup="${SEC_1}:${STS_TODO}"]`)).not.toBeNull();
    expect(listView.querySelector(`[data-list-subgroup="${SEC_1}:${STS_DONE}"]`)).not.toBeNull();
    // Ordered headers match columnOrder (dueOn before status)
    const headers = Array.from(listView.querySelectorAll("[data-list-col-header]")).map((el) =>
      el.getAttribute("data-list-col-header"),
    );
    expect(headers[0]).toBe("dueOn");
    expect(headers[1]).toBe("status");

    // Clicking column reorder button moves dueOn down
    listView.querySelector<HTMLButtonElement>('[data-list-column-move-down="dueOn"]')!.click();
    expect(onLayoutChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        columnOrder: ["status", "dueOn", "assignee", "startOn", "progress", "section"],
      }),
    );

    // 3. Board subGroupBy & showEmptyGroups
    const boardView = renderBoardView({
      project: makeProject("admin"),
      tasks: [tasks[0]!], // only Todo task; Done column is empty
      sections,
      i18n,
      selectedTaskId: null,
      layout: {
        groupBy: "status",
        subGroupBy: "assignee",
        showEmptyGroups: false,
      },
      onSelectTask: () => undefined,
      onRefresh: () => undefined,
      onLayoutChange: vi.fn<(next: ProjectViewLayoutDto) => void>(),
    });
    expect(boardView.querySelector(`[data-board-column="${STS_TODO}"]`)).not.toBeNull();
    expect(boardView.querySelector(`[data-board-column="${STS_DONE}"]`)).toBeNull();
    expect(
      boardView.querySelector(`[data-board-subgroup="status:${STS_TODO}:${USR_ALICE}"]`),
    ).not.toBeNull();

    // 4. Custom View Tab icon render + create/rename pickers
    const tab: ProjectViewTabDto = {
      id: TAB_1,
      workspaceId: WS_ID,
      projectId: PRJ_ID,
      name: "Rocket View",
      viewKind: "board",
      icon: "rocket",
      isDefault: false,
      position: 10,
      version: 1,
      filters: {},
      layout: {},
      createdBy: USR_ADMIN,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const onIconChange = vi.fn();
    const onRenameIconChange = vi.fn();
    const bar = renderProjectViewTabs({
      i18n,
      tabs: [tab],
      activeView: "board",
      activeCustomTabId: TAB_1,
      canManage: true,
      loading: false,
      error: "",
      formOpen: true,
      nameDraft: "New Tab",
      kindDraft: "list",
      iconDraft: "star",
      saveFilters: true,
      makeDefault: false,
      renamingTabId: TAB_1,
      renameDraft: "Rocket View",
      renameIconDraft: "rocket",
      submitting: false,
      onSelectBuiltin: () => undefined,
      onSelectTab: () => undefined,
      onToggleForm: () => undefined,
      onNameChange: () => undefined,
      onKindChange: () => undefined,
      onIconChange,
      onSaveFiltersChange: () => undefined,
      onMakeDefaultChange: () => undefined,
      onSubmit: () => undefined,
      onCancelForm: () => undefined,
      onStartRename: () => undefined,
      onRenameDraftChange: () => undefined,
      onRenameIconChange,
      onRenameSubmit: () => undefined,
      onCancelRename: () => undefined,
      onMove: () => undefined,
      onMakeDefault: () => undefined,
      onDelete: () => undefined,
    });
    expect(
      bar.querySelector(`[data-custom-view-tab="${TAB_1}"] [data-view-tab-icon="rocket"]`),
    ).not.toBeNull();
    const createIconSel = bar.querySelector<HTMLSelectElement>("[data-view-tab-icon-select]")!;
    createIconSel.value = "flag";
    createIconSel.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    expect(onIconChange).toHaveBeenCalledWith("flag");
    const renameIconSel = bar.querySelector<HTMLSelectElement>(
      `[data-rename-view-tab-icon="${TAB_1}"]`,
    )!;
    renameIconSel.value = "star";
    renameIconSel.dispatchEvent(new win.Event("change", { bubbles: true }) as unknown as Event);
    expect(onRenameIconChange).toHaveBeenCalledWith("star");
  });
});
