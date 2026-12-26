import type { ProjectId, WorkspaceId } from "@prood/domain";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import type { WorkbenchHost } from "./personal-host.js";
import type { PreferencesController } from "./preferences-controller.js";
import type { ProjectDataController } from "./project-data-controller.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import type { WorkspaceRenderState } from "./render-state.js";
import { isProjectView } from "./routing.js";
import type { LazyModuleLoader } from "./runtime-context.js";
import type { ShellChromeRenderer } from "./shell-chrome-renderer.js";
import type { TemplatesController } from "./templates-controller.js";

interface SidebarDeps {
  host: ProodShellElement;
  chrome: Pick<ShellChromeRenderer, "renderSidebarPlaceholder">;
  lazyLoader: LazyModuleLoader;
  renderState: WorkspaceRenderState;
  data: Pick<ProjectDataController, "projects" | "workspaceSettings">;
  lifecycle: ProjectLifecycleController;
  prefs: PreferencesController;
  templates: Pick<TemplatesController, "projectTemplates">;
  workbench: Pick<WorkbenchHost, "unreadInboxCount" | "deferMyTaskLeave">;
  getWorkspaceId(): WorkspaceId | null;
  getProjectId(): ProjectId | null;
  getView(): ShellView;
  onSelectView(view: ShellView): void;
  onSelectProject(projectId: ProjectId): void;
  onOpenSearch(): void;
  onOpenInvite(): void;
  onSignOut(): void;
  onToggleSidebar(): void;
  onSidebarWidthCommit(width: number): void;
}

export class WorkspaceSidebar {
  private sidebarMod: typeof import("../project-sidebar.js") | null = null;
  private mobile?: MediaQueryList;

  constructor(private readonly deps: SidebarDeps) {}

  attach(signal: AbortSignal): void {
    this.mobile = window.matchMedia?.("(max-width: 760px)");
    this.mobile?.addEventListener("change", () => this.refresh(), { signal });
  }

  ensure(): Promise<void> {
    if (this.sidebarMod) return Promise.resolve();
    return this.deps.lazyLoader.load("sb", async () => {
      const [mod] = await Promise.all([
        import("../project-sidebar.js"),
        this.deps.host.ensureViewMessages(this.deps.host.sessionProfile?.preferences?.locale ?? undefined),
      ]);
      this.sidebarMod = mod;
    });
  }

  refresh(): void {
    const { host, renderState } = this.deps;
    const current = host.ensureMountNodes()?.querySelector<HTMLElement>(".prood-sidebar");
    if (!current || !this.sidebarMod) return;
    const restoreState = renderState.captureSidebar(current);
    const next = this.render(current.querySelector<HTMLElement>("[data-workspace-select]"));
    current.replaceWith(next);
    restoreState(next);
  }

