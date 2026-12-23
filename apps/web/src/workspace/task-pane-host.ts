import type {
  ProjectDto,
  ProjectSectionDto,
  TaskDto,
  TaskPlacementDto,
  UserFavoriteItemDto,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import type {
  NoteId,
  ProjectId,
  TaskPublicId,
  WorkspaceId,
} from "@prood/domain";
import { recordUserRecent } from "../api.js";
import type { CompletionFeedback } from "../completion-feedback.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { PortfoliosViewController } from "../portfolios-view.js";
import { canWriteProject } from "../project-permissions.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import type { TaskPaneController } from "../task-pane.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import { isTaskPaneView } from "./routing.js";
import { resolveWorkspaceTodayIso } from "./task-view-model.js";

export interface TaskPaneHostDeps {
  host: ProodShellElement;
  guard: WorkspaceGenerationGuard;
  completionFeedback: CompletionFeedback;
  getI18n: () => I18nInstance;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  getActiveView: () => ShellView;
  getActiveTaskId: () => TaskPublicId | null;
  setActiveTaskId: (taskId: TaskPublicId | null) => void;
  getProjects: () => ProjectDto[];
  getTasks: () => TaskDto[];
  setTasks: (tasks: TaskDto[]) => void;
  getPlacements: () => TaskPlacementDto[];
  getVisibleTaskIds: () => TaskPublicId[] | null;
  getWorkspaceSettings: () => WorkspaceSettingsDto | null;
  getAiAvailability: () => WorkspaceAiPublicAvailabilityDto | null;
  getCachedSections: (projectId: ProjectId) => ProjectSectionDto[];
  loadSectionsForProject: (
    projectId: ProjectId,
    force?: boolean,
  ) => Promise<ProjectSectionDto[]>;
  getFavorites: () => UserFavoriteItemDto[];
  setFavorites: (favorites: UserFavoriteItemDto[]) => void;
  getPortfoliosCtrl: () => PortfoliosViewController | null;
  needsProjectTasks: () => boolean;
  shouldFilterTasksForActiveView: () => boolean;
  isSpecialRoute: () => boolean;
  ensureCopySupport: () => Promise<void>;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  selectProject: (projectId: ProjectId, switchToList?: boolean) => Promise<void>;
  selectSearchNote: (item: { id: NoteId; projectId: ProjectId | null }) => Promise<void>;
  refreshUserNavigation: (workspaceId: WorkspaceId) => void;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  syncUrlState: () => void;
  render: () => void;
}

/**
 * Owns TaskPane lazy mounting, open/close lifecycle, focus restoration,
 * keyboard task navigation, and post-save/copy/delete synchronization.
 */
export class TaskPaneHost {
  taskPane: TaskPaneController | null = null;
  taskPaneTaskId: TaskPublicId | null = null;
  private taskPaneReturnFocusTaskId: TaskPublicId | null = null;
  private taskPaneReturnFocusEl: HTMLElement | null = null;
  private readonly deps: TaskPaneHostDeps;

  constructor(deps: TaskPaneHostDeps) {
    this.deps = deps;
  }

  async ensureTaskPane(taskId: TaskPublicId): Promise<void> {
    const d = this.deps;
    const projects = d.getProjects();
    const project =
      projects.find((item) => item.id === d.getActiveProjectId()) ?? projects[0];
    if (!project || d.getActiveTaskId() !== taskId) return;
    if (this.taskPane && this.taskPaneTaskId === taskId) return;
    const token = d.guard.begin("taskPane", "project");
    const [mod] = await Promise.all([
      import("../task-pane.js"),
      d.host.ensureViewMessages(),
      d.ensureCopySupport(),
    ]);
    if (
      !d.guard.isCurrent(token) ||
      typeof document === "undefined" ||
      !d.host.isConnected ||
      d.getActiveTaskId() !== taskId ||
      !d.getProjects().some((item) => item.id === project.id)
    ) {
      return;
    }
    const initiallyExpanded =
      this.taskPane?.element.classList.contains("is-expanded");
    this.dispose(true);
    const activeWorkspaceId = d.getActiveWorkspaceId();
    const aiAvailability = d.getAiAvailability();
    this.taskPane = new mod.TaskPaneController({
      today: () =>
        resolveWorkspaceTodayIso(d.getWorkspaceSettings()?.timezone ?? "UTC"),
      feedback: d.completionFeedback,
      initiallyExpanded,
      getAdjacentTask:
        d.getActiveView() === "list"
          ? (direction) => {
              const order = d.getVisibleTaskIds() ?? [];
              const index = order.indexOf(taskId);
              return index < 0 ? undefined : order[index + direction];
            }
          : undefined,
      taskId,
      project,
      projects: d.getProjects(),
      getProjects: () => d.getProjects(),
      onMembershipChanged: (id) => {
        if (d.getActiveProjectId() === id) void d.loadProjectData(id);
      },
      getTasks: () => d.getTasks(),
      getSections: (pid) => d.getCachedSections(pid),
      loadSections: (pid, force = false) =>
        d.loadSectionsForProject(pid, force),
      i18n: d.getI18n(),
      canWrite: canWriteProject(project),
      currentUserId: d.host.sessionProfile?.user.id ?? null,
      workspaceId: activeWorkspaceId ?? undefined,
      aiTaskSummaryEnabled: Boolean(
        aiAvailability?.enabled &&
          aiAvailability.configuredPurposes.includes("task_summary"),
      ),
      onOpenNote: (noteId, projectId) =>
        void d.selectSearchNote({ id: noteId, projectId }),
      isWorkspaceAdmin:
        d.host.sessionProfile?.memberships.find(
          (membership) => membership.workspaceId === activeWorkspaceId,
        )?.role === "admin",
      onClose: () => this.closeTaskPane(),
      onTaskSaved: (task, moved) => void this.handlePaneTaskSaved(task, moved),
      onTaskDeleted: (deletedId) => void this.handlePaneTaskDeleted(deletedId),
      onOpenTask: (nextId) => void this.openTaskPane(nextId),
      onCopyCreated: (task) => void this.handlePaneCopyCreated(task),
      onSubtaskCreated: () => {
        const pid = d.getActiveProjectId();
        if (pid) void d.loadProjectData(pid);
      },
      onNextRecurringTaskCreated: () => {
        const pid = d.getActiveProjectId();
        if (pid) void d.loadProjectData(pid);
      },
    });
    this.taskPaneTaskId = taskId;
    this.taskPane.element.hidden =
      d.host.authState !== "authenticated" ||
      d.isSpecialRoute() ||
      !isTaskPaneView(d.getActiveView());
    d.host.appendChild(this.taskPane.element);
    if (d.getActiveView() === "list" && !initiallyExpanded) {
      d.host
        .querySelector<HTMLElement>(`[data-task-row="${taskId}"]`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  dispose(preserveFocusReturn = false): void {
    this.deps.guard.bumpOp("taskPane");
    this.taskPane?.destroy();
    this.taskPane = null;
    this.taskPaneTaskId = null;
    if (!preserveFocusReturn) {
      this.taskPaneReturnFocusTaskId = null;
      this.taskPaneReturnFocusEl = null;
    }
  }

  async openTaskPane(taskId: TaskPublicId): Promise<void> {
    const d = this.deps;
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
    if (d.getActiveTaskId() !== taskId) {
      const hadTaskList = d.needsProjectTasks();
      d.setActiveTaskId(taskId);
      const pid = d.getActiveProjectId();
      if (!hadTaskList && d.needsProjectTasks() && pid) {
        void d.loadProjectData(pid);
      }
      d.syncUrlState();
      d.render();
    }
    const view = d.getActiveView();
    if (
      view === "timeline" ||
      (view === "list" && d.getVisibleTaskIds()?.includes(taskId))
    ) {
      this.taskPaneReturnFocusTaskId = taskId;
    }
    const wsId = d.getActiveWorkspaceId();
    if (wsId) {
      void recordUserRecent(wsId, { targetType: "task", targetId: taskId });
    }
    await this.ensureTaskPane(taskId);
  }

  private restoreTaskPaneFocus(
    returnTaskId: TaskPublicId | null,
    returnEl: HTMLElement | null,
  ): void {
    const d = this.deps;
    if (typeof document === "undefined") return;
    if (d.getActiveView() === "portfolios" && returnTaskId) {
      d.getPortfoliosCtrl()?.returnFromTask(returnTaskId);
    }
    if (returnTaskId && d.getActiveView() === "timeline") {
      const row =
        d.host.querySelector<HTMLElement>(
          `[data-layout="compact"] [data-timeline-bar="${returnTaskId}"]`,
        ) ??
        d.host.querySelector<HTMLElement>(
          `[data-timeline-task="${returnTaskId}"]`,
        ) ??
        d.host.querySelector<HTMLElement>(
          `[data-timeline-unscheduled="${returnTaskId}"]`,
        );
      if (row) {
        row.focus({ preventScroll: true });
        row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        return;
      }
    }
    if (returnTaskId) {
      const originTarget = d.host.querySelector<HTMLElement>(
        `[data-task-row="${returnTaskId}"], [data-board-open="${returnTaskId}"]`,
      );
      if (originTarget && originTarget.tabIndex >= 0) {
        if (d.getActiveView() === "list") {
          // The pane remounts the list. Resolve the original control in the new row.
          const field = returnEl?.getAttributeNames().find(
            (name) =>
              name.startsWith("data-inline-edit-") ||
              name === "data-list-open-task",
          );
          const control =
            field && returnEl?.getAttribute(field) === returnTaskId
              ? originTarget.querySelector<HTMLElement>(`[${field}]`)
              : null;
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

  closeTaskPane(): void {
    const d = this.deps;
    const returnTaskId = this.taskPaneReturnFocusTaskId ?? d.getActiveTaskId();
    const returnEl = this.taskPaneReturnFocusEl;
    this.dispose();
    if (d.getActiveTaskId()) {
      d.setActiveTaskId(null);
      d.syncUrlState();
      d.render();
    }
    this.restoreTaskPaneFocus(returnTaskId, returnEl);
  }

  getNavigableTasks(): readonly TaskDto[] {
    const d = this.deps;
    const view = d.getActiveView();
    const tasks = d.getTasks();
    const visibleTaskIds = d.getVisibleTaskIds();
    if ((view === "list" || view === "board") && visibleTaskIds !== null) {
      const byId = new Map(tasks.map((task) => [task.id, task]));
      return visibleTaskIds
        .map((id) => byId.get(id))
        .filter((task): task is TaskDto => task !== undefined);
    }
    if (view === "board") {
      const topLevel = tasks.filter((task) => task.parentTaskId === null);
      const project = d
        .getProjects()
        .find((item) => item.id === d.getActiveProjectId());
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
    return view === "list" ? tasks : [];
  }

  moveTaskSelection(delta: number): void {
    const d = this.deps;
    const visible = this.getNavigableTasks();
    if (visible.length === 0) return;
    if (this.taskPane?.hasUnsavedChanges()) return;
    const current = visible.findIndex((task) => task.id === d.getActiveTaskId());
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
    d.setActiveTaskId(nextId);
    d.syncUrlState();
    d.render();
  }

  async handlePaneTaskSaved(
    task: TaskDto,
    moved = false,
  ): Promise<void> {
    const d = this.deps;
    const tasks = d.getTasks();
    const index = tasks.findIndex((item) => item.id === task.id);
    const existing = index >= 0 ? tasks[index] : undefined;
    if (
      existing &&
      (task.version < existing.version ||
        (task.version === existing.version &&
          task.updatedAt < existing.updatedAt))
    ) {
      return;
    }
    if (index >= 0) tasks[index] = task;
    else if (task.effectiveProjectId === d.getActiveProjectId()) {
      tasks.push(task);
    }
    d.setHighlightedTaskId(task.id);
    if (
      moved &&
      task.effectiveProjectId !== d.getActiveProjectId() &&
      d.getProjects().some((project) => project.id === task.effectiveProjectId)
    ) {
      const targetProjectId = task.effectiveProjectId;
      d.setActiveTaskId(null);
      this.dispose();
      await d.selectProject(targetProjectId, false);
      await this.openTaskPane(task.id);
      return;
    }
    const activeProjectId = d.getActiveProjectId();
    if (
      activeProjectId &&
      (d.shouldFilterTasksForActiveView() ||
        d.getPlacements().some((p) => p.taskId === task.id))
    ) {
      await d.loadProjectData(activeProjectId);
      return;
    }
    d.render();
  }

  private async handlePaneCopyCreated(task: TaskDto): Promise<void> {
    const d = this.deps;
    const targetProjectId = task.effectiveProjectId;
    if (targetProjectId !== d.getActiveProjectId()) {
      d.setActiveTaskId(null);
      this.dispose();
      await d.selectProject(targetProjectId, false);
    } else if (d.getActiveProjectId()) {
      await d.loadProjectData(d.getActiveProjectId()!);
    }
    await this.openTaskPane(task.id);
  }

  removeTaskFromNavigationCache(
    taskId: TaskPublicId | null,
    workspaceId: WorkspaceId | null,
  ): void {
    const d = this.deps;
    const favorites = d.getFavorites();
    if (!favorites.some((item) => item.targetType === "task")) return;
    let changed = false;
    if (taskId) {
      const removedIds = new Set<string>([taskId]);
      let grew = true;
      const tasks = d.getTasks();
      while (grew) {
        grew = false;
        for (const t of tasks) {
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
      const nextFavs = favorites.filter(
        (item) => !(item.targetType === "task" && removedIds.has(item.targetId)),
      );
      if (nextFavs.length !== favorites.length) {
        d.setFavorites(nextFavs);
        changed = true;
      }
    }
    if (changed) {
      d.render();
    }
    if (workspaceId) {
      d.refreshUserNavigation(workspaceId);
    }
  }

  private async handlePaneTaskDeleted(taskId: TaskPublicId): Promise<void> {
    const d = this.deps;
    this.removeTaskFromNavigationCache(taskId, d.getActiveWorkspaceId());
    d.setTasks(
      d
        .getTasks()
        .filter((task) => task.id !== taskId && task.parentTaskId !== taskId),
    );
    d.setHighlightedTaskId(null);
    this.closeTaskPane();
    if (typeof window !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent("prood:files-refresh"));
      } catch {
        // Ignore in restricted synthetic DOM environments.
      }
    }
    const pid = d.getActiveProjectId();
    if (pid) await d.loadProjectData(pid);
  }
}
