import type {
  CustomFieldValueDto,
  ProjectDto,
  RealtimeChangeEventDto,
  TaskDto,
  TaskMembershipDto,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId } from "@prood/domain";
import type { MessageKey } from "../i18n/messages.js";
import { canWriteProject } from "../project-permissions.js";
import { getTask } from "../task-api.js";
import {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  areTaskCustomFieldsEqual,
  eventTargetsTask,
  initialTaskPaneState,
  isNewerTaskSnapshot,
} from "./state.js";
import type { TaskPaneOptions, TaskPaneState } from "./types.js";

export interface TaskPaneSyncHost {
  readonly opts: TaskPaneOptions;
  readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  getProject(): ProjectDto;
  setProject(project: ProjectDto, canWrite: boolean): void;
  getAvailableProjects(): ProjectDto[];
  canWrite(): boolean;
  isDestroyed(): boolean;
  isDraftDirty(): boolean;
  isActivelyEditing?(): boolean;
  setDraftDirty(dirty: boolean): void;
  setNotice(message: string): void;
  setError(message: string): void;
  getEditSeq(): number;
  renderForm(): void;
  renderError(): void;
  renderBanners(): void;
  disableForm(): void;
  nextMembershipSeq(): number;
  isCurrentMembershipSeq(seq: number): boolean;
  updateSources(links: import("@prood/domain").TaskSourceLink[]): void;
  updateMemberships(items: TaskMembershipDto[]): void;
  setMemberships(items: TaskMembershipDto[]): void;
  resetMemberships(): void;
  onProjectChanged(): void;
  onWriteRevoked(): void;
  onObservedTask?(task: TaskDto): void;
  onAuthContextChanged(): void;
  onRefreshAllSections(): void;
  onRefreshCustomFields(force: boolean): Promise<void>;
  onReconcileCustomFields(): void;
  onRefreshRecurrence(): void;
  onRefreshDependencies(): void;
  onRefreshDevFlow(): void;
  onRefreshCycles(force: boolean): void;
  onRefreshApprovals(): void;
  onRefreshDueChange(): void;
  onRefreshFollowers(): void;
  onRefreshReactions(): void;
  onRefreshComments(): void;
  onRefreshSubtasks(): void;
  onApplySubtasksFromList(tasks: readonly TaskDto[]): void;
  hasDeps(): boolean;
  mentionsDepTask(taskId: TaskPublicId): boolean;
  hasSubtask(taskId: TaskPublicId): boolean;
}

/**
 * Owns TaskPane server synchronization, realtime SSE handling, pre-load event
 * buffering, version conflict tracking, manual reload, and project rebinding.
 */
export class TaskPaneSyncController {
  state: TaskPaneState | null = null;
  latestObservedTask: TaskDto | null = null;
  pendingRealtimeEvents: RealtimeChangeEventDto[] = [];
  pendingSyncAfterLoad = false;
  syncSeq = 0;
  private customFieldsSyncSeq = 0;
  remoteUpdate = false;
  deleted = false;
  removed = false;
  conflictVersion: number | null = null;
  private reloading = false;

  constructor(private readonly host: TaskPaneSyncHost) {}

  isLocked(): boolean {
    return this.deleted || this.removed;
  }

  private isEditingOrDirty(): boolean {
    return this.host.isDraftDirty() || Boolean(this.host.isActivelyEditing?.());
  }

  clearPending(): void {
    this.pendingRealtimeEvents = [];
    this.pendingSyncAfterLoad = false;
  }

  recordObservedTask(task: TaskDto): void {
    if (
      !this.latestObservedTask ||
      isNewerTaskSnapshot(task, this.latestObservedTask)
    ) {
      this.latestObservedTask = task;
      this.host.onObservedTask?.(task);
    }
  }

  newestKnownTask(fallback: TaskDto): TaskDto {
    if (
      this.latestObservedTask &&
      isNewerTaskSnapshot(this.latestObservedTask, fallback)
    ) {
      return this.latestObservedTask;
    }
    return fallback;
  }

  applyConflict(currentVersion: number): void {
    this.conflictVersion = currentVersion;
    if (this.state) {
      this.state = applyTaskPaneConflictState(this.state, currentVersion);
    }
  }

