import type {
  MeResponse,
  ProjectDevSettingsResponse,
  ProjectDto,
  RealtimeChangeEventDto,
  TaskDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import type {
  LocaleCode,
  ProjectId,
  ProjectVisibility,
  StatusId,
  TaskPublicId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import { normalizeDevPrefix } from "@prood/domain/dev-projects";
import { isValidEntityId } from "@prood/domain/id";
import { isValidIsoDate } from "@prood/domain/iso-date";
import {
  createProject,
  createTask,
  enableDevProject,
  getProjectDevSettings,
  getWorkspaceSettings,
  listProjects,
  listProjectTasks,
  updateDevProjectSettings,
  updateWorkspaceSettings,
  type TaskFilterState,
} from "./api.js";
import type { AuditViewerController } from "./audit-viewer.js";
import type { renderDashboardView } from "./dashboard-view.js";
import type { renderKnowledgeView } from "./knowledge-view.js";
import { alertBanner, el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import {
  createShellI18n,
  resolveDocumentLocale,
  type ShellI18nInstance,
} from "./i18n/shell-i18n.js";
import { isEditableTarget, isImeComposing } from "./ime.js";
import { extractSignedOAuthQuery } from "./oauth-utils.js";
import type { RealtimeController } from "./realtime.js";
import type { SearchPaletteController } from "./search-dialog.js";
import type { renderSettingsPanel } from "./settings-panel.js";
import type { renderBoardView } from "./task-board.js";
import type { renderTaskListView } from "./task-list.js";
import type { TaskPaneController } from "./task-pane.js";
import type { renderTimelineView } from "./timeline-view.js";
import { applyStoredTheme, getTheme, toggleTheme } from "./theme.js";

const BaseElement =
  typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

export type ShellAuthState = "loading" | "authenticated" | "unauthenticated";
const SHELL_VIEWS = [
  "home",
  "my-tasks",
  "inbox",
  "trash",
  "list",
  "board",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "settings",
  "audit",
] as const;
export type ShellView = (typeof SHELL_VIEWS)[number];
const isWorkbenchView = (
  v: ShellView,
): v is "home" | "my-tasks" | "inbox" | "trash" =>
  v === "home" || v === "my-tasks" || v === "inbox" || v === "trash";
const isScheduleView = (v: ShellView): v is "timeline" | "calendar" =>
  v === "timeline" || v === "calendar";
const isTaskPaneView = (v: ShellView): boolean =>
  v === "list" ||
  v === "board" ||
  v === "home" ||
  v === "my-tasks" ||
  v === "inbox" ||
  isScheduleView(v);
const isFilterView = (v: ShellView): boolean =>
  v === "list" || isScheduleView(v);

function loadingEl(t: I18nInstance["t"]): HTMLElement {
  return el("p", { cls: "prood-count", text: t("auth.loading") });
}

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

/** Shell-safe API error translation using the eager shell catalog. */
function translateApiError(i18n: I18nInstance, messageKey: string): string {
  const translated = i18n.t(messageKey as MessageKey);
  return translated === messageKey ? i18n.t("error.generic") : translated;
}

const DEFAULT_TASK_FILTERS: TaskFilterState = {
  status: "",
  assignee: "",
  dueBucket: "",
  completion: "all",
  includeSubtasks: true,
  asOfDate: "",
};

const DUE_BUCKETS = new Set(["overdue", "today", "next_7_days", "later", "none"]);

/**
 * Parses list filters from the URL, rejecting malformed identifiers so a
 * hand-edited URL can never send an invalid `15a` filter to the server.
 */
function parseTaskFilters(params: URLSearchParams): TaskFilterState {
  const status = params.get("status") ?? "";
  const assignee = params.get("assignee") ?? "";
  const dueBucket = params.get("dueBucket") ?? "";
  const completion = params.get("completion") ?? "";
  const asOfDate = params.get("asOfDate") ?? "";
  return {
    status:
      status === "none" || isValidEntityId("sts", status) ? status : "",
    assignee:
      assignee === "me" ||
      assignee === "unassigned" ||
      isValidEntityId("usr", assignee)
        ? assignee
        : "",
    dueBucket: DUE_BUCKETS.has(dueBucket) ? dueBucket : "",
    completion:
      completion === "incomplete" || completion === "completed"
        ? completion
        : "all",
    includeSubtasks: params.get("includeSubtasks") !== "false",
    asOfDate: isValidIsoDate(asOfDate) ? asOfDate : "",
  };
}

function hasActiveTaskFilters(filters: TaskFilterState): boolean {
  return (
    filters.status !== "" ||
    filters.assignee !== "" ||
    filters.dueBucket !== "" ||
    filters.completion !== "all" ||
    !filters.includeSubtasks ||
    filters.asOfDate !== ""
  );
}

function parseRouteState(): {
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  view: ShellView;
  taskId: TaskPublicId | null;
  filters: TaskFilterState;
} {
  if (typeof window === "undefined") {
    return {
      workspaceId: null,
      projectId: null,
      view: "list",
      taskId: null,
      filters: { ...DEFAULT_TASK_FILTERS },
    };
  }
  const params = new URLSearchParams(window.location.search);
  const taskId = params.get("task") ?? "";
  const rawView = params.get("view");
  return {
    workspaceId: (params.get("workspace") as WorkspaceId | null) || null,
    projectId: (params.get("project") as ProjectId | null) || null,
    view: SHELL_VIEWS.includes(rawView as ShellView)
      ? (rawView as ShellView)
      : "list",
    taskId: isValidEntityId("tsk", taskId) ? (taskId as TaskPublicId) : null,
    filters: parseTaskFilters(params),
  };
}

export class ProodShellElement extends BaseElement {
  private i18n: I18nInstance;
  private shellI18n: ShellI18nInstance | null = null;
  private sessionProfile: MeResponse | null = null;
  private authState: ShellAuthState = "loading";
  private signingOut = false;
  private signOutError = "";
  private consentError = "";
  private consentSubmitting = false;
  private consentClientName: string | null = null;
  private consentClientFetchedFor: string | null = null;
  private sessionRequestSeq = 0;
  private workspaceDataSeq = 0;
  private projectDataSeq = 0;
  private createProjectSeq = 0;
  private createTaskSeq = 0;
  private workspaceSettingsSaveSeq = 0;
  private projectSettingsSaveSeq = 0;
  private pendingDevProjectId: ProjectId | null = null;
  private pendingDevWorkspaceId: WorkspaceId | null = null;
  private listenersController: AbortController | null = null;

  private activeWorkspaceId: WorkspaceId | null = null;
  private activeProjectId: ProjectId | null = null;
  private activeView: ShellView = "list";
  private activeTaskId: TaskPublicId | null = null;
  private taskFilters: TaskFilterState = { ...DEFAULT_TASK_FILTERS };
  private projects: ProjectDto[] = [];
  private workspaceSettings: WorkspaceSettingsDto | null = null;
  private tasks: TaskDto[] = [];
  private activeDevSettings: ProjectDevSettingsResponse | null = null;
  private loadingWorkspace = false;
  private workspaceLoadError = "";
  private taskLoadError = "";

  private newProjectOpen = false;
  private newProjectName = "";
  private newProjectVisibility: ProjectVisibility = "workspace";
  private newProjectEnableDev = false;
  private newProjectPrefix = "";
  private creatingProject = false;
  private newProjectError = "";

  private taskTitleDraft = "";
  private taskStatusDraft: StatusId | "" = "";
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

  private shellRoot: HTMLDivElement | null = null;
  private searchPalette: SearchPaletteController | null = null;
  private searchPalettePromise: Promise<SearchPaletteController | null> | null = null;
  private renderSettingsFn: typeof renderSettingsPanel | null = null;
  private auditViewer: AuditViewerController | null = null;
  private renderTaskListFn: typeof renderTaskListView | null = null;
  private renderBoardFn: typeof renderBoardView | null = null;
  private renderDashboardFn: typeof renderDashboardView | null = null;
  private renderKnowledgeFn: typeof renderKnowledgeView | null = null;
  private renderTimelineFn: typeof renderTimelineView | null = null;
  private wbMod: typeof import("./workbench-view.js") | null = null;
  private taskPane: TaskPaneController | null = null;
  private taskPaneTaskId: TaskPublicId | null = null;
  private taskPaneSeq = 0;
  private loginFormMod: typeof import("./login-form.js") | null = null;
  private loginFormEl: import("./login-form.js").ProodLoginFormElement | null = null;
  private consentViewMod: typeof import("./consent-view.js") | null = null;
  private sidebarMod: typeof import("./project-sidebar.js") | null = null;
  private emptyViewMod: typeof import("./empty-workspace-view.js") | null = null;
  private readonly lazyLoads = new Map<string, Promise<void>>();
  private viewsCatalogReady = false;
  private viewsCatalogPromise: Promise<void> | null = null;
  private clipboardReady = false;
  private clipboardLoadPromise: Promise<void> | null = null;
  private realtime: RealtimeController | null = null;
  private rtMod: typeof import("./realtime.js") | null = null;
  private realtimeLoadPromise: Promise<void> | null = null;
  private pendingRtEvents: RealtimeChangeEventDto[] | null = null;
  private liveNotice = "";

  constructor() {
    super();
    const shellI18n = createShellI18n({ locale: resolveDocumentLocale() });
    this.shellI18n = shellI18n;
    this.i18n = shellI18n;
  }

  connectedCallback(): void {
    this.listenersController?.abort();
    const controller = new AbortController();
    this.listenersController = controller;

    applyStoredTheme();
    this.syncDocumentLocale();

    this.addEventListener(
      "prood-authenticated",
      () => void this.refreshSession(),
      { signal: controller.signal },
    );

    if (typeof window !== "undefined") {
      window.addEventListener(
        "pageshow",
        (event) => {
          if ((event as PageTransitionEvent).persisted) void this.refreshSession();
        },
        { signal: controller.signal },
      );
      window.addEventListener(
        "popstate",
        () => this.applyRouteFromLocation(),
        { signal: controller.signal },
      );
      window.addEventListener(
        "keydown",
        (event) => {
          if (isImeComposing(event as KeyboardEvent)) return;
          if (
            this.authState !== "authenticated" ||
            this.isSpecialRoute() ||
            !this.activeWorkspaceId
          ) {
            return;
          }
          const keydown = event as KeyboardEvent;
          const key = keydown.key;
          const isPlainShortcut =
            !keydown.metaKey && !keydown.ctrlKey && !keydown.altKey;
          if (
            (keydown.metaKey || keydown.ctrlKey) &&
            !keydown.altKey &&
            key.toLowerCase() === "k"
          ) {
            event.preventDefault();
            void this.openSearch();
            return;
          }
          if (
            isPlainShortcut &&
            key === "Escape" &&
            !keydown.defaultPrevented &&
            !(keydown.target as Element | null)?.closest?.("dialog, [role='dialog']") &&
            this.taskPane &&
            !this.taskPane.element.hidden
          ) {
            event.preventDefault();
            this.closeTaskPane();
            return;
          }
          if (isEditableTarget(keydown.target)) return;
          if (!isPlainShortcut) return;
          const lower = key.toLowerCase();
          if (key === "/") {
            event.preventDefault();
            void this.openSearch();
          } else if (lower === "b") {
            event.preventDefault();
            this.switchView("board");
          } else if (lower === "l") {
            event.preventDefault();
            this.switchView("list");
          } else if (lower === "d") {
            event.preventDefault();
            this.switchView("dashboard");
          } else if (lower === "j" || lower === "k") {
            event.preventDefault();
            this.moveTaskSelection(lower === "j" ? 1 : -1);
          } else if (
            key === "Enter" &&
            !keydown.defaultPrevented &&
            this.activeTaskId &&
            !this.taskPane &&
            this.getNavigableTasks().some((task) => task.id === this.activeTaskId) &&
            !(keydown.target as Element | null)?.closest?.(
              'button, a, summary, [role="button"], [role="link"], [data-task-row], [data-board-card]',
            )
          ) {
            event.preventDefault();
            void this.openTaskPane(this.activeTaskId);
          }
        },
        { signal: controller.signal },
      );
    }

    this.render();
    void this.refreshSession();
    if (this.shellI18n) {
      void this.shellI18n.ready().then(() => this.render());
    }
  }

  disconnectedCallback(): void {
    this.listenersController?.abort();
    this.listenersController = null;
    this.realtime?.close();
    this.disposeTaskPane();
    this.searchPalette?.destroy();
    this.searchPalette = null;
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.loginFormEl = null;
    this.shellRoot = null;
  }

  private syncDocumentLocale(): void {
    if (typeof document !== "undefined") {
      document.documentElement.lang = this.i18n.getLocale();
    }
  }

  setI18n(i18n: I18nInstance): void {
    this.i18n = i18n;
    const candidate = i18n as Partial<ShellI18nInstance>;
    this.shellI18n =
      typeof candidate.registerCatalog === "function" &&
      typeof candidate.loadLocale === "function"
        ? (i18n as ShellI18nInstance)
        : null;
    this.syncDocumentLocale();
    this.searchPalette?.syncLabels();
    this.render();
  }

  /**
   * Switches locale, loading the Japanese catalog on demand when the shell is
   * using its lightweight translator.
   */
  async setLocale(locale: LocaleCode): Promise<void> {
    this.i18n.setLocale(locale);
    if (this.shellI18n) {
      await this.shellI18n.loadLocale(locale);
    }
    this.syncDocumentLocale();
    this.searchPalette?.syncLabels();
    this.render();
  }

  getAuthState(): ShellAuthState {
    return this.authState;
  }
  getSignOutError(): string {
    return this.signOutError;
  }
  getConsentError(): string {
    return this.consentError;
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

  async openSearch(): Promise<void> {
    if (
      this.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId
    ) {
      return;
    }
    this.ensureMountNodes();
    const palette = await this.ensureSearchPalette();
    palette?.open();
  }

  private syncRealtime(): void {
    const wsId =
      this.authState === "authenticated" && !this.isSpecialRoute()
        ? this.activeWorkspaceId
        : null;
    if (!wsId) {
      this.realtime?.close();
      return;
    }
    if (this.realtime) {
      this.realtime.connect(wsId);
      return;
    }
    if (!this.realtimeLoadPromise && typeof EventSource === "function") {
      this.realtimeLoadPromise = import("./realtime.js")
        .then((mod) => {
          this.rtMod = mod;
          this.realtime = mod.createShellRealtimeController({
            getActiveWorkspaceId: () => this.activeWorkspaceId,
            getActiveProjectId: () => this.activeProjectId,
            getTasks: () => this.tasks,
            setTasks: (tasks, highlightedTaskId, liveNotice) => {
              this.tasks = tasks;
              if (highlightedTaskId !== undefined) {
                this.highlightedTaskId = highlightedTaskId;
              }
              if (liveNotice !== undefined) {
                this.liveNotice = liveNotice;
              }
              this.render();
            },
            pushPendingEvent: (ev) => {
              this.pendingRtEvents?.push(ev);
            },
            reloadWorkspace: (id) => void this.loadWorkspaceData(id, true),
            reloadProject: (id) => void this.loadProjectData(id),
            refreshSession: () => void this.refreshSession(),
            formatTaskNotice: (title) =>
              this.i18n.t("realtime.taskUpdated", { title }),
            onTaskChange: (ev) => {
              this.taskPane?.handleRealtimeEvent(ev);
              if (
                ev.eventType.indexOf("task.approval.") === 0 &&
                this.activeProjectId &&
                (this.activeView === "list" || this.activeView === "board")
              ) {
                return "reload";
              }
              return ev.eventType.indexOf("task.") === 0 &&
                isFilterView(this.activeView) &&
                hasActiveTaskFilters(this.taskFilters)
                ? "reload"
                : undefined;
            },
            onResync: () => {
              void this.taskPane?.syncFromServer();
            },
          });
          if (this.authState === "authenticated" && this.activeWorkspaceId) {
            this.realtime.connect(this.activeWorkspaceId);
          }
        })
        .finally(() => {
          this.realtimeLoadPromise = null;
        });
    }
  }

  private ensureViewMessages(): Promise<void> {
    if (this.viewsCatalogReady) return Promise.resolve();
    if (!this.viewsCatalogPromise) {
      this.viewsCatalogPromise = import("./i18n/views-en.js")
        .then((mod) => {
          this.shellI18n?.registerCatalog("en", mod.viewsEnMessages);
          this.viewsCatalogReady = true;
        })
        .catch(() => {
          // View copy is supplementary; shell messages keep working.
        })
        .finally(() => {
          this.viewsCatalogPromise = null;
        });
    }
    return this.viewsCatalogPromise;
  }

  private ensureCopySupport(): Promise<void> {
    if (this.clipboardReady) return Promise.resolve();
    if (!this.clipboardLoadPromise) {
      this.clipboardLoadPromise = import("./clipboard.js")
        .then((mod) => {
          mod.ensureCopyCommandListener(() => ({
            copied: this.i18n.t("copy.copied"),
            failed: this.i18n.t("copy.failed"),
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
    if (this.loginFormMod) return Promise.resolve();
    return this.loadLazy("lf", async () => {
      const [mod] = await Promise.all([
        import("./login-form.js"),
        this.ensureViewMessages(),
      ]);
      mod.registerProodLoginForm();
      this.loginFormMod = mod;
    });
  }

  private ensureConsentView(): Promise<typeof import("./consent-view.js") | null> {
    if (this.consentViewMod) return Promise.resolve(this.consentViewMod);
    return this.loadLazy("cv", async () => {
      const [mod] = await Promise.all([
        import("./consent-view.js"),
        this.ensureViewMessages(),
      ]);
      this.consentViewMod = mod;
    }).then(() => this.consentViewMod);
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
        this.ensureViewMessages(),
      ]);
      this.sidebarMod = mod;
    });
  }

  private ensureEmptyWorkspaceView(): Promise<void> {
    if (this.emptyViewMod) return Promise.resolve();
    return this.loadLazy("ev", async () => {
      const [mod] = await Promise.all([
        import("./empty-workspace-view.js"),
        this.ensureViewMessages(),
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
        this.ensureViewMessages(),
        this.ensureCopySupport(),
        this.ensureSidebar(),
      ]);
      this.renderTaskListFn = mod.renderTaskListView;
    });
  }

  private ensureBoard(): Promise<void> {
    if (this.renderBoardFn) return Promise.resolve();
    return this.loadLazy("bd", async () => {
      const [mod] = await Promise.all([
        import("./task-board.js"),
        this.ensureViewMessages(),
        this.ensureSidebar(),
      ]);
      this.renderBoardFn = mod.renderBoardView;
    });
  }

  private ensureDashboard(): Promise<void> {
    if (this.renderDashboardFn) return Promise.resolve();
    return this.loadLazy("db", async () => {
      const [mod] = await Promise.all([
        import("./dashboard-view.js"),
        this.ensureViewMessages(),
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
        this.ensureViewMessages(),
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
        this.ensureViewMessages(),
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
        this.ensureViewMessages(),
      ]);
      await mod.ensureWorkbenchFeature();
      this.wbMod = mod;
    });
  }

  private ensureActiveView(): Promise<void> {
    const v = this.activeView;
    if (isWorkbenchView(v)) return this.ensureWorkbench();
    if (v === "settings") return this.ensureSettingsPanel();
    if (v === "audit") return this.ensureAuditViewer();
    if (v === "board") return this.ensureBoard();
    if (v === "dashboard") return this.ensureDashboard();
    if (v === "notes") return this.ensureKnowledge();
    if (isScheduleView(v)) return this.ensureTimeline();
    return this.ensureTaskList();
  }

  private async ensureTaskPane(taskId: TaskPublicId): Promise<void> {
    const project =
      this.projects.find((p) => p.id === this.activeProjectId) ??
      this.projects[0];
    if (!project || this.activeTaskId !== taskId) return;
    if (this.taskPane && this.taskPaneTaskId === taskId) return;
    const seq = ++this.taskPaneSeq;
    const [mod] = await Promise.all([
      import("./task-pane.js"),
      this.ensureViewMessages(),
      this.ensureCopySupport(),
    ]);
    if (
      seq !== this.taskPaneSeq ||
      typeof document === "undefined" ||
      !this.isConnected ||
      this.activeTaskId !== taskId ||
      !this.projects.some((item) => item.id === project.id)
    ) {
      return;
    }
    this.disposeTaskPane();
    this.taskPane = new mod.TaskPaneController({
      taskId,
      project,
      projects: this.projects,
      getProjects: () => this.projects,
      getTasks: () => this.tasks,
      i18n: this.i18n,
      canWrite: project.myRole !== "viewer",
      currentUserId: this.sessionProfile?.user.id ?? null,
      isWorkspaceAdmin:
        this.sessionProfile?.memberships.find(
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
    });
    this.taskPaneTaskId = taskId;
    this.taskPane.element.hidden =
      this.authState !== "authenticated" ||
      this.isSpecialRoute() ||
      !isTaskPaneView(this.activeView);
    this.appendChild(this.taskPane.element);
  }

  private disposeTaskPane(): void {
    this.taskPaneSeq += 1;
    this.taskPane?.destroy();
    this.taskPane = null;
    this.taskPaneTaskId = null;
  }

  async openTaskPane(taskId: TaskPublicId): Promise<void> {
    if (
      this.taskPane &&
      this.taskPaneTaskId !== taskId &&
      this.taskPane.hasUnsavedChanges()
    ) {
      return;
    }
    if (this.activeTaskId !== taskId) {
      this.activeTaskId = taskId;
      this.syncUrlState();
      this.render();
    }
    await this.ensureTaskPane(taskId);
  }

  private closeTaskPane(): void {
    this.disposeTaskPane();
    if (this.activeTaskId) {
      this.activeTaskId = null;
      this.syncUrlState();
      this.render();
    }
  }

  private getNavigableTasks(): readonly TaskDto[] {
    if (this.activeView === "board") {
      const topLevel = this.tasks.filter((task) => task.parentTaskId === null);
      const project = this.projects.find((p) => p.id === this.activeProjectId);
      if (!project) return topLevel;
      const order = new Map<string, number>();
      [...project.statuses]
        .sort((a, b) => a.position - b.position)
        .forEach((status, index) => order.set(status.id, index));
      const fallback = order.size;
      return [...topLevel].sort((a, b) => {
        const colA = a.statusId !== null ? (order.get(a.statusId) ?? fallback) : fallback;
        const colB = b.statusId !== null ? (order.get(b.statusId) ?? fallback) : fallback;
        if (colA !== colB) return colA - colB;
        if (a.sortOrder !== b.sortOrder) return a.sortOrder < b.sortOrder ? -1 : 1;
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
        (task.version === existing.version && task.updatedAt < existing.updatedAt))
    ) {
      return;
    }
    if (index >= 0) this.tasks[index] = task;
    else if (task.effectiveProjectId === this.activeProjectId) this.tasks.push(task);
    this.highlightedTaskId = task.id;
    if (
      moved &&
      task.effectiveProjectId !== this.activeProjectId &&
      this.projects.some((project) => project.id === task.effectiveProjectId)
    ) {
      const targetProjectId = task.effectiveProjectId;
      this.activeTaskId = null;
      this.disposeTaskPane();
      await this.selectProject(targetProjectId, false);
      await this.openTaskPane(task.id);
      return;
    }
    if (
      isFilterView(this.activeView) &&
      this.activeProjectId &&
      hasActiveTaskFilters(this.taskFilters)
    ) {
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

  private async handlePaneTaskDeleted(taskId: TaskPublicId): Promise<void> {
    this.tasks = this.tasks.filter(
      (task) => task.id !== taskId && task.parentTaskId !== taskId,
    );
    this.highlightedTaskId = null;
    this.closeTaskPane();
    if (this.activeProjectId) await this.loadProjectData(this.activeProjectId);
  }

  private setTaskFilters(filters: TaskFilterState, switchToList = false): void {
    this.taskFilters = filters;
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
        this.ensureViewMessages(),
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
        this.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      if (this.activeView !== "audit" || !this.activeWorkspaceId || this.auditViewer) {
        return;
      }
      this.auditViewer = mod.renderAuditViewer({
        i18n: this.i18n,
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
    this.auditViewer.setI18n(this.i18n);
    return this.auditViewer.element;
  }

  private async ensureSearchPalette(): Promise<SearchPaletteController | null> {
    if (this.searchPalette) return this.searchPalette;
    if (!this.searchPalettePromise) {
      this.searchPalettePromise = Promise.all([
        import("./search-dialog.js"),
        this.ensureViewMessages(),
        this.ensureCopySupport(),
      ])
        .then(([mod]) => {
          if (typeof document === "undefined") return null;
          const palette = new mod.SearchPaletteController({
            getContext: () => ({
              workspaceId: this.activeWorkspaceId,
              activeProjectId: this.activeProjectId,
              projects: this.projects,
              i18n: this.i18n,
            }),
            onSelectItem: (item) => {
              if (
                this.taskPane &&
                this.taskPaneTaskId !== item.task.id &&
                this.taskPane.hasUnsavedChanges()
              ) {
                return;
              }
              this.highlightedTaskId = item.task.id;
              this.taskFilters = { ...DEFAULT_TASK_FILTERS };
              void this.selectProject(item.task.effectiveProjectId, true, true).then(
                () => {
                  if (
                    this.isConnected &&
                    this.highlightedTaskId === item.task.id &&
                    this.activeProjectId === item.task.effectiveProjectId
                  ) {
                    void this.openTaskPane(item.task.id);
                  }
                },
              );
            },
          });
          if (this.authState !== "authenticated" || !this.activeWorkspaceId) {
            palette.destroy();
            return null;
          }
          this.searchPalette = palette;
          this.appendChild(palette.element);
          return palette;
        })
        .finally(() => {
          this.searchPalettePromise = null;
        });
    }
    return this.searchPalettePromise;
  }

  private cancelPendingProjectMutations(): void {
    this.createTaskSeq += 1;
    this.projectSettingsSaveSeq += 1;
    this.creatingTask = false;
    this.savingProjectSettings = false;
  }

  private cancelPendingWorkspaceMutations(): void {
    this.cancelPendingProjectMutations();
    this.workspaceSettingsSaveSeq += 1;
    this.createProjectSeq += 1;
    this.savingWorkspaceSettings = false;
    this.creatingProject = false;
    this.pendingDevProjectId = null;
    this.pendingDevWorkspaceId = null;
  }

  private clearFeedback(): void {
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    this.workspaceSettingsError = "";
    this.workspaceSettingsNotice = "";
    this.projectSettingsError = "";
    this.projectSettingsNotice = "";
    this.newProjectError = "";
  }

  private resetDevSettingsDrafts(): void {
    this.devPrefixDraft = "";
    this.devStartStatusDraft = "";
    this.devPrefixDirty = false;
    this.devStartStatusDirty = false;
  }

  private resetNewProjectDraft(): void {
    this.newProjectOpen = false;
    this.newProjectError = "";
    this.pendingDevProjectId = null;
    this.pendingDevWorkspaceId = null;
    this.newProjectName = "";
    this.newProjectPrefix = "";
    this.newProjectEnableDev = false;
    this.newProjectVisibility = "workspace";
  }

  private clearWorkspaceScopedData(): void {
    this.projectDataSeq += 1;
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.disposeTaskPane();
    this.activeTaskId = null;
    this.taskFilters = { ...DEFAULT_TASK_FILTERS };
    this.pendingRtEvents = null;
    this.activeProjectId = null;
    this.projects = [];
    this.workspaceSettings = null;
    this.tasks = [];
    this.activeDevSettings = null;
    this.loadingWorkspace = false;
    this.workspaceLoadError = "";
    this.taskLoadError = "";
    this.resetNewProjectDraft();
    this.taskTitleDraft = "";
    this.taskStatusDraft = "";
    this.highlightedTaskId = null;
    this.wsDevEnabledDraft = null;
    this.resetDevSettingsDrafts();
    this.clearFeedback();
    this.searchPalette?.reset();
  }

  private resetWorkspaceState(): void {
    this.cancelPendingWorkspaceMutations();
    this.realtime?.close();
    this.workspaceDataSeq += 1;
    this.activeWorkspaceId = null;
    this.activeView = "list";
    this.clearWorkspaceScopedData();
    this.wbMod?.destroyWorkbenchView();
    this.searchPalette?.destroy();
    this.searchPalette = null;
  }

  async refreshSession(): Promise<void> {
    if (typeof fetch === "undefined") return;
    const seq = ++this.sessionRequestSeq;
    try {
      const res = await fetch("/api/v1/me", { credentials: "same-origin" });
      if (seq !== this.sessionRequestSeq) return;
      if (res.ok) {
        this.sessionProfile = (await res.json()) as MeResponse;
        this.authState = "authenticated";
        this.signOutError = "";
      } else {
        this.sessionProfile = null;
        this.authState = "unauthenticated";
        this.resetWorkspaceState();
        this.render();
        return;
      }
    } catch {
      if (seq !== this.sessionRequestSeq) return;
      this.sessionProfile = null;
      this.authState = "unauthenticated";
      this.resetWorkspaceState();
      this.render();
      return;
    }

    const memberships = this.sessionProfile?.memberships ?? [];
    if (memberships.length > 0 && !this.isSpecialRoute()) {
      const initial = parseRouteState();
      const validWs = memberships.find((m) => m.workspaceId === initial.workspaceId);
      if (
        !this.activeWorkspaceId ||
        !memberships.some((m) => m.workspaceId === this.activeWorkspaceId)
      ) {
        if (this.activeWorkspaceId) {
          this.resetWorkspaceState();
        }
        this.activeWorkspaceId = validWs
          ? validWs.workspaceId
          : memberships[0]!.workspaceId;
        if (initial.projectId) this.activeProjectId = initial.projectId;
        this.activeView = initial.view;
        this.taskFilters = initial.filters;
        this.activeTaskId = initial.taskId;
      }
      this.render();
      await this.loadWorkspaceData(this.activeWorkspaceId);
      return;
    }

    if (this.activeWorkspaceId) {
      this.resetWorkspaceState();
    }
    this.render();
  }

  async signOut(): Promise<boolean> {
    if (typeof fetch === "undefined" || this.signingOut) return false;
    this.signingOut = true;
    this.signOutError = "";
    this.render();

    try {
      const res = await fetch("/api/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
      });
      if (res.ok || res.status === 401) {
        this.sessionRequestSeq += 1;
        this.sessionProfile = null;
        this.authState = "unauthenticated";
        this.signOutError = "";
        this.resetWorkspaceState();
        return true;
      }
      this.signOutError = this.i18n.t("auth.signOutFailed");
      return false;
    } catch {
      this.signOutError = this.i18n.t("auth.signOutFailed");
      return false;
    } finally {
      this.signingOut = false;
      this.render();
    }
  }

  private applyRouteFromLocation(): void {
    if (this.authState !== "authenticated" || !this.sessionProfile) return;
    const memberships = this.sessionProfile.memberships;
    if (memberships.length === 0) return;
    const route = parseRouteState();
    const targetWs =
      memberships.find((m) => m.workspaceId === route.workspaceId)?.workspaceId ??
      memberships[0]!.workspaceId;
    const previousView = this.activeView;
    const previousTaskId = this.activeTaskId;
    this.activeView = route.view;
    this.taskFilters = route.filters;
    this.activeTaskId = route.taskId;
    if (targetWs !== this.activeWorkspaceId) {
      this.cancelPendingWorkspaceMutations();
      this.clearWorkspaceScopedData();
      this.activeWorkspaceId = targetWs;
      this.activeProjectId = route.projectId;
      this.activeTaskId = route.taskId;
      this.taskFilters = route.filters;
      const taskToOpen = route.taskId;
      void this.loadWorkspaceData(targetWs).then(() => {
        if (taskToOpen) void this.openTaskPane(taskToOpen);
      });
      return;
    }
    if (
      route.projectId &&
      route.projectId !== this.activeProjectId &&
      this.projects.some((p) => p.id === route.projectId)
    ) {
      const taskToOpen = route.taskId;
      this.taskFilters = route.filters;
      void this.selectProject(route.projectId, false, false, true).then(() => {
        this.taskFilters = route.filters;
        if (taskToOpen) void this.openTaskPane(taskToOpen);
      });
      if (previousView !== "audit" && route.view === "audit") {
        void this.ensureAuditViewer(true);
      }
      return;
    }
    void this.ensureActiveView();
    if (previousView !== "audit" && route.view === "audit") {
      void this.ensureAuditViewer(true);
    }
    if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
    if (route.taskId && route.taskId !== previousTaskId) {
      void this.openTaskPane(route.taskId);
    } else if (!route.taskId && previousTaskId) {
      this.closeTaskPane();
    } else {
      this.render();
    }
  }

  private syncUrlState(): void {
    if (
      typeof window === "undefined" ||
      this.isSpecialRoute() ||
      !this.activeWorkspaceId ||
      !window.history?.replaceState
    ) {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    params.set("workspace", this.activeWorkspaceId);
    if (this.activeProjectId) params.set("project", this.activeProjectId);
    else params.delete("project");
    params.set("view", this.activeView);
    if (this.activeTaskId) params.set("task", this.activeTaskId);
    else params.delete("task");
    const filters = this.taskFilters;
    const setOrDelete = (key: string, value: string) => {
      if (value === "") params.delete(key);
      else params.set(key, value);
    };
    setOrDelete("status", filters.status);
    setOrDelete("assignee", filters.assignee);
    setOrDelete("dueBucket", filters.dueBucket);
    setOrDelete("completion", filters.completion === "all" ? "" : filters.completion);
    if (filters.includeSubtasks) params.delete("includeSubtasks");
    else params.set("includeSubtasks", "false");
    setOrDelete("asOfDate", filters.asOfDate);
    const nextHref = `${window.location.pathname}?${params.toString()}`;
    if (`${window.location.pathname}${window.location.search}` !== nextHref) {
      window.history.replaceState(null, "", nextHref);
    }
  }

  private async loadWorkspaceData(
    workspaceId: WorkspaceId,
    silent = false,
  ): Promise<void> {
    const seq = ++this.workspaceDataSeq;
    const projectSeqBefore = this.projectDataSeq;
    if (!silent) {
      this.loadingWorkspace = true;
      this.workspaceLoadError = "";
      this.render();
    }
    this.syncRealtime();

    const [projRes, wsSettingsRes] = await Promise.all([
      listProjects(workspaceId),
      getWorkspaceSettings(workspaceId),
      this.ensureViewMessages(),
      this.ensureActiveView(),
    ]);
    if (seq !== this.workspaceDataSeq || this.activeWorkspaceId !== workspaceId) {
      return;
    }

    this.loadingWorkspace = false;
    if (!projRes.ok) {
      this.projects = [];
      this.activeProjectId = null;
      this.tasks = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.workspaceLoadError = translateApiError(this.i18n, projRes.messageKey);
      this.render();
      return;
    }

    this.projects = projRes.data.projects;
    if (wsSettingsRes.ok) {
      this.workspaceSettings = wsSettingsRes.data.settings;
      this.workspaceSettingsError = "";
    } else {
      this.workspaceSettings = null;
      this.wsDevEnabledDraft = null;
      this.workspaceSettingsError = translateApiError(
        this.i18n,
        wsSettingsRes.messageKey,
      );
    }
    if (!this.projects.some((p) => p.id === this.activeProjectId)) {
      this.cancelPendingProjectMutations();
      if (this.activeProjectId !== null) {
        this.disposeTaskPane();
        this.activeTaskId = null;
      }
      this.activeProjectId = this.projects[0]?.id ?? null;
      this.tasks = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
    }
    this.syncUrlState();
    this.render();

    if (silent && this.projectDataSeq !== projectSeqBefore) {
      return;
    }
    if (this.activeProjectId) {
      await this.loadProjectData(this.activeProjectId);
    } else {
      this.tasks = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.render();
    }
  }

  private async loadProjectData(projectId: ProjectId): Promise<void> {
    const seq = ++this.projectDataSeq;
    this.pendingRtEvents = [];
    this.taskLoadError = "";
    const project = this.projects.find((p) => p.id === projectId) ?? null;
    if (project && !project.statuses.some((s) => s.id === this.taskStatusDraft)) {
      this.taskStatusDraft = project.statuses[0]?.id ?? "";
    }
    const useFilter =
      isFilterView(this.activeView) && hasActiveTaskFilters(this.taskFilters);

    const [tasksRes, devRes] = await Promise.all([
      listProjectTasks(projectId, useFilter ? this.taskFilters : undefined),
      getProjectDevSettings(projectId),
    ]);
    if (seq !== this.projectDataSeq || this.activeProjectId !== projectId) return;

    const buffered = this.pendingRtEvents;
    this.pendingRtEvents = null;
    let shouldReload = false;

    if (tasksRes.ok) {
      if (!useFilter && this.rtMod && buffered && buffered.length > 0) {
        const replayed = this.rtMod.replayRealtimeEventsOnSnapshot(
          tasksRes.data.tasks,
          projectId,
          buffered,
        );
        this.tasks = replayed.tasks;
        if (replayed.highlightedTaskId !== undefined) {
          this.highlightedTaskId = replayed.highlightedTaskId;
        }
        shouldReload = replayed.needsReload;
      } else {
        this.tasks = tasksRes.data.tasks;
        if (
          useFilter &&
          buffered &&
          buffered.some((ev) => ev.eventType.startsWith("task."))
        ) {
          shouldReload = true;
        }
      }
      this.taskLoadError = "";
    } else {
      this.tasks = [];
      this.taskLoadError = translateApiError(this.i18n, tasksRes.messageKey);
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
      this.projectSettingsError = translateApiError(this.i18n, devRes.messageKey);
    }
    this.searchPalette?.syncLabels();
    this.render();
    if (shouldReload) {
      void this.loadProjectData(projectId);
    }
    if (this.activeTaskId && !this.taskPane) {
      void this.openTaskPane(this.activeTaskId);
    } else if (this.taskPane && this.taskPaneTaskId && tasksRes.ok) {
      const matched = this.tasks.find((item) => item.id === this.taskPaneTaskId) ?? null;
      if (!useFilter || matched !== null) {
        this.taskPane.reconcileTask(matched, useFilter ? undefined : this.tasks);
      }
    }
  }

  private async selectWorkspace(workspaceId: WorkspaceId): Promise<void> {
    if (workspaceId === this.activeWorkspaceId) return;
    if (this.taskPane?.hasUnsavedChanges()) {
      this.render();
      return;
    }
    this.cancelPendingWorkspaceMutations();
    this.clearWorkspaceScopedData();
    this.activeWorkspaceId = workspaceId;
    this.syncUrlState();
    await this.loadWorkspaceData(workspaceId);
  }

  private async selectProject(
    projectId: ProjectId,
    switchToList = false,
    preserveHighlight = false,
    keepFilters = false,
  ): Promise<void> {
    if (projectId !== this.activeProjectId) {
      if (this.taskPane?.hasUnsavedChanges()) return;
      this.cancelPendingProjectMutations();
      this.tasks = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.disposeTaskPane();
      this.activeTaskId = null;
      if (this.taskFilters.status !== "" && !keepFilters) {
        this.taskFilters = { ...this.taskFilters, status: "" };
      }
      if (!preserveHighlight) this.highlightedTaskId = null;
    }
    this.activeProjectId = projectId;
    if (switchToList) this.activeView = "list";
    this.clearFeedback();
    this.syncUrlState();
    this.syncRealtime();
    this.render();
    await this.loadProjectData(projectId);
  }

  private switchView(view: ShellView): void {
    if (this.activeView === view) return;
    this.activeView = view;
    this.clearFeedback();
    this.syncUrlState();
    this.syncRealtime();
    if (view === "audit") {
      void this.ensureAuditViewer(true);
    }
    this.render();
    if (view === "settings") {
      void this.ensureSettingsPanel();
      if (typeof document !== "undefined") {
        const EventCtor = document.defaultView?.Event ?? Event;
        document.dispatchEvent(new EventCtor("prood:admin-refresh"));
      }
      if (this.activeWorkspaceId) {
        void this.loadWorkspaceData(this.activeWorkspaceId);
      }
    } else if (view !== "audit") {
      void this.ensureActiveView();
      if (isTaskPaneView(view) && this.activeProjectId) {
        void this.loadProjectData(this.activeProjectId);
      }
    }
  }

  private async handleCreateProject(): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || this.creatingProject) return;
    const reusableProjectId =
      this.pendingDevWorkspaceId === workspaceId ? this.pendingDevProjectId : null;
    const name = this.newProjectName.trim();
    if (!reusableProjectId && !name) {
      this.newProjectError = this.i18n.t("error.validation");
      this.render();
      return;
    }

    let normalizedPrefix: string | null = null;
    if (this.newProjectEnableDev || reusableProjectId !== null) {
      normalizedPrefix = normalizeDevPrefix(this.newProjectPrefix);
      if (!normalizedPrefix) {
        this.newProjectError = this.i18n.t("error.invalidDevPrefix");
        this.render();
        return;
      }
    }

    const seq = ++this.createProjectSeq;
    this.creatingProject = true;
    this.newProjectError = "";
    this.render();

    let targetProjectId = reusableProjectId;
    if (!targetProjectId) {
      const createRes = await createProject(workspaceId, {
        name,
        visibility: this.newProjectVisibility,
        kind: "general",
      });
      if (seq !== this.createProjectSeq || this.activeWorkspaceId !== workspaceId) {
        return;
      }
      if (!createRes.ok) {
        this.creatingProject = false;
        this.newProjectError = translateApiError(this.i18n, createRes.messageKey);
        this.render();
        return;
      }
      targetProjectId = createRes.data.project.id;
    }

    if (normalizedPrefix) {
      const enableRes = await enableDevProject(targetProjectId, {
        prefix: normalizedPrefix,
      });
      if (seq !== this.createProjectSeq || this.activeWorkspaceId !== workspaceId) {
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
          this.disposeTaskPane();
          this.activeTaskId = null;
          this.tasks = [];
          this.activeDevSettings = null;
          this.taskLoadError = "";
          this.resetDevSettingsDrafts();
        }
        if (canSwitch) {
          this.activeProjectId = targetProjectId;
        }
        this.newProjectError = translateApiError(this.i18n, enableRes.messageKey);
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
      this.cancelPendingProjectMutations();
      if (targetProjectId !== this.activeProjectId) {
        this.disposeTaskPane();
        this.activeTaskId = null;
      }
      this.activeProjectId = targetProjectId;
      this.activeView = "list";
      this.tasks = [];
      this.activeDevSettings = null;
      this.taskLoadError = "";
      this.resetDevSettingsDrafts();
      this.highlightedTaskId = null;
    }
    this.syncUrlState();
    await this.loadWorkspaceData(workspaceId);
  }

  private async handleCreateTask(
    title: string,
    statusId: StatusId | null,
  ): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    const projectId = this.activeProjectId;
    if (!workspaceId || !projectId || this.creatingTask) return;
    const seq = ++this.createTaskSeq;
    this.creatingTask = true;
    this.taskTitleDraft = title;
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    this.render();

    const res = await createTask(projectId, {
      title: title.trim(),
      ...(statusId ? { statusId } : {}),
    });
    if (
      seq !== this.createTaskSeq ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.creatingTask = false;
    if (!res.ok) {
      this.taskCreateError = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }

    if (this.taskTitleDraft === title) {
      this.taskTitleDraft = "";
    }
    this.taskCreateNotice = this.i18n.t("task.created");
    this.highlightedTaskId = res.data.task.id;
    await this.loadProjectData(projectId);
  }

  private async handleSaveWorkspaceSettings(devProjectsEnabled: boolean): Promise<void> {
    const workspaceId = this.activeWorkspaceId;
    if (!workspaceId || !this.workspaceSettings || this.savingWorkspaceSettings) return;
    const seq = ++this.workspaceSettingsSaveSeq;
    this.savingWorkspaceSettings = true;
    this.wsDevEnabledDraft = devProjectsEnabled;
    this.clearFeedback();
    this.render();

    const res = await updateWorkspaceSettings(workspaceId, { devProjectsEnabled });
    if (
      seq !== this.workspaceSettingsSaveSeq ||
      this.activeWorkspaceId !== workspaceId
    ) {
      return;
    }
    this.savingWorkspaceSettings = false;
    if (!res.ok) {
      this.workspaceSettingsError = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.workspaceDataSeq += 1;
    this.loadingWorkspace = false;
    this.workspaceSettings = res.data.settings;
    this.wsDevEnabledDraft = null;
    this.workspaceSettingsNotice = this.i18n.t("settings.saved");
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
    const seq = ++this.projectSettingsSaveSeq;
    this.savingProjectSettings = true;
    this.clearFeedback();
    this.render();

    const res =
      mode === "enable"
        ? await enableDevProject(projectId, { prefix, startStatusId })
        : await updateDevProjectSettings(projectId, { prefix, startStatusId });
    if (
      seq !== this.projectSettingsSaveSeq ||
      this.activeWorkspaceId !== workspaceId ||
      this.activeProjectId !== projectId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.projectDataSeq += 1;
    this.devPrefixDirty = false;
    this.devStartStatusDirty = false;
    this.projectSettingsNotice =
      mode === "enable" && "keyedCount" in res.data
        ? this.i18n.t("settings.enabledSummary", { count: res.data.keyedCount })
        : this.i18n.t("settings.saved");
    await this.loadWorkspaceData(workspaceId);
  }

  private routeKind(): "consent" | "invite" | "" {
    if (typeof window === "undefined") return "";
    const p = window.location.pathname;
    if (p === "/oauth/consent" || p === "/oauth/consent/") return "consent";
    return p === "/invite" || p === "/invite/" ? "invite" : "";
  }

  private isSpecialRoute(): boolean {
    return this.routeKind() !== "";
  }

  async submitConsent(accept: boolean): Promise<void> {
    if (
      typeof fetch === "undefined" ||
      typeof window === "undefined" ||
      this.consentSubmitting
    ) {
      return;
    }
    const signedQuery = extractSignedOAuthQuery(window.location.search);
    if (!signedQuery) {
      await this.ensureViewMessages();
      this.consentError = this.i18n.t("oauth.consentInvalid");
      this.render();
      return;
    }

    this.consentSubmitting = true;
    this.consentError = "";
    this.render();

    const mod = await this.ensureConsentView();
    if (!mod) {
      this.consentSubmitting = false;
      this.consentError = this.i18n.t("oauth.consentError");
      this.render();
      return;
    }

    const result = await mod.submitConsentDecision({
      accept,
      signedQuery,
      i18n: this.i18n,
    });
    if (result.ok) {
      window.location.assign(result.redirectUrl);
      return;
    }
    this.consentSubmitting = false;
    this.consentError = result.message;
    this.render();
  }

  private ensureMountNodes(): HTMLDivElement | null {
    if (typeof document === "undefined") return null;
    if (!this.shellRoot || this.shellRoot.parentNode !== this) {
      this.shellRoot = el("div", { cls: "prood-shell-root" });
      this.appendChild(this.shellRoot);
    }
    if (this.searchPalette && this.searchPalette.element.parentNode !== this) {
      this.appendChild(this.searchPalette.element);
    }
    return this.shellRoot;
  }

  private updateThemeToggle(button: HTMLButtonElement): void {
    const theme = getTheme();
    button.setAttribute("data-theme-state", theme);
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.setAttribute(
      "aria-label",
      this.i18n.t(
        theme === "dark" ? "theme.toggleToLight" : "theme.toggleToDark",
      ),
    );
    button.textContent = this.i18n.t(
      theme === "dark" ? "theme.dark" : "theme.light",
    );
  }

  private createThemeToggle(): HTMLButtonElement {
    const button = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-theme-toggle",
      attrs: { "data-theme-toggle": true },
    });
    button.addEventListener("click", () => {
      toggleTheme();
      this.updateThemeToggle(button);
    });
    this.updateThemeToggle(button);
    return button;
  }

  private render(): void {
    const root = this.ensureMountNodes();
    if (!root) return;

    if (this.authState !== "unauthenticated") {
      this.loginFormEl = null;
    }

    const savedFocus = this.rtMod?.captureFocusState(root) ?? null;
    const { t } = this.i18n;
    const route = this.routeKind();
    const isInvite = route === "invite";
    const isConsent = route === "consent";
    const memberships = this.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === this.activeWorkspaceId) ?? null;
    const hasSession =
      this.authState === "authenticated" && this.sessionProfile !== null;
    const hasWorkspace =
      hasSession &&
      !isConsent &&
      !isInvite &&
      memberships.length > 0;

    if (this.authState !== "loading") {
      ensureViewsStylesheet();
    }
    if (this.taskPane) {
      this.taskPane.element.hidden =
        !hasWorkspace || !isTaskPaneView(this.activeView);
    }

    root.innerHTML = "";

    const wsSelect =
      hasWorkspace
        ? el(
            "select",
            {
              cls: "prood-select prood-ws-select",
              attrs: {
                "aria-label": t("aria.workspaceSelect"),
                "data-workspace-select": true,
              },
              on: {
                change: (e) =>
                  void this.selectWorkspace(
                    (e.target as HTMLSelectElement).value as WorkspaceId,
                  ),
              },
            },
            ...memberships.map((m) =>
              el("option", {
                val: m.workspaceId,
                selected: m.workspaceId === this.activeWorkspaceId,
                text: t("auth.workspaceItem", {
                  name: m.workspaceName,
                  slug: m.workspaceSlug,
                  role: t(`role.${m.role}`),
                }),
              }),
            ),
          )
        : null;

    const nav = el(
      "nav",
      { cls: "prood-nav", attrs: { "aria-label": t("aria.mainNavigation") } },
      ...(hasWorkspace
        ? [
            ...SHELL_VIEWS.map((view) =>
              el("button", {
                cls:
                  this.activeView === view
                    ? "prood-nav-btn is-active"
                    : "prood-nav-btn",
                attrs: {
                  "data-nav-view": view,
                  ...(this.activeView === view ? { "aria-current": "page" } : {}),
                },
                text: t(`nav.${view}`),
                on: { click: () => this.switchView(view) },
              }),
            ),
            el("a", {
              cls: "prood-nav-btn",
              attrs: {
                href: this.activeProjectId
                  ? `/projects/${encodeURIComponent(this.activeProjectId)}/automation`
                  : `/automation?workspace=${encodeURIComponent(this.activeWorkspaceId ?? "")}`,
              },
              text: "Automation",
            }),
          ]
        : []),
    );

    const themeToggle = this.createThemeToggle();

    const actions = el(
      "div",
      { cls: "prood-actions" },
      hasWorkspace
        ? el(
            "button",
            {
              type: "button",
              cls: "prood-btn-secondary",
              attrs: { "data-open-search": true },
              on: { click: () => void this.openSearch() },
            },
            `${t("nav.search")} `,
            el("kbd", { cls: "prood-kbd", text: t("nav.searchShortcut") }),
          )
        : null,
      hasSession
        ? el("button", {
            cls: "prood-btn-secondary",
            disabled: this.signingOut,
            text: this.signingOut ? t("auth.signingOut") : t("auth.signOutButton"),
            on: { click: () => void this.signOut() },
          })
        : null,
      themeToggle,
    );

    const header = el(
      "header",
      { cls: "prood-header" },
      el(
        "div",
        { cls: "prood-brand-group" },
        el("div", { cls: "prood-brand", text: t("app.name") }),
        wsSelect,
      ),
      nav,
      actions,
    );

    const main = el("main", { cls: "prood-main" });

    if (this.authState === "loading") {
      main.appendChild(loadingEl(t));
      root.append(header, main);
      return;
    }

    if (this.authState === "unauthenticated") {
      if (this.loginFormMod) {
        if (!this.loginFormEl) {
          this.loginFormEl = new this.loginFormMod.ProodLoginFormElement();
        }
        this.loginFormEl.setI18n(this.i18n);
        main.appendChild(this.loginFormEl);
      } else {
        main.appendChild(loadingEl(t));
        void this.ensureLoginForm();
      }
      root.append(header, main);
      return;
    }

    if (this.sessionProfile) {
      const user = this.sessionProfile.user;
      if (this.signOutError) {
        main.appendChild(
          el("p", {
            cls: "prood-auth-feedback",
            attrs: { role: "alert", "data-signout-error": true },
            text: this.signOutError,
          }),
        );
      }

      if (isConsent) {
        const signedQuery =
          typeof window !== "undefined"
            ? extractSignedOAuthQuery(window.location.search)
            : undefined;
        if (!this.consentViewMod) {
          main.appendChild(loadingEl(t));
          void this.ensureConsentView().then(() => this.render());
        } else {
          if (signedQuery) {
            const { clientId } = this.consentViewMod.parseConsentQuery(signedQuery);
            if (clientId && this.consentClientFetchedFor !== clientId) {
              this.consentClientFetchedFor = clientId;
              void this.consentViewMod
                .fetchConsentClientName(clientId)
                .then((name) => {
                  if (name) {
                    this.consentClientName = name;
                    this.render();
                  }
                });
            }
          }
          main.appendChild(
            this.consentViewMod.renderConsentView({
              i18n: this.i18n,
              signedQuery: signedQuery ?? "",
              clientName: this.consentClientName,
              error: this.consentError,
              submitting: this.consentSubmitting,
              onApprove: () => void this.submitConsent(true),
              onDeny: () => void this.submitConsent(false),
            }),
          );
        }
        root.append(header, main);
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
                i18n: this.i18n,
                userEmail: user.email,
                onLeave: () => void this.refreshSession(),
              }),
            );
          } else {
            main.append(
              ...this.emptyViewMod.renderEmptyWorkspaceView(this.i18n, {
                canCreateWorkspace: Boolean(user.isInstanceAdmin),
                onWorkspaceCreated: () => void this.refreshSession(),
              }),
            );
          }
        } else {
          main.appendChild(loadingEl(t));
          void this.ensureEmptyWorkspaceView();
        }
        root.append(header, main);
        return;
      }

      const content = el("div", { cls: "prood-content-pane" });
      const activeProj =
        this.projects.find((p) => p.id === this.activeProjectId) ?? null;
      if (this.workspaceLoadError) {
        content.appendChild(alertBanner(this.workspaceLoadError)!);
      } else if (this.loadingWorkspace && this.projects.length === 0) {
        content.appendChild(loadingEl(t));
      } else if (
        !activeProj &&
        this.activeView !== "settings" &&
        this.activeView !== "audit" &&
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
              mode: this.activeView,
              workspaceId: this.activeWorkspaceId,
              userId: user.id,
              i18n: this.i18n,
              onOpenTask: (taskId) => void this.openTaskPane(taskId),
              onNavigate: (view) => this.switchView(view),
            }),
          );
        }
      } else if (this.activeView === "audit") {
        const auditViewer = this.mountAuditViewer();
        content.appendChild(
          auditViewer ?? loadingEl(t),
        );
      } else if (this.activeView === "settings") {
        if (!this.renderSettingsFn) {
          void this.ensureSettingsPanel();
          content.appendChild(loadingEl(t));
        } else {
          content.appendChild(
            this.renderSettingsFn({
              userId: user.id,
              workspaceRole: activeMembership?.role ?? null,
              workspaceId: this.activeWorkspaceId ?? undefined,
              isInstanceAdmin: Boolean(user.isInstanceAdmin),
              onRefreshSession: () => void this.refreshSession(),
              onReloadWorkspace: () => {
                if (this.activeWorkspaceId) {
                  void this.loadWorkspaceData(this.activeWorkspaceId, true);
                }
              },
              workspaceSettings: this.workspaceSettings,
              project: activeProj,
              devSettings: this.activeDevSettings,
              i18n: this.i18n,
              savingWorkspace: this.savingWorkspaceSettings,
              savingProject: this.savingProjectSettings,
              workspaceNotice: this.workspaceSettingsNotice,
              workspaceError: this.workspaceSettingsError,
              projectNotice: this.projectSettingsNotice,
              projectError: this.projectSettingsError,
              prefixDraft: this.devPrefixDraft,
              startStatusDraft: this.devStartStatusDraft,
              workspaceDevDraft: this.wsDevEnabledDraft,
              onPrefixDraftChange: (v) => {
                this.devPrefixDraft = v;
                this.devPrefixDirty = true;
              },
              onStartStatusDraftChange: (v) => {
                this.devStartStatusDraft = v;
                this.devStartStatusDirty = true;
              },
              onWorkspaceDevDraftChange: (v) => {
                this.wsDevEnabledDraft = v;
              },
              onSaveWorkspaceSettings: (v) => void this.handleSaveWorkspaceSettings(v),
              onEnableDevProject: (p, s) =>
                void this.submitProjectDevSettings("enable", p, s),
              onUpdateDevProjectSettings: (p, s) =>
                void this.submitProjectDevSettings("update", p, s),
            }),
          );
        }
      } else if (this.activeView === "board") {
        if (activeProj && !this.renderBoardFn) {
          void this.ensureBoard();
          content.appendChild(loadingEl(t));
        } else if (activeProj && this.renderBoardFn) {
          content.appendChild(
            this.renderBoardFn({
              project: activeProj,
              tasks: this.tasks,
              i18n: this.i18n,
              loadError: this.taskLoadError,
              selectedTaskId: this.activeTaskId,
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
        if (activeProj && !this.renderTimelineFn) {
          void this.ensureTimeline();
          content.appendChild(loadingEl(t));
        } else if (activeProj && this.renderTimelineFn) {
          content.appendChild(
            this.renderTimelineFn({
              mode: this.activeView,
              project: activeProj,
              tasks: this.tasks,
              workspaceTimezone: this.workspaceSettings?.timezone ?? "UTC",
              canWrite: activeProj.myRole === "admin" || activeProj.myRole === "member",
              i18n: this.i18n,
              filters: this.taskFilters,
              onFiltersChange: (f) => this.setTaskFilters(f),
              onResetFilters: () => this.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
              onSelectTask: (taskId) => void this.openTaskPane(taskId),
              onTaskUpdated: (task) => void this.handlePaneTaskSaved(task),
              onConflictReload: () => {
                if (this.activeProjectId) void this.loadProjectData(this.activeProjectId);
              },
            }),
          );
        }
      } else if (this.activeView === "dashboard") {
        if (activeProj && !this.renderDashboardFn) {
          void this.ensureDashboard();
          content.appendChild(loadingEl(t));
        } else if (activeProj && this.renderDashboardFn) {
          content.appendChild(
            this.renderDashboardFn({
              projectId: activeProj.id,
              t: (key, params) => this.i18n.t(key as MessageKey, params),
              onDrilldown: (filters) => this.setTaskFilters(filters, true),
            }),
          );
        }
      } else if (this.activeView === "notes") {
        const wsId = this.activeWorkspaceId;
        const wsRole =
          this.sessionProfile?.memberships.find((m) => m.workspaceId === wsId)?.role ??
          "viewer";
        const canWrite = activeProj
          ? activeProj.myRole === "admin" || activeProj.myRole === "member"
          : wsRole === "admin" || wsRole === "member";
        if (wsId && !this.renderKnowledgeFn) {
          void this.ensureKnowledge();
          content.appendChild(loadingEl(t));
        } else if (wsId && this.renderKnowledgeFn) {
          content.appendChild(
            this.renderKnowledgeFn({
              workspaceId: wsId,
              projectId: activeProj?.id ?? null,
              canWrite,
              locale: this.i18n.getLocale(),
              t: (key, params) => this.i18n.t(key as MessageKey, params),
              onOpenTask: (taskId) => this.openTaskPane(taskId),
            }),
          );
        }
      } else {
        if (activeProj && !this.renderTaskListFn) {
          void this.ensureTaskList();
          content.appendChild(loadingEl(t));
        } else if (activeProj && this.renderTaskListFn) {
          content.appendChild(
            this.renderTaskListFn({
              project: activeProj,
              tasks: this.tasks,
              i18n: this.i18n,
              draftTitle: this.taskTitleDraft,
              draftStatusId: this.taskStatusDraft,
              creating: this.creatingTask,
              createError: this.taskCreateError,
              createNotice: this.taskCreateNotice,
              loadError: this.taskLoadError,
              highlightedTaskId: this.highlightedTaskId,
              filters: this.taskFilters,
              selectedTaskId: this.activeTaskId,
              onFiltersChange: (filters) => this.setTaskFilters(filters),
              onResetFilters: () =>
                this.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
              onSelectTask: (taskId) => void this.openTaskPane(taskId),
              onDraftChange: (title, st) => {
                this.taskTitleDraft = title;
                this.taskStatusDraft = st;
              },
              onSubmitCreate: (title, st) =>
                void this.handleCreateTask(title, st),
            }),
          );
        }
      }

      main.appendChild(
        el(
          "div",
          { cls: "prood-workspace-layout" },
          this.renderSidebar(activeMembership?.role ?? null),
          content,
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

    root.append(header, main);
    this.rtMod?.restoreFocusState(root, savedFocus);
  }

  private renderSidebar(wsRole: WorkspaceRole | null): HTMLElement {
    const { t } = this.i18n;
    if (!this.sidebarMod) {
      void this.ensureSidebar();
      return el(
        "aside",
        { cls: "prood-sidebar", attrs: { "aria-label": t("aria.projectList") } },
        loadingEl(t),
      );
    }
    const isPendingDevRetry =
      this.pendingDevProjectId !== null &&
      this.pendingDevWorkspaceId === this.activeWorkspaceId;
    return this.sidebarMod.renderProjectSidebar({
      i18n: this.i18n,
      role: wsRole,
      projects: this.projects,
      activeProjectId: this.activeProjectId,
      pendingDevRetry: isPendingDevRetry,
      newProjectOpen: this.newProjectOpen,
      newProjectName: this.newProjectName,
      newProjectVisibility: this.newProjectVisibility,
      newProjectEnableDev: this.newProjectEnableDev,
      newProjectPrefix: this.newProjectPrefix,
      creatingProject: this.creatingProject,
      newProjectError: this.newProjectError,
      workspaceDevEnabled: Boolean(this.workspaceSettings?.devProjectsEnabled),
      onToggleNewProject: () => {
        this.newProjectOpen = !this.newProjectOpen;
        this.newProjectError = "";
        if (!this.newProjectOpen) {
          this.pendingDevProjectId = null;
          this.pendingDevWorkspaceId = null;
        }
        this.render();
      },
      onSelectProject: (projectId) => void this.selectProject(projectId, false),
      onNewProjectSubmit: () => void this.handleCreateProject(),
      onCancelNewProject: () => {
        this.resetNewProjectDraft();
        this.render();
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
    });
  }
}

export function registerProodShell(): void {
  if (typeof customElements !== "undefined" && !customElements.get("prood-shell")) {
    customElements.define("prood-shell", ProodShellElement);
  }
}
