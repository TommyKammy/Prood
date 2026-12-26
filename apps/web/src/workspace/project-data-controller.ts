import type {
  CustomFieldDefinitionDto,
  ProjectDevSettingsResponse,
  ProjectDto,
  ProjectSectionDto,
  TaskDto,
  TaskPlacementDto,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceAiSettingsResponse,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import type {
  ProjectId,
  TaskPublicId,
  WorkspaceId,
} from "@prood/domain";
import {
  apiRequest,
  getProjectDevSettings,
  getWorkspaceSettings,
  listProjectTasks,
  listProjects,
  recordUserRecent,
  type TaskFilterState,
} from "../api.js";
import { listCustomFields, listProjectSections } from "../task-api.js";
import type { I18nInstance } from "../i18n/messages.js";
import {
  listProjectViewTabs,
  viewTabFiltersToTaskFilters,
} from "../project-view-data.js";
import type { ShellView } from "../shell-views.js";
import type { SidebarOrders } from "../sidebar-order.js";
import type { TaskPaneController } from "../task-pane.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { WorkspaceRealtimeBridge } from "./realtime-bridge.js";
import {
  hasActiveTaskFilters,
  isFilterView,
  isScheduleView,
  isSupportedLocaleValue,
  isTaskPaneView,
  sameTaskFilters,
  sortViewTabs,
} from "./routing.js";
import { translateApiError } from "./runtime-context.js";
import type { ViewTabsController } from "./view-tabs-controller.js";

// A workspace refresh and a status mutation can complete in either order.
// Revisions are only comparable within a field. If the role changed while
// the request was pending, don't resurrect the previous definition.
export function reconcileStatuses(
  before: ProjectDto["statuses"], current: ProjectDto["statuses"], incoming: ProjectDto["statuses"],
): ProjectDto["statuses"] {
  if (current[0]?.fieldId !== incoming[0]?.fieldId) {
    return current[0]?.fieldId !== before[0]?.fieldId ? current : incoming;
  }
  return (current[0]?.fieldVersion ?? 0) > (incoming[0]?.fieldVersion ?? 0) ? current : incoming;
}

export interface ProjectDataControllerDeps {
  guard: WorkspaceGenerationGuard;
  getRealtimeBridge: () => WorkspaceRealtimeBridge;
  getI18n: () => I18nInstance;
  setLocale: (locale: "en" | "ja") => Promise<void>;
  getLocaleExplicitlySet: () => boolean;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  setActiveProjectId: (projectId: ProjectId | null) => void;
  getActiveView: () => ShellView;
  setActiveView: (view: ShellView) => void;
  getActiveTaskId: () => TaskPublicId | null;
  getTaskFilters: () => TaskFilterState;
  setTaskFilters: (filters: TaskFilterState) => void;
  getSidebarOrders: () => SidebarOrders;
  getUnreadInboxCount: () => number | null;
  scheduleUnreadCount: () => void;
  getViewTabs: () => ViewTabsController;
  ensureTabUI: () => Promise<void>;
  ensureViewMessages: () => Promise<void>;
  ensureActiveView: () => Promise<void>;
  syncUrlState: () => void;
  syncAuthorityState: () => boolean;
  syncAiAvailabilityTargets: () => void;
  syncSearchPaletteLabels: () => void;
  render: () => void;
  refreshUserNavigation: (workspaceId: WorkspaceId) => void;
  getShowArchivedProjects: () => boolean;
  refreshArchivedProjects: (workspaceId: WorkspaceId) => void;
  refreshTemplates: (workspaceId: WorkspaceId, projectId: ProjectId | null) => void;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  resetProjectScopedState: () => void;
  cancelPendingProjectMutations: () => void;
  resetDevSettingsDrafts: () => void;
  setWorkspaceSettingsError: (error: string) => void;
  setWsDevEnabledDraft: (draft: boolean | null) => void;
  setProjectSettingsError: (error: string) => void;
  syncDevDraftsFromResponse: (dev: ProjectDevSettingsResponse) => void;
  clearDevDraftsIfClean: () => void;
  syncTaskStatusDraft: (project: ProjectDto | null) => void;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  getTaskPane: () => TaskPaneController | null;
  getTaskPaneTaskId: () => TaskPublicId | null;
  openTaskPane: (taskId: TaskPublicId) => Promise<void>;
  getLastRecordedRecentProjectId: () => ProjectId | null;
  setLastRecordedRecentProjectId: (id: ProjectId | null) => void;
}

/**
 * Owns workspace and project snapshot loading, task/section/custom-field caches,
 * and monotonic section load generation tracking.
 */
export class ProjectDataController {
  projects: ProjectDto[] = [];
  workspaceSettings: WorkspaceSettingsDto | null = null;
  aiAvailability: WorkspaceAiPublicAvailabilityDto | null = null;
  private aiAvailabilitySeq = 0;
  tasks: TaskDto[] = [];
  placements: TaskPlacementDto[] = [];
  boardParents: TaskDto[] = [];
  boardFiltersLoaded: TaskFilterState | null = null;
  lastAppliedAsOfDate = "";
  visibleTaskIds: TaskPublicId[] | null = null;
  sections: ProjectSectionDto[] = [];
  unsectioned?: ProjectSectionDto;
  customFields: CustomFieldDefinitionDto[] = [];
  fieldLoad: "loading" | "failed" | "ready" = "loading";
  sectionsLoadedFor: ProjectId | null = null;
  sectionsLoadError = "";
  activeDevSettings: ProjectDevSettingsResponse | null = null;
  loadingWorkspace = false;
  workspaceLoadError = "";
  tasksLoadedFor: ProjectId | null = null;
  taskLoadError = "";

  private readonly sectionCache = new Map<ProjectId, ProjectSectionDto[]>();
  private readonly sectionLoadGen = new Map<ProjectId, number>();
  private globalSectionEpoch = 0;
  private readonly deps: ProjectDataControllerDeps;

  constructor(deps: ProjectDataControllerDeps) {
    this.deps = deps;
  }

  needsProjectTasks(): boolean {
    const view = this.deps.getActiveView();
    return (
      view === "list" ||
      view === "board" ||
      isScheduleView(view) ||
      (this.deps.getActiveTaskId() !== null && isTaskPaneView(view))
    );
  }

  shouldFilterTasksForActiveView(): boolean {
    return (
      isFilterView(this.deps.getActiveView()) &&
      hasActiveTaskFilters(this.deps.getTaskFilters())
    );
  }

  clearProjectDataFields(): void {
    this.tasksLoadedFor = null;
    this.boardFiltersLoaded = null;
    this.boardParents = [];
    this.sections = [];
    this.unsectioned = undefined;
    this.customFields = [];
    this.fieldLoad = "loading";
    this.sectionsLoadedFor = null;
    this.sectionsLoadError = "";
    this.invalidateSectionCache();
    this.lastAppliedAsOfDate = "";
    this.visibleTaskIds = null;
  }

  clearActiveProjectSnapshot(): void {
    this.tasks = [];
    this.placements = [];
    this.activeDevSettings = null;
    this.taskLoadError = "";
  }

  clearWorkspaceData(): void {
    this.projects = [];
    this.workspaceSettings = null;
    this.aiAvailabilitySeq += 1;
    this.aiAvailability = null;
    this.clearProjectDataFields();
    this.clearActiveProjectSnapshot();
    this.loadingWorkspace = false;
    this.workspaceLoadError = "";
  }

  setAiAvailability(availability: WorkspaceAiPublicAvailabilityDto | null): void {
    this.aiAvailabilitySeq += 1;
    this.aiAvailability = availability;
  }

  async refreshAiAvailability(workspaceId: WorkspaceId): Promise<void> {
    const d = this.deps;
    if (d.getActiveWorkspaceId() !== workspaceId) return;
    const seq = ++this.aiAvailabilitySeq;
    const res = await apiRequest<WorkspaceAiSettingsResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/settings`,
    );
    if (
      seq !== this.aiAvailabilitySeq ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    if (res.ok) {
      this.aiAvailability = res.data.availability;
    } else if (res.status === 401 || res.status === 403 || res.status === 404) {
      this.aiAvailability = null;
    } else {
      return;
    }
    d.syncAiAvailabilityTargets();
  }

  invalidateSectionCache(projectId?: ProjectId): void {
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

  beginSectionLoad(projectId: ProjectId): { epoch: number; gen: number } {
    const gen = (this.sectionLoadGen.get(projectId) ?? 0) + 1;
    this.sectionLoadGen.set(projectId, gen);
    return { epoch: this.globalSectionEpoch, gen };
  }

  isCurrentSectionLoad(
    projectId: ProjectId,
    token: { epoch: number; gen: number },
  ): boolean {
    return (
      this.globalSectionEpoch === token.epoch &&
      this.sectionLoadGen.get(projectId) === token.gen
    );
  }

  sortProjectSections(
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

  getCachedSections(projectId: ProjectId): ProjectSectionDto[] {
    return this.sectionsLoadedFor === projectId
      ? this.sections
      : (this.sectionCache.get(projectId) ?? []);
  }

  async loadSectionsForProject(
    projectId: ProjectId,
    force = false,
  ): Promise<ProjectSectionDto[]> {
    if (!force) {
      if (this.sectionsLoadedFor === projectId) {
        return this.sections;
      }
      const cached = this.sectionCache.get(projectId);
      if (cached) {
        return cached;
      }
    }
    const wsId = this.deps.getActiveWorkspaceId();
    if (!wsId || !this.projects.some((item) => item.id === projectId)) {
      throw new Error("Project sections unavailable");
    }
    const sectionToken = this.beginSectionLoad(projectId);
    const res = await listProjectSections(projectId);
    if (
      this.deps.getActiveWorkspaceId() !== wsId ||
      !this.projects.some((item) => item.id === projectId) ||
      !this.isCurrentSectionLoad(projectId, sectionToken)
    ) {
      throw new Error("Superseded section request");
    }
    if (!res.ok || !Array.isArray(res.data?.sections)) {
      throw new Error(
        res.ok ? "Invalid sections response" : res.messageKey,
      );
    }
    const sorted = this.sortProjectSections(res.data.sections);
    this.sectionCache.set(projectId, sorted);
    if (
      projectId === this.sectionsLoadedFor ||
      projectId === this.deps.getActiveProjectId()
    ) {
      this.sections = sorted;
      this.unsectioned = res.data.unsectioned;
      this.sectionsLoadedFor = projectId;
    }
    return sorted;
  }

  async loadWorkspaceData(
    workspaceId: WorkspaceId,
    silent = false,
    syncRealtime: (viewsReady: Promise<unknown>) => Promise<void> | undefined,
  ): Promise<void> {
    const d = this.deps;
    const token = d.guard.begin("workspaceData", "session");
    if (!silent || d.getUnreadInboxCount() === null) d.scheduleUnreadCount();
    const orderRevision = d.getSidebarOrders().revision;
    const projectSeqBefore = d.guard.getOpSeq("projectData");
    const projectsBefore = this.projects;
    if (!silent) {
      this.loadingWorkspace = true;
      this.workspaceLoadError = "";
      d.render();
    }
    const viewsReady = Promise.all([
      d.ensureTabUI(),
      d.ensureViewMessages(),
      d.ensureActiveView(),
    ]);
    const ready = syncRealtime(viewsReady);
    const snapshot = async () => {
      if (ready) {
        await ready;
        if (!d.guard.isCurrent(token) || d.getActiveWorkspaceId() !== workspaceId) {
          return null;
        }
      }
      const aiSeq = ++this.aiAvailabilitySeq;
      const [projRes, wsSettingsRes, aiSettingsRes] = await Promise.all([
        listProjects(workspaceId),
        getWorkspaceSettings(workspaceId),
        apiRequest<WorkspaceAiSettingsResponse>(
          `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/settings`,
        ),
      ]);
      return { projRes, wsSettingsRes, aiSettingsRes, aiSeq };
    };
    const [workspace] = await Promise.all([
      snapshot(),
      viewsReady,
    ]);
    if (!workspace) return;
    const { projRes, wsSettingsRes, aiSettingsRes, aiSeq } = workspace;
    if (!d.guard.isCurrent(token) || d.getActiveWorkspaceId() !== workspaceId) {
      return;
    }

    const tabs = d.getViewTabs();
    this.loadingWorkspace = false;
    if (!projRes.ok) {
      this.projects = [];
      d.setActiveProjectId(null);
      tabs.activeCustomViewTabId = null;
      tabs.clearProjectViewTabs();
      this.clearProjectDataFields();
      this.clearActiveProjectSnapshot();
      d.resetDevSettingsDrafts();
      this.workspaceLoadError = translateApiError(
        d.getI18n(),
        projRes.messageKey,
      );
      d.render();
      return;
    }

    if (this.projects === projectsBefore) {
      this.projects = projRes.data.projects;
    } else {
      const previous = new Map(projectsBefore.map(p => [p.id, p.statuses]));
      const current = new Map(this.projects.map(p => [p.id, p.statuses]));
      this.projects = projRes.data.projects.map(p => {
        const before = previous.get(p.id);
        const now = current.get(p.id);
        if (!before || !now || before === now) return p;
        const statuses = reconcileStatuses(before, now, p.statuses);
        return { ...p, statuses, statusFieldId: statuses[0]?.fieldId ?? null };
      });
    }
    d.syncSearchPaletteLabels();
    d.getSidebarOrders().load(
      "projects",
      projRes.data.sidebarProjectIds ?? [],
      orderRevision,
    );
    if (wsSettingsRes.ok) {
      this.workspaceSettings = wsSettingsRes.data.settings;
      d.setWorkspaceSettingsError("");
      if (
        !d.getLocaleExplicitlySet() &&
        isSupportedLocaleValue(this.workspaceSettings.defaultLocale) &&
        this.workspaceSettings.defaultLocale !== d.getI18n().getLocale()
      ) {
        await d.setLocale(this.workspaceSettings.defaultLocale);
        if (
          !d.guard.isCurrent(token) ||
          d.getActiveWorkspaceId() !== workspaceId
        ) {
          return;
        }
      }
    } else {
      this.workspaceSettings = null;
      d.setWsDevEnabledDraft(null);
      d.setWorkspaceSettingsError(
        translateApiError(d.getI18n(), wsSettingsRes.messageKey),
      );
    }
    if (aiSeq === this.aiAvailabilitySeq) {
      if (aiSettingsRes.ok) {
        this.aiAvailability = aiSettingsRes.data.availability;
      } else if (
        aiSettingsRes.status === 401 ||
        aiSettingsRes.status === 403 ||
        aiSettingsRes.status === 404
      ) {
        this.aiAvailability = null;
      }
      d.syncAiAvailabilityTargets();
    }

    const supersededByNewerProjectOp =
      silent && d.guard.getOpSeq("projectData") !== projectSeqBefore;
    let projectSwitched = false;
    const workspaceNotes =
      d.getActiveView() === "notes" && d.getActiveProjectId() === null;
    if (
      !workspaceNotes &&
      !this.projects.some((project) => project.id === d.getActiveProjectId())
    ) {
      projectSwitched = true;
      if (d.getActiveProjectId() !== null) {
        d.resetProjectScopedState();
      } else {
        d.cancelPendingProjectMutations();
        tabs.clearProjectViewTabs();
        this.clearProjectDataFields();
        this.clearActiveProjectSnapshot();
        this.visibleTaskIds = null;
        d.resetDevSettingsDrafts();
      }
      d.setActiveProjectId(this.projects[0]?.id ?? null);
    }
    const authorityChanged = d.syncAuthorityState();
    d.syncUrlState();
    d.render();

    if (!authorityChanged && !projectSwitched && supersededByNewerProjectOp) {
      return;
    }
    const activeProjectId = d.getActiveProjectId();
    // Start foreground requests before recents, favorites and archived projects
    // compete for connection slots. The sidebar can still load in parallel.
    tabs.viewTabsLoadedFor = null;
    const loadingProject = activeProjectId ? d.loadProjectData(activeProjectId) : null;
    if (activeProjectId && d.getLastRecordedRecentProjectId() !== activeProjectId) {
      d.setLastRecordedRecentProjectId(activeProjectId);
      void recordUserRecent(workspaceId, {
        targetType: "project",
        targetId: activeProjectId,
      });
    }
    d.refreshUserNavigation(workspaceId);
    if (d.getShowArchivedProjects()) {
      d.refreshArchivedProjects(workspaceId);
    }
    if (loadingProject) {
      await loadingProject;
    } else {
      d.refreshTemplates(workspaceId, null);
      this.clearActiveProjectSnapshot();
      d.resetDevSettingsDrafts();
      d.render();
    }
  }

  async loadProjectData(projectId: ProjectId): Promise<void> {
    const d = this.deps;
    const tabs = d.getViewTabs();
    const token = d.guard.begin("projectData", "workspace");
    const needsTasks = this.needsProjectTasks();
    const realtimeBridge = d.getRealtimeBridge();
    if (needsTasks) realtimeBridge.beginProjectLoad();
    else realtimeBridge.clearPendingEvents();
    this.taskLoadError = "";
    const workspaceId = d.getActiveWorkspaceId();
    const project = this.projects.find((item) => item.id === projectId) ?? null;
    d.syncTaskStatusDraft(project);
    const useFilter = this.shouldFilterTasksForActiveView();
    const boardFilters = d.getActiveView() === "board" ? d.getTaskFilters() : null;
    const needsViewTabs = tabs.viewTabsLoadedFor !== projectId;
    const viewTabsToken = needsViewTabs
      ? d.guard.begin("viewTabsLoad", "project")
      : null;
    if (needsViewTabs) {
      tabs.viewTabsLoading = true;
      tabs.viewTabsError = "";
    }
    const sectionToken = this.beginSectionLoad(projectId);

    const snapshot = Promise.all([
      needsTasks
        ? listProjectTasks(projectId, useFilter ? d.getTaskFilters() : undefined)
        : null,
      getProjectDevSettings(projectId),
      needsViewTabs ? listProjectViewTabs(projectId) : Promise.resolve(null),
      listProjectSections(projectId),
      listCustomFields(projectId),
    ]);
    if (workspaceId) d.refreshTemplates(workspaceId, projectId);
    const [tasksRes, devRes, tabsRes, sectionsRes, customFieldsRes] = await snapshot;
    if (!d.guard.isCurrent(token) || d.getActiveProjectId() !== projectId) {
      return;
    }

    if (customFieldsRes.ok && Array.isArray(customFieldsRes.data?.fields)) {
      this.customFields = customFieldsRes.data.fields.filter(
        (field) => field.projectId === projectId,
      );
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
        d.getTaskPane()?.refreshSections?.();
      } else {
        if (this.sectionsLoadedFor !== projectId) {
          this.sections = [];
          this.unsectioned = undefined;
        }
        this.sectionsLoadError =
          !sectionsRes.ok && sectionsRes.status !== 404
            ? translateApiError(d.getI18n(), sectionsRes.messageKey)
            : "";
      }
    }

    let shouldReload = false;

    if (needsViewTabs && viewTabsToken && d.guard.isCurrent(viewTabsToken)) {
      const applied = tabs.applyLoadedTabsResult(
        projectId,
        tabsRes,
        useFilter,
        { treat404AsEmpty: true },
      );
      if (applied.shouldReload) {
        shouldReload = true;
      }
    }

    // A different tab can detach a field while a personal filter or bookmarked
    // URL still references it. Only drop stale tokens after a successful field read.
    const currentFilters = d.getTaskFilters();
    if (
      !shouldReload &&
      useFilter &&
      tasksRes &&
      !tasksRes.ok &&
      tasksRes.status === 400 &&
      customFieldsRes.ok &&
      currentFilters.cf?.length
    ) {
      const active = new Set<string>(this.customFields.map((field) => field.id));
      const cf = currentFilters.cf.filter((tok) => active.has(tok.split(":")[0]!));
      if (cf.length !== currentFilters.cf.length) {
        d.setTaskFilters({ ...currentFilters, cf });
        d.syncUrlState();
        shouldReload = true;
      }
    }

    // The task query returns matches only. Resolve missing board ancestors in one
    // project-scoped read and keep them separate from the actual filter results.
    const parents: TaskDto[] = [];
    if (!shouldReload && d.getActiveView() === "board" && useFilter && tasksRes?.ok) {
      const matches = tasksRes.data.tasks;
      const known = new Set(matches.map((task) => task.id));
      if (matches.some((task) => task.parentTaskId && !known.has(task.parentTaskId))) {
        const context = await listProjectTasks(projectId);
        if (!d.guard.isCurrent(token) || d.getActiveProjectId() !== projectId) return;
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
    const buffered = realtimeBridge.consumePendingEvents();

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
          ? realtimeBridge.replayOnSnapshot(
              tasksRes.data.tasks,
              projectId,
              buffered,
            )
          : null;
      if (replayed) {
        this.tasks = replayed.tasks;
        if (replayed.highlightedTaskId !== undefined) {
          d.setHighlightedTaskId(replayed.highlightedTaskId);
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
      this.taskLoadError = translateApiError(d.getI18n(), tasksRes.messageKey);
    }
    if (devRes.ok) {
      this.activeDevSettings = devRes.data;
      d.syncDevDraftsFromResponse(devRes.data);
      d.setProjectSettingsError("");
    } else {
      this.activeDevSettings = null;
      d.clearDevDraftsIfClean();
      d.setProjectSettingsError(
        translateApiError(d.getI18n(), devRes.messageKey),
      );
    }

    if (tabs.applyPendingProjectDefault(projectId)) {
      d.render();
      void d.loadProjectData(projectId);
      return;
    }

    d.syncSearchPaletteLabels();
    d.render();
    if (shouldReload) {
      void d.loadProjectData(projectId);
    }
    // A URL can retain a task while the selected tab hides the pane. Mounting
    // it here would fetch all subtasks even on Automation or Dashboard.
    const activeTaskId = d.getActiveTaskId();
    const taskPane = d.getTaskPane();
    const taskPaneTaskId = d.getTaskPaneTaskId();
    if (activeTaskId && !taskPane && isTaskPaneView(d.getActiveView())) {
      void d.openTaskPane(activeTaskId);
    } else if (taskPane && taskPaneTaskId && tasksRes?.ok) {
      const matched =
        this.tasks.find((item) => item.id === taskPaneTaskId) ?? null;
      if (!useFilter || matched !== null) {
        taskPane.reconcileTask(matched, useFilter ? undefined : this.tasks);
      }
    }
  }
}
