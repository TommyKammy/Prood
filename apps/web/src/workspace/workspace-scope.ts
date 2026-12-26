import { resolveProjectTabs, type ProjectId, type ProjectViewTabId, type TaskPublicId, type UserId, type WorkspaceId } from "@prood/domain";
import { recordUserRecent, type TaskFilterState } from "../api.js";
import type { ShellView } from "../shell-views.js";
import { invalidateProjectMembersCache } from "../task-api.js";
import { DEFAULT_TASK_FILTERS, hasActiveTaskFilters } from "./routing.js";
import type { ProodShellElement } from "../shell.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { ViewTabsController } from "./view-tabs-controller.js";
import type { ProjectViewsHost } from "./project-views-host.js";
import type { WorkbenchHost } from "./personal-host.js";
import type { WorkspaceUtilityHost } from "./workspace-utility-host.js";
import type { TaskPaneHost } from "./task-pane-host.js";
import type { ProjectDataController } from "./project-data-controller.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import type { TemplatesController } from "./templates-controller.js";
import type { ProjectHeader } from "../project-header.js";
import type { WorkspaceRealtimeBridge } from "./realtime-bridge.js";
import type { ShellChromeRenderer } from "./shell-chrome-renderer.js";

export interface ScopeContext {
  readonly host: ProodShellElement;
  readonly guard: WorkspaceGenerationGuard;
  readonly tabs: ViewTabsController;
  readonly projectViews: ProjectViewsHost;
  readonly workbenchHost: WorkbenchHost;
  readonly utilityHost: WorkspaceUtilityHost;
  readonly paneHost: TaskPaneHost;
  readonly data: ProjectDataController;
  readonly lifecycle: ProjectLifecycleController;
  readonly templates: TemplatesController;
  readonly projectHeader: ProjectHeader;
  readonly realtimeBridge: WorkspaceRealtimeBridge;
  readonly chrome: ShellChromeRenderer;
  activeWorkspaceId: WorkspaceId | null;
  activeProjectId: ProjectId | null;
  activeTaskId: TaskPublicId | null;
  activeView: ShellView;
  taskFilters: TaskFilterState;
  routeExplicitView: boolean;
  activeUserId: UserId | null;
  liveNotice: string;
  highlightedTaskId: TaskPublicId | null;
  statusEditor: HTMLDialogElement | undefined;
  leavePortfolio(): boolean;
  beginNavigationTransition(): void;
  syncRealtime(): void;
  render(): void;
  clearProjectViewTabs(): void;
  loadProjectData(id: ProjectId): Promise<void>;
  loadWorkspaceData(id: WorkspaceId): Promise<void>;
  syncUrlState(push: boolean): void;
}

export interface ProjectResetOptions {
  switchToList?: boolean;
  preserveHighlight?: boolean;
  keepFilters?: boolean;
  preserveView?: boolean;
  customViewTabId?: ProjectViewTabId | null;
}

