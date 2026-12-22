import { showWorkLog } from "./task-pane/work-log.js";
import { actualSummary } from "./hours.js";
import type {
  CustomFieldValueDto,
  ProjectCycleDto,
  ProjectDto,
  RealtimeChangeEventDto,
  TaskDto,
  TaskMembershipDto,
  UpdateTaskRequest,
} from "@prood/contracts";
import {
  isTaskKind,
  isValidIsoTimestamp,
  isValidTaskProgress,
  type CycleId,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskKind,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";
import { copyTextToClipboard, createCopyControl } from "./clipboard.js";
import { el, fieldGroup } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";
import { isDialogEvent, isImeComposing } from "./ime.js";
import { canWriteProject } from "./project-permissions.js";
import {
  changeTaskPlacement,
  listProjectSections,
  copyTask,
  deleteTask,
  getTask,
  listProjectCycles,
  loadProjectMembersCached,
  moveTask,
  updateTask,
} from "./task-api.js";
import { TaskPaneAiSummarySection } from "./task-pane/ai-summary-section.js";
import { TaskPaneApprovalsSection } from "./task-pane/approvals-section.js";
import { TaskPaneAttachmentsSection } from "./task-pane/attachments-section.js";
import { TaskPaneAutomationSection } from "./task-pane/automation-section.js";
import { TaskPaneCommentsSection } from "./task-pane/comments-section.js";
import { TaskPaneDependenciesSection } from "./task-pane/dependencies-section.js";
import { TaskDescriptionSectionController } from "./task-pane/description-section.js";
import { ReactionBarView, TaskReactionsStore } from "./task-pane/reactions-bar.js";
import { TaskPaneDevFlowSection } from "./task-pane/dev-flow-section.js";
import { TaskPaneDueChangeSection } from "./task-pane/due-change-section.js";
import { TaskPaneCustomFieldsSection } from "./task-pane/custom-fields-section.js";
import { TaskPaneFollowersSection } from "./task-pane/followers-section.js";
import { TaskPaneRecurrenceSection } from "./task-pane/recurrence-section.js";
import { TaskPaneSubtasksSection } from "./task-pane/subtasks-section.js";
import type {
  TaskPaneOptions,
  TaskPaneSectionHost,
  TaskPaneState,
} from "./task-pane/types.js";

export type { TaskPaneOptions, TaskPaneState } from "./task-pane/types.js";

export function initialTaskPaneState(task: TaskDto): TaskPaneState {
  return {
    task,
    baseVersion: task.version,
    isDirty: false,
    remoteUpdate: false,
    deleted: false,
    conflictCurrentVersion: null,
  };
}

function eventTargetsTask(
  event: Pick<RealtimeChangeEventDto, "taskId" | "task">,
  taskId: TaskPublicId,
): boolean {
  const targetId = event.taskId ?? event.task?.id;
  return targetId !== undefined && targetId === taskId;
}

function isNewerTaskSnapshot(candidate: TaskDto, current: TaskDto): boolean {
  return (
    candidate.version > current.version ||
    (candidate.version === current.version &&
      candidate.updatedAt > current.updatedAt)
  );
}

function areTaskCustomFieldsEqual(
  a?: Record<string, CustomFieldValueDto>,
  b?: Record<string, CustomFieldValueDto>,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!b || !Object.prototype.hasOwnProperty.call(b, key)) return false;
    const va = a![key];
    const vb = b[key];
    if (Array.isArray(va) || Array.isArray(vb)) {
      if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length) {
        return false;
      }
      for (let i = 0; i < va.length; i += 1) {
        if (va[i] !== vb[i]) return false;
      }
    } else if (va !== vb) {
      return false;
    }
  }
  return true;
}

/**
 * Applies a realtime task event to pane state. Clean panes accept the latest
 * task and version; dirty panes keep both the draft and `baseVersion` intact
 * and only raise the remote-update banner.
 */
export function applyTaskPaneRealtimeState(
  state: TaskPaneState,
  event: Pick<RealtimeChangeEventDto, "eventType" | "taskId" | "task">,
  taskId: TaskPublicId,
): TaskPaneState {
  if (!eventTargetsTask(event, taskId)) return state;
  if (event.eventType === "task.deleted") {
    return { ...state, deleted: true };
  }
  if (
    event.eventType !== "task.updated" &&
    event.eventType !== "task.started" &&
    event.eventType !== "task.moved" &&
    event.eventType !== "task.custom_fields.updated"
  ) {
    return state;
  }
  if (state.isDirty) {
    if (
      event.task &&
      event.task.id === taskId &&
      event.task.version <= state.baseVersion
    ) {
      return state;
    }
    return state.remoteUpdate ? state : { ...state, remoteUpdate: true };
  }
  if (!event.task || event.task.id !== taskId) return state;
  return {
    ...initialTaskPaneState(event.task),
    deleted: state.deleted,
  };
}

/** Marks a version conflict without touching the unsaved draft. */
export function applyTaskPaneConflictState(
  state: TaskPaneState,
  currentVersion: number,
): TaskPaneState {
  return { ...state, conflictCurrentVersion: currentVersion };
}

interface PaneFields {
  title: HTMLInputElement;
  description: HTMLTextAreaElement;
  section: HTMLSelectElement;
  cycle: HTMLSelectElement;
  status: HTMLSelectElement;
  assignee: HTMLSelectElement;
  estimate: HTMLInputElement;
  actual: HTMLInputElement;
  start: HTMLInputElement;
  due: HTMLInputElement;
  kind: HTMLSelectElement;
  progress: HTMLInputElement;
  progressRange: HTMLInputElement;
  completedAt: HTMLInputElement;
}

export class TaskPaneController {
  readonly element: HTMLElement;
  private readonly opts: TaskPaneOptions;
  private logDialog?: HTMLDialogElement;
  private readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  private project: ProjectDto;
  private canWrite: boolean;
  private state: TaskPaneState | null = null;
  private latestObservedTask: TaskDto | null = null;
  private pendingRealtimeEvents: RealtimeChangeEventDto[] = [];
  private pendingSyncAfterLoad = false;
  private draftDirty = false;
  private memberships: TaskMembershipDto[] = [];
  private editSeq = 0;
  private syncSeq = 0;
  private membershipSeq = 0;
  private customFieldsSyncSeq = 0;
  private remoteUpdate = false;
  private deleted = false;
  private conflictVersion: number | null = null;
  private fields: PaneFields | null = null;
  private syncCompletion?: () => void;
  private notice = "";
  private error = "";
  private saving = false;
  private moving = false;
  private reloading = false;
  private deleteArmed = false;
  private expanded = false;
  private moreMenuOpen = false;
  private moreMenuCleanup: (() => void) | null = null;
  private sectionsLoadedFor: ProjectId | null = null;
  private sectionsLoadingFor: ProjectId | null = null;
  private sectionsLoadSeq = 0;
  private cyclesByProject = new Map<ProjectId, ProjectCycleDto[]>();
  private cyclesLoadedFor: ProjectId | null = null;
  private cyclesLoadSeq = 0;
  private destroyed = false;

  private readonly aiSummarySection: TaskPaneAiSummarySection;
  private readonly dependenciesSection: TaskPaneDependenciesSection;
  private readonly devFlowSection: TaskPaneDevFlowSection;
  private readonly attachmentsSection: TaskPaneAttachmentsSection;
  private readonly followersSection: TaskPaneFollowersSection;
  private readonly reactionsStore: TaskReactionsStore;
  private taskReactionsBar: ReactionBarView | null = null;
  private descriptionSection: TaskDescriptionSectionController | null = null;
  private readonly commentsSection: TaskPaneCommentsSection;
  private readonly approvalsSection: TaskPaneApprovalsSection;
  private readonly dueChangeSection: TaskPaneDueChangeSection;
  private readonly customFieldsSection: TaskPaneCustomFieldsSection;
  private readonly recurrenceSection: TaskPaneRecurrenceSection;
  private readonly automationSection: TaskPaneAutomationSection;
  private readonly subtasksSection: TaskPaneSubtasksSection;

  constructor(options: TaskPaneOptions) {
    this.opts = options;
    this.expanded = !!options.initiallyExpanded;
    this.project = options.project;
    this.canWrite = options.canWrite;
    this.t = options.i18n.t.bind(options.i18n);
    this.element = el("aside", {
      cls: this.expanded ? "prood-task-pane is-expanded" : "prood-task-pane",
      attrs: {
        "data-task-pane": true,
        "aria-label": this.t("taskPane.label"),
      },
    });
    const host: TaskPaneSectionHost = {
      element: this.element,
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      getState: () => this.state,
      canWrite: () => this.canWrite,
      isDeleted: () => this.deleted,
      isDestroyed: () => this.destroyed,
      isDraftDirty: () => this.draftDirty,
      isSaving: () => this.saving,
      setError: (message) => {
        this.error = message;
      },
      setNotice: (message) => {
        this.notice = message;
      },
      renderBanners: () => this.renderBanners(),
      refreshTimeline: () => this.commentsSection.refresh(),
      syncFromServer: () => this.syncFromServer(),
      applyCustomFieldsSaved: (
        submittedTaskVersion,
        nextTaskVersion,
        customFields,
      ) => {
        if (this.destroyed || this.deleted || !this.state) return;
        const nextTask: TaskDto = {
          ...this.state.task,
          version: nextTaskVersion,
          customFields,
        };
        this.recordObservedTask(nextTask);
        if (this.draftDirty) {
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
      },
    };
    this.aiSummarySection = new TaskPaneAiSummarySection(host);
    this.dependenciesSection = new TaskPaneDependenciesSection(host);
    this.devFlowSection = new TaskPaneDevFlowSection(host);
    this.attachmentsSection = new TaskPaneAttachmentsSection(host);
    this.followersSection = new TaskPaneFollowersSection(host);
    this.reactionsStore = new TaskReactionsStore({
      taskId: options.taskId,
      getWorkspaceId: () => this.project.workspaceId,
      canWrite: () => this.canWrite,
      isDeleted: () => this.deleted,
      isDestroyed: () => this.destroyed,
      t: this.t,
      onError: (msg) => {
        this.error = msg;
        this.renderBanners();
      },
    });
    this.commentsSection = new TaskPaneCommentsSection(host, this.reactionsStore);
    this.approvalsSection = new TaskPaneApprovalsSection(host);
    this.dueChangeSection = new TaskPaneDueChangeSection(host);
    this.customFieldsSection = new TaskPaneCustomFieldsSection(host);
    this.recurrenceSection = new TaskPaneRecurrenceSection(host);
    this.automationSection = new TaskPaneAutomationSection(host);
    this.subtasksSection = new TaskPaneSubtasksSection(host);

    this.renderLoading();
    this.ready = this.load();
  }

  private readonly ready: Promise<void>;
  private commentsReady?: Promise<void>;
  private attachmentsReady?: Promise<void>;
  private fieldsReady?: Promise<void>;
  private revealSeq = 0;

  async revealMatch(match: { kind: string; id: string }) {
    const seq = ++this.revealSeq;
    await this.ready;
    const comment = match.kind === "comment";
    const attachment = match.kind === "attachment";
    await (comment ? this.commentsReady : attachment ? this.attachmentsReady : this.fieldsReady);
    if (this.destroyed || this.deleted || seq !== this.revealSeq) return;
    if (comment) return this.commentsSection.revealComment(match.id);
    const key = attachment ? "data-attachment-id" : "data-task-cf-input";
    const target = this.element.querySelector<HTMLElement>("[" + key + '="' + CSS.escape(match.id) + '"]');
    if (!target) return;
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    target.tabIndex = target.tabIndex < 0 ? -1 : target.tabIndex;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
    target.dataset.searchHit = match.kind;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      target.animate([{ backgroundColor: "rgba(90,150,255,.24)" }, { backgroundColor: "transparent" }], 1800);
    }
  }

  setAiTaskSummaryEnabled(enabled: boolean): void {
    this.aiSummarySection.setEnabled(enabled);
  }

