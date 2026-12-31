import { DEFAULT_WORKSPACE_TIMEZONE } from "@prood/domain";
import type {
  ProjectDto,
  ProjectViewLayoutDto,
  TaskDto,
  TaskPlacementDto,
  WorkspaceSearchItemDto,
} from "@prood/contracts";
import { isValidEntityId } from "@prood/domain";
import type {
  NoteId,
  ProjectId,
  ProjectMessageId,
  ProjectViewTabId,
  SectionId,
  StatusId,
  TaskKind,
  TaskPublicId,
  TaskTemplateId,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import type { CompletionFeedback } from "../completion-feedback.js";
import type { DevFlowViewController } from "../dev-flow-view.js";
import { alertBanner } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import type { ProjectFilesViewController } from "../project-files-view.js";
import type { ProjectMessagesViewController } from "../project-messages-view.js";
import type { ProjectOverviewViewController } from "../project-overview-view.js";
import { canWriteProject } from "../project-permissions.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import { invalidateProjectMembersCache } from "../task-api.js";
import type { renderBoardView } from "../task-board.js";
import type { renderTaskListView } from "../task-list.js";
import type {
  renderAutomationView,
  disposeAutomationView,
  syncAutomationViewAiAvailability,
} from "../automation-view.js";
import type { renderDashboardView } from "../dashboard-view.js";
import type { renderTimelineView } from "../timeline-view.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { WorkspaceNavigation } from "./navigation.js";
import type { ProjectDataController } from "./project-data-controller.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import {
  DEFAULT_TASK_FILTERS,
  isScheduleView,
  sameTaskFilters,
} from "./routing.js";
import {
  type ColumnSave,
  ensureFeatureStylesheet,
  ensureViewsStylesheet,
  type LazyModuleLoader,
  loadingEl,
} from "./runtime-context.js";
import type { TemplatesController } from "./templates-controller.js";
import type { ViewTabsController } from "./view-tabs-controller.js";
import { resolveWorkspaceTodayIso } from "./task-view-model.js";

export interface ProjectViewsHostDeps {
  statusManagerFor?: import("../status-editor.js").StatusManagerFor;
  host: ProodShellElement;
  guard: WorkspaceGenerationGuard;
  lazyLoader: LazyModuleLoader;
  navigation: WorkspaceNavigation;
  completionFeedback: CompletionFeedback;
  data: ProjectDataController;
  tabs: ViewTabsController;
  lifecycle: ProjectLifecycleController;
  templates: TemplatesController;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  setActiveProjectId: (projectId: ProjectId | null) => void;
  getActiveView: () => ShellView;
  getActiveTaskId: () => TaskPublicId | null;
  setActiveTaskId: (taskId: TaskPublicId | null) => void;
  getTaskPaneTaskId: () => TaskPublicId | null;
  hasUnsavedTaskPane: () => boolean;
  hasPendingPaneField: (id: string) => boolean;
  reconcilePaneTask: (parent: TaskDto, tasks: TaskDto[]) => void;
  updatePaneNavigation: () => void;
  setPaneAiTaskSummaryEnabled: (enabled: boolean) => void;
  disposeTaskPane: () => void;
  getTaskFilters: () => TaskFilterState;
  assignTaskFilters: (filters: TaskFilterState) => void;
  setTaskFilters: (filters: TaskFilterState, switchToList?: boolean) => void;
  getHighlightedTaskId: () => TaskPublicId | null;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  getHistoryNote: () => NoteId | undefined;
  clearHistoryNote: () => void;
  ensureCopySupport: () => Promise<void>;
  ensureSidebar: () => Promise<void>;
  loadWorkspaceData: (workspaceId: WorkspaceId, silent?: boolean) => Promise<void>;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  selectProject: (
    projectId: ProjectId,
    switchToList?: boolean,
    preserveHighlight?: boolean,
    keepFilters?: boolean,
    customViewTabId?: ProjectViewTabId | null,
    push?: boolean,
  ) => Promise<void>;
  switchView: (view: ShellView, shortcut?: undefined, push?: boolean) => void;
  openTaskPane: (taskId: TaskPublicId) => Promise<void>;
  openShortcutsDialog: () => void;
  openShareDialog: (opener?: HTMLElement) => void;
  openPortfolioFromOverview: (portfolioId: string) => void;
  handlePaneTaskSaved: (task: TaskDto) => Promise<void>;
  handleViewLayoutChange: (
    layout: ProjectViewLayoutDto,
    share?: ColumnSave,
  ) => Promise<void>;
  cancelPendingProjectMutations: () => void;
  clearProjectViewTabs: () => void;
  clearFeedback: () => void;
  syncUrlState: (push?: boolean) => void;
  syncRealtime: () => void;
  syncSearchPaletteLabels: () => void;
  deferMyTaskLeave: (retry: () => void) => boolean;
  render: () => void;
}

/**
 * Coordinates lazy loading, mounting, rendering, and disposal for all 9
 * project-scoped views (list, board, timeline/calendar, overview, dashboard,
 * notes, automation, dev-flow) plus note search navigation.
 */