  applyCustomFieldsSaved(
    submittedTaskVersion: number,
    nextTaskVersion: number,
    customFields: Record<string, CustomFieldValueDto>,
  ): void {
    if (this.host.isDestroyed() || this.isLocked() || !this.state) return;
    const nextTask: TaskDto = {
      ...this.state.task,
      version: nextTaskVersion,
      customFields,
    };
    this.recordObservedTask(nextTask);
    if (this.host.isDraftDirty()) {
      if (this.state.baseVersion === submittedTaskVersion) {
        this.state = {
          ...this.state,
          baseVersion: nextTaskVersion,
          task: nextTask,
        };
      } else {
        this.state = {
          ...this.state,
          task: {
            ...this.state.task,
            customFields,
          },
        };
      }
      return;
    }
    this.state = {
      ...this.state,
      baseVersion: nextTaskVersion,
      task: nextTask,
    };
  }

  private isAncestorId(candidateId: TaskPublicId): boolean {
    const task = this.state?.task;
    if (!task || !task.parentTaskId) return false;
    if (task.parentTaskId === candidateId) return true;
    const known = this.host.opts.getTasks?.() ?? [];
    if (known.length === 0) return false;
    const byId = new Map(known.map((item) => [item.id, item]));
    const visited = new Set<TaskPublicId>([task.id]);
    let cursor: TaskPublicId | null = task.parentTaskId;
    while (cursor && !visited.has(cursor)) {
      if (cursor === candidateId) return true;
      visited.add(cursor);
      cursor = byId.get(cursor)?.parentTaskId ?? null;
    }
    return false;
  }

  private hasProjectMetadataChanged(effectiveProjectId: ProjectId): boolean {
    const current = this.host.getProject();
    const latest = this.host
      .getAvailableProjects()
      .find((project) => project.id === effectiveProjectId);
    if (!latest) return effectiveProjectId !== current.id;
    if (
      latest.id !== current.id ||
      latest.myRole !== current.myRole ||
      latest.archivedAt !== current.archivedAt ||
      latest.deletedAt !== current.deletedAt ||
      latest.statuses.length !== current.statuses.length
    ) {
      return true;
    }
    return latest.statuses.some((status, index) => {
      const prev = current.statuses[index];
      return (
        !prev ||
        prev.id !== status.id ||
        prev.name !== status.name ||
        prev.color !== status.color ||
        prev.fieldVersion !== status.fieldVersion ||
        prev.category !== status.category ||
        prev.position !== status.position
      );
    });
  }

  rebindProject(effectiveProjectId: ProjectId): {
    ok: boolean;
    changed: boolean;
  } {
    const current = this.host.getProject();
    const target = this.host
      .getAvailableProjects()
      .find((project) => project.id === effectiveProjectId);
    if (!target) {
      if (effectiveProjectId === current.id) {
        return { ok: true, changed: false };
      }
      return { ok: false, changed: false };
    }
    const changed = target.id !== current.id;
    const nextCanWrite = canWriteProject(target);
    this.host.setProject(target, nextCanWrite);
    this.host.onAuthContextChanged();
    if (!nextCanWrite) {
      this.host.onWriteRevoked();
    }
    if (changed) {
      this.host.resetMemberships();
      this.host.onProjectChanged();
    }
    return { ok: true, changed };
  }

  private async refreshCustomFieldsFromServer(): Promise<void> {
    if (this.host.isDestroyed() || this.isLocked() || !this.state) return;
    const seq = ++this.customFieldsSyncSeq;
    const res = await getTask(this.host.opts.taskId);
    if (
      this.host.isDestroyed() ||
      this.isLocked() ||
      !this.state ||
      seq !== this.customFieldsSyncSeq
    ) {
      return;
    }
    if (res.ok) {
      this.applyReconciledTask(res.data.task);
    }
    await this.host.onRefreshCustomFields(true);
  }

