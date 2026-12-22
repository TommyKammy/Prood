import type {
  CustomFieldDefinitionDto,
  InboxUnreadCountResponse,
  MeResponse,
  MoveSidebarProjectRequest,
  ProjectDevSettingsResponse,
  ProjectDto,
  ProjectSectionDto,
  ProjectTemplateDto,
  ProjectViewLayoutDto,
  ProjectTabSettings,
  SaveProjectTabsRequest,
  ProjectViewTabDto,
  TaskDto,
  TaskPlacementDto,
  TaskTemplateDto,
  UpdateUserUiPreferencesRequest,
  UserFavoriteItemDto,
  UserUiPreferencesDto,
  WorkspaceSearchItemDto,
  InboxItemDto,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceAiSettingsResponse,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  resolveProjectTabs,
  PROJECT_TAB_KEYS,
  DEFAULT_UI_THEME,
  clampSidebarWidth,
  normalizeDevPrefix,
  type NoteId,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectTemplateId,
  type ProjectTemplateVisibility,
  type ProjectViewKind,
  type ProjectViewTabId,
  type ProjectVisibility,
  type SectionId,
  type StatusId,
  type SupportedUiLocale,
  type TaskPublicId,
  type TaskTemplateId,
  type UserFavoriteTargetType,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import {
  addUserFavorite,
  apiRequest,
  applyProjectTemplate,
  applyTaskTemplate,
  archiveProject,
  cloneProject,
  createProject,
  createProjectTemplate,
  createTask,
  createTaskTemplate,
  deleteProject,
  deleteProjectTemplate,
  deleteTaskTemplate,
  enableDevProject,
  getProjectDevSettings,
  getWorkspaceSettings,
  listProjectTasks,
  listProjectTemplates,
  listProjects,
  listTaskTemplates,
  listUserFavorites,
  moveSidebarProject,
  recordUserRecent,
  removeUserFavorite,
  restoreProject,
  updateDevProjectSettings,
  updateProject,
  updateWorkspaceSettings,
  type TaskFilterState,
} from "./api.js";
import type { AuditViewerController } from "./audit-viewer.js";
import type { DevFlowViewController } from "./dev-flow-view.js";
import type { ProjectOverviewViewController } from "./project-overview-view.js";
import type { PortfoliosViewController } from "./portfolios-view.js";
import type {
  disposeAutomationView,
  renderAutomationView,
} from "./automation-view.js";
import type { renderDashboardView } from "./dashboard-view.js";
import { alertBanner, el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import {
  applySidebarCollapsed,
  applySidebarWidth,
} from "./sidebar-style.js";
import {
  getUserPreferences,
  getStoredUiPreferences,
  patchUserPreferences,
  resetStoredUiPreferences,
  storeLocale,
  storeSidebarCollapsed,
  storeSidebarWidth,
} from "./preferences-api.js";
import {
  createProjectViewTab,
  deleteProjectViewTab,
  listProjectViewTabs,
  saveProjectTabs,
  reorderProjectViewTabs,
  taskFiltersToViewTabFilters,
  updateProjectViewTab,
  viewKindSupportsFilters,
  viewTabFiltersToTaskFilters,
  type BuiltinProjectTabView,
} from "./project-view-data.js";
import type { InviteModalController } from "./invite-dialog.js";
import type { SearchPaletteController } from "./search-dialog.js";
import type { renderSettingsPanel } from "./settings-panel.js";
import type { ShellView } from "./shell-views.js";
import type { ProodShellElement } from "./shell.js";
import type { renderBoardView } from "./task-board.js";
import type { renderTaskListView } from "./task-list.js";
import {
  invalidateProjectMembersCache,
  listCustomFields,
  listProjectSections,
} from "./task-api.js";
import { PersonalSync } from "./workspace/personal-sync.js";
import type { TaskPaneController } from "./task-pane.js";
import { DEFAULT_THEME, getTheme, setTheme, toggleTheme } from "./theme.js";
import { createNavIcon } from "./nav-icons.js";
import { CompletionFeedback } from "./completion-feedback.js";
import { deferRender } from "./render-session.js";
import { SidebarOrders } from "./sidebar-order.js";
import { QuickCreate, type QuickKind } from "./quick-create.js";
import { canWriteProject } from "./project-permissions.js";
import { ProjectHeader } from "./project-header.js";
import type { renderTimelineView } from "./timeline-view.js";
import {
  type AuthoritySnapshot,
  WorkspaceGenerationGuard,
} from "./workspace/generation-guard.js";
import { WorkspaceRealtimeBridge } from "./workspace/realtime-bridge.js";
import { PersonalViews, type HomeFilter } from "./workspace/personal-views.js";
import { WorkspaceNavigation } from "./workspace/navigation.js";
import {
  buildSyncedUrlHref,
  DEFAULT_TASK_FILTERS,
  getSpecialRouteKind,
  hasActiveTaskFilters,
  HEADER_NAV_VIEWS,
  isFilterView,
  isProjectView,
  isScheduleView,
  isSupportedLocaleValue,
  isTaskPaneView,
  isWorkbenchView,
  parseRouteState,
  sameTaskFilters,
  SIDEBAR_UTILITY_VIEWS,
  SIDEBAR_WORKBENCH_VIEWS,
  sortViewTabs,
} from "./workspace/routing.js";
import { handleWorkspaceKeydown } from "./workspace/shortcuts.js";
import { resolveWorkspaceTodayIso } from "./workspace/task-view-model.js";

declare const __PROOD_VIEWS_CSS_PATH__: string;

/** Injects the hashed view stylesheet once per document, on demand (CSP-safe). */
function ensureViewsStylesheet(): void {
  if (
    typeof document === "undefined" ||
    document.querySelector("link[data-prood-views-css]")
  ) {
    return;
  }
  const href =
    typeof __PROOD_VIEWS_CSS_PATH__ !== "undefined"
      ? __PROOD_VIEWS_CSS_PATH__
      : "/assets/views.css";
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.setAttribute("data-prood-views-css", "");
  (document.head ?? document.documentElement)?.appendChild(link);
}

function translateApiError(i18n: I18nInstance, messageKey: string): string {
  const translated = i18n.t(messageKey as MessageKey);
  return translated === messageKey ? i18n.t("error.generic") : translated;
}

function loadingEl(t: I18nInstance["t"]): HTMLElement {
  return el("p", { cls: "prood-count", text: t("auth.loading") });
}

type ColumnSave = { saved: () => void; tabVersion: number };

/**
 * Authenticated workspace runtime. Dynamically imported by the eager shell so
 * project/task rendering, preference persistence, custom view tabs, and all
 * mutation flows stay out of the initial critical path.
 */
export class ShellWorkspaceRuntime {
  private readonly host: ProodShellElement;
  private listenersController: AbortController | null = null;
  private readonly guard = new WorkspaceGenerationGuard();
  private pendingDevProjectId: ProjectId | null = null;
  private pendingDevWorkspaceId: WorkspaceId | null = null;

  private activeUserId: UserId | null = null;
  private activeWorkspaceId: WorkspaceId | null = null;
  private activeProjectId: ProjectId | null = null;
  private readonly projectHeader = new ProjectHeader();
  private readonly completionFeedback = new CompletionFeedback({
    scope: () => [this.activeUserId, this.activeWorkspaceId, this.activeProjectId,
      this.activeView, this.activeCustomViewTabId].join("/"),
    i18n: () => this.host.i18n,
    dirty: id => this.activeTaskId === id && !!this.taskPane?.hasUnsavedChanges(),
    refresh: () => {
      void this.taskPane?.syncFromServer();
      if (isWorkbenchView(this.activeView)) this.wbMod?.refreshWorkbenchView();
      else if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
    },
    open: id => void this.openTaskPane(id),
  });
  private activeView: ShellView = "list";
  private activeTaskId: TaskPublicId | null = null;
  private historyNote: NoteId | undefined;
  private taskFilters: TaskFilterState = { ...DEFAULT_TASK_FILTERS };
  private projects: ProjectDto[] = [];
  private workspaceSettings: WorkspaceSettingsDto | null = null;
  private aiAvailability: WorkspaceAiPublicAvailabilityDto | null = null;
  private tasks: TaskDto[] = [];
  private placements: TaskPlacementDto[] = [];
  private boardParents: TaskDto[] = [];
  private boardFiltersLoaded: TaskFilterState | null = null;
  private lastAppliedAsOfDate = "";
  private visibleTaskIds: TaskPublicId[] | null = null;
  private sections: ProjectSectionDto[] = [];
  private unsectioned?: ProjectSectionDto;
  private customFields: CustomFieldDefinitionDto[] = [];
  private fieldLoad: "loading" | "failed" | "ready" = "loading";
  private sectionsLoadedFor: ProjectId | null = null;
  private sectionsLoadError = "";
  private readonly sectionCache = new Map<ProjectId, ProjectSectionDto[]>();
  private readonly sectionLoadGen = new Map<ProjectId, number>();
  private globalSectionEpoch = 0;
  private activeViewLayout: ProjectViewLayoutDto = {};
  private layoutSaveLoopId = 0;
  private nextLayoutSaveLoopId = 0;
  private readonly columnSaves = new WeakMap<ProjectViewLayoutDto, ColumnSave>();
  private pendingLayoutSaves = new Map<ProjectViewTabId, ProjectViewLayoutDto>();
  private inFlightLayoutSave: {
    tabId: ProjectViewTabId;
    layout: ProjectViewLayoutDto;
  } | null = null;
  private shortcutsDialogEl: HTMLDialogElement | null = null;
  private shortcutsBackdropPointerDown = false;
  private activeDevSettings: ProjectDevSettingsResponse | null = null;
  private loadingWorkspace = false;
  private workspaceLoadError = "";
  private tasksLoadedFor: ProjectId | null = null;
  private taskLoadError = "";

  private readonly quickCreate = new QuickCreate();
  private sidebarOrders = new SidebarOrders();
  private projectFromMenu = false;
  private newProjectOpen = false;
  private newProjectName = "";
  private newProjectVisibility: ProjectVisibility = "workspace";
  private newProjectEnableDev = false;
  private newProjectPrefix = "";
  private newProjectTemplateId: ProjectTemplateId | "" = "";
  private newProjectBaseDate = "";
  private creatingProject = false;
  private newProjectError = "";

  private taskTitleDraft = "";
  private taskStatusDraft: StatusId | "" = "";
  private taskKindDraft: import("@prood/domain").TaskKind = "task";
  private creatingTask = false;
  private taskCreateError = "";
  private taskCreateNotice = "";
  private highlightedTaskId: TaskPublicId | null = null;

  private savingWorkspaceSettings = false;
  private workspaceSettingsNotice = "";
  private workspaceSettingsError = "";
  private wsDevEnabledDraft: boolean | null = null;
  private savingProjectSettings = false;
  private projectSettingsNotice = "";
  private projectSettingsError = "";
  private devPrefixDraft = "";
  private devStartStatusDraft: StatusId | "" = "";
  private devPrefixDirty = false;
  private devStartStatusDirty = false;
  private projEditDraft: {
    name: string;
    description: string;
    color: ProjectColor | "";
    icon: string;
    visibility: ProjectVisibility;
    projectStatus: ProjectHealthStatus | "";
  } = {
    name: "",
    description: "",
    color: "",
    icon: "",
    visibility: "workspace",
    projectStatus: "",
  };
  private settingsCategory = "general";
  private projEditDirty = false;
  private cloneIncludeTasks = false;
  private deleteProjectConfirmArmed = false;
  private favorites: UserFavoriteItemDto[] = [];
  private readonly togglingFavorites = new Set<string>();
  private lastRecordedRecentProjectId: ProjectId | null = null;
  private archivedProjects: ProjectDto[] = [];
  private showArchivedProjects = false;
  private restoringProject = false;
  private restoreProjectError = "";
  private taskTemplates: TaskTemplateDto[] = [];
  private projectTemplates: ProjectTemplateDto[] = [];
  private selectedTaskTemplateId: TaskTemplateId | "" = "";
  private applyingTaskTemplate = false;
  private savingTemplate = false;
  private templateNotice = "";
  private templateError = "";
  private taskTemplateNameDraft = "";
  private taskTemplateTitleDraft = "";
  private projectTemplateNameDraft = "";
  private projectTemplateVisibilityDraft: ProjectTemplateVisibility = "workspace";
  private projectTemplateChangeNoteDraft = "";

  private searchPalette: SearchPaletteController | null = null;
  private searchPalettePromise: Promise<SearchPaletteController | null> | null =
    null;
  private inviteDialog: InviteModalController | null = null;
  private inviteDialogPromise: Promise<InviteModalController | null> | null =
    null;
  private renderSettingsFn: typeof renderSettingsPanel | null = null;
  private auditViewer: AuditViewerController | null = null;
  private portfoliosCtrl: PortfoliosViewController | null = null;
  private devFlowCtrl: DevFlowViewController | null = null;
  private overviewCtrl: ProjectOverviewViewController | null = null;
  private renderTaskListFn: typeof renderTaskListView | null = null;
  private resetTaskListStateFn: (() => void) | null = null;
  private renderBoardFn: typeof renderBoardView | null = null;
  private resetBoardViewStateFn: (() => void) | null = null;
  private renderDashboardFn: typeof renderDashboardView | null = null;
  private renderAutomationFn: typeof renderAutomationView | null = null;
  private disposeAutomationFn: typeof disposeAutomationView | null = null;
  private renderKnowledgeFn: typeof import("./knowledge-view.js")["renderKnowledgeView"] | null =
    null;
  private renderTimelineFn: typeof renderTimelineView | null = null;
  private wbMod: typeof import("./workbench-view.js") | null = null;
  private taskPane: TaskPaneController | null = null;
  private taskPaneTaskId: TaskPublicId | null = null;
  private taskPaneReturnFocusTaskId: TaskPublicId | null = null;
  private taskPaneReturnFocusEl: HTMLElement | null = null;
  private emptyViewMod: typeof import("./empty-workspace-view.js") | null = null;
  private sidebarMod: typeof import("./project-sidebar.js") | null = null;
  private readonly lazyLoads = new Map<string, Promise<void>>();
  private clipboardReady = false;
  private clipboardLoadPromise: Promise<void> | null = null;
  private readonly realtimeBridge: WorkspaceRealtimeBridge;
  private liveNotice = "";
  private unreadInboxCount: number | null = null;
  private unreadRequest = 0;
  private unreadTimer?: ReturnType<typeof setTimeout>;
  private readonly personalViews = new PersonalViews();
  private personal?: PersonalSync;

  private personalFor(user: string, workspace: string) {
    if (this.personal?.workspace !== workspace || this.personal.user !== user) {
      this.personal?.destroy();
      this.personal = new PersonalSync(user, workspace, this.host.i18n, () => {
        if (this.activeWorkspaceId !== workspace || this.activeUserId !== user) return;
        this.searchPalette?.refreshSaved();
        this.portfoliosCtrl?.refreshPreferences();
        if (isWorkbenchView(this.activeView)) this.render();
      });
      void this.personal.refresh();
    }
    return this.personal;
  }
  private readonly navigation = new WorkspaceNavigation();

  private sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  private sidebarCollapsed = false;
  private mobileSidebar?: MediaQueryList;
  private localeExplicitlySet = false;
  private pendingLocalPreferences: UpdateUserUiPreferencesRequest | null = null;

  private tabUI?: typeof import("./project-view-tabs.js");
  private viewTabs: ProjectViewTabDto[] = [];
  private tabSettings?: ProjectTabSettings | undefined;
  private tabUndo?: SaveProjectTabsRequest | undefined;
  private pendingTabs: { latest: SaveProjectTabsRequest; focus: string | undefined } | undefined;
  private retryTabs = false;
  private tabNotice = "";
  private viewTabsLoadedFor: ProjectId | null = null;
  private viewTabsError = "";
  private viewTabsLoading = false;
  private activeCustomViewTabId: ProjectViewTabId | null = null;
  private viewTabFormOpen = false;
  private viewTabNameDraft = "";
  private viewTabKindDraft: ProjectViewKind = "list";
  private viewTabIconDraft = "";
  private viewTabSaveFilters = true;
  private viewTabMakeDefault = false;
  private viewTabSubmitting = false;
  private renamingViewTabId: ProjectViewTabId | null = null;
  private renameViewTabDraft = "";
  private renameViewTabIconDraft = "";
  private routeExplicitView = false;
  private allowDefaultViewTab = false;
  private defaultAppliedForProject: ProjectId | null = null;

  constructor(host: ProodShellElement) {
    this.host = host;
    this.realtimeBridge = new WorkspaceRealtimeBridge({
      getActiveWorkspaceId: () => this.activeWorkspaceId,
      getActiveProjectId: () => this.activeProjectId,
      getTasks: () => this.tasks,
      setTasks: (tasks, highlightedTaskId, liveNotice) => {
        // Feature-specific SSE listeners already received the event. Do not
        // construct a partial list from individual patches on other screens.
        if (!this.needsProjectTasks()) return;
        this.tasks = tasks;
        if (highlightedTaskId !== undefined) {
          this.highlightedTaskId = highlightedTaskId;
        }
        if (liveNotice !== undefined) {
          this.liveNotice = liveNotice;
        }
        this.render();
      },
      reloadWorkspace: (id) => void this.loadWorkspaceData(id, true),
      reloadProject: (id) => void this.loadProjectData(id),
      refreshSession: () => void this.host.refreshSession(),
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
            this.invalidateSectionCache(eventProjectId);
          } else {
            this.invalidateSectionCache();
          }
          if (!willReloadActiveProject) {
            this.taskPane?.refreshSections?.(true);
          }
          if (
            isSectionDeleted &&
            (isForActiveProject ||
              !this.activeProjectId ||
              isWorkbenchView(this.activeView)) &&
            (!willReloadActiveProject || this.shouldFilterTasksForActiveView())
          ) {
            void this.taskPane?.syncFromServer?.();
          }
        }
        this.taskPane?.handleRealtimeEvent(event);
        if (
          event.eventType === "task.deleted" ||
          event.eventType === "task.removed"
        ) {
          this.removeTaskFromNavigationCache(
            event.taskId ?? null,
            this.activeWorkspaceId,
          );
        } else if (
          event.eventType === "task.restored" &&
          this.activeWorkspaceId
        ) {
          void this.refreshUserNavigation(this.activeWorkspaceId);
        }
        if (event.eventType === "project.placements.changed") void this.taskPane?.refreshMemberships?.();
        if (["list", "board", "timeline", "calendar"].includes(this.activeView) && this.activeProjectId) {
          if (isForActiveProject && event.eventType === "project.placements.changed") return "reload";
          if (event.eventType === "task.restored" ||
            (event.eventType.startsWith("task.") && this.placements.some((p) =>
              p.taskId === event.taskId || p.taskId === event.task?.id
            ))) return "reload";
        }
        if (willReloadActiveProject) {
          return "reload";
        }
        return event.eventType.indexOf("task.") === 0 &&
          this.shouldFilterTasksForActiveView()
          ? "reload"
          : undefined;
      },
      onResync: () => {
        this.invalidateSectionCache();
        this.taskPane?.refreshSections?.(true);
        void this.taskPane?.syncFromServer();
      },
      isStillAuthenticatedFor: (wsId) =>
        this.host.authState === "authenticated" &&
        !this.isSpecialRoute() &&
        this.activeWorkspaceId === wsId,
    });
  }

  attach(signal: AbortSignal): void {
    this.listenersController?.abort();
    const controller = new AbortController();
    this.listenersController = controller;
    if (typeof window === "undefined") return;

    this.mobileSidebar = window.matchMedia?.("(max-width: 760px)");
    this.mobileSidebar?.addEventListener("change", () => this.refreshSidebar(), {
      signal: controller.signal,
    });
    window.addEventListener(
      "popstate",
      () => {
        const root = this.host.ensureMountNodes?.();
        if (!root) return this.applyRouteFromLocation();
        this.navigation.pop(root, () => {
          if (this.taskPane?.hasUnsavedChanges()) {
            this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
            const live = root.querySelector("[data-live-region]");
            if (live) live.textContent = this.liveNotice;
            this.taskPane.element.querySelector<HTMLElement>(
              "[data-task-pane-discard]:not([hidden]), [data-task-pane-save]",
            )?.focus();
            return Promise.resolve(false);
          }
          return this.confirmMyTaskLeave();
        }, note => this.applyRouteFromLocation(note));
      },
      { signal: controller.signal },
    );
    window.addEventListener("beforeunload", event => {
      if (this.personal?.unsynced || this.taskPane?.hasUnsavedChanges() ||
          (this.activeView === "my-tasks" && this.wbMod?.hasMyTaskChanges())) {
        event.preventDefault();
        event.returnValue = true;
      }
    }, { signal: controller.signal });
    const hostWindow = window;
    const syncTimer = hostWindow.setInterval(() => {
      if (!document.hidden) void this.personal?.refresh();
    }, 60_000);
    controller.signal.addEventListener("abort", () => {
      hostWindow.clearInterval(syncTimer);
      this.personal?.destroy();
      this.personal = undefined;
    }, { once: true });
    for (const event of ["online", "focus"]) {
      window.addEventListener(event, () => void this.personal?.refresh(), { signal: controller.signal });
    }
    window.addEventListener("storage", event => {
      if (event.key?.endsWith(":sync") && event.key.startsWith("prood:")) void this.personal?.refresh();
      if (this.activeWorkspaceId && event.key === "prood:inbox-changed:" + this.activeWorkspaceId) {
        if (this.activeView !== "home" && this.activeView !== "inbox") this.scheduleUnreadCount();
        if (this.activeView !== "my-tasks" && this.activeView !== "trash") this.wbMod?.refreshWorkbenchView();
      }
    }, { signal: controller.signal });
    window.addEventListener("prood:workbench-refresh", () => {
      if (this.activeView !== "home" && this.activeView !== "inbox") this.scheduleUnreadCount();
    }, { signal: controller.signal });
    controller.signal.addEventListener("abort", () => {
      this.unreadRequest++;
      clearTimeout(this.unreadTimer);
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
      () => void this.refreshUiPreferences(),
      { signal: controller.signal },
    );
    window.addEventListener(
      "prood:templates-refresh",
      () => {
        if (this.activeWorkspaceId) {
          void this.refreshTemplates(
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
        const detail = (event as CustomEvent<{ count?: unknown; workspaceId?: string }>).detail;
        if (detail?.workspaceId !== this.activeWorkspaceId) return;
        this.unreadRequest++;
        const count = detail.count;
        if (typeof count === "number" && Number.isFinite(count) && count !== this.unreadInboxCount) {
          this.unreadInboxCount = count;
          // The workbench has already rendered the new state and restored keyboard focus.
          this.refreshSidebar();
        }
      },
      { signal: controller.signal },
    );
    // The host-provided signal owns the element lifecycle; the local controller
    // only lets detach() release listeners when the element is disconnected.
    signal.addEventListener("abort", () => controller.abort(), {
      once: true,
      signal: controller.signal,
    });
  }

  detach(): void {
    this.completionFeedback.reset();
    this.quickCreate.reset();
    this.sidebarOrders = new SidebarOrders();
    this.projectHeader.reset();
    this.listenersController?.abort();
    this.listenersController = null;
    this.realtimeBridge.close();
    this.disposeTaskPane();
    this.disposeAutomationFn?.();
    this.searchPalette?.destroy();
    this.searchPalette = null;
    this.inviteDialog?.destroy();
    this.inviteDialog = null;
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.portfoliosCtrl?.destroy();
    this.portfoliosCtrl = null;
    this.devFlowCtrl?.destroy();
    this.devFlowCtrl = null;
    this.overviewCtrl?.destroy();
    this.overviewCtrl = null;
    this.host.loginFormEl = null;
  }

  getSearchPalette(): SearchPaletteController | null {
    return this.searchPalette;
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
    this.searchPalette?.syncLabels();
    this.inviteDialog?.syncLabels();
    this.syncThemeToggles();
    this.syncLocaleToggles();
  }

  async applySession(profile: MeResponse): Promise<void> {
    this.routeExplicitView = parseRouteState().explicitView;
    await this.host.ensureViewMessages();
    await this.applySessionPreferences(profile.preferences);

    const userChanged =
      this.activeUserId !== null && this.activeUserId !== profile.user.id;
    if (userChanged) {
      this.resetWorkspaceState();
      this.resetViewSingletons();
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
        this.personalViews.enter(profile.user.id, this.activeWorkspaceId, new URLSearchParams(window.location.search));
        this.activeCustomViewTabId = initial.customViewTabId;
        this.taskFilters = initial.filters;
        this.activeTaskId = initial.taskId;
      }
      this.allowDefaultViewTab =
        !initial.explicitView && initial.customViewTabId === null;
      this.defaultAppliedForProject = null;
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
    this.historyNote = undefined;
    this.navigation.reset();
    this.cancelPendingWorkspaceMutations();
    this.realtimeBridge.close();
    this.guard.invalidateSession();
    this.activeUserId = null;
    this.activeWorkspaceId = null;
    this.activeView = "list";
    this.resetViewSingletons();
    this.clearWorkspaceScopedData();
    this.disposeAutomationFn?.();
    this.searchPalette?.destroy();
    this.searchPalette = null;
    this.inviteDialog?.destroy();
    this.inviteDialog = null;
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.portfoliosCtrl?.destroy();
    this.portfoliosCtrl = null;
    this.devFlowCtrl?.destroy();
    this.devFlowCtrl = null;
    this.overviewCtrl?.destroy();
    this.overviewCtrl = null;
    this.viewTabs = [];
    this.tabSettings = this.tabUndo = undefined;
    this.pendingTabs = undefined;
    this.retryTabs = false;
    this.tabNotice = "";
    this.viewTabsLoadedFor = null;
    this.viewTabsError = "";
    this.viewTabsLoading = false;
    this.activeCustomViewTabId = null;
    this.defaultAppliedForProject = null;
    this.allowDefaultViewTab = false;
    this.unreadInboxCount = null;
    if (options.clearPreferences) {
      resetStoredUiPreferences();
      setTheme(DEFAULT_THEME, false);
      this.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
      this.sidebarCollapsed = false;
      applySidebarWidth(this.sidebarWidth);
      applySidebarCollapsed(this.sidebarCollapsed);
      this.host.i18n.setLocale("en");
      this.host.syncDocumentLocale();
      this.localeExplicitlySet = false;
    }
    this.pendingLocalPreferences = null;
    this.render();
  }

  private async applySessionPreferences(
    prefs: UserUiPreferencesDto | undefined,
  ): Promise<void> {
    // `updatedAt === null` means the server returned defaults because no row
    // exists. Only a row with a timestamp (or clearly non-default values, which
    // build/contract tests may construct without a timestamp) is authoritative;
    // otherwise the local mirror is used so a first visit keeps its theme.
    const saved =
      prefs &&
      (prefs.updatedAt !== null ||
        prefs.theme !== DEFAULT_UI_THEME ||
        prefs.sidebarWidth !== DEFAULT_SIDEBAR_WIDTH ||
        prefs.sidebarCollapsed ||
        prefs.locale !== null)
        ? prefs
        : null;
    const stored = getStoredUiPreferences();
    if (saved) {
      this.pendingLocalPreferences = null;
    } else {
      const pending: UpdateUserUiPreferencesRequest = {};
      if (stored.theme !== null) pending.theme = stored.theme;
      if (stored.sidebarWidth !== null) {
        pending.sidebarWidth = clampSidebarWidth(stored.sidebarWidth);
      }
      if (stored.sidebarCollapsed !== null) {
        pending.sidebarCollapsed = stored.sidebarCollapsed;
      }
      if (stored.locale !== null) pending.locale = stored.locale;
      this.pendingLocalPreferences =
        Object.keys(pending).length > 0 ? pending : null;
    }
    const theme = saved?.theme ?? stored.theme ?? DEFAULT_UI_THEME;
    const width = clampSidebarWidth(
      saved?.sidebarWidth ?? stored.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH,
    );
    const collapsed =
      saved?.sidebarCollapsed ?? stored.sidebarCollapsed ?? false;
    setTheme(theme);
    this.sidebarWidth = width;
    this.sidebarCollapsed = collapsed;
    applySidebarWidth(width);
    applySidebarCollapsed(collapsed);
    if (saved) {
      storeSidebarWidth(saved.sidebarWidth);
      storeSidebarCollapsed(saved.sidebarCollapsed);
    }
    const locale = saved
      ? saved.locale
      : (stored.locale ?? null);
    if (isSupportedLocaleValue(locale)) {
      this.localeExplicitlySet = true;
      if (locale !== this.host.i18n.getLocale()) {
        await this.host.setLocale(locale);
      }
    } else {
      this.localeExplicitlySet = false;
    }
  }

  private async saveUiPreferences(
    patch: UpdateUserUiPreferencesRequest,
  ): Promise<void> {
    if (this.host.authState !== "authenticated") return;
    const pending = this.pendingLocalPreferences;
    let payload: UpdateUserUiPreferencesRequest = patch;
    if (pending) {
      payload = { ...pending, ...patch };
      // Prune fields explicitly overwritten by this patch so a concurrent
      // second partial save never resurrects an outdated local value.
      const remaining: UpdateUserUiPreferencesRequest = { ...pending };
      if (patch.theme !== undefined) delete remaining.theme;
      if (patch.sidebarWidth !== undefined) delete remaining.sidebarWidth;
      if (patch.sidebarCollapsed !== undefined) delete remaining.sidebarCollapsed;
      if (patch.locale !== undefined) delete remaining.locale;
      this.pendingLocalPreferences =
        Object.keys(remaining).length > 0 ? remaining : null;
    }
    const res = await patchUserPreferences(payload);
    if (res.ok && pending) {
      this.pendingLocalPreferences = null;
    }
  }

  private async refreshUiPreferences(): Promise<void> {
    const response = await getUserPreferences();
    if (!response.ok) return;
    await this.applySessionPreferences(response.data.preferences);
    this.render();
  }

  private applyThemeToggle(): void {
    const next = toggleTheme();
    this.syncThemeToggles();
    void this.saveUiPreferences({ theme: next });
  }

  private async applyLocaleChange(next: SupportedUiLocale): Promise<void> {
    this.localeExplicitlySet = true;
    storeLocale(next);
    void this.saveUiPreferences({ locale: next });
    await this.host.setLocale(next);
    this.syncLocaleToggles();
  }

  private async applyLocaleToggle(): Promise<void> {
    const next: SupportedUiLocale = this.host.i18n
      .getLocale()
      .toLowerCase()
      .startsWith("ja")
      ? "en"
      : "ja";
    await this.applyLocaleChange(next);
  }

  private toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    applySidebarCollapsed(this.sidebarCollapsed);
    storeSidebarCollapsed(this.sidebarCollapsed);
    void this.saveUiPreferences({ sidebarCollapsed: this.sidebarCollapsed });
    this.render();
  }

  private applySidebarWidthChange(width: number): void {
    this.sidebarWidth = applySidebarWidth(width);
  }

  private commitSidebarWidth(width: number): void {
    this.sidebarWidth = applySidebarWidth(width);
    storeSidebarWidth(this.sidebarWidth);
    void this.saveUiPreferences({ sidebarWidth: this.sidebarWidth });
  }

  render(): void {
    const root = this.host.ensureMountNodes();
    if (!root) return;

    if (this.host.authState !== "unauthenticated") {
      this.host.loginFormEl = null;
    }

    const viewKey = this.activeCustomViewTabId ?? this.activeView;
    const listViewport = root.querySelector<HTMLElement>("[data-list-scroll]");
    if (this.host.authState === "authenticated" && !this.workspaceLoadError) {
      const resume = () => { if (this.host.isConnected) this.render(); };
      const tabs = root.querySelector<HTMLElement>("[data-project-view-tabs]");
      if (tabs && tabs.dataset.tabProject === this.activeProjectId && tabs.dataset.tabView === viewKey &&
          this.projects.some(p => p.id === this.activeProjectId) && deferRender(tabs, "shell", resume)) return;
      const header = root.querySelector<HTMLElement>("[data-project-header]");
      if (header && header.dataset.projectHeader === this.activeProjectId &&
          header.dataset.headerView === viewKey && deferRender(header, "shell", resume)) return;
      if (listViewport && this.activeView === "list" &&
          this.activeProjectId === listViewport.dataset.listScroll &&
          this.projects.some(p => p.id === this.activeProjectId && canWriteProject(p)) &&
          deferRender(listViewport, "shell", resume)) return;
      const boardEl = root.querySelector<HTMLElement>("[data-board-project]");
      if (boardEl && this.activeView === "board" &&
          boardEl.dataset.boardProject === this.activeProjectId &&
          this.projects.some(p => p.id === this.activeProjectId) &&
          (!tabs || tabs.dataset.tabView === viewKey) &&
          deferRender(boardEl, "shell", resume)) return;
    }
    const listScroll = listViewport && {
      project: listViewport.dataset.listScroll,
      left: listViewport.scrollLeft,
      top: listViewport.scrollTop,
    };
    const savedFocus = this.realtimeBridge.captureFocusState(root);
    const drawerOpen = root.querySelector("[data-mobile-drawer][open]");
    const t = this.host.i18n.t;
    const route = this.routeKind();
    const isInvite = route === "invite";
    const isConsent = route === "consent";
    const memberships = this.host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find(
        (membership) => membership.workspaceId === this.activeWorkspaceId,
      ) ?? null;
    const hasSession =
      this.host.authState === "authenticated" &&
      this.host.sessionProfile !== null;
    const hasWorkspace =
      hasSession && !isConsent && !isInvite && memberships.length > 0;

    if (this.host.authState !== "loading") {
      ensureViewsStylesheet();
    }
    if (this.taskPane) {
      this.taskPane.element.hidden =
        !hasWorkspace || !isTaskPaneView(this.activeView);
    }

    if (this.inviteDialog && this.inviteDialog.element.parentNode !== this.host) {
      this.host.appendChild(this.inviteDialog.element);
    }

    root.replaceChildren();

    const isMultiWorkspace = memberships.length > 1;
    const workspaceNameCounts = new Map<string, number>();
    for (const membership of memberships) {
      workspaceNameCounts.set(
        membership.workspaceName,
        (workspaceNameCounts.get(membership.workspaceName) ?? 0) + 1,
      );
    }
    const wsSelect = hasWorkspace
      ? el(
          "select",
          {
            cls: "prood-ws-heading-select",
            attrs: {
              "aria-label": t("aria.workspaceSelect"),
              "data-workspace-select": true,
              "data-ws-multi": String(isMultiWorkspace),
              title: isMultiWorkspace
                ? t("aria.workspaceSelect")
                : (activeMembership?.workspaceName ?? t("app.name")),
            },
            on: {
              change: (event) =>
                void this.selectWorkspace(
                  (event.target as HTMLSelectElement).value as WorkspaceId,
                ),
            },
          },
          ...memberships.map((membership) => {
            const hasDuplicateName =
              (workspaceNameCounts.get(membership.workspaceName) ?? 0) > 1;
            return el("option", {
              val: membership.workspaceId,
              selected: membership.workspaceId === this.activeWorkspaceId,
              text: hasDuplicateName
                ? `${membership.workspaceName} (${membership.workspaceSlug})`
                : membership.workspaceName,
            });
          }),
        )
      : null;

    const activeProject =
      hasWorkspace
        ? (this.projects.find((project) => project.id === this.activeProjectId) ?? null)
        : null;

    const buildNonWorkspaceHeader = (): HTMLElement => {
      this.quickCreate.reset();
      this.projectHeader.reset();
      const nav = el("nav", {
        cls: "prood-nav",
        attrs: { "aria-label": t("aria.mainNavigation") },
      });
      const actions = el(
        "div",
        { cls: "prood-actions" },
        hasSession
          ? el("button", {
              cls: "prood-btn-secondary",
              disabled: this.host.signingOut,
              text: this.host.signingOut
                ? t("auth.signingOut")
                : t("auth.signOutButton"),
              on: { click: () => void this.host.signOut() },
            })
          : null,
        this.createThemeToggle("text"),
        this.createLocaleToggle(),
      );
      return el(
        "header",
        { cls: "prood-header" },
        el("div", { cls: "prood-brand-group" }, el("div", { cls: "prood-brand", text: t("app.name") })),
        nav,
        actions,
      );
    };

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
            typeof window !== "undefined"
              ? this.signedOAuthQuery()
              : undefined;
          if (signedQuery) {
            const { clientId } = this.host.consentViewMod.parseConsentQuery(
              signedQuery,
            );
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
              ...this.emptyViewMod.renderEmptyWorkspaceView(
                this.host.i18n,
                {
                  canCreateWorkspace: Boolean(user.isInstanceAdmin),
                  onWorkspaceCreated: () => void this.host.refreshSession(),
                },
              ),
            );
          }
        } else {
          main.appendChild(loadingEl(t));
          void this.ensureEmptyWorkspaceView();
        }
        this.disposeAutomationFn?.();
        root.append(buildNonWorkspaceHeader(), main);
        return;
      }

      const content = el("div", { cls: "prood-content-pane" });
      if (this.activeWorkspaceId) content.append(this.personalFor(user.id, this.activeWorkspaceId).element);
      if (this.activeView !== "settings") this.settingsCategory = "general";
      if (this.activeView !== "automation" || !activeProject) {
        this.disposeAutomationFn?.();
      }

      const placements = this.placements.filter(p => p.projectId === activeProject?.id &&
        this.projects.some(source => source.id === p.sourceProjectId && !source.archivedAt && !source.deletedAt));
      let projectHeader: HTMLElement | null = null;
      if (activeProject && isProjectView(this.activeView)) {
        content.appendChild(this.renderViewTabs(activeProject));
        if (this.shouldFilterTasksForActiveView() &&
            (this.taskFilters.status || this.taskFilters.cycle || this.taskFilters.cf?.length)) {
          content.append(el("div", { cls: "prood-placement-hint" },
            el("span", { text: t("placement.excluded") }),
            el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("filter.reset"),
              on: { click: () => this.setTaskFilters({ ...this.taskFilters, status: "", cycle: "", cf: [] }) } })));
        }
        projectHeader = this.projectHeader.render({
          project: activeProject,
          viewKey,
          i18n: this.host.i18n,
          canManage: !this.savingProjectSettings && !this.projEditDirty &&
            (this.activeDevSettings?.canManage ??
              (activeMembership?.role === "admin" || activeProject.myRole === "admin")),
          currentUserId: user.id,
          workspaceRole: activeMembership?.role ?? null,
          favorite: this.favorites.some(
            item => item.targetType === "project" && item.targetId === activeProject.id,
          ),
          onFavorite: current => void this.handleToggleFavorite("project", activeProject.id, current),
          onSettings: () => this.switchView("settings"),
          onSaved: () => {
            if (this.activeWorkspaceId === activeProject.workspaceId && this.activeProjectId === activeProject.id) {
              void this.loadWorkspaceData(activeProject.workspaceId, true);
            }
          },
          onShareChanged: () => {
            invalidateProjectMembersCache(activeProject.id);
            if (this.activeWorkspaceId === activeProject.workspaceId) {
              void this.loadWorkspaceData(activeProject.workspaceId, true);
            }
          },
        });
        // List and Board have a title row of their own alongside task counts.
        if (this.activeView !== "list" && this.activeView !== "board") {
          content.appendChild(projectHeader);
        }
      } else {
        this.projectHeader.reset();
      }

      if (this.workspaceLoadError) {
        content.appendChild(alertBanner(this.workspaceLoadError)!);
      } else if (this.loadingWorkspace && this.projects.length === 0) {
        content.appendChild(loadingEl(t));
      } else if (
        !activeProject &&
        this.activeView !== "settings" &&
        this.activeView !== "audit" &&
        this.activeView !== "portfolios" &&
        this.activeView !== "notes" &&
        !isWorkbenchView(this.activeView)
      ) {
        content.appendChild(
          el(
            "section",
            { cls: "prood-empty" },
            el("p", { text: t("project.selectPrompt") }),
          ),
        );
      } else if (isWorkbenchView(this.activeView) && this.activeWorkspaceId) {
        if (!this.wbMod) {
          void this.ensureWorkbench();
          content.appendChild(loadingEl(t));
        } else {
          content.appendChild(
            this.wbMod.renderWorkbenchView({
              feedback: this.completionFeedback,
              personal: this.personal,
              onSavedSearch: name => void this.openSearch(name),
              onBookmarks: () => this.switchView("inbox", "saved"),
              onDelivery: this.openDelivery,
              onInvestmentRoute: key => {
                const mount = this.host.ensureMountNodes();
                if (!mount || (this.activeView !== "home" && this.activeView !== "inbox")) return;
                const url = new URL(location.href);
                if (key) url.searchParams.set("investment",key);
                else url.searchParams.delete("investment");
                this.navigation.sync(mount,url.pathname + url.search,!!key);
              },
              onPortfolio: id => {
                const workspace = this.activeWorkspaceId;
                this.switchView("portfolios");
                void this.ensurePortfoliosView().then(() => {
                  if (this.activeView !== "portfolios" || this.activeWorkspaceId !== workspace) return;
                  this.portfoliosCtrl?.restoreRoute(new URLSearchParams({ portfolio: id }));
                  this.syncUrlState();
                });
              },
              onWorkload: () => {
                this.switchView("portfolios");
                void this.ensurePortfoliosView().then(() => {
                  if (this.activeView !== "portfolios") return;
                  this.portfoliosCtrl?.openWeeklyWorkload();
                  this.syncUrlState();
                });
              },
              mode: this.activeView,
              workspaceId: this.activeWorkspaceId,
              workspaceRole: activeMembership?.role ?? null,
              userId: user.id,
              i18n: this.host.i18n,
              onOpenTask: (taskId) => void this.openTaskPane(taskId),
              onNavigate: (view, filter) => this.switchView(view, filter),
              myTasksState: this.personalViews.myTasks,
              onMyTasksChange: state => {
                this.personalViews.save(state);
                this.syncUrlState();
              },
              inboxFilter: this.personalViews.inbox,
              onInboxFilterChange: filter => {
                this.personalViews.inbox = filter;
                this.syncUrlState();
              },
              projects: this.sidebarProjects(),
              favoriteProjectIds: this.favoriteProjectIds(),
              ...(this.projects.some(canWriteProject) ? {
                onCreateTask: (today?: string, origin: "home" | "inbox" = "home") =>
                  this.openQuickCreate("task", today || undefined, origin),
                onFollowUp: item => this.openQuickCreate("task", undefined, "inbox", item),
                onAddMyTask: (dueOn?: string) => this.openQuickCreate("task", dueOn, "my-tasks"),
              } : {}),
              hasUnsavedTask: id => this.activeTaskId === id && !!this.taskPane?.hasUnsavedChanges(),
              onOpenProject: (projectId) => void this.openProjectDefault(projectId),
            }),
          );
        }
      } else if (this.activeView === "audit") {
        content.appendChild(this.mountAuditViewer() ?? loadingEl(t));
      } else if (this.activeView === "portfolios") {
        content.appendChild(
          this.mountPortfoliosView(
            activeMembership?.role ?? null,
            user.id,
          ) ?? loadingEl(t),
        );
      } else if (this.activeView === "settings") {
        if (!this.renderSettingsFn) {
          void this.ensureSettingsPanel();
          content.appendChild(loadingEl(t));
        } else {
          content.appendChild(
            this.renderSettingsFn({
              category: this.settingsCategory,
              onCategoryChange: (category) => {
                this.settingsCategory = category;
                if (this.deleteProjectConfirmArmed) {
                  this.deleteProjectConfirmArmed = false;
                  this.render();
                }
              },
              onDiscardProjectGeneral: () => {
                this.projEditDirty = false;
                this.projectSettingsError = "";
                this.projectSettingsNotice = "";
                this.render();
              },
              userId: user.id,
              workspaceRole: activeMembership?.role ?? null,
              workspaceId: this.activeWorkspaceId ?? undefined,
              isInstanceAdmin: Boolean(user.isInstanceAdmin),
              onRefreshSession: () => void this.host.refreshSession(),
              onReloadWorkspace: () => {
                if (this.activeWorkspaceId) {
                  void this.loadWorkspaceData(this.activeWorkspaceId, true);
                }
              },
              onAiAvailabilityChanged: (availability) => {
                if (
                  !this.activeWorkspaceId ||
                  this.activeWorkspaceId !== availability.workspaceId ||
                  this.host.sessionProfile?.user.id !== user.id
                ) {
                  return;
                }
                this.aiAvailability = availability;
                this.syncAiAvailabilityTargets();
                if (this.activeView !== "settings") {
                  this.render();
                }
              },
              workspaceSettings: this.workspaceSettings,
              project: activeProject,
              devSettings: this.activeDevSettings,
              i18n: this.host.i18n,
              savingWorkspace: this.savingWorkspaceSettings,
              savingProject: this.savingProjectSettings,
              workspaceNotice: this.workspaceSettingsNotice,
              workspaceError: this.workspaceSettingsError,
              projectNotice: this.projectSettingsNotice,
              projectError: this.projectSettingsError,
              prefixDraft: this.devPrefixDraft,
              startStatusDraft: this.devStartStatusDraft,
              workspaceDevDraft: this.wsDevEnabledDraft,
              onPrefixDraftChange: (value) => {
                this.devPrefixDraft = value;
                this.devPrefixDirty = true;
              },
              onStartStatusDraftChange: (value) => {
                this.devStartStatusDraft = value;
                this.devStartStatusDirty = true;
              },
              onWorkspaceDevDraftChange: (value) => {
                this.wsDevEnabledDraft = value;
              },
              onSaveWorkspaceSettings: (value) =>
                void this.handleSaveWorkspaceSettings(value),
              onEnableDevProject: (prefix, startStatusId) =>
                void this.submitProjectDevSettings(
                  "enable",
                  prefix,
                  startStatusId,
                ),
              onUpdateDevProjectSettings: (prefix, startStatusId) =>
                void this.submitProjectDevSettings(
                  "update",
                  prefix,
                  startStatusId,
                ),
              projectGeneralDraft: activeProject
                ? this.projEditDirty
                  ? this.projEditDraft
                  : {
                      name: activeProject.name,
                      description: activeProject.description,
                      color: activeProject.color ?? "",
                      icon: activeProject.icon ?? "",
                      visibility: activeProject.visibility,
                      projectStatus: activeProject.projectStatus ?? "",
                    }
                : undefined,
              onProjectGeneralDraftChange: (patch) => {
                if (!this.projEditDirty && activeProject) {
                  this.projEditDraft = {
                    name: activeProject.name,
                    description: activeProject.description,
                    color: activeProject.color ?? "",
                    icon: activeProject.icon ?? "",
                    visibility: activeProject.visibility,
                    projectStatus: activeProject.projectStatus ?? "",
                  };
                }
                this.projEditDraft = { ...this.projEditDraft, ...patch };
                this.projEditDirty = true;
              },
              onUpdateProjectGeneral: () => void this.submitProjectGeneralUpdate(),
              cloneIncludeTasks: this.cloneIncludeTasks,
              onCloneIncludeTasksChange: (include) => {
                this.cloneIncludeTasks = include;
              },
              onCloneProject: () => void this.handleCloneActiveProject(),
              onProjectCloned: (res) => {
                const wsId = this.activeWorkspaceId;
                if (!wsId) return;
                this.guard.bumpOp("workspaceData");
                const hasUnsavedTaskDraft = this.taskPane?.hasUnsavedChanges() ?? false;
                if (!hasUnsavedTaskDraft) {
                  this.resetProjectScopedState({ preserveView: true });
                  this.activeProjectId = res.project.id;
                }
                const s = res.summary;
                this.projectSettingsNotice = s
                  ? this.host.i18n.t("reuse.cloneSummary", {
                      sections: s.createdSectionCount,
                      tasks: s.createdTaskCount,
                      deps: s.createdDependencyCount,
                      fields: s.createdCustomFieldCount,
                      tabs: s.createdViewTabCount,
                      rules: s.createdAutomationRuleCount,
                    })
                  : this.host.i18n.t("settings.projectCloned");
                void this.loadWorkspaceData(wsId);
              },
              onProjectTemplateUpdated: () => {
                const wsId = this.activeWorkspaceId;
                if (wsId) {
                  void this.refreshTemplates(wsId, this.activeProjectId);
                }
              },
              projectTemplateVisibilityDraft: this.projectTemplateVisibilityDraft,
              onProjectTemplateVisibilityDraftChange: (v) => {
                this.projectTemplateVisibilityDraft = v;
              },
              projectTemplateChangeNoteDraft: this.projectTemplateChangeNoteDraft,
              onProjectTemplateChangeNoteDraftChange: (v) => {
                this.projectTemplateChangeNoteDraft = v;
              },
              onArchiveProject: () => void this.handleArchiveActiveProject(),
              onRestoreProject: () =>
                activeProject
                  ? void this.handleRestoreProject(activeProject.id)
                  : undefined,
              deleteConfirmArmed: this.deleteProjectConfirmArmed,
              onArmDeleteProject: () => {
                this.deleteProjectConfirmArmed = true;
                this.render();
              },
              onConfirmDeleteProject: () => void this.handleDeleteActiveProject(),
              onCancelDeleteProject: () => {
                this.deleteProjectConfirmArmed = false;
                this.render();
              },
              taskTemplates: this.taskTemplates,
              projectTemplates: this.projectTemplates,
              templateNotice: this.templateNotice,
              templateError: this.templateError,
              savingTemplate: this.savingTemplate,
              taskTemplateNameDraft: this.taskTemplateNameDraft,
              taskTemplateTitleDraft: this.taskTemplateTitleDraft,
              projectTemplateNameDraft: this.projectTemplateNameDraft,
              onTaskTemplateNameDraftChange: (value) => {
                this.taskTemplateNameDraft = value;
              },
              onTaskTemplateTitleDraftChange: (value) => {
                this.taskTemplateTitleDraft = value;
              },
              onCreateTaskTemplate: () => void this.handleCreateTaskTemplate(),
              onDeleteTaskTemplate: (id, expectedVersion) =>
                void this.handleDeleteTaskTemplate(id, expectedVersion),
              onProjectTemplateNameDraftChange: (value) => {
                this.projectTemplateNameDraft = value;
              },
              onCreateProjectTemplateFromActive: () =>
                void this.handleCreateProjectTemplateFromActive(),
              onDeleteProjectTemplate: (id, expectedVersion) =>
                void this.handleDeleteProjectTemplate(id, expectedVersion),
              onCustomFieldsChanged: (clearedFilters) => {
                if (activeProject && this.activeProjectId === activeProject.id) {
                  if (clearedFilters) void this.reloadViewTabs(true);
                  void listCustomFields(activeProject.id).then((res) => {
                    if (
                      res.ok &&
                      res.data &&
                      this.activeProjectId === activeProject.id
                    ) {
                      this.customFields = res.data.fields;
                      this.fieldLoad = "ready";
                      this.render();
                    }
                  });
                }
              },
              onSelectLocale: (locale) => void this.applyLocaleChange(locale),
            }),
          );
        }
      } else if (this.activeView === "board") {
        if (activeProject && !this.renderBoardFn) {
          void this.ensureBoard();
          content.appendChild(loadingEl(t));
        } else if (activeProject && (
          this.tasksLoadedFor !== activeProject.id ||
          !this.boardFiltersLoaded ||
          !sameTaskFilters(this.boardFiltersLoaded, this.taskFilters)
        )) {
          // Never enable reordering against a previous tab's partial snapshot.
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.renderBoardFn) {
          content.appendChild(
            this.renderBoardFn({
              viewKey,
              feedback: this.completionFeedback,
              placements,
              project: activeProject,
              projectHeader,
              tasks: this.tasks,
              parents: this.boardParents,
              hasUnsavedTask: id => this.activeTaskId === id && !!this.taskPane?.hasUnsavedChanges(),
              customFields: this.customFields,
              filters: this.taskFilters,
              onFiltersChange: (filters) => this.setTaskFilters(filters),
              onResetFilters: () => this.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
              i18n: this.host.i18n,
              loadError: this.taskLoadError,
              createError: this.taskCreateError,
              asOfDate: this.taskFilters.asOfDate,
              workspaceTimezone: this.workspaceSettings?.timezone ?? "UTC",
              selectedTaskId: this.activeTaskId,
              sections: this.sections,
              unsectioned: this.unsectioned,
              sectionsLoadError: this.sectionsLoadError,
              layout: this.activeViewLayout,
              onLayoutChange: (layout) => void this.handleViewLayoutChange(layout),
              onVisibleTaskIdsChange: (ids) => {
                this.visibleTaskIds = ids;
              },
              onQuickAddTask: (title, statusId, sectionId) =>
                this.handleCreateTask(title, statusId, sectionId),
              onOpenShortcuts: () => this.openShortcutsDialog(),
              onSelectTask: (taskId) => void this.openTaskPane(taskId),
              onRefresh: () => {
                if (this.activeProjectId) {
                  void this.loadProjectData(this.activeProjectId);
                }
              },
            }),
          );
        }
      } else if (isScheduleView(this.activeView)) {
        if (activeProject && !this.renderTimelineFn) {
          void this.ensureTimeline();
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.tasksLoadedFor !== activeProject.id) {
          // An empty, interactive toolbar would be replaced as soon as the first
          // task snapshot arrives, closing a palette or sort menu mid-action.
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.taskLoadError) {
          content.appendChild(alertBanner(this.taskLoadError)!);
        } else if (activeProject && this.renderTimelineFn) {
          content.appendChild(
            this.renderTimelineFn({
              feedback: this.completionFeedback,
              placements,
              mode: this.activeView,
              onCalendarCreate: date => this.openQuickCreate("task", date, "calendar"),
              timelinePreferenceKey: `prood:timeline:${user.id}:${activeProject.id}`,
              selectedTaskId: this.activeTaskId,
              customFields: this.customFields,
              project: activeProject,
              tasks: this.tasks,
              sections: this.sections,
              unsectioned: this.unsectioned,
              sectionsLoadError: this.sectionsLoadError,
              workspaceTimezone: this.workspaceSettings?.timezone ?? "UTC",
              canWrite: canWriteProject(activeProject),
              i18n: this.host.i18n,
              filters: this.taskFilters,
              onFiltersChange: (filters) => this.setTaskFilters(filters),
              onResetFilters: () =>
                this.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
              onOpenShortcuts: () => this.openShortcutsDialog(),
              onSelectTask: (taskId) => void this.openTaskPane(taskId),
              onTaskUpdated: (task) => this.handlePaneTaskSaved(task),
              onRefresh: () => {
                if (this.activeProjectId === activeProject.id) return this.loadProjectData(activeProject.id);
              },
            }),
          );
        }
      } else if (this.activeView === "automation") {
        if (activeProject && !this.renderAutomationFn) {
          void this.ensureAutomation();
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.renderAutomationFn) {
          content.appendChild(
            this.renderAutomationFn({
              projectId: activeProject.id,
              workspaceId: this.activeWorkspaceId ?? undefined,
              aiRuleDraftEnabled: Boolean(
                this.aiAvailability?.enabled &&
                this.aiAvailability.configuredPurposes.includes("automation_rule_draft"),
              ),
              currentUserId: user.id,
              locale: this.host.i18n.getLocale(),
              t: (key, params) =>
                this.host.i18n.t(key as MessageKey, params),
            }),
          );
        } else {
          this.disposeAutomationFn?.();
        }
      } else if (this.activeView === "dev-flow") {
        if (activeProject && this.activeWorkspaceId) {
          content.appendChild(
            this.mountDevFlowView(activeProject, user.id) ?? loadingEl(t),
          );
        }
      } else if (this.activeView === "overview") {
        if (activeProject && this.activeWorkspaceId) {
          content.appendChild(
            this.mountOverviewView(activeProject, user.id) ?? loadingEl(t),
          );
        }
      } else if (this.activeView === "dashboard") {
        if (activeProject && !this.renderDashboardFn) {
          void this.ensureDashboard();
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.renderDashboardFn) {
          content.appendChild(
            this.renderDashboardFn({
              projectId: activeProject.id,
              t: (key, params) =>
                this.host.i18n.t(key as MessageKey, params),
              onDrilldown: (filters) => this.setTaskFilters(filters, true),
            }),
          );
        }
      } else if (this.activeView === "notes") {
        const wsId = this.activeWorkspaceId;
        const wsRole =
          this.host.sessionProfile?.memberships.find(
            (membership) => membership.workspaceId === wsId,
          )?.role ?? "viewer";
        const canWrite = activeProject
          ? canWriteProject(activeProject)
          : wsRole === "admin" || wsRole === "member";
        if (wsId && !this.renderKnowledgeFn) {
          void this.ensureKnowledge();
          content.appendChild(loadingEl(t));
        } else if (wsId && this.renderKnowledgeFn) {
          content.appendChild(
            this.renderKnowledgeFn({
              workspaceId: wsId,
              ...(this.historyNote && { initialNoteId: this.historyNote }),
              userId: this.host.sessionProfile?.user.id,
              projectName: (id) => this.projects.find(project => project.id === id)?.name,
              projectId: activeProject?.id ?? null,
              canWrite,
              aiNoteDraftEnabled: Boolean(
                this.aiAvailability?.enabled &&
                this.aiAvailability.configuredPurposes.includes("note_draft"),
              ),
              locale: this.host.i18n.getLocale(),
              t: (key, params) =>
                this.host.i18n.t(key as MessageKey, params),
              onOpenTask: (taskId) => this.openTaskPane(taskId),
            }),
          );
          this.historyNote = undefined;
        }
      } else {
        if (activeProject && !this.renderTaskListFn) {
          void this.ensureTaskList();
          content.appendChild(loadingEl(t));
        } else if (activeProject && this.renderTaskListFn) {
          // The field manager may outlive this render, including a live tab refresh.
          const listTab = this.viewTabs.find(tab => tab.id === this.activeCustomViewTabId);
          const tabVersion = listTab?.version;
          content.appendChild(
            this.renderTaskListFn({
              fieldViewKey: [user.id, activeProject.id, viewKey].join(":"),
              hasPendingPaneField: id => !!this.taskPane?.hasPendingField(id),
              onViewFiltersCleared: () => { this.viewTabsLoadedFor = null; },
              canManageFields: (this.activeDevSettings?.canManage ??
                (activeMembership?.role === "admin" || activeProject.myRole === "admin")) &&
                !activeProject.archivedAt && !activeProject.deletedAt,
              fieldLoad: this.fieldLoad,
              canShareFields: this.fieldLoad === "ready" && !!listTab && canWriteProject(activeProject),
              feedback: this.completionFeedback,
              project: activeProject,
              projectHeader,
              tasks: this.tasks,
              placements,
              customFields: this.customFields,
              i18n: this.host.i18n,
              draftTitle: this.taskTitleDraft,
              draftStatusId: this.taskStatusDraft,
              draftTaskKind: this.taskKindDraft,
              creating: this.creatingTask,
              createError: this.taskCreateError,
              createNotice: this.taskCreateNotice,
              loadError: this.taskLoadError,
              highlightedTaskId: this.highlightedTaskId,
              filters: this.taskFilters,
              asOfDate:
                this.taskFilters.asOfDate ||
                this.lastAppliedAsOfDate ||
                resolveWorkspaceTodayIso(this.workspaceSettings?.timezone),
              workspaceTimezone: this.workspaceSettings?.timezone,
              selectedTaskId: this.activeTaskId,
              sections: this.sections,
              unsectioned: this.unsectioned,
              sectionsLoadError: this.sectionsLoadError,
              layout: this.activeViewLayout,
              onLayoutChange: (layout, saved) => {
                if (viewKey !== (this.activeCustomViewTabId ?? this.activeView) ||
                    this.activeProjectId !== activeProject.id) return;
                if (!saved) void this.handleViewLayoutChange(layout);
                else if (tabVersion !== undefined) void this.handleViewLayoutChange(layout, { saved, tabVersion });
              },
              revealTaskId: this.activeTaskId && this.activeTaskId !== this.taskPaneTaskId
                ? this.activeTaskId : undefined,
              onVisibleTaskIdsChange: (ids) => {
                this.visibleTaskIds = ids;
                this.taskPane?.updateNavigation();
              },
              onRefresh: () => {
                if (this.activeProjectId === activeProject.id) return this.loadProjectData(activeProject.id);
              },
              onListTaskSaved: (task) => {
                if (this.activeProjectId !== activeProject.id) return;
                if (this.shouldFilterTasksForActiveView()) {
                  void this.loadProjectData(activeProject.id);
                  return;
                }
                const existing = this.tasks.find((item) => item.id === task.id);
                if (existing && existing.version >= task.version) return;
                this.tasks = existing
                  ? this.tasks.map((item) => item.id === task.id ? task : item)
                  : [...this.tasks, task];
                if (task.parentTaskId && this.taskPaneTaskId === task.parentTaskId) {
                  const parent = this.tasks.find((item) => item.id === task.parentTaskId);
                  if (parent) this.taskPane?.reconcileTask(parent, this.tasks);
                }
                this.render();
              },
              onOpenShortcuts: () => this.openShortcutsDialog(),
              onFiltersChange: (filters) => this.setTaskFilters(filters),
              onResetFilters: () =>
                this.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
              onSelectTask: (taskId) => void this.openTaskPane(taskId),
              onDraftChange: (title, statusId, taskKind) => {
                this.taskTitleDraft = title;
                this.taskStatusDraft = statusId;
                if (taskKind !== undefined) {
                  this.taskKindDraft = taskKind;
                }
              },
              onSubmitCreate: (title, statusId, taskKind, customFields, sectionId) =>
                void this.handleCreateTask(
                  title,
                  statusId,
                  sectionId,
                  taskKind,
                  customFields,
                ),
              getTaskTemplates: () => this.taskTemplates,
              selectedTaskTemplateId: this.selectedTaskTemplateId,
              applyingTaskTemplate: this.applyingTaskTemplate,
              onTaskTemplateChange: (tplId) => {
                this.selectedTaskTemplateId = tplId;
              },
              onApplyTaskTemplate: (tplId) =>
                void this.handleApplyTaskTemplate(tplId),
            }),
          );
        }
      }

      main.appendChild(
        el(
          "div",
          {
            cls: "prood-workspace-layout",
            attrs: {
              "data-sidebar-width": this.sidebarWidth,
              "data-sidebar-collapsed": String(this.sidebarCollapsed),
            },
          },
          this.renderSidebar(activeMembership?.role ?? null, wsSelect),
          // Measure the space left by the resizable sidebar before reserving pane width.
          this.activeView === "list" || this.activeView === "timeline"
            ? el("div", { cls: "prood-list-space" }, content) : content,
        ),
      );
      main.appendChild(
        el("div", {
          cls: "prood-sr-only",
          attrs: {
            "aria-live": "polite",
            "aria-atomic": "true",
            "data-live-region": true,
          },
          text: this.liveNotice,
        }),
      );
    }

    root.append(main);
    this.completionFeedback.sync();
    if (drawerOpen) root.querySelector<HTMLButtonElement>("[data-mobile-menu]")?.click();
    this.showNewProjectDialog(root);
    this.realtimeBridge.restoreFocusState(root, savedFocus);
    if (listScroll && this.activeView === "list" && this.activeProjectId === listScroll.project) {
      const viewport = root.querySelector<HTMLElement>("[data-list-scroll]");
      if (viewport) {
        viewport.scrollLeft = listScroll.left;
        viewport.scrollTop = listScroll.top;
      }
    }
  }

  private signedOAuthQuery(): string | undefined {
    if (typeof window === "undefined") return undefined;
    const params = new URLSearchParams(window.location.search);
    const clientId = params.get("client_id");
    const sig = params.get("sig");
    if (!clientId || !sig) return undefined;
    return window.location.search.replace(/^\?/, "");
  }

  private renderViewTabs(project: ProjectDto): HTMLElement {
    const committed = this.viewTabsLoadedFor === project.id ? this.tabSettings : undefined;
    const pending = this.pendingTabs?.latest;
    const savingPersonal = pending?.scope === "personal";
    const settings = committed && savingPersonal ? { ...committed, personal: pending.layout } : committed;
    const undo = this.tabUndo;
    if (!this.tabUI) return loadingEl(this.host.i18n.t);
    const bar = this.tabUI.renderProjectViewTabs({
      settings,
      notice: this.tabNotice,
      savingPersonal: savingPersonal && !this.retryTabs,
      retryLoad: this.retryTabs ? () => { void this.reloadViewTabs(true); } : undefined,
      onSaveLayout: (change, focus) => {
        if (settings && project.id === this.activeProjectId)
          void this.saveTabSettings({ ...change, expectedRevision: settings.revision }, focus);
      },
      undoShared: undo?.scope === "shared",
      undo: undo && settings?.revision === undo.expectedRevision
        ? () => { if (project.id === this.activeProjectId) void this.saveTabSettings(undo); } : undefined,
      i18n: this.host.i18n,
      tabs: this.viewTabs.filter((tab) => tab.projectId === project.id),
      activeView: isProjectView(this.activeView) ? this.activeView : "list",
      activeCustomTabId: this.activeCustomViewTabId,
      canManage: canWriteProject(project),
      loading: this.viewTabsLoading,
      error: this.retryTabs ? this.host.i18n.t("viewTabs.loadError") : this.viewTabsError,
      formOpen: this.viewTabFormOpen,
      nameDraft: this.viewTabNameDraft,
      kindDraft: this.viewTabKindDraft,
      iconDraft: this.viewTabIconDraft,
      saveFilters: this.viewTabSaveFilters,
      makeDefault: this.viewTabMakeDefault,
      renamingTabId: this.renamingViewTabId,
      renameDraft: this.renameViewTabDraft,
      renameIconDraft: this.renameViewTabIconDraft,
      submitting: this.viewTabSubmitting || this.retryTabs,
      onSelectBuiltin: (kind) => this.selectBuiltinView(kind),
      onSelectTab: (tab) => this.selectCustomViewTab(tab),
      onToggleForm: () => {
        this.viewTabFormOpen = !this.viewTabFormOpen;
        this.viewTabsError = "";
        this.render();
      },
      onNameChange: (name) => {
        this.viewTabNameDraft = name;
      },
      onKindChange: (kind) => {
        this.viewTabKindDraft = kind;
      },
      onIconChange: (icon) => {
        this.viewTabIconDraft = icon;
      },
      onSaveFiltersChange: (checked) => {
        this.viewTabSaveFilters = checked;
      },
      onMakeDefaultChange: (checked) => {
        this.viewTabMakeDefault = checked;
      },
      onSubmit: () => void this.submitCreateViewTab(),
      onCancelForm: () => {
        this.viewTabFormOpen = false;
        this.viewTabNameDraft = "";
        this.viewTabIconDraft = "";
        this.viewTabsError = "";
        this.render();
      },
      onStartRename: (tab) => {
        this.renamingViewTabId = tab.id;
        this.renameViewTabDraft = tab.name;
        this.renameViewTabIconDraft = tab.icon ?? "";
        this.viewTabsError = "";
        this.render();
      },
      onRenameDraftChange: (name) => {
        this.renameViewTabDraft = name;
      },
      onRenameIconChange: (icon) => {
        this.renameViewTabIconDraft = icon;
      },
      onRenameSubmit: (tab) => void this.submitRenameViewTab(tab),
      onCancelRename: () => {
        this.renamingViewTabId = null;
        this.renameViewTabDraft = "";
        this.renameViewTabIconDraft = "";
        this.render();
      },
      onMove: (tab, direction) => void this.moveViewTab(tab, direction),
      onMakeDefault: (tab) => void this.makeViewTabDefault(tab),
      onDelete: (tab) => void this.removeViewTab(tab),
    });
    bar.dataset.tabProject = project.id;
    bar.dataset.tabView = this.activeCustomViewTabId ?? this.activeView;
    if (settings) bar.dataset.tabRevision = settings.revision;
    if (this.viewTabSubmitting) bar.setAttribute("aria-busy", "true");
    queueMicrotask(() => {
      if (!bar.isConnected) return;
      const active = bar.querySelector<HTMLElement>('[aria-selected="true"]');
      const strip = bar.querySelector<HTMLElement>(".prood-view-tab-list");
      if (active && strip) {
        const a = active.getBoundingClientRect(), s = strip.getBoundingClientRect();
        if (a.right > s.right) strip.scrollLeft += a.right - s.right;
        if (a.left < s.left) strip.scrollLeft -= s.left - a.left;
      }
    });
    return bar;
  }

  private renderSidebar(
    wsRole: WorkspaceRole | null,
    wsSelect: HTMLElement | null = null,
  ): HTMLElement {
    const t = this.host.i18n.t;
    const user = this.host.sessionProfile?.user;
    const memberships = this.host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === this.activeWorkspaceId) ?? null;
    const workspaceName = activeMembership?.workspaceName ?? t("app.name");
    const hasMultipleWorkspaces = memberships.length > 1;
    const activeProjectListNav = Boolean(
      this.activeProjectId && !isProjectView(this.activeView),
    );
    if (!this.sidebarMod) {
      void this.ensureSidebar();
      return el(
        "aside",
        {
          cls: "prood-sidebar",
          attrs: {
            "aria-label": t("aria.projectList"),
            "data-sidebar-width": this.sidebarWidth,
            "data-sidebar-collapsed": String(this.sidebarCollapsed),
          },
        },
        el(
          "div",
          { cls: "prood-sidebar-head" },
          wsSelect
            ? el(
                "div",
                {
                  cls: hasMultipleWorkspaces
                    ? "prood-sidebar-ws-heading is-multi"
                    : "prood-sidebar-ws-heading",
                },
                el("span", {
                  cls: "prood-ws-monogram",
                  attrs: { "aria-hidden": "true" },
                  text: workspaceName.trim().slice(0, 1).toUpperCase(),
                }),
                el(
                  "div",
                  { cls: "prood-ws-select-wrap" },
                  wsSelect,
                  hasMultipleWorkspaces ? createNavIcon("chevron-down", 13) : null,
                ),
              )
            : el("span", { cls: "prood-brand prood-sidebar-brand", text: t("app.name") }),
        ),
        el(
          "div",
          { cls: "prood-sidebar-body" },
          el(
            "nav",
            { cls: "prood-sidebar-nav" },
            ...SIDEBAR_WORKBENCH_VIEWS.map((view) =>
              el("button", {
                type: "button",
                cls:
                  this.activeView === view
                    ? "prood-sidebar-nav-btn is-active"
                    : "prood-sidebar-nav-btn",
                attrs: {
                  "data-nav-view": view,
                  ...(this.activeView === view ? { "aria-current": "page" } : {}),
                },
                text: t(`nav.${view}`),
                on: { click: () => this.switchView(view) },
              }),
            ),
          ),
          activeProjectListNav && this.activeProjectId
            ? el("button", {
                type: "button",
                cls: "prood-project-btn is-active",
                attrs: {
                  "data-project-id": this.activeProjectId,
                  "data-nav-view": "list",
                },
                text:
                  this.projects.find((p) => p.id === this.activeProjectId)?.name ??
                  t("nav.list"),
                on: {
                  click: () => {
                    if (this.activeProjectId) {
                      void this.openProjectDefault(this.activeProjectId);
                    }
                  },
                },
              })
            : null,
          loadingEl(t),
        ),
        el(
          "div",
          { cls: "prood-sidebar-footer", attrs: { "data-sidebar-footer": true } },
          el(
            "div",
            { cls: "prood-sidebar-utility-row" },
            ...SIDEBAR_UTILITY_VIEWS.map((view) =>
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-nav-view": view,
                  ...(this.activeView === view ? { "aria-current": "page" } : {}),
                },
                text: t(`nav.${view}`),
                on: { click: () => this.switchView(view) },
              }),
            ),
            wsRole === "admin"
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-open-invite-modal": true },
                  text: t("sidebar.inviteMember"),
                  on: { click: () => void this.openInviteDialog() },
                })
              : null,
            this.createThemeToggle("icon"),
          ),
        ),
      );
    }
    const isPendingDevRetry =
      this.pendingDevProjectId !== null &&
      this.pendingDevWorkspaceId === this.activeWorkspaceId;
    return this.sidebarMod.renderProjectSidebar({
      i18n: this.host.i18n,
      role: wsRole,
      projects: this.sidebarProjects(),
      onMoveProject: move => void this.moveProject(move),
      orderError: this.sidebarOrders.error ? t("sidebar.orderError") : "",
      onQuickCreate: kind => this.openQuickCreate(kind),
      activeProjectId: this.activeProjectId,
      activeProjectListNav,
      pendingDevRetry: isPendingDevRetry,
      newProjectOpen: this.newProjectOpen,
      newProjectName: this.newProjectName,
      newProjectVisibility: this.newProjectVisibility,
      newProjectEnableDev: this.newProjectEnableDev,
      newProjectPrefix: this.newProjectPrefix,
      creatingProject: this.creatingProject,
      newProjectError: this.newProjectError,
      workspaceDevEnabled: Boolean(
        this.workspaceSettings?.devProjectsEnabled,
      ),
      sidebarWidth: this.sidebarWidth,
      sidebarCollapsed: this.sidebarCollapsed,
      mobile: this.mobileSidebar?.matches,
      workspaceSelect: wsSelect,
      workspaceName,
      hasMultipleWorkspaces,
      themeToggle: this.createThemeToggle("icon"),
      unreadInboxCount: this.unreadInboxCount,
      activeView: this.activeView,
      userDisplayName: user?.displayName,
      userEmail: user?.email,
      signingOut: this.host.signingOut,
      onSelectView: (view) => this.switchView(view),
      onOpenSearch: () => void this.openSearch(),
      onOpenInvite: () => void this.openInviteDialog(),
      onSignOut: () => {
        const signOut = () => void this.host.signOut();
        if (!this.deferMyTaskLeave(signOut)) signOut();
      },
      onToggleNewProject: (fromMenu = false) => {
        const open = () => {
          this.projectFromMenu = fromMenu;
          if (this.newProjectOpen) return;
          this.newProjectOpen = true;
          this.refreshSidebar();
        };
        if (!this.deferMyTaskLeave(open)) open();
      },
      onSelectProject: (projectId) => void this.openProjectDefault(projectId),
      onNewProjectSubmit: () => void this.handleCreateProject(),
      onCancelNewProject: () => {
        this.resetNewProjectDraft();
        this.refreshSidebar();
        this.host.querySelector<HTMLButtonElement>(this.projectFromMenu ? "[data-quick-create]"
          : this.sidebarCollapsed && !this.mobileSidebar?.matches ? '[data-sidebar-rail-open="projects"]' : "[data-toggle-new-project]")?.focus();
      },
      onNameChange: (name) => {
        this.newProjectName = name;
      },
      onVisibilityChange: (visibility) => {
        this.newProjectVisibility = visibility;
      },
      onDevToggle: (enabled) => {
        this.newProjectEnableDev = enabled;
      },
      onPrefixChange: (prefix) => {
        this.newProjectPrefix = prefix;
      },
      onToggleSidebar: () => this.toggleSidebar(),
      onSidebarWidthChange: (width) => this.applySidebarWidthChange(width),
      onSidebarWidthCommit: (width) => this.commitSidebarWidth(width),
      favorites: this.sidebarFavorites(),
      sectionScope: user && this.activeWorkspaceId
        ? `${user.id}:${this.activeWorkspaceId}`
        : undefined,
      archivedProjects: this.archivedProjects,
      showArchivedProjects: this.showArchivedProjects,
      onToggleFavorite: (targetType, targetId, currentlyFavorited) =>
        void this.handleToggleFavorite(targetType, targetId, currentlyFavorited),
      onOpenFavorite: (item) => void this.handleOpenNavigationItem(item),
      onToggleArchivedProjects: () => void this.handleToggleArchivedProjects(),
      onRestoreArchivedProject: (projectId) =>
        void this.handleRestoreProject(projectId),
      restoringProject: this.restoringProject,
      restoreProjectError: this.restoreProjectError,
      projectTemplates: this.projectTemplates,
      selectedProjectTemplateId: this.newProjectTemplateId,
      onProjectTemplateChange: (tplId) => {
        this.newProjectTemplateId = tplId;
      },
      newProjectBaseDate: this.newProjectBaseDate,
      onNewProjectBaseDateChange: (baseDate) => {
        this.newProjectBaseDate = baseDate;
      },
    });
  }

  private createThemeToggle(variant: "text" | "icon" = "text"): HTMLButtonElement {
    const button = el("button", {
      type: "button",
      cls:
        variant === "icon"
          ? "prood-btn-secondary prood-theme-toggle prood-theme-icon-btn"
          : "prood-btn-secondary prood-theme-toggle",
      attrs:
        variant === "icon"
          ? { "data-theme-toggle": true, "data-theme-toggle-variant": "icon" }
          : { "data-theme-toggle": true },
    });
    button.addEventListener("click", () => this.applyThemeToggle());
    this.updateThemeToggle(button);
    return button;
  }

  private updateThemeToggle(button: HTMLButtonElement): void {
    const theme = getTheme();
    const t = this.host.i18n.t;
    const tooltip = t(
      theme === "dark" ? "theme.toggleToLight" : "theme.toggleToDark",
    );
    button.setAttribute("data-theme-state", theme);
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.setAttribute("aria-label", tooltip);
    button.setAttribute("title", tooltip);
    const label = t(theme === "dark" ? "theme.dark" : "theme.light");
    if (button.getAttribute("data-theme-toggle-variant") === "icon") {
      const icon = createNavIcon(theme === "dark" ? "sun" : "moon", 14);
      const srLabel = el("span", { cls: "prood-sr-only", text: label });
      if (icon) {
        button.replaceChildren(icon, srLabel);
      } else {
        button.textContent = label;
      }
      return;
    }
    button.textContent = label;
  }

  syncThemeToggles(): void {
    const root = this.host.ensureMountNodes();
    if (!root) return;
    root
      .querySelectorAll<HTMLButtonElement>("[data-theme-toggle]")
      .forEach((button) => this.updateThemeToggle(button));
  }

  private createLocaleToggle(): HTMLButtonElement {
    const button = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-locale-toggle",
      attrs: { "data-locale-toggle": true },
    });
    button.addEventListener("click", () => void this.applyLocaleToggle());
    this.updateLocaleToggle(button);
    return button;
  }

  private updateLocaleToggle(button: HTMLButtonElement): void {
    if (button.hasAttribute("data-locale-option")) return;
    const isJapanese = this.host.i18n
      .getLocale()
      .toLowerCase()
      .startsWith("ja");
    const target = isJapanese ? "en" : "ja";
    button.textContent = isJapanese ? "EN" : "JA";
    button.setAttribute(
      "aria-label",
      this.host.i18n.t(
        target === "ja" ? "locale.switchToJapanese" : "locale.switchToEnglish",
      ),
    );
    button.setAttribute("data-locale-state", this.host.i18n.getLocale());
  }

  syncLocaleToggles(): void {
    const root = this.host.ensureMountNodes();
    if (!root) return;
    root
      .querySelectorAll<HTMLButtonElement>("[data-locale-toggle]")
      .forEach((button) => this.updateLocaleToggle(button));
  }

  private handleGlobalKeydown(keydown: KeyboardEvent): void {
    handleWorkspaceKeydown(keydown, {
      isAuthenticated: this.host.authState === "authenticated",
      isSpecialRoute: this.isSpecialRoute(),
      hasActiveWorkspace: this.activeWorkspaceId !== null,
      hasVisibleTaskPane: Boolean(this.taskPane && !this.taskPane.element.hidden),
      hasUnsavedTaskPane: Boolean(this.taskPane?.hasUnsavedChanges()),
      hasTaskPane: this.taskPane !== null,
      activeTaskId: this.activeTaskId,
      getNavigableTasks: () => this.getNavigableTasks(),
      openSearch: () => void this.openSearch(),
      openShortcuts: () => this.openShortcutsDialog(),
      closeTaskPane: () => this.closeTaskPane(),
      onUnsavedTaskPaneEscape: () => {
        const target = this.taskPane?.element.querySelector<HTMLElement>(
          "[data-task-pane-discard]:not([hidden]), [data-task-pane-save]",
        );
        target?.focus();
      },
      switchView: (view) => this.switchView(view),
      moveTaskSelection: (delta) => this.moveTaskSelection(delta),
      openTaskPane: (taskId) => void this.openTaskPane(taskId),
    });
  }

  async openInviteDialog(): Promise<void> {
    if (
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId
    ) {
      return;
    }
    const workspaceId = this.activeWorkspaceId;
    const token = this.guard.capture("workspaceData", "workspaceAuthority");
    const memberships = this.host.sessionProfile?.memberships ?? [];
    const role =
      memberships.find((m) => m.workspaceId === workspaceId)?.role ?? null;
    if (role !== "admin") return;
    this.host.ensureMountNodes();
    const dialog = await this.ensureInviteDialog();
    const latestRole =
      (this.host.sessionProfile?.memberships ?? []).find(
        (m) => m.workspaceId === workspaceId,
      )?.role ?? null;
    if (
      !dialog ||
      !this.guard.isCurrent(token) ||
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      this.activeWorkspaceId !== workspaceId ||
      latestRole !== "admin"
    ) {
      return;
    }
    dialog.open();
  }

  private async ensureInviteDialog(): Promise<InviteModalController | null> {
    if (this.inviteDialog) return this.inviteDialog;
    if (!this.inviteDialogPromise) {
      this.inviteDialogPromise = Promise.all([
        import("./invite-dialog.js"),
        this.host.ensureViewMessages(),
        this.ensureCopySupport(),
      ])
        .then(([mod]) => {
          if (typeof document === "undefined") return null;
          const dialog = new mod.InviteModalController({
            getContext: () => {
              const memberships = this.host.sessionProfile?.memberships ?? [];
              const role =
                memberships.find((m) => m.workspaceId === this.activeWorkspaceId)
                  ?.role ?? null;
              return {
                workspaceId: this.activeWorkspaceId,
                role,
                i18n: this.host.i18n,
              };
            },
            onInvitationCreated: () => {
              if (typeof document !== "undefined") {
                const EventCtor = document.defaultView?.Event ?? Event;
                document.dispatchEvent(new EventCtor("prood:admin-refresh"));
              }
            },
          });
          if (
            this.host.authState !== "authenticated" ||
            !this.activeWorkspaceId
          ) {
            dialog.destroy();
            return null;
          }
          this.inviteDialog = dialog;
          this.host.appendChild(dialog.element);
          return dialog;
        })
        .finally(() => {
          this.inviteDialogPromise = null;
        });
    }
    return this.inviteDialogPromise;
  }

  async openSearch(savedName?: string): Promise<void> {
    if (
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId
    ) {
      return;
    }
    const workspaceId = this.activeWorkspaceId;
    // A late SSE snapshot can refresh workspace data during the lazy import.
    // Only a newer search or a change of session, workspace or authority supersedes it.
    const token = this.guard.begin("searchOpen", "workspaceAuthority");
    const root = this.host.ensureMountNodes();
    const focus = root && this.realtimeBridge.captureFocusState(root);
    const palette = await this.ensureSearchPalette();
    if (
      !palette ||
      !this.guard.isCurrent(token) ||
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    // The native opener may have been replaced by a workspace or sidebar refresh.
    palette.open(() => {
      if (root?.isConnected && focus && this.activeWorkspaceId === workspaceId) {
        this.realtimeBridge.restoreFocusState(root, focus);
      }
    }, savedName);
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
    return this.loadLazy("lf", async () => {
      const [mod] = await Promise.all([
        import("./login-form.js"),
        this.host.ensureViewMessages(),
      ]);
      mod.registerProodLoginForm();
      this.host.loginFormMod = mod;
    });
  }

  private loadLazy(key: string, loader: () => Promise<void>): Promise<void> {
    let pending = this.lazyLoads.get(key);
    if (!pending) {
      pending = loader().finally(() => {
        this.lazyLoads.delete(key);
      });
      this.lazyLoads.set(key, pending);
    }
    return pending.then(() => {
      this.render();
    });
  }

  private ensureSidebar(): Promise<void> {
    if (this.sidebarMod) return Promise.resolve();
    return this.loadLazy("sb", async () => {
      const [mod] = await Promise.all([
        import("./project-sidebar.js"),
        this.host.ensureViewMessages(),
      ]);
      this.sidebarMod = mod;
    });
  }

  private ensureEmptyWorkspaceView(): Promise<void> {
    if (this.emptyViewMod) return Promise.resolve();
    return this.loadLazy("ev", async () => {
      const [mod] = await Promise.all([
        import("./empty-workspace-view.js"),
        this.host.ensureViewMessages(),
      ]);
      this.emptyViewMod = mod;
    });
  }

  private ensureTaskList(): Promise<void> {
    if (this.renderTaskListFn) {
      void this.ensureCopySupport();
      return Promise.resolve();
    }
    return this.loadLazy("tl", async () => {
      const [mod] = await Promise.all([
        import("./task-list.js"),
        this.host.ensureViewMessages(),
        this.ensureCopySupport(),
        this.ensureSidebar(),
      ]);
      this.renderTaskListFn = mod.renderTaskListView;
      this.resetTaskListStateFn = mod.resetTaskListState;
    });
  }

  private ensureBoard(): Promise<void> {
    if (this.renderBoardFn) return Promise.resolve();
    return this.loadLazy("bd", async () => {
      const [mod] = await Promise.all([
        import("./task-board.js"),
        this.host.ensureViewMessages(),
        this.ensureCopySupport(),
        this.ensureSidebar(),
      ]);
      this.renderBoardFn = mod.renderBoardView;
      this.resetBoardViewStateFn = mod.resetBoardViewState;
    });
  }

  private ensureAutomation(): Promise<void> {
    if (this.renderAutomationFn) return Promise.resolve();
    return this.loadLazy("auto", async () => {
      const [mod] = await Promise.all([
        import("./automation-view.js"),
        this.host.ensureViewMessages(),
      ]);
      await mod.ensureAutomationFeature();
      this.renderAutomationFn = mod.renderAutomationView;
      this.disposeAutomationFn = mod.disposeAutomationView;
    });
  }

  private ensureDashboard(): Promise<void> {
    if (this.renderDashboardFn) return Promise.resolve();
    return this.loadLazy("db", async () => {
      const [mod] = await Promise.all([
        import("./dashboard-view.js"),
        this.host.ensureViewMessages(),
      ]);
      await mod.ensureDashboardFeature();
      this.renderDashboardFn = mod.renderDashboardView;
    });
  }

  private ensureKnowledge(): Promise<void> {
    if (this.renderKnowledgeFn) return Promise.resolve();
    return this.loadLazy("kn", async () => {
      const [mod] = await Promise.all([
        import("./knowledge-view.js"),
        this.host.ensureViewMessages(),
      ]);
      await mod.ensureKnowledgeFeature();
      this.renderKnowledgeFn = mod.renderKnowledgeView;
    });
  }

  private ensureTimeline(): Promise<void> {
    if (this.renderTimelineFn) return Promise.resolve();
    return this.loadLazy("tm", async () => {
      const [mod] = await Promise.all([
        import("./timeline-view.js"),
        this.host.ensureViewMessages(),
        this.ensureSidebar(),
      ]);
      await mod.ensureTimelineFeature();
      this.renderTimelineFn = mod.renderTimelineView;
    });
  }

  private ensureWorkbench(): Promise<void> {
    if (this.wbMod) return Promise.resolve();
    return this.loadLazy("wb", async () => {
      const [mod] = await Promise.all([
        import("./workbench-view.js"),
        this.host.ensureViewMessages(),
      ]);
      await mod.ensureWorkbenchFeature();
      this.wbMod = mod;
    });
  }

  private ensureActiveView(): Promise<void> {
    const view = this.activeView;
    if (isWorkbenchView(view)) return this.ensureWorkbench();
    if (view === "settings") return this.ensureSettingsPanel();
    if (view === "audit") return this.ensureAuditViewer();
    if (view === "portfolios") return this.ensurePortfoliosView();
    if (view === "dev-flow") return this.ensureDevFlowView();
    if (view === "overview") return this.ensureOverviewView();
    if (view === "board") return this.ensureBoard();
    if (view === "automation") return this.ensureAutomation();
    if (view === "dashboard") return this.ensureDashboard();
    if (view === "notes") return this.ensureKnowledge();
    if (isScheduleView(view)) return this.ensureTimeline();
    return this.ensureTaskList();
  }

  private async ensureTaskPane(taskId: TaskPublicId): Promise<void> {
    const project =
      this.projects.find((item) => item.id === this.activeProjectId) ??
      this.projects[0];
    if (!project || this.activeTaskId !== taskId) return;
    if (this.taskPane && this.taskPaneTaskId === taskId) return;
    const token = this.guard.begin("taskPane", "project");
    const [mod] = await Promise.all([
      import("./task-pane.js"),
      this.host.ensureViewMessages(),
      this.ensureCopySupport(),
    ]);
    if (
      !this.guard.isCurrent(token) ||
      typeof document === "undefined" ||
      !this.host.isConnected ||
      this.activeTaskId !== taskId ||
      !this.projects.some((item) => item.id === project.id)
    ) {
      return;
    }
    const initiallyExpanded = this.taskPane?.element.classList.contains("is-expanded");
    this.disposeTaskPane(true);
    this.taskPane = new mod.TaskPaneController({
      today: () => resolveWorkspaceTodayIso(this.workspaceSettings?.timezone ?? "UTC"),
      feedback: this.completionFeedback,
      initiallyExpanded,
      getAdjacentTask: this.activeView === "list" ? direction => {
        const order = this.visibleTaskIds ?? [];
        const index = order.indexOf(taskId);
        return index < 0 ? undefined : order[index + direction];
      } : undefined,
      taskId,
      project,
      projects: this.projects,
      getProjects: () => this.projects,
      onMembershipChanged: id => {
        if (this.activeProjectId === id) void this.loadProjectData(id);
      },
      getTasks: () => this.tasks,
      getSections: (pid) =>
        this.sectionsLoadedFor === pid
          ? this.sections
          : (this.sectionCache.get(pid) ?? []),
      loadSections: async (pid, force = false) => {
        if (!force) {
          if (this.sectionsLoadedFor === pid) {
            return this.sections;
          }
          const cached = this.sectionCache.get(pid);
          if (cached) {
            return cached;
          }
        }
        const wsId = this.activeWorkspaceId;
        if (!wsId || !this.projects.some((item) => item.id === pid)) {
          throw new Error("Project sections unavailable");
        }
        const sectionToken = this.beginSectionLoad(pid);
        const res = await listProjectSections(pid);
        if (
          this.activeWorkspaceId !== wsId ||
          !this.projects.some((item) => item.id === pid) ||
          !this.isCurrentSectionLoad(pid, sectionToken)
        ) {
          throw new Error("Superseded section request");
        }
        if (!res.ok || !Array.isArray(res.data?.sections)) {
          throw new Error(
            res.ok ? "Invalid sections response" : res.messageKey,
          );
        }
        const sorted = this.sortProjectSections(res.data.sections);
        this.sectionCache.set(pid, sorted);
        if (pid === this.sectionsLoadedFor || pid === this.activeProjectId) {
          this.sections = sorted;
          this.unsectioned = res.data.unsectioned;
          this.sectionsLoadedFor = pid;
        }
        return sorted;
      },
      i18n: this.host.i18n,
      canWrite: canWriteProject(project),
      currentUserId: this.host.sessionProfile?.user.id ?? null,
      workspaceId: this.activeWorkspaceId ?? undefined,
      aiTaskSummaryEnabled: Boolean(
        this.aiAvailability?.enabled &&
        this.aiAvailability.configuredPurposes.includes("task_summary"),
      ),
      onOpenNote: (noteId, projectId) =>
        void this.selectSearchNote({ id: noteId, projectId }),
      isWorkspaceAdmin:
        this.host.sessionProfile?.memberships.find(
          (membership) => membership.workspaceId === this.activeWorkspaceId,
        )?.role === "admin",
      onClose: () => this.closeTaskPane(),
      onTaskSaved: (task, moved) => void this.handlePaneTaskSaved(task, moved),
      onTaskDeleted: (deletedId) => void this.handlePaneTaskDeleted(deletedId),
      onOpenTask: (nextId) => void this.openTaskPane(nextId),
      onCopyCreated: (task) => void this.handlePaneCopyCreated(task),
      onSubtaskCreated: () => {
        if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
      },
      onNextRecurringTaskCreated: () => {
        if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
      },
    });
    this.taskPaneTaskId = taskId;
    this.taskPane.element.hidden =
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !isTaskPaneView(this.activeView);
    this.host.appendChild(this.taskPane.element);
    if (this.activeView === "list" && !initiallyExpanded) {
      this.host.querySelector<HTMLElement>(`[data-task-row="${taskId}"]`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  private disposeTaskPane(preserveFocusReturn = false): void {
    this.guard.bumpOp("taskPane");
    this.taskPane?.destroy();
    this.taskPane = null;
    this.taskPaneTaskId = null;
    if (!preserveFocusReturn) {
      this.taskPaneReturnFocusTaskId = null;
      this.taskPaneReturnFocusEl = null;
    }
  }

  async openTaskPane(taskId: TaskPublicId): Promise<void> {
    if (
      this.taskPane &&
      this.taskPaneTaskId !== taskId &&
      this.taskPane.hasUnsavedChanges()
    ) {
      return;
    }
    if (!this.taskPane) {
      this.taskPaneReturnFocusTaskId = taskId;
      const active =
        typeof document !== "undefined" ? document.activeElement : null;
      this.taskPaneReturnFocusEl =
        typeof HTMLElement !== "undefined" &&
        active instanceof HTMLElement &&
        !active.closest("[data-task-pane]")
          ? active
          : null;
    }
    if (this.activeTaskId !== taskId) {
      const hadTaskList = this.needsProjectTasks();
      this.activeTaskId = taskId;
      if (!hadTaskList && this.needsProjectTasks() && this.activeProjectId) {
        void this.loadProjectData(this.activeProjectId);
      }
      this.syncUrlState();
      this.render();
    }
    if (this.activeView === "timeline" ||
        (this.activeView === "list" && this.visibleTaskIds?.includes(taskId))) {
      this.taskPaneReturnFocusTaskId = taskId;
    }
    if (this.activeWorkspaceId) {
      void recordUserRecent(this.activeWorkspaceId, { targetType: "task", targetId: taskId });
    }
    await this.ensureTaskPane(taskId);
  }

  private restoreTaskPaneFocus(
    returnTaskId: TaskPublicId | null,
    returnEl: HTMLElement | null,
  ): void {
    if (typeof document === "undefined") return;
    if (this.activeView === "portfolios" && returnTaskId) {
      this.portfoliosCtrl?.returnFromTask(returnTaskId);
    }
    if (returnTaskId && this.activeView === "timeline") {
      const row = this.host.querySelector<HTMLElement>(
        `[data-layout="compact"] [data-timeline-bar="${returnTaskId}"]`,
      ) ?? this.host.querySelector<HTMLElement>(`[data-timeline-task="${returnTaskId}"]`)
        ?? this.host.querySelector<HTMLElement>(`[data-timeline-unscheduled="${returnTaskId}"]`);
      if (row) {
        row.focus({ preventScroll: true });
        row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        return;
      }
    }
    if (returnTaskId) {
      const originTarget = this.host.querySelector<HTMLElement>(
        `[data-task-row="${returnTaskId}"], [data-board-open="${returnTaskId}"]`,
      );
      if (originTarget && originTarget.tabIndex >= 0) {
        if (this.activeView === "list") {
          // The pane remounts the list. Resolve the original control in the new row.
          const field = returnEl?.getAttributeNames().find(name =>
            name.startsWith("data-inline-edit-") || name === "data-list-open-task",
          );
          const control = field && returnEl?.getAttribute(field) === returnTaskId
            ? originTarget.querySelector<HTMLElement>(`[${field}]`) : null;
          const target = control ?? originTarget;
          target.focus({ preventScroll: true });
          target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        } else {
          originTarget.focus();
        }
        return;
      }
    }
    if (returnEl && returnEl.isConnected && !returnEl.hasAttribute("disabled")) {
      returnEl.focus();
    }
  }

  private closeTaskPane(): void {
    const returnTaskId = this.taskPaneReturnFocusTaskId ?? this.activeTaskId;
    const returnEl = this.taskPaneReturnFocusEl;
    this.disposeTaskPane();
    if (this.activeTaskId) {
      this.activeTaskId = null;
      this.syncUrlState();
      this.render();
    }
    this.restoreTaskPaneFocus(returnTaskId, returnEl);
  }

  private getNavigableTasks(): readonly TaskDto[] {
    if (
      (this.activeView === "list" || this.activeView === "board") &&
      this.visibleTaskIds !== null
    ) {
      const byId = new Map(this.tasks.map((task) => [task.id, task]));
      return this.visibleTaskIds
        .map((id) => byId.get(id))
        .filter((task): task is TaskDto => task !== undefined);
    }
    if (this.activeView === "board") {
      const topLevel = this.tasks.filter((task) => task.parentTaskId === null);
      const project = this.projects.find(
        (item) => item.id === this.activeProjectId,
      );
      if (!project) return topLevel;
      const order = new Map<string, number>();
      [...project.statuses]
        .sort((a, b) => a.position - b.position)
        .forEach((status, index) => order.set(status.id, index));
      const fallback = order.size;
      return [...topLevel].sort((a, b) => {
        const colA =
          a.statusId !== null ? (order.get(a.statusId) ?? fallback) : fallback;
        const colB =
          b.statusId !== null ? (order.get(b.statusId) ?? fallback) : fallback;
        if (colA !== colB) return colA - colB;
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder < b.sortOrder ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    }
    return this.activeView === "list" ? this.tasks : [];
  }

  private moveTaskSelection(delta: number): void {
    const visible = this.getNavigableTasks();
    if (visible.length === 0) return;
    if (this.taskPane?.hasUnsavedChanges()) return;
    const current = visible.findIndex((task) => task.id === this.activeTaskId);
    const next =
      current < 0
        ? delta > 0
          ? 0
          : visible.length - 1
        : Math.min(visible.length - 1, Math.max(0, current + delta));
    const nextId = visible[next]!.id;
    if (this.taskPane) {
      void this.openTaskPane(nextId);
      return;
    }
    this.activeTaskId = nextId;
    this.syncUrlState();
    this.render();
  }

  private async handlePaneTaskSaved(
    task: TaskDto,
    moved = false,
  ): Promise<void> {
    const index = this.tasks.findIndex((item) => item.id === task.id);
    const existing = index >= 0 ? this.tasks[index] : undefined;
    if (
      existing &&
      (task.version < existing.version ||
        (task.version === existing.version &&
          task.updatedAt < existing.updatedAt))
    ) {
      return;
    }
    if (index >= 0) this.tasks[index] = task;
    else if (task.effectiveProjectId === this.activeProjectId) {
      this.tasks.push(task);
    }
    this.highlightedTaskId = task.id;
    if (
      moved &&
      task.effectiveProjectId !== this.activeProjectId &&
      this.projects.some(
        (project) => project.id === task.effectiveProjectId,
      )
    ) {
      const targetProjectId = task.effectiveProjectId;
      this.activeTaskId = null;
      this.disposeTaskPane();
      await this.selectProject(targetProjectId, false);
      await this.openTaskPane(task.id);
      return;
    }
    if (this.activeProjectId && (this.shouldFilterTasksForActiveView() ||
      this.placements.some((p) => p.taskId === task.id))) {
      await this.loadProjectData(this.activeProjectId);
      return;
    }
    this.render();
  }

  private async handlePaneCopyCreated(task: TaskDto): Promise<void> {
    const targetProjectId = task.effectiveProjectId;
    if (targetProjectId !== this.activeProjectId) {
      this.activeTaskId = null;
      this.disposeTaskPane();
      await this.selectProject(targetProjectId, false);
    } else if (this.activeProjectId) {
      await this.loadProjectData(this.activeProjectId);
    }
    await this.openTaskPane(task.id);
  }

  private removeTaskFromNavigationCache(
    taskId: TaskPublicId | null,
    workspaceId: WorkspaceId | null,
  ): void {
    if (!this.favorites.some((item) => item.targetType === "task")) return;
    let changed = false;
    if (taskId) {
      const removedIds = new Set<string>([taskId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const t of this.tasks) {
          if (
            t.parentTaskId &&
            removedIds.has(t.parentTaskId) &&
            !removedIds.has(t.id)
          ) {
            removedIds.add(t.id);
            grew = true;
          }
        }
      }
      const nextFavs = this.favorites.filter(
        (item) => !(item.targetType === "task" && removedIds.has(item.targetId)),
      );
      if (nextFavs.length !== this.favorites.length) {
        this.favorites = nextFavs;
        changed = true;
      }
    }
    if (changed) {
      this.render();
    }
    if (workspaceId) {
      void this.refreshUserNavigation(workspaceId);
    }
  }

  private async handlePaneTaskDeleted(taskId: TaskPublicId): Promise<void> {
    this.removeTaskFromNavigationCache(taskId, this.activeWorkspaceId);
    this.tasks = this.tasks.filter(
      (task) => task.id !== taskId && task.parentTaskId !== taskId,
    );
    this.highlightedTaskId = null;
    this.closeTaskPane();
    if (this.activeProjectId) await this.loadProjectData(this.activeProjectId);
  }

  private setTaskFilters(
    filters: TaskFilterState,
    switchToList = false,
  ): void {
    this.taskFilters = filters;
    this.activeCustomViewTabId = null;
    if (switchToList) {
      this.activeView = "list";
      if (!this.taskPane?.hasUnsavedChanges()) {
        this.activeTaskId = null;
        this.disposeTaskPane();
      }
      void this.ensureTaskList();
    }
    this.syncUrlState();
    if (isFilterView(this.activeView) && this.activeProjectId) {
      void this.loadProjectData(this.activeProjectId);
    } else {
      this.render();
    }
  }

  private ensureSettingsPanel(): Promise<void> {
    if (this.renderSettingsFn) return Promise.resolve();
    return this.loadLazy("sp", async () => {
      const [mod] = await Promise.all([
        import("./settings-panel.js"),
        this.host.ensureViewMessages(),
        this.ensureSidebar(),
      ]);
      this.renderSettingsFn = mod.renderSettingsPanel;
    });
  }

  private ensureAuditViewer(refreshIfLoaded = false): Promise<void> {
    if (this.auditViewer) {
      if (refreshIfLoaded && this.activeWorkspaceId) {
        this.auditViewer.setContext({
          workspaceId: this.activeWorkspaceId,
          activeProjectId: this.activeProjectId,
        });
        this.auditViewer.refresh();
      }
      return Promise.resolve();
    }
    return this.loadLazy("av", async () => {
      const [mod] = await Promise.all([
        import("./audit-viewer.js"),
        this.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      if (
        this.activeView !== "audit" ||
        !this.activeWorkspaceId ||
        this.auditViewer
      ) {
        return;
      }
      this.auditViewer = mod.renderAuditViewer({
        i18n: this.host.i18n,
        workspaceId: this.activeWorkspaceId,
        activeProjectId: this.activeProjectId,
      });
    });
  }

  private mountAuditViewer(): HTMLElement | null {
    if (!this.auditViewer) {
      void this.ensureAuditViewer();
      return null;
    }
    if (this.activeWorkspaceId) {
      this.auditViewer.setContext({
        workspaceId: this.activeWorkspaceId,
        activeProjectId: this.activeProjectId,
      });
    }
    this.auditViewer.setI18n(this.host.i18n);
    return this.auditViewer.element;
  }

  private getPortfoliosContextProjects(): ProjectDto[] {
    const seen = new Set(this.projects.map((p) => p.id));
    const merged = [...this.projects];
    for (const proj of this.archivedProjects) {
      if (!seen.has(proj.id)) {
        seen.add(proj.id);
        merged.push(proj);
      }
    }
    return merged;
  }

  private ensurePortfoliosView(refreshIfLoaded = false): Promise<void> {
    if (this.portfoliosCtrl) {
      if (
        refreshIfLoaded &&
        this.activeWorkspaceId &&
        this.host.sessionProfile
      ) {
        const role =
          this.host.sessionProfile.memberships.find(
            (m) => m.workspaceId === this.activeWorkspaceId,
          )?.role ?? null;
        this.portfoliosCtrl.setContext({
          workspaceId: this.activeWorkspaceId,
          workspaceRole: role,
          userId: this.host.sessionProfile.user.id,
          projects: this.getPortfoliosContextProjects(),
        });
        this.portfoliosCtrl.refresh();
      }
      return Promise.resolve();
    }
    return this.loadLazy("pf", async () => {
      const [mod] = await Promise.all([
        import("./portfolios-view.js"),
        this.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      if (
        this.activeView !== "portfolios" ||
        !this.activeWorkspaceId ||
        !this.host.sessionProfile ||
        this.portfoliosCtrl
      ) {
        return;
      }
      const wsId = this.activeWorkspaceId;
      const role =
        this.host.sessionProfile.memberships.find((m) => m.workspaceId === wsId)
          ?.role ?? null;
      this.portfoliosCtrl = mod.renderPortfoliosView({
        onDelivery: this.openDelivery,
        initialRoute: new URLSearchParams(window.location.search),
        personal: this.personalFor(this.host.sessionProfile.user.id, wsId),
        onRouteChange: (push = true) => {
          if (this.activeView === "portfolios" && this.activeWorkspaceId === wsId) this.syncUrlState(push);
        },
        i18n: this.host.i18n,
        workspaceId: wsId,
        workspaceRole: role,
        userId: this.host.sessionProfile.user.id,
        projects: this.getPortfoliosContextProjects(),
        onOpenTask: (taskId) => void this.openTaskPane(taskId),
        onSelectProject: (projectId) => {
          void this.openProjectDefault(projectId);
        },
      });
    });
  }

  private mountPortfoliosView(
    workspaceRole: WorkspaceRole | null,
    userId: UserId,
  ): HTMLElement | null {
    if (!this.portfoliosCtrl) {
      void this.ensurePortfoliosView();
      return null;
    }
    if (this.activeWorkspaceId) {
      this.portfoliosCtrl.setContext({
        workspaceId: this.activeWorkspaceId,
        workspaceRole,
        userId,
        projects: this.getPortfoliosContextProjects(),
      });
    }
    this.portfoliosCtrl.setI18n(this.host.i18n);
    return this.portfoliosCtrl.element;
  }

  private ensureDevFlowView(): Promise<void> {
    if (this.devFlowCtrl) {
      const proj =
        this.projects.find((p) => p.id === this.activeProjectId) ?? null;
      if (
        this.activeWorkspaceId &&
        proj &&
        this.host.sessionProfile
      ) {
        this.devFlowCtrl.setContext({
          workspaceId: this.activeWorkspaceId,
          project: proj,
          userId: this.host.sessionProfile.user.id,
        });
        this.devFlowCtrl.refresh();
      }
      return Promise.resolve();
    }
    return this.loadLazy("df", async () => {
      const [mod] = await Promise.all([
        import("./dev-flow-view.js"),
        this.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const proj =
        this.projects.find((p) => p.id === this.activeProjectId) ?? null;
      if (
        this.activeView !== "dev-flow" ||
        !this.activeWorkspaceId ||
        !proj ||
        !this.host.sessionProfile ||
        this.devFlowCtrl
      ) {
        return;
      }
      this.devFlowCtrl = mod.renderDevFlowView({
        i18n: this.host.i18n,
        workspaceId: this.activeWorkspaceId,
        project: proj,
        userId: this.host.sessionProfile.user.id,
        onOpenTask: (taskId) => void this.openTaskPane(taskId),
      });
    });
  }

  private mountDevFlowView(
    project: ProjectDto,
    userId: UserId,
  ): HTMLElement | null {
    if (!this.devFlowCtrl) {
      void this.ensureDevFlowView();
      return null;
    }
    if (this.activeWorkspaceId) {
      this.devFlowCtrl.setContext({
        workspaceId: this.activeWorkspaceId,
        project,
        userId,
      });
    }
    this.devFlowCtrl.setI18n(this.host.i18n);
    return this.devFlowCtrl.element;
  }

  private ensureOverviewView(): Promise<void> {
    if (this.overviewCtrl) {
      const proj =
        this.projects.find((p) => p.id === this.activeProjectId) ?? null;
      if (this.activeWorkspaceId && proj && this.host.sessionProfile) {
        this.overviewCtrl.setContext({
          workspaceId: this.activeWorkspaceId,
          project: proj,
          userId: this.host.sessionProfile.user.id,
          aiNoteDraftEnabled: Boolean(
            this.aiAvailability?.enabled &&
            this.aiAvailability.configuredPurposes.includes("note_draft"),
          ),
        });
        this.overviewCtrl.refresh();
      }
      return Promise.resolve();
    }
    return this.loadLazy("ov", async () => {
      const [mod] = await Promise.all([
        import("./project-overview-view.js"),
        this.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const proj =
        this.projects.find((p) => p.id === this.activeProjectId) ?? null;
      if (
        this.activeView !== "overview" ||
        !this.activeWorkspaceId ||
        !proj ||
        !this.host.sessionProfile ||
        this.overviewCtrl
      ) {
        return;
      }
      const wsId = this.activeWorkspaceId;
      this.overviewCtrl = mod.renderProjectOverviewView({
        i18n: this.host.i18n,
        workspaceId: wsId,
        project: proj,
        userId: this.host.sessionProfile.user.id,
        aiNoteDraftEnabled: Boolean(
          this.aiAvailability?.enabled &&
          this.aiAvailability.configuredPurposes.includes("note_draft"),
        ),
        onOpenTask: (taskId) => void this.openTaskPane(taskId),
        onOpenMilestoneInTimeline: (taskId) => {
          this.highlightedTaskId = taskId;
          this.taskFilters = { ...DEFAULT_TASK_FILTERS };
          this.switchView("timeline");
          void this.openTaskPane(taskId);
        },
        onDrilldownTasks: (filters) => this.setTaskFilters(filters, true),
        onOpenNote: (noteId, projectId) =>
          void this.selectSearchNote({ id: noteId, projectId }),
        onOpenPortfolio: (portfolioId) => {
          const targetWs = this.activeWorkspaceId;
          this.switchView("portfolios");
          void this.ensurePortfoliosView().then(() => {
            if (
              this.activeView === "portfolios" &&
              this.activeWorkspaceId === targetWs
            ) {
              this.portfoliosCtrl?.restoreRoute(
                new URLSearchParams({ portfolio: portfolioId }),
              );
            }
          });
        },
        onOpenShareDialog: (opener) => this.projectHeader.openShareDialog(opener),
        onProjectUpdated: () => {
          if (this.activeWorkspaceId === wsId) {
            void this.loadWorkspaceData(wsId, true);
          }
        },
      });
    });
  }

  private syncAiAvailabilityTargets(): void {
    const availability = this.aiAvailability;
    this.taskPane?.setAiTaskSummaryEnabled?.(
      Boolean(
        availability?.enabled &&
        availability.configuredPurposes.includes("task_summary"),
      ),
    );
    if (this.overviewCtrl && this.activeProjectId && this.activeWorkspaceId) {
      const activeProj = this.projects.find((p) => p.id === this.activeProjectId);
      const uid = this.host.sessionProfile?.user.id;
      if (activeProj && uid) {
        this.overviewCtrl.setContext({
          workspaceId: this.activeWorkspaceId,
          project: activeProj,
          userId: uid,
          aiNoteDraftEnabled: Boolean(
            availability?.enabled &&
            availability.configuredPurposes.includes("note_draft"),
          ),
        });
      }
    }
    this.searchPalette?.syncLabels();
  }

  private mountOverviewView(
    project: ProjectDto,
    userId: UserId,
  ): HTMLElement | null {
    if (!this.overviewCtrl) {
      void this.ensureOverviewView();
      return null;
    }
    if (this.activeWorkspaceId) {
      this.overviewCtrl.setContext({
        workspaceId: this.activeWorkspaceId,
        project,
        userId,
        aiNoteDraftEnabled: Boolean(
          this.aiAvailability?.enabled &&
          this.aiAvailability.configuredPurposes.includes("note_draft"),
        ),
      });
    }
    this.overviewCtrl.setI18n(this.host.i18n);
    return this.overviewCtrl.element;
  }

  private async selectSearchNote(item: Pick<WorkspaceSearchItemDto, "id" | "projectId">): Promise<void> {
    if (this.taskPane?.hasUnsavedChanges()) return;
    if (this.deferMyTaskLeave(() => void this.selectSearchNote(item))) return;
    this.syncUrlState(true);
    this.disposeTaskPane();
    this.activeTaskId = null;
    this.highlightedTaskId = null;
    const startWorkspaceId = this.activeWorkspaceId;
    const targetProjectId = (item.projectId as ProjectId | null) ?? null;
    const projectChanged = targetProjectId !== this.activeProjectId;

    let navToken: ReturnType<WorkspaceGenerationGuard["capture"]>;
    if (targetProjectId && projectChanged) {
      const selectPromise = this.selectProject(targetProjectId, false, false, false, null, false);
      navToken = this.guard.capture("noteNavigation", "workspace");
      await selectPromise;
      if (
        !this.host.isConnected ||
        this.activeWorkspaceId !== startWorkspaceId ||
        this.activeProjectId !== targetProjectId ||
        !this.guard.isCurrent(navToken)
      ) {
        return;
      }
    } else {
      navToken = this.guard.begin("noteNavigation", "workspace");
      if (targetProjectId === null && projectChanged) {
        // Transition explicitly to workspace scope so the Knowledge controller
        // receives `projectId: null` and workspace-level `canWrite` permissions.
        this.cancelPendingProjectMutations();
        this.clearProjectViewTabs();
        this.activeProjectId = null;
        this.tasks = [];
        this.placements = [];
        this.activeDevSettings = null;
        this.taskLoadError = "";
        this.resetDevSettingsDrafts();
        this.activeCustomViewTabId = null;
        this.defaultAppliedForProject = null;
        this.clearFeedback();
        this.syncUrlState();
        this.syncRealtime();
      }
    }

    const mod = await import("./knowledge-view.js");
    if (
      !this.host.isConnected ||
      this.activeWorkspaceId !== startWorkspaceId ||
      this.activeProjectId !== targetProjectId ||
      !this.guard.isCurrent(navToken)
    ) {
      return;
    }
    if (projectChanged) {
      mod.resetKnowledgeView();
    }
    // Queue the requested note before any view switch/render so the newly
    // mounted controller opens it directly instead of auto-selecting another.
    mod.requestKnowledgeNote(item.id as NoteId);

    if (this.activeView !== "notes") {
      this.switchView("notes", undefined, false);
      navToken = this.guard.capture("noteNavigation", "workspace");
    } else {
      this.render();
    }
    await this.ensureKnowledge();
    if (
      !this.host.isConnected ||
      this.activeWorkspaceId !== startWorkspaceId ||
      this.activeProjectId !== targetProjectId ||
      this.activeView !== "notes" ||
      !this.guard.isCurrent(navToken)
    ) {
      return;
    }
    this.render();
  }

  private async ensureSearchPalette(): Promise<SearchPaletteController | null> {
    if (this.searchPalette) return this.searchPalette;
    if (!this.searchPalettePromise) {
      this.searchPalettePromise = Promise.all([
        import("./search-dialog.js"),
        this.host.ensureViewMessages(),
        this.ensureCopySupport(),
      ])
        .then(([mod]) => {
          if (typeof document === "undefined") return null;
          const palette = new mod.SearchPaletteController({
            getContext: () => ({
              personal: this.personal,
              userId: this.activeUserId,
              workspaceId: this.activeWorkspaceId,
              activeProjectId: this.activeProjectId,
              projects: this.projects,
              aiSearchAssistEnabled: Boolean(
                this.aiAvailability?.enabled &&
                this.aiAvailability.configuredPurposes.includes("search_assist"),
              ),
              i18n: this.host.i18n,
            }),
            onSelectItem: (item) => {
              if (item.entityType === "project" && item.projectId) {
                void this.selectProject(item.projectId, true);
                return;
              }
              if (item.entityType === "note") {
                void this.selectSearchNote(item);
                return;
              }
              if (
                this.taskPane &&
                this.taskPaneTaskId !== item.id &&
                this.taskPane.hasUnsavedChanges()
              ) {
                return;
              }
              const open = () => {
                this.highlightedTaskId = item.id as TaskPublicId;
                this.taskFilters = { ...DEFAULT_TASK_FILTERS };
                void this.selectProject(item.projectId as ProjectId, true, true).then(() => {
                  if (this.host.isConnected && this.highlightedTaskId === item.id &&
                      this.activeProjectId === item.projectId && this.activeView === "list") {
                    void this.openTaskPane(item.id as TaskPublicId).then(() => {
                      if (item.detailMatch && this.taskPaneTaskId === item.id) {
                        this.taskPane?.revealMatch(item.detailMatch);
                      }
                    });
                  }
                });
              };
              if (!this.deferMyTaskLeave(open)) open();
            },
          });
          if (
            this.host.authState !== "authenticated" ||
            !this.activeWorkspaceId
          ) {
            palette.destroy();
            return null;
          }
          this.searchPalette = palette;
          this.host.appendChild(palette.element);
          return palette;
        })
        .finally(() => {
          this.searchPalettePromise = null;
        });
    }
    return this.searchPalettePromise;
  }

  // Other screens load their own data (e.g. dashboard aggregates, automation
  // rules and Dev Flow queues). Only a visible pane needs the project snapshot
  // there, for parent lookup and dependency candidates.
  private needsProjectTasks(): boolean {
    return this.activeView === "list" || this.activeView === "board" ||
      isScheduleView(this.activeView) ||
      (this.activeTaskId !== null && isTaskPaneView(this.activeView));
  }

  private shouldFilterTasksForActiveView(): boolean {
    return isFilterView(this.activeView) && hasActiveTaskFilters(this.taskFilters);
  }

  private clearPendingLayoutSaveState(): void {
    this.layoutSaveLoopId = 0;
    this.pendingLayoutSaves.clear();
    this.inFlightLayoutSave = null;
  }

  private resetViewSingletons(): void {
    this.resetTaskListStateFn?.();
    this.resetBoardViewStateFn?.();
    invalidateProjectMembersCache();
  }

  private clearProjectViewTabs(): void {
    this.tasksLoadedFor = null;
    this.boardFiltersLoaded = null;
    this.boardParents = [];
    this.viewTabs = [];
    this.tabSettings = this.tabUndo = undefined;
    this.pendingTabs = undefined;
    this.retryTabs = false;
    this.tabNotice = "";
    this.viewTabsLoadedFor = null;
    this.viewTabsError = "";
    this.viewTabFormOpen = false;
    this.viewTabNameDraft = "";
    this.viewTabIconDraft = "";
    this.viewTabMakeDefault = false;
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    this.sections = [];
    this.unsectioned = undefined;
    this.customFields = [];
    this.fieldLoad = "loading";
    this.sectionsLoadedFor = null;
    this.sectionsLoadError = "";
    this.invalidateSectionCache();
    this.lastAppliedAsOfDate = "";
    this.visibleTaskIds = null;
    this.activeViewLayout = {};
    this.clearPendingLayoutSaveState();
  }

  private buildAuthoritySnapshot(): AuthoritySnapshot | null {
    const profile = this.host.sessionProfile;
    if (this.host.authState !== "authenticated" || !profile) {
      return null;
    }
    const workspaceId = this.activeWorkspaceId ?? "";
    const workspaceRole =
      profile.memberships.find((m) => m.workspaceId === workspaceId)?.role ??
      "";
    const projectId = this.activeProjectId ?? "";
    const projectRole =
      this.projects.find((p) => p.id === projectId)?.myRole ?? "";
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
    this.guard.bumpOp("projectData");
    this.clearPendingLayoutSaveState();
    this.resetViewSingletons();
    this.quickCreate.reset();
    this.projectHeader.reset();
    this.resetNewProjectDraft();
    this.settingsCategory = "general";
    this.resetDevSettingsDrafts();
    this.taskTitleDraft = "";
    this.taskKindDraft = "task";
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.projectTemplateNameDraft = "";
    this.projectTemplateVisibilityDraft = "workspace";
    this.projectTemplateChangeNoteDraft = "";
    this.selectedTaskTemplateId = "";
    this.templateNotice = "";
    this.templateError = "";
    this.projEditDirty = false;
    this.projEditDraft = {
      name: "",
      description: "",
      color: "",
      icon: "",
      visibility: "workspace",
      projectStatus: "",
    };
    this.cloneIncludeTasks = false;
    this.deleteProjectConfirmArmed = false;
    this.restoringProject = false;
    this.restoreProjectError = "";
    this.togglingFavorites.clear();
    this.viewTabFormOpen = false;
    this.viewTabNameDraft = "";
    this.viewTabIconDraft = "";
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    this.clearFeedback();
    this.liveNotice = "";
    this.creatingTask = false;
    this.creatingProject = false;
    this.applyingTaskTemplate = false;
    this.savingTemplate = false;
    this.savingWorkspaceSettings = false;
    this.savingProjectSettings = false;
    this.pendingTabs = undefined;
    this.viewTabSubmitting = false;
    this.searchPalette?.reset();
    this.inviteDialog?.reset();
    this.closeShortcutsDialog();
    this.disposeTaskPane();
    return true;
  }

  private cancelPendingProjectMutations(): void {
    this.guard.invalidateProjectMutations();
    this.creatingTask = false;
    this.applyingTaskTemplate = false;
    this.savingTemplate = false;
    this.savingProjectSettings = false;
    this.pendingTabs = undefined;
    this.viewTabSubmitting = false;
    this.viewTabsLoading = false;
    this.clearPendingLayoutSaveState();
  }

  private cancelPendingWorkspaceMutations(): void {
    this.guard.invalidateWorkspaceMutations();
    this.creatingTask = false;
    this.savingProjectSettings = false;
    this.pendingTabs = undefined;
    this.viewTabSubmitting = false;
    this.viewTabsLoading = false;
    this.savingWorkspaceSettings = false;
    this.creatingProject = false;
    this.applyingTaskTemplate = false;
    this.savingTemplate = false;
    this.pendingDevProjectId = null;
    this.pendingDevWorkspaceId = null;
    this.clearPendingLayoutSaveState();
  }

  private clearFeedback(): void {
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    this.workspaceSettingsError = "";
    this.workspaceSettingsNotice = "";
    this.projectSettingsError = "";
    this.projectSettingsNotice = "";
    this.newProjectError = "";
    this.templateError = "";
    this.templateNotice = "";
  }

  private resetDevSettingsDrafts(): void {
    this.devPrefixDraft = "";
    this.devStartStatusDraft = "";
    this.devPrefixDirty = false;
    this.devStartStatusDirty = false;
    this.projEditDirty = false;
    this.projEditDraft = {
      name: "",
      description: "",
      color: "",
      icon: "",
      visibility: "workspace",
      projectStatus: "",
    };
    this.cloneIncludeTasks = false;
    this.deleteProjectConfirmArmed = false;
  }

  private resetNewProjectDraft(): void {
    this.newProjectOpen = false;
    this.newProjectError = "";
    this.pendingDevProjectId = null;
    this.pendingDevWorkspaceId = null;
    this.newProjectName = "";
    this.newProjectPrefix = "";
    this.newProjectTemplateId = "";
    this.newProjectBaseDate = "";
    this.newProjectEnableDev = false;
    this.newProjectVisibility = "workspace";
  }

  private clearWorkspaceScopedData(): void {
    this.personal?.destroy();
    this.personal = undefined;
    clearTimeout(this.unreadTimer);
    this.unreadRequest++;
    this.wbMod?.destroyWorkbenchView();
    this.unreadInboxCount = null;
    this.quickCreate.reset();
    this.sidebarOrders = new SidebarOrders();
    this.projectHeader.reset();
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.guard.bumpOp("projectData");
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.portfoliosCtrl?.destroy();
    this.portfoliosCtrl = null;
    this.devFlowCtrl?.destroy();
    this.devFlowCtrl = null;
    this.overviewCtrl?.destroy();
    this.overviewCtrl = null;
    this.disposeTaskPane();
    this.activeTaskId = null;
    this.taskFilters = { ...DEFAULT_TASK_FILTERS };
    this.realtimeBridge.clearPendingEvents();
    this.activeProjectId = null;
    this.projects = [];
    this.workspaceSettings = null;
    this.aiAvailability = null;
    this.tasksLoadedFor = null;
    this.tasks = [];
    this.placements = [];
    this.lastAppliedAsOfDate = "";
    this.visibleTaskIds = null;
    this.sections = [];
    this.unsectioned = undefined;
    this.customFields = [];
    this.fieldLoad = "loading";
    this.sectionsLoadedFor = null;
    this.sectionsLoadError = "";
    this.invalidateSectionCache();
    this.activeViewLayout = {};
    this.clearPendingLayoutSaveState();
    this.activeDevSettings = null;
    this.loadingWorkspace = false;
    this.workspaceLoadError = "";
    this.taskLoadError = "";
    this.resetNewProjectDraft();
    this.taskTitleDraft = "";
    this.taskStatusDraft = "";
    this.taskKindDraft = "task";
    this.highlightedTaskId = null;
    this.wsDevEnabledDraft = null;
    this.favorites = [];
    this.lastRecordedRecentProjectId = null;
    this.archivedProjects = [];
    this.showArchivedProjects = false;
    this.taskTemplates = [];
    this.projectTemplates = [];
    this.selectedTaskTemplateId = "";
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.projectTemplateNameDraft = "";
    this.resetDevSettingsDrafts();
    this.clearFeedback();
    this.liveNotice = "";
    this.searchPalette?.reset();
    this.inviteDialog?.reset();
  }

  private resetWorkspaceState(): void {
    this.cancelPendingWorkspaceMutations();
    this.realtimeBridge.close();
    this.guard.invalidateWorkspace();
    this.activeWorkspaceId = null;
    this.activeView = "list";
    this.clearWorkspaceScopedData();
    this.viewTabs = [];
    this.tabSettings = this.tabUndo = undefined;
    this.pendingTabs = undefined;
    this.retryTabs = false;
    this.tabNotice = "";
    this.viewTabsLoadedFor = null;
    this.viewTabsError = "";
    this.viewTabsLoading = false;
    this.activeCustomViewTabId = null;
    this.searchPalette?.destroy();
    this.searchPalette = null;
    this.inviteDialog?.destroy();
    this.inviteDialog = null;
    this.closeShortcutsDialog();
    this.shortcutsDialogEl?.remove();
    this.shortcutsDialogEl = null;
  }

  private scheduleUnreadCount(): void {
    const workspace = this.activeWorkspaceId;
    if (!workspace) return;
    const token = ++this.unreadRequest;
    clearTimeout(this.unreadTimer);
    this.unreadTimer = setTimeout(async () => {
      const result = await apiRequest<InboxUnreadCountResponse>(`/api/v1/workspaces/${workspace}/inbox/unread-count`);
      if (token !== this.unreadRequest || this.activeWorkspaceId !== workspace || !result.ok) return;
      if (this.unreadInboxCount !== result.data.unreadCount) {
        this.unreadInboxCount = result.data.unreadCount;
        this.refreshSidebar();
      }
    }, this.unreadInboxCount === null ? 0 : 180);
  }

  private confirmMyTaskLeave(): Promise<boolean> | null {
    return this.activeView === "my-tasks" ? this.wbMod?.confirmMyTaskLeave() ?? null : null;
  }

  private deferMyTaskLeave(retry: () => void): boolean {
    const pending = this.confirmMyTaskLeave();
    if (!pending) return false;
    const workspace = this.activeWorkspaceId;
    const user = this.activeUserId;
    void pending.then(allowed => {
      if (allowed && this.host.isConnected && this.activeWorkspaceId === workspace && this.activeUserId === user) retry();
    });
    return true;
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
    this.personalViews.enter(this.host.sessionProfile.user.id, targetWs, new URLSearchParams(window.location.search));
    const previousTaskId = this.activeTaskId;
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.activeView = route.view;
    if (route.view === "portfolios" && targetWs === this.activeWorkspaceId) {
      this.portfoliosCtrl?.restoreRoute(new URLSearchParams(window.location.search));
    }
    this.historyNote = route.view === "notes" ? note : undefined;
    this.taskFilters = route.filters;
    this.activeTaskId = route.taskId;
    this.activeCustomViewTabId = route.customViewTabId;
    const tab = this.viewTabs.find(item => item.id === route.customViewTabId);
    this.activeViewLayout = tab ? this.resolveTabLayout(tab) : {};
    if (targetWs !== this.activeWorkspaceId) {
      this.cancelPendingWorkspaceMutations();
      this.clearWorkspaceScopedData();
      this.guard.invalidateWorkspace();
      this.activeWorkspaceId = targetWs;
      this.activeProjectId = route.projectId;
      this.activeCustomViewTabId = route.customViewTabId;
      this.activeTaskId = route.taskId;
      this.taskFilters = route.filters;
      this.allowDefaultViewTab =
        !route.explicitView && route.customViewTabId === null;
      this.defaultAppliedForProject = null;
      const taskToOpen = route.taskId;
      const loadPromise = this.loadWorkspaceData(targetWs);
      const routeToken = this.guard.begin("routeNavigation", "workspace");
      void loadPromise.then(() => {
        if (
          taskToOpen &&
          this.guard.isCurrent(routeToken) &&
          this.activeWorkspaceId === targetWs &&
          this.activeTaskId === taskToOpen &&
          !this.taskPane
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
      this.projects.some((project) => project.id === route.projectId)
    ) {
      const taskToOpen = route.taskId;
      this.taskFilters = route.filters;
      this.allowDefaultViewTab =
        !route.explicitView && route.customViewTabId === null;
      this.defaultAppliedForProject = null;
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
          !this.taskPane
        ) {
          void this.openTaskPane(taskToOpen);
        }
      });
      if (previousView !== "audit" && route.view === "audit") {
        void this.ensureAuditViewer(true);
      }
      if (previousView !== "portfolios" && route.view === "portfolios") {
        void this.ensurePortfoliosView(true);
      }
      return;
    }
    void this.ensureActiveView();
    if (previousView !== "audit" && route.view === "audit") {
      void this.ensureAuditViewer(true);
    }
    if (previousView !== "portfolios" && route.view === "portfolios") {
      void this.ensurePortfoliosView(true);
    }
    if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
    if (route.taskId && route.taskId !== previousTaskId) {
      this.render();
      void this.openTaskPane(route.taskId);
    } else if (!route.taskId && previousTaskId) {
      this.closeTaskPane();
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
      workload: this.portfoliosCtrl?.routePeriod,
      portfolio: this.portfoliosCtrl?.routeScope,
      workspaceId: this.activeWorkspaceId,
      projectId: this.activeProjectId,
      view: this.activeView,
      customViewTabId: this.activeCustomViewTabId,
      taskId: this.activeTaskId,
      filters: this.taskFilters,
    });
    const root = this.host.ensureMountNodes();
    if (root) this.navigation.sync(root, this.personalViews.sync(this.activeView, nextHref), push);
  }

  private async loadWorkspaceData(
    workspaceId: WorkspaceId,
    silent = false,
  ): Promise<void> {
    const token = this.guard.begin("workspaceData", "session");
    if (!silent || this.unreadInboxCount === null) this.scheduleUnreadCount();
    const orderRevision = this.sidebarOrders.revision;
    const projectSeqBefore = this.guard.getOpSeq("projectData");
    if (!silent) {
      this.loadingWorkspace = true;
      this.workspaceLoadError = "";
      this.render();
    }
    const ready = this.syncRealtime(true);
    const snapshot = async () => {
      if (ready) {
        await ready;
        if (!this.guard.isCurrent(token) || this.activeWorkspaceId !== workspaceId) return null;
      }
      return Promise.all([
        listProjects(workspaceId),
        getWorkspaceSettings(workspaceId),
        apiRequest<WorkspaceAiSettingsResponse>(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/settings`,
        ),
      ]);
    };
    const [workspace] = await Promise.all([
      snapshot(),
      this.tabUI ?? import("./project-view-tabs.js").then(ui => { this.tabUI = ui; }),
      this.host.ensureViewMessages(),
      this.ensureActiveView(),
    ]);
    if (!workspace) return;
    const [projRes, wsSettingsRes, aiSettingsRes] = workspace;
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }

    this.loadingWorkspace = false;
    if (!projRes.ok) {
      this.projects = [];
      this.activeProjectId = null;
      this.activeCustomViewTabId = null;
      this.clearProjectViewTabs();
      this.tasks = [];
      this.placements = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.workspaceLoadError = translateApiError(
        this.host.i18n,
        projRes.messageKey,
      );
      this.render();
      return;
    }

    this.projects = projRes.data.projects;
    this.searchPalette?.syncLabels();
    this.sidebarOrders.load("projects", projRes.data.sidebarProjectIds ?? [], orderRevision);
    if (wsSettingsRes.ok) {
      this.workspaceSettings = wsSettingsRes.data.settings;
      this.workspaceSettingsError = "";
      if (
        !this.localeExplicitlySet &&
        isSupportedLocaleValue(this.workspaceSettings.defaultLocale) &&
        this.workspaceSettings.defaultLocale !== this.host.i18n.getLocale()
      ) {
        await this.host.setLocale(this.workspaceSettings.defaultLocale);
        if (
          !this.guard.isCurrent(token) ||
          this.activeWorkspaceId !== workspaceId
        ) {
          return;
        }
      }
    } else {
      this.workspaceSettings = null;
      this.wsDevEnabledDraft = null;
      this.workspaceSettingsError = translateApiError(
        this.host.i18n,
        wsSettingsRes.messageKey,
      );
    }
    if (aiSettingsRes.ok) {
      this.aiAvailability = aiSettingsRes.data.availability;
    } else {
      this.aiAvailability = null;
    }
    this.syncAiAvailabilityTargets();
    const supersededByNewerProjectOp =
      silent && this.guard.getOpSeq("projectData") !== projectSeqBefore;
    let projectSwitched = false;
    const workspaceNotes = this.activeView === "notes" && this.activeProjectId === null;
    if (!workspaceNotes && !this.projects.some((project) => project.id === this.activeProjectId)) {
      projectSwitched = true;
      if (this.activeProjectId !== null) {
        this.resetProjectScopedState();
      } else {
        this.cancelPendingProjectMutations();
        this.clearProjectViewTabs();
        this.tasks = [];
        this.placements = [];
        this.visibleTaskIds = null;
        this.activeDevSettings = null;
        this.taskLoadError = "";
        this.resetDevSettingsDrafts();
      }
      this.activeProjectId = this.projects[0]?.id ?? null;
    }
    const authorityChanged = this.syncAuthorityState();
    this.syncUrlState();
    this.render();

    if (!authorityChanged && !projectSwitched && supersededByNewerProjectOp) {
      return;
    }
    if (
      this.activeProjectId &&
      this.lastRecordedRecentProjectId !== this.activeProjectId
    ) {
      this.lastRecordedRecentProjectId = this.activeProjectId;
      void recordUserRecent(workspaceId, { targetType: "project", targetId: this.activeProjectId });
    }
    void this.refreshUserNavigation(workspaceId);
    if (this.showArchivedProjects) {
      void this.refreshArchivedProjects(workspaceId);
    }
    this.viewTabsLoadedFor = null;
    if (this.activeProjectId) {
      await this.loadProjectData(this.activeProjectId);
    } else {
      void this.refreshTemplates(workspaceId, null);
      this.tasks = [];
      this.placements = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.render();
    }
  }

  private async loadProjectData(projectId: ProjectId): Promise<void> {
    const token = this.guard.begin("projectData", "workspace");
    const needsTasks = this.needsProjectTasks();
    if (needsTasks) this.realtimeBridge.beginProjectLoad();
    else this.realtimeBridge.clearPendingEvents();
    this.taskLoadError = "";
    if (this.activeWorkspaceId) {
      void this.refreshTemplates(this.activeWorkspaceId, projectId);
    }
    const project =
      this.projects.find((item) => item.id === projectId) ?? null;
    if (
      project &&
      !project.statuses.some((status) => status.id === this.taskStatusDraft)
    ) {
      this.taskStatusDraft = project.statuses[0]?.id ?? "";
    }
    const useFilter = this.shouldFilterTasksForActiveView();
    const boardFilters = this.activeView === "board" ? this.taskFilters : null;
    const needsViewTabs = this.viewTabsLoadedFor !== projectId;
    const viewTabsToken = needsViewTabs
      ? this.guard.begin("viewTabsLoad", "project")
      : null;
    if (needsViewTabs) {
      this.viewTabsLoading = true;
      this.viewTabsError = "";
    }
    const sectionToken = this.beginSectionLoad(projectId);

    const [tasksRes, devRes, tabsRes, sectionsRes, customFieldsRes] =
      await Promise.all([
        needsTasks ? listProjectTasks(projectId, useFilter ? this.taskFilters : undefined) : null,
        getProjectDevSettings(projectId),
        needsViewTabs
          ? listProjectViewTabs(projectId)
          : Promise.resolve(null),
        listProjectSections(projectId),
        listCustomFields(projectId),
      ]);
    if (
      !this.guard.isCurrent(token) ||
      this.activeProjectId !== projectId
    ) {
      return;
    }

    if (customFieldsRes.ok && Array.isArray(customFieldsRes.data?.fields)) {
      this.customFields = customFieldsRes.data.fields.filter(field => field.projectId === projectId);
      this.fieldLoad = "ready";
    } else {
      this.customFields = [];
      this.fieldLoad = "failed";
    }

    if (this.isCurrentSectionLoad(projectId, sectionToken)) {
      if (sectionsRes.ok && Array.isArray(sectionsRes.data?.sections)) {
        this.sections = this.sortProjectSections(sectionsRes.data.sections);
        this.unsectioned = sectionsRes.data.unsectioned;
        this.sectionsLoadedFor = projectId;
        this.sectionsLoadError = "";
        this.sectionCache.set(projectId, this.sections);
        this.taskPane?.refreshSections?.();
      } else {
        if (this.sectionsLoadedFor !== projectId) {
          this.sections = [];
          this.unsectioned = undefined;
        }
        this.sectionsLoadError =
          !sectionsRes.ok && sectionsRes.status !== 404
            ? translateApiError(this.host.i18n, sectionsRes.messageKey)
            : "";
      }
    }

    let shouldReload = false;

    if (needsViewTabs && viewTabsToken && this.guard.isCurrent(viewTabsToken)) {
      this.viewTabsLoading = false;
      this.viewTabsLoadedFor = tabsRes?.ok ? projectId : null;
      if (tabsRes?.ok) {
        this.retryTabs = false;
        this.tabSettings = tabsRes.data.settings;
        this.viewTabs = sortViewTabs(tabsRes.data.tabs);
        this.viewTabsError = "";
      } else {
        this.viewTabs = [];
        this.tabSettings = undefined;
        const status = tabsRes && !tabsRes.ok ? tabsRes.status : 0;
        this.retryTabs = status !== 404;
        this.viewTabsError = this.retryTabs ? this.host.i18n.t("viewTabs.loadError") : "";
      }
      if (tabsRes?.ok && this.activeCustomViewTabId) {
        const matchedTab = this.viewTabs.find(
          (tab) => tab.id === this.activeCustomViewTabId,
        );
        if (!matchedTab) {
          this.activeCustomViewTabId = null;
          this.syncUrlState();
          if (useFilter && this.activeView === "board") {
            shouldReload = true;
          }
        } else {
          const nextFilters = viewTabFiltersToTaskFilters(matchedTab.filters);
          this.activeViewLayout = this.resolveTabLayout(matchedTab);
          if (
            this.activeView !== matchedTab.viewKind ||
            !sameTaskFilters(this.taskFilters, nextFilters)
          ) {
            this.activeView = matchedTab.viewKind;
            this.taskFilters = nextFilters;
            this.syncUrlState();
            void this.ensureActiveView();
            shouldReload = true;
          }
        }
      }
    }

    // A different tab can detach a field while a personal filter or bookmarked
    // URL still references it. Only drop stale tokens after a successful field read.
    if (!shouldReload && useFilter && tasksRes && !tasksRes.ok && tasksRes.status === 400 &&
        customFieldsRes.ok && this.taskFilters.cf?.length) {
      const active = new Set<string>(this.customFields.map(field => field.id));
      const cf = this.taskFilters.cf.filter(token => active.has(token.split(":")[0]!));
      if (cf.length !== this.taskFilters.cf.length) {
        this.taskFilters = { ...this.taskFilters, cf };
        this.syncUrlState();
        shouldReload = true;
      }
    }

    // The task query returns matches only. Resolve missing board ancestors in one
    // project-scoped read and keep them separate from the actual filter results.
    const parents: TaskDto[] = [];
    if (!shouldReload && this.activeView === "board" && useFilter && tasksRes?.ok) {
      const matches = tasksRes.data.tasks;
      const known = new Set(matches.map((task) => task.id));
      if (matches.some((task) => task.parentTaskId && !known.has(task.parentTaskId))) {
        const context = await listProjectTasks(projectId);
        if (!this.guard.isCurrent(token) || this.activeProjectId !== projectId) return;
        if (context.ok) {
          const byId = new Map(context.data.tasks.map((task) => [task.id, task]));
          for (const task of matches) {
            let id = task.parentTaskId;
            while (id && !known.has(id)) {
              const parent = byId.get(id);
              if (!parent) break;
              parents.push(parent);
              known.add(id);
              id = parent.parentTaskId;
            }
          }
        }
      }
    }
    this.boardParents = parents;
    this.boardFiltersLoaded = boardFilters;
    const buffered = this.realtimeBridge.consumePendingEvents();

    this.tasksLoadedFor = tasksRes ? projectId : null;
    if (!tasksRes) {
      // Never expose the previous view's filtered or stale rows on the next switch.
      this.tasks = [];
      this.placements = [];
      this.lastAppliedAsOfDate = "";
    } else if (tasksRes.ok) {
      this.placements = tasksRes.data.placements ?? [];
      this.lastAppliedAsOfDate = tasksRes.data.filter?.asOfDate ?? "";
      const replayed =
        !useFilter && buffered && buffered.length > 0
          ? this.realtimeBridge.replayOnSnapshot(
              tasksRes.data.tasks,
              projectId,
              buffered,
            )
          : null;
      if (replayed) {
        this.tasks = replayed.tasks;
        if (replayed.highlightedTaskId !== undefined) {
          this.highlightedTaskId = replayed.highlightedTaskId;
        }
        shouldReload = shouldReload || replayed.needsReload;
      } else {
        this.tasks = tasksRes.data.tasks;
        if (
          useFilter &&
          buffered &&
          buffered.some((event) => event.eventType.startsWith("task."))
        ) {
          shouldReload = true;
        }
      }
      this.taskLoadError = "";
    } else {
      this.tasks = [];
      this.placements = [];
      this.taskLoadError = translateApiError(
        this.host.i18n,
        tasksRes.messageKey,
      );
    }
    if (devRes.ok) {
      this.activeDevSettings = devRes.data;
      if (!this.devPrefixDirty) {
        this.devPrefixDraft = devRes.data.dev?.prefix ?? "";
      }
      if (!this.devStartStatusDirty) {
        this.devStartStatusDraft = devRes.data.dev?.startStatusId ?? "";
      }
      this.projectSettingsError = "";
    } else {
      this.activeDevSettings = null;
      if (!this.devPrefixDirty) this.devPrefixDraft = "";
      if (!this.devStartStatusDirty) this.devStartStatusDraft = "";
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        devRes.messageKey,
      );
    }

    if (this.applyPendingProjectDefault(projectId)) {
      this.render();
      void this.loadProjectData(projectId);
      return;
    }

    this.searchPalette?.syncLabels();
    this.render();
    if (shouldReload) {
      void this.loadProjectData(projectId);
    }
    // A URL can retain a task while the selected tab hides the pane. Mounting
    // it here would fetch all subtasks even on Automation or Dashboard.
    if (this.activeTaskId && !this.taskPane && isTaskPaneView(this.activeView)) {
      void this.openTaskPane(this.activeTaskId);
    } else if (this.taskPane && this.taskPaneTaskId && tasksRes?.ok) {
      const matched =
        this.tasks.find((item) => item.id === this.taskPaneTaskId) ?? null;
      if (!useFilter || matched !== null) {
        this.taskPane.reconcileTask(
          matched,
          useFilter ? undefined : this.tasks,
        );
      }
    }
  }

  // Initial reads, retries and live catalog refreshes share the same one-shot
  // decision. A failed read must not consume the pending default.
  private applyPendingProjectDefault(projectId: ProjectId): boolean {
    if (!this.allowDefaultViewTab || this.routeExplicitView || this.activeCustomViewTabId ||
        this.defaultAppliedForProject === projectId || this.viewTabsLoadedFor !== projectId ||
        this.retryTabs || this.viewTabsLoading) return false;
    const settings = this.tabSettings;
    const key = resolveProjectTabs(this.viewTabs, settings?.personal, settings?.shared).defaultKey;
    const saved = this.viewTabs.find(tab => tab.id === key);
    const filtered = hasActiveTaskFilters(this.taskFilters);
    // A filtered link must remain reproducible on reload. A saved tab would
    // reapply its own filters, so use its underlying view for an explicit query.
    const defaultTab = filtered ? undefined : saved;
    const kind = saved?.viewKind ?? PROJECT_TAB_KEYS.find(k => k === key);
    const builtin = filtered && kind && !isFilterView(kind) ? "list" : kind;
    this.defaultAppliedForProject = projectId;
    if (!this.activeTaskId && (defaultTab || (builtin && builtin !== this.activeView))) {
      this.activeView = defaultTab?.viewKind ?? builtin!;
      if (defaultTab) this.taskFilters = viewTabFiltersToTaskFilters(defaultTab.filters);
      this.activeViewLayout = defaultTab ? this.resolveTabLayout(defaultTab) : {};
      this.activeCustomViewTabId = defaultTab?.id ?? null;
      this.syncUrlState();
      void this.ensureActiveView();
      return true;
    }
    return false;
  }

  private async selectWorkspace(workspaceId: WorkspaceId): Promise<void> {
    if (workspaceId === this.activeWorkspaceId) return;
    if (this.deferMyTaskLeave(() => void this.selectWorkspace(workspaceId))) {
      const select = this.host.querySelector<HTMLSelectElement>("[data-workspace-select]");
      if (select) select.value = this.activeWorkspaceId ?? "";
      return;
    }
    if (this.taskPane?.hasUnsavedChanges()) {
      this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
      this.render();
      return;
    }
    this.cancelPendingWorkspaceMutations();
    this.clearWorkspaceScopedData();
    this.guard.invalidateWorkspace();
    this.activeWorkspaceId = workspaceId;
    this.personalViews.enter(this.activeUserId!, workspaceId, new URLSearchParams());
    this.viewTabsLoadedFor = null;
    this.viewTabs = [];
    this.activeCustomViewTabId = null;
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
    this.cancelPendingProjectMutations();
    this.guard.invalidateProject();
    this.projectHeader.reset();
    invalidateProjectMembersCache();
    this.clearProjectViewTabs();
    this.tasks = [];
    this.placements = [];
    this.visibleTaskIds = null;
    this.activeDevSettings = null;
    this.taskLoadError = "";
    this.liveNotice = "";
    this.searchPalette?.reset();
    this.resetDevSettingsDrafts();
    this.disposeTaskPane();
    this.activeTaskId = null;
    this.activeCustomViewTabId = customViewTabId;
    this.defaultAppliedForProject = null;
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
    this.allowDefaultViewTab =
      !preserveView && this.activeView !== "settings" && !switchToList && !keepFilters && customViewTabId === null;
    if (!preserveView) {
      this.routeExplicitView = false;
    }
  }

  private readonly openDelivery = async (projectId: ProjectId, create: boolean) => {
    const ws = this.activeWorkspaceId;
    const user = this.activeUserId;
    if (!ws || !user) return;
    // Conversion can finish before the project-created event reaches the sidebar.
    const res = await listProjects(ws);
    if (this.activeWorkspaceId !== ws || user !== this.activeUserId) return;
    const project = res.ok && res.data.projects.find(p=>p.id === projectId);
    if (!project) {
      this.liveNotice = this.host.i18n.t("pf.unavailable");
      this.render();
      return;
    }
    this.projects = res.data.projects;
    await this.selectProject(projectId,true);
    if (create && this.activeWorkspaceId === ws && this.activeUserId === user &&
        this.activeProjectId === projectId && this.activeView === "list") this.openQuickCreate("task");
  };

  private openProjectDefault(projectId: ProjectId) {
    if (this.taskPane?.hasUnsavedChanges()) {
      // Returning from Settings must reveal the existing draft, even when
      // the project's default view does not support a task pane.
      if (projectId === this.activeProjectId && !isTaskPaneView(this.activeView)) {
        this.switchView("list");
        return;
      }
      this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
      this.render();
      return;
    }
    // In settings the project selector changes the editing target in place.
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
    if (switchToList && this.deferMyTaskLeave(() =>
      void this.selectProject(projectId, true, preserveHighlight, keepFilters, customViewTabId, push, openDefault))) return;
    // Push one history entry for the resolved destination. The temporary list
    // shown while loading the project is replaced when its default is ready.
    const destination = openDefault && projectId === this.activeProjectId && !this.activeTaskId
      ? resolveProjectTabs(this.viewTabs, this.tabSettings?.personal, this.tabSettings?.shared).defaultKey ?? "list"
      : "list";
    const changed = projectId !== this.activeProjectId || preserveHighlight ||
      (switchToList && (this.activeCustomViewTabId ?? this.activeView) !== destination) ||
      (openDefault && this.activeCustomViewTabId === null && hasActiveTaskFilters(this.taskFilters));
    if (projectId !== this.activeProjectId) {
      if (this.taskPane?.hasUnsavedChanges()) {
        this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
        this.render();
        return;
      }
      this.resetProjectScopedState({
        switchToList,
        preserveHighlight,
        keepFilters,
        customViewTabId,
      });
    }
    this.activeProjectId = projectId;
    if (switchToList) {
      this.guard.bumpOp("noteNavigation");
      this.guard.bumpOp("routeNavigation");
      this.activeView = "list";
      this.activeCustomViewTabId = null;
      this.allowDefaultViewTab = false;
    }
    if (openDefault) {
      this.taskFilters = { ...DEFAULT_TASK_FILTERS };
      this.activeViewLayout = {};
      this.routeExplicitView = false;
      this.allowDefaultViewTab = true;
      this.defaultAppliedForProject = null;
    }
    this.clearFeedback();
    this.syncUrlState(push && changed);
    this.syncRealtime();
    this.render();
    if (this.activeWorkspaceId) {
      this.lastRecordedRecentProjectId = projectId;
      void recordUserRecent(this.activeWorkspaceId, { targetType: "project", targetId: projectId });
    }
    await this.loadProjectData(projectId);
  }

  private switchView(view: ShellView, shortcut?: HomeFilter, push = true): void {
    if (this.activeView === view && this.activeCustomViewTabId === null) return;
    if (this.deferMyTaskLeave(() => this.switchView(view, shortcut, push))) return;
    this.historyNote = undefined;
    if (this.activeWorkspaceId && this.activeUserId && (view === "inbox" || view === "my-tasks")) {
      this.personalViews.enter(this.activeUserId, this.activeWorkspaceId, new URLSearchParams(), shortcut);
    }
    const reusingWorkbench =
      isWorkbenchView(view) &&
      this.activeWorkspaceId !== null &&
      (this.wbMod?.hasWorkbenchView(
        view,
        this.activeWorkspaceId,
        this.host.sessionProfile?.user.id ?? null,
      ) ??
        false);
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.activeView = view;
    this.activeCustomViewTabId = null;
    this.activeViewLayout = {};
    this.visibleTaskIds = null;
    this.allowDefaultViewTab = false;
    this.clearFeedback();
    this.syncUrlState(push);
    this.syncRealtime();
    this.render();
    if (reusingWorkbench) {
      this.wbMod?.refreshWorkbenchView();
    }
    if (view === "audit") {
      void this.ensureAuditViewer(true);
    }
    if (view === "portfolios") {
      void this.ensurePortfoliosView(true);
    }
    if (view === "settings") {
      void this.ensureSettingsPanel();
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

  private selectBuiltinView(kind: BuiltinProjectTabView): void {
    // The list may still be a placeholder while the default is loading.
    // Selecting it explicitly takes precedence even if the view does not change.
    if (this.activeView === kind && this.activeCustomViewTabId === null) {
      this.allowDefaultViewTab = false;
      return;
    }
    if (this.deferMyTaskLeave(() => this.selectBuiltinView(kind))) return;
    if (kind === "board" && this.activeView === "board" && this.activeCustomViewTabId) {
      // Leaving a saved board explicitly must not transfer its private conditions.
      this.taskFilters = { ...DEFAULT_TASK_FILTERS };
    }
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.activeView = kind;
    this.activeCustomViewTabId = null;
    this.activeViewLayout = {};
    this.visibleTaskIds = null;
    this.allowDefaultViewTab = false;
    this.clearFeedback();
    this.syncUrlState(true);
    this.syncRealtime();
    this.render();
    void this.ensureActiveView();
    if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
  }

  private selectCustomViewTab(tab: ProjectViewTabDto): void {
    if (this.taskPane?.hasUnsavedChanges()) return;
    if (tab.projectId !== this.activeProjectId) return;
    if (this.deferMyTaskLeave(() => this.selectCustomViewTab(tab))) return;
    const changed = this.activeCustomViewTabId !== tab.id;
    this.guard.bumpOp("noteNavigation");
    this.guard.bumpOp("routeNavigation");
    this.activeView = tab.viewKind;
    this.taskFilters = viewTabFiltersToTaskFilters(tab.filters);
    this.activeViewLayout = this.resolveTabLayout(tab);
    this.visibleTaskIds = null;
    this.activeCustomViewTabId = tab.id;
    this.allowDefaultViewTab = false;
    this.routeExplicitView = true;
    this.clearFeedback();
    this.syncUrlState(changed);
    this.syncRealtime();
    this.render();
    void this.ensureActiveView();
    if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
  }

  private async submitCreateViewTab(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const name = this.viewTabNameDraft.trim();
    if (!name) return;
    const token = this.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    this.render();
    const idempotencyKey =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const icon = this.viewTabIconDraft.trim();
    const copyFrom = this.activeView === "list" && this.viewTabKindDraft === "list"
      ? this.activeCustomViewTabId ?? "list" : null;
    const res = await createProjectViewTab(projectId, {
      name,
      viewKind: this.viewTabKindDraft,
      ...(icon ? { icon } : {}),
      ...(this.viewTabSaveFilters &&
      viewKindSupportsFilters(this.viewTabKindDraft)
        ? { filters: taskFiltersToViewTabFilters(this.taskFilters) }
        : {}),
      ...((this.viewTabKindDraft === "list" ||
        this.viewTabKindDraft === "board") &&
      Object.keys(this.activeViewLayout).length > 0
        ? { layout: this.activeViewLayout }
        : {}),
      isDefault: this.viewTabMakeDefault,
      idempotencyKey,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.viewTabFormOpen = false;
    this.viewTabNameDraft = "";
    this.viewTabIconDraft = "";
    this.viewTabMakeDefault = false;
    // A new tab inherits the creator's private presentation only in this browser.
    if (copyFrom && this.activeUserId) {
      const prefix = "prood:field-columns:" + this.activeUserId + ":" + projectId + ":";
      try {
        const stored = localStorage.getItem(prefix + copyFrom);
        if (stored) localStorage.setItem(prefix + res.data.tab.id, stored);
      } catch { this.viewTabsError = this.host.i18n.t("cf.storage"); }
    }
    await this.reloadViewTabs(true);
  }

  private async submitRenameViewTab(tab: ProjectViewTabDto): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    const name = this.renameViewTabDraft.trim();
    if (!workspaceId || !projectId || !name || this.viewTabSubmitting) return;
    const nextIcon =
      this.renameViewTabIconDraft.trim() === ""
        ? null
        : this.renameViewTabIconDraft.trim();
    const token = this.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    this.render();
    const res = await updateProjectViewTab(projectId, tab.id, {
      name,
      ...(nextIcon !== (tab.icon ?? null) ? { icon: nextIcon } : {}),
      expectedVersion: tab.version,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? this.host.i18n.t("viewTabs.conflict")
          : translateApiError(this.host.i18n, res.messageKey);
      if (res.status === 409) await this.reloadViewTabs(true);
      else this.render();
      return;
    }
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    await this.reloadViewTabs(true);
  }

  private focusTabControl(key?: string): void {
    if (document.activeElement !== document.body && document.activeElement !== this.host) return;
    const root = this.host.ensureMountNodes();
    const trigger = key && root?.querySelector<HTMLButtonElement>(`[data-tab-key="${key}"] [role=tab]`);
    (trigger || root?.querySelector<HTMLButtonElement>("[data-views-more]"))?.focus();
  }

  private async saveTabSettings(change: SaveProjectTabsRequest, focus?: string): Promise<void> {
    const project = this.activeProjectId, initial = this.tabSettings;
    if (!project || !initial || this.retryTabs) return;
    if (this.viewTabSubmitting) {
      // Each personal edit describes the entire projected layout. A single
      // pending snapshot is enough even for repeated Alt+Arrow keystrokes.
      if (change.scope === "personal" && this.pendingTabs?.latest.scope === "personal") {
        this.pendingTabs.latest = change;
        this.pendingTabs.focus = focus;
        this.render();
        this.focusTabControl(focus);
      }
      return;
    }
    const t = this.host.i18n.t;
    const token = this.guard.begin("viewTabMutation", "authority");
    const queue = { latest: change, focus };
    const activeAtStart = this.activeCustomViewTabId ?? this.activeView;
    this.pendingTabs = queue;
    this.viewTabSubmitting = true;
    this.viewTabsError = this.tabNotice = "";
    this.render();
    this.focusTabControl(focus);

    let previous = initial;
    let expectedRevision = change.expectedRevision;
    for (;;) {
      const request = queue.latest;
      const response = await saveProjectTabs(project, { ...request, expectedRevision });
      if (!this.guard.isCurrent(token) || project !== this.activeProjectId || this.pendingTabs !== queue) return;
      const saved = response.ok ? response.data.settings : undefined;
      const newerRead = this.tabSettings?.revision !== previous.revision &&
        this.tabSettings?.revision !== saved?.revision;
      if (saved && !newerRead) {
        this.tabSettings = saved;
        this.tabUndo = request === this.tabUndo ? undefined : {
          expectedRevision: saved.revision, layout: previous[request.scope], scope: request.scope,
        };
        if (queue.latest !== request) {
          previous = saved;
          expectedRevision = saved.revision;
          continue;
        }
      }
      this.pendingTabs = undefined;
      this.viewTabSubmitting = false;
      if (!saved || newerRead) {
        if (newerRead || (!response.ok && response.status === 409)) {
          this.tabUndo = undefined;
          const refreshed = await this.reloadViewTabs(true);
          if (!this.guard.isCurrent(token) || project !== this.activeProjectId) return;
          if (refreshed) this.viewTabsError = t("viewTabs.changed");
        } else {
          this.viewTabsError = response.ok ? t("viewTabs.loadError") :
            translateApiError(this.host.i18n, response.messageKey);
        }
        this.render();
        this.focusTabControl(queue.focus);
        return;
      }
      // An outstanding snapshot may predate the PUT or include a newer
      // collaborator update. Replace it with a post-commit read in either case.
      if (this.viewTabsLoading) void this.reloadViewTabs(true);
      this.tabNotice = t(change.scope === "shared" ? "viewTabs.sharedSaved" : "viewTabs.saved");
      const active = this.activeCustomViewTabId ?? this.activeView;
      const next = resolveProjectTabs(this.viewTabs, saved.personal, saved.shared);
      const before = resolveProjectTabs(this.viewTabs, initial.personal, initial.shared);
      if (active === activeAtStart && next.hidden.includes(active) && !before.hidden.includes(active) &&
          !this.activeTaskId && !this.taskPane?.hasUnsavedChanges()) {
        const key = next.defaultKey ?? "list";
        const tab = this.viewTabs.find(item => item.id === key);
        if (tab) this.selectCustomViewTab(tab);
        else this.selectBuiltinView(PROJECT_TAB_KEYS.find(k => k === key) ?? "list");
      } else this.render();
      if (active === activeAtStart) this.focusTabControl(queue.focus);
      return;
    }
  }

  private async moveViewTab(
    tab: ProjectViewTabDto,
    direction: -1 | 1,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const index = this.viewTabs.findIndex((item) => item.id === tab.id);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= this.viewTabs.length) return;
    const ids = this.viewTabs.map((item) => item.id);
    [ids[index], ids[nextIndex]] = [ids[nextIndex]!, ids[index]!];
    const token = this.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    this.render();
    const res = await reorderProjectViewTabs(projectId, { tabIds: ids });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.viewTabsLoading = false;
    this.guard.bumpOp("viewTabsLoad");
    this.viewTabsLoadedFor = projectId;
    this.viewTabs = sortViewTabs(res.data.tabs);
    this.render();
  }

  private async makeViewTabDefault(tab: ProjectViewTabDto): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.viewTabSubmitting || tab.isDefault) {
      return;
    }
    const token = this.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    this.render();
    const res = await updateProjectViewTab(projectId, tab.id, {
      isDefault: true,
      expectedVersion: tab.version,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? this.host.i18n.t("viewTabs.conflict")
          : translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    await this.reloadViewTabs(true);
  }

  private async removeViewTab(tab: ProjectViewTabDto): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const token = this.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    this.render();
    const res = await deleteProjectViewTab(projectId, tab.id, tab.version);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? this.host.i18n.t("viewTabs.conflict")
          : translateApiError(this.host.i18n, res.messageKey);
      if (res.status === 409) await this.reloadViewTabs(true);
      else this.render();
      return;
    }
    if (this.activeCustomViewTabId === tab.id) {
      this.activeCustomViewTabId = null;
      this.activeView = "list";
      this.syncUrlState();
    }
    await this.reloadViewTabs(true);
  }

  private async reloadViewTabs(force = false): Promise<boolean | undefined> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId) return;
    if (!force && this.viewTabsLoadedFor === projectId) return;
    const token = this.guard.begin("viewTabsLoad", "project");
    this.viewTabsLoading = true;
    const res = await listProjectViewTabs(projectId);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.viewTabsLoading = false;
    let shouldReloadProject = false;
    if (res.ok) {
      this.viewTabsLoadedFor = projectId;
      this.retryTabs = false;
      this.tabSettings = res.data.settings;
      this.viewTabs = sortViewTabs(res.data.tabs);
      this.viewTabsError = "";
      if (this.activeCustomViewTabId) {
        const activeTab = this.viewTabs.find(
          (tab) => tab.id === this.activeCustomViewTabId,
        );
        if (!activeTab) {
          const wasFilteredBoard =
            this.activeView === "board" && hasActiveTaskFilters(this.taskFilters);
          this.activeCustomViewTabId = null;
          this.syncUrlState();
          if (wasFilteredBoard) {
            shouldReloadProject = true;
          }
        } else {
          const nextFilters = viewTabFiltersToTaskFilters(activeTab.filters);
          this.activeViewLayout = this.resolveTabLayout(activeTab);
          if (
            this.activeView !== activeTab.viewKind ||
            !sameTaskFilters(this.taskFilters, nextFilters)
          ) {
            this.activeView = activeTab.viewKind;
            this.taskFilters = nextFilters;
            this.syncUrlState();
            void this.ensureActiveView();
            shouldReloadProject = true;
          }
        }
      }
      if (this.applyPendingProjectDefault(projectId)) shouldReloadProject = true;
    } else {
      this.retryTabs = true;
      this.viewTabsError = this.host.i18n.t("viewTabs.loadError");
    }
    this.render();
    if (shouldReloadProject) {
      void this.loadProjectData(projectId);
    }
    return res.ok;
  }

  private async handleCreateProject(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.creatingProject) return;
    const reusableProjectId =
      this.pendingDevWorkspaceId === workspaceId
        ? this.pendingDevProjectId
        : null;
    const name = this.newProjectName.trim();
    if (!reusableProjectId && !name) {
      this.newProjectError = this.host.i18n.t("error.validation");
      this.refreshSidebar();
      return;
    }

    let normalizedPrefix: string | null = null;
    if (this.newProjectEnableDev || reusableProjectId !== null) {
      normalizedPrefix = normalizeDevPrefix(this.newProjectPrefix);
      if (!normalizedPrefix) {
        this.newProjectError = this.host.i18n.t("error.invalidDevPrefix");
        this.refreshSidebar();
        return;
      }
    }

    const token = this.guard.begin("createProject", "workspaceAuthority");
    this.creatingProject = true;
    this.newProjectError = "";
    this.refreshSidebar();

    let targetProjectId = reusableProjectId;
    if (!targetProjectId) {
      if (this.newProjectTemplateId) {
        const applyRes = await applyProjectTemplate(
          workspaceId,
          this.newProjectTemplateId,
          {
            name,
            visibility: this.newProjectVisibility,
            ...(this.newProjectBaseDate ? { baseDate: this.newProjectBaseDate } : {}),
          },
        );
        if (
          !this.guard.isCurrent(token) ||
          this.activeWorkspaceId !== workspaceId
        ) {
          return;
        }
        if (!applyRes.ok) {
          this.creatingProject = false;
          this.newProjectError = translateApiError(
            this.host.i18n,
            applyRes.messageKey,
          );
          this.refreshSidebar();
          return;
        }
        targetProjectId = applyRes.data.project.id;
      } else {
        const createRes = await createProject(workspaceId, {
          name,
          visibility: this.newProjectVisibility,
          kind: "general",
          locale: this.host.i18n.getLocale(),
        });
        if (
          !this.guard.isCurrent(token) ||
          this.activeWorkspaceId !== workspaceId
        ) {
          return;
        }
        if (!createRes.ok) {
          this.creatingProject = false;
          this.newProjectError = translateApiError(
            this.host.i18n,
            createRes.messageKey,
          );
          this.refreshSidebar();
          return;
        }
        targetProjectId = createRes.data.project.id;
      }
    }

    if (normalizedPrefix) {
      const enableRes = await enableDevProject(targetProjectId, {
        prefix: normalizedPrefix,
      });
      if (
        !this.guard.isCurrent(token) ||
        this.activeWorkspaceId !== workspaceId
      ) {
        return;
      }
      if (!enableRes.ok) {
        this.creatingProject = false;
        this.pendingDevProjectId = targetProjectId;
        this.pendingDevWorkspaceId = workspaceId;
        const canSwitch =
          targetProjectId === this.activeProjectId ||
          !this.taskPane?.hasUnsavedChanges();
        if (canSwitch && targetProjectId !== this.activeProjectId) {
          this.cancelPendingProjectMutations();
          this.clearProjectViewTabs();
          this.disposeTaskPane();
          this.activeTaskId = null;
          this.activeCustomViewTabId = null;
          this.tasks = [];
          this.placements = [];
          this.activeDevSettings = null;
          this.taskLoadError = "";
          this.resetDevSettingsDrafts();
        }
        if (canSwitch) {
          this.activeProjectId = targetProjectId;
        }
        this.newProjectError = translateApiError(
          this.host.i18n,
          enableRes.messageKey,
        );
        this.syncUrlState();
        await this.loadWorkspaceData(workspaceId);
        return;
      }
    }

    this.creatingProject = false;
    this.resetNewProjectDraft();
    const canSwitch =
      targetProjectId === this.activeProjectId ||
      !this.taskPane?.hasUnsavedChanges();
    if (canSwitch) {
      this.host.querySelector<HTMLDialogElement>("[data-mobile-drawer][open]")?.close();
      this.cancelPendingProjectMutations();
      this.clearProjectViewTabs();
      if (targetProjectId !== this.activeProjectId) {
        this.disposeTaskPane();
        this.activeTaskId = null;
      }
      this.activeProjectId = targetProjectId;
      this.activeView = "list";
      this.activeCustomViewTabId = null;
      this.allowDefaultViewTab = true;
      this.defaultAppliedForProject = null;
      this.tasks = [];
      this.placements = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.highlightedTaskId = null;
    }
    this.syncUrlState(canSwitch);
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleCreateTask(
    title: string,
    statusId?: StatusId | null,
    sectionId?: SectionId | null,
    taskKind?: import("@prood/domain").TaskKind,
    customFields?: Record<string, import("@prood/domain").CustomFieldValue>,
  ): Promise<boolean> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.creatingTask) return false;
    const isListDraftCreate = this.activeView === "list";
    const token = this.guard.begin("createTask", "authority");
    this.creatingTask = true;
    if (isListDraftCreate) {
      this.taskTitleDraft = title;
      if (taskKind !== undefined) {
        this.taskKindDraft = taskKind;
      }
    }
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    this.render();

    const res = await createTask(projectId, {
      title: title.trim(),
      ...(statusId !== undefined ? { statusId } : {}),
      ...(sectionId !== undefined ? { sectionId } : {}),
      ...(taskKind !== undefined ? { taskKind } : {}),
      ...(customFields && Object.keys(customFields).length > 0
        ? { customFields }
        : {}),
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return false;
    }
    this.creatingTask = false;
    if (!res.ok) {
      this.taskCreateError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return false;
    }

    if (isListDraftCreate && this.taskTitleDraft === title) {
      this.taskTitleDraft = "";
      this.taskKindDraft = "task";
    }
    this.taskCreateNotice = this.host.i18n.t("task.created");
    this.highlightedTaskId = res.data.task.id;
    await this.loadProjectData(projectId);
    return true;
  }

  private async handleSaveWorkspaceSettings(
    devProjectsEnabled: boolean,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (
      !workspaceId ||
      !this.workspaceSettings ||
      this.savingWorkspaceSettings
    ) {
      return;
    }
    const token = this.guard.begin(
      "workspaceSettingsSave",
      "workspaceAuthority",
    );
    this.savingWorkspaceSettings = true;
    this.wsDevEnabledDraft = devProjectsEnabled;
    this.clearFeedback();
    this.render();

    const res = await updateWorkspaceSettings(workspaceId, {
      devProjectsEnabled,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingWorkspaceSettings = false;
    if (!res.ok) {
      this.workspaceSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }

    this.guard.bumpOp("workspaceData");
    this.loadingWorkspace = false;
    this.workspaceSettings = res.data.settings;
    this.wsDevEnabledDraft = null;
    this.workspaceSettingsNotice = this.host.i18n.t("settings.saved");
    if (this.activeProjectId) await this.loadProjectData(this.activeProjectId);
    else this.render();
  }

  private async submitProjectDevSettings(
    mode: "enable" | "update",
    prefix: string,
    startStatusId: StatusId | null,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.savingProjectSettings) return;
    const token = this.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res =
      mode === "enable"
        ? await enableDevProject(projectId, { prefix, startStatusId })
        : await updateDevProjectSettings(projectId, { prefix, startStatusId });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }

    this.guard.bumpOp("projectData");
    this.devPrefixDirty = false;
    this.devStartStatusDirty = false;
    this.projectSettingsNotice =
      mode === "enable" && "keyedCount" in res.data
        ? this.host.i18n.t("settings.enabledSummary", {
            count: res.data.keyedCount,
          })
        : this.host.i18n.t("settings.saved");
    await this.loadWorkspaceData(workspaceId);
  }

  private openQuickCreate(kind: QuickKind, dueOn?: string, origin?: "home" | "my-tasks" | "inbox" | "calendar", source?: InboxItemDto): void {
    const workspaceId = this.activeWorkspaceId;
    const userId = this.activeUserId;
    if (!workspaceId || !userId || this.isSpecialRoute()) return;
    const role = this.host.sessionProfile?.memberships.find(m => m.workspaceId === workspaceId)?.role;
    const myTasks = this.activeView === "my-tasks" && kind === "task"
      ? this.wbMod?.myTaskCreationContext() : undefined;
    const initialDue = dueOn ?? (myTasks?.due === "today" ? myTasks.asOfDate : undefined);
    const sourceUrl = new URL("/", location.origin);
    if (source) {
      sourceUrl.searchParams.set("workspace", workspaceId);
      if (source.taskId && source.projectId) {
        sourceUrl.searchParams.set("project", source.projectId);
        sourceUrl.searchParams.set("view", "list");
        sourceUrl.searchParams.set("task", source.taskId);
      } else {
        sourceUrl.searchParams.set("view", "inbox");
        if (source.archivedAt) sourceUrl.searchParams.set("inboxFilter", "archived");
        sourceUrl.hash = "notice-" + source.id;
      }
    }
    this.quickCreate.open({
      host: this.host, i18n: this.host.i18n, workspaceId, userId, kind,
      projects: this.sidebarProjects(),
      workspaceWrite: role === "admin" || role === "member",
      activeProjectId: source?.projectId ?? this.activeProjectId,
      assignToMe: !!source || this.activeView === "my-tasks" || origin === "inbox" || (!!dueOn && origin !== "calendar"),
      ...(source && { sourceHref: sourceUrl.href, noticeId: source.id }),
      ...(origin && { origin }),
      ...(initialDue && { dueOn: initialDue }),
      ...(myTasks && { myTasks }),
      onReveal: id => {
        if (this.activeWorkspaceId !== workspaceId || this.activeUserId !== userId) return;
        if (this.activeView !== "my-tasks") return void this.openTaskPane(id as TaskPublicId);
        this.personalViews.myTasks = { ...this.personalViews.myTasks, due: "", completion: "all" };
        this.syncUrlState();
        this.render();
        const row = this.host.querySelector<HTMLElement>(`[data-workbench-task="${id}"]`);
        if (row) row.focus();
        else this.wbMod?.refreshWorkbenchView();
      },
      onCreated: projectId => {
        if (kind !== "task") return;
        if (isWorkbenchView(this.activeView)) this.wbMod?.refreshWorkbenchView();
        if (projectId && projectId === this.activeProjectId && this.needsProjectTasks()) {
          void this.loadProjectData(projectId);
        }
      },
      onOpen: (projectId, id) => {
        if (this.activeWorkspaceId !== workspaceId || this.activeUserId !== userId) return;
        if (kind === "note") void this.selectSearchNote({ projectId, id: id as NoteId });
        else if (projectId) void this.handleOpenNavigationItem({
          projectId, targetType: "task", targetId: id as TaskPublicId,
        });
      },
    });
  }

  private sidebarProjects(): ProjectDto[] {
    return this.sidebarOrders.ordered("projects", this.projects, p => p.id);
  }

  private sidebarFavorites(): UserFavoriteItemDto[] {
    const projects = this.favorites.filter(f => f.targetType === "project");
    return this.sidebarOrders.ordered("favorites", projects, f => f.projectId)
      .concat(this.favorites.filter(f => f.targetType === "task"));
  }

  private favoriteProjectIds(): ProjectId[] {
    return this.sidebarFavorites().filter(f => f.targetType === "project").map(f => f.projectId);
  }

  private moveProject(move: MoveSidebarProjectRequest): void {
    const workspaceId = this.activeWorkspaceId;
    const orders = this.sidebarOrders;
    if (!workspaceId) return;
    void orders.move(move, async request => {
      if (this.sidebarOrders !== orders) return null;
      const response = await moveSidebarProject(workspaceId, request);
      return response.ok ? response.data.projectIds : null;
    }, saved => {
      if (this.sidebarOrders !== orders) return;
      this.refreshSidebar();
      this.host.querySelector<HTMLElement>("[data-order-scope] .prood-project-btn:focus")
        ?.scrollIntoView({ block: "nearest" });
      if (saved) {
        const region = this.host.querySelector("[data-live-region]");
        if (region) region.textContent = this.host.i18n.t("sidebar.orderSaved");
      }
      if (this.activeView === "home") this.wbMod?.updateHomeProjects(this.sidebarProjects(), this.favoriteProjectIds());
    });
  }

  private showNewProjectDialog(root: HTMLElement): void {
    if (!this.newProjectOpen) return;
    const dialog = root.querySelector<HTMLDialogElement>("[data-new-project-dialog]");
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
      dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
    }
  }

  // Sidebar changes do not change the workspace content. Preserve
  // the mounted list (including open editors) and the workspace selector.
  private refreshSidebar(): void {
    const current = this.host.ensureMountNodes()?.querySelector<HTMLElement>(".prood-sidebar");
    if (!current || !this.sidebarMod) return;
    const role = this.host.sessionProfile?.memberships.find(
      m => m.workspaceId === this.activeWorkspaceId,
    )?.role ?? null;
    const savedFocus = this.realtimeBridge.captureFocusState(current);
    const drawerOpen = current.querySelector("[data-mobile-drawer][open]");
    const scroll = current.querySelector(".prood-sidebar-body")?.scrollTop ?? 0;
    const next = this.renderSidebar(role, current.querySelector<HTMLElement>("[data-workspace-select]"));
    current.replaceWith(next);
    if (drawerOpen) next.querySelector<HTMLButtonElement>("[data-mobile-menu]")?.click();
    const body = next.querySelector(".prood-sidebar-body");
    if (body) body.scrollTop = scroll;
    this.showNewProjectDialog(next);
    this.realtimeBridge.restoreFocusState(next, savedFocus);
  }

  private async refreshUserNavigation(workspaceId: WorkspaceId): Promise<void> {
    const token = this.guard.capture("workspaceData", "workspace");
    const orderRevision = this.sidebarOrders.revision;
    const favRes = await listUserFavorites(workspaceId);
    if (
      this.guard.isCurrent(token) && this.activeWorkspaceId === workspaceId &&
      favRes.ok && Array.isArray(favRes.data?.favorites)
    ) {
      this.favorites = favRes.data.favorites;
      this.sidebarOrders.load("favorites", [], orderRevision);
      if (this.activeView === "home") this.wbMod?.updateHomeProjects(this.sidebarProjects(), this.favoriteProjectIds());
      this.projectHeader.syncFavorite(this.favorites);
      this.refreshSidebar();
    }
  }

  private async refreshArchivedProjects(workspaceId: WorkspaceId): Promise<void> {
    const token = this.guard.capture("workspaceData", "workspace");
    const res = await listProjects(workspaceId, { includeArchived: true });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    if (res.ok && Array.isArray(res.data?.projects)) {
      this.archivedProjects = res.data.projects.filter(
        (proj) => proj.archivedAt != null,
      );
      this.render();
    }
  }

  private async handleToggleFavorite(
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
    currentlyFavorited: boolean,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId) return;
    const inflightKey = `${targetType}:${targetId}`;
    if (this.togglingFavorites.has(inflightKey)) return;
    this.togglingFavorites.add(inflightKey);
    const token = this.guard.capture("workspaceData", "workspace");
    try {
      const res = currentlyFavorited
        ? await removeUserFavorite(workspaceId, targetType, targetId)
        : await addUserFavorite(workspaceId, { targetType, targetId });
      if (
        !this.guard.isCurrent(token) ||
        this.activeWorkspaceId !== workspaceId ||
        !res.ok
      ) {
        return;
      }
      await this.refreshUserNavigation(workspaceId);
    } finally {
      this.togglingFavorites.delete(inflightKey);
    }
  }

  private async handleOpenNavigationItem(
    item: Pick<UserFavoriteItemDto, "targetType" | "targetId" | "projectId">,
  ): Promise<void> {
    if (this.deferMyTaskLeave(() => void this.handleOpenNavigationItem(item))) return;
    if (this.taskPane?.hasUnsavedChanges()) {
      this.liveNotice = this.host.i18n.t("taskPane.unsavedBlocked");
      this.render();
      return;
    }
    if (item.targetType === "project") {
      await this.selectProject(item.projectId, true);
      return;
    }
    const startWorkspaceId = this.activeWorkspaceId;
    const selectPromise = this.selectProject(item.projectId, true, true);
    const navToken = this.guard.capture("routeNavigation", "project");
    const taskPaneSeqBefore = this.guard.getOpSeq("taskPane");
    await selectPromise;
    if (
      !this.host.isConnected ||
      this.activeWorkspaceId !== startWorkspaceId ||
      this.activeProjectId !== item.projectId ||
      !this.guard.isCurrent(navToken) ||
      this.guard.getOpSeq("taskPane") !== taskPaneSeqBefore
    ) {
      return;
    }
    await this.openTaskPane(item.targetId as TaskPublicId);
  }

  private async handleToggleArchivedProjects(): Promise<void> {
    this.showArchivedProjects = !this.showArchivedProjects;
    this.restoreProjectError = "";
    this.render();
    if (this.showArchivedProjects && this.activeWorkspaceId) {
      await this.refreshArchivedProjects(this.activeWorkspaceId);
    }
  }

  private async submitProjectGeneralUpdate(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    if (!workspaceId || !project || this.savingProjectSettings) return;
    const token = this.guard.begin("projectSettingsSave", "authority");
    const sourceDraft: {
      name: string;
      description: string;
      color: ProjectColor | "";
      icon: string;
      visibility: ProjectVisibility;
      projectStatus: ProjectHealthStatus | "";
    } = this.projEditDirty
      ? this.projEditDraft
      : {
          name: project.name,
          description: project.description,
          color: project.color ?? "",
          icon: project.icon ?? "",
          visibility: project.visibility,
          projectStatus: project.projectStatus ?? "",
        };
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res = await updateProject(project.id, {
      name: sourceDraft.name.trim(),
      description: sourceDraft.description,
      visibility: sourceDraft.visibility,
      color: sourceDraft.color === "" ? null : sourceDraft.color,
      icon: sourceDraft.icon.trim() === "" ? null : sourceDraft.icon.trim(),
      projectStatus:
        sourceDraft.projectStatus === "" ? null : sourceDraft.projectStatus,
      expectedVersion: project.version,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== project.id
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }
    this.guard.bumpOp("projectData");
    this.projEditDirty = false;
    this.projectSettingsNotice = this.host.i18n.t(
      "settings.projectGeneralSaved",
    );
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleCloneActiveProject(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    if (!workspaceId || !project || this.savingProjectSettings) return;
    const token = this.guard.begin("projectSettingsSave", "workspaceAuthority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res = await cloneProject(project.id, {
      includeSections: true,
      includeViewTabs: true,
      includeTasks: this.cloneIncludeTasks,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }
    this.guard.bumpOp("workspaceData");
    const hasUnsavedTaskDraft = this.taskPane?.hasUnsavedChanges() ?? false;
    if (!hasUnsavedTaskDraft) {
      this.resetProjectScopedState({ preserveView: true });
      this.activeProjectId = res.data.project.id;
    }
    this.projectSettingsNotice = this.host.i18n.t("settings.projectCloned");
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleArchiveActiveProject(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    if (!workspaceId || !project || this.savingProjectSettings) {
      return;
    }
    if (this.taskPane?.hasUnsavedChanges()) {
      const msg = this.host.i18n.t("taskPane.unsavedBlocked");
      this.projectSettingsError = msg;
      this.liveNotice = msg;
      this.render();
      return;
    }
    const token = this.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res = await archiveProject(project.id, {
      expectedVersion: project.version,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }
    this.guard.bumpOp("workspaceData");
    this.resetProjectScopedState({ preserveView: true });
    this.projects = this.projects.filter((p) => p.id !== project.id);
    this.activeProjectId = this.projects[0]?.id ?? null;
    this.projectSettingsNotice = this.host.i18n.t("settings.projectArchived");
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleRestoreProject(projectId: ProjectId): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.savingProjectSettings || this.restoringProject) {
      return;
    }
    const token = this.guard.begin("projectSettingsSave", "workspaceAuthority");
    this.savingProjectSettings = true;
    this.restoringProject = true;
    this.restoreProjectError = "";
    this.clearFeedback();
    this.render();

    const res = await restoreProject(projectId);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      this.restoringProject = false;
      return;
    }
    this.savingProjectSettings = false;
    this.restoringProject = false;
    if (!res.ok) {
      const msg = translateApiError(this.host.i18n, res.messageKey);
      this.projectSettingsError = msg;
      this.restoreProjectError = msg;
      this.render();
      return;
    }
    this.guard.bumpOp("workspaceData");
    const hasUnsavedTaskDraft = this.taskPane?.hasUnsavedChanges() ?? false;
    if (!hasUnsavedTaskDraft) {
      this.resetProjectScopedState({ preserveView: true });
      this.activeProjectId = res.data.project.id;
    }
    this.projectSettingsNotice = this.host.i18n.t("settings.projectRestored");
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleDeleteActiveProject(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    if (!workspaceId || !project || this.savingProjectSettings) {
      return;
    }
    if (this.taskPane?.hasUnsavedChanges()) {
      const msg = this.host.i18n.t("taskPane.unsavedBlocked");
      this.projectSettingsError = msg;
      this.liveNotice = msg;
      this.render();
      return;
    }
    const token = this.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res = await deleteProject(project.id, {
      expectedVersion: project.version,
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        this.host.i18n,
        res.messageKey,
      );
      this.render();
      return;
    }
    this.guard.bumpOp("workspaceData");
    this.resetProjectScopedState({ preserveView: true });
    this.projects = this.projects.filter((p) => p.id !== project.id);
    this.activeProjectId = this.projects[0]?.id ?? null;
    this.projectSettingsNotice = this.host.i18n.t("settings.projectDeleted");
    await this.loadWorkspaceData(workspaceId);
  }

  private async refreshTemplates(
    workspaceId: WorkspaceId,
    projectId: ProjectId | null,
  ): Promise<void> {
    const token = this.guard.begin("templatesLoad", "workspace");
    const [taskRes, projectRes] = await Promise.all([
      listTaskTemplates(workspaceId, projectId ?? undefined),
      listProjectTemplates(workspaceId),
    ]);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId ||
      (projectId !== null && this.activeProjectId !== projectId)
    ) {
      return;
    }
    // The closed composer reads current templates on demand. A background
    // response should never replace unrelated task rows or an open cell editor.
    const composerOpen = this.activeView === "list" &&
      this.host.ensureMountNodes()?.querySelector("[data-create-task-form]");
    if (taskRes.ok && Array.isArray(taskRes.data?.templates)) {
      this.taskTemplates = taskRes.data.templates;
      if (
        this.selectedTaskTemplateId &&
        !this.taskTemplates.some((t) => t.id === this.selectedTaskTemplateId)
      ) {
        this.selectedTaskTemplateId = "";
      }
    }
    if (projectRes.ok && Array.isArray(projectRes.data?.templates)) {
      this.projectTemplates = projectRes.data.templates;
      if (
        this.newProjectTemplateId &&
        !this.projectTemplates.some((t) => t.id === this.newProjectTemplateId)
      ) {
        this.newProjectTemplateId = "";
    this.newProjectBaseDate = "";
      }
    }
    if (this.activeView === "settings" || (composerOpen && taskRes.ok)) {
      this.render();
    } else if (this.newProjectOpen && projectRes.ok) {
      this.refreshSidebar();
    }
  }

  private async handleApplyTaskTemplate(
    templateId: TaskTemplateId,
  ): Promise<void> {
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    const workspaceId = this.activeWorkspaceId;
    if (!project || !workspaceId || this.applyingTaskTemplate) return;
    const token = this.guard.begin("applyTaskTemplate", "authority");
    this.applyingTaskTemplate = true;
    this.clearFeedback();
    this.render();

    const res = await applyTaskTemplate(project.id, templateId, {});
    if (
      !this.guard.isCurrent(token) ||
      this.activeProjectId !== project.id
    ) {
      return;
    }
    this.applyingTaskTemplate = false;
    if (!res.ok) {
      this.taskCreateError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.taskCreateNotice = this.host.i18n.t("tasks.templateApplied");
    this.highlightedTaskId = res.data.task.id;
    await this.loadProjectData(project.id);
  }

  private async handleCreateTaskTemplate(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.savingTemplate) return;
    const name = this.taskTemplateNameDraft.trim();
    const title = this.taskTemplateTitleDraft.trim();
    if (!name || !title) {
      this.templateError = this.host.i18n.t("error.validation");
      this.render();
      return;
    }
    const token = this.guard.begin("templateMutation", "workspaceAuthority");
    this.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    this.clearFeedback();
    this.render();

    const res = await createTaskTemplate(workspaceId, {
      name,
      ...(this.activeProjectId ? { projectId: this.activeProjectId } : {}),
      payload: {
        title,
        description: "",
        taskKind: "task",
        progress: 0,
        statusCategory: null,
        startOffsetDays: null,
        dueOffsetDays: null,
        subtasks: [],
      },
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.templateNotice = this.host.i18n.t("settings.taskTemplateSaved");
    await this.refreshTemplates(workspaceId, this.activeProjectId);
  }

  private async handleDeleteTaskTemplate(
    templateId: TaskTemplateId,
    expectedVersion: number,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.savingTemplate) return;
    const token = this.guard.begin("templateMutation", "workspaceAuthority");
    this.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    this.clearFeedback();
    this.render();

    const res = await deleteTaskTemplate(templateId, expectedVersion);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.guard.bumpOp("templatesLoad");
    this.taskTemplates = this.taskTemplates.filter((t) => t.id !== templateId);
    if (this.selectedTaskTemplateId === templateId) {
      this.selectedTaskTemplateId = "";
    }
    this.templateNotice = this.host.i18n.t("settings.taskTemplateDeleted");
    this.render();
  }

  private async handleCreateProjectTemplateFromActive(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const project = this.projects.find((p) => p.id === this.activeProjectId);
    if (!workspaceId || !project || this.savingTemplate) return;
    const name = this.projectTemplateNameDraft.trim();
    if (!name) {
      this.templateError = this.host.i18n.t("error.validation");
      this.render();
      return;
    }
    const token = this.guard.begin("templateMutation", "workspaceAuthority");
    this.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    this.clearFeedback();
    this.render();

    const changeNote = this.projectTemplateChangeNoteDraft.trim();
    const res = await createProjectTemplate(workspaceId, {
      name,
      visibility: this.projectTemplateVisibilityDraft,
      sourceProjectId: project.id,
      includeTasks: true,
      ...(changeNote ? { changeNote } : {}),
    });
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.projectTemplateNameDraft = "";
    this.projectTemplateVisibilityDraft = "workspace";
    this.projectTemplateChangeNoteDraft = "";
    this.templateNotice = this.host.i18n.t("settings.projectTemplateSaved");
    await this.refreshTemplates(workspaceId, this.activeProjectId);
  }

  private async handleDeleteProjectTemplate(
    templateId: ProjectTemplateId,
    expectedVersion: number,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.savingTemplate) return;
    const token = this.guard.begin("templateMutation", "workspaceAuthority");
    this.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    this.clearFeedback();
    this.render();

    const res = await deleteProjectTemplate(templateId, expectedVersion);
    if (
      !this.guard.isCurrent(token) ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(this.host.i18n, res.messageKey);
      this.render();
      return;
    }
    this.guard.bumpOp("templatesLoad");
    this.projectTemplates = this.projectTemplates.filter(
      (t) => t.id !== templateId,
    );
    if (this.newProjectTemplateId === templateId) {
      this.newProjectTemplateId = "";
    this.newProjectBaseDate = "";
    }
    this.templateNotice = this.host.i18n.t("settings.projectTemplateDeleted");
    this.render();
  }

  private resolveTabLayout(tab: ProjectViewTabDto): ProjectViewLayoutDto {
    const pending = this.pendingLayoutSaves.get(tab.id);
    if (pending) return { ...pending };
    if (this.inFlightLayoutSave?.tabId === tab.id) {
      return { ...this.inFlightLayoutSave.layout };
    }
    return tab.layout ? { ...tab.layout } : {};
  }

  private async handleViewLayoutChange(
    nextLayout: ProjectViewLayoutDto,
    share?: ColumnSave,
  ): Promise<void> {
    this.activeViewLayout = { ...nextLayout };
    this.render();
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    const tabId = this.activeCustomViewTabId;
    if (!workspaceId || !projectId || !tabId) return;
    const pending = this.pendingLayoutSaves.get(tabId);
    const columnSave = share ?? (pending && this.columnSaves.get(pending));
    if (columnSave) this.columnSaves.set(nextLayout, columnSave);
    this.pendingLayoutSaves.set(tabId, nextLayout);
    await this.flushPendingLayoutSaves();
  }

  private async flushPendingLayoutSaves(): Promise<void> {
    if (this.layoutSaveLoopId !== 0) {
      return;
    }
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.pendingLayoutSaves.size === 0) {
      return;
    }
    const myLoopId = (this.nextLayoutSaveLoopId += 1);
    this.layoutSaveLoopId = myLoopId;
    const layoutToken = this.guard.begin("viewLayoutSave", "authority");
    let invalidatedInFlightTabsLoad = false;
    try {
      while (this.pendingLayoutSaves.size > 0) {
        if (
          this.layoutSaveLoopId !== myLoopId ||
          this.activeWorkspaceId !== workspaceId ||
          this.activeProjectId !== projectId ||
          !this.guard.isCurrent(layoutToken)
        ) {
          break;
        }
        const nextTabId =
          this.activeCustomViewTabId &&
          this.pendingLayoutSaves.has(this.activeCustomViewTabId)
            ? this.activeCustomViewTabId
            : (this.pendingLayoutSaves.keys().next().value as
                | ProjectViewTabId
                | undefined);
        if (!nextTabId) break;
        const layoutSnapshot = this.pendingLayoutSaves.get(nextTabId);
        this.pendingLayoutSaves.delete(nextTabId);
        if (!layoutSnapshot) continue;

        const project = this.projects.find((item) => item.id === projectId);
        const tab = this.viewTabs.find((item) => item.id === nextTabId);
        if (!project || !canWriteProject(project) || !tab) continue;

        this.inFlightLayoutSave = {
          tabId: nextTabId,
          layout: { ...layoutSnapshot },
        };
        const share = this.columnSaves.get(layoutSnapshot);
        const res = await updateProjectViewTab(projectId, tab.id, {
          layout: layoutSnapshot,
          expectedVersion: share?.tabVersion ?? tab.version,
        });
        if (
          this.layoutSaveLoopId !== myLoopId ||
          this.activeWorkspaceId !== workspaceId ||
          this.activeProjectId !== projectId ||
          !this.guard.isCurrent(layoutToken)
        ) {
          break;
        }
        if (res.ok) {
          const clearedLoading = this.viewTabsLoading;
          if (clearedLoading) {
            invalidatedInFlightTabsLoad = true;
            this.viewTabsLoading = false;
          }
          this.guard.bumpOp("viewTabsLoad");
          this.viewTabs = sortViewTabs(
            this.viewTabs.map((item) =>
              item.id === res.data.tab.id ? res.data.tab : item,
            ),
          );
          this.inFlightLayoutSave = null;
          share?.saved();
          if (this.viewTabsError !== "" || clearedLoading || share) {
            this.viewTabsError = "";
            this.render();
          }
        } else if (res.status === 409) {
          invalidatedInFlightTabsLoad = false;
          this.inFlightLayoutSave = null;
          this.pendingLayoutSaves.delete(nextTabId);
          await this.reloadViewTabs(true);
          if (
            this.layoutSaveLoopId === myLoopId &&
            this.activeWorkspaceId === workspaceId &&
            this.activeProjectId === projectId &&
            this.guard.isCurrent(layoutToken)
          ) {
            this.viewTabsError = this.host.i18n.t("viewTabs.conflict");
            this.render();
          }
        } else {
          this.inFlightLayoutSave = null;
          this.viewTabsError = translateApiError(
            this.host.i18n,
            res.messageKey,
          );
          if (
            this.activeCustomViewTabId === nextTabId &&
            !this.pendingLayoutSaves.has(nextTabId)
          ) {
            const persisted = this.viewTabs.find(
              (item) => item.id === nextTabId,
            );
            this.activeViewLayout = persisted?.layout
              ? { ...persisted.layout }
              : {};
          }
          this.render();
        }
      }
    } finally {
      if (this.layoutSaveLoopId === myLoopId) {
        this.inFlightLayoutSave = null;
        this.layoutSaveLoopId = 0;
      }
    }
    if (
      invalidatedInFlightTabsLoad &&
      this.activeWorkspaceId === workspaceId &&
      this.activeProjectId === projectId &&
      this.guard.isCurrent(layoutToken)
    ) {
      void this.reloadViewTabs(true);
    }
    if (
      this.layoutSaveLoopId === 0 &&
      this.pendingLayoutSaves.size > 0 &&
      this.activeWorkspaceId &&
      this.activeProjectId
    ) {
      void this.flushPendingLayoutSaves();
    }
  }

  private closeShortcutsDialog(): void {
    if (this.shortcutsDialogEl?.open) {
      this.shortcutsDialogEl.close();
    }
  }

  private openShortcutsDialog(): void {
    if (
      typeof document === "undefined" ||
      this.host.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId
    ) {
      return;
    }
    const t = this.host.i18n.t;
    if (!this.shortcutsDialogEl) {
      const dialog = document.createElement("dialog");
      dialog.className = "prood-shortcuts-dialog";
      dialog.setAttribute("closedby", "any");
      dialog.setAttribute("data-shortcuts-dialog", "true");
      dialog.addEventListener("pointerdown", (event) => {
        this.shortcutsBackdropPointerDown = event.target === dialog;
      });
      dialog.addEventListener("click", (event) => {
        if (this.shortcutsBackdropPointerDown && event.target === dialog) {
          dialog.close();
        }
        this.shortcutsBackdropPointerDown = false;
      });
      this.shortcutsDialogEl = dialog;
      this.host.appendChild(dialog);
    }
    const dialog = this.shortcutsDialogEl;
    if (dialog.parentNode !== this.host) {
      this.host.appendChild(dialog);
    }
    dialog.setAttribute("aria-label", t("shortcuts.title"));
    const rows: Array<[string, MessageKey]> = [
      ["/ / ⌘K", "shortcuts.search"],
      ["L", "shortcuts.list"],
      ["B", "shortcuts.board"],
      ["D", "shortcuts.dashboard"],
      ["J / K", "shortcuts.moveSelection"],
      ["Space / Tab + Enter", "shortcuts.openTask"],
      ["Enter / Shift + Enter", "shortcuts.insertRow"],
      ["Tab + S", "taskPane.addSubtask"],
      ["Tab + N", "sections.add"],
      ["Shift + ↑ / ↓", "shortcuts.selectRows"],
      ["⌘ / Ctrl + Enter", "bulk.complete"],
      ["Esc", "shortcuts.closePane"],
      ["?", "shortcuts.help"],
    ];
    dialog.replaceChildren(
      el(
        "header",
        { cls: "prood-shortcuts-head" },
        el("h2", { cls: "prood-view-subtitle", text: t("shortcuts.title") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-shortcuts-close": true },
          text: t("shortcuts.close"),
          on: { click: () => dialog.close() },
        }),
      ),
      el(
        "dl",
        { cls: "prood-shortcuts-list" },
        ...rows.flatMap(([kbd, labelKey]) => [
          el("dt", {}, el("kbd", { cls: "prood-kbd", text: kbd })),
          el("dd", { text: t(labelKey) }),
        ]),
      ),
    );
    dialog.returnValue = "";
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
  }

  private invalidateSectionCache(projectId?: ProjectId): void {
    if (projectId) {
      this.sectionCache.delete(projectId);
      this.sectionLoadGen.set(
        projectId,
        (this.sectionLoadGen.get(projectId) ?? 0) + 1,
      );
      return;
    }
    this.sectionCache.clear();
    this.globalSectionEpoch += 1;
    this.sectionLoadGen.clear();
  }

  private beginSectionLoad(projectId: ProjectId): {
    epoch: number;
    gen: number;
  } {
    const gen = (this.sectionLoadGen.get(projectId) ?? 0) + 1;
    this.sectionLoadGen.set(projectId, gen);
    return { epoch: this.globalSectionEpoch, gen };
  }

  private isCurrentSectionLoad(
    projectId: ProjectId,
    token: { epoch: number; gen: number },
  ): boolean {
    return (
      this.globalSectionEpoch === token.epoch &&
      this.sectionLoadGen.get(projectId) === token.gen
    );
  }

  private sortProjectSections(
    sections: readonly ProjectSectionDto[],
  ): ProjectSectionDto[] {
    return [...sections].sort((a, b) =>
      a.sortOrder !== b.sortOrder
        ? a.sortOrder < b.sortOrder
          ? -1
          : 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
    );
  }

  private routeKind(): "consent" | "invite" | "" {
    return getSpecialRouteKind();
  }

  private isSpecialRoute(): boolean {
    return this.routeKind() !== "";
  }
}
