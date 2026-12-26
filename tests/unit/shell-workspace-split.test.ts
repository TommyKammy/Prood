import { afterEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import type {
  ProjectDto,
  ProjectSectionDto,
  ProjectViewTabDto,
  TaskDto,
  UserFavoriteItemDto,
} from "@prood/contracts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_UI_THEME,
  type ProjectId,
  type ProjectViewTabId,
  type SectionId,
  type TaskPublicId,
  type TaskTemplateId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { CompletionFeedback } from "../../apps/web/src/completion-feedback.js";
import { createI18n } from "../../apps/web/src/i18n/messages.js";
import { shellEnMessages } from "../../apps/web/src/i18n/shell-en.js";
import { viewsEnMessages } from "../../apps/web/src/i18n/views-en.js";
import { WorkspaceGenerationGuard } from "../../apps/web/src/workspace/generation-guard.js";
import { WorkspaceNavigation } from "../../apps/web/src/workspace/navigation.js";
import { WorkbenchHost } from "../../apps/web/src/workspace/personal-host.js";
import { PreferencesController } from "../../apps/web/src/workspace/preferences-controller.js";
import { ProjectDataController } from "../../apps/web/src/workspace/project-data-controller.js";
import { ProjectLifecycleController } from "../../apps/web/src/workspace/project-lifecycle-controller.js";
import { DEFAULT_TASK_FILTERS } from "../../apps/web/src/workspace/routing.js";
import { LazyModuleLoader } from "../../apps/web/src/workspace/runtime-context.js";
import { ShellChromeRenderer } from "../../apps/web/src/workspace/shell-chrome-renderer.js";
import { TaskPaneHost } from "../../apps/web/src/workspace/task-pane-host.js";
import { TemplatesController } from "../../apps/web/src/workspace/templates-controller.js";
import { ViewTabsController } from "../../apps/web/src/workspace/view-tabs-controller.js";
import { WorkspaceRealtimeBridge } from "../../apps/web/src/workspace/realtime-bridge.js";
import { SIDEBAR_WIDTH_STORAGE_KEY } from "../../apps/web/src/preferences-api.js";
import { THEME_STORAGE_KEY } from "../../apps/web/src/theme.js";
import { SidebarOrders } from "../../apps/web/src/sidebar-order.js";

const WS_1 = "wks_00000000000000000000000001" as WorkspaceId;
const WS_2 = "wks_00000000000000000000000002" as WorkspaceId;
const PRJ_1 = "prj_00000000000000000000000001" as ProjectId;
const USR_1 = "usr_00000000000000000000000001" as UserId;
const TSK_1 = "tsk_00000000000000000000000001" as TaskPublicId;
const TSK_2 = "tsk_00000000000000000000000002" as TaskPublicId;
const TSK_3 = "tsk_00000000000000000000000003" as TaskPublicId;
const SEC_1 = "sec_00000000000000000000000001" as SectionId;
const TAB_1 = "vtb_00000000000000000000000001" as ProjectViewTabId;
const TPL_1 = "ttp_00000000000000000000000001" as TaskTemplateId;

function makeI18n() {
  return createI18n({
    locale: "en",
    catalogs: { en: { ...shellEnMessages, ...viewsEnMessages } },
  });
}

function makeProject(overrides: Partial<ProjectDto> = {}): ProjectDto {
  return {
    id: PRJ_1,
    workspaceId: WS_1,
    name: "Alpha",
    description: "",
    color: null,
    icon: null,
    visibility: "workspace",
    kind: "general",
    myRole: "admin",
    projectStatus: null,
    version: 1,
    statuses: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  } as ProjectDto;
}

function makeTask(id: TaskPublicId, overrides: Partial<TaskDto> = {}): TaskDto {
  return {
    id,
    projectId: PRJ_1,
    effectiveProjectId: PRJ_1,
    title: "Task",
    description: "",
    statusId: null,
    assigneeId: null,
    parentTaskId: null,
    sectionId: null,
    taskKind: "task",
    sortOrder: "a0",
    version: 2,
    updatedAt: "2026-12-01T00:00:02.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as TaskDto;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
function setGlobal(name: string, value: unknown): void {
  if (!savedGlobals.has(name)) {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  }
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const [name, desc] of savedGlobals.entries()) {
    if (desc) Object.defineProperty(globalThis, name, desc);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  savedGlobals.clear();
});

function setupDom(): { win: Window; doc: Document } {
  const win = new Window({ url: "http://127.0.0.1:3000/" });
  const doc = win.document as unknown as Document;
  setGlobal("window", win);
  setGlobal("document", doc);
  setGlobal("HTMLElement", win.HTMLElement);
  setGlobal("HTMLButtonElement", win.HTMLButtonElement);
  setGlobal("localStorage", win.localStorage);
  return { win, doc };
}

describe("shell-workspace split primitives & controllers", () => {
  it("keeps workspace and project navigation available while the sidebar loads", () => {
    const { doc } = setupDom();
    const chrome = new ShellChromeRenderer();
    const options = {
      i18n: makeI18n(),
      role: "member" as const,
      workspaceSelect: doc.createElement("select"),
      workspaceName: "Design",
      hasMultipleWorkspaces: true,
      activeProjectId: PRJ_1,
      activeProjectListNav: true,
      activeView: "inbox" as const,
      sidebarWidth: 304,
      sidebarCollapsed: false,
      themeToggle: doc.createElement("button"),
      onSelectView: vi.fn(),
      onSelectProject: vi.fn(),
      onOpenInvite: vi.fn(),
    };
    const sidebar = chrome.renderSidebarPlaceholder(options, "Roadmap");
    expect(sidebar.querySelector("select")).toBe(options.workspaceSelect);
    expect(sidebar.dataset.sidebarWidth).toBe("304");
    expect(sidebar.querySelector('[data-nav-view="inbox"]')?.getAttribute("aria-current")).toBe("page");
    expect(sidebar.querySelector("[data-open-invite-modal]")).toBeNull();
    const project = sidebar.querySelector<HTMLButtonElement>("[data-project-id]")!;
    expect(project.textContent).toBe("Roadmap");
    project.click();
    expect(options.onSelectProject).toHaveBeenCalledWith(PRJ_1);
    sidebar.querySelector<HTMLButtonElement>('[data-nav-view="settings"]')!.click();
    expect(options.onSelectView).toHaveBeenCalledWith("settings");

    const admin = chrome.renderSidebarPlaceholder({
      ...options, role: "admin", activeProjectListNav: false, activeView: "list",
    });
    expect(admin.querySelector("[data-project-id]")).toBeNull();
    admin.querySelector<HTMLButtonElement>("[data-open-invite-modal]")!.click();
    expect(options.onOpenInvite).toHaveBeenCalledOnce();
  });

  it("invalidates unreadCount on workspace/session switch but NOT on invalidateProject", () => {
    const guard = new WorkspaceGenerationGuard();
    expect(guard.getSessionGeneration()).toBe(0);

    const token1 = guard.begin("unreadCount", "workspace");
    expect(guard.isCurrent(token1)).toBe(true);

    // Switching projects must NOT discard a workspace-scoped inbox unread fetch.
    guard.invalidateProject();
    expect(guard.isCurrent(token1)).toBe(true);

    guard.invalidateWorkspace();
    expect(guard.isCurrent(token1)).toBe(false);
    expect(guard.getSessionGeneration()).toBe(0);

    const token2 = guard.begin("unreadCount", "workspace");
    guard.invalidateSession();
    expect(guard.isCurrent(token2)).toBe(false);
    expect(guard.getSessionGeneration()).toBe(1);
  });

  it("LazyModuleLoader deduplicates concurrent imports, cleans up on failure, and skips stale session onReady", async () => {
    const guard = new WorkspaceGenerationGuard();
    const onReady = vi.fn();
    const loader = new LazyModuleLoader(guard, onReady);

    let resolveFirst!: () => void;
    let loadCalls = 0;
    const first = loader.load("k", () => {
      loadCalls += 1;
      return new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
    });
    const second = loader.load("k", () => {
      loadCalls += 1;
      return Promise.resolve();
    });
    expect(loadCalls).toBe(1);

    resolveFirst();
    await Promise.all([first, second]);
    expect(onReady).toHaveBeenCalledTimes(2);

    // Cleans up after rejection so subsequent retry runs cleanly.
    let attempt = 0;
    await expect(
      loader.load("err", () => {
        attempt += 1;
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");
    await loader.load("err", () => {
      attempt += 1;
      return Promise.resolve();
    });
    expect(attempt).toBe(2);
    expect(onReady).toHaveBeenCalledTimes(3);

    // Suppresses onReady if session generation changed mid-flight, while still resolving.
    let resolveStale!: () => void;
    const staleLoad = loader.load(
      "stale",
      () =>
        new Promise<void>((resolve) => {
          resolveStale = resolve;
        }),
    );
    guard.invalidateSession();
    resolveStale();
    await staleLoad;
    expect(onReady).toHaveBeenCalledTimes(3);
  });

  it("WorkbenchHost discards stale unread-count responses and cancels pending debounce timer on direct event", async () => {
    setupDom();
    vi.useFakeTimers();
    const guard = new WorkspaceGenerationGuard();
    const refreshSidebar = vi.fn();
    let activeWorkspace: WorkspaceId | null = WS_1;
    let resolveWs1!: (res: Response) => void;

    const fetchMock = vi.fn(
      (url: string) =>
        new Promise<Response>((resolve) => {
          if (url.includes(WS_1)) resolveWs1 = resolve;
          else resolve(jsonResponse({ unreadCount: 3 }));
        }),
    );
    setGlobal("fetch", fetchMock);

    const i18n = makeI18n();
    const host = new WorkbenchHost({
      host: { i18n, isConnected: true } as unknown as ConstructorParameters<
        typeof WorkbenchHost
      >[0]["host"],
      guard,
      lazyLoader: new LazyModuleLoader(guard, () => {}),
      navigation: new WorkspaceNavigation(),
      completionFeedback: new CompletionFeedback({
        scope: () => "s",
        i18n: () => i18n,
        dirty: () => false,
        refresh: () => {},
        open: () => {},
      }),
      getActiveUserId: () => USR_1,
      getActiveWorkspaceId: () => activeWorkspace,
      getActiveView: () => "list",
      hasUnsavedTask: () => false,
      getProjects: () => [],
      getSidebarProjects: () => [],
      getFavoriteProjectIds: () => [],
      openSearch: () => {},
      openTaskPane: () => {},
      openProjectMessage: () => {},
      openProjectDefault: () => {},
      openQuickCreate: () => {},
      openDelivery: () => {},
      switchView: () => {},
      openPortfolio: () => {},
      openWeeklyWorkload: () => {},
      refreshPortfolioPreferences: () => {},
      refreshSavedSearch: () => {},
      syncUrlState: () => {},
      refreshSidebar,
      render: () => {},
    });

    host.scheduleUnreadCount();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch workspace while WS_1 unread-count request is still in flight.
    activeWorkspace = WS_2;
    guard.invalidateWorkspace();
    resolveWs1(jsonResponse({ unreadCount: 99 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(host.unreadInboxCount).toBeNull();
    expect(refreshSidebar).not.toHaveBeenCalled();

    // Direct unread event updates count and cancels any pending debounce timer.
    host.applyUnreadCountEvent({ workspaceId: WS_2, count: 4 });
    expect(host.unreadInboxCount).toBe(4);
    expect(refreshSidebar).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    host.scheduleUnreadCount();
    host.applyUnreadCountEvent({ workspaceId: WS_2, count: 7 });
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.unreadInboxCount).toBe(7);

    // Mismatched workspace event is ignored.
    host.applyUnreadCountEvent({ workspaceId: WS_1, count: 42 });
    expect(host.unreadInboxCount).toBe(7);

    host.cancelUnreadTimer();
  });

  it("TemplatesController resets in-flight flags on authority change to avoid deadlock", async () => {
    setupDom();
    const guard = new WorkspaceGenerationGuard();
    let resolveApply!: (res: Response) => void;
    let callCount = 0;
    setGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            callCount += 1;
            if (callCount === 1) resolveApply = resolve;
            else resolve(jsonResponse({ task: makeTask(TSK_2) }));
          }),
      ),
    );
    const i18n = makeI18n();
    const ctrl = new TemplatesController({
      guard,
      getI18n: () => i18n,
      ensureMountNodes: () => null,
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      getActiveView: () => "list",
      getProjects: () => [makeProject()],
      getNewProjectOpen: () => false,
      getNewProjectTemplateId: () => "",
      clearNewProjectTemplateDraft: () => {},
      clearFeedback: () => {},
      setTaskCreateError: () => {},
      setTaskCreateNotice: () => {},
      setHighlightedTaskId: () => {},
      loadProjectData: async () => {},
      refreshSidebar: () => {},
      render: () => {},
    });

    const first = ctrl.handleApplyTaskTemplate(TPL_1);
    expect(ctrl.applyingTaskTemplate).toBe(true);
    ctrl.savingTemplate = true;

    // Simulate authority shift while first apply request is in flight.
    guard.syncAuthority({
      userId: USR_1,
      workspaceId: WS_1,
      workspaceRole: "admin",
      projectId: PRJ_1,
      projectRole: "admin",
    });
    guard.syncAuthority({
      userId: USR_1,
      workspaceId: WS_1,
      workspaceRole: "member",
      projectId: PRJ_1,
      projectRole: "member",
    });
    ctrl.clearDraftsOnAuthorityChange();
    expect(ctrl.applyingTaskTemplate).toBe(false);
    expect(ctrl.savingTemplate).toBe(false);

    // Resolving the stale request leaves flags untouched, and next apply proceeds.
    resolveApply(jsonResponse({ task: makeTask(TSK_1) }));
    await first;
    await ctrl.handleApplyTaskTemplate(TPL_1);
    expect(callCount).toBe(2);
  });

  it("ProjectDataController rejects superseded section loads after invalidateSectionCache", async () => {
    const guard = new WorkspaceGenerationGuard();
    let resolveFirst!: (res: Response) => void;
    setGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          }),
      ),
    );
    const i18n = makeI18n();
    const tabs = {} as ViewTabsController;
    const data = new ProjectDataController({
      guard,
      getRealtimeBridge: () => ({} as WorkspaceRealtimeBridge),
      getI18n: () => i18n,
      setLocale: async () => {},
      getLocaleExplicitlySet: () => false,
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      setActiveProjectId: () => {},
      getActiveView: () => "list",
      setActiveView: () => {},
      getActiveTaskId: () => null,
      getTaskFilters: () => ({ ...DEFAULT_TASK_FILTERS }),
      setTaskFilters: () => {},
      getSidebarOrders: () => new SidebarOrders(),
      getUnreadInboxCount: () => null,
      scheduleUnreadCount: () => {},
      getViewTabs: () => tabs,
      ensureTabUI: async () => {},
      ensureViewMessages: async () => {},
      ensureActiveView: async () => {},
      syncUrlState: () => {},
      syncAuthorityState: () => false,
      syncAiAvailabilityTargets: () => {},
      syncSearchPaletteLabels: () => {},
      render: () => {},
      refreshUserNavigation: () => {},
      getShowArchivedProjects: () => false,
      refreshArchivedProjects: () => {},
      refreshTemplates: () => {},
      loadProjectData: async () => {},
      resetProjectScopedState: () => {},
      cancelPendingProjectMutations: () => {},
      resetDevSettingsDrafts: () => {},
      setWorkspaceSettingsError: () => {},
      setWsDevEnabledDraft: () => {},
      setProjectSettingsError: () => {},
      syncDevDraftsFromResponse: () => {},
      clearDevDraftsIfClean: () => {},
      syncTaskStatusDraft: () => {},
      setHighlightedTaskId: () => {},
      getTaskPane: () => null,
      getTaskPaneTaskId: () => null,
      openTaskPane: async () => {},
      getLastRecordedRecentProjectId: () => null,
      setLastRecordedRecentProjectId: () => {},
    });
    data.projects = [makeProject()];

    const pending = data.loadSectionsForProject(PRJ_1, true);
    data.invalidateSectionCache(PRJ_1);
    const section: ProjectSectionDto = {
      id: SEC_1,
      workspaceId: WS_1,
      projectId: PRJ_1,
      name: "Todo",
      sortOrder: "a0",
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    resolveFirst(jsonResponse({ sections: [section] }));
    await expect(pending).rejects.toThrow("Superseded section request");
    expect(data.getCachedSections(PRJ_1)).toEqual([]);
  });

  it("ViewTabsController.applyPendingProjectDefault respects filtered URLs and one-shot application", () => {
    const guard = new WorkspaceGenerationGuard();
    let activeView = "list" as "list" | "board" | "dashboard";
    let taskFilters = { ...DEFAULT_TASK_FILTERS, status: "sts_01" };
    const i18n = makeI18n();
    const tabs = new ViewTabsController({
      guard,
      getI18n: () => i18n,
      getEnsureMountNodes: () => null,
      getHostElement: () => ({} as HTMLElement),
      getActiveUserId: () => USR_1,
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      getActiveView: () => activeView,
      setActiveView: (v) => {
        activeView = v as typeof activeView;
      },
      getActiveTaskId: () => null,
      hasUnsavedTaskPane: () => false,
      getTaskFilters: () => taskFilters,
      setTaskFilters: (f) => {
        taskFilters = f;
      },
      getProjects: () => [makeProject()],
      setVisibleTaskIds: () => {},
      getRouteExplicitView: () => false,
      setRouteExplicitView: () => {},
      clearFeedback: () => {},
      syncUrlState: () => {},
      syncRealtime: () => {},
      render: () => {},
      ensureActiveView: async () => {},
      loadProjectData: async () => {},
      reloadViewTabs: async () => true,
      deferMyTaskLeave: () => false,
    });
    const savedTab: ProjectViewTabDto = {
      id: TAB_1,
      workspaceId: WS_1,
      projectId: PRJ_1,
      name: "Dashboard Default",
      viewKind: "dashboard",
      icon: null,
      filters: { status: ["sts_99"] },
      layout: {},
      position: 0,
      isDefault: true,
      version: 1,
      createdBy: USR_1,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    tabs.allowDefaultViewTab = true;
    tabs.viewTabsLoadedFor = PRJ_1;
    tabs.viewTabs = [savedTab];
    tabs.tabSettings = {
      revision: "rev_1",
      personal: { order: [], hidden: [], defaultKey: TAB_1 },
      shared: { order: [], hidden: [], defaultKey: null },
    } as unknown as NonNullable<ViewTabsController["tabSettings"]>;

    // Filtered URL falls back to filter-capable builtin "list" without overwriting query filters.
    expect(tabs.applyPendingProjectDefault(PRJ_1)).toBe(false);
    expect(activeView).toBe("list");
    expect(taskFilters.status).toBe("sts_01");
    expect(tabs.activeCustomViewTabId).toBeNull();
    // One-shot: second call does not re-apply even after filters are cleared.
    taskFilters = { ...DEFAULT_TASK_FILTERS };
    expect(tabs.applyPendingProjectDefault(PRJ_1)).toBe(false);
  });

  it("ProjectLifecycleController blocks archive/delete when TaskPane is dirty and deduplicates favorite toggles", async () => {
    setupDom();
    const guard = new WorkspaceGenerationGuard();
    let resolveFav!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFav = resolve;
        }),
    );
    setGlobal("fetch", fetchMock);
    const i18n = makeI18n();
    const setLiveNotice = vi.fn();
    const ctrl = new ProjectLifecycleController({
      host: { i18n, isConnected: true, sessionProfile: null } as unknown as ConstructorParameters<
        typeof ProjectLifecycleController
      >[0]["host"],
      guard,
      getI18n: () => i18n,
      getActiveUserId: () => USR_1,
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      setActiveProjectId: () => {},
      getActiveView: () => "list",
      setActiveView: () => {},
      setActiveTaskId: () => {},
      setActiveCustomViewTabId: () => {},
      setAllowDefaultViewTab: () => {},
      setDefaultAppliedForProject: () => {},
      getProjects: () => [makeProject()],
      setProjects: () => {},
      getWorkspaceSettings: () => null,
      setWorkspaceSettings: () => {},
      setLoadingWorkspace: () => {},
      clearActiveProjectSnapshot: () => {},
      setHighlightedTaskId: () => {},
      setLiveNotice,
      hasUnsavedTaskPane: () => true,
      disposeTaskPane: () => {},
      isSpecialRoute: () => false,
      needsProjectTasks: () => true,
      cancelPendingProjectMutations: () => {},
      clearProjectViewTabs: () => {},
      resetProjectScopedState: () => {},
      loadWorkspaceData: async () => {},
      loadProjectData: async () => {},
      openTaskPane: async () => {},
      selectProject: async () => {},
      selectSearchNote: async () => {},
      syncUrlState: () => {},
      render: () => {},
      refreshSidebar: () => {},
      clearTemplateFeedback: () => {},
      syncHomeProjects: () => {},
      getMyTaskCreationContext: () => undefined,
      resetMyTaskFilterForReveal: () => {},
      refreshWorkbenchView: () => {},
      deferMyTaskLeave: () => false,
      syncHeaderFavorite: () => {},
    });

    await ctrl.handleArchiveActiveProject();
    await ctrl.handleDeleteActiveProject();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(setLiveNotice).toHaveBeenCalledTimes(2);

    const p1 = ctrl.handleToggleFavorite("project", PRJ_1, false);
    const p2 = ctrl.handleToggleFavorite("project", PRJ_1, false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFav(jsonResponse({ ok: false }, 500));
    await Promise.all([p1, p2]);
  });

  it("TaskPaneHost rejects stale task saves and recursively evicts subtask favorites", async () => {
    const guard = new WorkspaceGenerationGuard();
    const i18n = makeI18n();
    let tasks: TaskDto[] = [
      makeTask(TSK_1, { version: 3, parentTaskId: null }),
      makeTask(TSK_2, { version: 1, parentTaskId: TSK_1 }),
      makeTask(TSK_3, { version: 1, parentTaskId: TSK_2 }),
    ];
    let favorites: UserFavoriteItemDto[] = [
      { targetType: "task", targetId: TSK_1, projectId: PRJ_1 } as UserFavoriteItemDto,
      { targetType: "task", targetId: TSK_3, projectId: PRJ_1 } as UserFavoriteItemDto,
      { targetType: "project", targetId: PRJ_1, projectId: PRJ_1 } as UserFavoriteItemDto,
    ];
    const render = vi.fn();
    const paneHost = new TaskPaneHost({
      host: { i18n, isConnected: true } as unknown as ConstructorParameters<
        typeof TaskPaneHost
      >[0]["host"],
      guard,
      completionFeedback: new CompletionFeedback({
        scope: () => "s",
        i18n: () => i18n,
        dirty: () => false,
        refresh: () => {},
        open: () => {},
      }),
      getI18n: () => i18n,
      getActiveWorkspaceId: () => WS_1,
      getActiveProjectId: () => PRJ_1,
      getActiveView: () => "list",
      getActiveTaskId: () => TSK_1,
      setActiveTaskId: () => {},
      getProjects: () => [makeProject()],
      getTasks: () => tasks,
      setTasks: (next) => {
        tasks = next;
      },
      getPlacements: () => [],
      getVisibleTaskIds: () => null,
      getWorkspaceSettings: () => null,
      getAiAvailability: () => null,
      getCachedSections: () => [],
      loadSectionsForProject: async () => [],
      getFavorites: () => favorites,
      setFavorites: (next) => {
        favorites = next;
      },
      getPortfoliosCtrl: () => null,
      needsProjectTasks: () => true,
      shouldFilterTasksForActiveView: () => false,
      isSpecialRoute: () => false,
      ensureCopySupport: async () => {},
      loadProjectData: async () => {},
      selectProject: async () => {},
      selectSearchNote: async () => {},
      refreshUserNavigation: () => {},
      setHighlightedTaskId: () => {},
      syncUrlState: () => {},
      render,
    });

    await paneHost.handlePaneTaskSaved(makeTask(TSK_1, { version: 2, title: "Stale" }));
    expect(tasks[0]?.title).toBe("Task");
    expect(render).not.toHaveBeenCalled();

    paneHost.removeTaskFromNavigationCache(TSK_1, null);
    expect(favorites.map((f) => f.targetId)).toEqual([PRJ_1]);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("PreferencesController merges local preferences when server returns defaults and prunes overwritten keys", async () => {
    const { win, doc } = setupDom();
    win.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    win.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "310");
    const mount = doc.createElement("div");
    doc.body.appendChild(mount);
    const i18n = makeI18n();
    const render = vi.fn();
    const syncDocumentLocale = vi.fn();
    const patchBodies: unknown[] = [];
    setGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.body) patchBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({ preferences: {} });
      }),
    );

    const prefs = new PreferencesController({
      getAuthState: () => "authenticated",
      getI18n: () => i18n,
      setLocale: async (locale) => {
        i18n.setLocale(locale);
      },
      syncDocumentLocale,
      ensureMountNodes: () => mount,
      render,
    });

    await prefs.applySessionPreferences({
      theme: DEFAULT_UI_THEME,
      sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
      sidebarCollapsed: false,
      locale: null,
      updatedAt: null,
    });
    expect(prefs.sidebarWidth).toBe(310);

    await prefs.saveUiPreferences({ sidebarCollapsed: true });
    expect(patchBodies[0]).toMatchObject({
      theme: "dark",
      sidebarWidth: 310,
      sidebarCollapsed: true,
    });

    prefs.toggleSidebar();
    expect(prefs.sidebarCollapsed).toBe(true);
    expect(render).toHaveBeenCalledTimes(1);

    prefs.commitSidebarWidth(320);
    expect(prefs.sidebarWidth).toBe(320);

    prefs.reset({ clearPreferences: true });
    expect(prefs.sidebarCollapsed).toBe(false);
    expect(prefs.localeExplicitlySet).toBe(false);
    expect(syncDocumentLocale).toHaveBeenCalledTimes(1);
  });
});

