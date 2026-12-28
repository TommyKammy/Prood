import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CONTRACT_VERSION,
  type AttachmentDto,
  type MeResponse,
  type ProjectDto,
  type ProjectSectionDto,
  type TaskDependencyDto,
  type TaskDto,
} from "@prood/contracts";
import type {
  AttachmentId,
  MembershipId,
  ProjectId,
  ProjectViewTabId,
  SectionId,
  StatusId,
  TaskDependencyId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { renderProjectSidebar } from "../../apps/web/src/project-sidebar.js";
import type { ProodShellElement } from "../../apps/web/src/shell.js";
import { ShellWorkspaceRuntime } from "../../apps/web/src/shell-workspace.js";
import {
  invalidateProjectMembersCache,
  loadProjectMembersCached,
  peekProjectMembersCached,
} from "../../apps/web/src/task-api.js";
import {
  renderBoardView,
  resetBoardViewState,
} from "../../apps/web/src/task-board.js";
import {
  renderTaskListView,
  resetTaskListState,
} from "../../apps/web/src/task-list.js";
import { TaskPaneController } from "../../apps/web/src/task-pane.js";
import { TaskPaneCommentsSection } from "../../apps/web/src/task-pane/comments-section.js";
import type { TaskPaneSectionHost } from "../../apps/web/src/task-pane/types.js";
import { WorkspaceRealtimeBridge } from "../../apps/web/src/workspace/realtime-bridge.js";
import { handleWorkspaceKeydown } from "../../apps/web/src/workspace/shortcuts.js";

const WS_1 = "wks_00000000000000000000000001" as WorkspaceId;
const PRJ_1 = "prj_00000000000000000000000001" as ProjectId;
const PRJ_2 = "prj_00000000000000000000000002" as ProjectId;
const STS_1 = "sts_00000000000000000000000001" as StatusId;
const STS_2 = "sts_00000000000000000000000002" as StatusId;
const SEC_1 = "sec_00000000000000000000000001" as SectionId;
const SEC_2 = "sec_00000000000000000000000002" as SectionId;
const USR_1 = "usr_00000000000000000000000001" as UserId;
const USR_2 = "usr_00000000000000000000000002" as UserId;
const TSK_1 = "tsk_00000000000000000000000001" as TaskPublicId;
const TSK_2 = "tsk_00000000000000000000000002" as TaskPublicId;
const TSK_3 = "tsk_00000000000000000000000003" as TaskPublicId;

function makeI18n() {
  return createI18n({
    locale: "en",
    catalogs: { en: { ...shellEnMessages, ...viewsEnMessages } },
  });
}

function makeProject(myRole: ProjectDto["myRole"] = "member"): ProjectDto {
  return {
    id: PRJ_1,
    workspaceId: WS_1,
    kind: "general",
    visibility: "workspace",
    name: "Hardening UI",
    description: "",
    color: null,
    icon: null,
    projectStatus: null,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    statuses: [
      { id: STS_1, projectId: PRJ_1, name: "Todo", category: "todo", position: 10 },
      { id: STS_2, projectId: PRJ_1, name: "Done", category: "done", position: 20 },
    ],
    devSettings: null,
    myRole,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
}

function makeSections(): ProjectSectionDto[] {
  return [
    {
      id: SEC_1,
      workspaceId: WS_1,
      projectId: PRJ_1,
      name: "Section One",
      sortOrder: "a0",
      version: 3,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    {
      id: SEC_2,
      workspaceId: WS_1,
      projectId: PRJ_1,
      name: "Section Two",
      sortOrder: "a1",
      version: 2,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  ];
}

function makeTask(overrides: Partial<TaskDto> & { id: TaskPublicId; title: string }): TaskDto {
  return {
    workspaceId: WS_1,
    projectId: PRJ_1,
    effectiveProjectId: PRJ_1,
    parentTaskId: null,
    statusId: STS_1,
    sectionId: SEC_1,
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
    position: 10,
    sortOrder: "a0",
    taskKind: "task",
    progress: 0,
    approvalStatus: null,
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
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
  vi.stubGlobal("Node", win.Node);
  vi.stubGlobal("customElements", win.customElements);
  vi.stubGlobal("localStorage", win.localStorage);
  return { win, doc };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeRuntimeStub(doc: Document, i18n: ReturnType<typeof makeI18n>) {
  const hostEl = doc.createElement("div") as unknown as ProodShellElement;
  Object.assign(hostEl, {
    i18n,
    authState: "authenticated",
    sessionProfile: null,
    loginFormEl: null,
    ensureViewMessages: async () => {},
    ensureMountNodes: () => {},
    setLocale: async () => {},
    refreshSession: async () => {},
  });
  doc.body.appendChild(hostEl as unknown as Node);
  return new ShellWorkspaceRuntime(hostEl);
}

afterEach(() => {
  resetTaskListState();
  resetBoardViewState();
  invalidateProjectMembersCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Stage 4.5 Hardening-4.5b Frontend", () => {
  it("C-1: resets workspace/view state on same-WS user switch and cancels queued task-list mutations on viewer demotion", async () => {
    const { win, doc } = setupDom();
    const i18n = makeI18n();
    const tasks = [
      makeTask({ id: TSK_1, title: "Alpha", sortOrder: "a0" }),
      makeTask({ id: TSK_2, title: "Beta", sortOrder: "a1" }),
    ];
    const sections = makeSections();

    let resolvePatch: ((res: Response) => void) | null = null;
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        fetchCalls.push(`${init?.method ?? "GET"} ${url}`);
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/members`)) {
          return Promise.resolve(
            jsonResponse({
              contractVersion: CONTRACT_VERSION,
              members: [
                {
                  userId: USR_1,
                  displayName: "Alice",
                  email: "alice@example.com",
                  projectRole: "member",
                },
              ],
            }),
          );
        }
        if (url.endsWith(`/api/v1/tasks/${TSK_1}`) && init?.method === "PATCH") {
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve;
          });
        }
        return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION }));
      }),
    );

    const onRefresh = vi.fn();
    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const list1 = renderTaskListView({
      project: makeProject("member"),
      tasks,
      sections,
      i18n,
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
      onRefresh,
    });
    host.appendChild(list1);

    // Select TSK_1, start subtask draft, start section quick draft, and fire a mutation
    host.querySelector<HTMLInputElement>(`[data-list-gutter="${TSK_1}"]`)!.click();
    host.querySelector<HTMLButtonElement>(`[data-inline-add-subtask="${TSK_1}"]`)!.click();
    const subInput = host.querySelector<HTMLInputElement>(`[data-inline-subtask-input="${TSK_1}"]`)!;
    subInput.value = "Draft Sub";
    subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    host.querySelector<HTMLButtonElement>(`[data-section-quick-open="${SEC_1}"]`)!.click();
    const quickInput = host.querySelector<HTMLInputElement>(`[data-section-quick-add="${SEC_1}"]`)!;
    quickInput.value = "Quick Draft";
    quickInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);

    host.querySelector<HTMLButtonElement>(`[data-task-complete-toggle="${TSK_1}"]`)!.click();
    host.querySelector<HTMLButtonElement>(`[data-bulk-complete]`)!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchCalls.some((c) => c.startsWith("PATCH "))).toBe(true);

    // Demote user to viewer while PATCH is still in flight
    const viewerList = renderTaskListView({
      project: makeProject("viewer"),
      tasks,
      sections,
      i18n,
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
      onRefresh,
    });
    host.replaceChildren(viewerList);

    (resolvePatch as ((res: Response) => void) | null)?.(
      jsonResponse({ contractVersion: CONTRACT_VERSION, task: tasks[0] }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(onRefresh).not.toHaveBeenCalled();
    expect(fetchCalls.some((c) => c.includes("/bulk"))).toBe(false);

    // Re-promote to member: old subtask & quick-add drafts must have been wiped on demotion
    const memberAgain = renderTaskListView({
      project: makeProject("member"),
      tasks,
      sections,
      i18n,
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
      onRefresh,
    });
    host.replaceChildren(memberAgain);
    expect(host.querySelector(`[data-inline-subtask-input="${TSK_1}"]`)).toBeNull();
    host.querySelector<HTMLButtonElement>(`[data-section-quick-open="${SEC_1}"]`)!.click();
    expect(
      host.querySelector<HTMLInputElement>(`[data-section-quick-add="${SEC_1}"]`)?.value,
    ).toBe("");

    // WorkspaceRealtimeBridge closes and reconnects on same-WS user switch
    const openedUrls: string[] = [];
    let closedCount = 0;
    class FakeEventSource {
      static CLOSED = 2;
      readyState = 1;
      constructor(url: string) {
        openedUrls.push(url);
      }
      addEventListener() {}
      close() {
        closedCount += 1;
        this.readyState = 2;
      }
    }
    vi.stubGlobal("EventSource", FakeEventSource);
    const bridge = new WorkspaceRealtimeBridge({
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      getTasks: () => tasks,
      setTasks: () => {},
      reloadWorkspace: () => {},
      reloadProject: () => {},
      refreshSession: () => {},
      formatTaskNotice: (t) => t,
      onTaskChange: () => undefined,
      onResync: () => {},
      isStillAuthenticatedFor: () => true,
    });
    bridge.sync(WS_1, USR_1);
    await vi.waitFor(() => {
      expect(openedUrls.length).toBe(1);
    });
    bridge.sync(WS_1, USR_2);
    expect(closedCount).toBeGreaterThanOrEqual(1);
    expect(openedUrls.length).toBe(2);
    bridge.close();

    // Shell same-WS user switch clears member cache
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.includes("/members")) {
          return Promise.resolve(
            // Empty results are not cached. Seed this check independently of row selection.
            jsonResponse({
              contractVersion: CONTRACT_VERSION,
              members: [{ userId: USR_1, displayName: "U1", email: "u1@example.com", projectRole: "member" }],
            }),
          );
        }
        return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION }));
      }),
    );
    const runtime = makeRuntimeStub(doc, i18n);
    vi.spyOn(
      runtime as unknown as {
        loadWorkspaceData: (w: WorkspaceId) => Promise<void>;
      },
      "loadWorkspaceData",
    ).mockResolvedValue(undefined);
    await runtime.applySession({
      contractVersion: CONTRACT_VERSION,
      user: { id: USR_1, email: "u1@example.com", displayName: "U1" },
      memberships: [
        {
          membershipId: "mem_00000000000000000000000001" as MembershipId,
          workspaceId: WS_1,
          workspaceSlug: "ws1",
          workspaceName: "WS1",
          role: "admin",
        },
      ],
    });
    await loadProjectMembersCached(PRJ_1);
    expect(peekProjectMembersCached(PRJ_1)?.fresh).toBe(true);
    await runtime.applySession({
      contractVersion: CONTRACT_VERSION,
      user: { id: USR_2, email: "u2@example.com", displayName: "U2" },
      memberships: [
        {
          membershipId: "mem_00000000000000000000000002" as MembershipId,
          workspaceId: WS_1,
          workspaceSlug: "ws1",
          workspaceName: "WS1",
          role: "member",
        },
      ],
    });
    expect(peekProjectMembersCached(PRJ_1)).toBeNull();
  });

  it("C-2 & M-7 & L-5: enforces Board sectionsBlocked guards, section delete expectedVersion + cancel, maxlength 80, and moveToStatus step-2 failure refresh", async () => {
    const { win, doc } = setupDom();
    const i18n = makeI18n();
    const sections = makeSections();
    const tasks = [
      makeTask({ id: TSK_1, title: "Card A", sortOrder: "a0" }),
      makeTask({ id: TSK_2, title: "Card B", sortOrder: "a1" }),
    ];

    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url, method, body });
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/sections/${SEC_1}`) && method === "DELETE") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, deleted: true }),
          );
        }
        if (url.endsWith(`/api/v1/tasks/${TSK_1}`) && method === "PATCH") {
          return Promise.resolve(
            jsonResponse({
              contractVersion: CONTRACT_VERSION,
              task: { ...tasks[0]!, statusId: STS_2, version: 2 },
            }),
          );
        }
        if (url.endsWith(`/api/v1/tasks/${TSK_1}/reorder`) && method === "POST") {
          return Promise.resolve(
            jsonResponse(
              {
                contractVersion: CONTRACT_VERSION,
                error: { code: "CONFLICT", messageKey: "error.conflict" },
              },
              409,
            ),
          );
        }
        return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION }));
      }),
    );

    const blockedBoard = renderBoardView({
      project: makeProject("member"),
      tasks,
      sections,
      sectionsLoadError: "Failed to load sections",
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "section" },
      onSelectTask: () => {},
      onRefresh: () => {},
    });
    const upBtn = blockedBoard.querySelector<HTMLButtonElement>(`[data-board-move-up="${TSK_2}"]`)!;
    const downBtn = blockedBoard.querySelector<HTMLButtonElement>(`[data-board-move-down="${TSK_1}"]`)!;
    expect(upBtn.disabled).toBe(true);
    expect(downBtn.disabled).toBe(true);
    expect(blockedBoard.querySelector("[data-board-quick-add]")).toBeNull();
    downBtn.disabled = false;
    downBtn.click();
    expect(calls.length).toBe(0);

    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const onRefresh = vi.fn();
    const board = renderBoardView({
      project: makeProject("member"),
      tasks,
      sections,
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "section" },
      onSelectTask: () => {},
      onRefresh,
    });
    host.appendChild(board);

    board.querySelector<HTMLButtonElement>(`[data-board-delete-section="${SEC_1}"]`)!.click();
    const cancelDel = host.querySelector<HTMLButtonElement>(`[data-board-cancel-delete-section="${SEC_1}"]`);
    expect(cancelDel).not.toBeNull();
    cancelDel!.click();
    expect(host.querySelector(`[data-board-confirm-delete-section="${SEC_1}"]`)).toBeNull();

    host.querySelector<HTMLButtonElement>(`[data-board-delete-section="${SEC_1}"]`)!.click();
    host.querySelector<HTMLButtonElement>(`[data-board-confirm-delete-section="${SEC_1}"]`)!.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(calls[0]).toMatchObject({
      method: "DELETE",
      body: { expectedVersion: 3 },
    });

    host.querySelector<HTMLButtonElement>("[data-board-add-section]")!.click();
    expect(
      host.querySelector<HTMLInputElement>("[data-board-add-section-input]")?.getAttribute("maxlength"),
    ).toBe("80");

    const tDone = makeTask({ id: TSK_3, title: "Done Card", statusId: STS_2, sortOrder: "a0" });
    const statusBoardWithDone = renderBoardView({
      project: makeProject("member"),
      tasks: [...tasks, tDone],
      sections,
      i18n,
      selectedTaskId: null,
      layout: { groupBy: "status" },
      onSelectTask: () => {},
      onRefresh,
    });
    host.replaceChildren(statusBoardWithDone);
    const refreshBefore = onRefresh.mock.calls.length;
    const card1 = host.querySelector<HTMLElement>(`[data-board-card="${TSK_1}"]`)!;
    const card3 = host.querySelector<HTMLElement>(`[data-board-card="${TSK_3}"]`)!;
    card1.dispatchEvent(new win.Event("dragstart", { bubbles: true }) as unknown as Event);
    card3.dispatchEvent(new win.Event("drop", { bubbles: true }) as unknown as Event);
    await new Promise((r) => setTimeout(r, 25));
    expect(calls.some((c) => c.url.endsWith(`/api/v1/tasks/${TSK_1}/reorder`))).toBe(true);
    expect(onRefresh.mock.calls.length).toBeGreaterThan(refreshBefore);
  });

  it("H-6: avoids full-workspace reload on non-active section SSE events and avoids duplicate GET /sections", () => {
    const { doc } = setupDom();
    const runtime = makeRuntimeStub(doc, makeI18n()) as unknown as {
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeView: string;
      loadWorkspaceData: (wsId: WorkspaceId, silent?: boolean) => Promise<void>;
      loadProjectData: (pid: ProjectId) => Promise<void>;
      realtimeBridge: WorkspaceRealtimeBridge;
      taskPane: unknown;
    };

    runtime.activeWorkspaceId = WS_1;
    runtime.activeProjectId = PRJ_1;
    runtime.activeView = "dashboard";
    const reloadWsSpy = vi
      .spyOn(runtime, "loadWorkspaceData")
      .mockResolvedValue(undefined);
    const reloadPrjSpy = vi
      .spyOn(runtime, "loadProjectData")
      .mockResolvedValue(undefined);

    const bridge = runtime.realtimeBridge as unknown as {
      callbacks: {
        onTaskChange: (ev: Record<string, unknown>) => "reload" | undefined;
      };
    };
    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.created",
        projectId: PRJ_2,
      }),
    ).toBeUndefined();
    expect(reloadWsSpy).not.toHaveBeenCalled();
    expect(reloadPrjSpy).not.toHaveBeenCalled();

    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.updated",
        projectId: PRJ_1,
      }),
    ).toBeUndefined();

    const refreshSectionsMock = vi.fn();
    const syncFromServerMock = vi.fn().mockResolvedValue(undefined);
    (
      runtime as unknown as {
        taskPane: {
          refreshSections: typeof refreshSectionsMock;
          syncFromServer: typeof syncFromServerMock;
          handleRealtimeEvent: () => void;
        };
      }
    ).taskPane = {
      refreshSections: refreshSectionsMock,
      syncFromServer: syncFromServerMock,
      handleRealtimeEvent: () => {},
    };
    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.deleted",
        projectId: PRJ_1,
      }),
    ).toBeUndefined();
    expect(refreshSectionsMock).toHaveBeenCalledTimes(1);
    expect(syncFromServerMock).toHaveBeenCalledTimes(1);

    runtime.activeView = "timeline";
    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.deleted",
        projectId: PRJ_1,
      }),
    ).toBe("reload");

    runtime.activeView = "calendar";
    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.deleted",
        projectId: PRJ_1,
      }),
    ).toBe("reload");

    refreshSectionsMock.mockClear();
    runtime.activeView = "list";
    expect(
      bridge.callbacks.onTaskChange({
        eventType: "project.section.created",
        projectId: PRJ_1,
      }),
    ).toBe("reload");
    expect(refreshSectionsMock).not.toHaveBeenCalled();
  });

  it("H-7 & H-4 UI & L-6: guards dirty TaskPane Escape, IME Escape, modal dialog capture Escape, APG menu nav, subtask sectionId, dep/attachment duplicate clicks, and sidebar resize cleanup", async () => {
    const { win, doc } = setupDom();
    const i18n = makeI18n();

    const closeTaskPane = vi.fn();
    const onUnsavedEscape = vi.fn();
    handleWorkspaceKeydown(
      new win.KeyboardEvent("keydown", { key: "Escape", cancelable: true }) as unknown as KeyboardEvent,
      {
        isAuthenticated: true,
        isSpecialRoute: false,
        hasActiveWorkspace: true,
        hasVisibleTaskPane: true,
        hasUnsavedTaskPane: true,
        hasTaskPane: true,
        activeTaskId: TSK_1,
        getNavigableTasks: () => [],
        openSearch: () => {},
        closeTaskPane,
        onUnsavedTaskPaneEscape: onUnsavedEscape,
        switchView: () => {},
        moveTaskSelection: () => {},
        openTaskPane: () => {},
      },
    );
    expect(closeTaskPane).not.toHaveBeenCalled();
    expect(onUnsavedEscape).toHaveBeenCalledTimes(1);

    let cleared = 0;
    const fakeHost = {
      element: doc.createElement("div"),
      opts: { taskId: TSK_1 } as unknown as TaskPaneSectionHost["opts"],
      t: i18n.t,
      getProject: () => makeProject(),
      getState: () => null,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      isDraftDirty: () => false,
      isMoving: () => false,
      setError: () => {},
      setNotice: () => {},
      renderBanners: () => {},
      refreshTimeline: () => {},
      syncFromServer: async () => {},
    } as TaskPaneSectionHost;
    const slot = doc.createElement("div");
    slot.setAttribute("data-task-pane-comment-actions-host", "");
    fakeHost.element.appendChild(slot);
    const comments = new TaskPaneCommentsSection(fakeHost);
    (comments as unknown as { editingCommentId: string | null }).editingCommentId = "cmt_1";
    (comments as unknown as { clearActionPanels: () => void }).clearActionPanels = () => {
      cleared += 1;
      (comments as unknown as { editingCommentId: string | null }).editingCommentId = null;
    };
    comments.renderActionsHost();
    const editArea = slot.querySelector<HTMLTextAreaElement>("[data-task-pane-comment-edit-input]")!;
    editArea.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true }) as unknown as Event,
    );
    expect(cleared).toBe(0);
    editArea.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", isComposing: false, cancelable: true }) as unknown as Event,
    );
    expect(cleared).toBe(1);

    const parentTask = makeTask({ id: TSK_1, title: "Parent Task", sectionId: SEC_2 });
    const reqLog: Array<{ url: string; method: string; body?: unknown }> = [];
    let resolveDepDelete: ((res: Response) => void) | null = null;
    let resolveAttDelete: ((res: Response) => void) | null = null;
    const dep: TaskDependencyDto = {
      id: "dep_00000000000000000000000001" as TaskDependencyId,
      workspaceId: WS_1,
      blockerTaskId: TSK_2,
      blockedTaskId: TSK_1,
      blockerTitle: "Blocker",
      blockedTitle: "Parent Task",
      blockerIssueKey: null,
      blockedIssueKey: null,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const att: AttachmentDto = {
      id: "att_00000000000000000000000001" as AttachmentId,
      workspaceId: WS_1,
      projectId: PRJ_1,
      ownerType: "task",
      ownerId: TSK_1,
      filename: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
      sha256: "0".repeat(64),
      isInlineImage: false,
      url: "/att/spec.txt",
      uploadedBy: USR_1,
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      deletedAt: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        reqLog.push({ url, method, body });
        if (url.endsWith(`/api/v1/tasks/${TSK_1}`) && method === "GET") {
          return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, task: parentTask }));
        }
        if (url.includes("/dependencies") && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, blockers: [dep], blocking: [] }),
          );
        }
        if (url.includes(`/dependencies/${dep.id}`) && method === "DELETE") {
          return new Promise<Response>((r) => {
            resolveDepDelete = r;
          });
        }
        if (url.endsWith("/subtasks")) {
          return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, subtasks: [] }));
        }
        if (url.includes("/attachments") && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, attachments: [att] }),
          );
        }
        if (url.endsWith(`/api/v1/attachments/${att.id}`) && method === "DELETE") {
          return new Promise<Response>((r) => {
            resolveAttDelete = r;
          });
        }
        if (
          url.includes("/approvals") ||
          url.includes("/due-change-requests") ||
          url.includes("/comments") ||
          url.includes("/timeline")
        ) {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, approvals: [], requests: [], items: [], comments: [] }),
          );
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/tasks`) && method === "GET") {
          return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] }));
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/tasks`) && method === "POST") {
          return Promise.resolve(
            jsonResponse(
              {
                contractVersion: CONTRACT_VERSION,
                task: makeTask({ id: TSK_3, title: "Child", parentTaskId: TSK_1, sectionId: SEC_2 }),
              },
              201,
            ),
          );
        }
        if (url.endsWith("/members")) {
          return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, members: [] }));
        }
        return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, sections: makeSections() }));
      }),
    );

    const pane = new TaskPaneController({
      taskId: TSK_1,
      project: makeProject("member"),
      projects: [makeProject("member"), { ...makeProject("member"), id: PRJ_2, name: "Other" }],
      getSections: () => makeSections(),
      i18n,
      canWrite: true,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    doc.body.appendChild(pane.element);
    await new Promise((r) => setTimeout(r, 30));

    pane.element.querySelector<HTMLButtonElement>("[data-task-pane-more]")!.click();
    const menu = pane.element.querySelector<HTMLElement>("[data-task-pane-more-menu]")!;
    expect(menu.hidden).toBe(false);
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(doc.activeElement).toBe(items[0]);
    menu.dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }) as unknown as Event);
    expect(doc.activeElement).toBe(items[1]);
    menu.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Home", bubbles: true }) as unknown as Event);
    expect(doc.activeElement).toBe(items[0]);
    menu.dispatchEvent(new win.KeyboardEvent("keydown", { key: "End", bubbles: true }) as unknown as Event);
    expect(doc.activeElement).toBe(items[items.length - 1]);

    const openDialog = doc.createElement("dialog");
    openDialog.setAttribute("open", "");
    const dialogBtn = doc.createElement("button");
    openDialog.appendChild(dialogBtn);
    doc.body.appendChild(openDialog);
    dialogBtn.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
    );
    expect(menu.hidden).toBe(false);
    openDialog.remove();
    items[0]!.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
    );
    expect(menu.hidden).toBe(true);

    const subInput = pane.element.querySelector<HTMLInputElement>("[data-task-pane-subtask-title]")!;
    subInput.value = "Sub With Section";
    subInput.dispatchEvent(new win.Event("input", { bubbles: true }) as unknown as Event);
    pane.element
      .querySelector<HTMLFormElement>("[data-task-pane-subtask-form]")!
      .dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    await new Promise((r) => setTimeout(r, 15));
    const subCreateReq = reqLog.find(
      (r) => r.method === "POST" && r.url.endsWith(`/api/v1/projects/${PRJ_1}/tasks`),
    );
    expect(subCreateReq?.body).toMatchObject({
      title: "Sub With Section",
      parentTaskId: TSK_1,
      sectionId: SEC_2,
    });

    const depDelBtn = pane.element.querySelector<HTMLButtonElement>(`[data-task-pane-dep-remove="${dep.id}"]`)!;
    depDelBtn.click();
    expect(
      pane.element.querySelector<HTMLButtonElement>(`[data-task-pane-dep-remove="${dep.id}"]`)?.disabled,
    ).toBe(true);
    depDelBtn.click();
    expect(reqLog.filter((r) => r.method === "DELETE" && r.url.includes(dep.id)).length).toBe(1);
    (resolveDepDelete as ((res: Response) => void) | null)?.(
      jsonResponse({ contractVersion: CONTRACT_VERSION }),
    );

    const attDelBtn = pane.element.querySelector<HTMLButtonElement>(`[data-attachment-delete="${att.id}"]`)!;
    attDelBtn.click();
    expect(
      pane.element.querySelector<HTMLButtonElement>(`[data-attachment-delete="${att.id}"]`)?.disabled,
    ).toBe(true);
    attDelBtn.click();
    expect(reqLog.filter((r) => r.method === "DELETE" && r.url.includes(att.id)).length).toBe(1);
    (resolveAttDelete as ((res: Response) => void) | null)?.(
      jsonResponse({ contractVersion: CONTRACT_VERSION }),
    );
    pane.destroy();

    const removeSpy = vi.spyOn(win, "removeEventListener");
    const sidebar = renderProjectSidebar({
      i18n,
      role: "admin",
      projects: [makeProject()],
      activeProjectId: PRJ_1,
      pendingDevRetry: false,
      newProjectOpen: false,
      newProjectName: "",
      newProjectVisibility: "workspace",
      newProjectEnableDev: false,
      newProjectPrefix: "",
      creatingProject: false,
      newProjectError: "",
      workspaceDevEnabled: false,
      sidebarCollapsed: false,
      sidebarWidth: 240,
      onToggleNewProject: () => {},
      onSelectProject: () => {},
      onNewProjectSubmit: () => {},
      onCancelNewProject: () => {},
      onNameChange: () => {},
      onVisibilityChange: () => {},
      onDevToggle: () => {},
      onPrefixChange: () => {},
    });
    const resizer = sidebar.querySelector<HTMLElement>("[data-sidebar-resize-handle]")!;
    resizer.dispatchEvent(new win.Event("pointerdown", { bubbles: true }) as unknown as Event);
    win.dispatchEvent(new win.Event("pointerup"));
    const removedTypes = removeSpy.mock.calls.map((c) => c[0]);
    expect(removedTypes).toContain("pointermove");
    expect(removedTypes).toContain("pointerup");
    expect(removedTypes).toContain("pointercancel");
  });

  it("M-6 & M-9 & L-5: scopes subtasks per group, resets bulkConfirmDelete, dismisses Columns popover, localizes chips, supports List keyboard reorder, and populates cold memberCache inline", async () => {
    const { win, doc } = setupDom();
    const i18n = makeI18n();
    const sections = makeSections();
    const parentInSec1 = makeTask({ id: TSK_1, title: "Parent One", sectionId: SEC_1, sortOrder: "a0" });
    const childInSec2 = makeTask({
      id: TSK_2,
      title: "Child In Two",
      parentTaskId: TSK_1,
      sectionId: SEC_2,
      sortOrder: "a1",
    });
    const siblingInSec1 = makeTask({ id: TSK_3, title: "Sibling One", sectionId: SEC_1, sortOrder: "a2" });

    let memberReqResolve: ((res: Response) => void) | null = null;
    const postReorders: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/members`)) {
          return new Promise<Response>((r) => {
            memberReqResolve = r;
          });
        }
        if (method === "POST" && url.endsWith("/reorder")) {
          postReorders.push({ url, body: JSON.parse(String(init?.body)) });
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, task: siblingInSec1 }),
          );
        }
        return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION }));
      }),
    );

    const host = doc.createElement("div");
    doc.body.appendChild(host);
    const list = renderTaskListView({
      project: makeProject("member"),
      tasks: [parentInSec1, childInSec2, siblingInSec1],
      sections,
      i18n,
      filters: {
        status: "",
        section: "",
        assignee: "me",
        createdBy: "me",
        dueBucket: "next_7_days",
        completion: "incomplete",
        includeSubtasks: true,
        asOfDate: "",
      },
      layout: { groupBy: "section", sortBy: "manual", hiddenColumns: [] },
      draftTitle: "",
      draftStatusId: STS_1,
      creating: false,
      createError: "",
      createNotice: "",
      loadError: "",
      highlightedTaskId: null,
      onDraftChange: () => {},
      onSubmitCreate: () => {},
    });
    host.appendChild(list);

    const sec1Group = host.querySelector(`[data-list-group="${SEC_1}"]`)!;
    expect(sec1Group.querySelector(`[data-subtask-toggle="${TSK_1}"]`)).toBeNull();

    host.querySelector<HTMLButtonElement>('[data-list-tool="filter"]')!.click();
    expect(host.querySelector(`[data-filter-chip="dueBucket"]`)?.textContent).toContain("Next 7 days");
    expect(host.querySelector(`[data-filter-chip="completion"]`)?.textContent).toContain("Incomplete");
    expect(host.querySelector(`[data-filter-chip="assignee"]`)?.textContent).toContain("Me");
    expect(host.querySelector(`[data-filter-chip="createdBy"]`)?.textContent).toContain("Created by: Me");

    host.querySelector<HTMLInputElement>(`[data-list-gutter="${TSK_1}"]`)!.click();
    host.querySelector<HTMLButtonElement>("[data-bulk-delete]")!.click();
    expect(host.querySelector("[data-bulk-delete]")?.textContent).toBe("Confirm delete");
    host.querySelector<HTMLInputElement>(`[data-list-gutter="${TSK_3}"]`)!.click();
    expect(host.querySelector("[data-bulk-delete]")?.textContent).toBe("Delete");

    host.querySelector<HTMLButtonElement>("[data-list-columns-toggle]")!.click();
    expect(host.querySelector<HTMLElement>("[data-list-columns-menu]")?.hidden).toBe(false);
    doc.body.dispatchEvent(new win.Event("pointerdown", { bubbles: true }) as unknown as Event);
    expect(host.querySelector<HTMLElement>("[data-list-columns-menu]")?.hidden).toBe(true);
    host.querySelector<HTMLButtonElement>("[data-list-columns-toggle]")!.click();
    expect(host.querySelector<HTMLElement>("[data-list-columns-menu]")?.hidden).toBe(false);
    const colDialog = doc.createElement("dialog");
    colDialog.setAttribute("open", "");
    const colDialogBtn = doc.createElement("button");
    colDialog.appendChild(colDialogBtn);
    doc.body.appendChild(colDialog);
    const dlgEsc = new win.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    }) as unknown as Event;
    colDialogBtn.dispatchEvent(dlgEsc);
    expect(dlgEsc.defaultPrevented).toBe(false);
    expect(host.querySelector<HTMLElement>("[data-list-columns-menu]")?.hidden).toBe(false);
    colDialog.remove();
    doc.dispatchEvent(
      new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
    );
    expect(host.querySelector<HTMLElement>("[data-list-columns-menu]")?.hidden).toBe(true);

    host.querySelector<HTMLButtonElement>("[data-add-section-btn]")!.click();
    expect(
      host.querySelector<HTMLInputElement>("[data-add-section-input]")?.getAttribute("maxlength"),
    ).toBe("80");

    host.querySelector<HTMLButtonElement>(`[data-inline-edit-assignee="${TSK_1}"]`)!.click();
    const sel = host.querySelector<HTMLSelectElement>(`[data-inline-assignee-select="${TSK_1}"]`)!;
    expect(sel.options.length).toBe(2);
    (memberReqResolve as ((r: Response) => void) | null)?.(
      jsonResponse({
        contractVersion: CONTRACT_VERSION,
        members: [
          {
            userId: USR_1,
            displayName: "Alice",
            email: "alice@example.com",
            projectRole: "member",
          },
          {
            userId: USR_2,
            displayName: "Bob",
            email: "bob@example.com",
            projectRole: "member",
          },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(Array.from(sel.options).some((opt) => opt.textContent === "Bob")).toBe(true);

    host.querySelector<HTMLButtonElement>(`[data-list-row-actions="${TSK_3}"]`)!.click();
    const moveUp = host.querySelector<HTMLButtonElement>(`[data-list-move-up="${TSK_3}"]`)!;
    expect(moveUp.disabled).toBe(false);
    moveUp.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(postReorders.length).toBe(1);
    expect(postReorders[0]!.url).toContain(TSK_3);
    expect(postReorders[0]!.body).toEqual({
      beforeTaskId: null,
      afterTaskId: TSK_1,
      expectedUpdatedAt: siblingInSec1.updatedAt,
      expectedVersion: siblingInSec1.version,
      expectedAfter: { version: parentInSec1.version, updatedAt: parentInSec1.updatedAt, sortOrder: parentInSec1.sortOrder },
    });
  });

  it("Codex P2 follow-ups: Escape inside More menu closes menu, failed dep/att deletes re-enable controls, cross-project route opens task, and layout save reconciles invalidated reloadViewTabs", async () => {
    const { win, doc } = setupDom();
    const i18n = makeI18n();
    const dep: TaskDependencyDto = {
      id: "dep_00000000000000000000000002" as TaskDependencyId,
      workspaceId: WS_1,
      blockerTaskId: TSK_2,
      blockedTaskId: TSK_1,
      blockerTitle: "Blocker",
      blockedTitle: "Parent Task",
      blockerIssueKey: null,
      blockedIssueKey: null,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    const att: AttachmentDto = {
      id: "att_00000000000000000000000002" as AttachmentId,
      workspaceId: WS_1,
      projectId: PRJ_1,
      ownerType: "task",
      ownerId: TSK_1,
      filename: "fail.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
      sha256: "0".repeat(64),
      isInlineImage: false,
      url: "/att/fail.txt",
      uploadedBy: USR_1,
      version: 1,
      createdAt: "2026-12-01T00:00:00.000Z",
      deletedAt: null,
    };

    let tabGetCount = 0;
    let resolveInFlightTabsGet: ((res: Response) => void) | null = null;
    const savedTab = {
      id: "vtb_00000000000000000000000001" as ProjectViewTabId,
      projectId: PRJ_1,
      workspaceId: WS_1,
      name: "Custom",
      viewKind: "list" as const,
      filters: {
        status: "",
        assignee: "",
        dueBucket: "",
        completion: "all" as const,
        includeSubtasks: true,
        asOfDate: "",
      },
      layout: { groupBy: "section" as const },
      isDefault: false,
      position: 0,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith(`/api/v1/tasks/${TSK_1}`) && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, task: makeTask({ id: TSK_1, title: "Parent" }) }),
          );
        }
        if (url.includes("/dependencies") && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, blockers: [dep], blocking: [] }),
          );
        }
        if (url.includes(`/dependencies/${dep.id}`) && method === "DELETE") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, error: "fail" }, 500),
          );
        }
        if (url.includes("/attachments") && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, attachments: [att] }),
          );
        }
        if (url.endsWith(`/api/v1/attachments/${att.id}`) && method === "DELETE") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, error: "fail" }, 500),
          );
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/tasks`) && method === "GET") {
          return Promise.resolve(jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] }));
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_2}/tasks`) && method === "GET") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [makeTask({ id: TSK_2, projectId: PRJ_2, title: "Task Two" })] }),
          );
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/views`) && method === "GET") {
          tabGetCount += 1;
          if (tabGetCount === 1) {
            return new Promise<Response>((r) => {
              resolveInFlightTabsGet = r;
            });
          }
          return Promise.resolve(
            jsonResponse({
              contractVersion: CONTRACT_VERSION,
              tabs: [{ ...savedTab, version: 2, name: "Renamed Elsewhere" }],
            }),
          );
        }
        if (url.endsWith(`/api/v1/projects/${PRJ_1}/views/${savedTab.id}`) && method === "PATCH") {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, tab: { ...savedTab, version: 2 } }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            contractVersion: CONTRACT_VERSION,
            sections: [],
            approvals: [],
            requests: [],
            items: [],
            comments: [],
            members: [],
            tabs: [],
            devSettings: null,
          }),
        );
      }),
    );

    // 1. Failed dependency and attachment DELETE re-enables buttons for retry
    const pane = new TaskPaneController({
      taskId: TSK_1,
      project: makeProject("member"),
      projects: [makeProject("member")],
      getSections: () => makeSections(),
      i18n,
      canWrite: true,
      onClose: () => {},
      onTaskSaved: () => {},
      onTaskDeleted: () => {},
      onOpenTask: () => {},
      onCopyCreated: () => {},
      onSubtaskCreated: () => {},
    });
    doc.body.appendChild(pane.element);
    await new Promise((r) => setTimeout(r, 25));

    pane.element.querySelector<HTMLButtonElement>(`[data-task-pane-dep-remove="${dep.id}"]`)!.click();
    pane.element.querySelector<HTMLButtonElement>(`[data-attachment-delete="${att.id}"]`)!.click();
    await new Promise((r) => setTimeout(r, 25));
    expect(
      pane.element.querySelector<HTMLButtonElement>(`[data-task-pane-dep-remove="${dep.id}"]`)?.disabled,
    ).toBe(false);
    expect(
      pane.element.querySelector<HTMLButtonElement>(`[data-attachment-delete="${att.id}"]`)?.disabled,
    ).toBe(false);
    pane.destroy();

    // 2. Layout save invalidating in-flight reloadViewTabs resets loading & triggers reconciliation reload
    const runtime = makeRuntimeStub(doc, i18n) as unknown as {
      host: { sessionProfile: MeResponse | null };
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      activeCustomViewTabId: ProjectViewTabId | null;
      projects: ProjectDto[];
      viewTabs: Array<typeof savedTab>;
      viewTabsLoading: boolean;
      applyRouteFromLocation: () => void;
      selectProject: (pid: ProjectId, s?: boolean, p?: boolean, k?: boolean, tab?: ProjectViewTabId | null) => Promise<void>;
      openTaskPane: (taskId: TaskPublicId) => Promise<void>;
      reloadViewTabs: (force?: boolean) => Promise<void>;
      handleViewLayoutChange: (layout: Record<string, unknown>) => Promise<void>;
    };
    runtime.host.sessionProfile = {
      contractVersion: CONTRACT_VERSION,
      user: { id: USR_1, email: "u1@example.com", displayName: "U1" },
      memberships: [
        {
          membershipId: "mem_00000000000000000000000001" as MembershipId,
          workspaceId: WS_1,
          workspaceSlug: "ws1",
          workspaceName: "WS1",
          role: "member",
        },
      ],
    };
    runtime.activeWorkspaceId = WS_1;
    runtime.activeProjectId = PRJ_1;
    runtime.projects = [
      makeProject("member"),
      { ...makeProject("member"), id: PRJ_2, name: "Project Two" },
    ];
    runtime.viewTabs = [savedTab];
    runtime.activeCustomViewTabId = savedTab.id;

    const reloadPromise = runtime.reloadViewTabs(true);
    expect(runtime.viewTabsLoading).toBe(true);
    await runtime.handleViewLayoutChange({ groupBy: "status" });
    (resolveInFlightTabsGet as ((r: Response) => void) | null)?.(
      jsonResponse({ contractVersion: CONTRACT_VERSION, tabs: [savedTab] }),
    );
    await reloadPromise;
    await new Promise((r) => setTimeout(r, 25));
    expect(tabGetCount).toBeGreaterThanOrEqual(2);
    expect(runtime.viewTabsLoading).toBe(false);
    expect(runtime.viewTabs[0]?.name).toBe("Renamed Elsewhere");

    // 3. Cross-project browser history navigation preserves and opens routed taskId
    const openSpy = vi.spyOn(runtime, "openTaskPane").mockResolvedValue(undefined);
    win.history.pushState({}, "", `/?workspace=${WS_1}&project=${PRJ_2}&task=${TSK_2}`);
    runtime.applyRouteFromLocation();
    await new Promise((r) => setTimeout(r, 35));
    expect(openSpy).toHaveBeenCalledWith(TSK_2);

    // 4. Silent loadWorkspaceData after project role change still replaces invalidated project read
    let projectRole: ProjectDto["myRole"] = "member";
    let prj1TaskGets = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url.endsWith(`/api/v1/workspaces/${WS_1}/projects`)) {
          return Promise.resolve(
            jsonResponse({
              contractVersion: CONTRACT_VERSION,
              projects: [makeProject(projectRole)],
            }),
          );
        }
        if (url.endsWith(`/api/v1/workspaces/${WS_1}/settings`)) {
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, settings: { devProjectsEnabled: false } }),
          );
        }
        if (url.startsWith(`/api/v1/projects/${PRJ_1}/tasks`)) {
          prj1TaskGets += 1;
          return Promise.resolve(
            jsonResponse({ contractVersion: CONTRACT_VERSION, tasks: [] }),
          );
        }
        return Promise.resolve(
          jsonResponse({
            contractVersion: CONTRACT_VERSION,
            sections: [],
            tabs: [],
            devSettings: null,
          }),
        );
      }),
    );
    const rt2 = makeRuntimeStub(doc, i18n) as unknown as {
      host: { authState: string; sessionProfile: MeResponse | null };
      activeWorkspaceId: WorkspaceId | null;
      activeProjectId: ProjectId | null;
      projects: ProjectDto[];
      syncAuthorityState: () => boolean;
      loadWorkspaceData: (wsId: WorkspaceId, silent?: boolean) => Promise<void>;
    };
    rt2.host.authState = "authenticated";
    rt2.host.sessionProfile = {
      contractVersion: CONTRACT_VERSION,
      user: { id: USR_1, email: "u1@example.com", displayName: "U1" },
      memberships: [
        {
          membershipId: "mem_00000000000000000000000001" as MembershipId,
          workspaceId: WS_1,
          workspaceSlug: "ws1",
          workspaceName: "WS1",
          role: "member",
        },
      ],
    };
    rt2.activeWorkspaceId = WS_1;
    rt2.activeProjectId = PRJ_1;
    rt2.projects = [makeProject("member")];
    rt2.syncAuthorityState();
    projectRole = "viewer";
    await rt2.loadWorkspaceData(WS_1, true);
    expect(prj1TaskGets).toBeGreaterThanOrEqual(1);
  });
});