  async syncFromServer(): Promise<void> {
    if (this.host.isDestroyed() || this.isLocked()) return;
    if (!this.state) {
      this.pendingSyncAfterLoad = true;
      return;
    }
    const seq = ++this.syncSeq;
    const membershipSeq = this.host.nextMembershipSeq();
    const res = await getTask(this.host.opts.taskId);
    if (this.host.isDestroyed() || !this.state || seq !== this.syncSeq) return;
    if (!res.ok) {
      if ([401, 403, 404].includes(res.status)) this.host.updateSources([]);
      if (res.code === "NOT_FOUND") {
        this.deleted = true;
        this.host.disableForm();
      }
      return;
    }
    const membershipsFresh = this.host.isCurrentMembershipSeq(membershipSeq);
    const subtasksTriggered = this.applyReconciledTask(res.data.task);
    if (!this.host.isDestroyed() && !this.deleted) this.host.updateSources(res.data.sourceLinks ?? []);
    if (
      membershipsFresh &&
      !this.host.isDestroyed() &&
      !this.isLocked() &&
      res.data.task.effectiveProjectId === this.host.getProject().id
    ) {
      this.host.updateMemberships(res.data.memberships ?? []);
    }
    if (!subtasksTriggered && !this.host.isDestroyed() && !this.isLocked()) {
      this.host.onRefreshSubtasks();
    }
    if (!this.host.isDestroyed() && !this.isLocked()) {
      this.host.onRefreshAllSections();
    }
  }

  reconcileTask(task: TaskDto | null, projectTasks?: readonly TaskDto[]): void {
    if (this.host.isDestroyed() || this.isLocked()) return;
    if (!this.state) {
      this.pendingSyncAfterLoad = true;
      return;
    }
    if (!task) {
      void this.syncFromServer();
      return;
    }
    const subtasksTriggered = this.applyReconciledTask(task);
    if (
      !subtasksTriggered &&
      projectTasks &&
      !this.host.isDestroyed() &&
      !this.isLocked() &&
      task.effectiveProjectId === this.host.getProject().id
    ) {
      this.host.onApplySubtasksFromList(projectTasks);
    }
  }

  applyReconciledTask(latest: TaskDto): boolean {
    if (!this.state || this.isLocked()) return false;
    if (
      latest.version < this.state.baseVersion ||
      (latest.version === this.state.baseVersion &&
        latest.updatedAt < this.state.task.updatedAt)
    ) {
      return false;
    }
    this.recordObservedTask(latest);
    if (this.isEditingOrDirty()) {
      if (
        latest.version === this.state.baseVersion &&
        latest.updatedAt === this.state.task.updatedAt &&
        latest.effectiveProjectId === this.host.getProject().id &&
        !areTaskCustomFieldsEqual(latest.customFields, this.state.task.customFields)
      ) {
        this.state = {
          ...this.state,
          task: {
            ...this.state.task,
            customFields: latest.customFields,
          },
        };
        this.host.onReconcileCustomFields();
        return false;
      }
      if (
        (latest.version > this.state.baseVersion ||
          latest.effectiveProjectId !== this.host.getProject().id) &&
        !this.remoteUpdate
      ) {
        this.remoteUpdate = true;
        this.host.renderBanners();
      }
      return false;
    }
    const unchanged =
      latest.version === this.state.baseVersion &&
      latest.effectiveProjectId === this.host.getProject().id &&
      latest.sectionId === this.state.task.sectionId &&
      latest.sortOrder === this.state.task.sortOrder &&
      latest.statusId === this.state.task.statusId &&
      latest.assigneeId === this.state.task.assigneeId &&
      latest.updatedAt === this.state.task.updatedAt &&
      areTaskCustomFieldsEqual(latest.customFields, this.state.task.customFields);
    if (unchanged && !this.hasProjectMetadataChanged(latest.effectiveProjectId)) {
      return false;
    }
    this.syncSeq += 1;
    const bound = this.rebindProject(latest.effectiveProjectId);
    if (!bound.ok) {
      this.host.setError(this.host.t("error.notFound"));
      this.host.renderError();
      return true;
    }
    this.state = initialTaskPaneState(latest);
    this.remoteUpdate = false;
    this.conflictVersion = null;
    this.host.onReconcileCustomFields();
    this.host.renderForm();
    if (bound.changed) {
      this.host.onRefreshSubtasks();
      return true;
    }
    return false;
  }