it("bounds the cursor wait and ignores view readiness from a previous workspace", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", class extends EventTarget { close() {} });
  const bridge = new WorkspaceRealtimeBridge({
    getActiveWorkspaceId: () => null,
    getActiveProjectId: () => null,
    getTasks: () => [],
    setTasks: vi.fn(), reloadWorkspace: vi.fn(), reloadProject: vi.fn(),
    refreshSession: vi.fn(), formatTaskNotice: title => title,
    onTaskChange: () => undefined, onResync: vi.fn(), isStillAuthenticatedFor: () => false,
  });
  try {
    let loaded!: () => void;
    const first = bridge.sync(WS_1, "user", new Promise<void>(resolve => { loaded = resolve; }));
    const released = vi.fn();
    const next = bridge.sync(WS_2, "user", new Promise<void>(() => {}))!;
    void next.then(released);
    await first;
    await vi.advanceTimersByTimeAsync(100);
    loaded();
    await vi.advanceTimersByTimeAsync(249);
    expect(released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(released).toHaveBeenCalledOnce();
    const cached = bridge.sync(WS_1, "user", Promise.resolve())!;
    void cached.then(released);
    await vi.advanceTimersByTimeAsync(80);
    expect(released).toHaveBeenCalledTimes(2);
  } finally {
    bridge.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
