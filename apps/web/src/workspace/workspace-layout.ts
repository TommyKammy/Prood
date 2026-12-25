import type { MeResponse, ProjectDto } from "@prood/contracts";
import type { ProjectId, WorkspaceId, WorkspaceRole } from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import { alertBanner, el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { ProjectHeader } from "../project-header.js";
import type { ShellView } from "../shell-views.js";
import { invalidateProjectMembersCache } from "../task-api.js";
import type { WorkbenchHost } from "./personal-host.js";
import type { PreferencesController } from "./preferences-controller.js";
import type { ProjectDataController } from "./project-data-controller.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import type { ProjectViewsHost } from "./project-views-host.js";
import { isProjectView, isWorkbenchView } from "./routing.js";
import { loadingEl } from "./runtime-context.js";
import type { ViewTabsController } from "./view-tabs-controller.js";
import type { WorkspaceUtilityHost } from "./workspace-utility-host.js";

interface LayoutContext {
  i18n: I18nInstance;
  user: MeResponse["user"];
  workspaceId: WorkspaceId | null;
  workspaceRole: WorkspaceRole | null;
  project: ProjectDto | null;
  view: ShellView;
  viewKey: string;
  liveNotice: string;
  prefs: Pick<PreferencesController, "sidebarWidth" | "sidebarCollapsed">;
  data: Pick<ProjectDataController,
    "projects" | "placements" | "loadingWorkspace" | "workspaceLoadError" |
    "activeDevSettings" | "shouldFilterTasksForActiveView">;
  lifecycle: Pick<ProjectLifecycleController,
    "settingsCategory" | "savingProjectSettings" | "projEditDirty" | "favorites" | "handleToggleFavorite">;
  tabs: Pick<ViewTabsController, "renderViewTabs">;
  header: Pick<ProjectHeader, "render" | "reset">;
  workbench: Pick<WorkbenchHost, "personalFor" | "renderWorkbench">;
  utilities: Pick<WorkspaceUtilityHost, "mountAuditViewer" | "mountPortfoliosView" | "renderSettingsSection">;
  views: Pick<ProjectViewsHost, "renderProjectContent" | "disposeAutomation">;
  getTaskFilters(): TaskFilterState;
  setTaskFilters(filters: TaskFilterState): void;
  openSettings(): void;
  refreshWorkspace(workspaceId: WorkspaceId, projectId?: ProjectId): void;
  renderSidebar(): HTMLElement;
}

function appendProjectChrome(content: HTMLElement, ctx: LayoutContext): HTMLElement | null {
  const { project, view, workspaceRole, header, lifecycle, data, i18n } = ctx;
  if (!project || !isProjectView(view)) {
    header.reset();
    return null;
  }

  content.appendChild(ctx.tabs.renderViewTabs(project));
  const filters = ctx.getTaskFilters();
  if (data.shouldFilterTasksForActiveView() && (filters.status || filters.cycle || filters.cf?.length)) {
    content.append(
      el("div", { cls: "prood-placement-hint" },
        el("span", { text: i18n.t("placement.excluded") }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: i18n.t("filter.reset"),
          on: {
            click: () => ctx.setTaskFilters({ ...ctx.getTaskFilters(), status: "", cycle: "", cf: [] }),
          },
        }),
      ),
    );
  }

  const element = header.render({
    project,
    viewKey: ctx.viewKey,
    i18n,
    canManage: !lifecycle.savingProjectSettings && !lifecycle.projEditDirty &&
      (data.activeDevSettings?.canManage ?? (workspaceRole === "admin" || project.myRole === "admin")),
    currentUserId: ctx.user.id,
    workspaceRole,
    favorite: lifecycle.favorites.some(item => item.targetType === "project" && item.targetId === project.id),
    onFavorite: current => void lifecycle.handleToggleFavorite("project", project.id, current),
    onSettings: ctx.openSettings,
    onSaved: () => ctx.refreshWorkspace(project.workspaceId, project.id),
    onShareChanged: () => {
      invalidateProjectMembersCache(project.id);
      ctx.refreshWorkspace(project.workspaceId);
    },
  });
  // List and board place the header inside their own toolbar.
  if (view !== "list" && view !== "board") content.appendChild(element);
  return element;
}

function renderActiveView(ctx: LayoutContext, projectHeader: HTMLElement | null): HTMLElement | null {
  const { data, i18n, project, user, workspaceId, workspaceRole, view, utilities } = ctx;
  const t = i18n.t;
  if (data.workspaceLoadError) return alertBanner(data.workspaceLoadError);
  if (data.loadingWorkspace && data.projects.length === 0) return loadingEl(t);

  if (isWorkbenchView(view)) {
    if (workspaceId) return ctx.workbench.renderWorkbench(view, workspaceId, workspaceRole, user.id, i18n);
  } else if (view === "audit") {
    return utilities.mountAuditViewer() ?? loadingEl(t);
  } else if (view === "portfolios") {
    return utilities.mountPortfoliosView(workspaceRole, user.id) ?? loadingEl(t);
  } else if (view === "settings") {
    return utilities.renderSettingsSection({ user, workspaceRole, activeProject: project });
  } else if (!project && view !== "notes") {
    return el("section", { cls: "prood-empty" }, el("p", { text: t("project.selectPrompt") }));
  }

  const placements = data.placements.filter(placement =>
    placement.projectId === project?.id && data.projects.some(source =>
      source.id === placement.sourceProjectId && !source.archivedAt && !source.deletedAt,
    ),
  );
  return ctx.views.renderProjectContent({
    view,
    viewKey: ctx.viewKey,
    activeProject: project,
    projectHeader,
    placements,
    userId: user.id,
    workspaceRole,
  });
}

export function appendWorkspaceLayout(main: HTMLElement, ctx: LayoutContext): void {
  const { view, prefs, workspaceId } = ctx;
  const content = el("div", { cls: "prood-content-pane" });
  if (workspaceId) content.append(ctx.workbench.personalFor(ctx.user.id, workspaceId).element);
  if (view !== "settings") ctx.lifecycle.settingsCategory = "general";
  if (view !== "automation" || !ctx.project) ctx.views.disposeAutomation();

  const header = appendProjectChrome(content, ctx);
  const body = renderActiveView(ctx, header);
  if (body) content.appendChild(body);

  main.append(
    el("div", {
      cls: "prood-workspace-layout",
      attrs: {
        "data-sidebar-width": prefs.sidebarWidth,
        "data-sidebar-collapsed": String(prefs.sidebarCollapsed),
      },
    },
      ctx.renderSidebar(),
      view === "list" || view === "timeline" ? el("div", { cls: "prood-list-space" }, content) : content,
    ),
    el("div", {
      cls: "prood-sr-only",
      attrs: { "aria-live": "polite", "aria-atomic": "true", "data-live-region": true },
      text: ctx.liveNotice,
    }),
  );
}