  destroy(): void {
    this.destroyed = true;
    this.aiSummarySection.destroy();
    this.logDialog?.close();
    this.closeMoreMenu();
    this.dueChangeSection.destroy();
    this.pendingRealtimeEvents = [];
    this.pendingSyncAfterLoad = false;
    this.commentsSection.destroy();
    this.followersSection.destroy();
    this.taskReactionsBar?.destroy();
    this.taskReactionsBar = null;
    this.descriptionSection?.destroy();
    this.descriptionSection = null;
    this.element.remove();
  }

  hasPendingField(id: string): boolean {
    return this.customFieldsSection.hasPendingField(id);
  }

  hasUnsavedChanges(): boolean {
    return (
      this.draftDirty ||
      this.subtasksSection.hasUnsavedChanges() ||
      this.commentsSection.hasUnsavedChanges() ||
      this.approvalsSection.hasUnsavedChanges() ||
      this.customFieldsSection.hasUnsavedChanges() ||
      this.recurrenceSection.hasUnsavedChanges()
    );
  }

  private isAncestorId(candidateId: TaskPublicId): boolean {
    const task = this.state?.task;
    if (!task || !task.parentTaskId) return false;
    if (task.parentTaskId === candidateId) return true;
    const known = this.opts.getTasks?.() ?? [];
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

  private async refreshCustomFieldsFromServer(): Promise<void> {
    if (this.destroyed || this.deleted || !this.state) return;
    const seq = ++this.customFieldsSyncSeq;
    const res = await getTask(this.opts.taskId);
    if (
      this.destroyed ||
      this.deleted ||
      !this.state ||
      seq !== this.customFieldsSyncSeq
    ) {
      return;
    }
    if (res.ok) {
      this.applyReconciledTask(res.data.task);
    }
    await this.customFieldsSection.load(true);
  }

  /** Reconciles an open pane from a fresh server fetch (e.g. after SSE resync). */
  async syncFromServer(): Promise<void> {
    if (this.destroyed || this.deleted) return;
    if (!this.state) {
      this.pendingSyncAfterLoad = true;
      return;
    }
    const seq = ++this.syncSeq;
    const membershipSeq = ++this.membershipSeq;
    const res = await getTask(this.opts.taskId);
    if (this.destroyed || !this.state || seq !== this.syncSeq) return;
    if (!res.ok) {
      if (res.code === "NOT_FOUND") {
        this.deleted = true;
        this.disableForm();
      }
      return;
    }
    if (membershipSeq === this.membershipSeq) this.updateMemberships(res.data.memberships ?? []);
    const subtasksTriggered = this.applyReconciledTask(res.data.task);
    if (!subtasksTriggered && !this.destroyed && !this.deleted) {
      void this.subtasksSection.load();
    }
    if (!this.destroyed && !this.deleted) {
      this.refreshSections(true);
      void this.customFieldsSection.load(true);
      void this.recurrenceSection.load();
      void this.automationSection.load();
      void this.dependenciesSection.load();
      void this.devFlowSection.load();
      this.ensureCyclesLoaded(true);
      void this.approvalsSection.load();
      void this.dueChangeSection.load();
      void this.followersSection.load();
      void this.reactionsStore.load();
      this.commentsSection.refresh();
    }
  }

  /** Reconciles an open pane against a task present in a freshly loaded snapshot. */
  reconcileTask(task: TaskDto | null, projectTasks?: readonly TaskDto[]): void {
    if (this.destroyed || this.deleted) return;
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
      !this.destroyed &&
      !this.deleted &&
      task.effectiveProjectId === this.project.id
    ) {
      this.subtasksSection.applyFromList(projectTasks);
    }
  }

  private recordObservedTask(task: TaskDto): void {
    if (
      !this.latestObservedTask ||
      isNewerTaskSnapshot(task, this.latestObservedTask)
    ) {
      this.latestObservedTask = task;
    }
  }

  private newestKnownTask(fallback: TaskDto): TaskDto {
    if (
      this.latestObservedTask &&
      isNewerTaskSnapshot(this.latestObservedTask, fallback)
    ) {
      return this.latestObservedTask;
    }
    return fallback;
  }