export class ProjectViewsHost {
  devFlowCtrl: DevFlowViewController | null = null;
  overviewCtrl: ProjectOverviewViewController | null = null;
  messagesCtrl: ProjectMessagesViewController | null = null;
  filesCtrl: ProjectFilesViewController | null = null;
  private pendingMessageId: ProjectMessageId | null = null;
  private pendingMessageSyncUrl = false;
  private renderTaskListFn: typeof renderTaskListView | null = null;
  private resetTaskListStateFn: (() => void) | null = null;
  private renderBoardFn: typeof renderBoardView | null = null;
  private resetBoardViewStateFn: (() => void) | null = null;
  private renderDashboardFn: typeof renderDashboardView | null = null;
  private renderAutomationFn: typeof renderAutomationView | null = null;
  private disposeAutomationFn: typeof disposeAutomationView | null = null;
  private syncAutomationAiFn: typeof syncAutomationViewAiAvailability | null = null;
  private renderKnowledgeFn:
    | typeof import("../knowledge-view.js")["renderKnowledgeView"]
    | null = null;
  private renderTimelineFn: typeof renderTimelineView | null = null;
  private readonly deps: ProjectViewsHostDeps;

  constructor(deps: ProjectViewsHostDeps) {
    this.deps = deps;
  }

  ensureTaskList(): Promise<void> {
    if (this.renderTaskListFn) {
      void this.deps.ensureCopySupport();
      return Promise.resolve();
    }
    return this.deps.lazyLoader.load("tl", async () => {
      const [mod] = await Promise.all([
        import("../task-list.js"),
        this.deps.host.ensureViewMessages(),
        this.deps.ensureCopySupport(),
        this.deps.ensureSidebar(),
      ]);
      this.renderTaskListFn = mod.renderTaskListView;
      this.resetTaskListStateFn = mod.resetTaskListState;
    });
  }

  ensureBoard(): Promise<void> {
    if (this.renderBoardFn) return Promise.resolve();
    return this.deps.lazyLoader.load("bd", async () => {
      const [mod] = await Promise.all([
        import("../task-board.js"),
        ensureFeatureStylesheet("board"),
        this.deps.host.ensureViewMessages(),
        this.deps.ensureCopySupport(),
        this.deps.ensureSidebar(),
      ]);
      this.renderBoardFn = mod.renderBoardView;
      this.resetBoardViewStateFn = mod.resetBoardViewState;
    });
  }

  ensureAutomation(): Promise<void> {
    if (this.renderAutomationFn) return Promise.resolve();
    return this.deps.lazyLoader.load("auto", async () => {
      const [mod] = await Promise.all([
        import("../automation-view.js"),
        this.deps.host.ensureViewMessages(),
      ]);
      await mod.ensureAutomationFeature();
      this.renderAutomationFn = mod.renderAutomationView;
      this.disposeAutomationFn = mod.disposeAutomationView;
      this.syncAutomationAiFn = mod.syncAutomationViewAiAvailability;
    });
  }

  ensureDashboard(): Promise<void> {
    if (this.renderDashboardFn) return Promise.resolve();
    return this.deps.lazyLoader.load("db", async () => {
      const [mod] = await Promise.all([
        import("../dashboard-view.js"),
        this.deps.host.ensureViewMessages(),
      ]);
      await mod.ensureDashboardFeature();
      this.renderDashboardFn = mod.renderDashboardView;
    });
  }

  ensureKnowledge(): Promise<void> {
    if (this.renderKnowledgeFn) return Promise.resolve();
    return this.deps.lazyLoader.load("kn", async () => {
      const [mod] = await Promise.all([
        import("../knowledge-view.js"),
        ensureFeatureStylesheet("knowledge"),
        this.deps.host.ensureViewMessages(),
      ]);
      await mod.ensureKnowledgeFeature();
      this.renderKnowledgeFn = mod.renderKnowledgeView;
    });
  }

  ensureTimeline(): Promise<void> {
    if (this.renderTimelineFn) return Promise.resolve();
    return this.deps.lazyLoader.load("tm", async () => {
      const [mod] = await Promise.all([
        import("../timeline-view.js"),
        ensureFeatureStylesheet("schedule"),
        this.deps.host.ensureViewMessages(),
        this.deps.ensureSidebar(),
      ]);
      await mod.ensureTimelineFeature();
      this.renderTimelineFn = mod.renderTimelineView;
    });
  }