export function createWorkspaceScope(ctx: ScopeContext) {
  function cancelPendingProjectMutations(): void {
    ctx.guard.invalidateProjectMutations();
    ctx.lifecycle.clearPendingProjectMutations();
    ctx.templates.clearPendingMutations();
    ctx.tabs.clearPendingMutations();
  }

  function cancelPendingWorkspaceMutations(): void {
    ctx.guard.invalidateWorkspaceMutations();
    ctx.lifecycle.clearPendingWorkspaceMutations();
    ctx.templates.clearPendingMutations();
    ctx.tabs.clearPendingMutations();
  }

  function clearWorkspaceScopedData(): void {
    ctx.workbenchHost.clearWorkspaceData();
    ctx.projectHeader.reset();
    ctx.beginNavigationTransition();
    ctx.guard.bumpOp("projectData");
    ctx.utilityHost.clearWorkspaceControllers();
    ctx.projectViews.clearWorkspaceControllers();
    ctx.paneHost.dispose();
    ctx.activeTaskId = null;
    ctx.taskFilters = { ...DEFAULT_TASK_FILTERS };
    ctx.realtimeBridge.clearPendingEvents();
    ctx.activeProjectId = null;
    ctx.data.clearWorkspaceData();
    ctx.tabs.clearPendingLayoutSaveState();
    ctx.tabs.activeViewLayout = {};
    ctx.lifecycle.clearWorkspaceData();
    ctx.templates.clearWorkspaceData();
    ctx.highlightedTaskId = null;
    ctx.lifecycle.clearFeedback();
    ctx.liveNotice = "";
    ctx.utilityHost.resetDialogs();
  }

  function resetWorkspaceState(): void {
    ctx.paneHost.clearCommentDrafts();
    cancelPendingWorkspaceMutations();
    ctx.realtimeBridge.close();
    ctx.guard.invalidateWorkspace();
    ctx.activeWorkspaceId = null;
    ctx.activeView = "list";
    clearWorkspaceScopedData();
    ctx.tabs.resetWorkspace();
    ctx.utilityHost.destroyDialogs();
    ctx.chrome.removeShortcutsDialog();
  }

  // Direct selection and history must discard the same workspace-local data.
  // Comment drafts remain available until a session or identity reset.
  function changeWorkspace(workspaceId: WorkspaceId): void {
    cancelPendingWorkspaceMutations();
    clearWorkspaceScopedData();
    ctx.guard.invalidateWorkspace();
    ctx.activeWorkspaceId = workspaceId;
    ctx.tabs.resetWorkspace();
    ctx.tabs.defaultAppliedForProject = null;
  }

  async function selectWorkspace(workspaceId: WorkspaceId): Promise<void> {
    if (workspaceId === ctx.activeWorkspaceId) return;
    const restoreSelection = () => {
      const select = ctx.host.querySelector<HTMLSelectElement>("[data-workspace-select]");
      if (select) select.value = ctx.activeWorkspaceId ?? "";
    };
    if (!ctx.leavePortfolio() ||
      ctx.workbenchHost.deferMyTaskLeave(
        () => void selectWorkspace(workspaceId),
      )
    ) {
      restoreSelection();
      return;
    }
    if (ctx.paneHost.taskPane?.blocksNavigation() && !await flushTaskForNavigation()) {
      restoreSelection();
      return;
    }
    changeWorkspace(workspaceId);
    ctx.workbenchHost.personalViews.enter(
      ctx.activeUserId!,
      workspaceId,
      new URLSearchParams(),
    );
    ctx.syncUrlState(true);
    await ctx.loadWorkspaceData(workspaceId);
  }

  function resetProjectScopedState(options?: ProjectResetOptions): void {
    const switchToList = options?.switchToList ?? false;
    const preserveHighlight = options?.preserveHighlight ?? false;
    const keepFilters = options?.keepFilters ?? false;
    const preserveView = options?.preserveView ?? false;
    const customViewTabId = options?.customViewTabId ?? null;
    ctx.statusEditor?.close();
    cancelPendingProjectMutations();
    ctx.guard.invalidateProject();
    ctx.projectHeader.reset();
    invalidateProjectMembersCache();
    ctx.clearProjectViewTabs();
    ctx.data.clearActiveProjectSnapshot();
    ctx.data.visibleTaskIds = null;
    ctx.liveNotice = "";
    ctx.utilityHost.searchPalette?.reset();
    ctx.lifecycle.resetDevSettingsDrafts();
    ctx.paneHost.dispose();
    ctx.activeTaskId = null;
    ctx.tabs.activeCustomViewTabId = customViewTabId;
    ctx.tabs.defaultAppliedForProject = null;
    if (
      (ctx.taskFilters.status !== "" ||
        (ctx.taskFilters.section ?? "") !== "" ||
        (ctx.taskFilters.cf !== undefined && ctx.taskFilters.cf.length > 0)) &&
      !keepFilters
    ) {
      const {
        section: _clearedSection,
        cf: _clearedCf,
        ...restFilters
      } = ctx.taskFilters;
      ctx.taskFilters = { ...restFilters, status: "" };
    }
    if (!preserveHighlight) ctx.highlightedTaskId = null;
    ctx.tabs.allowDefaultViewTab =
      !preserveView &&
      ctx.activeView !== "settings" &&
      !switchToList &&
      !keepFilters &&
      customViewTabId === null;
    if (!preserveView) {
      ctx.routeExplicitView = false;
    }
  }

  async function flushTaskForNavigation(): Promise<boolean> {
    const pane = ctx.paneHost.taskPane;
    if (!pane) return true;
    const saved = await pane.flushEdits();
    if (ctx.paneHost.taskPane !== pane) return false;
    if (saved && !pane.blocksNavigation()) return true;
    ctx.liveNotice = ctx.host.i18n.t("taskPane.unsavedBlocked");
    ctx.render();
    return false;
  }

  async function selectProject(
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
      ctx.workbenchHost.deferMyTaskLeave(
        () =>
          void selectProject(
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
    if (switchToList && !ctx.leavePortfolio()) return;
    const destination =
      openDefault && projectId === ctx.activeProjectId && !ctx.activeTaskId
        ? (resolveProjectTabs(
            ctx.tabs.viewTabs,
            ctx.tabs.tabSettings?.personal,
            ctx.tabs.tabSettings?.shared,
          ).defaultKey ?? "list")
        : "list";
    const changed =
      projectId !== ctx.activeProjectId ||
      preserveHighlight ||
      (switchToList &&
        (ctx.tabs.activeCustomViewTabId ?? ctx.activeView) !== destination) ||
      (openDefault &&
        ctx.tabs.activeCustomViewTabId === null &&
        hasActiveTaskFilters(ctx.taskFilters));
    if (projectId !== ctx.activeProjectId) {
      if (ctx.paneHost.taskPane?.blocksNavigation() && !await flushTaskForNavigation()) return;
      resetProjectScopedState({
        switchToList,
        preserveHighlight,
        keepFilters,
        customViewTabId,
      });
    }
    ctx.activeProjectId = projectId;
    if (switchToList) {
      ctx.beginNavigationTransition();
      ctx.activeView = "list";
      ctx.tabs.activeCustomViewTabId = null;
      ctx.tabs.allowDefaultViewTab = false;
    }
    if (openDefault) {
      ctx.taskFilters = { ...DEFAULT_TASK_FILTERS };
      ctx.tabs.activeViewLayout = {};
      ctx.routeExplicitView = false;
      ctx.tabs.allowDefaultViewTab = true;
      ctx.tabs.defaultAppliedForProject = null;
    }
    ctx.lifecycle.clearFeedback();
    ctx.syncUrlState(push && changed);
    ctx.syncRealtime();
    ctx.render();
    if (ctx.activeWorkspaceId) {
      ctx.lifecycle.lastRecordedRecentProjectId = projectId;
      void recordUserRecent(ctx.activeWorkspaceId, {
        targetType: "project",
        targetId: projectId,
      });
    }
    await ctx.loadProjectData(projectId);
  }

  return {
    cancelPendingProjectMutations, cancelPendingWorkspaceMutations,
    clearWorkspaceScopedData, resetWorkspaceState, resetProjectScopedState,
    changeWorkspace, selectWorkspace, selectProject,
  };
}
