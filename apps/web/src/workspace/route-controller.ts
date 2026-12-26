import type { NoteId, ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import type { ShellView } from "../shell-views.js";
import { buildSyncedUrlHref, parseRouteState, type ParsedRouteState } from "./routing.js";
import type { ProodShellElement } from "../shell.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { WorkspaceNavigation } from "./navigation.js";
import type { ViewTabsController } from "./view-tabs-controller.js";
import type { ProjectViewsHost } from "./project-views-host.js";
import type { WorkbenchHost } from "./personal-host.js";
import type { WorkspaceUtilityHost } from "./workspace-utility-host.js";
import type { TaskPaneHost } from "./task-pane-host.js";
import type { ProjectDataController } from "./project-data-controller.js";

export interface RouteContext {
  readonly host: ProodShellElement;
  readonly guard: WorkspaceGenerationGuard;
  readonly navigation: WorkspaceNavigation;
  readonly tabs: ViewTabsController;
  readonly projectViews: ProjectViewsHost;
  readonly workbenchHost: WorkbenchHost;
  readonly utilityHost: WorkspaceUtilityHost;
  readonly paneHost: TaskPaneHost;
  readonly data: ProjectDataController;
  readonly activeWorkspaceId: WorkspaceId | null;
  readonly activeProjectId: ProjectId | null;
  activeTaskId: TaskPublicId | null;
  activeView: ShellView;
  historyNote: NoteId | undefined;
  taskFilters: TaskFilterState;
  routeExplicitView: boolean;
  leavePortfolio(): boolean;
  isSpecialRoute(): boolean;
  beginNavigationTransition(): void;
  syncRealtime(): void;
  ensureActiveView(): void;
  loadProjectData(id: ProjectId): void;
  loadWorkspaceData(id: WorkspaceId): Promise<void>;
  openTaskPane(id: TaskPublicId): void;
  render(): void;
  changeWorkspace(id: WorkspaceId, route: ParsedRouteState): void;
  clearProject(): void;
  selectRouteProject(id: ProjectId, route: ParsedRouteState): Promise<void>;
}

export function handleWorkspacePop(ctx: RouteContext, apply: (note?: NoteId) => void): void {
  const root = ctx.host.ensureMountNodes?.();
  if (!root) {
    if (ctx.leavePortfolio()) apply();
    return;
  }
  let returnedToList = false;
  ctx.navigation.pop(
    root,
    () => {
      if (ctx.activeView === "portfolios" && ctx.utilityHost.portfoliosCtrl?.backToItemList()) {
        returnedToList = true;
        return null;
      }
      // Let navigation.pop roll back to the draft's history entry on
      // cancellation. Replacing the target URL would erase the previous page.
      if (ctx.host.signingOut || !ctx.leavePortfolio()) return Promise.resolve(false);
      const pane = ctx.paneHost.taskPane;
      // A tab change can temporarily hide the editor (e.g. Settings).
      // Returning to the same mounted task does not abandon its draft.
      const target = parseRouteState();
      if (pane && target.taskId === ctx.paneHost.taskPaneTaskId &&
        target.taskId === ctx.activeTaskId && target.projectId === ctx.activeProjectId &&
        target.workspaceId === ctx.activeWorkspaceId) {
        return pane.canChangeView() ? ctx.workbenchHost.confirmMyTaskLeave() : Promise.resolve(false);
      }
      const leave = pane?.confirmLeave("history");
      if (leave) return leave.then(async (allowed) => {
        if (ctx.paneHost.taskPane !== pane) return false;
        if (!allowed) {
          syncWorkspaceUrl(ctx);
          return false;
        }
        const workbench = ctx.workbenchHost.confirmMyTaskLeave();
        if (workbench && !await workbench) return false;
        if (ctx.paneHost.taskPane !== pane) return false;
        ctx.paneHost.dispose();
        return true;
      });
      return ctx.workbenchHost.confirmMyTaskLeave();
    },
    (note) => { if (!returnedToList) apply(note); },
  );
}

export function applyWorkspaceRoute(ctx: RouteContext, note?: NoteId): void {
  if (
    ctx.host.authState !== "authenticated" ||
    !ctx.host.sessionProfile
  ) {
    return;
  }
  const memberships = ctx.host.sessionProfile.memberships;
  if (memberships.length === 0) return;
  const route = parseRouteState();
  ctx.routeExplicitView = route.explicitView;
  const targetWs =
    memberships.find(
      (membership) => membership.workspaceId === route.workspaceId,
    )?.workspaceId ?? memberships[0]!.workspaceId;
  const previousView = ctx.activeView;
  ctx.workbenchHost.personalViews.enter(
    ctx.host.sessionProfile.user.id,
    targetWs,
    new URLSearchParams(window.location.search),
  );
  const previousTaskId = ctx.activeTaskId;
  ctx.beginNavigationTransition();
  ctx.activeView = route.view;
  if (route.view === "portfolios" && targetWs === ctx.activeWorkspaceId) {
    ctx.utilityHost.portfoliosCtrl?.restoreRoute(
      new URLSearchParams(window.location.search),
    );
  }
  if (route.view === "messages") {
    ctx.projectViews.setPendingMessageId(route.messageId);
  }
  ctx.historyNote = route.view === "notes" ? note : undefined;
  ctx.taskFilters = route.filters;
  ctx.activeTaskId = route.taskId;
  ctx.tabs.activeCustomViewTabId = route.customViewTabId;
  const tab = ctx.tabs.viewTabs.find(
    (item) => item.id === route.customViewTabId,
  );
  ctx.tabs.activeViewLayout = tab ? ctx.tabs.resolveTabLayout(tab) : {};
  if (targetWs !== ctx.activeWorkspaceId) {
    ctx.changeWorkspace(targetWs, route);
    ctx.tabs.activeCustomViewTabId = route.customViewTabId;
    ctx.activeTaskId = route.taskId;
    ctx.taskFilters = route.filters;
    ctx.tabs.allowDefaultViewTab =
      !route.explicitView && route.customViewTabId === null;
    ctx.tabs.defaultAppliedForProject = null;
    const taskToOpen = route.taskId;
    const loadPromise = ctx.loadWorkspaceData(targetWs);
    const routeToken = ctx.guard.begin("routeNavigation", "workspace");
    void loadPromise.then(() => {
      if (
        taskToOpen &&
        ctx.guard.isCurrent(routeToken) &&
        ctx.activeWorkspaceId === targetWs &&
        ctx.activeTaskId === taskToOpen &&
        !ctx.paneHost.taskPane
      ) {
        void ctx.openTaskPane(taskToOpen);
      }
    });
    return;
  }
  if (route.view === "notes" && !route.projectId && ctx.activeProjectId) {
    ctx.clearProject();
    ctx.syncRealtime();
  }
  if (
    route.projectId &&
    route.projectId !== ctx.activeProjectId &&
    ctx.data.projects.some((project) => project.id === route.projectId)
  ) {
    const taskToOpen = route.taskId;
    ctx.taskFilters = route.filters;
    ctx.tabs.allowDefaultViewTab =
      !route.explicitView && route.customViewTabId === null;
    ctx.tabs.defaultAppliedForProject = null;
    const selectPromise = ctx.selectRouteProject(route.projectId, route);
    const routeToken = ctx.guard.begin("routeNavigation", "project");
    void selectPromise.then(() => {
      if (
        taskToOpen &&
        ctx.guard.isCurrent(routeToken) &&
        ctx.activeProjectId === route.projectId &&
        !ctx.paneHost.taskPane
      ) {
        void ctx.openTaskPane(taskToOpen);
      }
    });
    if (previousView !== "audit" && route.view === "audit") {
      void ctx.utilityHost.ensureAuditViewer(true);
    }
    if (previousView !== "portfolios" && route.view === "portfolios") {
      void ctx.utilityHost.ensurePortfoliosView(true);
    }
    return;
  }
  void ctx.ensureActiveView();
  if (previousView !== "audit" && route.view === "audit") {
    void ctx.utilityHost.ensureAuditViewer(true);
  }
  if (previousView !== "portfolios" && route.view === "portfolios") {
    void ctx.utilityHost.ensurePortfoliosView(true);
  }
  if (ctx.activeProjectId) void ctx.loadProjectData(ctx.activeProjectId);
  if (route.taskId && (route.taskId !== previousTaskId || !ctx.paneHost.taskPane)) {
    ctx.render();
    void ctx.openTaskPane(route.taskId);
  } else if (!route.taskId && previousTaskId && ctx.paneHost.taskPane) {
    ctx.paneHost.closeTaskPane();
  } else {
    ctx.render();
  }
}

export function syncWorkspaceUrl(ctx: RouteContext, push = false): void {
  if (
    typeof window === "undefined" ||
    ctx.isSpecialRoute() ||
    !ctx.activeWorkspaceId ||
    !window.history?.replaceState
  ) {
    return;
  }
  const nextHref = buildSyncedUrlHref(window.location, {
    workload: ctx.utilityHost.portfoliosCtrl?.routePeriod,
    portfolio: ctx.utilityHost.portfoliosCtrl?.routeScope,
    workspaceId: ctx.activeWorkspaceId,
    projectId: ctx.activeProjectId,
    view: ctx.activeView,
    customViewTabId: ctx.tabs.activeCustomViewTabId,
    taskId: ctx.activeTaskId,
    filters: ctx.taskFilters,
  });
  const root = ctx.host.ensureMountNodes();
  if (root) {
    ctx.navigation.sync(
      root,
      ctx.workbenchHost.personalViews.sync(ctx.activeView, nextHref),
      push,
    );
  }
}