describe("Workspace switching", () => {
  const destination = "wks_00000000000000000000000002" as WorkspaceId;
  function setupSwitch() {
    const { doc } = setupDom();
    const runtime = makeRuntimeStub(doc, makeI18n()) as unknown as {
      host: HTMLElement;
      activeWorkspaceId: WorkspaceId;
      activeUserId: UserId;
      activeProjectId: ProjectId | null;
      tabs: { viewTabsError: string; viewTabsLoading: boolean; defaultAppliedForProject: ProjectId | null };
      paneHost: { taskPane: unknown; clearCommentDrafts(): void };
      loadWorkspaceData(id: WorkspaceId): Promise<void>;
      selectWorkspace(id: WorkspaceId): Promise<void>;
      taskFilters: { status: string; section?: string; cf?: unknown[]; completion: string };
      scope: { resetProjectScopedState(options?: { keepFilters: boolean }): void };
      render(): void;
    };
    runtime.activeWorkspaceId = WS_1;
    runtime.activeUserId = USR_1;
    runtime.activeProjectId = PRJ_1;
    vi.spyOn(runtime, "render").mockImplementation(() => {});
    vi.spyOn(runtime, "loadWorkspaceData").mockResolvedValue(undefined);
    return runtime;
  }

  it("preserves routed filters but drops project-specific constraints for a new project", () => {
    const runtime = setupSwitch();
    const filters = { status: "active", section: "section-a", cf: [{}], completion: "incomplete" };
    runtime.taskFilters = filters;
    runtime.scope.resetProjectScopedState({ keepFilters: true });
    expect(runtime.taskFilters).toEqual(filters);
    runtime.scope.resetProjectScopedState();
    expect(runtime.taskFilters).toEqual({ status: "", completion: "incomplete" });
  });

  it("restores the workspace selector when task autosave blocks leaving", async () => {
    const runtime = setupSwitch();
    runtime.host.innerHTML = '<select data-workspace-select><option value="' + WS_1 +
      '">Current</option><option value="' + destination + '">Other</option></select>';
    const select = runtime.host.querySelector("select")!;
    select.value = destination;
    runtime.paneHost.taskPane = { blocksNavigation: () => true, flushEdits: async () => false };
    await runtime.selectWorkspace(destination);
    expect(select.value).toBe(WS_1);
    expect(runtime.activeProjectId).toBe(PRJ_1);
    expect(runtime.loadWorkspaceData).not.toHaveBeenCalled();
  });

  it("clears the previous workspace tab state without deleting comment drafts", async () => {
    const runtime = setupSwitch();
    const clear = vi.spyOn(runtime.paneHost, "clearCommentDrafts");
    runtime.tabs.viewTabsError = "Previous error";
    runtime.tabs.viewTabsLoading = true;
    runtime.tabs.defaultAppliedForProject = PRJ_1;
    await runtime.selectWorkspace(destination);
    expect(runtime.activeWorkspaceId).toBe(destination);
    expect(runtime.activeProjectId).toBeNull();
    expect(runtime.tabs.viewTabsError).toBe("");
    expect(runtime.tabs.viewTabsLoading).toBe(false);
    expect(runtime.tabs.defaultAppliedForProject).toBeNull();
    expect(clear).not.toHaveBeenCalled();
  });
});