  handleRealtimeEvent(event: RealtimeChangeEventDto): void {
    if (this.host.isDestroyed()) return;
    if (!this.state) {
      if (
        event.eventType.startsWith("task.") ||
        event.eventType.startsWith("task_recurrence.")
      ) {
        this.pendingRealtimeEvents.push(event);
      }
      return;
    }
    if (event.eventType.startsWith("project.cycle.")) {
      this.host.onRefreshCycles(true);
    }
    if (event.eventType === "github.webhook.processed") {
      this.host.onRefreshDevFlow();
    }
    if (event.eventType.startsWith("project.custom_field.")) {
      void this.refreshCustomFieldsFromServer();
      return;
    }
    const collaborationTaskId = event.taskId ?? event.task?.id;
    if (collaborationTaskId === this.host.opts.taskId) {
      if (event.eventType.startsWith("task_recurrence.")) {
        this.host.onRefreshRecurrence();
        return;
      }
      if (event.eventType === "task.followers.updated") {
        this.host.onRefreshFollowers();
        return;
      }
      if (
        event.eventType === "task.reaction.updated" ||
        event.eventType === "task.comment.reaction.updated"
      ) {
        this.host.onRefreshReactions();
        return;
      }
      if (event.eventType.startsWith("task.approval.")) {
        this.host.onRefreshApprovals();
        this.host.onRefreshDueChange();
      }
      if (event.eventType === "task.updated") {
        this.host.onRefreshDueChange();
      }
      if (
        event.eventType === "task.updated" ||
        event.eventType === "task.started" ||
        event.eventType === "task.moved" ||
        event.eventType === "task.created" ||
        event.eventType.startsWith("task.comment.") ||
        event.eventType.startsWith("task.approval.")
      ) {
        this.host.onRefreshFollowers();
        this.host.onRefreshComments();
      }
    }
    if (
      event.eventType === "task.dependency.created" ||
      event.eventType === "task.dependency.deleted"
    ) {
      this.host.onRefreshDependencies();
      return;
    }
    const eventTaskId = event.taskId ?? event.task?.id;
    if (
      eventTaskId !== undefined &&
      eventTaskId !== this.host.opts.taskId &&
      this.host.hasDeps() &&
      (event.eventType === "task.deleted" ||
        event.eventType === "task.removed" ||
        event.eventType === "task.moved" ||
        this.host.mentionsDepTask(eventTaskId))
    ) {
      this.host.onRefreshDependencies();
    }
    if (
      event.eventType === "task.deleted" &&
      eventTaskId !== undefined &&
      eventTaskId !== this.host.opts.taskId &&
      this.state.task.parentTaskId !== null
    ) {
      if (this.isAncestorId(eventTaskId)) {
        this.deleted = true;
        this.host.disableForm();
        return;
      }
      void this.syncFromServer();
    }
    if (
      (event.eventType === "task.moved" || event.eventType === "task.removed") &&
      eventTaskId !== undefined &&
      eventTaskId !== this.host.opts.taskId &&
      this.state.task.parentTaskId !== null
    ) {
      void this.syncFromServer();
    }
    if (
      eventTaskId !== this.host.opts.taskId &&
      (event.task?.parentTaskId === this.host.opts.taskId ||
        (eventTaskId !== undefined && this.host.hasSubtask(eventTaskId)))
    ) {
      this.host.onRefreshSubtasks();
    }
    if (
      event.eventType === "task.removed" &&
      eventTargetsTask(event, this.host.opts.taskId)
    ) {
      this.removed = true;
      this.host.setError(this.host.t("error.notFound"));
      this.host.disableForm();
      return;
    }
    if (
      event.eventType === "task.custom_fields.updated" &&
      eventTargetsTask(event, this.host.opts.taskId) &&
      (!event.task || event.task.id !== this.host.opts.taskId)
    ) {
      if (!this.isEditingOrDirty()) {
        void this.syncFromServer();
      } else if (!this.remoteUpdate) {
        this.remoteUpdate = true;
        this.host.renderBanners();
      }
      return;
    }
    if (
      eventTargetsTask(event, this.host.opts.taskId) &&
      event.task &&
      event.task.id === this.host.opts.taskId
    ) {
      this.recordObservedTask(event.task);
    }
    const deferClobber = this.isEditingOrDirty();
    const currentState: TaskPaneState = {
      task: this.state.task,
      baseVersion: this.state.baseVersion,
      isDirty: deferClobber,
      remoteUpdate: this.remoteUpdate,
      deleted: this.deleted,
      conflictCurrentVersion: this.conflictVersion,
    };
    const next = applyTaskPaneRealtimeState(
      currentState,
      event,
      this.host.opts.taskId,
      event.eventType === "task.updated" && eventTaskId === this.host.opts.taskId &&
        this.hasProjectMetadataChanged(currentState.task.effectiveProjectId),
    );
    if (next === currentState) return;
    const wasCleanAndUpdated =
      next.task !== this.state.task &&
      !deferClobber &&
      !this.isLocked();
    this.state = deferClobber ? { ...next, isDirty: this.host.isDraftDirty() } : next;
    this.remoteUpdate = next.remoteUpdate;
    this.deleted = next.deleted;
    if (next.deleted) {
      this.host.disableForm();
      this.host.renderBanners();
      return;
    }
    if (wasCleanAndUpdated) {
      if (
        next.task.version < currentState.baseVersion ||
        (next.task.version === currentState.baseVersion &&
          next.task.updatedAt < currentState.task.updatedAt)
      ) {
        this.state = currentState;
        return;
      }
      this.syncSeq += 1;
      const bound = this.rebindProject(next.task.effectiveProjectId);
      if (!bound.ok) {
        this.host.setError(this.host.t("error.notFound"));
        this.host.renderError();
        return;
      }
      this.conflictVersion = null;
      this.host.onReconcileCustomFields();
      this.host.renderForm();
      if (bound.changed) {
        this.host.onRefreshSubtasks();
      }
    } else {
      this.host.renderBanners();
    }
  }

