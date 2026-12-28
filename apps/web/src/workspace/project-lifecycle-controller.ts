import type {
  CreateTaskRequest,
  InboxItemDto,
  MoveSidebarProjectRequest,
  ProjectDto,
  UserFavoriteItemDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import {
  normalizeDevPrefix,
  type CustomFieldValue,
  type NoteId,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectTemplateId,
  type ProjectVisibility,
  type SectionId,
  type StatusId,
  type TaskKind,
  type TaskPublicId,
  type UserFavoriteTargetType,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import {
  addUserFavorite,
  applyProjectTemplate,
  archiveProject,
  cloneProject,
  createProject,
  createTask,
  deleteProject,
  enableDevProject,
  listProjects,
  listUserFavorites,
  moveSidebarProject,
  removeUserFavorite,
  restoreProject,
  updateDevProjectSettings,
  updateProject,
  updateWorkspaceSettings,
} from "../api.js";
import type { I18nInstance } from "../i18n/messages.js";
import { QuickCreate, type QuickKind } from "../quick-create.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import { SidebarOrders } from "../sidebar-order.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import { isWorkbenchView } from "./routing.js";
import { translateApiError } from "./runtime-context.js";

export interface ProjectEditDraft {
  name: string;
  description: string;
  color: ProjectColor | "";
  icon: string;
  visibility: ProjectVisibility;
  projectStatus: ProjectHealthStatus | "";
}

export interface ProjectLifecycleDeps {
  host: ProodShellElement;
  guard: WorkspaceGenerationGuard;
  getI18n: () => I18nInstance;
  getActiveUserId: () => UserId | null;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  setActiveProjectId: (projectId: ProjectId | null) => void;
  getActiveView: () => ShellView;
  setActiveView: (view: ShellView) => void;
  setActiveTaskId: (taskId: TaskPublicId | null) => void;
  setActiveCustomViewTabId: (id: null) => void;
  setAllowDefaultViewTab: (allow: boolean) => void;
  setDefaultAppliedForProject: (projectId: ProjectId | null) => void;
  getProjects: () => ProjectDto[];
  setProjects: (projects: ProjectDto[]) => void;
  getWorkspaceSettings: () => WorkspaceSettingsDto | null;
  setWorkspaceSettings: (settings: WorkspaceSettingsDto | null) => void;
  setLoadingWorkspace: (loading: boolean) => void;
  clearActiveProjectSnapshot: () => void;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  setLiveNotice: (notice: string) => void;
  hasUnsavedTaskPane: () => boolean;
  disposeTaskPane: () => void;
  isSpecialRoute: () => boolean;
  needsProjectTasks: () => boolean;
  cancelPendingProjectMutations: () => void;
  clearProjectViewTabs: () => void;
  resetProjectScopedState: (options?: { preserveView?: boolean }) => void;
  loadWorkspaceData: (workspaceId: WorkspaceId) => Promise<void>;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  openTaskPane: (taskId: TaskPublicId) => Promise<void>;
  selectProject: (
    projectId: ProjectId,
    switchToList?: boolean,
    preserveHighlight?: boolean,
  ) => Promise<void>;
  selectSearchNote: (item: {
    id: NoteId;
    projectId: ProjectId | null;
  }) => Promise<void>;
  syncUrlState: (push?: boolean) => void;
  render: () => void;
  refreshSidebar: () => void;
  clearTemplateFeedback: () => void;
  syncHomeProjects: (projects: ProjectDto[], favoriteIds: ProjectId[]) => void;
  getMyTaskCreationContext: () =>
    | ReturnType<typeof import("../workbench-view.js")["myTaskCreationContext"]>
    | undefined;
  resetMyTaskFilterForReveal: () => void;
  refreshWorkbenchView: () => void;
  deferMyTaskLeave: (retry: () => void) => boolean;
  syncHeaderFavorite: (favorites: UserFavoriteItemDto[]) => void;
}

/**
 * Owns project creation/editing/settings/lifecycle mutations, task creation,
 * QuickCreate launcher, sidebar ordering, favorites, and archived project list.
 */
export class ProjectLifecycleController {
  readonly quickCreate = new QuickCreate();
  sidebarOrders = new SidebarOrders();
  pendingDevProjectId: ProjectId | null = null;
  pendingDevWorkspaceId: WorkspaceId | null = null;
  projectFromMenu = false;
  newProjectOpen = false;
  newProjectName = "";
  newProjectVisibility: ProjectVisibility = "workspace";
  newProjectEnableDev = false;
  newProjectPrefix = "";
  newProjectTemplateId: ProjectTemplateId | "" = "";
  newProjectBaseDate = "";
  creatingProject = false;
  newProjectError = "";

  taskTitleDraft = "";
  taskStatusDraft: StatusId | "" = "";
  taskKindDraft: TaskKind = "task";
  creatingTask = false;
  taskCreateError = "";
  taskCreateNotice = "";

  savingWorkspaceSettings = false;
  workspaceSettingsNotice = "";
  workspaceSettingsError = "";
  wsDevEnabledDraft: boolean | null = null;
  savingProjectSettings = false;
  projectSettingsNotice = "";
  projectSettingsError = "";
  devPrefixDraft = "";
  devStartStatusDraft: StatusId | "" = "";
  devPrefixDirty = false;
  devStartStatusDirty = false;
  projEditDraft: ProjectEditDraft = {
    name: "",
    description: "",
    color: "",
    icon: "",
    visibility: "workspace",
    projectStatus: "",
  };
  settingsCategory = "general";
  projEditDirty = false;
  cloneIncludeTasks = false;
  deleteProjectConfirmArmed = false;

  favorites: UserFavoriteItemDto[] = [];
  readonly togglingFavorites = new Set<string>();
  lastRecordedRecentProjectId: ProjectId | null = null;
  archivedProjects: ProjectDto[] = [];
  showArchivedProjects = false;
  restoringProject = false;
  restoreProjectError = "";

  private readonly deps: ProjectLifecycleDeps;

  constructor(deps: ProjectLifecycleDeps) {
    this.deps = deps;
  }

  clearFeedback(): void {
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    this.workspaceSettingsError = "";
    this.workspaceSettingsNotice = "";
    this.projectSettingsError = "";
    this.projectSettingsNotice = "";
    this.newProjectError = "";
    this.deps.clearTemplateFeedback();
  }

  resetDevSettingsDrafts(): void {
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

  resetNewProjectDraft(): void {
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

  clearPendingProjectMutations(): void {
    this.creatingTask = false;
    this.savingProjectSettings = false;
  }

  clearPendingWorkspaceMutations(): void {
    this.clearPendingProjectMutations();
    this.savingWorkspaceSettings = false;
    this.creatingProject = false;
    this.pendingDevProjectId = null;
    this.pendingDevWorkspaceId = null;
  }

  clearDraftsOnAuthorityChange(): void {
    this.quickCreate.reset();
    this.resetNewProjectDraft();
    this.settingsCategory = "general";
    this.resetDevSettingsDrafts();
    this.taskTitleDraft = "";
    this.taskKindDraft = "task";
    this.restoringProject = false;
    this.restoreProjectError = "";
    this.togglingFavorites.clear();
    this.creatingTask = false;
    this.creatingProject = false;
    this.savingWorkspaceSettings = false;
    this.savingProjectSettings = false;
  }

  clearWorkspaceData(): void {
    this.quickCreate.reset();
    this.sidebarOrders = new SidebarOrders();
    this.resetNewProjectDraft();
    this.taskTitleDraft = "";
    this.taskStatusDraft = "";
    this.taskKindDraft = "task";
    this.wsDevEnabledDraft = null;
    this.favorites = [];
    this.lastRecordedRecentProjectId = null;
    this.archivedProjects = [];
    this.showArchivedProjects = false;
    this.resetDevSettingsDrafts();
  }

  sidebarProjects(): ProjectDto[] {
    return this.sidebarOrders.ordered(
      "projects",
      this.deps.getProjects(),
      (p) => p.id,
    );
  }

  sidebarFavorites(): UserFavoriteItemDto[] {
    const projects = this.favorites.filter((f) => f.targetType === "project");
    return this.sidebarOrders
      .ordered("favorites", projects, (f) => f.projectId)
      .concat(this.favorites.filter((f) => f.targetType === "task"));
  }

  favoriteProjectIds(): ProjectId[] {
    return this.sidebarFavorites()
      .filter((f) => f.targetType === "project")
      .map((f) => f.projectId);
  }

  showNewProjectDialog(root: HTMLElement): void {
    if (!this.newProjectOpen) return;
    const dialog = root.querySelector<HTMLDialogElement>(
      "[data-new-project-dialog]",
    );
    if (!dialog || dialog.open) return;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
      dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
    }
  }

  async handleCreateProject(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || this.creatingProject) return;
    const reusableProjectId =
      this.pendingDevWorkspaceId === workspaceId
        ? this.pendingDevProjectId
        : null;
    const name = this.newProjectName.trim();
    if (!reusableProjectId && !name) {
      this.newProjectError = d.getI18n().t("error.validation");
      d.refreshSidebar();
      return;
    }

    let normalizedPrefix: string | null = null;
    if (this.newProjectEnableDev || reusableProjectId !== null) {
      normalizedPrefix = normalizeDevPrefix(this.newProjectPrefix);
      if (!normalizedPrefix) {
        this.newProjectError = d.getI18n().t("error.invalidDevPrefix");
        d.refreshSidebar();
        return;
      }
    }

    const token = d.guard.begin("createProject", "workspaceAuthority");
    this.creatingProject = true;
    this.newProjectError = "";
    d.refreshSidebar();

    let targetProjectId = reusableProjectId;
    if (!targetProjectId) {
      if (this.newProjectTemplateId) {
        const applyRes = await applyProjectTemplate(
          workspaceId,
          this.newProjectTemplateId,
          {
            name,
            visibility: this.newProjectVisibility,
            ...(this.newProjectBaseDate
              ? { baseDate: this.newProjectBaseDate }
              : {}),
          },
        );
        if (
          !d.guard.isCurrent(token) ||
          d.getActiveWorkspaceId() !== workspaceId
        ) {
          return;
        }
        if (!applyRes.ok) {
          this.creatingProject = false;
          this.newProjectError = translateApiError(
            d.getI18n(),
            applyRes.messageKey,
          );
          d.refreshSidebar();
          return;
        }
        targetProjectId = applyRes.data.project.id;
      } else {
        const createRes = await createProject(workspaceId, {
          name,
          visibility: this.newProjectVisibility,
          kind: "general",
          locale: d.getI18n().getLocale(),
        });
        if (
          !d.guard.isCurrent(token) ||
          d.getActiveWorkspaceId() !== workspaceId
        ) {
          return;
        }
        if (!createRes.ok) {
          this.creatingProject = false;
          this.newProjectError = translateApiError(
            d.getI18n(),
            createRes.messageKey,
          );
          d.refreshSidebar();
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
        !d.guard.isCurrent(token) ||
        d.getActiveWorkspaceId() !== workspaceId
      ) {
        return;
      }
      if (!enableRes.ok) {
        this.creatingProject = false;
        this.pendingDevProjectId = targetProjectId;
        this.pendingDevWorkspaceId = workspaceId;
        const canSwitch =
          targetProjectId === d.getActiveProjectId() || !d.hasUnsavedTaskPane();
        if (canSwitch && targetProjectId !== d.getActiveProjectId()) {
          d.cancelPendingProjectMutations();
          d.clearProjectViewTabs();
          d.disposeTaskPane();
          d.setActiveTaskId(null);
          d.setActiveCustomViewTabId(null);
          d.clearActiveProjectSnapshot();
          this.resetDevSettingsDrafts();
        }
        if (canSwitch) {
          d.setActiveProjectId(targetProjectId);
        }
        this.newProjectError = translateApiError(
          d.getI18n(),
          enableRes.messageKey,
        );
        d.syncUrlState();
        await d.loadWorkspaceData(workspaceId);
        return;
      }
    }

    this.creatingProject = false;
    this.resetNewProjectDraft();
    const canSwitch =
      targetProjectId === d.getActiveProjectId() || !d.hasUnsavedTaskPane();
    if (canSwitch) {
      d.host
        .querySelector<HTMLDialogElement>("[data-mobile-drawer][open]")
        ?.close();
      d.cancelPendingProjectMutations();
      d.clearProjectViewTabs();
      if (targetProjectId !== d.getActiveProjectId()) {
        d.disposeTaskPane();
        d.setActiveTaskId(null);
      }
      d.setActiveProjectId(targetProjectId);
      d.setActiveView("list");
      d.setActiveCustomViewTabId(null);
      d.setAllowDefaultViewTab(true);
      d.setDefaultAppliedForProject(null);
      d.clearActiveProjectSnapshot();
      this.resetDevSettingsDrafts();
      d.setHighlightedTaskId(null);
    }
    d.syncUrlState(canSwitch);
    await d.loadWorkspaceData(workspaceId);
  }

  async handleCreateTask(
    title: string,
    statusId?: StatusId | null,
    sectionId?: SectionId | null,
    taskKind?: TaskKind,
    customFields?: Record<string, CustomFieldValue>,
    initial?: Pick<CreateTaskRequest, "assigneeId" | "completed">,
  ): Promise<boolean> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.creatingTask) return false;
    const isListDraftCreate = d.getActiveView() === "list";
    const token = d.guard.begin("createTask", "authority");
    this.creatingTask = true;
    if (isListDraftCreate) {
      this.taskTitleDraft = title;
      if (taskKind !== undefined) {
        this.taskKindDraft = taskKind;
      }
    }
    this.taskCreateError = "";
    this.taskCreateNotice = "";
    d.render();

    const res = await createTask(projectId, {
      title: title.trim(),
      ...initial,
      ...(statusId !== undefined ? { statusId } : {}),
      ...(sectionId !== undefined ? { sectionId } : {}),
      ...(taskKind !== undefined ? { taskKind } : {}),
      ...(customFields && Object.keys(customFields).length > 0
        ? { customFields }
        : {}),
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return false;
    }
    this.creatingTask = false;
    if (!res.ok) {
      this.taskCreateError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return false;
    }

    if (isListDraftCreate && this.taskTitleDraft === title) {
      this.taskTitleDraft = "";
      this.taskKindDraft = "task";
    }
    this.taskCreateNotice = d.getI18n().t("task.created");
    d.setHighlightedTaskId(res.data.task.id);
    await d.loadProjectData(projectId);
    return true;
  }

  async handleSaveWorkspaceSettings(devProjectsEnabled: boolean): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || !d.getWorkspaceSettings() || this.savingWorkspaceSettings) {
      return;
    }
    const token = d.guard.begin("workspaceSettingsSave", "workspaceAuthority");
    this.savingWorkspaceSettings = true;
    this.wsDevEnabledDraft = devProjectsEnabled;
    this.clearFeedback();
    d.render();

    const res = await updateWorkspaceSettings(workspaceId, {
      expectedUpdatedAt: d.getWorkspaceSettings()!.updatedAt,
      devProjectsEnabled,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingWorkspaceSettings = false;
    if (!res.ok) {
      this.workspaceSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }

    d.guard.bumpOp("workspaceData");
    d.setLoadingWorkspace(false);
    d.setWorkspaceSettings(res.data.settings);
    this.wsDevEnabledDraft = null;
    this.workspaceSettingsNotice = d.getI18n().t("settings.saved");
    const activeProjectId = d.getActiveProjectId();
    if (activeProjectId) await d.loadProjectData(activeProjectId);
    else d.render();
  }

  async submitProjectDevSettings(
    mode: "enable" | "update",
    prefix: string,
    startStatusId: StatusId | null,
  ): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.savingProjectSettings) return;
    const token = d.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    d.render();

    const res =
      mode === "enable"
        ? await enableDevProject(projectId, { prefix, startStatusId })
        : await updateDevProjectSettings(projectId, {
            prefix, startStatusId,
            expectedUpdatedAt: d.getProjects().find(p => p.id === projectId)?.devSettings?.updatedAt ?? "",
          });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }

    d.guard.bumpOp("projectData");
    this.devPrefixDirty = false;
    this.devStartStatusDirty = false;
    this.projectSettingsNotice =
      mode === "enable" && "keyedCount" in res.data
        ? d.getI18n().t("settings.enabledSummary", {
            count: res.data.keyedCount,
          })
        : d.getI18n().t("settings.saved");
    await d.loadWorkspaceData(workspaceId);
  }

  openQuickCreate(
    kind: QuickKind,
    dueOn?: string,
    origin?: "home" | "my-tasks" | "inbox" | "calendar",
    source?: InboxItemDto,
  ): void {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const userId = d.getActiveUserId();
    if (!workspaceId || !userId || d.isSpecialRoute()) return;
    const role = d.host.sessionProfile?.memberships.find(
      (m) => m.workspaceId === workspaceId,
    )?.role;
    const myTasks =
      d.getActiveView() === "my-tasks" && kind === "task"
        ? d.getMyTaskCreationContext()
        : undefined;
    const initialDue =
      dueOn ?? (myTasks?.due === "today" ? myTasks.asOfDate : undefined);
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
      host: d.host,
      i18n: d.getI18n(),
      workspaceId,
      userId,
      kind,
      projects: this.sidebarProjects(),
      workspaceWrite: role === "admin" || role === "member",
      activeProjectId: source?.projectId ?? d.getActiveProjectId(),
      assignToMe:
        !!source ||
        d.getActiveView() === "my-tasks" ||
        origin === "inbox" ||
        (!!dueOn && origin !== "calendar"),
      ...(source && { sourceHref: sourceUrl.href, noticeId: source.id }),
      ...(origin && { origin }),
      ...(initialDue && { dueOn: initialDue }),
      ...(myTasks && { myTasks }),
      onReveal: (id) => {
        if (
          d.getActiveWorkspaceId() !== workspaceId ||
          d.getActiveUserId() !== userId
        ) {
          return;
        }
        if (d.getActiveView() !== "my-tasks") {
          return void d.openTaskPane(id as TaskPublicId);
        }
        d.resetMyTaskFilterForReveal();
        d.syncUrlState();
        d.render();
        const row = d.host.querySelector<HTMLElement>(
          `[data-workbench-task="${id}"]`,
        );
        if (row) row.focus();
        else d.refreshWorkbenchView();
      },
      onCreated: (projectId) => {
        if (kind !== "task") return;
        if (isWorkbenchView(d.getActiveView())) d.refreshWorkbenchView();
        if (
          projectId &&
          projectId === d.getActiveProjectId() &&
          d.needsProjectTasks()
        ) {
          void d.loadProjectData(projectId);
        }
      },
      onOpen: (projectId, id) => {
        if (
          d.getActiveWorkspaceId() !== workspaceId ||
          d.getActiveUserId() !== userId
        ) {
          return;
        }
        if (kind === "note") {
          void d.selectSearchNote({ projectId, id: id as NoteId });
        } else if (projectId) {
          void this.handleOpenNavigationItem({
            projectId,
            targetType: "task",
            targetId: id as TaskPublicId,
          });
        }
      },
    });
  }

  moveProject(move: MoveSidebarProjectRequest): void {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const orders = this.sidebarOrders;
    if (!workspaceId) return;
    void orders.move(
      { ...move, expectedOrder: move.scope === "favorites"
          ? this.favoriteProjectIds() : this.sidebarProjects().map(p => p.id) },
      async (request) => {
        if (this.sidebarOrders !== orders) return null;
        const response = await moveSidebarProject(workspaceId, request);
        return response.ok ? response.data.projectIds : null;
      },
      (saved) => {
        if (this.sidebarOrders !== orders) return;
        d.refreshSidebar();
        d.host
          .querySelector<HTMLElement>("[data-order-scope] .prood-project-btn:focus")
          ?.scrollIntoView({ block: "nearest" });
        if (saved) {
          const region = d.host.querySelector("[data-live-region]");
          if (region) region.textContent = d.getI18n().t("sidebar.orderSaved");
        }
        if (d.getActiveView() === "home") {
          d.syncHomeProjects(this.sidebarProjects(), this.favoriteProjectIds());
        }
      },
    );
  }

  async refreshUserNavigation(workspaceId: WorkspaceId): Promise<void> {
    const d = this.deps;
    const token = d.guard.capture("workspaceData", "workspace");
    const orderRevision = this.sidebarOrders.revision;
    const favRes = await listUserFavorites(workspaceId);
    if (
      d.guard.isCurrent(token) &&
      d.getActiveWorkspaceId() === workspaceId &&
      favRes.ok &&
      Array.isArray(favRes.data?.favorites)
    ) {
      this.favorites = favRes.data.favorites;
      this.sidebarOrders.load("favorites", [], orderRevision);
      if (d.getActiveView() === "home") {
        d.syncHomeProjects(this.sidebarProjects(), this.favoriteProjectIds());
      }
      d.syncHeaderFavorite(this.favorites);
      d.refreshSidebar();
    }
  }

  async refreshArchivedProjects(workspaceId: WorkspaceId): Promise<void> {
    const d = this.deps;
    const token = d.guard.capture("workspaceData", "workspace");
    const res = await listProjects(workspaceId, { includeArchived: true });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    if (res.ok && Array.isArray(res.data?.projects)) {
      this.archivedProjects = res.data.projects.filter(
        (proj) => proj.archivedAt != null,
      );
      d.render();
    }
  }

  async handleToggleFavorite(
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
    currentlyFavorited: boolean,
  ): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId) return;
    const inflightKey = `${targetType}:${targetId}`;
    if (this.togglingFavorites.has(inflightKey)) return;
    this.togglingFavorites.add(inflightKey);
    const token = d.guard.capture("workspaceData", "workspace");
    try {
      const res = currentlyFavorited
        ? await removeUserFavorite(workspaceId, targetType, targetId)
        : await addUserFavorite(workspaceId, { targetType, targetId });
      if (
        !d.guard.isCurrent(token) ||
        d.getActiveWorkspaceId() !== workspaceId ||
        !res.ok
      ) {
        return;
      }
      await this.refreshUserNavigation(workspaceId);
    } finally {
      this.togglingFavorites.delete(inflightKey);
    }
  }

  async handleOpenNavigationItem(
    item: Pick<UserFavoriteItemDto, "targetType" | "targetId" | "projectId">,
  ): Promise<void> {
    const d = this.deps;
    if (
      d.deferMyTaskLeave(() => void this.handleOpenNavigationItem(item))
    ) {
      return;
    }
    if (d.hasUnsavedTaskPane()) {
      d.setLiveNotice(d.getI18n().t("taskPane.unsavedBlocked"));
      d.render();
      return;
    }
    if (item.targetType === "project") {
      await d.selectProject(item.projectId, true);
      return;
    }
    const startWorkspaceId = d.getActiveWorkspaceId();
    const selectPromise = d.selectProject(item.projectId, true, true);
    const navToken = d.guard.capture("routeNavigation", "project");
    const taskPaneSeqBefore = d.guard.getOpSeq("taskPane");
    await selectPromise;
    if (
      !d.host.isConnected ||
      d.getActiveWorkspaceId() !== startWorkspaceId ||
      d.getActiveProjectId() !== item.projectId ||
      !d.guard.isCurrent(navToken) ||
      d.guard.getOpSeq("taskPane") !== taskPaneSeqBefore
    ) {
      return;
    }
    await d.openTaskPane(item.targetId as TaskPublicId);
  }

  async handleToggleArchivedProjects(): Promise<void> {
    this.showArchivedProjects = !this.showArchivedProjects;
    this.restoreProjectError = "";
    this.deps.render();
    const workspaceId = this.deps.getActiveWorkspaceId();
    if (this.showArchivedProjects && workspaceId) {
      await this.refreshArchivedProjects(workspaceId);
    }
  }

  async submitProjectGeneralUpdate(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    if (!workspaceId || !project || this.savingProjectSettings) return;
    const token = d.guard.begin("projectSettingsSave", "authority");
    const sourceDraft: ProjectEditDraft = this.projEditDirty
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
    d.render();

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
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== project.id
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }
    d.guard.bumpOp("projectData");
    this.projEditDirty = false;
    this.projectSettingsNotice = d
      .getI18n()
      .t("settings.projectGeneralSaved");
    await d.loadWorkspaceData(workspaceId);
  }

  applyClonedProjectResult(res: {
    project: { id: ProjectId };
    summary?: {
      createdSectionCount: number;
      createdTaskCount: number;
      createdDependencyCount: number;
      createdCustomFieldCount: number;
      createdViewTabCount: number;
      createdAutomationRuleCount: number;
    };
  }): void {
    const d = this.deps;
    const wsId = d.getActiveWorkspaceId();
    if (!wsId) return;
    d.guard.bumpOp("workspaceData");
    if (!d.hasUnsavedTaskPane()) {
      d.resetProjectScopedState({ preserveView: true });
      d.setActiveProjectId(res.project.id);
    }
    const s = res.summary;
    this.projectSettingsNotice = s
      ? d.getI18n().t("reuse.cloneSummary", {
          sections: s.createdSectionCount,
          tasks: s.createdTaskCount,
          deps: s.createdDependencyCount,
          fields: s.createdCustomFieldCount,
          tabs: s.createdViewTabCount,
          rules: s.createdAutomationRuleCount,
        })
      : d.getI18n().t("settings.projectCloned");
    void d.loadWorkspaceData(wsId);
  }

  async handleCloneActiveProject(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    if (!workspaceId || !project || this.savingProjectSettings) return;
    const token = d.guard.begin("projectSettingsSave", "workspaceAuthority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    d.render();

    const res = await cloneProject(project.id, {
      includeSections: true,
      includeViewTabs: true,
      includeTasks: this.cloneIncludeTasks,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }
    d.guard.bumpOp("workspaceData");
    if (!d.hasUnsavedTaskPane()) {
      d.resetProjectScopedState({ preserveView: true });
      d.setActiveProjectId(res.data.project.id);
    }
    this.projectSettingsNotice = d.getI18n().t("settings.projectCloned");
    await d.loadWorkspaceData(workspaceId);
  }

  async handleArchiveActiveProject(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    if (!workspaceId || !project || this.savingProjectSettings) {
      return;
    }
    if (d.hasUnsavedTaskPane()) {
      const msg = d.getI18n().t("taskPane.unsavedBlocked");
      this.projectSettingsError = msg;
      d.setLiveNotice(msg);
      d.render();
      return;
    }
    const token = d.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    d.render();

    const res = await archiveProject(project.id, {
      expectedVersion: project.version,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }
    d.guard.bumpOp("workspaceData");
    d.resetProjectScopedState({ preserveView: true });
    const nextProjects = d.getProjects().filter((p) => p.id !== project.id);
    d.setProjects(nextProjects);
    d.setActiveProjectId(nextProjects[0]?.id ?? null);
    this.projectSettingsNotice = d.getI18n().t("settings.projectArchived");
    await d.loadWorkspaceData(workspaceId);
  }

  async handleRestoreProject(projectId: ProjectId): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || this.savingProjectSettings || this.restoringProject) {
      return;
    }
    const project = this.archivedProjects.find(item => item.id === projectId);
    if (!project) return;
    const token = d.guard.begin("projectSettingsSave", "workspaceAuthority");
    this.savingProjectSettings = true;
    this.restoringProject = true;
    this.restoreProjectError = "";
    this.clearFeedback();
    d.render();

    const res = await restoreProject(projectId, { expectedVersion: project.version });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      this.restoringProject = false;
      return;
    }
    this.savingProjectSettings = false;
    this.restoringProject = false;
    if (!res.ok) {
      const msg = translateApiError(d.getI18n(), res.messageKey);
      this.projectSettingsError = msg;
      this.restoreProjectError = msg;
      d.render();
      return;
    }
    d.guard.bumpOp("workspaceData");
    if (!d.hasUnsavedTaskPane()) {
      d.resetProjectScopedState({ preserveView: true });
      d.setActiveProjectId(res.data.project.id);
    }
    this.projectSettingsNotice = d.getI18n().t("settings.projectRestored");
    await d.loadWorkspaceData(workspaceId);
  }

  async handleDeleteActiveProject(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    if (!workspaceId || !project || this.savingProjectSettings) {
      return;
    }
    if (d.hasUnsavedTaskPane()) {
      const msg = d.getI18n().t("taskPane.unsavedBlocked");
      this.projectSettingsError = msg;
      d.setLiveNotice(msg);
      d.render();
      return;
    }
    const token = d.guard.begin("projectSettingsSave", "authority");
    this.savingProjectSettings = true;
    this.clearFeedback();
    d.render();

    const res = await deleteProject(project.id, {
      expectedVersion: project.version,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingProjectSettings = false;
    if (!res.ok) {
      this.projectSettingsError = translateApiError(
        d.getI18n(),
        res.messageKey,
      );
      d.render();
      return;
    }
    d.guard.bumpOp("workspaceData");
    d.resetProjectScopedState({ preserveView: true });
    const nextProjects = d.getProjects().filter((p) => p.id !== project.id);
    d.setProjects(nextProjects);
    d.setActiveProjectId(nextProjects[0]?.id ?? null);
    this.projectSettingsNotice = d.getI18n().t("settings.projectDeleted");
    await d.loadWorkspaceData(workspaceId);
  }
}