  private applyReconciledTask(latest: TaskDto): boolean {
    if (!this.state || this.deleted) return false;
    if (
      latest.version < this.state.baseVersion ||
      (latest.version === this.state.baseVersion &&
        latest.updatedAt < this.state.task.updatedAt)
    ) {
      return false;
    }
    this.recordObservedTask(latest);
    if (this.draftDirty) {
      if (
        latest.version === this.state.baseVersion &&
        latest.updatedAt === this.state.task.updatedAt &&
        latest.effectiveProjectId === this.project.id &&
        !areTaskCustomFieldsEqual(latest.customFields, this.state.task.customFields)
      ) {
        this.state = {
          ...this.state,
          task: {
            ...this.state.task,
            customFields: latest.customFields,
          },
        };
        this.customFieldsSection.reconcileFromTask();
        return false;
      }
      if (
        (latest.version > this.state.baseVersion ||
          latest.effectiveProjectId !== this.project.id) &&
        !this.remoteUpdate
      ) {
        this.remoteUpdate = true;
        this.renderBanners();
      }
      return false;
    }
    const unchanged =
      latest.version === this.state.baseVersion &&
      latest.effectiveProjectId === this.project.id &&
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
      this.error = this.t("error.notFound");
      this.renderError();
      return true;
    }
    this.state = initialTaskPaneState(latest);
    this.remoteUpdate = false;
    this.conflictVersion = null;
    this.customFieldsSection.reconcileFromTask();
    this.renderForm();
    if (bound.changed) {
      void this.subtasksSection.load();
      return true;
    }
    return false;
  }

  private getAvailableProjects(): ProjectDto[] {
    return this.opts.getProjects?.() ?? this.opts.projects;
  }

  private hasProjectMetadataChanged(effectiveProjectId: ProjectId): boolean {
    const latest = this.getAvailableProjects().find(
      (project) => project.id === effectiveProjectId,
    );
    if (!latest) return effectiveProjectId !== this.project.id;
    if (
      latest.id !== this.project.id ||
      latest.myRole !== this.project.myRole ||
      latest.archivedAt !== this.project.archivedAt ||
      latest.deletedAt !== this.project.deletedAt ||
      latest.statuses.length !== this.project.statuses.length
    ) {
      return true;
    }
    return latest.statuses.some((status, index) => {
      const prev = this.project.statuses[index];
      return (
        !prev ||
        prev.id !== status.id ||
        prev.name !== status.name ||
        prev.category !== status.category ||
        prev.position !== status.position
      );
    });
  }

  private rebindProject(effectiveProjectId: ProjectId): {
    ok: boolean;
    changed: boolean;
  } {
    const target = this.getAvailableProjects().find(
      (project) => project.id === effectiveProjectId,
    );
    if (!target) {
      if (effectiveProjectId === this.project.id) {
        return { ok: true, changed: false };
      }
      return { ok: false, changed: false };
    }
    const changed = target.id !== this.project.id;
    this.project = target;
    this.canWrite = canWriteProject(target);
    this.commentsSection.syncAuthContext();
    if (!this.canWrite) {
      this.customFieldsSection.resetDraft();
      this.recurrenceSection.resetDraft();
    }
    if (changed) {
      this.memberships = [];
      ++this.membershipSeq;
      this.subtasksSection.resetForProjectChange();
      this.followersSection.resetForProjectChange();
    }
    return { ok: true, changed };
  }

  /** Called by the shell for every workspace SSE change event. */
  handleRealtimeEvent(event: RealtimeChangeEventDto): void {
    if (this.destroyed) return;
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
      this.ensureCyclesLoaded(true);
    }
    if (event.eventType === "github.webhook.processed") {
      void this.devFlowSection.load();
    }
    if (event.eventType.startsWith("project.custom_field.")) {
      void this.refreshCustomFieldsFromServer();
      return;
    }
    const collaborationTaskId = event.taskId ?? event.task?.id;
    if (collaborationTaskId === this.opts.taskId) {
      if (event.eventType.startsWith("task_recurrence.")) {
        void this.recurrenceSection.load();
        return;
      }
      if (event.eventType === "task.followers.updated") {
        void this.followersSection.load();
        return;
      }
      if (
        event.eventType === "task.reaction.updated" ||
        event.eventType === "task.comment.reaction.updated"
      ) {
        void this.reactionsStore.load();
        return;
      }
      if (event.eventType.startsWith("task.approval.")) {
        void this.approvalsSection.load();
        void this.dueChangeSection.load();
      }
      if (event.eventType === "task.updated") {
        void this.dueChangeSection.load();
      }
      if (
        event.eventType === "task.updated" ||
        event.eventType === "task.started" ||
        event.eventType === "task.moved" ||
        event.eventType === "task.created" ||
        event.eventType.startsWith("task.comment.") ||
        event.eventType.startsWith("task.approval.")
      ) {
        void this.followersSection.load();
        this.commentsSection.refresh();
      }
    }
    if (
      event.eventType === "task.dependency.created" ||
      event.eventType === "task.dependency.deleted"
    ) {
      void this.dependenciesSection.load();
      return;
    }
    const eventTaskId = event.taskId ?? event.task?.id;
    if (
      eventTaskId !== undefined &&
      eventTaskId !== this.opts.taskId &&
      this.dependenciesSection.hasDeps() &&
      (event.eventType === "task.deleted" ||
        event.eventType === "task.removed" ||
        event.eventType === "task.moved" ||
        this.dependenciesSection.mentionsTask(eventTaskId))
    ) {
      void this.dependenciesSection.load();
    }
    if (
      event.eventType === "task.deleted" &&
      eventTaskId !== undefined &&
      eventTaskId !== this.opts.taskId &&
      this.state.task.parentTaskId !== null
    ) {
      if (this.isAncestorId(eventTaskId)) {
        this.deleted = true;
        this.disableForm();
        return;
      }
      void this.syncFromServer();
    }
    if (
      (event.eventType === "task.moved" || event.eventType === "task.removed") &&
      eventTaskId !== undefined &&
      eventTaskId !== this.opts.taskId &&
      this.state.task.parentTaskId !== null
    ) {
      void this.syncFromServer();
    }
    if (
      eventTaskId !== this.opts.taskId &&
      (event.task?.parentTaskId === this.opts.taskId ||
        (eventTaskId !== undefined &&
          this.subtasksSection.hasSubtask(eventTaskId)))
    ) {
      void this.subtasksSection.load();
    }
    if (
      event.eventType === "task.removed" &&
      eventTargetsTask(event, this.opts.taskId)
    ) {
      this.error = this.t("error.notFound");
      this.disableForm();
      return;
    }
    if (
      event.eventType === "task.custom_fields.updated" &&
      eventTargetsTask(event, this.opts.taskId) &&
      (!event.task || event.task.id !== this.opts.taskId)
    ) {
      if (!this.draftDirty) {
        void this.syncFromServer();
      } else if (!this.remoteUpdate) {
        this.remoteUpdate = true;
        this.renderBanners();
      }
      return;
    }
    if (
      eventTargetsTask(event, this.opts.taskId) &&
      event.task &&
      event.task.id === this.opts.taskId
    ) {
      this.recordObservedTask(event.task);
    }
    const currentState: TaskPaneState = {
      task: this.state.task,
      baseVersion: this.state.baseVersion,
      isDirty: this.draftDirty,
      remoteUpdate: this.remoteUpdate,
      deleted: this.deleted,
      conflictCurrentVersion: this.conflictVersion,
    };
    const next = applyTaskPaneRealtimeState(
      currentState,
      event,
      this.opts.taskId,
    );
    if (next === currentState) return;
    const wasCleanAndUpdated =
      next.task !== this.state.task && !this.draftDirty && !this.deleted;
    this.state = next;
    this.remoteUpdate = next.remoteUpdate;
    this.deleted = next.deleted;
    if (next.deleted) {
      this.disableForm();
      this.renderBanners();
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
        this.error = this.t("error.notFound");
        this.renderError();
        return;
      }
      this.customFieldsSection.reconcileFromTask();
      this.renderForm();
      if (bound.changed) {
        void this.subtasksSection.load();
      }
    } else {
      this.renderBanners();
    }
  }

  private async load(): Promise<void> {
    const res = await getTask(this.opts.taskId);
    if (this.destroyed) return;
    if (!res.ok) {
      this.pendingRealtimeEvents = [];
      this.pendingSyncAfterLoad = false;
      this.error =
        res.code === "NOT_FOUND"
          ? this.t("error.notFound")
          : this.t("taskPane.loadError");
      this.renderError();
      return;
    }
    const bound = this.rebindProject(res.data.task.effectiveProjectId);
    if (!bound.ok) {
      this.pendingRealtimeEvents = [];
      this.pendingSyncAfterLoad = false;
      this.error = this.t("error.notFound");
      this.renderError();
      return;
    }
    this.syncSeq += 1;
    this.recordObservedTask(res.data.task);
    this.memberships = res.data.memberships ?? [];
    this.state = initialTaskPaneState(res.data.task);
    this.renderForm();
    void this.subtasksSection.load();
    void this.followersSection.load();
    void this.reactionsStore.load();
    this.attachmentsReady = this.attachmentsSection.load();
    this.fieldsReady = this.customFieldsSection.load();
    void this.recurrenceSection.load();
    void this.automationSection.load();
    void this.dependenciesSection.load();
    void this.devFlowSection.load();
    this.ensureCyclesLoaded();
    void this.approvalsSection.load();
    void this.dueChangeSection.load();
    this.commentsReady = this.commentsSection.mount();
    const queued = this.pendingRealtimeEvents;
    this.pendingRealtimeEvents = [];
    for (const event of queued) {
      if (this.destroyed) return;
      this.handleRealtimeEvent(event);
    }
    const needsSync = this.pendingSyncAfterLoad;
    this.pendingSyncAfterLoad = false;
    if (needsSync && !this.destroyed && !this.deleted) {
      void this.syncFromServer();
    }
  }

  private async populateAssignees(): Promise<void> {
    const select = this.fields?.assignee;
    if (!select) return;
    const projectId = this.project.id;
    const members = await loadProjectMembersCached(projectId);
    if (
      this.destroyed ||
      typeof document === "undefined" ||
      select !== this.fields?.assignee ||
      this.project.id !== projectId
    ) {
      return;
    }
    const current = this.draftDirty
      ? (select.value || null)
      : (this.state?.task.assigneeId ?? null);
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.t("taskPane.unassigned"),
        selected: current === null,
      }),
    ];
    let currentFound = current === null;
    for (const member of members) {
      if (!member.assignable && member.userId !== current) continue;
      if (member.userId === current) currentFound = true;
      options.push(
        el("option", {
          val: member.userId,
          text:
            member.outOfOffice?.status === "active"
              ? `${member.displayName} (${member.email}) · ${this.t("settings.ooo.badgeShort")}`
              : `${member.displayName} (${member.email})`,
          selected: member.userId === current,
        }),
      );
    }
    if (!currentFound && current) {
      options.push(
        el("option", {
          val: current,
          text: this.state?.task.assigneeDisplayName ?? current,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
  }

  private renderLoading(): void {
    this.element.replaceChildren(
      this.closeButton(),
      el("p", { cls: "prood-count", text: this.t("auth.loading") }),
    );
  }

  private renderError(): void {
    this.descriptionSection?.destroy();
    this.descriptionSection = null;
    this.taskReactionsBar?.destroy();
    this.taskReactionsBar = null;
    this.element.replaceChildren(
      el(
        "div",
        { cls: "prood-task-pane-inner" },
        this.closeButton(),
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-error": true },
          text: this.error,
        }),
      ),
    );
  }

  updateNavigation(): void {
    for (const button of this.element.querySelectorAll<HTMLButtonElement>("[data-task-pane-step]")) {
      button.disabled = !this.opts.getAdjacentTask?.(Number(button.dataset.taskPaneStep));
    }
  }

  private stepButton(direction: -1 | 1) {
    if (!this.opts.getAdjacentTask) return null;
    const label = this.t(direction === -1 ? "taskPane.previousTask" : "taskPane.nextTask");
    return el("button", {
      type: "button", cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: { "data-task-pane-step": direction, "aria-label": label, title: label },
      text: direction === -1 ? "↑" : "↓",
      disabled: !this.opts.getAdjacentTask(direction),
      on: { click: () => {
        if (this.hasUnsavedChanges() || this.saving) {
          this.notice = this.t("taskPane.unsavedBlocked");
          this.renderBanners();
          return;
        }
        const id = this.opts.getAdjacentTask?.(direction);
        if (id) this.opts.onOpenTask(id);
      } },
    });
  }

  private closeButton(): HTMLButtonElement {
    return el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-close": true,
        "aria-label": this.t("taskPane.close"),
      },
      text: "✕",
      on: { click: () => {
        if (this.commentsSection.hasUnsavedChanges() && !window.confirm(this.t("taskPane.closeWithComment"))) return;
        this.opts.onClose();
      } },
    });
  }

  private versionEl(): HTMLElement {
    return el("span", {
      cls: "prood-badge",
      attrs: { "data-task-pane-version": true },
      text: this.t("taskPane.version", {
        version: this.state?.baseVersion ?? 0,
      }),
    });
  }

  private banner(
    attr: string,
    text: string,
    withReload: boolean,
  ): HTMLElement {
    const node = el("div", {
      cls: "prood-task-pane-banner",
      attrs: {
        "data-task-pane-banner": attr,
        ...(attr === "remote"
          ? { "data-task-pane-remote-update": "true" }
          : {}),
      },
      text,
    });
    if (withReload) {
      node.appendChild(
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-task-pane-reload-latest": true },
          text: this.t("taskPane.reloadLatest"),
          on: { click: () => void this.reloadLatest() },
        }),
      );
    }
    return node;
  }

  private renderBanners(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-banners]");
    if (!host) return;
    const banners: HTMLElement[] = [];
    if (this.deleted) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-deleted": true },
          text: this.t("taskPane.deleted"),
        }),
      );
    }
    if (!this.deleted && this.conflictVersion !== null) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-conflict": true },
          text: this.t("taskPane.conflict", {
            version: this.conflictVersion,
          }),
        }),
      );
      banners.push(this.banner("conflict-reload", "", true));
    } else if (!this.deleted && this.remoteUpdate) {
      banners.push(
        this.banner("remote", this.t("taskPane.remoteUpdate"), true),
      );
    }
    if (this.notice) {
      banners.push(
        el("p", {
          cls: "prood-status-banner",
          attrs: { role: "status" },
          text: this.notice,
        }),
      );
    }
    if (this.error) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert" },
          text: this.error,
        }),
      );
    }
    host.replaceChildren(...banners);
  }

  private handleOverflowCopy(
    value: string,
    successKey: "taskPane.idCopied" | "taskPane.branchCopied",
  ): void {
    this.closeMoreMenu();
    void copyTextToClipboard(value).then((ok) => {
      if (this.destroyed) return;
      if (ok) {
        this.error = "";
        this.notice = this.t(successKey);
      } else {
        this.notice = "";
        this.error = this.t("copy.failed");
      }
      this.renderBanners();
    });
  }

  private closeMoreMenu(refocusTrigger = false): void {
    const cleanup = this.moreMenuCleanup;
    this.moreMenuCleanup = null;
    cleanup?.();
    if (!this.moreMenuOpen) return;
    this.moreMenuOpen = false;
    const menu = this.element.querySelector<HTMLElement>(
      "[data-task-pane-more-menu]",
    );
    const trigger = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more]",
    );
    if (menu) menu.hidden = true;
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
      if (refocusTrigger) trigger.focus();
    }
  }

  private openMoreMenu(): void {
    if (this.destroyed || this.moreMenuOpen) return;
    const menu = this.element.querySelector<HTMLElement>(
      "[data-task-pane-more-menu]",
    );
    const trigger = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more]",
    );
    if (!menu || !trigger) return;
    this.moreMenuOpen = true;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    const getItems = (): HTMLButtonElement[] =>
      Array.from(
        menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'),
      );
    const initialItems = getItems();
    initialItems[0]?.focus();
    if (typeof document !== "undefined") {
      const anchor = trigger.closest(".prood-popover-anchor");
      const onPointerDown = (event: Event) => {
        const target = event.target as Node | null;
        if (target && anchor?.contains(target)) return;
        this.closeMoreMenu();
      };
      const onMenuKeyDown = (event: Event) => {
        const keyboard = event as KeyboardEvent;
        if (isImeComposing(keyboard)) return;
        const items = getItems();
        if (items.length === 0) return;
        const activeIdx = items.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        if (keyboard.key === "ArrowDown") {
          keyboard.preventDefault();
          const nextIdx = activeIdx >= 0 ? (activeIdx + 1) % items.length : 0;
          items[nextIdx]?.focus();
        } else if (keyboard.key === "ArrowUp") {
          keyboard.preventDefault();
          const nextIdx =
            activeIdx > 0 ? activeIdx - 1 : items.length - 1;
          items[nextIdx]?.focus();
        } else if (keyboard.key === "Home") {
          keyboard.preventDefault();
          items[0]?.focus();
        } else if (keyboard.key === "End") {
          keyboard.preventDefault();
          items[items.length - 1]?.focus();
        } else if (keyboard.key === "Tab") {
          this.closeMoreMenu(false);
        }
      };
      const onKeyDown = (event: Event) => {
        const keyboard = event as KeyboardEvent;
        if (
          keyboard.key === "Escape" &&
          !isImeComposing(keyboard) &&
          !isDialogEvent(keyboard, menu)
        ) {
          keyboard.preventDefault();
          keyboard.stopPropagation();
          this.closeMoreMenu(true);
        }
      };
      menu.addEventListener("keydown", onMenuKeyDown);
      document.addEventListener("pointerdown", onPointerDown);
      document.addEventListener("keydown", onKeyDown, true);
      this.moreMenuCleanup = () => {
        menu.removeEventListener("keydown", onMenuKeyDown);
        document.removeEventListener("pointerdown", onPointerDown);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }
  }

  private syncDirtyBar(): void {
    const dirtyBar = this.element.querySelector<HTMLElement>(
      "[data-task-pane-dirty-bar]",
    );
    if (dirtyBar) {
      dirtyBar.hidden = !this.draftDirty || !this.canWrite || this.deleted;
      dirtyBar.setAttribute("data-dirty", this.draftDirty ? "true" : "false");
    }
    const indicator = this.element.querySelector<HTMLElement>(
      "[data-task-pane-dirty-indicator]",
    );
    if (indicator) indicator.hidden = !this.draftDirty;
    const discardBtn = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-discard]",
    );
    if (discardBtn) {
      discardBtn.hidden = !this.draftDirty || !this.canWrite || this.deleted;
    }
  }

  private populateSectionSelect(
    select: HTMLSelectElement,
    currentSectionId: SectionId | null,
  ): void {
    const sections = [...(this.opts.getSections?.(this.project.id) ?? [])].sort(
      (a, b) =>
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
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.t("taskPane.sectionNone"),
        selected: currentSectionId === null,
      }),
    ];
    let found = currentSectionId === null;
    for (const sec of sections) {
      if (sec.id === currentSectionId) found = true;
      options.push(
        el("option", {
          val: sec.id,
          text: sec.name,
          selected: sec.id === currentSectionId,
        }),
      );
    }
    if (currentSectionId !== null && !found) {
      options.push(
        el("option", {
          val: currentSectionId,
          text: currentSectionId,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
    select.value = currentSectionId ?? "";
  }

  private populateCycleSelect(
    select: HTMLSelectElement,
    currentCycleId: CycleId | null,
  ): void {
    const projectCycles = this.cyclesByProject.get(this.project.id) ?? [];
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.t("taskPane.cycleNone"),
        selected: currentCycleId === null,
      }),
    ];
    let found = currentCycleId === null;
    for (const c of projectCycles) {
      if (c.status === "completed" && c.id !== currentCycleId) continue;
      if (c.id === currentCycleId) found = true;
      options.push(
        el("option", {
          val: c.id,
          text: `#${c.number} · ${c.name}`,
          selected: c.id === currentCycleId,
        }),
      );
    }
    if (currentCycleId !== null && !found) {
      options.push(
        el("option", {
          val: currentCycleId,
          text: currentCycleId,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
    select.value = currentCycleId ?? "";
  }

  private ensureCyclesLoaded(force = false): void {
    if (this.destroyed || this.deleted) return;
    const projectId = this.project.id;
    if (!force && this.cyclesLoadedFor === projectId) return;
    const seq = ++this.cyclesLoadSeq;
    void listProjectCycles(projectId).then((res) => {
      if (
        this.destroyed ||
        seq !== this.cyclesLoadSeq ||
        this.project.id !== projectId
      ) {
        return;
      }
      if (res.ok) {
        this.cyclesByProject.set(projectId, res.data.cycles);
        this.cyclesLoadedFor = projectId;
        if (this.fields?.cycle && this.state) {
          const selected = this.draftDirty
            ? ((this.fields.cycle.value || null) as CycleId | null)
            : this.state.task.cycleId;
          this.populateCycleSelect(this.fields.cycle, selected);
        }
      }
    });
  }

  /** Refreshes the Section selector options when project sections load or invalidate. */
  refreshSections(forceReload = false): void {
    if (this.destroyed) return;
    if (forceReload) {
      this.sectionsLoadedFor = null;
      this.sectionsLoadingFor = null;
      this.sectionsLoadSeq += 1;
    }
    if (this.fields?.section && this.state) {
      const selected = this.draftDirty
        ? ((this.fields.section.value || null) as SectionId | null)
        : this.state.task.sectionId;
      this.populateSectionSelect(this.fields.section, selected);
    }
    if (forceReload) {
      this.ensureSectionsLoaded(true);
    }
  }

  private ensureSectionsLoaded(force = false): void {
    const loader = this.opts.loadSections;
    if (!loader || this.destroyed || this.deleted) return;
    const projectId = this.project.id;
    if (
      !force &&
      (this.sectionsLoadedFor === projectId ||
        this.sectionsLoadingFor === projectId)
    ) {
      return;
    }
    this.sectionsLoadingFor = projectId;
    const seq = ++this.sectionsLoadSeq;
    void loader(projectId, force).then(
      () => {
        if (
          seq === this.sectionsLoadSeq &&
          this.sectionsLoadingFor === projectId
        ) {
          this.sectionsLoadingFor = null;
        }
        if (
          this.destroyed ||
          seq !== this.sectionsLoadSeq ||
          this.project.id !== projectId
        ) {
          return;
        }
        this.sectionsLoadedFor = projectId;
        this.refreshSections();
      },
      () => {
        if (
          seq === this.sectionsLoadSeq &&
          this.sectionsLoadingFor === projectId
        ) {
          this.sectionsLoadingFor = null;
        }
      },
    );
  }

  private markDirty(): void {
    this.editSeq += 1;
    if (!this.draftDirty) {
      this.draftDirty = true;
    }
    this.syncDirtyBar();
    this.syncCompletion?.();
  }

  private renderForm(): void {
    const task = this.state?.task;
    if (!task) return;
    this.closeMoreMenu();
    this.deleteArmed = false;
    const readOnly = !this.canWrite || this.deleted;
    const fieldsLocked = readOnly || this.moving;
    const title = el("input", {
      id: "prood-task-pane-title",
      cls: "prood-input prood-task-pane-title-input",
      type: "text",
      val: task.title,
      disabled: fieldsLocked,
      attrs: { "data-task-pane-title": true, title: task.title },
      on: { input: () => { title.title = title.value; } },
    });
    const description = el("textarea", {
      id: "prood-task-pane-description",
      cls: "prood-input prood-task-pane-desc-input",
      val: task.description,
      disabled: fieldsLocked,
      placeholder: this.t("taskPane.descriptionHint"),
      attrs: { "data-task-pane-description": true, rows: 1 },
    });
    const section = el("select", {
      id: "prood-task-pane-section",
      cls: "prood-select",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-section": true },
      on: { focus: () => this.ensureSectionsLoaded() },
    });
    this.populateSectionSelect(section, task.sectionId);
    const cycle = el("select", {
      id: "prood-task-pane-cycle",
      cls: "prood-select",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-cycle": true },
      on: { focus: () => this.ensureCyclesLoaded() },
    });
    this.populateCycleSelect(cycle, task.cycleId);
    const status = el(
      "select",
      {
        id: "prood-task-pane-status",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-status": true },
      },
      el("option", {
        val: "",
        text: this.t("taskPane.statusNone"),
        selected: task.statusId === null,
      }),
      ...this.project.statuses.map((item) =>
        el("option", {
          val: item.id,
          text: item.name,
          selected: item.id === task.statusId,
        }),
      ),
    );
    status.value =
      task.statusId !== null &&
      this.project.statuses.some((item) => item.id === task.statusId)
        ? task.statusId
        : "";
    const currentAssignee = task.assigneeId;
    const assignee = el(
      "select",
      {
        id: "prood-task-pane-assignee",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-assignee": true },
      },
      el("option", {
        val: "",
        text: this.t("taskPane.unassigned"),
        selected: currentAssignee === null,
      }),
      ...(currentAssignee
        ? [
            el("option", {
              val: currentAssignee,
              text: task.assigneeDisplayName ?? currentAssignee,
              selected: true,
            }),
          ]
        : []),
    );
    const estimate = el("input", {
      id: "prood-task-pane-estimate", cls: "prood-input", type: "number",
      val: task.estimateHours == null ? "" : String(task.estimateHours), disabled: fieldsLocked,
      attrs: { "data-task-pane-estimate": true, min: 0, max: 100000, step: "0.01",
        placeholder: this.t("planning.default") },
    });
    const actual = el("input", {
      id: "prood-task-pane-actual", cls: "prood-input", type: "number",
      val: task.actualHours == null ? "" : String(task.actualHours), disabled: fieldsLocked,
      attrs: { "data-task-pane-actual": true, min: 0, max: 100000, step: "0.01",
        "aria-describedby": "prood-actual-summary", placeholder: this.t("planning.unrecorded") },
    });
    if (task.loggedHours) actual.min = String(task.loggedHours);
    const comparison = el("small", { id: "prood-actual-summary", cls: "prood-muted", attrs: { "aria-live": "polite" } });
    const compare = () => {
      comparison.textContent = actualSummary(this.opts.i18n, estimate.valueAsNumber, actual.valueAsNumber, false);
    };
    actual.addEventListener("input", compare);
    estimate.addEventListener("input", compare);
    compare();
    const start = el("input", {
      id: "prood-task-pane-start",
      cls: "prood-input",
      type: "date",
      val: task.startOn ?? "",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-start": true },
    });
    const due = el("input", {
      id: "prood-task-pane-due",
      cls: "prood-input",
      type: "date",
      val: task.dueOn ?? "",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-due": true },
    });
    const kind = el(
      "select",
      {
        id: "prood-task-pane-kind",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-kind": true },
      },
      el("option", {
        val: "task",
        text: this.t("task.kind.task"),
        selected: task.taskKind === "task",
      }),
      el("option", {
        val: "milestone",
        text: this.t("task.kind.milestone"),
        selected: task.taskKind === "milestone",
      }),
    );
    const progress = el("input", {
      id: "prood-task-pane-progress",
      cls: "prood-input prood-task-pane-progress-num",
      type: "number",
      val: String(task.progress),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-progress": true,
        min: "0",
        max: "100",
        step: "1",
      },
    });
    const progressRange = el("input", {
      cls: "prood-task-pane-progress-slider",
      type: "range",
      val: String(task.progress),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-progress-range": true,
        "aria-label": this.t("taskPane.progress"),
        min: "0",
        max: "100",
        step: "5",
      },
    });
    const syncRangeFromNum = () => {
      const n = Number(progress.value);
      if (Number.isFinite(n)) {
        progressRange.value = String(Math.min(100, Math.max(0, Math.round(n))));
      }
    };
    const syncNumFromRange = () => {
      progress.value = progressRange.value;
    };
    progress.addEventListener("input", syncRangeFromNum);
    progressRange.addEventListener("input", syncNumFromRange);
    const completedAt = el("input", {
      id: "prood-task-pane-completed-at",
      cls: "prood-input",
      type: "text",
      val: task.completedAt ?? "",
      placeholder: this.t("taskPane.completedAtPlaceholder"),
      disabled: fieldsLocked,
      attrs: { "data-task-pane-completed-at": true },
    });

    this.fields = {
      title,
      description,
      section,
      cycle,
      status,
      assignee,
      estimate,
      actual,
      start,
      due,
      kind,
      progress,
      progressRange,
      completedAt,
    };
    for (const control of [
      title,
      description,
      section,
      cycle,
      status,
      assignee,
      estimate,
      actual,
      start,
      due,
      kind,
      progress,
      progressRange,
      completedAt,
    ]) {
      control.addEventListener("input", () => this.markDirty());
      control.addEventListener("change", () => this.markDirty());
    }

    const isDoneStatus = (statusId: string): boolean =>
      this.project.statuses.some(
        (st) => st.id === statusId && st.category === "done",
      );
    const isEffectivelyComplete = (): boolean =>
      completedAt.value.trim() !== "" || isDoneStatus(status.value);

    const completeToggle = el("button", {
      cls: "prood-btn-secondary prood-btn-compact prood-complete-pill",
      disabled: fieldsLocked || this.saving,
      attrs: { "data-task-pane-complete-toggle": true, "data-completion-id": task.id },
      on: { click: () => {
        if (this.moving || this.saving || this.deleted || !this.canWrite) return;
        if (task.approvalStatus === "pending") {
          const group = this.element.querySelector<HTMLDetailsElement>('[data-pane-group="requests"]');
          if (group) {
            group.open = true;
            group.querySelector("summary")?.focus();
          }
          return;
        }
        void this.save(!isEffectivelyComplete());
      } },
    });
    this.syncCompletion = () => {
      const done = isEffectivelyComplete();
      const approval = task.approvalStatus === "pending";
      const label = this.t(approval ? "complete.approval" : this.draftDirty
        ? (done ? "complete.saveOpen" : "complete.saveDone")
        : (done ? "taskPane.markIncomplete" : "taskPane.markComplete"));
      const reopen = done && isDoneStatus(status.value) && !approval
        ? [...this.project.statuses].sort((a, b) => a.position - b.position).find(s => s.category !== "done")
        : null;
      completeToggle.title = reopen ? this.t("complete.backTo", { name: reopen.name }) : label;
      completeToggle.setAttribute("aria-label", completeToggle.title);
      completeToggle.setAttribute("aria-pressed", String(done));
      completeToggle.textContent = done && !approval && !this.draftDirty ? this.t("filter.completionCompleted") : label;
      completeToggle.classList.toggle("is-done", done);
      completeToggle.classList.toggle("is-completed", done);
      completeToggle.disabled = fieldsLocked || this.saving || this.deleted || !this.canWrite;
    };
    this.syncCompletion();

    const discardButton = this.canWrite
      ? el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: fieldsLocked,
          attrs: {
            "data-task-pane-discard": true,
            ...(this.draftDirty && !readOnly ? {} : { hidden: true }),
          },
          text: this.t("taskPane.discard"),
          on: {
            click: () => {
              if (this.saving || this.deleted) return;
              if (this.conflictVersion !== null) {
                void this.reloadLatest();
                return;
              }
              this.draftDirty = false;
              this.error = "";
              this.notice = "";
              if (
                this.latestObservedTask &&
                this.state &&
                isNewerTaskSnapshot(this.latestObservedTask, this.state.task)
              ) {
                const prevState = this.state;
                this.applyReconciledTask(this.latestObservedTask);
                if (this.state === prevState) {
                  this.remoteUpdate = false;
                  this.renderForm();
                }
                return;
              }
              this.remoteUpdate = false;
              this.conflictVersion = null;
              this.renderForm();
            },
          },
        })
      : null;

    const saveButton = this.canWrite
      ? el("button", {
          type: "button",
          cls: "prood-btn-primary prood-btn-compact",
          disabled: fieldsLocked || this.saving,
          attrs: { "data-task-pane-save": true },
          text:
            this.saving && !this.moving
              ? this.t("taskPane.saving")
              : this.t("taskPane.save"),
          on: { click: () => void this.save() },
        })
      : null;

    const dirtyBar = el(
      "div",
      {
        cls: "prood-task-pane-dirty-bar",
        attrs: {
          "data-task-pane-dirty-bar": true,
          hidden: !this.draftDirty || readOnly,
          "data-dirty": this.draftDirty ? "true" : "false",
        },
      },
      el("span", {
        cls: "prood-task-pane-dirty-label",
        attrs: {
          "data-task-pane-dirty-indicator": true,
          ...(this.draftDirty ? {} : { hidden: true }),
        },
        text: this.t("taskPane.unsavedChanges"),
      }),
      el("div", { cls: "prood-task-pane-row" }, discardButton, saveButton),
    );

    const expandButton = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-expand": true,
        "aria-pressed": this.expanded ? "true" : "false",
        "aria-label": this.t(
          this.expanded ? "taskPane.collapse" : "taskPane.expand",
        ),
        title: this.t(this.expanded ? "taskPane.collapse" : "taskPane.expand"),
      },
      text: this.expanded ? "⤡" : "⤢",
      on: {
        click: () => {
          this.expanded = !this.expanded;
          this.element.classList.toggle("is-expanded", this.expanded);
          expandButton.setAttribute(
            "aria-pressed",
            this.expanded ? "true" : "false",
          );
          const nextLabel = this.t(
            this.expanded ? "taskPane.collapse" : "taskPane.expand",
          );
          expandButton.setAttribute("aria-label", nextLabel);
          expandButton.setAttribute("title", nextLabel);
          expandButton.textContent = this.expanded ? "⤡" : "⤢";
        },
      },
    });

    const deleteButton =
      this.canWrite && !this.deleted
        ? el("button", {
            type: "button",
            cls: "prood-btn-danger prood-btn-compact",
            disabled: fieldsLocked,
            attrs: { "data-task-pane-delete": true },
            text: this.t("taskPane.delete"),
          })
        : null;
    if (deleteButton) {
      deleteButton.addEventListener("click", () =>
        this.handleDelete(deleteButton),
      );
    }

    const copyButton =
      this.canWrite && !this.deleted
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: fieldsLocked,
            attrs: { "data-task-pane-copy": true },
            text: this.t("taskPane.copy"),
            on: { click: () => void this.handleCopy() },
          })
        : null;

    const moveForm =
      this.canWrite && !this.deleted ? this.renderMoveForm() : null;

    const moreMenuItems: Array<HTMLElement | null> = [
      el("div", { cls: "prood-task-pane-ids", attrs: { role: "presentation" } },
        el("code", {
          id: "prood-task-pane-public-id",
          cls: "prood-mono",
          attrs: { "data-task-pane-public-id": task.id },
          text: task.id,
        }),
        this.versionEl(),
      ),
      el("button", {
        type: "button",
        cls: "prood-popover-item",
        attrs: { role: "menuitem", "data-task-pane-more-copy-id": true },
        text: this.t("taskPane.copyPublicId"),
        on: {
          click: () => this.handleOverflowCopy(task.id, "taskPane.idCopied"),
        },
      }),
      task.branchName
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: {
              role: "menuitem",
              "data-task-pane-more-copy-branch": true,
            },
            text: this.t("taskPane.copyBranch"),
            on: {
              click: () => {
                if (task.branchName) {
                  this.handleOverflowCopy(
                    task.branchName,
                    "taskPane.branchCopied",
                  );
                } else {
                  this.closeMoreMenu();
                }
              },
            },
          })
        : null,
      copyButton
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-more-copy": true },
            text: this.t("taskPane.copy"),
            on: {
              click: () => {
                this.closeMoreMenu();
                void this.handleCopy();
              },
            },
          })
        : null,
      moveForm && !task.parentTaskId
        ? el("button", {
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-place": true },
            text: this.t("placement.addTo"),
            disabled: fieldsLocked,
            on: { click: () => {
              this.closeMoreMenu();
              this.openPlacementDialog(task);
            } },
          })
        : null,
      moveForm
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-more-move": true },
            text: this.t("taskPane.moveTo"),
            on: {
              click: () => {
                this.closeMoreMenu();
                const selectEl = this.element.querySelector<HTMLSelectElement>(
                  "[data-task-pane-move-project]",
                );
                selectEl?.closest("details")?.setAttribute("open", "");
                selectEl?.scrollIntoView?.({ block: "nearest" });
                selectEl?.focus();
              },
            },
          })
        : null,
      deleteButton
        ? el("button", {
            type: "button",
            cls: "prood-popover-item is-danger",
            attrs: { role: "menuitem", "data-task-pane-more-delete": true },
            text: this.t("taskPane.delete"),
            on: {
              click: () => {
                this.closeMoreMenu();
                const btn = this.element.querySelector<HTMLButtonElement>(
                  "[data-task-pane-delete]",
                );
                btn?.closest("details")?.setAttribute("open", "");
                btn?.scrollIntoView?.({ block: "nearest" });
                btn?.focus();
                if (btn && !this.deleteArmed) {
                  this.handleDelete(btn);
                }
              },
            },
          })
        : null,
    ];

    const moreTrigger = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-more": true,
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-label": this.t("taskPane.moreActions"),
        title: this.t("taskPane.moreActions"),
      },
      text: "⋯",
      on: {
        click: (event) => {
          event.stopPropagation();
          if (this.moreMenuOpen) {
            this.closeMoreMenu();
          } else {
            this.openMoreMenu();
          }
        },
      },
    });
    const moreAnchor = el(
      "div",
      { cls: "prood-popover-anchor" },
      moreTrigger,
      el(
        "div",
        {
          cls: "prood-task-pane-more-menu",
          attrs: {
            role: "menu",
            "data-task-pane-more-menu": true,
            hidden: true,
          },
        },
        ...moreMenuItems.filter((node): node is HTMLElement => node !== null),
      ),
    );

    const header = el(
      "div",
      { cls: "prood-task-pane-head" },
      el(
        "div",
        { cls: "prood-task-pane-head-left" },
        completeToggle,
      ),
      el(
        "div",
        { cls: "prood-task-pane-head-right" },
        this.stepButton(-1),
        this.stepButton(1),
        expandButton,
        moreAnchor,
        this.closeButton(),
      ),
    );

    const parentTask = task.parentTaskId
      ? (this.opts.getTasks?.() ?? []).find(
          (item) => item.id === task.parentTaskId,
        )
      : undefined;
    const parentCrumb = task.parentTaskId
      ? el("button", {
          type: "button",
          cls: "prood-parent-crumb",
          attrs: {
            "data-task-pane-parent-crumb": task.parentTaskId,
            "aria-label": this.t("taskPane.parentTask"),
          },
          text: parentTask
            ? `← ${parentTask.issueKey ? `${parentTask.issueKey} ` : ""}${parentTask.title}`
            : `← ${task.parentTaskId}`,
          on: {
            click: () => {
              if (task.parentTaskId) {
                this.opts.onOpenTask(task.parentTaskId);
              }
            },
          },
        })
      : null;

    const subtaskList = el("div", {
      cls: "prood-task-pane-subtasks",
      attrs: { "data-task-pane-subtasks": true },
    });
    const subtaskForm =
      this.canWrite && !this.deleted
        ? this.subtasksSection.renderForm()
        : null;

    const attachmentList = el("div", {
      cls: "prood-task-pane-attachments",
      attrs: { "data-task-pane-attachments": true },
    });
    const attachmentUpload = el("div", {
      attrs: { "data-task-pane-attachment-upload": true },
    });

    let inner = this.element.querySelector<HTMLElement>(
      ":scope > .prood-task-pane-inner",
    );
    let formBody = inner?.querySelector<HTMLElement>(
      ":scope > [data-task-pane-form-body]",
    );
    let timelineSection = inner?.querySelector<HTMLElement>(
      ":scope > [data-task-pane-timeline-section]",
    );
    if (!inner || !formBody || !timelineSection) {
      formBody = el("div", {
        cls: "prood-task-pane-form-body",
        attrs: { "data-task-pane-form-body": true },
      });
      timelineSection = this.commentsSection.renderSwitcher();
      inner = el(
        "div",
        { cls: "prood-task-pane-inner" },
        formBody,
        timelineSection,
        el(
          "div",
          { attrs: { "data-task-pane-comments": true } },
          el("div", { attrs: { "data-task-pane-comment-actions-host": true } }),
          el("div", { attrs: { "data-task-pane-timeline-slot": true } }),
        ),
      );
      this.element.replaceChildren(inner);
    }

    const dateField = (key: "due" | "start", input: HTMLInputElement, label: string, clearLabel: string) => {
      const clear = el("button", {
        type: "button",
        cls: "prood-icon-btn",
        disabled: fieldsLocked,
        attrs: { ["data-task-pane-clear-" + key]: true, "aria-label": clearLabel, title: clearLabel },
        text: "×",
        on: { click: () => {
          if (this.moving || this.deleted || !this.canWrite || !input.value) return;
          input.value = "";
          sync();
          this.markDirty();
          input.focus();
        } },
      });
      const group = fieldGroup(input.id, label, input, "prood-field prood-pane-date", clear);
      const sync = () => {
        clear.hidden = !input.value || readOnly;
        // Match the list's calendar date without time-zone or locale conversion.
        group.dataset.date = input.value || "—";
      };
      sync();
      input.addEventListener("input", sync);
      input.addEventListener("change", sync);
      return group;
    };

    // Keep navigation and pending edits reachable even while reading the timeline.
    inner.querySelector(":scope > .prood-pane-top")?.remove();
    inner.prepend(el("div", { cls: "prood-pane-top" }, header, dirtyBar));

    const disclosure = (key: string, label: string, ...children: (Node | null)[]) => {
      const previous = formBody.querySelector<HTMLDetailsElement>("[data-pane-group=" + key + "]");
      return el(
        "details",
        { cls: "prood-pane-group", attrs: { "data-pane-group": key, open: previous?.open } },
        el("summary", { text: label }),
        el("div", { cls: "prood-pane-group-body" }, ...children),
      );
    };

    const formNodes: Array<Node | null> = [
      readOnly && this.canWrite
        ? el("p", {
            cls: "prood-notice",
            attrs: { "data-task-pane-readonly": true },
            text: this.t("taskPane.deleted"),
          })
        : null,
      this.canWrite
        ? null
        : el("p", {
            cls: "prood-notice",
            attrs: { "data-task-pane-viewer": true },
            text: this.t("taskPane.viewerNotice"),
          }),
      el("div", { attrs: { "data-task-pane-banners": true } }),
      parentCrumb,
      task.issueKey || task.triageState !== "none"
        ? el(
          "div",
          { cls: "prood-task-pane-row" },
          task.issueKey
            ? el(
                "span",
                { cls: "prood-id-cell" },
                el("code", {
                  id: "prood-task-pane-key",
                  cls: "prood-key-badge",
                  attrs: { "data-task-pane-key": task.issueKey },
                  text: task.issueKey,
                }),
                createCopyControl({
                  targetId: "prood-task-pane-key",
                  buttonText: this.t("action.copyKey"),
                  screenReaderSuffix: task.issueKey,
                  copyKind: "key",
                }),
              )
            : null,
          task.triageState !== "none"
            ? el("span", {
                cls: "prood-triage-badge",
                attrs: { "data-task-pane-triage-badge": task.triageState },
                text: this.t(`devFlow.triage.state.${task.triageState}`),
              })
            : null,
        )
        : null,
      fieldGroup("prood-task-pane-title", this.t("taskPane.title"), title, "prood-field prood-pane-name"),
      el("div", { attrs: { "data-task-pane-ai-summary-host": true, hidden: true } }),
      el(
        "div",
        { cls: "prood-pane-properties" },
        fieldGroup("prood-task-pane-assignee", this.t("taskPane.assignee"), assignee),
        dateField("due", due, this.t("taskPane.dueOn"), this.t("taskPane.clearDue")),
        dateField("start", start, this.t("taskPane.startOn"), this.t("taskPane.clearStart")),
        fieldGroup("prood-task-pane-status", this.t("taskPane.status"), status),
        fieldGroup("prood-task-pane-estimate", this.t("planning.estimate"), estimate),
        fieldGroup("prood-task-pane-actual", this.t("planning.actual"), actual, "prood-field", comparison),
        fieldGroup("prood-task-pane-section", this.t("taskPane.section"), section),
      ),
      el("div", {
        cls: "prood-pane-followers",
        attrs: {
          "data-task-pane-followers": true,
          role: "region",
          "aria-label": this.t("taskPane.followers"),
        },
      }),
      this.canWrite ? el("div",{cls:"inv-row task-work-log"},
        el("button",{type:"button", cls:"prood-btn-secondary prood-btn-compact",disabled:fieldsLocked,
          attrs:{"data-work-add":true},text:"+ " + this.t("workLog.add"),on:{click:()=>this.addWork()}}),
        el("button",{type:"button",cls:"prood-btn-secondary prood-btn-compact",disabled:fieldsLocked,
          attrs:{"data-work-details":true},text:this.t("workLog.details"),on:{click:()=>this.addWork(true)}}),
        task.actualHours != null && el("small",{cls:"prood-muted",text:this.t("workLog.split",{
          dated:task.loggedHours ?? 0,unknown:Math.round((task.actualHours-(task.loggedHours ?? 0))*100)/100,
        })})) : null,
      this.renderMemberships(task),
      (() => {
        this.descriptionSection?.destroy();
        this.descriptionSection = new TaskDescriptionSectionController({
          textarea: description,
          t: this.t,
          getLocale: () => this.opts.i18n.getLocale(),
          getWorkspaceId: () => this.project.workspaceId,
          getProjectId: () => this.project.id,
          getTaskId: () => this.opts.taskId,
          isReadOnly: () => !this.canWrite || this.deleted || this.moving,
          isDestroyed: () => this.destroyed,
          onNotice: (msg) => {
            this.notice = msg;
            this.renderBanners();
          },
          onError: (msg) => {
            this.error = msg;
            this.renderBanners();
          },
        });
        return this.descriptionSection.element;
      })(),
      (() => {
        this.taskReactionsBar?.destroy();
        this.taskReactionsBar = new ReactionBarView({
          store: this.reactionsStore,
          canWrite: () => this.canWrite && !this.deleted,
          t: this.t,
        });
        return this.taskReactionsBar.element;
      })(),
      typeof location !== "undefined" && task.description?.startsWith(location.origin + "/?workspace=") ?
        el("a", { text: this.t("personal.source"), attrs: {
          href: task.description, target: "_blank", rel: "noopener noreferrer", "data-task-source": true,
        } }) : null,
      el(
        "div",
        { cls: "prood-pane-extras" },
        el(
          "section",
          { cls: "prood-task-pane-section", attrs: { "data-subtask-drop": subtaskForm ? task.id : undefined } },
          el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.subtasks") }),
          subtaskList,
          subtaskForm,
        ),
        el(
          "section",
          { cls: "prood-task-pane-section" },
          el("h2", {
            cls: "prood-view-subtitle",
            text: this.t("taskPane.attachments"),
          }),
          attachmentList,
          attachmentUpload,
        ),
        el(
          "section",
          { cls: "prood-task-pane-section" },
          el("h2", {
            cls: "prood-view-subtitle",
            text: this.t("taskPane.dependencies"),
          }),
          el("div", { attrs: { "data-task-pane-deps": true } }),
        ),
        el("div", { attrs: { "data-task-pane-automation": true } }),
        disclosure(
          "fields",
          this.t("taskPane.moreFields"),
          el(
            "div",
            { cls: "prood-task-pane-grid prood-task-pane-prop-grid" },
            fieldGroup("prood-task-pane-cycle", this.t("taskPane.cycle"), cycle),
            fieldGroup("prood-task-pane-kind", this.t("taskPane.kind"), kind),
            fieldGroup(
              "prood-task-pane-progress",
              this.t("taskPane.progress"),
              el(
                "div",
                { cls: "prood-task-pane-progress-row" },
                progressRange,
                progress,
              ),
            ),
          ),
          fieldGroup(
            "prood-task-pane-completed-at",
            this.t("taskPane.completedAt"),
            completedAt,
          ),
          el(
            "section",
            { cls: "prood-task-pane-section" },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.t("taskPane.customFields.title"),
            }),
            el("div", { attrs: { "data-task-pane-custom-fields": true } }),
          ),
          el(
            "section",
            { cls: "prood-task-pane-section" },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.t("taskPane.recurrence.title"),
            }),
            el("div", { attrs: { "data-task-pane-recurrence": true } }),
          ),
          el(
            "section",
            { cls: "prood-task-pane-section" },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.t("taskPane.devFlow.githubLinks"),
            }),
            el("div", { attrs: { "data-task-pane-github-links": true } }),
          ),
          el(
            "section",
            { cls: "prood-task-pane-section" },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.t("taskPane.devFlow.similarIssues"),
            }),
            el("div", { attrs: { "data-task-pane-similar-tasks": true } }),
          ),
          copyButton || deleteButton || moveForm
            ? el(
                "section",
                {
                  cls: "prood-task-pane-section prood-task-pane-actions-section",
                  attrs: { "aria-label": this.t("taskPane.actions") },
                },
                el("div", { cls: "prood-task-pane-row" }, copyButton, deleteButton),
                moveForm,
              )
            : null,
        ),
        disclosure(
          "requests",
          this.t("taskPane.requests"),
          el(
            "section",
            { cls: "prood-task-pane-section" },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.t("taskPane.approvals"),
            }),
            el("div", { attrs: { "data-task-pane-approvals": true } }),
          ),
          el("section", {
            cls: "prood-due-change-region prood-task-pane-section",
            attrs: {
              role: "region",
              "aria-label": this.t("taskPane.dueChange.region"),
              "data-task-pane-due-change": true,
            },
          }),
        ),
      ),
    ];
    formBody.replaceChildren(
      ...formNodes.filter((node): node is Node => node !== null),
    );
    this.renderBanners();
    this.customFieldsSection.render();
    this.recurrenceSection.render();
    this.automationSection.render();
    this.dependenciesSection.render();
    this.devFlowSection.render();
    this.subtasksSection.render();
    this.aiSummarySection.render();
    this.followersSection.render();
    this.attachmentsSection.render();
    this.attachmentsSection.renderUploadSlot();
    this.approvalsSection.render();
    this.dueChangeSection.render();
    this.commentsSection.renderActionsHost();
    this.commentsSection.attachSlot();
    void this.populateAssignees();
    this.ensureSectionsLoaded();
  }

  private visibleMemberships() {
    const available = new Set(this.getAvailableProjects().filter(p => !p.deletedAt && !p.archivedAt).map(p => p.id));
    return this.memberships.filter(m => available.has(m.projectId));
  }

  private moveWarning(): string {
    return [this.t("placement.moveWarning"), ...this.visibleMemberships().map(m => m.projectName)].join(" · ");
  }

  private updateMemberships(items: TaskMembershipDto[]): void {
    if (!this.state || this.destroyed) return;
    const prior = this.element.querySelector("[data-memberships]");
    const focused = prior?.contains(document.activeElement) && document.activeElement instanceof HTMLElement
      ? document.activeElement : null;
    this.memberships = items;
    const current = this.renderMemberships(this.state.task);
    prior?.replaceWith(current);
    if (focused) {
      const id = focused.dataset.membershipEdit;
      const edit = id && current.querySelector<HTMLButtonElement>(`[data-membership-edit="${id}"]`);
      (edit || current.querySelector<HTMLButtonElement>("[data-membership-add]"))?.focus({ preventScroll: true });
    }
    const warning = this.element.querySelector("[data-move-warning]");
    if (warning) warning.textContent = this.moveWarning();
  }

  async refreshMemberships(): Promise<void> {
    if (!this.state || this.deleted || this.destroyed) return;
    const seq = ++this.membershipSeq;
    const result = await getTask(this.opts.taskId);
    if (seq !== this.membershipSeq || this.destroyed) return;
    this.updateMemberships(result.ok && result.data.task.effectiveProjectId === this.project.id
      ? result.data.memberships ?? [] : []);
  }

  private renderMemberships(task: TaskDto): HTMLElement {
    const editable = this.canWrite && !this.deleted && !task.parentTaskId && !this.moving;
    const row = (name: string, info: string, action?: HTMLElement) =>
      el("div", { cls: "prood-membership" }, el("span", { text: name }),
        el("span", { cls: "prood-count", text: info }), action ?? null);
    return el("section", { cls: "prood-memberships", attrs: { "data-memberships": true } },
      row(this.t("placement.projects"), "", editable ? el("button", {
        type: "button", cls: "prood-btn-secondary prood-btn-compact", text: "+",
        attrs: { "aria-label": this.t("placement.addTo"), "data-membership-add": true },
        on: { click: () => this.openPlacementDialog(this.state!.task) },
      }) : undefined),
      row(this.project.name, this.t("placement.primary")),
      task.parentTaskId && el("small", { cls: "prood-count", text: this.t("placement.child") }),
      ...this.visibleMemberships().map(m => row(m.projectName, m.sectionName ?? this.t("sections.noSection"),
        editable && m.canEdit ? el("button", {
          type: "button", cls: "prood-btn-secondary prood-btn-compact", text: "⋯",
          attrs: { "aria-label": m.projectName + " · " + this.t("placement.edit"), "data-membership-edit": m.projectId },
          on: { click: () => this.openPlacementDialog(this.state!.task, m) },
        }) : undefined)),
    );
  }

  private openPlacementDialog(task: TaskDto, editing?: TaskMembershipDto): void {
    if (this.saving || this.deleted || !this.canWrite) return;
    const existing = new Set(this.visibleMemberships().map(m => m.projectId));
    const candidates = this.getAvailableProjects().filter((p) =>
      (editing ? p.id === editing.projectId : !existing.has(p.id)) &&
      p.id !== task.effectiveProjectId && !p.archivedAt && !p.deletedAt && canWriteProject(p));
    const dialog = el("dialog", {
      cls: "prood-project-dialog",
      attrs: { "aria-labelledby": "placement-heading", "data-placement-dialog": true },
    });
    const project = el("select", {
      id: "placement-project", cls: "prood-select", required: true,
    }, el("option", { val: "", text: this.t("taskPane.selectProject") }),
    ...candidates.map((p) => el("option", { val: p.id, text: p.name })));
    const section = el("select", { id: "placement-section", cls: "prood-select", disabled: true });
    const error = el("div", { attrs: { role: "alert" }, cls: "prood-error" });
    const add = el("button", {
      type: "submit", cls: "prood-btn prood-btn-primary", disabled: true, text: this.t(editing ? "action.save" : "placement.add"),
    });
    const cancel = el("button", {
      cls: "prood-btn-secondary", text: this.t("action.cancel"), on: { click: () => dialog.close() },
    });
    let seq = 0;
    const noSection = () => el("option", { val: "", text: this.t("sections.noSection") });
    section.append(noSection());
    project.addEventListener("change", async () => {
      const current = ++seq;
      add.disabled = section.disabled = true;
      error.textContent = "";
      section.replaceChildren(noSection());
      if (!project.value) return;
      const res = await listProjectSections(project.value as ProjectId);
      if (current !== seq || !dialog.open) return;
      if (!res.ok) {
        error.textContent = this.t("error.generic");
        return;
      }
      section.append(...res.data.sections.map((s) => el("option", { val: s.id, text: s.name })));
      if (editing) section.value = editing.sectionId ?? "";
      section.disabled = !res.data.sections.length;
      add.disabled = false;
    });
    const form = el("form", {},
      el("div", { cls: "prood-muted", text: candidates.length ? this.t("placement.hint") : this.t("placement.empty") }),
      candidates.length > 0 && fieldGroup(project.id, this.t("taskPane.selectProject"), project),
      candidates.length > 0 && fieldGroup(section.id, this.t("taskPane.section"), section),
      error,
      editing && el("button", {
        type: "button", cls: "prood-btn-secondary", text: this.t("placement.remove"),
        attrs: { "data-membership-remove": true },
        on: { click: async (event) => {
          if (cancel.disabled || this.deleted || !this.canWrite || this.saving) return;
          const remove = event.currentTarget as HTMLButtonElement;
          remove.disabled = cancel.disabled = add.disabled = section.disabled = true;
          ++seq;
          const result = await changeTaskPlacement(task.id, { action: "remove",
            projectId: editing.projectId, createdAt: editing.createdAt, expectedVersion: task.version });
          if (!dialog.open) return;
          if (!result.ok) {
            error.textContent = this.t(result.code === "VERSION_CONFLICT" ? "error.conflict" : "error.generic");
            cancel.disabled = false;
            return;
          }
          dialog.close();
          await this.refreshMemberships();
          this.opts.onMembershipChanged?.(editing.projectId);
        } },
      }),
      el("div", { cls: "prood-actions" }, cancel, candidates.length > 0 && add),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!project.value || add.disabled || this.deleted || !this.canWrite || this.saving) return;
      project.disabled = section.disabled = add.disabled = cancel.disabled = true;
      const res = await changeTaskPlacement(task.id, {
        ...(editing ? { action: "section" as const, createdAt: editing.createdAt,
          previousSectionId: editing.sectionId } : { action: "add" as const }),
        projectId: project.value as ProjectId,
        sectionId: (section.value || null) as SectionId | null, expectedVersion: task.version,
      });
      if (!dialog.open || !dialog.isConnected) return;
      if (!res.ok) {
        cancel.disabled = false;
        project.disabled = !!editing;
        section.disabled = section.options.length <= 1;
        add.disabled = res.code === "VERSION_CONFLICT";
        error.textContent = this.t(res.code === "VERSION_CONFLICT" ? "error.conflict" : "error.generic");
        return;
      }
      dialog.close();
      await this.refreshMemberships();
      this.opts.onMembershipChanged?.(project.value as ProjectId);
      this.notice = this.t(editing ? "placement.updated" : res.data.changed ? "placement.added" : "placement.already");
      this.renderBanners();
    });
    const trigger = document.activeElement;
    dialog.addEventListener("cancel", (e) => { if (cancel.disabled) e.preventDefault(); });
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (trigger instanceof HTMLElement && trigger.isConnected && !trigger.closest("[hidden]")) trigger.focus();
      else this.element.querySelector<HTMLButtonElement>("[data-membership-add]")?.focus();
    }, { once: true });
    dialog.append(el("h2", { id: "placement-heading", text: this.t(editing ? "placement.edit" : "placement.addTo") }), form);
    this.element.append(dialog);
    dialog.showModal();
    if (editing) {
      project.value = editing.projectId;
      project.disabled = true;
      project.dispatchEvent(new Event("change"));
      cancel.focus();
    } else project.focus();
  }

  private renderMoveForm(): HTMLFormElement {
    const candidates = this.getAvailableProjects().filter(
      (project) =>
        project.id !== this.project.id && canWriteProject(project),
    );
    const select = el(
      "select",
      {
        id: "prood-task-pane-move-project",
        cls: "prood-select",
        disabled: this.moving,
        attrs: { "data-task-pane-move-project": true },
      },
      el("option", { val: "", text: this.t("taskPane.selectProject") }),
      ...candidates.map((project) =>
        el("option", { val: project.id, text: project.name }),
      ),
    );
    const button = el("button", {
      type: "submit",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.saving || this.moving,
      attrs: { "data-task-pane-move-submit": true },
      text: this.moving ? this.t("taskPane.moving") : this.t("taskPane.move"),
    });
    const warning = el("div", { cls: "prood-move-warning", attrs: { role: "status", "data-move-warning": true },
      text: this.moveWarning() });
    const cancel = el("button", { type: "button", cls: "prood-btn-secondary prood-btn-compact",
      text: this.t("action.cancel"), on: { click: () => {
        select.value = "";
        warning.hidden = cancel.hidden = true;
        select.focus();
      } } });
    warning.hidden = cancel.hidden = true;
    select.addEventListener("change", () => {
      warning.hidden = cancel.hidden = !select.value;
      if (select.value) void this.refreshMemberships();
    });
    return el(
      "form",
      {
        cls: "prood-task-pane-row",
        attrs: { "data-task-pane-move-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            const target = select.value as ProjectId | "";
            if (!target || this.saving || this.deleted || !this.state) return;
            void this.handleMove(target, button);
          },
        },
      },
      fieldGroup(
        "prood-task-pane-move-project",
        this.t("taskPane.moveTo"),
        select,
      ),
      warning, cancel, button,
    );
  }

  private handleFailure(res: {
    code: string;
    messageKey: string;
    currentVersion?: number;
  }): void {
    if (res.code === "VERSION_CONFLICT") {
      const latestVersion =
        res.currentVersion ?? (this.state?.baseVersion ?? 0);
      this.conflictVersion = latestVersion;
      if (this.state) {
        this.state = applyTaskPaneConflictState(this.state, latestVersion);
      }
    } else {
      this.error = this.t(
        res.messageKey === "workLog.minimum"
          ? "workLog.minimum"
          : res.messageKey === "error.invalidMediaReference"
            ? "error.invalidMediaReference"
            : res.messageKey === "error.versionConflict"
              ? "taskPane.saveError"
              : ("error.generic" as MessageKey),
      );
    }
    this.renderBanners();
  }

  private setFieldsDisabled(disabled: boolean): void {
    if (this.fields) {
      for (const control of Object.values(this.fields)) {
        control.disabled = disabled;
      }
    }
    for (const selector of [
      "[data-task-pane-complete-toggle]",
      "[data-task-pane-clear-start]",
      "[data-task-pane-clear-due]",
      "[data-task-pane-discard]",
      "[data-task-pane-save]",
      "[data-task-pane-copy]",
      "[data-task-pane-delete]",
      "[data-task-pane-move-project]",
    ]) {
      const control = this.element.querySelector<
        HTMLButtonElement | HTMLSelectElement
      >(selector);
      if (control) control.disabled = disabled;
    }
    this.subtasksSection.setDisabled(disabled);
    this.descriptionSection?.syncReadOnly();
  }

  private confirmFieldLoss(tasks: number, values: number): Promise<boolean> {
    const cancel = el("button", { cls: "prood-btn-secondary", text: this.t("action.cancel") });
    const apply = el("button", { cls: "prood-btn-primary prood-btn-danger", text: this.t("cf.move"),
      attrs: { "data-cf-confirm-move": true } });
    const dialog = el("dialog", { cls: "prood-cf-dialog", attrs: { "aria-label": this.t("taskPane.move") } },
      el("div", { cls: "prood-cf-body" }, el("strong", { text: this.t("cf.loss") }),
        el("p", { text: this.t("cf.affected", { tasks, values }) }),
        el("div", { cls: "prood-cf-actions" }, cancel, apply)));
    this.element.append(dialog);
    return new Promise(resolve => {
      dialog.onkeydown = e => e.stopPropagation();
      cancel.onclick = () => dialog.close();
      apply.onclick = () => dialog.close("confirm");
      dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue === "confirm"); };
      dialog.showModal();
      cancel.focus();
    });
  }

  private async handleMove(
    targetProjectId: ProjectId,
    button: HTMLButtonElement,
  ): Promise<void> {
    if (
      !this.state ||
      this.saving ||
      this.deleted ||
      !this.canWrite ||
      this.subtasksSection.isBlockingMove()
    ) {
      return;
    }
    if (this.draftDirty) {
      const saved = await this.save();
      if (
        !saved ||
        this.destroyed ||
        !this.state ||
        this.draftDirty ||
        this.subtasksSection.isBlockingMove()
      ) {
        return;
      }
    }
    this.moving = true;
    this.saving = true;
    this.setFieldsDisabled(true);
    button.disabled = true;
    button.textContent = this.t("taskPane.moving");
    const expectedVersion = this.state.baseVersion;
    const move = (customFieldGuard: string) => moveTask(this.opts.taskId, {
      projectId: targetProjectId, expectedVersion, customFieldGuard,
    });
    let res = await move("check");
    while (!res.ok && res.status === 409 && res.messageKey === "cf.loss" &&
        typeof res.details?.confirmation === "string" && !this.destroyed) {
      const { confirmation, tasks, values } = res.details;
      const approved = await this.confirmFieldLoss(Number(tasks), Number(values));
      if (this.destroyed) return;
      if (!approved || !this.canWrite || this.deleted || this.state?.baseVersion !== expectedVersion) {
        this.moving = this.saving = false;
        this.setFieldsDisabled(!this.canWrite || this.deleted);
        button.disabled = !this.canWrite || this.deleted;
        button.textContent = this.t("taskPane.move");
        return;
      }
      res = await move(confirmation);
    }
    this.moving = false;
    this.saving = false;
    if (this.destroyed) return;
    const activeMoveButton =
      this.element.querySelector<HTMLButtonElement>(
        "[data-task-pane-move-submit]",
      ) ?? button;
    activeMoveButton.disabled = !this.canWrite || this.deleted;
    activeMoveButton.textContent = this.t("taskPane.move");
    if (!res.ok) {
      this.setFieldsDisabled(!this.canWrite || this.deleted);
      this.handleFailure(res);
      return;
    }
    if (this.deleted) {
      this.disableForm();
      return;
    }
    this.syncSeq += 1;
    this.recordObservedTask(res.data.task);
    const effectiveTask = this.newestKnownTask(res.data.task);
    this.notice = this.t("taskPane.moved");
    this.opts.onTaskSaved(effectiveTask, true);
    if (this.destroyed) return;
    const bound = this.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.error = this.t("error.notFound");
      this.renderError();
      return;
    }
    this.state = initialTaskPaneState(effectiveTask);
    this.draftDirty = false;
    this.remoteUpdate = false;
    this.renderForm();
    if (bound.changed) {
      void this.subtasksSection.load();
    }
  }

  private addWork(details = false) {
    if (!this.state || this.saving || this.deleted || !this.canWrite || this.logDialog?.open) return;
    if (this.draftDirty) {
      this.error = this.t("workLog.saveFirst");
      this.renderBanners();
      return;
    }
    const today = this.opts.today?.() ?? new Date().toISOString().slice(0,10);
    if (details) {
      const version = this.state.baseVersion;
      this.logDialog = showWorkLog(this.opts.taskId,version,today,this.t,async entry => {
        if (this.draftDirty || this.state?.baseVersion !== version) return "planning.conflict";
        if (await this.save(undefined,entry)) return null;
        return this.conflictVersion != null ? "planning.conflict" : "workLog.invalid";
      });
      return;
    }
    const date = el("input",{cls:"prood-input",type:"date",val:today,attrs:{max:today,required:true,"data-work-date":true}});
    const hours = el("input",{cls:"prood-input",type:"number",attrs:{min:.01,max:24,step:.01,required:true,"data-work-hours":true}});
    const submit = el("button",{type:"submit",cls:"prood-btn-primary",text:this.t("taskPane.save"),attrs:{"data-work-submit":true}});
    const cancel = el("button",{type:"button",cls:"prood-btn-secondary",text:this.t("action.cancel")});
    const status = el("small",{attrs:{role:"status"},text:this.t("workLog.self")});
    const form = el("form",{cls:"work-entry"},el("strong",{text:this.t("workLog.add")}),status,
      el("label",{},this.t("wf.workDay"),date),el("label",{},this.t("wf.hours"),hours),el("footer",{},cancel,submit));
    const dialog = this.logDialog = el("dialog",{cls:"shift-dialog work-dialog",attrs:{"aria-label":this.t("workLog.add")}},form);
    dialog.onkeydown = e => e.stopPropagation();
    dialog.oncancel = e => { if (this.saving) e.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    cancel.onclick = () => dialog.close();
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16).padStart(8,"0")).join("");
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled || this.draftDirty || this.destroyed) return;
      submit.disabled = cancel.disabled = hours.disabled = date.disabled = true;
      if (await this.save(undefined,{id,date:date.value,hours:hours.valueAsNumber})) {
        dialog.close();
        this.element.querySelector<HTMLButtonElement>("[data-work-add]")?.focus({preventScroll:true});
      } else {
        cancel.disabled = false;
        submit.disabled = hours.disabled = date.disabled = this.conflictVersion != null;
        status.textContent = this.t(this.conflictVersion != null ? "planning.conflict" : "workLog.invalid");
      }
    };
    document.body.append(dialog);
    dialog.showModal();
    hours.focus();
  }

  private async save(complete?: boolean,workLog?: UpdateTaskRequest["workLog"]): Promise<boolean> {
    if (!this.state || !this.fields || this.saving || this.deleted) return false;
    if (!this.canWrite) return false;
    const completedAt = complete === undefined ? this.fields.completedAt.value.trim()
      : complete ? new Date().toISOString() : "";
    let statusId = (this.fields.status.value || null) as StatusId | null;
    if (complete === false && this.project.statuses.some(s => s.id === statusId && s.category === "done")) {
      statusId = [...this.project.statuses].sort((a, b) => a.position - b.position)
        .find(s => s.category !== "done")?.id ?? null;
    }
    if (completedAt !== "" && !isValidIsoTimestamp(completedAt)) {
      this.error = this.t("taskPane.invalidCompletedAt");
      this.renderBanners();
      return false;
    }
    if (!this.fields.estimate.reportValidity() || !this.fields.actual.reportValidity()) return false;
    const actual = this.fields.actual.value === "" ? null : this.fields.actual.valueAsNumber;
    const estimate = this.fields.estimate.value === "" ? null : this.fields.estimate.valueAsNumber;
    const rawProgress = Number(this.fields.progress.value);
    if (!isValidTaskProgress(rawProgress)) {
      this.error = this.t("taskPane.invalidProgress");
      this.renderBanners();
      return false;
    }
    const nextTaskKind: TaskKind = isTaskKind(this.fields.kind.value)
      ? this.fields.kind.value
      : "task";
    this.saving = true;
    this.error = "";
    this.notice = "";
    const saveEditSeq = this.editSeq;
    const saveButton = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-save]",
    );
    if (saveButton) {
      saveButton.disabled = true;
      saveButton.textContent = this.t("taskPane.saving");
    }
    const startVal = this.fields.start.value || null;
    const dueVal = this.fields.due.value || null;
    if (startVal && dueVal && startVal > dueVal) {
      this.saving = false;
      if (saveButton) {
        saveButton.disabled = false;
        saveButton.textContent = this.t("taskPane.save");
      }
      this.error = this.t("error.invalidDateRange");
      this.renderBanners();
      return false;
    }
    const nextAssigneeId = (this.fields.assignee.value || null) as UserId | null;
    const nextSectionId = (this.fields.section.value || null) as SectionId | null;
    const nextCycleId = (this.fields.cycle.value || null) as CycleId | null;
    // Keep the draft and inputs intact until the server accepts the change.
    const before = this.state.task;
    const submittedStatus = this.fields.status.value;
    const submittedTimestamp = this.fields.completedAt.value;
    const patch = workLog ? {workLog, expectedVersion:this.state.baseVersion} : complete !== undefined && !this.draftDirty ? {
      completedAt: completedAt || null,
      ...(statusId !== before.statusId && { statusId }),
      expectedVersion: this.state.baseVersion,
    } : {
      title: this.fields.title.value,
      description: this.fields.description.value,
      ...(nextSectionId !== this.state.task.sectionId
        ? { sectionId: nextSectionId }
        : {}),
      ...(nextCycleId !== this.state.task.cycleId
        ? { cycleId: nextCycleId }
        : {}),
      statusId,
      ...(nextAssigneeId !== this.state.task.assigneeId
        ? { assigneeId: nextAssigneeId }
        : {}),
      ...(actual !== (this.state.task.actualHours ?? null) ? { actualHours: actual } : {}),
      ...(estimate !== (this.state.task.estimateHours ?? null) ? { estimateHours: estimate } : {}),
      startOn: startVal,
      dueOn: dueVal,
      ...(nextTaskKind !== this.state.task.taskKind
        ? { taskKind: nextTaskKind }
        : {}),
      ...(rawProgress !== this.state.task.progress
        ? { progress: rawProgress }
        : {}),
      completedAt: completedAt || null,
      expectedVersion: this.state.baseVersion,
    };
    this.syncCompletion?.();
    const submit = () => updateTask(this.opts.taskId, patch);
    const res = complete !== undefined && this.opts.feedback
      ? await this.opts.feedback.run(before, submit, {
          pane: true, withEdits: this.draftDirty,
          retry: () => this.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")?.click(),
        })
      : await submit();
    this.saving = false;
    this.syncCompletion?.();
    if (this.destroyed) return false;
    const activeSaveButton = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-save]",
    );
    if (!res.ok) {
      if (activeSaveButton) {
        activeSaveButton.disabled =
          !this.canWrite || this.deleted || this.moving;
        activeSaveButton.textContent = this.t("taskPane.save");
      }
      this.handleFailure(res);
      return false;
    }
    if (this.deleted) {
      this.disableForm();
      return true;
    }
    const prevProjectId = this.state.task.effectiveProjectId;
    const hasPostSubmitEdits = this.editSeq !== saveEditSeq;
    this.syncSeq += 1;
    this.recordObservedTask(res.data.task);
    const newerRemote =
      this.latestObservedTask &&
      isNewerTaskSnapshot(this.latestObservedTask, res.data.task)
        ? this.latestObservedTask
        : null;
    const effectiveTask = newerRemote ?? res.data.task;
    this.state = {
      ...initialTaskPaneState(hasPostSubmitEdits ? res.data.task : effectiveTask),
      isDirty: hasPostSubmitEdits,
      remoteUpdate: hasPostSubmitEdits && newerRemote !== null,
    };
    this.draftDirty = hasPostSubmitEdits;
    this.remoteUpdate = hasPostSubmitEdits && newerRemote !== null;
    this.conflictVersion = null;
    this.notice = res.data.nextRecurringTask
      ? this.t("taskPane.recurrence.nextSpawned", {
          title: res.data.nextRecurringTask.title,
        })
      : this.t("taskPane.saved");
    this.opts.onTaskSaved(
      effectiveTask,
      effectiveTask.effectiveProjectId !== prevProjectId,
    );
    if (res.data.nextRecurringTask) {
      void this.recurrenceSection.load();
      this.opts.onNextRecurringTaskCreated?.(res.data.nextRecurringTask);
    }
    if (this.destroyed) return true;
    if (hasPostSubmitEdits) {
      if (complete !== undefined && this.fields) {
        if (this.fields.completedAt.value === submittedTimestamp) this.fields.completedAt.value = effectiveTask.completedAt ?? "";
        if (this.fields.status.value === submittedStatus) this.fields.status.value = effectiveTask.statusId ?? "";
        this.syncCompletion?.();
      }
      if (activeSaveButton) {
        activeSaveButton.disabled =
          !this.canWrite || this.deleted || this.moving;
        activeSaveButton.textContent = this.t("taskPane.save");
      }
      const versionBadge = this.element.querySelector(
        "[data-task-pane-version]",
      );
      if (versionBadge) {
        versionBadge.textContent = this.t("taskPane.version", {
          version: this.state.baseVersion,
        });
      }
      this.renderBanners();
      return true;
    }
    const bound = this.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.error = this.t("error.notFound");
      this.renderError();
      return true;
    }
    this.renderForm();
    if (complete !== undefined && document.activeElement === document.body) {
      this.element.querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")?.focus({ preventScroll: true });
    }
    if (bound.changed) {
      void this.subtasksSection.load();
    }
    void this.followersSection.load();
    return true;
  }

  private async reloadLatest(): Promise<void> {
    if (this.destroyed || this.deleted || this.reloading) return;
    this.reloading = true;
    const reloadEditSeq = this.editSeq;
    const membershipSeq = ++this.membershipSeq;
    const res = await getTask(this.opts.taskId);
    this.reloading = false;
    if (this.destroyed || this.deleted) return;
    if (!res.ok) {
      if (res.code === "NOT_FOUND") {
        this.deleted = true;
        this.disableForm();
        return;
      }
      this.error = this.t("taskPane.loadError");
      this.renderBanners();
      return;
    }
    if (this.state && res.data.task.version < this.state.baseVersion) {
      return;
    }
    this.syncSeq += 1;
    this.recordObservedTask(res.data.task);
    const effectiveTask = this.newestKnownTask(res.data.task);
    if (membershipSeq === this.membershipSeq) this.memberships = res.data.memberships ?? [];
    const prevProjectId = this.state?.task.effectiveProjectId ?? null;
    const moved =
      prevProjectId !== null &&
      effectiveTask.effectiveProjectId !== prevProjectId;
    if (this.editSeq !== reloadEditSeq) {
      this.opts.onTaskSaved(effectiveTask, moved);
      if (!this.destroyed && !this.remoteUpdate) {
        this.remoteUpdate = true;
        this.renderBanners();
      }
      return;
    }
    const bound = this.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.error = this.t("error.notFound");
      this.renderError();
      return;
    }
    this.state = initialTaskPaneState(effectiveTask);
    this.draftDirty = false;
    this.remoteUpdate = false;
    this.conflictVersion = null;
    this.error = "";
    this.notice = "";
    this.opts.onTaskSaved(effectiveTask, moved);
    if (!this.destroyed) {
      this.customFieldsSection.reconcileFromTask();
      this.renderForm();
      void this.subtasksSection.load();
      void this.followersSection.load();
      void this.reactionsStore.load();
    }
  }

  private handleCopy(): void {
    if (this.saving || this.deleted) return;
    void copyTask(this.opts.taskId).then((res) => {
      if (this.destroyed) return;
      if (!res.ok) {
        this.error = this.t("error.generic");
        this.renderBanners();
        return;
      }
      this.notice = this.t("taskPane.copied");
      this.opts.onCopyCreated(res.data.task);
      this.renderBanners();
    });
  }

  private handleDelete(button: HTMLButtonElement): void {
    if (this.saving || this.deleted) return;
    if (!this.deleteArmed) {
      this.deleteArmed = true;
      button.textContent = this.t("taskPane.deleteConfirm");
      button.setAttribute("data-task-pane-delete-confirm", "");
      return;
    }
    button.disabled = true;
    void deleteTask(this.opts.taskId).then((res) => {
      if (this.destroyed) return;
      if (!res.ok) {
        const activeDeleteButton =
          this.element.querySelector<HTMLButtonElement>(
            "[data-task-pane-delete]",
          ) ?? button;
        activeDeleteButton.disabled =
          !this.canWrite || this.deleted || this.moving;
        this.error = this.t("taskPane.deleteError");
        this.renderBanners();
        return;
      }
      this.deleted = true;
      this.notice = this.t("taskPane.deletedNotice");
      this.disableForm();
      this.opts.onTaskDeleted(this.opts.taskId);
    });
  }

  private disableForm(): void {
    this.closeMoreMenu();
    this.dueChangeSection.clearPoll();
    for (const control of this.element.querySelectorAll<
      | HTMLInputElement
      | HTMLTextAreaElement
      | HTMLSelectElement
      | HTMLButtonElement
    >("input, textarea, select, button")) {
      if (control.hasAttribute("data-task-pane-close")) continue;
      if (control.hasAttribute("data-task-pane-reload-latest")) continue;
      if (control.hasAttribute("data-task-pane-expand")) continue;
      control.disabled = true;
    }
    this.syncDirtyBar();
    this.descriptionSection?.syncReadOnly();
    this.taskReactionsBar?.render();
    this.commentsSection.clearActionPanels();
    this.commentsSection.renderActionsHost();
    this.commentsSection.setReadonly(true);
    this.renderBanners();
  }
}