  async reloadLatest(): Promise<void> {
    if (this.host.isDestroyed() || this.isLocked() || this.reloading) return;
    this.reloading = true;
    const reloadEditSeq = this.host.getEditSeq();
    const membershipSeq = this.host.nextMembershipSeq();
    const res = await getTask(this.host.opts.taskId);
    this.reloading = false;
    if (this.host.isDestroyed() || this.isLocked()) return;
    if (!res.ok) {
      if ([401, 403, 404].includes(res.status)) this.host.updateSources([]);
      if (res.code === "NOT_FOUND") {
        this.deleted = true;
        this.host.disableForm();
        return;
      }
      this.host.setError(this.host.t("taskPane.loadError"));
      this.host.renderBanners();
      return;
    }
    if (this.state && res.data.task.version < this.state.baseVersion) {
      return;
    }
    this.syncSeq += 1;
    this.recordObservedTask(res.data.task);
    const effectiveTask = this.newestKnownTask(res.data.task);
    const membershipsFresh = this.host.isCurrentMembershipSeq(membershipSeq);
    const prevProjectId = this.state?.task.effectiveProjectId ?? null;
    const moved =
      prevProjectId !== null &&
      effectiveTask.effectiveProjectId !== prevProjectId;
    if (this.host.getEditSeq() !== reloadEditSeq) {
      this.host.opts.onTaskSaved(effectiveTask, moved);
      if (!this.host.isDestroyed() && !this.remoteUpdate) {
        this.remoteUpdate = true;
        this.host.renderBanners();
      }
      return;
    }
    const bound = this.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.host.setError(this.host.t("error.notFound"));
      this.host.renderError();
      return;
    }
    if (
      membershipsFresh &&
      res.data.task.effectiveProjectId === this.host.getProject().id
    ) {
      this.host.setMemberships(res.data.memberships ?? []);
    }
    this.host.updateSources(res.data.sourceLinks ?? []);
    this.state = initialTaskPaneState(effectiveTask);
    this.host.setDraftDirty(false);
    this.remoteUpdate = false;
    this.conflictVersion = null;
    this.host.setError("");
    this.host.setNotice("");
    this.host.opts.onTaskSaved(effectiveTask, moved);
    if (!this.host.isDestroyed()) {
      this.host.onReconcileCustomFields();
      this.host.renderForm();
      this.host.onRefreshSubtasks();
      this.host.onRefreshFollowers();
      this.host.onRefreshReactions();
    }
  }
}