  render(workspaceSelect: HTMLElement | null): HTMLElement {
    const d = this.deps;
    const { host, lifecycle, data, prefs, workbench } = d;
    const { i18n, sessionProfile } = host;
    const workspaceId = d.getWorkspaceId();
    const activeProjectId = d.getProjectId();
    const activeView = d.getView();
    const user = sessionProfile?.user;
    const memberships = sessionProfile?.memberships ?? [];
    const membership = memberships.find(m => m.workspaceId === workspaceId);
    const common = {
      i18n,
      role: membership?.role ?? null,
      workspaceSelect,
      workspaceName: membership?.workspaceName ?? i18n.t("app.name"),
      hasMultipleWorkspaces: memberships.length > 1,
      activeProjectId,
      activeProjectListNav: Boolean(activeProjectId && !isProjectView(activeView)),
      activeView,
      sidebarWidth: prefs.sidebarWidth,
      sidebarCollapsed: prefs.sidebarCollapsed,
      themeToggle: prefs.createThemeToggle("icon"),
      onSelectView: d.onSelectView,
      onSelectProject: d.onSelectProject,
      onOpenInvite: d.onOpenInvite,
    };
    if (!this.sidebarMod) {
      void this.ensure();
      const activeProject = data.projects.find(p => p.id === activeProjectId);
      return d.chrome.renderSidebarPlaceholder(common, activeProject?.name);
    }

    return this.sidebarMod.renderProjectSidebar({
      ...common,
      workspaceDevEnabled: Boolean(data.workspaceSettings?.devProjectsEnabled),
      userDisplayName: user?.displayName,
      userEmail: user?.email,
      signingOut: host.signingOut,
      sectionScope: user && workspaceId ? `${user.id}:${workspaceId}` : undefined,
      projects: lifecycle.sidebarProjects(),
      favorites: lifecycle.sidebarFavorites(),
      orderError: lifecycle.sidebarOrders.error ? i18n.t("sidebar.orderError") : "",
      pendingDevRetry: lifecycle.pendingDevProjectId !== null &&
        lifecycle.pendingDevWorkspaceId === workspaceId,
      newProjectOpen: lifecycle.newProjectOpen,
      newProjectName: lifecycle.newProjectName,
      newProjectVisibility: lifecycle.newProjectVisibility,
      newProjectEnableDev: lifecycle.newProjectEnableDev,
      newProjectPrefix: lifecycle.newProjectPrefix,
      creatingProject: lifecycle.creatingProject,
      newProjectError: lifecycle.newProjectError,
      mobile: this.mobile?.matches,
      unreadInboxCount: workbench.unreadInboxCount,
      archivedProjects: lifecycle.archivedProjects,
      showArchivedProjects: lifecycle.showArchivedProjects,
      restoringProject: lifecycle.restoringProject,
      restoreProjectError: lifecycle.restoreProjectError,
      projectTemplates: d.templates.projectTemplates,
      selectedProjectTemplateId: lifecycle.newProjectTemplateId,
      newProjectBaseDate: lifecycle.newProjectBaseDate,
      onMoveProject: move => lifecycle.moveProject(move),
      onQuickCreate: kind => lifecycle.openQuickCreate(kind),
      onOpenSearch: d.onOpenSearch,
      onSignOut: d.onSignOut,
      onToggleNewProject: (fromMenu = false) => {
        const open = () => {
          lifecycle.projectFromMenu = fromMenu;
          if (lifecycle.newProjectOpen) return;
          lifecycle.newProjectOpen = true;
          this.refresh();
        };
        if (!workbench.deferMyTaskLeave(open)) open();
      },
      onNewProjectSubmit: () => void lifecycle.handleCreateProject(),
      onCancelNewProject: () => {
        lifecycle.resetNewProjectDraft();
        this.refresh();
        const opener = lifecycle.projectFromMenu
          ? "[data-quick-create]"
          : prefs.sidebarCollapsed && !this.mobile?.matches
            ? '[data-sidebar-rail-open="projects"]'
            : "[data-toggle-new-project]";
        host.querySelector<HTMLButtonElement>(opener)?.focus();
      },
      onNameChange: name => { lifecycle.newProjectName = name; },
      onVisibilityChange: visibility => { lifecycle.newProjectVisibility = visibility; },
      onDevToggle: enabled => { lifecycle.newProjectEnableDev = enabled; },
      onPrefixChange: prefix => { lifecycle.newProjectPrefix = prefix; },
      onToggleSidebar: d.onToggleSidebar,
      onSidebarWidthChange: width => prefs.applySidebarWidthChange(width),
      onSidebarWidthCommit: d.onSidebarWidthCommit,
      onToggleFavorite: (type, id, current) => void lifecycle.handleToggleFavorite(type, id, current),
      onOpenFavorite: item => void lifecycle.handleOpenNavigationItem(item),
      onToggleArchivedProjects: () => void lifecycle.handleToggleArchivedProjects(),
      onRestoreArchivedProject: id => void lifecycle.handleRestoreProject(id),
      onProjectTemplateChange: id => { lifecycle.newProjectTemplateId = id; },
      onNewProjectBaseDateChange: date => { lifecycle.newProjectBaseDate = date; },
    });
  }
}
