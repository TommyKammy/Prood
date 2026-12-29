import type { ProjectDto, WorkspaceSearchItemDto } from "@prood/contracts";
import type {
  ProjectId,
  SupportedUiLocale,
  TaskPublicId,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import type { AuditViewerController } from "../audit-viewer.js";
import type { InviteModalController } from "../invite-dialog.js";
import type { PortfoliosViewController } from "../portfolios-view.js";
import type { SearchPaletteController } from "../search-dialog.js";
import type { renderSettingsPanel } from "../settings-panel.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import { listCustomFields } from "../task-api.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { PersonalSync } from "./personal-sync.js";
import type { ProjectDataController } from "./project-data-controller.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import type { WorkspaceRealtimeBridge } from "./realtime-bridge.js";
import { DEFAULT_TASK_FILTERS } from "./routing.js";
import {
  ensureFeatureStylesheet,
  ensureViewsStylesheet,
  type LazyModuleLoader,
  loadingEl,
} from "./runtime-context.js";
import type { TemplatesController } from "./templates-controller.js";

export interface WorkspaceUtilityHostDeps {
  statusManagerFor?: import("../status-editor.js").StatusManagerFor;
  host: ProodShellElement;
  guard: WorkspaceGenerationGuard;
  lazyLoader: LazyModuleLoader;
  getRealtimeBridge: () => WorkspaceRealtimeBridge;
  data: ProjectDataController;
  lifecycle: ProjectLifecycleController;
  templates: TemplatesController;
  getActiveUserId: () => UserId | null;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  setActiveProjectId: (projectId: ProjectId | null) => void;
  getActiveView: () => ShellView;
  getPersonal: () => PersonalSync | undefined;
  personalFor: (userId: string, workspaceId: string) => PersonalSync;
  prepareSearchNavigation: (
    item: Pick<WorkspaceSearchItemDto, "entityType" | "projectId">,
  ) => boolean | Promise<boolean>;
  getTaskPaneTaskId: () => TaskPublicId | null;
  revealTaskPaneMatch: (detailMatch: { kind: string; id: string }) => void;
  getHighlightedTaskId: () => TaskPublicId | null;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  setTaskFilters: (filters: typeof DEFAULT_TASK_FILTERS) => void;
  isSpecialRoute: () => boolean;
  ensureCopySupport: () => Promise<void>;
  ensureSidebar: () => Promise<void>;
  loadWorkspaceData: (workspaceId: WorkspaceId, silent?: boolean) => Promise<void>;
  reloadViewTabs: (force?: boolean) => Promise<boolean | undefined>;
  selectProject: (
    projectId: ProjectId,
    switchToList?: boolean,
    preserveHighlight?: boolean,
  ) => Promise<void>;
  openProjectDefault: (projectId: ProjectId) => void;
  openTaskPane: (taskId: TaskPublicId) => Promise<void>;
  openDelivery: (projectId: ProjectId, create: boolean) => void;
  selectSearchNote: (item: Pick<WorkspaceSearchItemDto, "id" | "projectId">) => Promise<void>;
  resetProjectScopedState: (options?: { preserveView?: boolean }) => void;
  syncAiAvailabilityTargets: () => void;
  applyLocaleChange: (locale: SupportedUiLocale) => Promise<void>;
  deferMyTaskLeave: (retry: () => void) => boolean;
  syncUrlState: (push?: boolean) => void;
  render: () => void;
}

/**
 * Coordinates workspace-scoped utility views and modal dialogs:
 * Settings panel, Audit viewer, Portfolios view, Search palette, and Invite dialog.
 */
export class WorkspaceUtilityHost {
  searchPalette: SearchPaletteController | null = null;
  private searchPalettePromise: Promise<SearchPaletteController | null> | null =
    null;
  inviteDialog: InviteModalController | null = null;
  private inviteDialogPromise: Promise<InviteModalController | null> | null =
    null;
  private renderSettingsFn: typeof renderSettingsPanel | null = null;
  auditViewer: AuditViewerController | null = null;
  portfoliosCtrl: PortfoliosViewController | null = null;
  private readonly deps: WorkspaceUtilityHostDeps;

  constructor(deps: WorkspaceUtilityHostDeps) {
    this.deps = deps;
  }

  ensureSettingsPanel(): Promise<void> {
    if (this.renderSettingsFn) return Promise.resolve();
    return this.deps.lazyLoader.load("sp", async () => {
      const [mod] = await Promise.all([
        import("../settings-panel.js"),
        this.deps.host.ensureViewMessages(),
        this.deps.ensureSidebar(),
      ]);
      this.renderSettingsFn = mod.renderSettingsPanel;
    });
  }

  renderSettingsSection(options: {
    user: { id: UserId; isInstanceAdmin?: boolean };
    workspaceRole: WorkspaceRole | null;
    activeProject: ProjectDto | null;
  }): HTMLElement {
    const d = this.deps;
    const { user, workspaceRole, activeProject } = options;
    if (!this.renderSettingsFn) {
      void this.ensureSettingsPanel();
      return loadingEl(d.host.i18n.t);
    }
    return this.renderSettingsFn({
      projects: d.data.projects,
      manageStatuses: activeProject ? d.statusManagerFor?.(activeProject) : undefined,
      category: d.lifecycle.settingsCategory,
      onCategoryChange: (category) => {
        d.lifecycle.settingsCategory = category;
        if (d.lifecycle.deleteProjectConfirmArmed) {
          d.lifecycle.deleteProjectConfirmArmed = false;
          d.render();
        }
      },
      onDiscardProjectGeneral: () => {
        d.lifecycle.projEditDirty = false;
        d.lifecycle.projectSettingsError = "";
        d.lifecycle.projectSettingsNotice = "";
        d.render();
      },
      userId: user.id,
      workspaceRole,
      workspaceId: d.getActiveWorkspaceId() ?? undefined,
      isInstanceAdmin: Boolean(user.isInstanceAdmin),
      onRefreshSession: () => void d.host.refreshSession(),
      onReloadWorkspace: () => {
        const wsId = d.getActiveWorkspaceId();
        if (wsId) void d.loadWorkspaceData(wsId, true);
      },
      onAiAvailabilityChanged: (availability) => {
        const wsId = d.getActiveWorkspaceId();
        if (
          !wsId ||
          wsId !== availability.workspaceId ||
          d.host.sessionProfile?.user.id !== user.id
        ) {
          return;
        }
        d.data.setAiAvailability(availability);
        d.syncAiAvailabilityTargets();
        if (d.getActiveView() !== "settings") {
          d.render();
        }
      },
      workspaceSettings: d.data.workspaceSettings,
      project: activeProject,
      devSettings: d.data.activeDevSettings,
      i18n: d.host.i18n,
      savingWorkspace: d.lifecycle.savingWorkspaceSettings,
      savingProject: d.lifecycle.savingProjectSettings,
      workspaceNotice: d.lifecycle.workspaceSettingsNotice,
      workspaceError: d.lifecycle.workspaceSettingsError,
      projectNotice: d.lifecycle.projectSettingsNotice,
      projectError: d.lifecycle.projectSettingsError,
      prefixDraft: d.lifecycle.devPrefixDraft,
      startStatusDraft: d.lifecycle.devStartStatusDraft,
      workspaceDevDraft: d.lifecycle.wsDevEnabledDraft,
      onPrefixDraftChange: (value) => {
        d.lifecycle.devPrefixDraft = value;
        d.lifecycle.devPrefixDirty = true;
      },
      onStartStatusDraftChange: (value) => {
        d.lifecycle.devStartStatusDraft = value;
        d.lifecycle.devStartStatusDirty = true;
      },
      onWorkspaceDevDraftChange: (value) => {
        d.lifecycle.wsDevEnabledDraft = value;
      },
      onSaveWorkspaceSettings: (value) =>
        void d.lifecycle.handleSaveWorkspaceSettings(value),
      onEnableDevProject: (prefix, startStatusId) =>
        void d.lifecycle.submitProjectDevSettings("enable", prefix, startStatusId),
      onUpdateDevProjectSettings: (prefix, startStatusId) =>
        void d.lifecycle.submitProjectDevSettings("update", prefix, startStatusId),
      projectGeneralDraft: activeProject
        ? d.lifecycle.projEditDirty
          ? d.lifecycle.projEditDraft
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
        if (!d.lifecycle.projEditDirty && activeProject) {
          d.lifecycle.projEditDraft = {
            name: activeProject.name,
            description: activeProject.description,
            color: activeProject.color ?? "",
            icon: activeProject.icon ?? "",
            visibility: activeProject.visibility,
            projectStatus: activeProject.projectStatus ?? "",
          };
        }
        d.lifecycle.projEditDraft = { ...d.lifecycle.projEditDraft, ...patch };
        d.lifecycle.projEditDirty = true;
      },
      onUpdateProjectGeneral: () =>
        void d.lifecycle.submitProjectGeneralUpdate(),
      cloneIncludeTasks: d.lifecycle.cloneIncludeTasks,
      onCloneIncludeTasksChange: (include) => {
        d.lifecycle.cloneIncludeTasks = include;
      },
      onCloneProject: () => void d.lifecycle.handleCloneActiveProject(),
      onProjectCloned: (res) => d.lifecycle.applyClonedProjectResult(res),
      onProjectTemplateUpdated: () => {
        const wsId = d.getActiveWorkspaceId();
        if (wsId) {
          void d.templates.refreshTemplates(wsId, d.getActiveProjectId());
        }
      },
      projectTemplateVisibilityDraft:
        d.templates.projectTemplateVisibilityDraft,
      onProjectTemplateVisibilityDraftChange: (v) => {
        d.templates.projectTemplateVisibilityDraft = v;
      },
      projectTemplateChangeNoteDraft:
        d.templates.projectTemplateChangeNoteDraft,
      onProjectTemplateChangeNoteDraftChange: (v) => {
        d.templates.projectTemplateChangeNoteDraft = v;
      },
      onArchiveProject: () => void d.lifecycle.handleArchiveActiveProject(),
      onRestoreProject: () =>
        activeProject
          ? void d.lifecycle.handleRestoreProject(activeProject.id)
          : undefined,
      deleteConfirmArmed: d.lifecycle.deleteProjectConfirmArmed,
      onArmDeleteProject: () => {
        d.lifecycle.deleteProjectConfirmArmed = true;
        d.render();
      },
      onConfirmDeleteProject: () => void d.lifecycle.handleDeleteActiveProject(),
      onCancelDeleteProject: () => {
        d.lifecycle.deleteProjectConfirmArmed = false;
        d.render();
      },
      taskTemplates: d.templates.taskTemplates,
      projectTemplates: d.templates.projectTemplates,
      templateNotice: d.templates.templateNotice,
      templateError: d.templates.templateError,
      savingTemplate: d.templates.savingTemplate,
      taskTemplateNameDraft: d.templates.taskTemplateNameDraft,
      taskTemplateTitleDraft: d.templates.taskTemplateTitleDraft,
      projectTemplateNameDraft: d.templates.projectTemplateNameDraft,
      onTaskTemplateNameDraftChange: (value) => {
        d.templates.taskTemplateNameDraft = value;
      },
      onTaskTemplateTitleDraftChange: (value) => {
        d.templates.taskTemplateTitleDraft = value;
      },
      onCreateTaskTemplate: () => void d.templates.handleCreateTaskTemplate(),
      onDeleteTaskTemplate: (id, expectedVersion) =>
        void d.templates.handleDeleteTaskTemplate(id, expectedVersion),
      onProjectTemplateNameDraftChange: (value) => {
        d.templates.projectTemplateNameDraft = value;
      },
      onCreateProjectTemplateFromActive: () =>
        void d.templates.handleCreateProjectTemplateFromActive(),
      onDeleteProjectTemplate: (id, expectedVersion) =>
        void d.templates.handleDeleteProjectTemplate(id, expectedVersion),
      onCustomFieldsChanged: (clearedFilters) => {
        if (activeProject && d.getActiveProjectId() === activeProject.id) {
          if (clearedFilters) void d.reloadViewTabs(true);
          void listCustomFields(activeProject.id).then((res) => {
            if (
              res.ok &&
              res.data &&
              d.getActiveProjectId() === activeProject.id
            ) {
              d.data.customFields = res.data.fields;
              d.data.fieldLoad = "ready";
              d.render();
            }
          });
        }
      },
      onSelectLocale: (locale) => void d.applyLocaleChange(locale),
    });
  }

  ensureAuditViewer(refreshIfLoaded = false): Promise<void> {
    const d = this.deps;
    if (this.auditViewer) {
      const wsId = d.getActiveWorkspaceId();
      if (refreshIfLoaded && wsId) {
        this.auditViewer.setContext({
          workspaceId: wsId,
          activeProjectId: d.getActiveProjectId(),
        });
        this.auditViewer.refresh();
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("av", async () => {
      const [mod] = await Promise.all([
        import("../audit-viewer.js"),
        d.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const wsId = d.getActiveWorkspaceId();
      if (d.getActiveView() !== "audit" || !wsId || this.auditViewer) {
        return;
      }
      this.auditViewer = mod.renderAuditViewer({
        i18n: d.host.i18n,
        workspaceId: wsId,
        activeProjectId: d.getActiveProjectId(),
      });
    });
  }

  mountAuditViewer(): HTMLElement | null {
    const d = this.deps;
    if (!this.auditViewer) {
      void this.ensureAuditViewer();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.auditViewer.setContext({
        workspaceId: wsId,
        activeProjectId: d.getActiveProjectId(),
      });
    }
    this.auditViewer.setI18n(d.host.i18n);
    return this.auditViewer.element;
  }

  private getPortfoliosContextProjects(): ProjectDto[] {
    const projects = this.deps.data.projects;
    const seen = new Set(projects.map((p) => p.id));
    const merged = [...projects];
    for (const proj of this.deps.lifecycle.archivedProjects) {
      if (!seen.has(proj.id)) {
        seen.add(proj.id);
        merged.push(proj);
      }
    }
    return merged;
  }

  ensurePortfoliosView(refreshIfLoaded = false): Promise<void> {
    const d = this.deps;
    if (this.portfoliosCtrl) {
      const wsId = d.getActiveWorkspaceId();
      if (refreshIfLoaded && wsId && d.host.sessionProfile) {
        const role =
          d.host.sessionProfile.memberships.find((m) => m.workspaceId === wsId)
            ?.role ?? null;
        this.portfoliosCtrl.setContext({
          workspaceId: wsId,
          workspaceRole: role,
          userId: d.host.sessionProfile.user.id,
          projects: this.getPortfoliosContextProjects(),
        });
        this.portfoliosCtrl.refresh();
      }
      return Promise.resolve();
    }
    return d.lazyLoader.load("pf", async () => {
      const [mod] = await Promise.all([
        import("../portfolios-view.js"),
        ensureFeatureStylesheet("portfolio"),
        d.host.ensureViewMessages(),
      ]);
      ensureViewsStylesheet();
      const wsId = d.getActiveWorkspaceId();
      if (
        d.getActiveView() !== "portfolios" ||
        !wsId ||
        !d.host.sessionProfile ||
        this.portfoliosCtrl
      ) {
        return;
      }
      const role =
        d.host.sessionProfile.memberships.find((m) => m.workspaceId === wsId)
          ?.role ?? null;
      this.portfoliosCtrl = mod.renderPortfoliosView({
        onDelivery: d.openDelivery,
        initialRoute: new URLSearchParams(window.location.search),
        personal: d.personalFor(d.host.sessionProfile.user.id, wsId),
        onRouteChange: (push = true) => {
          if (
            d.getActiveView() === "portfolios" &&
            d.getActiveWorkspaceId() === wsId
          ) {
            d.syncUrlState(push);
          }
        },
        i18n: d.host.i18n,
        workspaceId: wsId,
        workspaceRole: role,
        userId: d.host.sessionProfile.user.id,
        projects: this.getPortfoliosContextProjects(),
        onOpenTask: (taskId) => void d.openTaskPane(taskId),
        onSelectProject: (projectId) => {
          void d.openProjectDefault(projectId);
        },
      });
    });
  }

  mountPortfoliosView(
    workspaceRole: WorkspaceRole | null,
    userId: UserId,
  ): HTMLElement | null {
    const d = this.deps;
    if (!this.portfoliosCtrl) {
      void this.ensurePortfoliosView();
      return null;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      this.portfoliosCtrl.setContext({
        workspaceId: wsId,
        workspaceRole,
        userId,
        projects: this.getPortfoliosContextProjects(),
      });
    }
    this.portfoliosCtrl.setI18n(d.host.i18n);
    return this.portfoliosCtrl.element;
  }

  async openInviteDialog(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (
      d.host.authState !== "authenticated" ||
      d.isSpecialRoute() ||
      !workspaceId
    ) {
      return;
    }
    const token = d.guard.capture("workspaceData", "workspaceAuthority");
    const memberships = d.host.sessionProfile?.memberships ?? [];
    const role =
      memberships.find((m) => m.workspaceId === workspaceId)?.role ?? null;
    if (role !== "admin") return;
    d.host.ensureMountNodes();
    const dialog = await this.ensureInviteDialog();
    const latestRole =
      (d.host.sessionProfile?.memberships ?? []).find(
        (m) => m.workspaceId === workspaceId,
      )?.role ?? null;
    if (
      !dialog ||
      !d.guard.isCurrent(token) ||
      d.host.authState !== "authenticated" ||
      d.isSpecialRoute() ||
      d.getActiveWorkspaceId() !== workspaceId ||
      latestRole !== "admin"
    ) {
      return;
    }
    dialog.open();
  }

  private async ensureInviteDialog(): Promise<InviteModalController | null> {
    const d = this.deps;
    if (this.inviteDialog) return this.inviteDialog;
    if (!this.inviteDialogPromise) {
      this.inviteDialogPromise = Promise.all([
        import("../invite-dialog.js"),
        d.host.ensureViewMessages(),
        d.ensureCopySupport(),
      ])
        .then(([mod]) => {
          if (typeof document === "undefined") return null;
          const dialog = new mod.InviteModalController({
            getContext: () => {
              const memberships = d.host.sessionProfile?.memberships ?? [];
              const wsId = d.getActiveWorkspaceId();
              const role =
                memberships.find((m) => m.workspaceId === wsId)?.role ?? null;
              return {
                workspaceId: wsId,
                role,
                i18n: d.host.i18n,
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
            d.host.authState !== "authenticated" ||
            !d.getActiveWorkspaceId()
          ) {
            dialog.destroy();
            return null;
          }
          this.inviteDialog = dialog;
          d.host.appendChild(dialog.element);
          return dialog;
        })
        .finally(() => {
          this.inviteDialogPromise = null;
        });
    }
    return this.inviteDialogPromise;
  }

  async openSearch(savedName?: string): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (
      d.host.authState !== "authenticated" ||
      d.isSpecialRoute() ||
      !workspaceId
    ) {
      return;
    }
    // A late SSE snapshot can refresh workspace data during the lazy import.
    // Only a newer search or a change of session, workspace or authority supersedes it.
    const token = d.guard.begin("searchOpen", "workspaceAuthority");
    const root = d.host.ensureMountNodes();
    const realtimeBridge = d.getRealtimeBridge();
    const focus = root && realtimeBridge.captureFocusState(root);
    const palette = await this.ensureSearchPalette();
    if (
      !palette ||
      !d.guard.isCurrent(token) ||
      d.host.authState !== "authenticated" ||
      d.isSpecialRoute() ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    // The native opener may have been replaced by a workspace or sidebar refresh.
    palette.open(() => {
      if (
        root?.isConnected &&
        focus &&
        d.getActiveWorkspaceId() === workspaceId
      ) {
        realtimeBridge.restoreFocusState(root, focus);
      }
    }, savedName);
  }

  private async ensureSearchPalette(): Promise<SearchPaletteController | null> {
    const d = this.deps;
    if (this.searchPalette) return this.searchPalette;
    if (!this.searchPalettePromise) {
      this.searchPalettePromise = Promise.all([
        import("../search-dialog.js"),
        d.host.ensureViewMessages(),
        d.ensureCopySupport(),
      ])
        .then(([mod]) => {
          if (typeof document === "undefined") return null;
          const palette = new mod.SearchPaletteController({
            getContext: () => ({
              personal: d.getPersonal(),
              userId: d.getActiveUserId(),
              workspaceId: d.getActiveWorkspaceId(),
              activeProjectId: d.getActiveProjectId(),
              projects: d.data.projects,
              aiSearchAssistEnabled: Boolean(
                d.data.aiAvailability?.enabled &&
                  d.data.aiAvailability.configuredPurposes.includes(
                    "search_assist",
                  ),
              ),
              i18n: d.host.i18n,
            }),
            onSelectItem: (item) => void this.selectSearchItem(item),
          });
          if (
            d.host.authState !== "authenticated" ||
            !d.getActiveWorkspaceId()
          ) {
            palette.destroy();
            return null;
          }
          this.searchPalette = palette;
          d.host.appendChild(palette.element);
          return palette;
        })
        .finally(() => {
          this.searchPalettePromise = null;
        });
    }
    return this.searchPalettePromise;
  }

  private async selectSearchItem(item: WorkspaceSearchItemDto): Promise<void> {
    const d = this.deps;
    if (item.entityType === "task" && d.getTaskPaneTaskId() === item.id) {
      if (item.detailMatch) d.revealTaskPaneMatch(item.detailMatch);
      return;
    }
    if (item.entityType !== "note" && !item.projectId) return;
    if (d.deferMyTaskLeave(() => void this.selectSearchItem(item))) return;
    const token = d.guard.begin("searchSelection", "workspaceAuthority");
    const canLeave = d.prepareSearchNavigation(item);
    if (!(typeof canLeave === "boolean" ? canLeave : await canLeave) ||
        !d.guard.isCurrent(token)) return;

    if (item.entityType === "note") return d.selectSearchNote(item);
    const projectId = item.projectId as ProjectId;
    if (item.entityType === "project") return d.selectProject(projectId, true);

    const taskId = item.id as TaskPublicId;
    d.setHighlightedTaskId(taskId);
    d.setTaskFilters({ ...DEFAULT_TASK_FILTERS });
    await d.selectProject(projectId, true, true);
    if (
      !d.host.isConnected || !d.guard.isCurrent(token) ||
      d.getHighlightedTaskId() !== taskId ||
      d.getActiveProjectId() !== projectId || d.getActiveView() !== "list"
    ) return;
    await d.openTaskPane(taskId);
    if (item.detailMatch && d.guard.isCurrent(token) && d.getTaskPaneTaskId() === taskId) {
      d.revealTaskPaneMatch(item.detailMatch);
    }
  }

  ensureInviteDialogMounted(): void {
    if (this.inviteDialog && this.inviteDialog.element.parentNode !== this.deps.host) {
      this.deps.host.appendChild(this.inviteDialog.element);
    }
  }

  resetDialogs(): void {
    this.searchPalette?.reset();
    this.inviteDialog?.reset();
  }

  destroyDialogs(): void {
    this.searchPalette?.destroy();
    this.searchPalette = null;
    this.inviteDialog?.destroy();
    this.inviteDialog = null;
  }

  clearWorkspaceControllers(): void {
    this.auditViewer?.destroy();
    this.auditViewer = null;
    this.portfoliosCtrl?.destroy();
    this.portfoliosCtrl = null;
  }

  destroyAll(): void {
    this.destroyDialogs();
    this.clearWorkspaceControllers();
  }
}