  ensureDevFlowView(): Promise<void> {
    const d = this.deps;
    if (this.devFlowCtrl) {
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (wsId && proj && d.host.sessionProfile) {
        this.devFlowCtrl.setContext({
          workspaceId: wsId,
          project: proj,
          userId: d.host.sessionProfile.user.id,
        });
        this.devFlowCtrl.refresh();
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("df", async () => {
      const [mod] = await Promise.all([
        import("../dev-flow-view.js"),
        d.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (
        d.getActiveView() !== "dev-flow" ||
        !wsId ||
        !proj ||
        !d.host.sessionProfile ||
        this.devFlowCtrl
      ) {
        return;
      }
      this.devFlowCtrl = mod.renderDevFlowView({
        i18n: d.host.i18n,
        workspaceId: wsId,
        project: proj,
        userId: d.host.sessionProfile.user.id,
        onOpenTask: (taskId) => void d.openTaskPane(taskId),
      });
    });
  }

  mountDevFlowView(project: ProjectDto, userId: UserId): HTMLElement | null {
    const d = this.deps;
    if (!this.devFlowCtrl) {
      void this.ensureDevFlowView();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.devFlowCtrl.setContext({ workspaceId: wsId, project, userId });
    }
    this.devFlowCtrl.setI18n(d.host.i18n);
    return this.devFlowCtrl.element;
  }

  ensureOverviewView(): Promise<void> {
    const d = this.deps;
    if (this.overviewCtrl) {
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (wsId && proj && d.host.sessionProfile) {
        this.overviewCtrl.setContext({
          workspaceId: wsId,
          project: proj,
          userId: d.host.sessionProfile.user.id,
          aiNoteDraftEnabled: Boolean(
            d.data.aiAvailability?.enabled &&
              d.data.aiAvailability.configuredPurposes.includes("note_draft"),
          ),
        });
        this.overviewCtrl.refresh();
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("ov", async () => {
      const [mod] = await Promise.all([
        import("../project-overview-view.js"),
        d.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (
        d.getActiveView() !== "overview" ||
        !wsId ||
        !proj ||
        !d.host.sessionProfile ||
        this.overviewCtrl
      ) {
        return;
      }
      this.overviewCtrl = mod.renderProjectOverviewView({
        i18n: d.host.i18n,
        workspaceId: wsId,
        project: proj,
        userId: d.host.sessionProfile.user.id,
        aiNoteDraftEnabled: Boolean(
          d.data.aiAvailability?.enabled &&
            d.data.aiAvailability.configuredPurposes.includes("note_draft"),
        ),
        onOpenTask: (taskId) => void d.openTaskPane(taskId),
        onOpenMilestoneInTimeline: (taskId) => {
          d.setHighlightedTaskId(taskId);
          d.assignTaskFilters({ ...DEFAULT_TASK_FILTERS });
          d.switchView("timeline");
          void d.openTaskPane(taskId);
        },
        onDrilldownTasks: (filters) => d.setTaskFilters(filters, true),
        onOpenNote: (noteId, projectId) =>
          void this.selectSearchNote({ id: noteId, projectId }),
        onOpenPortfolio: (portfolioId) => d.openPortfolioFromOverview(portfolioId),
        onOpenShareDialog: (opener) => d.openShareDialog(opener),
        onProjectUpdated: () => {
          if (d.getActiveWorkspaceId() === wsId) {
            void d.loadWorkspaceData(wsId, true);
          }
        },
      });
    });
  }

  mountOverviewView(project: ProjectDto, userId: UserId): HTMLElement | null {
    const d = this.deps;
    if (!this.overviewCtrl) {
      void this.ensureOverviewView();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.overviewCtrl.setContext({
        workspaceId: wsId,
        project,
        userId,
        aiNoteDraftEnabled: Boolean(
          d.data.aiAvailability?.enabled &&
            d.data.aiAvailability.configuredPurposes.includes("note_draft"),
        ),
      });
    }
    this.overviewCtrl.setI18n(d.host.i18n);
    return this.overviewCtrl.element;
  }

  setPendingMessageId(messageId: ProjectMessageId | null, syncUrl = false): void {
    this.pendingMessageId = messageId;
    this.pendingMessageSyncUrl = messageId ? syncUrl : false;
  }

  ensureMessagesView(): Promise<void> {
    const d = this.deps;
    if (this.messagesCtrl) {
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (wsId && proj) {
        this.messagesCtrl.setContext({
          workspaceId: wsId,
          project: proj,
          clearMessageUrl: !this.pendingMessageId,
        });
        if (this.pendingMessageId) {
          const targetId = this.pendingMessageId;
          const syncUrl = this.pendingMessageSyncUrl;
          this.pendingMessageId = null;
          this.pendingMessageSyncUrl = false;
          this.messagesCtrl.openMessage(targetId, { syncUrl });
        } else {
          const initialParam =
            typeof window !== "undefined"
              ? new URLSearchParams(window.location.search).get("message")
              : null;
          if (
            initialParam &&
            isValidEntityId("msg", initialParam) &&
            this.messagesCtrl.getSelectedMessageId() !== initialParam
          ) {
            this.messagesCtrl.openMessage(initialParam as ProjectMessageId, {
              syncUrl: false,
            });
          }
        }
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("msg", async () => {
      const [mod] = await Promise.all([
        import("../project-messages-view.js"),
        ensureFeatureStylesheet("messages"),
        d.host.ensureViewMessages(),
        ensureViewsStylesheet(),
      ]);
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (
        d.getActiveView() !== "messages" ||
        !wsId ||
        !proj ||
        this.messagesCtrl
      ) {
        return;
      }
      this.messagesCtrl = mod.renderProjectMessagesView({
        i18n: d.host.i18n,
        workspaceId: wsId,
        project: proj,
        getSections: () => d.data.sections,
        onOpenTask: (taskId) => void d.openTaskPane(taskId),
        onTaskCreated: () => {
          const currentProjectId = d.getActiveProjectId();
          if (currentProjectId) void d.loadProjectData(currentProjectId);
        },
        onMessageUrlChange: (messageId, opts) => {
          if (typeof window === "undefined" || d.getActiveView() !== "messages") {
            return;
          }
          const url = new URL(window.location.href);
          if (messageId) url.searchParams.set("message", messageId);
          else url.searchParams.delete("message");
          const nextHref = `${url.pathname}${url.search}`;
          const currentHref = `${window.location.pathname}${window.location.search}`;
          if (nextHref === currentHref) return;
          const root = d.host.ensureMountNodes?.();
          if (root) {
            d.navigation.sync(root, nextHref, Boolean(opts?.push));
          } else if (opts?.push) {
            window.history.pushState(window.history.state, "", nextHref);
          } else {
            window.history.replaceState(window.history.state, "", nextHref);
          }
        },
      });
      if (this.pendingMessageId) {
        const targetMessageId = this.pendingMessageId;
        const syncUrl = this.pendingMessageSyncUrl;
        this.pendingMessageId = null;
        this.pendingMessageSyncUrl = false;
        this.messagesCtrl.openMessage(targetMessageId, { syncUrl });
      } else {
        const initialParam =
          typeof window !== "undefined"
            ? new URLSearchParams(window.location.search).get("message")
            : null;
        if (initialParam && isValidEntityId("msg", initialParam)) {
          this.messagesCtrl.openMessage(initialParam as ProjectMessageId, {
            syncUrl: false,
          });
        }
      }
    });
  }

  mountMessagesView(project: ProjectDto): HTMLElement | null {
    const d = this.deps;
    if (!this.messagesCtrl) {
      void this.ensureMessagesView();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.messagesCtrl.setContext({
        workspaceId: wsId,
        project,
        clearMessageUrl: !this.pendingMessageId,
      });
    }
    this.messagesCtrl.setI18n(d.host.i18n);
    if (this.pendingMessageId) {
      const targetId = this.pendingMessageId;
      const syncUrl = this.pendingMessageSyncUrl;
      this.pendingMessageId = null;
      this.pendingMessageSyncUrl = false;
      this.messagesCtrl.openMessage(targetId, { syncUrl });
    }
    return this.messagesCtrl.element;
  }

  async openProjectMessage(
    projectId: ProjectId,
    messageId: ProjectMessageId,
  ): Promise<boolean> {
    const d = this.deps;
    if (d.hasUnsavedTaskPane()) return false;
    if (d.deferMyTaskLeave(() => void this.openProjectMessage(projectId, messageId))) {
      return true;
    }
    d.syncUrlState(true);
    d.disposeTaskPane();
    d.setActiveTaskId(null);
    d.setHighlightedTaskId(null);
    const startWorkspaceId = d.getActiveWorkspaceId();
    const projectChanged = projectId !== d.getActiveProjectId();
    let navToken: ReturnType<WorkspaceGenerationGuard["capture"]>;
    if (projectChanged) {
      const selectPromise = d.selectProject(
        projectId,
        false,
        false,
        false,
        null,
        false,
      );
      navToken = d.guard.capture("messageNavigation", "workspace");
      await selectPromise;
      if (
        !d.host.isConnected ||
        d.getActiveWorkspaceId() !== startWorkspaceId ||
        d.getActiveProjectId() !== projectId ||
        !d.guard.isCurrent(navToken)
      ) {
        return true;
      }
    } else {
      navToken = d.guard.begin("messageNavigation", "workspace");
    }

    this.pendingMessageId = messageId;
    this.pendingMessageSyncUrl = true;
    if (d.getActiveView() !== "messages") {
      d.switchView("messages", undefined, false);
      navToken = d.guard.capture("messageNavigation", "workspace");
    } else {
      d.render();
    }
    await this.ensureMessagesView();
    if (
      !d.host.isConnected ||
      d.getActiveWorkspaceId() !== startWorkspaceId ||
      d.getActiveProjectId() !== projectId ||
      d.getActiveView() !== "messages" ||
      !d.guard.isCurrent(navToken)
    ) {
      return true;
    }
    if (this.messagesCtrl && this.pendingMessageId) {
      const targetId = this.pendingMessageId;
      const syncUrl = this.pendingMessageSyncUrl;
      this.pendingMessageId = null;
      this.pendingMessageSyncUrl = false;
      this.messagesCtrl.openMessage(targetId, { syncUrl });
    }
    d.render();
    return true;
  }

  ensureFilesView(): Promise<void> {
    const d = this.deps;
    if (this.filesCtrl) {
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (wsId && proj) {
        this.filesCtrl.setContext({ workspaceId: wsId, project: proj });
        this.filesCtrl.refresh();
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("fl", async () => {
      const [mod] = await Promise.all([
        import("../project-files-view.js"),
        d.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const proj =
        d.data.projects.find((p) => p.id === d.getActiveProjectId()) ?? null;
      const wsId = d.getActiveWorkspaceId();
      if (
        d.getActiveView() !== "files" ||
        !wsId ||
        !proj ||
        this.filesCtrl
      ) {
        return;
      }
      this.filesCtrl = mod.renderProjectFilesView({
        i18n: d.host.i18n,
        workspaceId: wsId,
        project: proj,
        onOpenTask: (taskId) => void d.openTaskPane(taskId),
        onOpenNote: (noteId, projectId) =>
          void this.selectSearchNote({ id: noteId, projectId }),
      });
    });
  }

  mountFilesView(project: ProjectDto): HTMLElement | null {
    const d = this.deps;
    if (!this.filesCtrl) {
      void this.ensureFilesView();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.filesCtrl.setContext({ workspaceId: wsId, project });
    }
    this.filesCtrl.setI18n(d.host.i18n);
    return this.filesCtrl.element;
  }

  syncAiAvailabilityTargets(): void {
    const d = this.deps;
    const availability = d.data.aiAvailability;
    d.setPaneAiTaskSummaryEnabled(
      Boolean(
        availability?.enabled &&
          availability.configuredPurposes.includes("task_summary"),
      ),
    );
    const activeProjectId = d.getActiveProjectId();
    const activeWorkspaceId = d.getActiveWorkspaceId();
    if (this.overviewCtrl && activeProjectId && activeWorkspaceId) {
      const activeProj = d.data.projects.find((p) => p.id === activeProjectId);
      const uid = d.host.sessionProfile?.user.id;
      if (activeProj && uid) {
        this.overviewCtrl.setContext({
          workspaceId: activeWorkspaceId,
          project: activeProj,
          userId: uid,
          aiNoteDraftEnabled: Boolean(
            availability?.enabled &&
              availability.configuredPurposes.includes("note_draft"),
          ),
        });
      }
    }
    this.syncAutomationAiFn?.(
      Boolean(
        availability?.enabled &&
          availability.configuredPurposes.includes("automation_rule_draft"),
      ),
    );
    d.syncSearchPaletteLabels();
  }

  async selectSearchNote(
    item: Pick<WorkspaceSearchItemDto, "id" | "projectId">,
  ): Promise<void> {
    const d = this.deps;
    if (d.hasUnsavedTaskPane()) return;
    if (d.deferMyTaskLeave(() => void this.selectSearchNote(item))) return;
    d.syncUrlState(true);
    d.disposeTaskPane();
    d.setActiveTaskId(null);
    d.setHighlightedTaskId(null);
    const startWorkspaceId = d.getActiveWorkspaceId();
    const targetProjectId = (item.projectId as ProjectId | null) ?? null;
    const projectChanged = targetProjectId !== d.getActiveProjectId();

    let navToken: ReturnType<WorkspaceGenerationGuard["capture"]>;
    if (targetProjectId && projectChanged) {
      const selectPromise = d.selectProject(
        targetProjectId,
        false,
        false,
        false,
        null,
        false,
      );
      navToken = d.guard.capture("noteNavigation", "workspace");
      await selectPromise;
      if (
        !d.host.isConnected ||
        d.getActiveWorkspaceId() !== startWorkspaceId ||
        d.getActiveProjectId() !== targetProjectId ||
        !d.guard.isCurrent(navToken)
      ) {
        return;
      }
    } else {
      navToken = d.guard.begin("noteNavigation", "workspace");
      if (targetProjectId === null && projectChanged) {
        // Transition explicitly to workspace scope so the Knowledge controller
        // receives `projectId: null` and workspace-level `canWrite` permissions.
        d.cancelPendingProjectMutations();
        d.clearProjectViewTabs();
        d.setActiveProjectId(null);
        d.data.clearActiveProjectSnapshot();
        d.lifecycle.resetDevSettingsDrafts();
        d.tabs.activeCustomViewTabId = null;
        d.tabs.defaultAppliedForProject = null;
        d.clearFeedback();
        d.syncUrlState();
        d.syncRealtime();
      }
    }

    const mod = await import("../knowledge-view.js");
    if (
      !d.host.isConnected ||
      d.getActiveWorkspaceId() !== startWorkspaceId ||
      d.getActiveProjectId() !== targetProjectId ||
      !d.guard.isCurrent(navToken)
    ) {
      return;
    }
    if (projectChanged) {
      mod.resetKnowledgeView();
    }
    // Queue the requested note before any view switch/render so the newly
    // mounted controller opens it directly instead of auto-selecting another.
    mod.requestKnowledgeNote(item.id as NoteId);

    if (d.getActiveView() !== "notes") {
      d.switchView("notes", undefined, false);
      navToken = d.guard.capture("noteNavigation", "workspace");
    } else {
      d.render();
    }
    await this.ensureKnowledge();
    if (
      !d.host.isConnected ||
      d.getActiveWorkspaceId() !== startWorkspaceId ||
      d.getActiveProjectId() !== targetProjectId ||
      d.getActiveView() !== "notes" ||
      !d.guard.isCurrent(navToken)
    ) {
      return;
    }
    d.render();
  }

  renderProjectContent(options: {
    view: ShellView;
    viewKey: string;
    activeProject: ProjectDto | null;
    projectHeader: HTMLElement | null;
    placements: TaskPlacementDto[];
    userId: UserId;
    workspaceRole: WorkspaceRole | null;
  }): HTMLElement | null {
    const d = this.deps;
    const t = d.host.i18n.t;
    const {
      view,
      viewKey,
      activeProject,
      projectHeader,
      placements,
      userId,
      workspaceRole,
    } = options;
    const taskFilters = d.getTaskFilters();
    const activeTaskId = d.getActiveTaskId();

    if (view === "board") {
      if (activeProject && !this.renderBoardFn) {
        void this.ensureBoard();
        return loadingEl(t);
      }
      if (
        activeProject &&
        (d.data.tasksLoadedFor !== activeProject.id ||
          !d.data.boardFiltersLoaded ||
          !sameTaskFilters(d.data.boardFiltersLoaded, taskFilters))
      ) {
        // Never enable reordering against a previous tab's partial snapshot.
        return loadingEl(t);
      }
      if (activeProject && this.renderBoardFn) {
        return this.renderBoardFn({
          manageStatuses: d.statusManagerFor?.(activeProject),
          viewKey,
          feedback: d.completionFeedback,
          placements,
          project: activeProject,
          projectHeader,
          tasks: d.data.tasks,
          parents: d.data.boardParents,
          hasUnsavedTask: (id) =>
            d.getActiveTaskId() === id && d.hasUnsavedTaskPane(),
          customFields: d.data.customFields,
          fieldsUnavailable: d.data.fieldLoad === "failed",
          layoutLocked: d.tabs.layoutLocked,
          filters: taskFilters,
          onFiltersChange: (filters) => d.setTaskFilters(filters),
          onResetFilters: () => d.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
          i18n: d.host.i18n,
          loadError: d.data.taskLoadError,
          createError: d.lifecycle.taskCreateError,
          asOfDate: taskFilters.asOfDate,
          workspaceTimezone: d.data.workspaceSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
          selectedTaskId: activeTaskId,
          sections: d.data.sections,
          unsectioned: d.data.unsectioned,
          sectionsLoadError: d.data.sectionsLoadError,
          layout: d.tabs.activeViewLayout,
          onLayoutChange: (layout) => {
            if (d.getActiveProjectId() !== activeProject.id ||
                viewKey !== (d.tabs.activeCustomViewTabId ?? d.getActiveView())) return;
            void d.handleViewLayoutChange(layout);
          },
          onSaveAsView: !d.tabs.activeCustomViewTabId && !d.tabs.viewTabFormOpen
            ? layout => {
                if (d.getActiveProjectId() === activeProject.id && d.getActiveView() === "board" &&
                    !d.tabs.activeCustomViewTabId) d.tabs.openBoardSave(layout);
              }
            : undefined,
          onVisibleTaskIdsChange: (ids) => {
            d.data.visibleTaskIds = ids;
          },
          onQuickAddTask: (title, statusId, sectionId, initial) =>
            d.lifecycle.handleCreateTask(title, statusId, sectionId, undefined, initial?.customFields, {
              ...(initial?.assigneeId !== undefined && { assigneeId: initial.assigneeId }),
              ...(initial?.completed !== undefined && { completed: initial.completed }),
            }),
          onOpenShortcuts: () => d.openShortcutsDialog(),
          onSelectTask: (taskId) => void d.openTaskPane(taskId),
          onRefresh: () => {
            if (d.getActiveProjectId() === activeProject.id) void d.loadProjectData(activeProject.id);
          },
        });
      }
      return null;
    }

    if (isScheduleView(view)) {
      if (activeProject && !this.renderTimelineFn) {
        void this.ensureTimeline();
        return loadingEl(t);
      }
      if (activeProject && d.data.tasksLoadedFor !== activeProject.id) {
        // An empty, interactive toolbar would be replaced as soon as the first
        // task snapshot arrives, closing a palette or sort menu mid-action.
        return loadingEl(t);
      }
      if (activeProject && d.data.taskLoadError) {
        return alertBanner(d.data.taskLoadError)!;
      }
      if (activeProject && this.renderTimelineFn) {
        return this.renderTimelineFn({
          feedback: d.completionFeedback,
          placements,
          mode: view,
          onCalendarCreate: (date) =>
            d.lifecycle.openQuickCreate("task", date, "calendar"),
          timelinePreferenceKey: `prood:timeline:${userId}:${activeProject.id}`,
          selectedTaskId: activeTaskId,
          customFields: d.data.customFields,
          project: activeProject,
          tasks: d.data.tasks,
          sections: d.data.sections,
          unsectioned: d.data.unsectioned,
          sectionsLoadError: d.data.sectionsLoadError,
          workspaceTimezone: d.data.workspaceSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
          canWrite: canWriteProject(activeProject),
          i18n: d.host.i18n,
          filters: taskFilters,
          onFiltersChange: (filters) => d.setTaskFilters(filters),
          onResetFilters: () => d.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
          onOpenShortcuts: () => d.openShortcutsDialog(),
          onSelectTask: (taskId) => void d.openTaskPane(taskId),
          onTaskUpdated: (task) => d.handlePaneTaskSaved(task),
          onRefresh: () => {
            if (d.getActiveProjectId() === activeProject.id) {
              return d.loadProjectData(activeProject.id);
            }
          },
        });
      }
      return null;
    }

    if (view === "automation") {
      if (activeProject && !this.renderAutomationFn) {
        void this.ensureAutomation();
        return loadingEl(t);
      }
      if (activeProject && this.renderAutomationFn) {
        return this.renderAutomationFn({
          projectId: activeProject.id,
          workspaceId: d.getActiveWorkspaceId() ?? undefined,
          aiRuleDraftEnabled: Boolean(
            d.data.aiAvailability?.enabled &&
              d.data.aiAvailability.configuredPurposes.includes(
                "automation_rule_draft",
              ),
          ),
          currentUserId: userId,
          locale: d.host.i18n.getLocale(),
          t: (key, params) => d.host.i18n.t(key as MessageKey, params),
        });
      }
      this.disposeAutomation();
      return null;
    }

    if (view === "dev-flow") {
      if (activeProject && d.getActiveWorkspaceId()) {
        return this.mountDevFlowView(activeProject, userId) ?? loadingEl(t);
      }
      return null;
    }

    if (view === "overview") {
      if (activeProject && d.getActiveWorkspaceId()) {
        return this.mountOverviewView(activeProject, userId) ?? loadingEl(t);
      }
      return null;
    }

    if (view === "messages") {
      if (activeProject && d.getActiveWorkspaceId()) {
        return this.mountMessagesView(activeProject) ?? loadingEl(t);
      }
      return null;
    }

    if (view === "files") {
      if (activeProject && d.getActiveWorkspaceId()) {
        return this.mountFilesView(activeProject) ?? loadingEl(t);
      }
      return null;
    }

    if (view === "dashboard") {
      if (activeProject && !this.renderDashboardFn) {
        void this.ensureDashboard();
        return loadingEl(t);
      }
      if (activeProject && this.renderDashboardFn) {
        return this.renderDashboardFn({
          projectId: activeProject.id,
          t: (key, params) => d.host.i18n.t(key as MessageKey, params),
          onDrilldown: (filters) => d.setTaskFilters(filters, true),
        });
      }
      return null;
    }

    if (view === "notes") {
      const wsId = d.getActiveWorkspaceId();
      const wsRole = workspaceRole ?? "viewer";
      const canWrite = activeProject
        ? canWriteProject(activeProject)
        : wsRole === "admin" || wsRole === "member";
      if (wsId && !this.renderKnowledgeFn) {
        void this.ensureKnowledge();
        return loadingEl(t);
      }
      if (wsId && this.renderKnowledgeFn) {
        const historyNote = d.getHistoryNote();
        const node = this.renderKnowledgeFn({
          workspaceId: wsId,
          ...(historyNote && { initialNoteId: historyNote }),
          userId: d.host.sessionProfile?.user.id,
          projectName: (id) =>
            d.data.projects.find((project) => project.id === id)?.name,
          projectId: activeProject?.id ?? null,
          canWrite,
          aiNoteDraftEnabled: Boolean(
            d.data.aiAvailability?.enabled &&
              d.data.aiAvailability.configuredPurposes.includes("note_draft"),
          ),
          locale: d.host.i18n.getLocale(),
          t: (key, params) => d.host.i18n.t(key as MessageKey, params),
          onOpenTask: (taskId) => d.openTaskPane(taskId),
        });
        d.clearHistoryNote();
        return node;
      }
      return null;
    }

    // Default: task list view
    if (activeProject && !this.renderTaskListFn) {
      void this.ensureTaskList();
      return loadingEl(t);
    }
    if (activeProject && this.renderTaskListFn) {
      // The field manager may outlive this render, including a live tab refresh.
      const listTab = d.tabs.viewTabs.find(
        (tab) => tab.id === d.tabs.activeCustomViewTabId,
      );
      const tabVersion = listTab?.version;
      return this.renderTaskListFn({
        currentUserId: userId,
        manageStatuses: d.statusManagerFor?.(activeProject),
        fieldViewKey: [userId, activeProject.id, viewKey].join(":"),
        hasPendingPaneField: (id) => d.hasPendingPaneField(id),
        onViewFiltersCleared: () => {
          d.tabs.viewTabsLoadedFor = null;
        },
        canManageFields:
          (d.data.activeDevSettings?.canManage ??
            (workspaceRole === "admin" || activeProject.myRole === "admin")) &&
          !activeProject.archivedAt &&
          !activeProject.deletedAt,
        fieldLoad: d.data.fieldLoad,
        canShareFields:
          d.data.fieldLoad === "ready" &&
          !!listTab &&
          canWriteProject(activeProject),
        feedback: d.completionFeedback,
        project: activeProject,
        projectHeader,
        tasks: d.data.tasks,
        placements,
        customFields: d.data.customFields,
        i18n: d.host.i18n,
        draftTitle: d.lifecycle.taskTitleDraft,
        draftStatusId: d.lifecycle.taskStatusDraft,
        draftTaskKind: d.lifecycle.taskKindDraft,
        creating: d.lifecycle.creatingTask,
        createError: d.lifecycle.taskCreateError,
        createNotice: d.lifecycle.taskCreateNotice,
        loadError: d.data.taskLoadError,
        highlightedTaskId: d.getHighlightedTaskId(),
        filters: taskFilters,
        asOfDate:
          taskFilters.asOfDate ||
          d.data.lastAppliedAsOfDate ||
          resolveWorkspaceTodayIso(d.data.workspaceSettings?.timezone),
        workspaceTimezone: d.data.workspaceSettings?.timezone,
        selectedTaskId: activeTaskId,
        sections: d.data.sections,
        unsectioned: d.data.unsectioned,
        sectionsLoadError: d.data.sectionsLoadError,
        layout: d.tabs.activeViewLayout,
        onLayoutChange: (layout, saved) => {
          if (
            viewKey !== (d.tabs.activeCustomViewTabId ?? d.getActiveView()) ||
            d.getActiveProjectId() !== activeProject.id
          ) {
            return;
          }
          if (!saved) void d.handleViewLayoutChange(layout);
          else if (tabVersion !== undefined) {
            void d.handleViewLayoutChange(layout, { saved, tabVersion });
          }
        },
        revealTaskId:
          activeTaskId && activeTaskId !== d.getTaskPaneTaskId()
            ? activeTaskId
            : undefined,
        onVisibleTaskIdsChange: (ids) => {
          d.data.visibleTaskIds = ids;
          d.updatePaneNavigation();
        },
        onRefresh: () => {
          if (d.getActiveProjectId() === activeProject.id) {
            return d.loadProjectData(activeProject.id);
          }
        },
        onListTaskSaved: (task) => {
          if (d.getActiveProjectId() !== activeProject.id) return;
          if (d.data.shouldFilterTasksForActiveView()) {
            void d.loadProjectData(activeProject.id);
            return;
          }
          const existing = d.data.tasks.find((item) => item.id === task.id);
          if (existing && existing.version >= task.version) return;
          d.data.tasks = existing
            ? d.data.tasks.map((item) => (item.id === task.id ? task : item))
            : [...d.data.tasks, task];
          if (task.parentTaskId && d.getTaskPaneTaskId() === task.parentTaskId) {
            const parent = d.data.tasks.find(
              (item) => item.id === task.parentTaskId,
            );
            if (parent) d.reconcilePaneTask(parent, d.data.tasks);
          }
          d.render();
        },
        onOpenShortcuts: () => d.openShortcutsDialog(),
        onFiltersChange: (filters) => d.setTaskFilters(filters),
        onResetFilters: () => d.setTaskFilters({ ...DEFAULT_TASK_FILTERS }),
        onSelectTask: (taskId) => void d.openTaskPane(taskId),
        onDraftChange: (title: string, statusId: StatusId | "", taskKind?: TaskKind) => {
          d.lifecycle.taskTitleDraft = title;
          d.lifecycle.taskStatusDraft = statusId;
          if (taskKind !== undefined) {
            d.lifecycle.taskKindDraft = taskKind;
          }
        },
        onSubmitCreate: (
          title: string,
          statusId: StatusId | null,
          taskKind?: TaskKind,
          customFields?: Record<string, import("@prood/domain").CustomFieldValue>,
          sectionId?: SectionId | null,
        ) =>
          void d.lifecycle.handleCreateTask(
            title,
            statusId,
            sectionId,
            taskKind,
            customFields,
          ),
        getTaskTemplates: () => d.templates.taskTemplates,
        selectedTaskTemplateId: d.templates.selectedTaskTemplateId,
        applyingTaskTemplate: d.templates.applyingTaskTemplate,
        onTaskTemplateChange: (tplId: TaskTemplateId | "") => {
          d.templates.selectedTaskTemplateId = tplId;
        },
        onApplyTaskTemplate: (tplId: TaskTemplateId) =>
          void d.templates.handleApplyTaskTemplate(tplId),
      });
    }
    return null;
  }

  resetViewSingletons(): void {
    this.resetTaskListStateFn?.();
    this.resetBoardViewStateFn?.();
    invalidateProjectMembersCache();
  }

  disposeAutomation(): void {
    this.disposeAutomationFn?.();
  }

  clearWorkspaceControllers(): void {
    this.devFlowCtrl?.destroy();
    this.devFlowCtrl = null;
    this.overviewCtrl?.destroy();
    this.overviewCtrl = null;
    this.messagesCtrl?.destroy();
    this.messagesCtrl = null;
    this.pendingMessageId = null;
    this.pendingMessageSyncUrl = false;
    this.filesCtrl?.destroy();
    this.filesCtrl = null;
  }

  destroy(): void {
    this.disposeAutomation();
    this.clearWorkspaceControllers();
  }
}
