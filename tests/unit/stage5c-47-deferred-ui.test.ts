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

    // Pending composer submission (textarea.readOnly = true) must block opening and accepting
    disabled = false;
    ta.readOnly = true;
    ta.value = "@ali";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new win.Event("click") as unknown as Event);
    expect(pop.hidden).toBe(true);

    // If readOnly flips on after popover opened, clicking an option must close and leave text intact
    ta.readOnly = false;
    ta.dispatchEvent(new win.Event("click") as unknown as Event);
    expect(pop.hidden).toBe(false);
    const aliceOpt = host.querySelector<HTMLButtonElement>(
      '[data-mention-option="alice@example.com"]',
    )!;
    ta.readOnly = true;
    const beforeCount = inputEvents.length;
    aliceOpt.dispatchEvent(
      new win.MouseEvent("mousedown", { bubbles: true, cancelable: true }) as unknown as MouseEvent,
    );
    expect(pop.hidden).toBe(true);
    expect(ta.value).toBe("@ali");
    expect(inputEvents.length).toBe(beforeCount);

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

  it("keeps List cross-subgroup parent/child inside own subgroups, honors Board asOfDate/timezone in due subgroups, and scopes Board move buttons to displayed subgroup", async () => {
    const win = installDom();
    const i18n = makeI18n("en");
    const TSK_CHILD = "tsk_00000000000000000000000003" as TaskPublicId;
    const sections: ProjectSectionDto[] = [
      {
        id: SEC_1,
        workspaceId: WS_ID,
        projectId: PRJ_ID,
        name: "Section One",
        sortOrder: "00010",
        version: 1,
        createdBy: USR_ADMIN,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ];

    // 1. Cross-subgroup parent (Todo) & child (Done) under subGroupBy="status"
    const parentTask = makeTask({
      id: TSK_1,
      title: "Parent Todo",
      sectionId: SEC_1,
      statusId: STS_TODO,
      sortOrder: "00010",
    });
    const childTask = makeTask({
      id: TSK_CHILD,
      title: "Child Done",
      parentTaskId: TSK_1,
      sectionId: SEC_1,
      statusId: STS_DONE,
      sortOrder: "00020",
    });
    const listView = renderTaskListView({
      project: makeProject("admin"),
      tasks: [parentTask, childTask],
      sections,
      i18n,
      draftTitle: "",
      draftStatusId: "",
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      layout: { groupBy: "section", subGroupBy: "status" },
      onDraftChange: () => undefined,
      onSubmitCreate: () => undefined,
    });
    const rows = Array.from(
      listView.querySelectorAll<HTMLTableRowElement>(
        "[data-list-subgroup], [data-task-row]",
      ),
    ).map((row) =>
      row.getAttribute("data-list-subgroup") ?? row.getAttribute("data-task-row"),
    );
    expect(rows).toEqual([
      `${SEC_1}:${STS_TODO}`,
      TSK_1,
      `${SEC_1}:${STS_DONE}`,
      TSK_CHILD,
    ]);
    // Parent in Todo must NOT expose a misleading collapse toggle for child in Done
    expect(
      listView.querySelector(`[data-subtask-toggle="${TSK_1}"]`),
    ).toBeNull();

    // 2. Board due subgroups honor asOfDate / workspaceTimezone
    const dueTask = makeTask({
      id: TSK_1,
      title: "Due AsOf Today",
      dueOn: "2026-12-15",
      statusId: STS_TODO,
    });
    const boardDue = renderBoardView({
      project: makeProject("admin"),
      tasks: [dueTask],
      sections,
      i18n,
      asOfDate: "2026-12-15",
      workspaceTimezone: "Asia/Tokyo",
      selectedTaskId: null,
      layout: { groupBy: "status", subGroupBy: "due" },
      onSelectTask: () => undefined,
      onRefresh: () => undefined,
    });
    expect(
      boardDue.querySelector(
        `[data-board-subgroup="status:${STS_TODO}:today"] [data-board-card="${TSK_1}"]`,
      ),
    ).not.toBeNull();

    // 3. Board reorder controls use the displayed subgroup (interleaved Alice-1, Bob-1, Alice-2)
    const reorderFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          contractVersion: "v1",
          task: makeTask({
            id: TSK_1,
            title: "Alice-1",
            assigneeId: USR_ALICE,
            sortOrder: "00035",
          }),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    globalThis.fetch = reorderFetch as unknown as typeof fetch;

    const alice1 = makeTask({
      id: TSK_1,
      title: "Alice-1",
      assigneeId: USR_ALICE,
      assigneeDisplayName: "Alice",
      statusId: STS_TODO,
      sortOrder: "00010",
    });
    const bob1 = makeTask({
      id: TSK_2,
      title: "Bob-1",
      assigneeId: USR_BOB,
      assigneeDisplayName: "Bob",
      statusId: STS_TODO,
      sortOrder: "00020",
    });
    const alice2 = makeTask({
      id: TSK_CHILD,
      title: "Alice-2",
      assigneeId: USR_ALICE,
      assigneeDisplayName: "Alice",
      statusId: STS_TODO,
      sortOrder: "00030",
    });
    const boardSubReorder = renderBoardView({
      project: makeProject("admin"),
      tasks: [alice1, bob1, alice2],
      sections,
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "status", subGroupBy: "assignee" },
      onSelectTask: () => undefined,
      onRefresh: () => undefined,
    });
    win.document.body.append(boardSubReorder as unknown as never);

    // Bob is alone in his subgroup -> both up and down disabled
    expect(
      boardSubReorder.querySelector<HTMLButtonElement>(`[data-board-move-up="${TSK_2}"]`)
        ?.disabled,
    ).toBe(true);
    expect(
      boardSubReorder.querySelector<HTMLButtonElement>(`[data-board-move-down="${TSK_2}"]`)
        ?.disabled,
    ).toBe(true);
    // Alice-2 is last in Alice's subgroup -> down disabled
    expect(
      boardSubReorder.querySelector<HTMLButtonElement>(
        `[data-board-move-down="${TSK_CHILD}"]`,
      )?.disabled,
    ).toBe(true);
    // Clicking Alice-1 down swaps with Alice-2 (beforeTaskId: TSK_CHILD), NOT Bob-1 (TSK_2)
    const alice1Down = boardSubReorder.querySelector<HTMLButtonElement>(
      `[data-board-move-down="${TSK_1}"]`,
    )!;
    expect(alice1Down.disabled).toBe(false);
    alice1Down.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(reorderFetch).toHaveBeenCalledTimes(1);
    const reorderBody = JSON.parse(String(reorderFetch.mock.calls[0]![1]!.body));
    expect(reorderBody).toEqual({
      expectedVersion: alice1.version,
      expectedUpdatedAt: alice1.updatedAt,
      expectedBefore: { version: alice2.version, updatedAt: alice2.updatedAt, sortOrder: alice2.sortOrder },
      beforeTaskId: TSK_CHILD,
      afterTaskId: null,
    });
  });

  it("enforces ARIA state, modifier-key pass-through, click fallback, prototype-safe icons, and Tab-safe startOn blur (Hardening-5Cc)", async () => {
    const win = installDom();
    const { t } = makeI18n("en");
    const host = win.document.createElement("div") as unknown as HTMLElement;
    const ta = win.document.createElement("textarea") as unknown as HTMLTextAreaElement;
    win.document.body.append(ta as unknown as never, host as unknown as never);

    const ctrl = new MentionPopoverController({
      textarea: ta,
      host,
      t,
      getMembers: () => makeMembers(),
      isDisabled: () => false,
    });

    ta.value = "@ali";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new win.Event("input") as unknown as Event);

    const pop = host.querySelector<HTMLElement>("[data-mention-popover]")!;
    expect(pop.hidden).toBe(false);
    expect(pop.getAttribute("role")).toBe("listbox");
    expect(ta.getAttribute("aria-expanded")).toBe("true");
    expect(ta.getAttribute("aria-controls")).toBe(pop.id);
    expect(ta.getAttribute("aria-activedescendant")).toBe(`${pop.id}-opt-0`);

    // Modified Enter keys (Cmd+Enter / Ctrl+Enter / Shift+Enter) must pass through untouched
    for (const init of [
      { metaKey: true },
      { ctrlKey: true },
      { shiftKey: true },
    ]) {
      const ev = new win.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        ...init,
      }) as unknown as KeyboardEvent;
      ta.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
      expect(pop.hidden).toBe(false);
    }

    // Empty match switches popover role to status (valid ARIA without orphan option elements)
    ta.value = "@nobody_matches_xyz";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new win.Event("input") as unknown as Event);
    expect(pop.hidden).toBe(false);
    expect(pop.getAttribute("role")).toBe("status");
    expect(ta.getAttribute("aria-expanded")).toBe("false");
    expect(ta.hasAttribute("aria-activedescendant")).toBe(false);

    // Non-primary mousedown (button: 2) is ignored, while click fallback still selects
    ta.value = "@ali";
    ta.selectionStart = ta.value.length;
    ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new win.Event("input") as unknown as Event);
    const aliceOpt = host.querySelector<HTMLButtonElement>(
      '[data-mention-option="alice@example.com"]',
    )!;
    aliceOpt.dispatchEvent(
      new win.MouseEvent("mousedown", {
        button: 2,
        bubbles: true,
        cancelable: true,
      }) as unknown as MouseEvent,
    );
    expect(pop.hidden).toBe(false);
    aliceOpt.dispatchEvent(
      new win.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
      }) as unknown as MouseEvent,
    );
    expect(pop.hidden).toBe(true);
    expect(ta.value).toBe("@alice@example.com ");
    ctrl.destroy();

    // Controller instantiated while textarea & host are detached (edit panel pattern) still syncs ARIA once mounted
    const detachedTa = win.document.createElement("textarea") as unknown as HTMLTextAreaElement;
    const detachedHost = win.document.createElement("div") as unknown as HTMLElement;
    const deferredMountCtrl = new MentionPopoverController({
      textarea: detachedTa,
      host: detachedHost,
      t,
      getMembers: () => makeMembers(),
      isDisabled: () => false,
    });
    win.document.body.append(detachedTa as unknown as never, detachedHost as unknown as never);
    detachedTa.value = "@ali";
    detachedTa.selectionStart = detachedTa.value.length;
    detachedTa.selectionEnd = detachedTa.value.length;
    detachedTa.dispatchEvent(new win.Event("input") as unknown as Event);
    const deferredPop = detachedHost.querySelector<HTMLElement>("[data-mention-popover]")!;
    expect(detachedTa.getAttribute("aria-controls")).toBe(deferredPop.id);
    expect(detachedTa.getAttribute("aria-activedescendant")).toBe(`${deferredPop.id}-opt-0`);
    deferredMountCtrl.destroy();

    // Unknown or Object.prototype property icon name returns null instead of empty icon span
    const tabsHost = renderProjectViewTabs({
      i18n: makeI18n("en"),
      tabs: [
        {
          id: "vtb_00000000000000000000000099" as ProjectViewTabId,
          workspaceId: WS_ID,
          projectId: PRJ_ID,
          name: "Proto Tab",
          viewKind: "list",
          position: 1,
          layout: normalizeViewLayout({}, "section"),
          filters: {},
          isDefault: false,
          icon: "toString",
          version: 1,
          createdBy: USR_ADMIN,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
        } satisfies ProjectViewTabDto,
      ],
      activeView: "list",
      activeCustomTabId: null,
      canManage: true,
      loading: false,
      error: "",
      formOpen: false,
      nameDraft: "",
      kindDraft: "list",
      iconDraft: "",
      saveFilters: false,
      makeDefault: false,
      renamingTabId: null,
      renameDraft: "",
      renameIconDraft: "",
      submitting: false,
      onSelectBuiltin: () => undefined,
      onSelectTab: () => undefined,
      onToggleForm: () => undefined,
      onNameChange: () => undefined,
      onKindChange: () => undefined,
      onIconChange: () => undefined,
      onSaveFiltersChange: () => undefined,
      onMakeDefaultChange: () => undefined,
      onSubmit: () => undefined,
      onCancelForm: () => undefined,
      onStartRename: () => undefined,
      onRenameDraftChange: () => undefined,
      onRenameIconChange: () => undefined,
      onRenameSubmit: () => undefined,
      onCancelRename: () => undefined,
      onMove: () => undefined,
      onMakeDefault: () => undefined,
      onDelete: () => undefined,
    });
    expect(tabsHost.querySelector('[data-view-tab-icon="toString"]')).toBeNull();

    // startInput blur to clearStartBtn via Tab keeps edit mode alive until blurring elsewhere
    resetTaskListState();
    const listHost = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.append(listHost as unknown as never);
    listHost.replaceChildren(
      renderTaskListView({
        project: makeProject("admin"),
        tasks: [makeTask({ id: TSK_1, title: "Date Task", startOn: "2026-12-05" })],
        sections: [
          {
            id: SEC_1,
            workspaceId: WS_ID,
            projectId: PRJ_ID,
            name: "Default",
            sortOrder: "00010",
            createdBy: USR_ADMIN,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            version: 1,
          } satisfies ProjectSectionDto,
        ],
        i18n: makeI18n("en"),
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
      }),
    );
    listHost
      .querySelector<HTMLButtonElement>(`[data-inline-edit-start="${TSK_1}"]`)!
      .click();
    const startInput = listHost.querySelector<HTMLInputElement>(
      `[data-inline-start-input="${TSK_1}"]`,
    )!;
    const clearStartBtn = listHost.querySelector<HTMLButtonElement>(
      `[data-inline-clear-start="${TSK_1}"]`,
    )!;
    expect(startInput).not.toBeNull();
    startInput.dispatchEvent(
      new win.FocusEvent("blur", { relatedTarget: clearStartBtn as never }) as unknown as FocusEvent,
    );
    expect(
      listHost.querySelector(`[data-inline-start-input="${TSK_1}"]`),
    ).not.toBeNull();
    clearStartBtn.dispatchEvent(
      new win.FocusEvent("blur", { relatedTarget: null }) as unknown as FocusEvent,
    );
    expect(
      listHost.querySelector(`[data-inline-start-input="${TSK_1}"]`),
    ).toBeNull();
  });
});