describe("Workspace session transitions", () => {
  function setupSession() {
    const { doc } = setupDom();
    const runtime = makeRuntimeStub(doc, makeI18n());
    const state = runtime as unknown as {
      activeUserId: UserId | null;
      host: ProodShellElement;
      prefs: { applySessionPreferences(): Promise<void> };
    };
    vi.spyOn(runtime, "render").mockImplementation(() => {});
    const preferences = vi.spyOn(state.prefs, "applySessionPreferences").mockResolvedValue(undefined);
    const profile = (id: UserId): MeResponse => ({
      contractVersion: CONTRACT_VERSION,
      user: { id, email: "user@example.com", displayName: "User" },
      memberships: [],
    });
    return { runtime, state, preferences, profile };
  }

  it("keeps drafts on an unchanged role and clears them once after a project demotion", () => {
    const { runtime, state, profile } = setupSession();
    const internals = runtime as unknown as {
      activeProjectId: ProjectId;
      projects: ProjectDto[];
      tabs: { clearDraftsOnAuthorityChange(): void };
      paneHost: { dispose(): void };
      syncAuthorityState(): boolean;
    };
    state.host.sessionProfile = profile(USR_1);
    internals.activeProjectId = PRJ_1;
    internals.projects = [makeProject("member")];
    const clear = vi.spyOn(internals.tabs, "clearDraftsOnAuthorityChange");
    const dispose = vi.spyOn(internals.paneHost, "dispose");
    expect(internals.syncAuthorityState()).toBe(false);
    expect(internals.syncAuthorityState()).toBe(false);
    expect(clear).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
    internals.projects = [makeProject("viewer")];
    expect(internals.syncAuthorityState()).toBe(true);
    expect(internals.syncAuthorityState()).toBe(false);
    expect(clear).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("clears pending history decisions when a different user takes over", async () => {
    const { runtime, profile } = setupSession();
    const { navigation } = runtime as unknown as { navigation: { reset(): void } };
    const reset = vi.spyOn(navigation, "reset");
    await runtime.applySession(profile(USR_1));
    await runtime.applySession(profile(USR_1));
    expect(reset).not.toHaveBeenCalled();
    await runtime.applySession(profile(USR_2));
    expect(reset).toHaveBeenCalledOnce();
  });

  it("ignores messages loaded after a session reset before applying preferences", async () => {
    const { runtime, state, preferences, profile } = setupSession();
    let release!: () => void;
    const waiting = new Promise<void>(done => { release = done; });
    vi.spyOn(state.host, "ensureViewMessages").mockReturnValueOnce(waiting);
    const pending = runtime.applySession(profile(USR_1));
    runtime.resetSession({ clearPreferences: false });
    release();
    await pending;
    expect(preferences).not.toHaveBeenCalled();
    expect(state.activeUserId).toBeNull();
  });

  it("keeps the newer user when earlier preference loading finishes last", async () => {
    const { runtime, state, preferences, profile } = setupSession();
    let release!: () => void;
    const waiting = new Promise<void>(done => { release = done; });
    preferences.mockReturnValueOnce(waiting);
    const pending = runtime.applySession(profile(USR_1));
    await Promise.resolve();
    expect(preferences).toHaveBeenCalledOnce();
    await runtime.applySession(profile(USR_2));
    release();
    await pending;
    expect(state.activeUserId).toBe(USR_2);
  });
});
