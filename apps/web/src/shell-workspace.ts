import type {
  MeResponse,
  ProjectDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  ProjectViewTabDto,
  WorkspaceSearchItemDto,
} from "@prood/contracts";
import {
  resolveProjectTabs,
  type NoteId,
  type ProjectId,
  type ProjectViewTabId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { listProjects, recordUserRecent, type TaskFilterState } from "./api.js";
import { CompletionFeedback } from "./completion-feedback.js";
import { el } from "./dom.js";
import { ProjectHeader } from "./project-header.js";
import { canWriteProject } from "./project-permissions.js";
import { deferRender } from "./render-session.js";
import type { SearchPaletteController } from "./search-dialog.js";
import type { ShellView } from "./shell-views.js";
import type { ProodShellElement } from "./shell.js";
import { SidebarOrders } from "./sidebar-order.js";
import { invalidateProjectMembersCache } from "./task-api.js";
import type { TaskPaneController } from "./task-pane.js";
import {
  type AuthoritySnapshot,
  WorkspaceGenerationGuard,
} from "./workspace/generation-guard.js";
import { WorkspaceNavigation } from "./workspace/navigation.js";
import type { HomeFilter } from "./workspace/personal-views.js";
import { PreferencesController } from "./workspace/preferences-controller.js";
import { ProjectDataController, reconcileStatuses } from "./workspace/project-data-controller.js";
import { ProjectLifecycleController } from "./workspace/project-lifecycle-controller.js";
import { ProjectViewsHost } from "./workspace/project-views-host.js";
import { WorkspaceRealtimeBridge } from "./workspace/realtime-bridge.js";
import { WorkspaceRenderState } from "./workspace/render-state.js";
import {
  buildSyncedUrlHref,
  DEFAULT_TASK_FILTERS,
  getSpecialRouteKind,
  hasActiveTaskFilters,
  isFilterView,
  isScheduleView,
  isTaskPaneView,
  isWorkbenchView,
  parseRouteState,
} from "./workspace/routing.js";
import {
  type ColumnSave,
  ensureViewsStylesheet,
  LazyModuleLoader,
  loadingEl,
} from "./workspace/runtime-context.js";
import { ShellChromeRenderer } from "./workspace/shell-chrome-renderer.js";
import { handleWorkspaceKeydown } from "./workspace/shortcuts.js";
import { TaskPaneHost } from "./workspace/task-pane-host.js";
import { TemplatesController } from "./workspace/templates-controller.js";
import { ViewTabsController } from "./workspace/view-tabs-controller.js";
import { WorkbenchHost } from "./workspace/personal-host.js";
import { appendWorkspaceLayout } from "./workspace/workspace-layout.js";
import { WorkspaceSidebar } from "./workspace/workspace-sidebar.js";
import { WorkspaceUtilityHost } from "./workspace/workspace-utility-host.js";

/**
 * Authenticated workspace runtime. Dynamically imported by the eager shell so
 * project/task rendering, preference persistence, custom view tabs, and all
 * mutation flows stay out of the initial critical path.
 */
export class ShellWorkspaceRuntime {
  private readonly host: ProodShellElement;
  private listenersController: AbortController | null = null;
  private readonly guard = new WorkspaceGenerationGuard();
  private readonly lazyLoader: LazyModuleLoader;
  private readonly prefs: PreferencesController;
  private readonly chrome = new ShellChromeRenderer();
  private readonly projectHeader = new ProjectHeader();
  private readonly navigation = new WorkspaceNavigation();
  private readonly completionFeedback: CompletionFeedback;
  private readonly realtimeBridge: WorkspaceRealtimeBridge;
  private readonly renderState: WorkspaceRenderState;
  private readonly sidebar: WorkspaceSidebar;
  private readonly data: ProjectDataController;
  private readonly tabs: ViewTabsController;
  private readonly templates: TemplatesController;
  private readonly lifecycle: ProjectLifecycleController;
  private readonly paneHost: TaskPaneHost;
  private readonly workbenchHost: WorkbenchHost;
  private readonly projectViews: ProjectViewsHost;
  private readonly utilityHost: WorkspaceUtilityHost;

  private activeUserId: UserId | null = null;
  private activeWorkspaceId: WorkspaceId | null = null;
  private activeProjectId: ProjectId | null = null;
  private activeView: ShellView = "list";
  private activeTaskId: TaskPublicId | null = null;
  private historyNote: NoteId | undefined;
  private taskFilters: TaskFilterState = { ...DEFAULT_TASK_FILTERS };
  private highlightedTaskId: TaskPublicId | null = null;
  private liveNotice = "";
  private statusEditor?: HTMLDialogElement;
  private routeExplicitView = false;
  private emptyViewMod: typeof import("./empty-workspace-view.js") | null = null;
  private clipboardReady = false;
  private clipboardLoadPromise: Promise<void> | null = null;

  // Test-compatibility accessors preserved for existing unit tests.
  private get projects(): ProjectDto[] { return this.data.projects; }
  private set projects(value: ProjectDto[]) { this.data.projects = value; }
  private get sections(): ProjectSectionDto[] { return this.data.sections; }
  private set sections(value: ProjectSectionDto[]) { this.data.sections = value; }
  private get sectionsLoadError(): string { return this.data.sectionsLoadError; }
  private set sectionsLoadError(value: string) { this.data.sectionsLoadError = value; }
  private get viewTabs(): ProjectViewTabDto[] { return this.tabs.viewTabs; }
  private set viewTabs(value: ProjectViewTabDto[]) { this.tabs.viewTabs = value; }
  private get viewTabsLoadedFor(): ProjectId | null { return this.tabs.viewTabsLoadedFor; }
  private set viewTabsLoadedFor(value: ProjectId | null) { this.tabs.viewTabsLoadedFor = value; }
  private get viewTabsError(): string { return this.tabs.viewTabsError; }
  private set viewTabsError(value: string) { this.tabs.viewTabsError = value; }
  private get viewTabsLoading(): boolean { return this.tabs.viewTabsLoading; }
  private set viewTabsLoading(value: boolean) { this.tabs.viewTabsLoading = value; }
  private get activeCustomViewTabId(): ProjectViewTabId | null { return this.tabs.activeCustomViewTabId; }
  private set activeCustomViewTabId(value: ProjectViewTabId | null) { this.tabs.activeCustomViewTabId = value; }
  private get activeViewLayout(): ProjectViewLayoutDto { return this.tabs.activeViewLayout; }
  private set activeViewLayout(value: ProjectViewLayoutDto) { this.tabs.activeViewLayout = value; }
  private get taskPane(): TaskPaneController | null { return this.paneHost.taskPane; }
  private set taskPane(value: TaskPaneController | null) { this.paneHost.taskPane = value; }

  constructor(host: ProodShellElement) {
    this.host = host;
    this.lazyLoader = new LazyModuleLoader(this.guard, () => this.render());
    this.completionFeedback = new CompletionFeedback({
      scope: () =>
        [
          this.activeUserId,
          this.activeWorkspaceId,
          this.activeProjectId,
          this.activeView,
          this.tabs.activeCustomViewTabId,
        ].join("/"),
      i18n: () => this.host.i18n,
      dirty: (id) =>
        this.activeTaskId === id && !!this.paneHost.taskPane?.blocksNavigation(),
      refresh: () => {
        void this.paneHost.taskPane?.syncFromServer();
        if (isWorkbenchView(this.activeView)) {
          this.workbenchHost.refreshWorkbenchView();
        } else if (this.activeProjectId) {
          void this.loadProjectData(this.activeProjectId);
        }
      },
      open: (id) => void this.openTaskPane(id),
    });
    this.prefs = new PreferencesController({
      getAuthState: () => this.host.authState,
      getI18n: () => this.host.i18n,
      setLocale: (locale) => this.host.setLocale(locale),
      syncDocumentLocale: () => this.host.syncDocumentLocale(),
      ensureMountNodes: () => this.host.ensureMountNodes(),
      render: () => this.render(),
    });
    this.templates = new TemplatesController({
      guard: this.guard,
      getI18n: () => this.host.i18n,
      ensureMountNodes: () => this.host.ensureMountNodes(),
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      getActiveView: () => this.activeView,
      getProjects: () => this.data.projects,
      getNewProjectOpen: () => this.lifecycle.newProjectOpen,
      getNewProjectTemplateId: () => this.lifecycle.newProjectTemplateId,
      clearNewProjectTemplateDraft: () => {
        this.lifecycle.newProjectTemplateId = "";
        this.lifecycle.newProjectBaseDate = "";
      },
      clearFeedback: () => this.clearFeedback(),
      setTaskCreateError: (error) => {
        this.lifecycle.taskCreateError = error;
      },
      setTaskCreateNotice: (notice) => {
        this.lifecycle.taskCreateNotice = notice;
      },
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      refreshSidebar: () => this.sidebar.refresh(),
      render: () => this.render(),
    });
    this.lifecycle = new ProjectLifecycleController({
      host: this.host,
      guard: this.guard,
      getI18n: () => this.host.i18n,
      getActiveUserId: () => this.activeUserId,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      setActiveProjectId: (projectId) => {
        this.activeProjectId = projectId;
      },
      getActiveView: () => this.activeView,
      setActiveView: (view) => {
        this.activeView = view;
      },
      setActiveTaskId: (taskId) => {
        this.activeTaskId = taskId;
      },
      setActiveCustomViewTabId: (id) => {
        this.tabs.activeCustomViewTabId = id;
      },
      setAllowDefaultViewTab: (allow) => {
        this.tabs.allowDefaultViewTab = allow;
      },
      setDefaultAppliedForProject: (projectId) => {
        this.tabs.defaultAppliedForProject = projectId;
      },
      getProjects: () => this.data.projects,
      setProjects: (projects) => {
        this.data.projects = projects;
      },
      getWorkspaceSettings: () => this.data.workspaceSettings,
      setWorkspaceSettings: (settings) => {
        this.data.workspaceSettings = settings;
      },
      setLoadingWorkspace: (loading) => {
        this.data.loadingWorkspace = loading;
      },
      clearActiveProjectSnapshot: () => this.data.clearActiveProjectSnapshot(),
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      setLiveNotice: (notice) => {
        this.liveNotice = notice;
      },
      hasUnsavedTaskPane: () => Boolean(this.paneHost.taskPane?.blocksNavigation()),
      disposeTaskPane: () => this.paneHost.dispose(),
      isSpecialRoute: () => this.isSpecialRoute(),
      needsProjectTasks: () => this.data.needsProjectTasks(),
      cancelPendingProjectMutations: () => this.cancelPendingProjectMutations(),
      clearProjectViewTabs: () => this.clearProjectViewTabs(),
      resetProjectScopedState: (options) => this.resetProjectScopedState(options),
      loadWorkspaceData: (workspaceId) => this.loadWorkspaceData(workspaceId),
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      openTaskPane: (taskId) => this.openTaskPane(taskId),
      selectProject: (projectId, switchToList, preserveHighlight) =>
        this.selectProject(projectId, switchToList, preserveHighlight),
      selectSearchNote: (item) => this.projectViews.selectSearchNote(item),
      syncUrlState: (push) => this.syncUrlState(push),
      render: () => this.render(),
      refreshSidebar: () => this.sidebar.refresh(),
      clearTemplateFeedback: () => this.templates.clearFeedback(),
      syncHomeProjects: (projects, favoriteIds) =>
        this.workbenchHost.updateHomeProjects(projects, favoriteIds),
      getMyTaskCreationContext: () => this.workbenchHost.myTaskCreationContext(),
      resetMyTaskFilterForReveal: () => {
        this.workbenchHost.personalViews.myTasks = {
          ...this.workbenchHost.personalViews.myTasks,
          due: "",
          completion: "all",
        };
      },
      refreshWorkbenchView: () => this.workbenchHost.refreshWorkbenchView(),
      deferMyTaskLeave: (retry) => this.workbenchHost.deferMyTaskLeave(retry),
      syncHeaderFavorite: (favorites) =>
        this.projectHeader.syncFavorite(favorites),
    });
    this.paneHost = new TaskPaneHost({
      statusManagerFor: this.statusManagerFor,
      onPrioritySaved: () => this.workbenchHost.refreshWorkbenchView(),
      host: this.host,
      guard: this.guard,
      completionFeedback: this.completionFeedback,
      getI18n: () => this.host.i18n,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      getActiveView: () => this.activeView,
      getActiveTaskId: () => this.activeTaskId,
      setActiveTaskId: (taskId) => {
        this.activeTaskId = taskId;
      },
      getProjects: () => this.data.projects,
      getTasks: () => this.data.tasks,
      setTasks: (tasks) => {
        this.data.tasks = tasks;
      },
      getPlacements: () => this.data.placements,
      getVisibleTaskIds: () => this.data.visibleTaskIds,
      getWorkspaceSettings: () => this.data.workspaceSettings,
      getAiAvailability: () => this.data.aiAvailability,
      getCachedSections: (pid) => this.data.getCachedSections(pid),
      loadSectionsForProject: (pid, force) =>
        this.data.loadSectionsForProject(pid, force),
      getFavorites: () => this.lifecycle.favorites,
      setFavorites: (favorites) => {
        this.lifecycle.favorites = favorites;
      },
      getPortfoliosCtrl: () => this.utilityHost.portfoliosCtrl,
      needsProjectTasks: () => this.data.needsProjectTasks(),
      shouldFilterTasksForActiveView: () =>
        this.data.shouldFilterTasksForActiveView(),
      isSpecialRoute: () => this.isSpecialRoute(),
      ensureCopySupport: () => this.ensureCopySupport(),
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      selectProject: (projectId, switchToList) =>
        this.selectProject(projectId, switchToList),
      selectSearchNote: (item) => this.projectViews.selectSearchNote(item),
      refreshUserNavigation: (wsId) =>
        void this.lifecycle.refreshUserNavigation(wsId),
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      syncUrlState: () => this.syncUrlState(),
      render: () => this.render(),
    });
    this.tabs = new ViewTabsController({
      guard: this.guard,
      getI18n: () => this.host.i18n,
      getEnsureMountNodes: () => this.host.ensureMountNodes(),
      getHostElement: () => this.host,
      getActiveUserId: () => this.activeUserId,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      getActiveView: () => this.activeView,
      setActiveView: (view) => {
        this.activeView = view;
      },
      getActiveTaskId: () => this.activeTaskId,
      hasUnsavedTaskPane: () =>
        Boolean(this.paneHost.taskPane?.blocksNavigation()),
      getTaskFilters: () => this.taskFilters,
      setTaskFilters: (filters) => {
        this.taskFilters = filters;
      },
      getProjects: () => this.data.projects,
      setVisibleTaskIds: (ids) => {
        this.data.visibleTaskIds = ids;
      },
      getRouteExplicitView: () => this.routeExplicitView,
      setRouteExplicitView: (explicit) => {
        this.routeExplicitView = explicit;
      },
      clearFeedback: () => this.clearFeedback(),
      syncUrlState: (push) => this.syncUrlState(push),
      syncRealtime: () => this.syncRealtime(),
      render: () => this.render(),
      ensureActiveView: () => this.ensureActiveView(),
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      reloadViewTabs: (force) => this.reloadViewTabs(force),
      deferMyTaskLeave: (retry) => this.workbenchHost.deferMyTaskLeave(retry),
    });
    this.data = new ProjectDataController({
      guard: this.guard,
      getRealtimeBridge: () => this.realtimeBridge,
      getI18n: () => this.host.i18n,
      setLocale: (locale) => this.host.setLocale(locale),
      getLocaleExplicitlySet: () => this.prefs.localeExplicitlySet,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      setActiveProjectId: (projectId) => {
        this.activeProjectId = projectId;
      },
      getActiveView: () => this.activeView,
      setActiveView: (view) => {
        this.activeView = view;
      },
      getActiveTaskId: () => this.activeTaskId,
      getTaskFilters: () => this.taskFilters,
      setTaskFilters: (filters) => {
        this.taskFilters = filters;
      },
      getSidebarOrders: () => this.lifecycle.sidebarOrders,
      getUnreadInboxCount: () => this.workbenchHost.unreadInboxCount,
      scheduleUnreadCount: () => this.workbenchHost.scheduleUnreadCount(),
      getViewTabs: () => this.tabs,
      ensureTabUI: () => this.tabs.ensureTabUI(),
      ensureViewMessages: () => this.host.ensureViewMessages(),
      ensureActiveView: () => this.ensureActiveView(),
      syncUrlState: () => this.syncUrlState(),
      syncAuthorityState: () => this.syncAuthorityState(),
      syncAiAvailabilityTargets: () =>
        this.projectViews.syncAiAvailabilityTargets(),
      syncSearchPaletteLabels: () =>
        this.utilityHost.searchPalette?.syncLabels(),
      render: () => this.render(),
      refreshUserNavigation: (wsId) =>
        void this.lifecycle.refreshUserNavigation(wsId),
      getShowArchivedProjects: () => this.lifecycle.showArchivedProjects,
      refreshArchivedProjects: (wsId) =>
        void this.lifecycle.refreshArchivedProjects(wsId),
      refreshTemplates: (wsId, projectId) =>
        void this.templates.refreshTemplates(wsId, projectId),
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      resetProjectScopedState: () => this.resetProjectScopedState(),
      cancelPendingProjectMutations: () => this.cancelPendingProjectMutations(),
      resetDevSettingsDrafts: () => this.lifecycle.resetDevSettingsDrafts(),
      setWorkspaceSettingsError: (error) => {
        this.lifecycle.workspaceSettingsError = error;
      },
      setWsDevEnabledDraft: (draft) => {
        this.lifecycle.wsDevEnabledDraft = draft;
      },
      setProjectSettingsError: (error) => {
        this.lifecycle.projectSettingsError = error;
      },
      syncDevDraftsFromResponse: (dev) => {
        if (!this.lifecycle.devPrefixDirty) {
          this.lifecycle.devPrefixDraft = dev.dev?.prefix ?? "";
        }
        if (!this.lifecycle.devStartStatusDirty) {
          this.lifecycle.devStartStatusDraft = dev.dev?.startStatusId ?? "";
        }
      },
      clearDevDraftsIfClean: () => {
        if (!this.lifecycle.devPrefixDirty) this.lifecycle.devPrefixDraft = "";
        if (!this.lifecycle.devStartStatusDirty) {
          this.lifecycle.devStartStatusDraft = "";
        }
      },
      syncTaskStatusDraft: (project) => {
        if (
          project &&
          !project.statuses.some(
            (status) => status.id === this.lifecycle.taskStatusDraft,
          )
        ) {
          this.lifecycle.taskStatusDraft = project.statuses[0]?.id ?? "";
        }
      },
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      getTaskPane: () => this.paneHost.taskPane,
      getTaskPaneTaskId: () => this.paneHost.taskPaneTaskId,
      openTaskPane: (taskId) => this.openTaskPane(taskId),
      getLastRecordedRecentProjectId: () =>
        this.lifecycle.lastRecordedRecentProjectId,
      setLastRecordedRecentProjectId: (id) => {
        this.lifecycle.lastRecordedRecentProjectId = id;
      },
    });
    this.workbenchHost = new WorkbenchHost({
      host: this.host,
      guard: this.guard,
      lazyLoader: this.lazyLoader,
      navigation: this.navigation,
      completionFeedback: this.completionFeedback,
      getActiveUserId: () => this.activeUserId,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveView: () => this.activeView,
      hasUnsavedTask: (id) =>
        this.activeTaskId === id && !!this.paneHost.taskPane?.blocksNavigation(),
      getProjects: () => this.data.projects,
      getSidebarProjects: () => this.lifecycle.sidebarProjects(),
      getFavoriteProjectIds: () => this.lifecycle.favoriteProjectIds(),
      openSearch: (name) => void this.utilityHost.openSearch(name),
      openTaskPane: (taskId) => void this.openTaskPane(taskId),
      openProjectMessage: (projectId, messageId) =>
        this.projectViews.openProjectMessage(projectId, messageId),
      openProjectDefault: (projectId) => void this.openProjectDefault(projectId),
      openQuickCreate: (kind, dueOn, origin, source) =>
        this.lifecycle.openQuickCreate(kind, dueOn, origin, source),
      openDelivery: this.openDelivery,
      switchView: (view, shortcut) => this.switchView(view, shortcut),
      openPortfolio: (id) => {
        const workspace = this.activeWorkspaceId;
        this.switchView("portfolios");
        void this.utilityHost.ensurePortfoliosView().then(() => {
          if (
            this.activeView !== "portfolios" ||
            this.activeWorkspaceId !== workspace
          ) {
            return;
          }
          this.utilityHost.portfoliosCtrl?.restoreRoute(
            new URLSearchParams({ portfolio: id }),
          );
          this.syncUrlState();
        });
      },
      openWeeklyWorkload: () => {
        this.switchView("portfolios");
        void this.utilityHost.ensurePortfoliosView().then(() => {
          if (this.activeView !== "portfolios") return;
          this.utilityHost.portfoliosCtrl?.openWeeklyWorkload();
          this.syncUrlState();
        });
      },
      refreshPortfolioPreferences: () =>
        this.utilityHost.portfoliosCtrl?.refreshPreferences(),
      refreshSavedSearch: () => this.utilityHost.searchPalette?.refreshSaved(),
      syncUrlState: () => this.syncUrlState(),
      refreshSidebar: () => this.sidebar.refresh(),
      render: () => this.render(),
    });
    this.projectViews = new ProjectViewsHost({
      statusManagerFor: this.statusManagerFor,
      host: this.host,
      guard: this.guard,
      lazyLoader: this.lazyLoader,
      navigation: this.navigation,
      completionFeedback: this.completionFeedback,
      data: this.data,
      tabs: this.tabs,
      lifecycle: this.lifecycle,
      templates: this.templates,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      setActiveProjectId: (projectId) => {
        this.activeProjectId = projectId;
      },
      getActiveView: () => this.activeView,
      getActiveTaskId: () => this.activeTaskId,
      setActiveTaskId: (taskId) => {
        this.activeTaskId = taskId;
      },
      getTaskPaneTaskId: () => this.paneHost.taskPaneTaskId,
      hasUnsavedTaskPane: () =>
        Boolean(this.paneHost.taskPane?.blocksNavigation()),
      hasPendingPaneField: (id) =>
        Boolean(this.paneHost.taskPane?.hasPendingField(id)),
      reconcilePaneTask: (parent, tasks) =>
        this.paneHost.taskPane?.reconcileTask(parent, tasks),
      updatePaneNavigation: () => this.paneHost.taskPane?.updateNavigation(),
      setPaneAiTaskSummaryEnabled: (enabled) =>
        this.paneHost.taskPane?.setAiTaskSummaryEnabled?.(enabled),
      disposeTaskPane: () => this.paneHost.dispose(),
      getTaskFilters: () => this.taskFilters,
      assignTaskFilters: (filters) => {
        this.taskFilters = filters;
      },
      setTaskFilters: (filters, switchToList) =>
        this.setTaskFilters(filters, switchToList),
      getHighlightedTaskId: () => this.highlightedTaskId,
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      getHistoryNote: () => this.historyNote,
      clearHistoryNote: () => {
        this.historyNote = undefined;
      },
      ensureCopySupport: () => this.ensureCopySupport(),
      ensureSidebar: () => this.sidebar.ensure(),
      loadWorkspaceData: (wsId, silent) => this.loadWorkspaceData(wsId, silent),
      loadProjectData: (projectId) => this.loadProjectData(projectId),
      selectProject: (
        projectId,
        switchToList,
        preserveHighlight,
        keepFilters,
        customViewTabId,
        push,
      ) =>
        this.selectProject(
          projectId,
          switchToList,
          preserveHighlight,
          keepFilters,
          customViewTabId,
          push,
        ),
      switchView: (view, shortcut, push) => this.switchView(view, shortcut, push),
      openTaskPane: (taskId) => this.openTaskPane(taskId),
      openShortcutsDialog: () => this.openShortcutsDialog(),
      openShareDialog: (opener) => this.projectHeader.openShareDialog(opener),
      openPortfolioFromOverview: (portfolioId) => {
        const targetWs = this.activeWorkspaceId;
        this.switchView("portfolios");
        void this.utilityHost.ensurePortfoliosView().then(() => {
          if (
            this.activeView === "portfolios" &&
            this.activeWorkspaceId === targetWs
          ) {
            this.utilityHost.portfoliosCtrl?.restoreRoute(
              new URLSearchParams({ portfolio: portfolioId }),
            );
          }
        });
      },
      handlePaneTaskSaved: (task) => this.paneHost.handlePaneTaskSaved(task),
      handleViewLayoutChange: (layout, share) =>
        this.handleViewLayoutChange(layout, share),
      cancelPendingProjectMutations: () => this.cancelPendingProjectMutations(),
      clearProjectViewTabs: () => this.clearProjectViewTabs(),
      clearFeedback: () => this.clearFeedback(),
      syncUrlState: (push) => this.syncUrlState(push),
      syncRealtime: () => this.syncRealtime(),
      syncSearchPaletteLabels: () =>
        this.utilityHost.searchPalette?.syncLabels(),
      deferMyTaskLeave: (retry) => this.workbenchHost.deferMyTaskLeave(retry),
      render: () => this.render(),
    });
    this.utilityHost = new WorkspaceUtilityHost({
      statusManagerFor: this.statusManagerFor,
      host: this.host,
      guard: this.guard,
      lazyLoader: this.lazyLoader,
      getRealtimeBridge: () => this.realtimeBridge,
      data: this.data,
      lifecycle: this.lifecycle,
      templates: this.templates,
      getActiveUserId: () => this.activeUserId,
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      setActiveProjectId: (projectId) => {
        this.activeProjectId = projectId;
      },
      getActiveView: () => this.activeView,
      getPersonal: () => this.workbenchHost.personal,
      personalFor: (userId, wsId) => this.workbenchHost.personalFor(userId, wsId),
      prepareSearchNavigation: (item) => this.leaveTaskPaneForSearch(item),
      getTaskPaneTaskId: () => this.paneHost.taskPaneTaskId,
      revealTaskPaneMatch: (detailMatch) =>
        this.paneHost.taskPane?.revealMatch(detailMatch),
      getHighlightedTaskId: () => this.highlightedTaskId,
      setHighlightedTaskId: (taskId) => {
        this.highlightedTaskId = taskId;
      },
      setTaskFilters: (filters) => {
        this.taskFilters = filters;
      },
      isSpecialRoute: () => this.isSpecialRoute(),
      ensureCopySupport: () => this.ensureCopySupport(),
      ensureSidebar: () => this.sidebar.ensure(),
      loadWorkspaceData: (wsId, silent) => this.loadWorkspaceData(wsId, silent),
      reloadViewTabs: (force) => this.reloadViewTabs(force),
      selectProject: (projectId, switchToList, preserveHighlight) =>
        this.selectProject(projectId, switchToList, preserveHighlight),
      openProjectDefault: (projectId) => void this.openProjectDefault(projectId),
      openTaskPane: (taskId) => this.openTaskPane(taskId),
      openDelivery: this.openDelivery,
      selectSearchNote: (item) => this.projectViews.selectSearchNote(item),
      resetProjectScopedState: (options) => this.resetProjectScopedState(options),
      syncAiAvailabilityTargets: () =>
        this.projectViews.syncAiAvailabilityTargets(),
      applyLocaleChange: (locale) => this.prefs.applyLocaleChange(locale),
      deferMyTaskLeave: (retry) => this.workbenchHost.deferMyTaskLeave(retry),
      syncUrlState: (push) => this.syncUrlState(push),
      render: () => this.render(),
    });
    this.realtimeBridge = new WorkspaceRealtimeBridge({
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      getTasks: () => this.data.tasks,
      setTasks: (tasks, highlightedTaskId, liveNotice) => {
        if (!this.data.needsProjectTasks()) return;
        this.data.tasks = tasks;
        if (highlightedTaskId !== undefined) {
          this.highlightedTaskId = highlightedTaskId;
        }
        if (liveNotice !== undefined) {
          this.liveNotice = liveNotice;
        }
        this.render();
      },
      reloadWorkspace: (workspaceId) =>
        void this.loadWorkspaceData(workspaceId, true),
      reloadProject: (projectId) => void this.loadProjectData(projectId),
      refreshSession: () => void this.host.refreshSession(),
      refreshAiAvailability: (workspaceId) =>
        void this.data.refreshAiAvailability(workspaceId),
      formatTaskNotice: (title) =>
        this.host.i18n.t("realtime.taskUpdated", { title }),
      onTaskChange: (event) => {
        const isSectionEvent =
          event.eventType.indexOf("project.section.") === 0 ||
          event.eventType.indexOf("section.") === 0;
        const eventProjectId =
          "projectId" in event && typeof event.projectId === "string"
            ? (event.projectId as ProjectId)
            : null;
        const isForActiveProject =
          !eventProjectId || eventProjectId === this.activeProjectId;
        const isSectionDeleted =
          event.eventType === "project.section.deleted" ||
          (event.eventType as string) === "section.deleted";
        const willReloadActiveProject =
          (isSectionEvent ||
            event.eventType.indexOf("project.custom_field.") === 0 ||
            event.eventType === "task.custom_fields.updated" ||
            event.eventType.indexOf("task.approval.") === 0 ||
            event.eventType === "task.csv_imported") &&
          isForActiveProject &&
          Boolean(this.activeProjectId) &&
          (this.activeView === "list" ||
            this.activeView === "board" ||
            (event.eventType === "task.csv_imported" &&
              isScheduleView(this.activeView)) ||
            // The timeline shows empty sections too. A concurrent section event
            // invalidates the in-flight snapshot, so fetch its replacement.
            (isSectionEvent && this.activeView === "timeline") ||
            (isSectionDeleted && this.activeView === "calendar"));

        if (isSectionEvent) {
          if (eventProjectId) {
            this.data.invalidateSectionCache(eventProjectId);
          } else {
            this.data.invalidateSectionCache();
          }
          if (!willReloadActiveProject) {
            this.paneHost.taskPane?.refreshSections?.(true);
          }
          if (
            isSectionDeleted &&
            (isForActiveProject ||
              !this.activeProjectId ||
              isWorkbenchView(this.activeView)) &&
            (!willReloadActiveProject || this.data.shouldFilterTasksForActiveView())
          ) {
            void this.paneHost.taskPane?.syncFromServer?.();
          }
        }
        this.paneHost.taskPane?.handleRealtimeEvent(event);
        if (
          event.eventType === "task.deleted" ||
          event.eventType === "task.removed"
        ) {
          this.paneHost.removeTaskFromNavigationCache(
            event.taskId ?? null,
            this.activeWorkspaceId,
          );
        } else if (
          event.eventType === "task.restored" &&
          this.activeWorkspaceId
        ) {
          void this.lifecycle.refreshUserNavigation(this.activeWorkspaceId);
        }
        if (event.eventType === "project.placements.changed") {
          void this.paneHost.taskPane?.refreshMemberships?.();
        }
        if (
          ["list", "board", "timeline", "calendar"].includes(this.activeView) &&
          this.activeProjectId
        ) {
          if (
            isForActiveProject &&
            event.eventType === "project.placements.changed"
          ) {
            return "reload";
          }
          if (
            event.eventType === "task.restored" ||
            (event.eventType.startsWith("task.") &&
              this.data.placements.some(
                (p) =>
                  p.taskId === event.taskId || p.taskId === event.task?.id,
              ))
          ) {
            return "reload";
          }
        }
        if (willReloadActiveProject) {
          return "reload";
        }
        return event.eventType.indexOf("task.") === 0 &&
          this.data.shouldFilterTasksForActiveView()
          ? "reload"
          : undefined;
      },
      onResync: () => {
        this.data.invalidateSectionCache();
        this.paneHost.taskPane?.refreshSections?.(true);
        void this.paneHost.taskPane?.syncFromServer();
      },
      isStillAuthenticatedFor: (wsId) =>
        this.host.authState === "authenticated" &&
        !this.isSpecialRoute() &&
        this.activeWorkspaceId === wsId,
    });
    this.renderState = new WorkspaceRenderState(this.realtimeBridge, this.lifecycle);
    this.sidebar = new WorkspaceSidebar({
      host,
      chrome: this.chrome,
      lazyLoader: this.lazyLoader,
      renderState: this.renderState,
      data: this.data,
      lifecycle: this.lifecycle,
      prefs: this.prefs,
      templates: this.templates,
      workbench: this.workbenchHost,
      getWorkspaceId: () => this.activeWorkspaceId,
      getProjectId: () => this.activeProjectId,
      getView: () => this.activeView,
      onSelectView: (view) => this.switchView(view),
      onSelectProject: (projectId) => void this.openProjectDefault(projectId),
      onOpenSearch: () => void this.openSearch(),
      onOpenInvite: () => void this.openInviteDialog(),
      onSignOut: () => {
        const signOut = () => void this.requestSignOut();
        if (this.leavePortfolio() && !this.workbenchHost.deferMyTaskLeave(signOut)) signOut();
      },
      onToggleSidebar: () => this.toggleSidebar(),
      onSidebarWidthCommit: (width) => this.commitSidebarWidth(width),
    });
  }

  attach(signal: AbortSignal): void {
    this.listenersController?.abort();
    const controller = new AbortController();
    this.listenersController = controller;
    if (typeof window === "undefined") return;

    this.sidebar.attach(controller.signal);
    window.addEventListener(
      "popstate",
      () => {
        const root = this.host.ensureMountNodes?.();
        if (!root) {
          if (this.leavePortfolio()) this.applyRouteFromLocation();
          return;
        }
        let returnedToList = false;
        this.navigation.pop(
          root,
          () => {
            if (this.activeView==="portfolios" && this.utilityHost.portfoliosCtrl?.backToItemList()) {
              returnedToList = true;
              return null;
            }
            // Let navigation.pop roll back to the draft's history entry on
            // cancellation. Replacing the target URL would erase the previous page.
            if (this.host.signingOut || !this.leavePortfolio()) return Promise.resolve(false);
            const pane = this.paneHost.taskPane;
            // A tab change can temporarily hide the editor (e.g. Settings).
            // Returning to the same mounted task does not abandon its draft.
            const target = parseRouteState();
            if (pane && target.taskId === this.paneHost.taskPaneTaskId &&
              target.taskId === this.activeTaskId && target.projectId === this.activeProjectId &&
              target.workspaceId === this.activeWorkspaceId) {
              return pane.canChangeView() ? this.workbenchHost.confirmMyTaskLeave() : Promise.resolve(false);
            }
            const leave = pane?.confirmLeave("history");
            if (leave) return leave.then(async (allowed) => {
              if (!allowed) {
                this.syncUrlState();
                return false;
              }
              if (this.paneHost.taskPane !== pane) return false;
              const workbench = this.workbenchHost.confirmMyTaskLeave();
              if (workbench && !await workbench) return false;
              this.paneHost.dispose();
              return true;
            });
            return this.workbenchHost.confirmMyTaskLeave();
          },
          (note) => { if (!returnedToList) this.applyRouteFromLocation(note); },
        );
      },
      { signal: controller.signal },
    );
    window.addEventListener(
      "beforeunload",
      (event) => {
        if (
          this.workbenchHost.personal?.unsynced ||
          this.paneHost.taskPane?.blocksNavigation() ||
          this.workbenchHost.hasMyTaskChanges()
        ) {
          event.preventDefault();
          event.returnValue = true;
        }
      },
      { signal: controller.signal },
    );
    const hostWindow = window;
    const syncTimer = hostWindow.setInterval(() => {
      if (!document.hidden) void this.workbenchHost.personal?.refresh();
    }, 60_000);
    controller.signal.addEventListener(
      "abort",
      () => {
        hostWindow.clearInterval(syncTimer);
        this.workbenchHost.destroyPersonalSync();
      },
      { once: true },
    );
    for (const event of ["online", "focus"]) {
      window.addEventListener(
        event,
        () => void this.workbenchHost.personal?.refresh(),
        { signal: controller.signal },
      );
    }
    window.addEventListener(
      "storage",
      (event) => {
        if (event.key?.endsWith(":sync") && event.key.startsWith("prood:")) {
          void this.workbenchHost.personal?.refresh();
        }
        if (
          this.activeWorkspaceId &&
          event.key === "prood:inbox-changed:" + this.activeWorkspaceId
        ) {
          if (this.activeView !== "home" && this.activeView !== "inbox") {
            this.workbenchHost.scheduleUnreadCount();
          }
          if (this.activeView !== "my-tasks" && this.activeView !== "trash") {
            this.workbenchHost.refreshWorkbenchView();
          }
        }
      },
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:workbench-refresh",
      () => {
        if (this.activeView !== "home" && this.activeView !== "inbox") {
          this.workbenchHost.scheduleUnreadCount();
        }
      },
      { signal: controller.signal },
    );
    controller.signal.addEventListener("abort", () => {
      this.workbenchHost.cancelUnreadTimer();
      this.navigation.reset();
    });
    window.addEventListener(
      "keydown",
      (event) => this.handleGlobalKeydown(event as KeyboardEvent),
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:view-tabs-refresh",
      () => void this.reloadViewTabs(true),
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:preferences-refresh",
      () => void this.prefs.refreshUiPreferences(),
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:templates-refresh",
      () => {
        if (this.activeWorkspaceId) {
          void this.templates.refreshTemplates(
            this.activeWorkspaceId,
            this.activeProjectId,
          );
        }
      },
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:inbox-unread",
      (event) => {
        const detail = (
          event as CustomEvent<{ count?: unknown; workspaceId?: string }>
        ).detail;
        this.workbenchHost.applyUnreadCountEvent(detail);
      },
      { signal: controller.signal },
    );
    signal.addEventListener("abort", () => controller.abort(), {
      once: true,
      signal: controller.signal,
    });
  }

  detach(): void {
    this.statusEditor?.close();
    this.completionFeedback.reset();
    this.paneHost.clearCommentDrafts();
    this.lifecycle.quickCreate.reset();
    this.lifecycle.sidebarOrders = new SidebarOrders();
    this.projectHeader.reset();
    this.listenersController?.abort();
    this.listenersController = null;
    this.realtimeBridge.close();
    this.paneHost.dispose();
    this.projectViews.destroy();
    this.utilityHost.destroyAll();
    this.host.loginFormEl = null;
  }

  getSearchPalette(): SearchPaletteController | null {
    return this.utilityHost.searchPalette;
  }
  getActiveWorkspaceId(): WorkspaceId | null {
    return this.activeWorkspaceId;
  }
  getActiveProjectId(): ProjectId | null {
    return this.activeProjectId;
  }
  getActiveView(): ShellView {
    return this.activeView;
  }

  onTranslationsChanged(): void {
    this.utilityHost.searchPalette?.syncLabels();
    this.utilityHost.inviteDialog?.syncLabels();
    this.prefs.syncThemeToggles();
    this.prefs.syncLocaleToggles();
  }

  async applySession(profile: MeResponse): Promise<void> {
    this.routeExplicitView = parseRouteState().explicitView;
    await this.host.ensureViewMessages();
    await this.prefs.applySessionPreferences(profile.preferences);

    const userChanged =
      this.activeUserId !== null && this.activeUserId !== profile.user.id;
    if (userChanged) {
      this.paneHost.clearSessionDrafts();
      this.resetWorkspaceState();
      this.projectViews.resetViewSingletons();
    }
    this.activeUserId = profile.user.id;

    const memberships = profile.memberships ?? [];
    if (memberships.length > 0 && !this.isSpecialRoute()) {
      const initial = parseRouteState();
      this.routeExplicitView = initial.explicitView;
      const validWs = memberships.find(
        (membership) => membership.workspaceId === initial.workspaceId,
      );
      if (
        !this.activeWorkspaceId ||
        !memberships.some(
          (membership) => membership.workspaceId === this.activeWorkspaceId,
        )
      ) {
        if (this.activeWorkspaceId) this.resetWorkspaceState();
        this.activeWorkspaceId = validWs
          ? validWs.workspaceId
          : memberships[0]!.workspaceId;
        if (initial.projectId) this.activeProjectId = initial.projectId;
        this.activeView = initial.view;
        this.workbenchHost.personalViews.enter(
          profile.user.id,
          this.activeWorkspaceId,
          new URLSearchParams(window.location.search),
        );
        this.tabs.activeCustomViewTabId = initial.customViewTabId;
        this.taskFilters = initial.filters;
        this.activeTaskId = initial.taskId;
        if (initial.view === "messages") {
          this.projectViews.setPendingMessageId(initial.messageId);
        }
      }
      this.tabs.allowDefaultViewTab =
        !initial.explicitView && initial.customViewTabId === null;
      this.tabs.defaultAppliedForProject = null;
      this.syncAuthorityState();
      this.render();
      await this.loadWorkspaceData(this.activeWorkspaceId);
      return;
    }

    if (this.activeWorkspaceId) {
      this.resetWorkspaceState();
    }
    this.render();
  }

  resetSession(options: { clearPreferences: boolean }): void {
    this.paneHost.clearSessionDrafts();
    this.historyNote = undefined;
    this.navigation.reset();
    this.cancelPendingWorkspaceMutations();
    this.realtimeBridge.close();
    this.guard.invalidateSession();
    this.activeUserId = null;
    this.activeWorkspaceId = null;
    this.activeView = "list";
    this.projectViews.resetViewSingletons();
    this.clearWorkspaceScopedData();
    this.projectViews.destroy();
    this.utilityHost.destroyAll();
    this.tabs.resetSession();
    this.workbenchHost.resetSession();
    this.prefs.reset(options);
    this.render();
  }

  private toggleSidebar(): void {
    this.prefs.toggleSidebar();
  }

  private commitSidebarWidth(width: number): void {
    this.prefs.commitSidebarWidth(width);
  }

  syncThemeToggles(): void {
    this.prefs.syncThemeToggles();
  }

  syncLocaleToggles(): void {
    this.prefs.syncLocaleToggles();
  }

  async openInviteDialog(): Promise<void> {
    await this.utilityHost.openInviteDialog();
  }

  async openSearch(savedName?: string): Promise<void> {
    await this.utilityHost.openSearch(savedName);
  }

  private leaveTaskPaneForSearch(
    item: Pick<WorkspaceSearchItemDto, "entityType" | "projectId">,
  ): boolean | Promise<boolean> {
    const pane = this.paneHost.taskPane;
    const confirmation = pane?.confirmLeave("task");
    const leave = () => {
      if (this.paneHost.taskPane !== pane) return false;
      if (!pane && !this.activeTaskId) return true;
      if (item.entityType === "project" && item.projectId === this.activeProjectId) {
        this.paneHost.closeTaskPane();
      } else {
        // Keep the source URL until the result navigation records its history entry.
        this.paneHost.dispose();
        this.activeTaskId = null;
      }
      return true;
    };
    return confirmation ? confirmation.then(allowed => allowed && leave()) : leave();
  }

  async openTaskPane(taskId: TaskPublicId): Promise<void> {
    await this.paneHost.openTaskPane(taskId);
  }

  private beginNavigationTransition(): void {
    this.statusEditor?.close();
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.guard.bumpOp("messageNavigation");
  }

  render(): void {
    const root = this.host.ensureMountNodes();
    if (!root) return;

    if (this.host.authState !== "unauthenticated") {
      this.host.loginFormEl = null;
    }

    const viewKey = this.tabs.activeCustomViewTabId ?? this.activeView;
    const listViewport = root.querySelector<HTMLElement>("[data-list-scroll]");
    if (this.host.authState === "authenticated" && !this.data.workspaceLoadError) {
      const resume = () => {
        if (this.host.isConnected) this.render();
      };
      const tabs = root.querySelector<HTMLElement>("[data-project-view-tabs]");
      if (
        tabs &&
        tabs.dataset.tabProject === this.activeProjectId &&
        tabs.dataset.tabView === viewKey &&
        this.data.projects.some((p) => p.id === this.activeProjectId) &&
        deferRender(tabs, "shell", resume)
      ) {
        return;
      }
      const header = root.querySelector<HTMLElement>("[data-project-header]");
      if (
        header &&
        header.dataset.projectHeader === this.activeProjectId &&
        header.dataset.headerView === viewKey &&
        deferRender(header, "shell", resume)
      ) {
        return;
      }
      if (
        listViewport &&
        this.activeView === "list" &&
        this.activeProjectId === listViewport.dataset.listScroll &&
        this.data.projects.some(
          (p) => p.id === this.activeProjectId && canWriteProject(p),
        ) &&
        deferRender(listViewport, "shell", resume)
      ) {
        return;
      }
      const boardEl = root.querySelector<HTMLElement>("[data-board-project]");
      if (
        boardEl &&
        this.activeView === "board" &&
        boardEl.dataset.boardProject === this.activeProjectId &&
        this.data.projects.some((p) => p.id === this.activeProjectId) &&
        (!tabs || tabs.dataset.tabView === viewKey) &&
        deferRender(boardEl, "shell", resume)
      ) {
        return;
      }
    }
    const restoreState = this.renderState.captureWorkspace(root, listViewport, this.activeView);
    const t = this.host.i18n.t;
    const route = this.routeKind();
    const isInvite = route === "invite";
    const isConsent = route === "consent";
    const memberships = this.host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === this.activeWorkspaceId) ?? null;
    const hasSession =
      this.host.authState === "authenticated" &&
      this.host.sessionProfile !== null;
    const hasWorkspace =
      hasSession && !isConsent && !isInvite && memberships.length > 0;

    if (this.host.authState !== "loading") {
      ensureViewsStylesheet();
    }
    this.paneHost.syncVisibility(hasWorkspace);
    this.utilityHost.ensureInviteDialogMounted();
    root.replaceChildren();

    const wsSelect = hasWorkspace
      ? this.chrome.buildWorkspaceSelect(
          this.host,
          this.activeWorkspaceId,
          (workspaceId) => void this.selectWorkspace(workspaceId),
        )
      : null;
    const activeProject = hasWorkspace
      ? (this.data.projects.find((p) => p.id === this.activeProjectId) ?? null)
      : null;
    const buildNonWorkspaceHeader = (): HTMLElement =>
      this.chrome.buildNonWorkspaceHeader({
        host: this.host,
        hasSession,
        onSignOut: () => void this.requestSignOut(),
        createThemeToggle: (variant) => this.prefs.createThemeToggle(variant),
        createLocaleToggle: () => this.prefs.createLocaleToggle(),
        onResetChrome: () => {
          this.lifecycle.quickCreate.reset();
          this.projectHeader.reset();
        },
      });

    root.classList.toggle("prood-shell-root--workspace", hasWorkspace);
    const main = el("main", {
      cls: hasWorkspace ? "prood-main prood-main--workspace" : "prood-main",
    });

    if (this.host.authState === "loading") {
      main.appendChild(loadingEl(t));
      root.append(buildNonWorkspaceHeader(), main);
      return;
    }

    if (this.host.authState === "unauthenticated") {
      if (this.host.loginFormMod) {
        if (!this.host.loginFormEl) {
          this.host.loginFormEl =
            new this.host.loginFormMod.ProodLoginFormElement();
        }
        this.host.loginFormEl.setI18n(this.host.i18n);
        main.appendChild(this.host.loginFormEl);
      } else {
        main.appendChild(loadingEl(t));
        void this.ensureLoginForm();
      }
      root.append(buildNonWorkspaceHeader(), main);
      return;
    }

    if (this.host.sessionProfile) {
      const user = this.host.sessionProfile.user;
      if (this.host.signOutError) {
        main.appendChild(
          el("p", {
            cls: "prood-auth-feedback",
            attrs: { role: "alert", "data-signout-error": true },
            text: this.host.signOutError,
          }),
        );
      }
      if (isConsent) {
        if (!this.host.consentViewMod) {
          main.appendChild(loadingEl(t));
          void this.host.ensureConsentView().then(() => this.render());
        } else {
          const signedQuery =
            typeof window !== "undefined" ? this.signedOAuthQuery() : undefined;
          if (signedQuery) {
            const { clientId } =
              this.host.consentViewMod.parseConsentQuery(signedQuery);
            if (clientId && this.host.consentClientFetchedFor !== clientId) {
              this.host.consentClientFetchedFor = clientId;
              void this.host.consentViewMod
                .fetchConsentClientName(clientId)
                .then((name) => {
                  if (name) {
                    this.host.consentClientName = name;
                    this.render();
                  }
                });
            }
          }
          main.appendChild(
            this.host.consentViewMod.renderConsentView({
              i18n: this.host.i18n,
              signedQuery: signedQuery ?? "",
              clientName: this.host.consentClientName,
              error: this.host.consentError,
              submitting: this.host.consentSubmitting,
              onApprove: () => void this.host.submitConsent(true),
              onDeny: () => void this.host.submitConsent(false),
            }),
          );
        }
        root.append(buildNonWorkspaceHeader(), main);
        return;
      }

      main.appendChild(
        el("p", {
          cls: "prood-identity-bar",
          text: t("auth.signedInAs", {
            name: user.displayName,
            email: user.email,
          }),
        }),
      );

      if (memberships.length === 0 || isInvite) {
        main.setAttribute("aria-label", t("aria.taskList"));
        if (this.emptyViewMod) {
          if (isInvite) {
            main.appendChild(
              this.emptyViewMod.renderAuthenticatedInviteRoute({
                i18n: this.host.i18n,
                userEmail: user.email,
                onLeave: () => void this.host.refreshSession(),
              }),
            );
          } else {
            main.append(
              ...this.emptyViewMod.renderEmptyWorkspaceView(this.host.i18n, {
                canCreateWorkspace: Boolean(user.isInstanceAdmin),
                onWorkspaceCreated: () => void this.host.refreshSession(),
              }),
            );
          }
        } else {
          main.appendChild(loadingEl(t));
          void this.ensureEmptyWorkspaceView();
        }
        this.projectViews.disposeAutomation();
        root.append(buildNonWorkspaceHeader(), main);
        return;
      }

      appendWorkspaceLayout(main, {
        i18n: this.host.i18n,
        user,
        workspaceId: this.activeWorkspaceId,
        workspaceRole: activeMembership?.role ?? null,
        project: activeProject,
        view: this.activeView,
        viewKey,
        liveNotice: this.liveNotice,
        prefs: this.prefs,
        data: this.data,
        lifecycle: this.lifecycle,
        tabs: this.tabs,
        header: this.projectHeader,
        workbench: this.workbenchHost,
        utilities: this.utilityHost,
        views: this.projectViews,
        getTaskFilters: () => this.taskFilters,
        setTaskFilters: (filters) => this.setTaskFilters(filters),
        openSettings: () => this.switchView("settings"),
        refreshWorkspace: (workspaceId, projectId) => {
          if (this.activeWorkspaceId !== workspaceId) return;
          if (projectId !== undefined && this.activeProjectId !== projectId) return;
          void this.loadWorkspaceData(workspaceId, true);
        },
        renderSidebar: () => this.sidebar.render(wsSelect),
      });
    }

    root.append(main);
    this.completionFeedback.sync();
    restoreState(this.activeView, this.activeProjectId);
  }

  private signedOAuthQuery(): string | undefined {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    if (!params.get("client_id") || !params.get("sig")) return undefined;
    return window.location.search.replace(/^\?/, "");
  }

  private async requestSignOut(): Promise<void> {
    if (this.host.signingOut) return;
    const pane = this.paneHost.taskPane;
    const decision = pane?.confirmLeave("signout", this.paneHost.hasCommentDrafts());
    if (decision) {
      if (!await decision || this.paneHost.taskPane !== pane || !this.host.isConnected) return;
    } else if (this.paneHost.hasCommentDrafts() &&
        !window.confirm(this.host.i18n.t("taskPane.leave.signOutDrafts"))) {
      return;
    }
    // No new edits may be made after the user approved leaving. Keep the
    // underlying editors intact in case the request fails.
    const progress = el("dialog", {
      cls: "prood-task-pane-leave-dialog",
      attrs: { "aria-label": this.host.i18n.t("auth.signingOut") },
      text: this.host.i18n.t("auth.signingOut"),
    });
    progress.addEventListener("cancel", event => event.preventDefault());
    this.host.append(progress);
    try {
      progress.showModal();
      await this.host.signOut();
    } finally {
      progress.close();
      progress.remove();
    }
  }

  private handleGlobalKeydown(keydown: KeyboardEvent): void {
    if (this.host.signingOut) return;
    handleWorkspaceKeydown(keydown, {
      isAuthenticated: this.host.authState === "authenticated",
      isSpecialRoute: this.isSpecialRoute(),
      hasActiveWorkspace: this.activeWorkspaceId !== null,
      hasVisibleTaskPane: Boolean(
        this.paneHost.taskPane && !this.paneHost.taskPane.element.hidden,
      ),
      taskPaneElement: this.paneHost.taskPane?.element,
      isTaskPaneModal: this.paneHost.isModal(),
      hasTaskPaneNestedLayer: this.paneHost.hasNestedLayer(),
      hasTaskPane: this.paneHost.taskPane !== null,
      activeTaskId: this.activeTaskId,
      getNavigableTasks: () => this.paneHost.getNavigableTasks(),
      openSearch: () => void this.openSearch(),
      openShortcuts: () => this.openShortcutsDialog(),
      closeTaskPane: () => this.paneHost.requestCloseTaskPane(),
      switchView: (view) => this.switchView(view),
      moveTaskSelection: (delta) => this.paneHost.moveTaskSelection(delta),
      openTaskPane: (taskId) => void this.openTaskPane(taskId),
    });
  }

  private syncRealtime(beforeSnapshot = false) {
    const wsId =
      this.host.authState === "authenticated" && !this.isSpecialRoute()
        ? this.activeWorkspaceId
        : null;
    return this.realtimeBridge.sync(wsId, this.activeUserId, beforeSnapshot);
  }

  private ensureCopySupport(): Promise<void> {
    if (this.clipboardReady) return Promise.resolve();
    if (!this.clipboardLoadPromise) {
      this.clipboardLoadPromise = import("./clipboard.js")
        .then((mod) => {
          mod.ensureCopyCommandListener(() => ({
            copied: this.host.i18n.t("copy.copied"),
            failed: this.host.i18n.t("copy.failed"),
          }));
          this.clipboardReady = true;
        })
        .finally(() => {
          this.clipboardLoadPromise = null;
        });
    }
    return this.clipboardLoadPromise;
  }

  private ensureLoginForm(): Promise<void> {
    if (this.host.loginFormMod) return Promise.resolve();
    return this.lazyLoader.load("lf", async () => {
      const [mod] = await Promise.all([
        import("./login-form.js"),
        this.host.ensureViewMessages(),
      ]);
      mod.registerProodLoginForm();
      this.host.loginFormMod = mod;
    });
  }

  private ensureEmptyWorkspaceView(): Promise<void> {
    if (this.emptyViewMod) return Promise.resolve();
    return this.lazyLoader.load("ev", async () => {
      const [mod] = await Promise.all([
        import("./empty-workspace-view.js"),
        this.host.ensureViewMessages(),
      ]);
      this.emptyViewMod = mod;
    });
  }

  private ensureActiveView(): Promise<void> {
    const view = this.activeView;
    if (isWorkbenchView(view)) return this.workbenchHost.ensureWorkbench();
    if (view === "settings") return this.utilityHost.ensureSettingsPanel();
    if (view === "audit") return this.utilityHost.ensureAuditViewer();
    if (view === "portfolios") return this.utilityHost.ensurePortfoliosView();
    if (view === "dev-flow") return this.projectViews.ensureDevFlowView();
    if (view === "overview") return this.projectViews.ensureOverviewView();
    if (view === "messages") return this.projectViews.ensureMessagesView();
    if (view === "files") return this.projectViews.ensureFilesView();
    if (view === "board") return this.projectViews.ensureBoard();
    if (view === "automation") return this.projectViews.ensureAutomation();
    if (view === "dashboard") return this.projectViews.ensureDashboard();
    if (view === "notes") return this.projectViews.ensureKnowledge();
    if (isScheduleView(view)) return this.projectViews.ensureTimeline();
    return this.projectViews.ensureTaskList();
  }

  private setTaskFilters(filters: TaskFilterState, switchToList = false): void {
    this.taskFilters = filters;
    this.tabs.activeCustomViewTabId = null;
    if (switchToList) {
      this.activeView = "list";
      if (!this.paneHost.taskPane?.blocksNavigation()) {
        this.activeTaskId = null;
        this.paneHost.dispose();
      }
      void this.projectViews.ensureTaskList();
    }
    this.syncUrlState();
    if (isFilterView(this.activeView) && this.activeProjectId) {
      void this.loadProjectData(this.activeProjectId);
    } else {
      this.render();
    }
  }

  private clearProjectViewTabs(): void {
    this.tabs.clearProjectViewTabs();
    this.data.clearProjectDataFields();
  }

  private buildAuthoritySnapshot(): AuthoritySnapshot | null {
    const profile = this.host.sessionProfile;
    if (this.host.authState !== "authenticated" || !profile) {
      return null;
    }
    const workspaceId = this.activeWorkspaceId ?? "";
    const workspaceRole =
      profile.memberships.find((m) => m.workspaceId === workspaceId)?.role ?? "";
    const projectId = this.activeProjectId ?? "";
    const projectRole =
      this.data.projects.find((p) => p.id === projectId)?.myRole ?? "";
    return {
      userId: profile.user.id,
      workspaceId,
      workspaceRole,
      projectId,
      projectRole,
    };
  }

  private syncAuthorityState(): boolean {
    if (!this.guard.syncAuthority(this.buildAuthoritySnapshot())) {
      return false;
    }
    this.statusEditor?.close();
    this.guard.bumpOp("projectData");
    this.tabs.clearPendingLayoutSaveState();
    this.projectViews.resetViewSingletons();
    this.projectHeader.reset();
    this.lifecycle.clearDraftsOnAuthorityChange();
    this.templates.clearDraftsOnAuthorityChange();
    this.tabs.clearDraftsOnAuthorityChange();
    this.clearFeedback();
    this.liveNotice = "";
    this.utilityHost.resetDialogs();
    this.chrome.closeShortcutsDialog();
    this.paneHost.dispose();
    return true;
  }

  private cancelPendingProjectMutations(): void {
    this.guard.invalidateProjectMutations();
    this.lifecycle.clearPendingProjectMutations();
    this.templates.clearPendingMutations();
    this.tabs.clearPendingMutations();
  }

  private cancelPendingWorkspaceMutations(): void {
    this.guard.invalidateWorkspaceMutations();
    this.lifecycle.clearPendingWorkspaceMutations();
    this.templates.clearPendingMutations();
    this.tabs.clearPendingMutations();
  }

  private clearFeedback(): void {
    this.lifecycle.clearFeedback();
  }

  private clearWorkspaceScopedData(): void {
    this.workbenchHost.clearWorkspaceData();
    this.projectHeader.reset();
    this.beginNavigationTransition();
    this.guard.bumpOp("projectData");
    this.utilityHost.clearWorkspaceControllers();
    this.projectViews.clearWorkspaceControllers();
    this.paneHost.dispose();
    this.activeTaskId = null;
    this.taskFilters = { ...DEFAULT_TASK_FILTERS };
    this.realtimeBridge.clearPendingEvents();
    this.activeProjectId = null;
    this.data.clearWorkspaceData();
    this.tabs.clearPendingLayoutSaveState();
    this.tabs.activeViewLayout = {};
    this.lifecycle.clearWorkspaceData();
    this.templates.clearWorkspaceData();
    this.highlightedTaskId = null;
    this.clearFeedback();
    this.liveNotice = "";
    this.utilityHost.resetDialogs();
  }

  private resetWorkspaceState(): void {
    this.paneHost.clearCommentDrafts();
    this.cancelPendingWorkspaceMutations();
    this.realtimeBridge.close();
    this.guard.invalidateWorkspace();
    this.activeWorkspaceId = null;
    this.activeView = "list";
    this.clearWorkspaceScopedData();
    this.tabs.resetWorkspace();
    this.utilityHost.destroyDialogs();
    this.chrome.removeShortcutsDialog();
  }

  private applyRouteFromLocation(note?: NoteId): void {
    if (
      this.host.authState !== "authenticated" ||
      !this.host.sessionProfile
    ) {
      return;
    }
    const memberships = this.host.sessionProfile.memberships;
    if (memberships.length === 0) return;
    const route = parseRouteState();
    this.routeExplicitView = route.explicitView;
    const targetWs =
      memberships.find(
        (membership) => membership.workspaceId === route.workspaceId,
      )?.workspaceId ?? memberships[0]!.workspaceId;
    const previousView = this.activeView;
    this.workbenchHost.personalViews.enter(
      this.host.sessionProfile.user.id,
      targetWs,
      new URLSearchParams(window.location.search),
    );
    const previousTaskId = this.activeTaskId;
    this.beginNavigationTransition();
    this.activeView = route.view;
    if (route.view === "portfolios" && targetWs === this.activeWorkspaceId) {
      this.utilityHost.portfoliosCtrl?.restoreRoute(
        new URLSearchParams(window.location.search),
      );
    }
    if (route.view === "messages") {
      this.projectViews.setPendingMessageId(route.messageId);
    }
    this.historyNote = route.view === "notes" ? note : undefined;
    this.taskFilters = route.filters;
    this.activeTaskId = route.taskId;
    this.tabs.activeCustomViewTabId = route.customViewTabId;
    const tab = this.tabs.viewTabs.find(
      (item) => item.id === route.customViewTabId,
    );
    this.tabs.activeViewLayout = tab ? this.tabs.resolveTabLayout(tab) : {};
    if (targetWs !== this.activeWorkspaceId) {
      this.cancelPendingWorkspaceMutations();
      this.clearWorkspaceScopedData();
      this.guard.invalidateWorkspace();
      this.activeWorkspaceId = targetWs;
      this.activeProjectId = route.projectId;
      this.tabs.activeCustomViewTabId = route.customViewTabId;
      this.activeTaskId = route.taskId;
      this.taskFilters = route.filters;
      this.tabs.allowDefaultViewTab =
        !route.explicitView && route.customViewTabId === null;
      this.tabs.defaultAppliedForProject = null;
      const taskToOpen = route.taskId;
      const loadPromise = this.loadWorkspaceData(targetWs);
      const routeToken = this.guard.begin("routeNavigation", "workspace");
      void loadPromise.then(() => {
        if (
          taskToOpen &&
          this.guard.isCurrent(routeToken) &&
          this.activeWorkspaceId === targetWs &&
          this.activeTaskId === taskToOpen &&
          !this.paneHost.taskPane
        ) {
          void this.openTaskPane(taskToOpen);
        }
      });
      return;
    }
    if (route.view === "notes" && !route.projectId && this.activeProjectId) {
      this.resetProjectScopedState({ preserveView: true, keepFilters: true });
      this.activeProjectId = null;
      this.syncRealtime();
    }
    if (
      route.projectId &&
      route.projectId !== this.activeProjectId &&
      this.data.projects.some((project) => project.id === route.projectId)
    ) {
      const taskToOpen = route.taskId;
      this.taskFilters = route.filters;
      this.tabs.allowDefaultViewTab =
        !route.explicitView && route.customViewTabId === null;
      this.tabs.defaultAppliedForProject = null;
      const selectPromise = this.selectProject(
        route.projectId,
        false,
        false,
        true,
        route.customViewTabId,
        false,
      );
      const routeToken = this.guard.begin("routeNavigation", "project");
      void selectPromise.then(() => {
        if (
          taskToOpen &&
          this.guard.isCurrent(routeToken) &&
          this.activeProjectId === route.projectId &&
          !this.paneHost.taskPane
        ) {
          void this.openTaskPane(taskToOpen);
        }
      });
      if (previousView !== "audit" && route.view === "audit") {
        void this.utilityHost.ensureAuditViewer(true);
      }
      if (previousView !== "portfolios" && route.view === "portfolios") {
        void this.utilityHost.ensurePortfoliosView(true);
      }
      return;
    }
    void this.ensureActiveView();
    if (previousView !== "audit" && route.view === "audit") {
      void this.utilityHost.ensureAuditViewer(true);
    }
    if (previousView !== "portfolios" && route.view === "portfolios") {
      void this.utilityHost.ensurePortfoliosView(true);
    }
    if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
    if (route.taskId && (route.taskId !== previousTaskId || !this.paneHost.taskPane)) {
      this.render();
      void this.openTaskPane(route.taskId);
    } else if (!route.taskId && previousTaskId && this.paneHost.taskPane) {
      this.paneHost.closeTaskPane();
    } else {
      this.render();
    }
  }

  private syncUrlState(push = false): void {
    if (
      typeof window === "undefined" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId ||
      !window.history?.replaceState
    ) {
      return;
    }
    const nextHref = buildSyncedUrlHref(window.location, {
      workload: this.utilityHost.portfoliosCtrl?.routePeriod,
      portfolio: this.utilityHost.portfoliosCtrl?.routeScope,
      workspaceId: this.activeWorkspaceId,
      projectId: this.activeProjectId,
      view: this.activeView,
      customViewTabId: this.tabs.activeCustomViewTabId,
      taskId: this.activeTaskId,
      filters: this.taskFilters,
    });
    const root = this.host.ensureMountNodes();
    if (root) {
      this.navigation.sync(
        root,
        this.workbenchHost.personalViews.sync(this.activeView, nextHref),
        push,
      );
    }
  }

  private async loadWorkspaceData(
    workspaceId: WorkspaceId,
    silent = false,
  ): Promise<void> {
    await this.data.loadWorkspaceData(workspaceId, silent, (before) =>
      this.syncRealtime(before),
    );
  }

  private canManageStatuses(project: ProjectDto): boolean {
    const admin = this.host.sessionProfile?.memberships.some(m => m.workspaceId === project.workspaceId && m.role === "admin");
    const canManage = (this.activeProjectId === project.id ? this.data.activeDevSettings?.canManage : undefined)
      ?? (admin || project.myRole === "admin");
    return canManage && !project.archivedAt && !project.deletedAt;
  }

  private readonly statusManagerFor: import("./status-editor.js").StatusManagerFor = project => {
    if (!this.canManageStatuses(project)) return;
    const user = this.activeUserId;
    const workspace = this.activeWorkspaceId;
    return async (mode, name = "") => {
      const route = this.guard.capture("routeNavigation", "authority");
      const current = () => this.host.isConnected && this.guard.isCurrent(route) &&
        user === this.activeUserId && workspace === this.activeWorkspaceId &&
        this.projects.find(item => item.id === project.id);
      // Replacing a selected status increments the task version. Finish any
      // pending autosave first, without discarding an independent comment draft.
      const pane = this.taskPane;
      const { openStatusEditor } = await import("./status-editor.js");
      if (!current() || this.statusEditor?.open || pane !== this.taskPane) return;
      if (pane && !await pane.flushEdits()) return;
      const latest = current();
      if (!latest || this.statusEditor?.open || pane !== this.taskPane || !this.canManageStatuses(latest)) return;
      const dialog = openStatusEditor(latest, this.host.i18n, mode, name, (result, before) => {
        const target = current();
        if (!target) return;
        const { deletedStatusId, fallbackStatusId } = result;
        const statuses = reconcileStatuses(before, target.statuses, result.statuses);
        this.projects = this.projects.map(p => p.id !== project.id ? p : {
          ...p, statuses, statusFieldId: statuses[0]?.fieldId ?? null,
        });
        if (this.activeProjectId === project.id) {
          if (deletedStatusId) {
            this.tabs.viewTabsLoadedFor = null;
            const tokens = this.taskFilters.status.split(",");
            if (tokens.includes(deletedStatusId)) {
              const next = tokens.map(id => id === deletedStatusId ? fallbackStatusId ?? "none" : id);
              this.taskFilters = { ...this.taskFilters, status: [...new Set(next)].join(",") };
              this.syncUrlState();
            }
          }
          void this.loadProjectData(project.id);
        }
        if (this.paneHost.taskPane) void this.paneHost.taskPane.syncFromServer();
        return statuses;
      });
      this.statusEditor = dialog;
      dialog.addEventListener("close", () => {
        if (this.statusEditor === dialog) this.statusEditor = undefined;
      }, { once: true });
    };
  };

  private async loadProjectData(projectId: ProjectId): Promise<void> {
    await this.data.loadProjectData(projectId);
  }

  private leavePortfolio(): boolean {
    return this.activeView !== "portfolios" || (this.utilityHost.portfoliosCtrl?.leavePortfolio() ?? true);
  }

  private async selectWorkspace(workspaceId: WorkspaceId): Promise<void> {
    if (workspaceId === this.activeWorkspaceId) return;
    if (!this.leavePortfolio() ||
      this.workbenchHost.deferMyTaskLeave(
        () => void this.selectWorkspace(workspaceId),
      )
    ) {
      const select = this.host.querySelector<HTMLSelectElement>(
        "[data-workspace-select]",
      );
      if (select) select.value = this.activeWorkspaceId ?? "";
      return;
    }
    if (this.paneHost.taskPane?.blocksNavigation() && !await this.flushTaskForNavigation()) return;
    this.cancelPendingWorkspaceMutations();
    this.clearWorkspaceScopedData();
    this.guard.invalidateWorkspace();
    this.activeWorkspaceId = workspaceId;
    this.workbenchHost.personalViews.enter(
      this.activeUserId!,
      workspaceId,
      new URLSearchParams(),
    );
    this.tabs.viewTabsLoadedFor = null;
    this.tabs.viewTabs = [];
    this.tabs.activeCustomViewTabId = null;
    this.syncUrlState(true);
    await this.loadWorkspaceData(workspaceId);
  }

  private resetProjectScopedState(options?: {
    switchToList?: boolean;
    preserveHighlight?: boolean;
    keepFilters?: boolean;
    preserveView?: boolean;
    customViewTabId?: ProjectViewTabId | null;
  }): void {
    const switchToList = options?.switchToList ?? false;
    const preserveHighlight = options?.preserveHighlight ?? false;
    const keepFilters = options?.keepFilters ?? false;
    const preserveView = options?.preserveView ?? false;
    const customViewTabId = options?.customViewTabId ?? null;
    this.statusEditor?.close();
    this.cancelPendingProjectMutations();
    this.guard.invalidateProject();
    this.projectHeader.reset();
    invalidateProjectMembersCache();
    this.clearProjectViewTabs();
    this.data.clearActiveProjectSnapshot();
    this.data.visibleTaskIds = null;
    this.liveNotice = "";
    this.utilityHost.searchPalette?.reset();
    this.lifecycle.resetDevSettingsDrafts();
    this.paneHost.dispose();
    this.activeTaskId = null;
    this.tabs.activeCustomViewTabId = customViewTabId;
    this.tabs.defaultAppliedForProject = null;
    if (
      (this.taskFilters.status !== "" ||
        (this.taskFilters.section ?? "") !== "" ||
        (this.taskFilters.cf !== undefined && this.taskFilters.cf.length > 0)) &&
      !keepFilters
    ) {
      const {
        section: _clearedSection,
        cf: _clearedCf,
        ...restFilters
      } = this.taskFilters;
      this.taskFilters = { ...restFilters, status: "" };
    }
    if (!preserveHighlight) this.highlightedTaskId = null;
    this.tabs.allowDefaultViewTab =
      !preserveView &&
      this.activeView !== "settings" &&
      !switchToList &&
      !keepFilters &&
      customViewTabId === null;
    if (!preserveView) {
      this.routeExplicitView = false;
    }
  }

  private readonly openDelivery = async (
    projectId: ProjectId,
    create: boolean,
  ) => {
    const ws = this.activeWorkspaceId;
    const user = this.activeUserId;
    if (!ws || !user) return;
    const res = await listProjects(ws);
    if (this.activeWorkspaceId !== ws || user !== this.activeUserId) return;
    const project = res.ok && res.data.projects.find((p) => p.id === projectId);
    if (!project) {
      this.liveNotice = this.host.i18n.t("pf.unavailable");
      this.render();
      return;
    }
    this.data.projects = res.data.projects;
    await this.selectProject(projectId, true);
    if (
      create &&
      this.activeWorkspaceId === ws &&
      this.activeUserId === user &&
      this.activeProjectId === projectId &&
      this.activeView === "list"
    ) {
      this.lifecycle.openQuickCreate("task");
    }
  };

  private async flushTaskForNavigation(): Promise<boolean> {
    const pane = this.paneHost.taskPane;
    if (!pane) return true;
    const saved = await pane.flushEdits();
    if (this.paneHost.taskPane !== pane) return false;
    if (saved && !pane.blocksNavigation()) return true;
    this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
    this.render();
    return false;
  }

  private openProjectDefault(projectId: ProjectId) {
    if (projectId === this.activeProjectId && this.paneHost.taskPane?.blocksNavigation()) {
      if (!isTaskPaneView(this.activeView)) this.switchView("list");
      return;
    }
    if (this.activeView === "settings" && projectId !== this.activeProjectId) {
      return this.selectProject(projectId);
    }
    return this.selectProject(projectId, true, false, false, null, true, true);
  }

  private async selectProject(
    projectId: ProjectId,
    switchToList = false,
    preserveHighlight = false,
    keepFilters = false,
    customViewTabId: ProjectViewTabId | null = null,
    push = true,
    openDefault = false,
  ): Promise<void> {
    if (
      switchToList &&
      this.workbenchHost.deferMyTaskLeave(
        () =>
          void this.selectProject(
            projectId,
            true,
            preserveHighlight,
            keepFilters,
            customViewTabId,
            push,
            openDefault,
          ),
      )
    ) {
      return;
    }
    if (switchToList && !this.leavePortfolio()) return;
    const destination =
      openDefault && projectId === this.activeProjectId && !this.activeTaskId
        ? (resolveProjectTabs(
            this.tabs.viewTabs,
            this.tabs.tabSettings?.personal,
            this.tabs.tabSettings?.shared,
          ).defaultKey ?? "list")
        : "list";
    const changed =
      projectId !== this.activeProjectId ||
      preserveHighlight ||
      (switchToList &&
        (this.tabs.activeCustomViewTabId ?? this.activeView) !== destination) ||
      (openDefault &&
        this.tabs.activeCustomViewTabId === null &&
        hasActiveTaskFilters(this.taskFilters));
    if (projectId !== this.activeProjectId) {
      if (this.paneHost.taskPane?.blocksNavigation() && !await this.flushTaskForNavigation()) return;
      this.resetProjectScopedState({
        switchToList,
        preserveHighlight,
        keepFilters,
        customViewTabId,
      });
    }
    this.activeProjectId = projectId;
    if (switchToList) {
      this.beginNavigationTransition();
      this.activeView = "list";
      this.tabs.activeCustomViewTabId = null;
      this.tabs.allowDefaultViewTab = false;
    }
    if (openDefault) {
      this.taskFilters = { ...DEFAULT_TASK_FILTERS };
      this.tabs.activeViewLayout = {};
      this.routeExplicitView = false;
      this.tabs.allowDefaultViewTab = true;
      this.tabs.defaultAppliedForProject = null;
    }
    this.clearFeedback();
    this.syncUrlState(push && changed);
    this.syncRealtime();
    this.render();
    if (this.activeWorkspaceId) {
      this.lifecycle.lastRecordedRecentProjectId = projectId;
      void recordUserRecent(this.activeWorkspaceId, {
        targetType: "project",
        targetId: projectId,
      });
    }
    await this.loadProjectData(projectId);
  }

  private switchView(
    view: ShellView,
    shortcut?: HomeFilter,
    push = true,
  ): void {
    if (this.activeView === view && this.tabs.activeCustomViewTabId === null) {
      return;
    }
    if (
      this.workbenchHost.deferMyTaskLeave(() =>
        this.switchView(view, shortcut, push),
      )
    ) {
      return;
    }
    if (!this.leavePortfolio()) return;
    this.historyNote = undefined;
    if (
      this.activeWorkspaceId &&
      this.activeUserId &&
      (view === "inbox" || view === "my-tasks")
    ) {
      this.workbenchHost.personalViews.enter(
        this.activeUserId,
        this.activeWorkspaceId,
        new URLSearchParams(),
        shortcut,
      );
    }
    const reusingWorkbench =
      isWorkbenchView(view) &&
      this.activeWorkspaceId !== null &&
      (this.workbenchHost.wbMod?.hasWorkbenchView(
        view,
        this.activeWorkspaceId,
        this.host.sessionProfile?.user.id ?? null,
      ) ??
        false);
    this.beginNavigationTransition();
    this.activeView = view;
    this.tabs.activeCustomViewTabId = null;
    this.tabs.activeViewLayout = {};
    this.data.visibleTaskIds = null;
    this.tabs.allowDefaultViewTab = false;
    this.clearFeedback();
    this.syncUrlState(push);
    this.syncRealtime();
    this.render();
    if (reusingWorkbench) {
      this.workbenchHost.refreshWorkbenchView();
    }
    if (view === "audit") {
      void this.utilityHost.ensureAuditViewer(true);
    }
    if (view === "portfolios") {
      void this.utilityHost.ensurePortfoliosView(true);
    }
    if (view === "settings") {
      void this.utilityHost.ensureSettingsPanel();
      if (typeof document !== "undefined") {
        const EventCtor = document.defaultView?.Event ?? Event;
        document.dispatchEvent(new EventCtor("prood:admin-refresh"));
      }
      if (this.activeWorkspaceId) {
        void this.loadWorkspaceData(this.activeWorkspaceId);
      }
    } else if (view !== "audit" && view !== "portfolios") {
      void this.ensureActiveView();
      if (isTaskPaneView(view) && this.activeProjectId) {
        void this.loadProjectData(this.activeProjectId);
      }
    }
  }

  private async reloadViewTabs(force = false): Promise<boolean | undefined> {
    return this.tabs.reloadViewTabs(force);
  }

  private async handleViewLayoutChange(
    nextLayout: ProjectViewLayoutDto,
    share?: ColumnSave,
  ): Promise<void> {
    await this.tabs.handleViewLayoutChange(nextLayout, share);
  }

  private openShortcutsDialog(): void {
    this.chrome.openShortcutsDialog({
      host: this.host,
      isSpecialRoute: () => this.isSpecialRoute(),
      getActiveWorkspaceId: () => this.activeWorkspaceId,
    });
  }

  private routeKind(): "consent" | "invite" | "" {
    return getSpecialRouteKind();
  }

  private isSpecialRoute(): boolean {
    return this.routeKind() !== "";
  }
}
