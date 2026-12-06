import type {
  AttachmentDto,
  DueChangeRequestDto,
  ProjectDto,
  RealtimeChangeEventDto,
  TaskApprovalDto,
  TaskDependencyDto,
  TaskDependencyType,
  TaskDto,
} from "@prood/contracts";
import {
  isValidIsoTimestamp,
  type ProjectId,
  type StatusId,
  type TaskApprovalId,
  type TaskCommentId,
  type TaskDependencyId,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";
import { createTask, listProjectTasks } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import {
  cancelTaskApproval,
  copyTask,
  createDueChangeRequest,
  createTaskDependency,
  decideTaskApproval,
  deleteAttachment,
  deleteTask,
  deleteTaskComment,
  deleteTaskDependency,
  getTask,
  listDueChangeRequests,
  listTaskApprovals,
  listTaskAttachments,
  listTaskDependencies,
  loadProjectMembersCached,
  moveTask,
  requestTaskApproval,
  updateTask,
  updateTaskComment,
  uploadAttachment,
  withdrawDueChangeRequest,
} from "./task-api.js";
import { getTheme } from "./theme.js";

interface TaskTimelineHandle {
  readonly element: HTMLElement;
  refresh(): void;
  setReadonly(readonly: boolean): void;
  setTheme(theme: "light" | "dark"): void;
  setLocale(locale: "en" | "ja"): void;
  setAuthContext(next: {
    currentUserId?: UserId | null;
    isWorkspaceAdmin?: boolean;
    readonly?: boolean;
  }): void;
  hasDraft(): boolean;
  destroy(): void;
}

async function loadTaskTimelineFeature() {
  return import("@prood/feature-task-timeline/browser");
}

/** Pure draft/version state used by the SSE and conflict unit tests. */
export interface TaskPaneState {
  task: TaskDto;
  baseVersion: number;
  isDirty: boolean;
  remoteUpdate: boolean;
  deleted: boolean;
  conflictCurrentVersion: number | null;
}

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

function idempotencyKey(): string | undefined {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : undefined;
}

function isNewerTaskSnapshot(candidate: TaskDto, current: TaskDto): boolean {
  return (
    candidate.version > current.version ||
    (candidate.version === current.version &&
      candidate.updatedAt > current.updatedAt)
  );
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
    event.eventType !== "task.moved"
  ) {
    return state;
  }
  if (state.isDirty) {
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

export interface TaskPaneOptions {
  taskId: TaskPublicId;
  project: ProjectDto;
  projects: ProjectDto[];
  getProjects?: () => ProjectDto[];
  getTasks?: () => readonly TaskDto[];
  i18n: I18nInstance;
  canWrite: boolean;
  currentUserId?: UserId | null;
  isWorkspaceAdmin?: boolean;
  onClose: () => void;
  onTaskSaved: (task: TaskDto, moved?: boolean) => void;
  onTaskDeleted: (taskId: TaskPublicId) => void;
  onOpenTask: (taskId: TaskPublicId) => void;
  onCopyCreated: (task: TaskDto) => void;
  onSubtaskCreated: (task: TaskDto) => void;
}

interface PaneFields {
  title: HTMLInputElement;
  description: HTMLTextAreaElement;
  status: HTMLSelectElement;
  assignee: HTMLSelectElement;
  start: HTMLInputElement;
  due: HTMLInputElement;
  completedAt: HTMLInputElement;
}

export class TaskPaneController {
  readonly element: HTMLElement;
  private readonly opts: TaskPaneOptions;
  private readonly t: (key: MessageKey, params?: Record<string, string | number>) => string;
  private project: ProjectDto;
  private canWrite: boolean;
  private state: TaskPaneState | null = null;
  private latestObservedTask: TaskDto | null = null;
  private pendingRealtimeEvents: RealtimeChangeEventDto[] = [];
  private pendingSyncAfterLoad = false;
  private draftDirty = false;
  private editSeq = 0;
  private syncSeq = 0;
  private remoteUpdate = false;
  private deleted = false;
  private conflictVersion: number | null = null;
  private fields: PaneFields | null = null;
  private notice = "";
  private error = "";
  private saving = false;
  private moving = false;
  private reloading = false;
  private subtasks: TaskDto[] = [];
  private subtasksLoaded = false;
  private subtasksSeq = 0;
  private subtaskTitleDraft = "";
  private creatingSubtask = false;
  private attachments: AttachmentDto[] = [];
  private attachmentsLoaded = false;
  private attachmentsSeq = 0;
  private uploadingAttachment = false;
  private attachmentNotice = "";
  private attachmentError = "";
  private depBlockers: TaskDependencyDto[] = [];
  private depBlocking: TaskDependencyDto[] = [];
  private depsLoaded = false;
  private depsSeq = 0;
  private depError = "";
  private addingDep = false;
  private commentError = "";
  private commentNotice = "";
  private editingCommentId: TaskCommentId | null = null;
  private editingCommentVersion: number | null = null;
  private editingCommentOriginalBody = "";
  private commentEditDraft = "";
  private deletingCommentId: TaskCommentId | null = null;
  private deletingCommentVersion: number | null = null;
  private commentBusyId: TaskCommentId | null = null;
  private taskTimeline: TaskTimelineHandle | null = null;
  private taskTimelineLoading = false;
  private taskTimelineLoadError = "";
  private taskTimelineDraftPresent = false;
  private themeObserver: MutationObserver | null = null;
  private approvals: TaskApprovalDto[] = [];
  private approvalsLoaded = false;
  private approvalsSeq = 0;
  private approvalError = "";
  private approvalNotice = "";
  private approvalApproverDraft = "";
  private approvalNoteDraft = "";
  private approvalDecisionNotes = new Map<TaskApprovalId, string>();
  private approvalRequesting = false;
  private approvalBusyId: TaskApprovalId | null = null;
  private dueChangeRequests: DueChangeRequestDto[] = [];
  private dueChangeLoaded = false;
  private dueChangeSeq = 0;
  private dueChangeFormOpen = false;
  private dueChangeDateDraft = "";
  private dueChangeSubmitting = false;
  private dueChangeWithdrawingId: string | null = null;
  private dueChangeError = "";
  private dueChangePollTimer: ReturnType<typeof setTimeout> | null = null;
  private dueChangeSyncedAppliedOpId: string | null = null;
  private deleteArmed = false;
  private destroyed = false;

  constructor(options: TaskPaneOptions) {
    this.opts = options;
    this.project = options.project;
    this.canWrite = options.canWrite;
    this.t = options.i18n.t.bind(options.i18n);
    this.element = el("aside", {
      cls: "prood-task-pane",
      attrs: {
        "data-task-pane": true,
        "aria-label": this.t("taskPane.label"),
      },
    });
    this.renderLoading();
    void this.load();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearDueChangePoll();
    this.pendingRealtimeEvents = [];
    this.pendingSyncAfterLoad = false;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.taskTimeline?.destroy();
    this.taskTimeline = null;
    this.element.remove();
  }

  hasUnsavedChanges(): boolean {
    const hasCommentEdit =
      this.editingCommentId !== null &&
      this.commentEditDraft !== this.editingCommentOriginalBody;
    const hasDecisionNote = Array.from(
      this.approvalDecisionNotes.values(),
    ).some((note) => note.trim() !== "");
    return (
      this.draftDirty ||
      this.subtaskTitleDraft.trim() !== "" ||
      this.creatingSubtask ||
      this.taskTimelineDraftPresent ||
      (this.taskTimeline?.hasDraft() ?? false) ||
      hasCommentEdit ||
      this.approvalNoteDraft.trim() !== "" ||
      this.approvalApproverDraft !== "" ||
      hasDecisionNote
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

  /** Reconciles an open pane from a fresh server fetch (e.g. after SSE resync). */
  async syncFromServer(): Promise<void> {
    if (this.destroyed || this.deleted) return;
    if (!this.state) {
      this.pendingSyncAfterLoad = true;
      return;
    }
    const seq = ++this.syncSeq;
    const res = await getTask(this.opts.taskId);
    if (this.destroyed || !this.state || seq !== this.syncSeq) return;
    if (!res.ok) {
      if (res.code === "NOT_FOUND") {
        this.deleted = true;
        this.disableForm();
      }
      return;
    }
    const subtasksTriggered = this.applyReconciledTask(res.data.task);
    if (!subtasksTriggered && !this.destroyed && !this.deleted) {
      void this.loadSubtasks();
    }
    if (!this.destroyed && !this.deleted) {
      void this.loadDependencies();
      void this.loadApprovals();
      void this.loadDueChangeRequests();
      this.refreshTimeline();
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
      this.applySubtasksFromList(projectTasks);
    }
  }

  private applySubtasksFromList(tasks: readonly TaskDto[]): void {
    this.subtasksSeq += 1;
    this.subtasksLoaded = true;
    this.subtasks = tasks
      .filter((item) => item.parentTaskId === this.opts.taskId)
      .sort((a, b) =>
        a.sortOrder === b.sortOrder
          ? a.id < b.id
            ? -1
            : 1
          : a.sortOrder < b.sortOrder
            ? -1
            : 1,
      );
    this.renderSubtasks();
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
      latest.sortOrder === this.state.task.sortOrder &&
      latest.statusId === this.state.task.statusId &&
      latest.assigneeId === this.state.task.assigneeId &&
      latest.updatedAt === this.state.task.updatedAt;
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
    this.renderForm();
    if (bound.changed) {
      void this.loadSubtasks();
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

  private rebindProject(effectiveProjectId: ProjectId): { ok: boolean; changed: boolean } {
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
    this.canWrite = target.myRole !== "viewer";
    this.taskTimeline?.setAuthContext({
      readonly: !this.canWrite || this.deleted,
    });
    if (changed) {
      this.subtasksSeq += 1;
      this.subtasks = [];
      this.subtasksLoaded = false;
    }
    return { ok: true, changed };
  }

  /** Called by the shell for every workspace SSE change event. */
  handleRealtimeEvent(event: RealtimeChangeEventDto): void {
    if (this.destroyed) return;
    if (!this.state) {
      if (event.eventType.startsWith("task.")) {
        this.pendingRealtimeEvents.push(event);
      }
      return;
    }
    const collaborationTaskId = event.taskId ?? event.task?.id;
    if (collaborationTaskId === this.opts.taskId) {
      if (event.eventType.startsWith("task.approval.")) {
        void this.loadApprovals();
        void this.loadDueChangeRequests();
      }
      if (event.eventType === "task.updated") {
        void this.loadDueChangeRequests();
      }
      if (
        event.eventType === "task.updated" ||
        event.eventType === "task.started" ||
        event.eventType === "task.moved" ||
        event.eventType === "task.created" ||
        event.eventType.startsWith("task.comment.") ||
        event.eventType.startsWith("task.approval.")
      ) {
        this.refreshTimeline();
      }
    }
    if (
      event.eventType === "task.dependency.created" ||
      event.eventType === "task.dependency.deleted"
    ) {
      void this.loadDependencies();
      return;
    }
    const eventTaskId = event.taskId ?? event.task?.id;
    const hasDeps =
      this.depBlockers.length > 0 || this.depBlocking.length > 0;
    if (
      eventTaskId !== undefined &&
      eventTaskId !== this.opts.taskId &&
      hasDeps &&
      (event.eventType === "task.deleted" ||
        event.eventType === "task.removed" ||
        event.eventType === "task.moved" ||
        this.depBlockers.some(
          (dep) =>
            dep.blockerTaskId === eventTaskId ||
            dep.blockedTaskId === eventTaskId,
        ) ||
        this.depBlocking.some(
          (dep) =>
            dep.blockerTaskId === eventTaskId ||
            dep.blockedTaskId === eventTaskId,
        ))
    ) {
      void this.loadDependencies();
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
          this.subtasks.some((subtask) => subtask.id === eventTaskId)))
    ) {
      void this.loadSubtasks();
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
      this.renderForm();
      if (bound.changed) {
        void this.loadSubtasks();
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
      this.error = res.code === "NOT_FOUND" ? this.t("error.notFound") : this.t("taskPane.loadError");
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
    this.state = initialTaskPaneState(res.data.task);
    this.renderForm();
    void this.loadSubtasks();
    void this.loadAttachments();
    void this.loadDependencies();
    void this.loadApprovals();
    void this.loadDueChangeRequests();
    void this.mountTimeline();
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

  private async loadSubtasks(): Promise<void> {
    if (!this.state) return;
    const seq = ++this.subtasksSeq;
    const projectId = this.project.id;
    const res = await listProjectTasks(projectId);
    if (
      this.destroyed ||
      !this.state ||
      seq !== this.subtasksSeq ||
      this.project.id !== projectId
    ) {
      return;
    }
    this.applySubtasksFromList(res.ok ? res.data.tasks : []);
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
          text: `${member.displayName} (${member.email})`,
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
      el("p", { cls: "prood-count", text: this.t("auth.loading") }),
    );
  }

  private renderError(): void {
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

  private closeButton(): HTMLButtonElement {
    return el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-task-pane-close": true,
        "aria-label": this.t("taskPane.close"),
      },
      text: "✕",
      on: { click: () => this.opts.onClose() },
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
        ...(attr === "remote" ? { "data-task-pane-remote-update": "true" } : {}),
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
        this.banner(
          "remote",
          this.t("taskPane.remoteUpdate"),
          true,
        ),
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

  private markDirty(): void {
    this.editSeq += 1;
    if (!this.draftDirty) {
      this.draftDirty = true;
    }
  }

  private renderForm(): void {
    const task = this.state?.task;
    if (!task) return;
    this.deleteArmed = false;
    const readOnly = !this.canWrite || this.deleted;
    const fieldsLocked = readOnly || this.moving;
    const title = el("input", {
      id: "prood-task-pane-title",
      cls: "prood-input",
      type: "text",
      val: task.title,
      disabled: fieldsLocked,
      attrs: { "data-task-pane-title": true },
    });
    const description = el("textarea", {
      id: "prood-task-pane-description",
      cls: "prood-input",
      val: task.description,
      disabled: fieldsLocked,
      attrs: { "data-task-pane-description": true, rows: 4 },
    });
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
    const completedAt = el("input", {
      id: "prood-task-pane-completed-at",
      cls: "prood-input",
      type: "text",
      val: task.completedAt ?? "",
      placeholder: this.t("taskPane.completedAtPlaceholder"),
      disabled: fieldsLocked,
      attrs: { "data-task-pane-completed-at": true },
    });

    this.fields = { title, description, status, assignee, start, due, completedAt };
    for (const control of [
      title,
      description,
      status,
      assignee,
      start,
      due,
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
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-complete-toggle": true },
      text: isEffectivelyComplete()
        ? this.t("taskPane.markIncomplete")
        : this.t("taskPane.markComplete"),
      on: {
        click: () => {
          if (this.moving || this.deleted || !this.canWrite) return;
          if (isEffectivelyComplete()) {
            completedAt.value = "";
            if (isDoneStatus(status.value)) {
              const nonDone = [...this.project.statuses]
                .sort((a, b) => a.position - b.position)
                .find((st) => st.category !== "done");
              status.value = nonDone ? nonDone.id : "";
            }
          } else {
            completedAt.value = new Date().toISOString();
          }
          completeToggle.textContent = isEffectivelyComplete()
            ? this.t("taskPane.markIncomplete")
            : this.t("taskPane.markComplete");
          this.markDirty();
        },
      },
    });
    const syncCompleteLabel = () => {
      completeToggle.textContent = isEffectivelyComplete()
        ? this.t("taskPane.markIncomplete")
        : this.t("taskPane.markComplete");
    };
    status.addEventListener("change", syncCompleteLabel);
    completedAt.addEventListener("input", syncCompleteLabel);
    completedAt.addEventListener("change", syncCompleteLabel);

    const saveButton = this.canWrite
      ? el("button", {
          type: "button",
          cls: "prood-btn-primary",
          disabled: fieldsLocked || this.saving,
          attrs: { "data-task-pane-save": true },
          text:
            this.saving && !this.moving
              ? this.t("taskPane.saving")
              : this.t("taskPane.save"),
          on: { click: () => void this.save() },
        })
      : null;

    const header = el(
      "div",
      { cls: "prood-task-pane-head" },
      el(
        "div",
        { cls: "prood-task-pane-ids" },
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
        el(
          "span",
          { cls: "prood-id-cell" },
          el("code", {
            id: "prood-task-pane-public-id",
            cls: "prood-mono",
            attrs: { "data-task-pane-public-id": task.id },
            text: task.id,
          }),
          createCopyControl({
            targetId: "prood-task-pane-public-id",
            buttonText: this.t("action.copyId"),
            screenReaderSuffix: task.id,
            copyKind: "id",
          }),
        ),
        this.versionEl(),
      ),
      this.closeButton(),
    );

    const subtaskList = el("div", {
      cls: "prood-task-pane-subtasks",
      attrs: { "data-task-pane-subtasks": true },
    });
    const subtaskForm =
      this.canWrite && !this.deleted
        ? this.renderSubtaskForm()
        : null;

    const attachmentList = el("div", {
      cls: "prood-task-pane-attachments",
      attrs: { "data-task-pane-attachments": true },
    });
    const attachmentUpload = el("div", {
      attrs: { "data-task-pane-attachment-upload": true },
    });

    const moveForm =
      this.canWrite && !this.deleted ? this.renderMoveForm() : null;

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
      timelineSection = el(
        "div",
        {
          cls: "prood-task-pane-timeline-section",
          attrs: { "data-task-pane-timeline-section": true },
        },
        el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.timeline") }),
        el(
          "div",
          { attrs: { "data-task-pane-comments": true } },
          el("div", { attrs: { "data-task-pane-comment-actions-host": true } }),
          el("div", { attrs: { "data-task-pane-timeline-slot": true } }),
        ),
      );
      inner = el(
        "div",
        { cls: "prood-task-pane-inner" },
        formBody,
        timelineSection,
      );
      this.element.replaceChildren(inner);
    }

    const formNodes: Array<Node | null> = [
      header,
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
      fieldGroup("prood-task-pane-title", this.t("taskPane.title"), title),
      fieldGroup(
        "prood-task-pane-description",
        this.t("taskPane.description"),
        description,
      ),
      el(
        "div",
        { cls: "prood-task-pane-grid" },
        fieldGroup("prood-task-pane-status", this.t("taskPane.status"), status),
        fieldGroup(
          "prood-task-pane-assignee",
          this.t("taskPane.assignee"),
          assignee,
        ),
      ),
      el(
        "div",
        { cls: "prood-task-pane-grid" },
        fieldGroup("prood-task-pane-start", this.t("taskPane.startOn"), start),
        fieldGroup("prood-task-pane-due", this.t("taskPane.dueOn"), due),
      ),
      fieldGroup(
        "prood-task-pane-completed-at",
        this.t("taskPane.completedAt"),
        completedAt,
        "prood-field",
        el("div", { cls: "prood-task-pane-row" }, completeToggle),
      ),
      el(
        "div",
        { cls: "prood-task-pane-row" },
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: fieldsLocked,
          attrs: { "data-task-pane-clear-start": true },
          text: this.t("taskPane.clearStart"),
          on: {
            click: () => {
              if (this.moving || this.deleted || !this.canWrite) return;
              start.value = "";
              this.markDirty();
            },
          },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: fieldsLocked,
          attrs: { "data-task-pane-clear-due": true },
          text: this.t("taskPane.clearDue"),
          on: {
            click: () => {
              if (this.moving || this.deleted || !this.canWrite) return;
              due.value = "";
              this.markDirty();
            },
          },
        }),
        saveButton,
      ),
      el("div", { cls: "prood-task-pane-row" }, copyButton, deleteButton),
      moveForm,
      el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.dependencies") }),
      el("div", { attrs: { "data-task-pane-deps": true } }),
      el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.subtasks") }),
      subtaskList,
      subtaskForm,
      el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.attachments") }),
      attachmentList,
      attachmentUpload,
      el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.approvals") }),
      el("div", { attrs: { "data-task-pane-approvals": true } }),
      el("section", {
        cls: "prood-due-change-region",
        attrs: {
          role: "region",
          "aria-label": this.t("taskPane.dueChange.region"),
          "data-task-pane-due-change": true,
        },
      }),
    ];
    formBody.replaceChildren(
      ...formNodes.filter((node): node is Node => node !== null),
    );
    this.renderBanners();
    this.renderDependencies();
    this.renderSubtasks();
    this.renderAttachments();
    this.renderAttachmentUploadSlot();
    this.renderApprovals();
    this.renderDueChangeRequests();
    this.renderCommentActionsHost();
    this.attachTimelineSlot();
    void this.populateAssignees();
  }

  private async loadDependencies(): Promise<void> {
    if (this.destroyed || this.deleted) return;
    const seq = ++this.depsSeq;
    const res = await listTaskDependencies(this.opts.taskId);
    if (this.destroyed || seq !== this.depsSeq) return;
    if (!res.ok) {
      this.depsLoaded = true;
      this.renderDependencies();
      return;
    }
    this.depsLoaded = true;
    this.depBlockers = res.data.blockers;
    this.depBlocking = res.data.blocking;
    this.renderDependencies();
  }

  private renderDependencies(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-deps]");
    if (!host) return;
    const nodes: Array<Node | null> = [];
    if (this.depError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-dep-error": true },
          text: this.depError,
        }),
      );
    }
    const renderDepList = (
      label: string,
      items: readonly TaskDependencyDto[],
      kind: "blocker" | "blocked",
    ) => {
      if (items.length === 0) return;
      nodes.push(el("p", { cls: "prood-count", text: label }));
      const list = el("ul", { cls: "prood-dep-list" });
      for (const dep of items) {
        const otherId = kind === "blocker" ? dep.blockerTaskId : dep.blockedTaskId;
        const otherKey =
          kind === "blocker" ? dep.blockerIssueKey : dep.blockedIssueKey;
        const otherTitle =
          kind === "blocker" ? dep.blockerTitle : dep.blockedTitle;
        const text = otherKey
          ? `${otherKey} ${otherTitle ?? otherId}`
          : (otherTitle ?? otherId);
        const li = el(
          "li",
          { cls: "prood-dep-item", attrs: { "data-task-pane-dep-id": dep.id } },
          el("button", {
            type: "button",
            cls: "prood-link-btn",
            text,
            on: { click: () => this.opts.onOpenTask(otherId) },
          }),
          this.canWrite && !this.deleted
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-task-pane-dep-remove": dep.id,
                  "aria-label": this.t("taskPane.removeDependency"),
                },
                text: "×",
                on: {
                  click: () => void this.handleRemoveDependency(dep.id),
                },
              })
            : null,
        );
        list.append(li);
      }
      nodes.push(list);
    };

    if (this.depsLoaded && this.depBlockers.length === 0 && this.depBlocking.length === 0) {
      nodes.push(el("p", { cls: "prood-count", text: this.t("taskPane.noDependencies") }));
    } else {
      renderDepList(this.t("taskPane.blockedBy"), this.depBlockers, "blocker");
      renderDepList(this.t("taskPane.blocks"), this.depBlocking, "blocked");
    }

    if (this.canWrite && !this.deleted) {
      const candidates = (this.opts.getTasks?.() ?? []).filter(
        (candidate) => candidate.id !== this.opts.taskId,
      );
      if (candidates.length > 0) {
        const typeSelect = el(
          "select",
          {
            cls: "prood-select",
            attrs: { "data-task-pane-dep-type": true },
          },
          el("option", { val: "blocked_by", text: this.t("taskPane.blockedBy") }),
          el("option", { val: "blocks", text: this.t("taskPane.blocks") }),
        );
        const targetSelect = el(
          "select",
          {
            cls: "prood-select",
            attrs: {
              "data-task-pane-dep-target": true,
              "aria-label": this.t("taskPane.dependencyTarget"),
            },
          },
          ...candidates.map((candidate) =>
            el("option", {
              val: candidate.id,
              text: candidate.issueKey
                ? `${candidate.issueKey} ${candidate.title}`
                : candidate.title,
            }),
          ),
        );
        const addBtn = el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: this.addingDep,
          attrs: { "data-task-pane-dep-add": true },
          text: this.t("taskPane.addDependency"),
          on: {
            click: () => {
              const targetTaskId = targetSelect.value as TaskPublicId;
              const type = typeSelect.value as TaskDependencyType;
              if (targetTaskId) {
                void this.handleAddDependency(targetTaskId, type);
              }
            },
          },
        });
        nodes.push(
          el("div", { cls: "prood-dep-add-row" }, typeSelect, targetSelect, addBtn),
        );
      }
    }

    host.replaceChildren(...nodes.filter((n): n is Node => n !== null));
  }

  private async handleAddDependency(
    targetTaskId: TaskPublicId,
    type: TaskDependencyType,
  ): Promise<void> {
    if (!this.canWrite || this.deleted || this.addingDep) return;
    this.addingDep = true;
    this.depError = "";
    this.renderDependencies();
    const res = await createTaskDependency(this.opts.taskId, {
      targetTaskId,
      type,
    });
    this.addingDep = false;
    if (this.destroyed) return;
    if (!res.ok) {
      const translated = this.t(res.messageKey as MessageKey);
      this.depError =
        translated === res.messageKey ? this.t("error.generic") : translated;
      this.renderDependencies();
      return;
    }
    await this.loadDependencies();
  }

  private async handleRemoveDependency(
    dependencyId: TaskDependencyId,
  ): Promise<void> {
    if (!this.canWrite || this.deleted) return;
    this.depError = "";
    const res = await deleteTaskDependency(this.opts.taskId, dependencyId);
    if (this.destroyed) return;
    if (!res.ok) {
      this.depError = this.t("error.generic");
      this.renderDependencies();
      return;
    }
    await this.loadDependencies();
  }

  private async loadAttachments(): Promise<void> {
    if (!this.state) return;
    const seq = ++this.attachmentsSeq;
    const res = await listTaskAttachments(this.opts.taskId);
    if (this.destroyed || !this.state || seq !== this.attachmentsSeq) {
      return;
    }
    if (res.ok) {
      this.attachmentsLoaded = true;
      this.attachments = res.data.attachments;
    } else if (!this.attachmentsLoaded) {
      this.attachmentsLoaded = true;
      this.attachments = [];
    }
    this.renderAttachments();
  }

  private renderAttachmentUploadSlot(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-attachment-upload]");
    if (!host) return;
    if (!this.canWrite || this.deleted) {
      host.replaceChildren();
      return;
    }
    const fileInput = el("input", {
      type: "file",
      disabled: this.uploadingAttachment || this.deleted,
      attrs: {
        "data-task-pane-attachment-input": true,
        "aria-label": this.t("taskPane.uploadAttachment"),
      },
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      fileInput.value = "";
      void this.handleAttachmentUpload(file);
    });
    host.replaceChildren(
      el(
        "div",
        { cls: "prood-attachment-upload" },
        fileInput,
        this.uploadingAttachment
          ? el("span", { cls: "prood-count", text: this.t("taskPane.uploadingAttachment") })
          : null,
      ),
    );
  }

  private async handleAttachmentUpload(file: File): Promise<void> {
    if (!this.state || this.uploadingAttachment || !this.canWrite || this.deleted) {
      return;
    }
    this.uploadingAttachment = true;
    this.attachmentError = "";
    this.attachmentNotice = "";
    this.renderAttachments();
    this.renderAttachmentUploadSlot();

    const idempotencyKey =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const res = await uploadAttachment({
      workspaceId: this.state.task.workspaceId,
      ownerType: "task",
      ownerId: this.state.task.id,
      file,
      idempotencyKey,
    });
    if (this.destroyed) return;
    this.uploadingAttachment = false;
    if (!res.ok) {
      this.attachmentError =
        res.code === "UNSUPPORTED_MEDIA_TYPE"
          ? this.t("taskPane.attachmentUnsupported")
          : res.code === "PAYLOAD_TOO_LARGE"
            ? this.t("taskPane.attachmentTooLarge")
            : this.t("taskPane.attachmentError");
      this.renderAttachments();
      this.renderAttachmentUploadSlot();
      return;
    }
    // Invalidate any earlier in-flight initial list GET so a stale snapshot
    // cannot overwrite the newly uploaded attachment, then reconcile with server.
    this.attachmentsSeq += 1;
    this.attachmentNotice = this.t("taskPane.attachmentUploaded");
    this.attachmentsLoaded = true;
    this.attachments = [
      ...this.attachments.filter((item) => item.id !== res.data.attachment.id),
      res.data.attachment,
    ];
    this.renderAttachments();
    this.renderAttachmentUploadSlot();
    void this.loadAttachments();
  }

  private async handleAttachmentDelete(attachment: AttachmentDto): Promise<void> {
    if (!this.canWrite || this.deleted) return;
    this.attachmentError = "";
    this.attachmentNotice = "";
    const idempotencyKey =
      typeof globalThis.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID()
        : undefined;
    const res = await deleteAttachment(
      attachment.id,
      attachment.version,
      idempotencyKey,
    );
    if (this.destroyed) return;
    if (!res.ok) {
      this.attachmentError = this.t("taskPane.attachmentError");
      this.renderAttachments();
      return;
    }
    this.attachmentsSeq += 1;
    this.attachmentNotice = this.t("taskPane.attachmentDeleted");
    this.attachments = this.attachments.filter((item) => item.id !== attachment.id);
    this.renderAttachments();
    void this.loadAttachments();
  }

  private renderAttachments(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-attachments]");
    if (!host) return;
    const children: Array<Node | null> = [];
    if (this.attachmentNotice) {
      children.push(
        el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-attachment-notice": true },
          text: this.attachmentNotice,
        }),
      );
    }
    if (this.attachmentError) {
      children.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-attachment-error": true },
          text: this.attachmentError,
        }),
      );
    }
    if (!this.attachmentsLoaded) {
      host.replaceChildren(...children.filter((n): n is Node => n !== null));
      return;
    }
    if (this.attachments.length === 0) {
      children.push(
        el("p", { cls: "prood-count", text: this.t("taskPane.attachmentsEmpty") }),
      );
      host.replaceChildren(...children.filter((n): n is Node => n !== null));
      return;
    }
    for (const attachment of this.attachments) {
      const thumb = attachment.isInlineImage
        ? el("img", {
            cls: "prood-attachment-thumb",
            attrs: {
              src: attachment.url,
              alt: attachment.filename,
              loading: "lazy",
              "data-attachment-image": attachment.id,
            },
          })
        : null;
      const downloadLink = el("a", {
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: {
          href: attachment.url,
          download: attachment.filename,
          "data-attachment-download": attachment.id,
        },
        text: this.t("taskPane.attachmentDownload"),
      });
      const removeButton =
        this.canWrite && !this.deleted
          ? el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              attrs: { "data-attachment-delete": attachment.id },
              text: this.t("taskPane.attachmentDelete"),
              on: { click: () => void this.handleAttachmentDelete(attachment) },
            })
          : null;
      children.push(
        el(
          "div",
          {
            cls: "prood-attachment-item",
            attrs: { "data-attachment-id": attachment.id },
          },
          thumb,
          el(
            "div",
            { cls: "prood-attachment-meta" },
            el("span", {
              cls: "prood-attachment-name",
              text: attachment.filename,
            }),
            el(
              "div",
              { cls: "prood-attachment-actions" },
              downloadLink,
              removeButton,
            ),
          ),
        ),
      );
    }
    host.replaceChildren(...children.filter((n): n is Node => n !== null));
  }

  private formatDateTime(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    try {
      return this.opts.i18n.formatDate(date, {
        dateStyle: "medium",
        timeStyle: "short",
      });
    } catch {
      return value;
    }
  }

  private async mountTimeline(): Promise<void> {
    if (
      this.destroyed ||
      this.deleted ||
      !this.state ||
      this.taskTimeline !== null ||
      this.taskTimelineLoading
    ) {
      return;
    }
    this.taskTimelineLoading = true;
    this.taskTimelineLoadError = "";
    this.attachTimelineSlot();
    try {
      const mod = await loadTaskTimelineFeature();
      if (this.destroyed || this.deleted || !this.state) {
        return;
      }
      const viewerKey = this.opts.currentUserId ?? "session";
      this.taskTimeline = mod.createTaskTimelineView({
        workspaceId: this.project.workspaceId,
        taskId: this.opts.taskId,
        viewerKey,
        ...(this.opts.currentUserId !== undefined
          ? { currentUserId: this.opts.currentUserId }
          : {}),
        ...(this.opts.isWorkspaceAdmin !== undefined
          ? { isWorkspaceAdmin: this.opts.isWorkspaceAdmin }
          : {}),
        readonly: !this.canWrite || this.deleted,
        locale: this.opts.i18n.getLocale(),
        theme: getTheme(),
        t: (key, params) => this.t(key as MessageKey, params),
        onEditComment: ({ commentId, expectedVersion, body }) => {
          this.openCommentEditPanel(commentId, expectedVersion, body);
        },
        onDeleteComment: ({ commentId, expectedVersion }) => {
          this.openCommentDeletePanel(commentId, expectedVersion);
        },
        onDraftStateChange: ({ hasDraft, frozen }) => {
          this.taskTimelineDraftPresent = hasDraft || frozen;
        },
      });
      this.ensureThemeObserver();
      this.attachTimelineSlot();
    } catch {
      if (this.destroyed) return;
      this.taskTimelineLoadError = this.t("taskPane.timelineLoadError");
      this.attachTimelineSlot();
    } finally {
      this.taskTimelineLoading = false;
    }
  }

  private ensureThemeObserver(): void {
    if (
      this.themeObserver ||
      typeof document === "undefined" ||
      typeof MutationObserver === "undefined" ||
      !document.documentElement
    ) {
      return;
    }
    this.themeObserver = new MutationObserver(() => {
      if (this.destroyed) return;
      this.taskTimeline?.setTheme(getTheme());
      const docLang = document.documentElement.lang?.toLowerCase() ?? "";
      this.taskTimeline?.setLocale(docLang.startsWith("ja") ? "ja" : "en");
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "lang"],
    });
  }

  private refreshTimeline(): void {
    if (this.destroyed || this.deleted) return;
    if (this.taskTimeline) {
      this.taskTimeline.refresh();
    } else if (this.state && !this.taskTimelineLoading) {
      void this.mountTimeline();
    }
  }

  private attachTimelineSlot(): void {
    if (typeof document === "undefined") return;
    const slot = this.element.querySelector("[data-task-pane-timeline-slot]");
    if (!slot) return;
    if (this.taskTimeline) {
      this.taskTimeline.setAuthContext({
        readonly: !this.canWrite || this.deleted,
      });
      if (this.taskTimeline.element.parentNode !== slot) {
        slot.replaceChildren(this.taskTimeline.element);
      }
      return;
    }
    if (this.taskTimelineLoadError) {
      slot.replaceChildren(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-comments-error": true },
          text: this.taskTimelineLoadError,
        }),
      );
      return;
    }
    slot.replaceChildren(
      el("p", { cls: "prood-count", text: this.t("auth.loading") }),
    );
  }

  private openCommentEditPanel(
    commentId: TaskCommentId,
    expectedVersion: number,
    body: string,
  ): void {
    if (!this.canWrite || this.deleted) return;
    this.deletingCommentId = null;
    this.deletingCommentVersion = null;
    this.editingCommentId = commentId;
    this.editingCommentVersion = expectedVersion;
    this.editingCommentOriginalBody = body;
    this.commentEditDraft = body;
    this.commentError = "";
    this.commentNotice = "";
    this.renderCommentActionsHost();
    const input = this.element.querySelector<HTMLTextAreaElement>(
      `[data-task-pane-comment-edit-input="${commentId}"]`,
    );
    input?.focus();
  }

  private openCommentDeletePanel(
    commentId: TaskCommentId,
    expectedVersion: number,
  ): void {
    if (!this.canWrite || this.deleted) return;
    this.editingCommentId = null;
    this.editingCommentVersion = null;
    this.editingCommentOriginalBody = "";
    this.commentEditDraft = "";
    this.deletingCommentId = commentId;
    this.deletingCommentVersion = expectedVersion;
    this.commentError = "";
    this.commentNotice = "";
    this.renderCommentActionsHost();
    const confirmBtn = this.element.querySelector<HTMLButtonElement>(
      `[data-task-pane-comment-delete-confirm="${commentId}"]`,
    );
    confirmBtn?.focus();
  }

  private clearCommentActionPanels(): void {
    this.editingCommentId = null;
    this.editingCommentVersion = null;
    this.editingCommentOriginalBody = "";
    this.commentEditDraft = "";
    this.deletingCommentId = null;
    this.deletingCommentVersion = null;
  }

  private renderCommentActionsHost(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-comment-actions-host]");
    if (!host) return;
    const nodes: Array<Node | null> = [];
    if (this.commentError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-comments-error": true },
          text: this.commentError,
        }),
      );
    }
    if (this.commentNotice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { role: "status", "data-task-pane-comments-notice": true },
          text: this.commentNotice,
        }),
      );
    }
    if (this.editingCommentId !== null && this.canWrite && !this.deleted) {
      const commentId = this.editingCommentId;
      const busy = this.commentBusyId === commentId;
      const editInput = el("textarea", {
        cls: "prood-input",
        val: this.commentEditDraft,
        disabled: busy,
        attrs: {
          rows: 3,
          "data-task-pane-comment-edit-input": commentId,
          "aria-label": this.t("taskPane.commentEdit"),
        },
      });
      editInput.value = this.commentEditDraft;
      editInput.addEventListener("input", () => {
        this.commentEditDraft = editInput.value;
      });
      editInput.addEventListener("keydown", (event) => {
        const keyboard = event as KeyboardEvent;
        if (keyboard.key === "Escape") {
          event.preventDefault();
          this.clearCommentActionPanels();
          this.renderCommentActionsHost();
          return;
        }
        if (
          keyboard.key === "Enter" &&
          (keyboard.metaKey || keyboard.ctrlKey) &&
          !keyboard.altKey &&
          !isImeComposing(keyboard)
        ) {
          event.preventDefault();
          void this.saveCommentEdit(commentId);
        }
      });
      nodes.push(
        el(
          "div",
          {
            cls: "prood-task-timeline-action-panel",
            attrs: {
              role: "region",
              "aria-label": this.t("taskPane.commentEditTitle"),
              "data-task-pane-comment-edit-dialog": commentId,
            },
          },
          el("p", {
            cls: "prood-task-timeline-action-title",
            text: this.t("taskPane.commentEditTitle"),
          }),
          editInput,
          el(
            "div",
            { cls: "prood-workbench-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              text: this.t("taskPane.commentSave"),
              disabled: busy,
              attrs: { "data-task-pane-comment-save": commentId },
              on: { click: () => void this.saveCommentEdit(commentId) },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: this.t("taskPane.commentCancel"),
              disabled: busy,
              attrs: { "data-task-pane-comment-cancel": commentId },
              on: {
                click: () => {
                  this.clearCommentActionPanels();
                  this.renderCommentActionsHost();
                },
              },
            }),
          ),
        ),
      );
    }
    if (this.deletingCommentId !== null && this.canWrite && !this.deleted) {
      const commentId = this.deletingCommentId;
      const busy = this.commentBusyId === commentId;
      nodes.push(
        el(
          "div",
          {
            cls: "prood-task-timeline-action-panel",
            attrs: {
              role: "region",
              "aria-label": this.t("taskPane.commentDeleteTitle"),
              "data-task-pane-comment-delete-dialog": commentId,
            },
          },
          el("p", {
            cls: "prood-task-timeline-action-title",
            text: this.t("taskPane.commentDeleteTitle"),
          }),
          el("p", {
            cls: "prood-count",
            text: this.t("taskPane.commentDeleteConfirm"),
          }),
          el(
            "div",
            { cls: "prood-workbench-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              text: this.t("taskPane.commentDeleteConfirmBtn"),
              disabled: busy,
              attrs: { "data-task-pane-comment-delete-confirm": commentId },
              on: { click: () => void this.confirmCommentDelete(commentId) },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: this.t("taskPane.commentCancel"),
              disabled: busy,
              attrs: { "data-task-pane-comment-delete-cancel": commentId },
              on: {
                click: () => {
                  this.clearCommentActionPanels();
                  this.renderCommentActionsHost();
                },
              },
            }),
          ),
        ),
      );
    }
    host.replaceChildren(...nodes.filter((node): node is Node => node !== null));
  }

  private async saveCommentEdit(commentId: TaskCommentId): Promise<void> {
    if (
      !this.canWrite ||
      this.deleted ||
      this.commentBusyId !== null ||
      this.editingCommentId !== commentId ||
      this.editingCommentVersion === null
    ) {
      return;
    }
    const input = this.element.querySelector<HTMLTextAreaElement>(
      `[data-task-pane-comment-edit-input="${commentId}"]`,
    );
    const body = (input?.value ?? this.commentEditDraft).trim();
    if (body === "") return;
    this.commentBusyId = commentId;
    this.commentError = "";
    this.renderCommentActionsHost();
    const expectedVersion = this.editingCommentVersion;
    const res = await updateTaskComment(this.opts.taskId, commentId, {
      body,
      expectedVersion,
    });
    if (this.destroyed) return;
    this.commentBusyId = null;
    if (!res.ok) {
      this.commentError =
        res.status === 409
          ? this.t("taskPane.commentConflict")
          : this.t("taskPane.commentUpdateError");
      this.renderCommentActionsHost();
      if (res.status === 409) {
        this.refreshTimeline();
      }
      return;
    }
    this.clearCommentActionPanels();
    this.renderCommentActionsHost();
    this.refreshTimeline();
  }

  private async confirmCommentDelete(commentId: TaskCommentId): Promise<void> {
    if (
      !this.canWrite ||
      this.deleted ||
      this.commentBusyId !== null ||
      this.deletingCommentId !== commentId ||
      this.deletingCommentVersion === null
    ) {
      return;
    }
    this.commentBusyId = commentId;
    this.commentError = "";
    this.renderCommentActionsHost();
    const res = await deleteTaskComment(
      this.opts.taskId,
      commentId,
      this.deletingCommentVersion,
    );
    if (this.destroyed) return;
    this.commentBusyId = null;
    if (!res.ok) {
      this.commentError =
        res.status === 409
          ? this.t("taskPane.commentConflict")
          : this.t("taskPane.commentDeleteError");
      this.renderCommentActionsHost();
      if (res.status === 409) {
        this.refreshTimeline();
      }
      return;
    }
    this.clearCommentActionPanels();
    this.renderCommentActionsHost();
    this.refreshTimeline();
  }

  private approvalStatusLabel(approval: TaskApprovalDto): string {
    return this.t(`approval.status.${approval.status}` as MessageKey);
  }

  private async loadApprovals(): Promise<void> {
    if (this.destroyed || this.deleted) return;
    const seq = ++this.approvalsSeq;
    const res = await listTaskApprovals(this.opts.taskId);
    if (this.destroyed || this.deleted || seq !== this.approvalsSeq) return;
    this.approvalsLoaded = true;
    if (res.ok) {
      this.approvals = res.data.approvals;
      const pendingIds = new Set(
        this.approvals
          .filter((approval) => approval.status === "pending")
          .map((approval) => approval.id),
      );
      for (const approvalId of this.approvalDecisionNotes.keys()) {
        if (!pendingIds.has(approvalId)) {
          this.approvalDecisionNotes.delete(approvalId);
        }
      }
    } else {
      this.approvalError = this.t("taskPane.approvalsLoadError");
    }
    this.renderApprovals();
  }

  private canDecideApproval(approval: TaskApprovalDto): boolean {
    if (!this.canWrite || this.deleted || approval.status !== "pending") {
      return false;
    }
    if (
      approval.approverUserId === null ||
      this.opts.currentUserId === undefined
    ) {
      return true;
    }
    return (
      approval.approverUserId === this.opts.currentUserId ||
      this.opts.isWorkspaceAdmin === true
    );
  }

  private canCancelApproval(approval: TaskApprovalDto): boolean {
    if (!this.canWrite || this.deleted || approval.status !== "pending") {
      return false;
    }
    return (
      this.opts.currentUserId === undefined ||
      approval.requestedBy === this.opts.currentUserId ||
      this.opts.isWorkspaceAdmin === true
    );
  }

  private renderApprovalCard(approval: TaskApprovalDto): HTMLElement {
    const busy = this.approvalBusyId === approval.id;
    const decide = this.canDecideApproval(approval);
    const cancel = this.canCancelApproval(approval);
    let decisionForm: HTMLElement | null = null;
    if (decide) {
      const note = el("input", {
        cls: "prood-input",
        type: "text",
        val: this.approvalDecisionNotes.get(approval.id) ?? "",
        disabled: busy,
        placeholder: this.t("taskPane.approvalDecisionNote"),
        attrs: {
          "data-task-pane-approval-decision-note": approval.id,
          "aria-label": this.t("taskPane.approvalDecisionNote"),
        },
      });
      note.value = this.approvalDecisionNotes.get(approval.id) ?? "";
      note.addEventListener("input", () => {
        this.approvalDecisionNotes.set(approval.id, note.value);
      });
      decisionForm = el(
        "div",
        { cls: "prood-approval-decision" },
        note,
        el(
          "div",
          { cls: "prood-workbench-row" },
          el("button", {
            cls: "prood-btn-primary prood-btn-compact",
            text: this.t("taskPane.approvalApprove"),
            disabled: busy,
            attrs: { "data-task-pane-approval-approve": approval.id },
            on: {
              click: () => void this.decideApproval(approval, "approved"),
            },
          }),
          el("button", {
            cls: "prood-btn-danger prood-btn-compact",
            text: this.t("taskPane.approvalReject"),
            disabled: busy,
            attrs: { "data-task-pane-approval-reject": approval.id },
            on: {
              click: () => void this.decideApproval(approval, "rejected"),
            },
          }),
        ),
      );
    }
    return el(
      "article",
      {
        cls: "prood-approval-item",
        attrs: {
          "data-task-pane-approval-id": approval.id,
          "data-task-pane-approval-status": approval.status,
        },
      },
      el(
        "div",
        { cls: "prood-comment-head" },
        el("span", {
          cls: `prood-approval-badge is-${approval.status}`,
          text: this.approvalStatusLabel(approval),
        }),
        el("span", {
          cls: "prood-count",
          text: this.t("taskPane.approvalRequester", {
            name:
              approval.requestedByDisplayName ?? approval.requestedBy,
          }),
        }),
      ),
      el("p", {
        cls: "prood-count",
        text: approval.approverUserId
          ? this.t("taskPane.approvalApproverLabel", {
              name:
                approval.approverDisplayName ?? approval.approverUserId,
            })
          : this.t("taskPane.approvalAnyApproverLabel"),
      }),
      approval.requestNote
        ? el("p", {
            cls: "prood-comment-body",
            text: this.t("taskPane.approvalRequestNote", {
              note: approval.requestNote,
            }),
          })
        : null,
      approval.decisionNote
        ? el("p", {
            cls: "prood-comment-body",
            text: this.t("taskPane.approvalDecisionNoteLabel", {
              note: approval.decisionNote,
            }),
          })
        : null,
      approval.decidedAt && approval.decidedBy
        ? el("p", {
            cls: "prood-count",
            text: this.t("taskPane.approvalDecided", {
              name:
                approval.decidedByDisplayName ?? approval.decidedBy,
              date: this.formatDateTime(approval.decidedAt),
            }),
          })
        : null,
      decisionForm,
      cancel
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            text: this.t("taskPane.approvalCancel"),
            disabled: busy,
            attrs: { "data-task-pane-approval-cancel": approval.id },
            on: { click: () => void this.cancelApproval(approval) },
          })
        : null,
    );
  }

  private renderApprovalForm(): HTMLElement {
    const select = el("select", {
      id: "prood-task-pane-approval-approver",
      cls: "prood-select",
      attrs: {
        "data-task-pane-approval-approver": true,
        "aria-label": this.t("taskPane.approvalApprover"),
      },
    });
    select.append(
      el("option", {
        val: "",
        text: this.t("taskPane.approvalAnyApprover"),
        selected: this.approvalApproverDraft === "",
      }),
    );
    select.value = this.approvalApproverDraft;
    select.addEventListener("change", () => {
      this.approvalApproverDraft = select.value;
    });
    const projectId = this.project.id;
    void loadProjectMembersCached(projectId).then((members) => {
      if (
        this.destroyed ||
        select !==
          this.element.querySelector("[data-task-pane-approval-approver]")
      ) {
        return;
      }
      const options: HTMLOptionElement[] = [
        el("option", {
          val: "",
          text: this.t("taskPane.approvalAnyApprover"),
          selected: this.approvalApproverDraft === "",
        }),
      ];
      for (const member of members) {
        if (
          member.effectiveRole !== "admin" &&
          member.effectiveRole !== "member"
        ) {
          continue;
        }
        options.push(
          el("option", {
            val: member.userId,
            text: `${member.displayName} (${member.email})`,
            selected: member.userId === this.approvalApproverDraft,
          }),
        );
      }
      if (
        this.approvalApproverDraft !== "" &&
        !options.some((option) => option.value === this.approvalApproverDraft)
      ) {
        options.push(
          el("option", {
            val: this.approvalApproverDraft,
            text: this.approvalApproverDraft,
            selected: true,
          }),
        );
      }
      select.replaceChildren(...options);
      select.value = this.approvalApproverDraft;
    });
    const note = el("textarea", {
      cls: "prood-input",
      val: this.approvalNoteDraft,
      disabled: this.approvalRequesting,
      placeholder: this.t("taskPane.approvalNote"),
      attrs: {
        rows: 2,
        "data-task-pane-approval-note": true,
        "aria-label": this.t("taskPane.approvalNote"),
      },
    });
    note.value = this.approvalNoteDraft;
    note.addEventListener("input", () => {
      this.approvalNoteDraft = note.value;
    });
    const submit = el("button", {
      type: "submit",
      cls: "prood-btn-primary prood-btn-compact",
      text: this.approvalRequesting
        ? this.t("taskPane.approvalRequesting")
        : this.t("taskPane.approvalRequest"),
      disabled: this.approvalRequesting,
      attrs: { "data-task-pane-approval-request-submit": true },
    });
    return el(
      "form",
      {
        cls: "prood-approval-request",
        attrs: { "data-task-pane-approval-request": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            void this.submitApprovalRequest();
          },
        },
      },
      fieldGroup(
        "prood-task-pane-approval-approver",
        this.t("taskPane.approvalApprover"),
        select,
      ),
      note,
      submit,
    );
  }

  private renderApprovals(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-approvals]");
    if (!host) return;
    const nodes: Array<Node | null> = [];
    if (this.approvalError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-approvals-error": true },
          text: this.approvalError,
        }),
      );
    }
    if (this.approvalNotice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-approvals-notice": true },
          text: this.approvalNotice,
        }),
      );
    }
    if (!this.approvalsLoaded) {
      nodes.push(
        el("p", { cls: "prood-count", text: this.t("auth.loading") }),
      );
    } else if (this.approvals.length === 0) {
      nodes.push(
        el("p", { cls: "prood-count", text: this.t("taskPane.approvalsEmpty") }),
      );
    } else {
      for (const approval of this.approvals) {
        nodes.push(this.renderApprovalCard(approval));
      }
    }
    if (this.canWrite && !this.deleted) {
      nodes.push(this.renderApprovalForm());
    }
    host.replaceChildren(...nodes.filter((node): node is Node => node !== null));
  }

  private async submitApprovalRequest(): Promise<void> {
    if (
      !this.canWrite ||
      this.deleted ||
      this.approvalRequesting
    ) {
      return;
    }
    const approverSelect = this.element.querySelector<HTMLSelectElement>(
      "[data-task-pane-approval-approver]",
    );
    const noteInput = this.element.querySelector<HTMLTextAreaElement>(
      "[data-task-pane-approval-note]",
    );
    const approverDraft =
      approverSelect?.value ?? this.approvalApproverDraft;
    const noteDraft = noteInput?.value ?? this.approvalNoteDraft;
    this.approvalRequesting = true;
    this.approvalError = "";
    this.approvalNotice = "";
    this.renderApprovals();
    const res = await requestTaskApproval(this.opts.taskId, {
      approverUserId: approverDraft ? (approverDraft as UserId) : null,
      ...(noteDraft.trim() !== "" ? { note: noteDraft.trim() } : {}),
      ...(idempotencyKey() ? { idempotencyKey: idempotencyKey() } : {}),
    });
    if (this.destroyed) return;
    this.approvalRequesting = false;
    if (!res.ok) {
      this.approvalError = this.t("taskPane.approvalRequestError");
      this.renderApprovals();
      return;
    }
    this.approvalApproverDraft = "";
    this.approvalNoteDraft = "";
    this.approvalNotice = this.t("taskPane.approvalRequested");
    void this.loadApprovals();
    this.refreshTimeline();
  }

  private async decideApproval(
    approval: TaskApprovalDto,
    decision: "approved" | "rejected",
  ): Promise<void> {
    if (
      this.approvalBusyId !== null ||
      !this.canDecideApproval(approval)
    ) {
      return;
    }
    const noteInput = this.element.querySelector<HTMLInputElement>(
      `[data-task-pane-approval-decision-note="${approval.id}"]`,
    );
    const note = (
      noteInput?.value ??
      this.approvalDecisionNotes.get(approval.id) ??
      ""
    ).trim();
    this.approvalBusyId = approval.id;
    this.approvalError = "";
    this.approvalNotice = "";
    this.renderApprovals();
    const res = await decideTaskApproval(this.opts.taskId, approval.id, {
      decision,
      ...(note !== "" ? { note } : {}),
      expectedVersion: approval.version,
    });
    if (this.destroyed) return;
    this.approvalBusyId = null;
    if (!res.ok) {
      if (res.status === 409) {
        this.approvalError = this.t("taskPane.approvalConflict");
        this.renderApprovals();
        void this.loadApprovals();
      } else {
        this.approvalError = this.t("taskPane.approvalDecideError");
        this.renderApprovals();
      }
      return;
    }
    this.approvalDecisionNotes.delete(approval.id);
    void this.loadApprovals();
    this.refreshTimeline();
  }

  private async cancelApproval(approval: TaskApprovalDto): Promise<void> {
    if (
      this.approvalBusyId !== null ||
      !this.canCancelApproval(approval)
    ) {
      return;
    }
    this.approvalBusyId = approval.id;
    this.approvalError = "";
    this.approvalNotice = "";
    this.renderApprovals();
    const res = await cancelTaskApproval(
      this.opts.taskId,
      approval.id,
      approval.version,
    );
    if (this.destroyed) return;
    this.approvalBusyId = null;
    if (!res.ok) {
      this.approvalError =
        res.status === 409
          ? this.t("taskPane.approvalConflict")
          : this.t("taskPane.approvalCancelError");
      this.renderApprovals();
      if (res.status === 409) void this.loadApprovals();
      return;
    }
    this.approvalDecisionNotes.delete(approval.id);
    void this.loadApprovals();
    this.refreshTimeline();
  }

  private dueChangeStatusText(request: DueChangeRequestDto): string {
    switch (request.status) {
      case "canceled":
        return this.t("taskPane.dueChange.status.canceled");
      case "rejected":
        return request.decisionReason === "returned"
          ? this.t("taskPane.dueChange.status.returned")
          : this.t("taskPane.dueChange.status.rejected");
      case "expired":
        return this.t("taskPane.dueChange.status.expired");
      case "notApplied":
        return this.t("taskPane.dueChange.status.notApplied");
      case "applied":
        return request.calendar.status === "reflected"
          ? this.t("taskPane.dueChange.status.appliedReflected")
          : this.t("taskPane.dueChange.status.appliedUnreflected");
      case "approved":
        return this.t("taskPane.dueChange.status.approved");
      case "pending":
        return this.t("taskPane.dueChange.status.pending");
    }
  }

  private clearDueChangePoll(): void {
    if (this.dueChangePollTimer !== null) {
      clearTimeout(this.dueChangePollTimer);
      this.dueChangePollTimer = null;
    }
  }

  private scheduleDueChangePollIfNeeded(): void {
    this.clearDueChangePoll();
    if (this.destroyed || this.deleted) return;
    const latest = this.dueChangeRequests[0];
    if (!latest) return;
    const needsPoll =
      latest.status === "pending" ||
      latest.status === "approved" ||
      (latest.status === "applied" && latest.calendar.status !== "reflected");
    if (!needsPoll) return;
    this.dueChangePollTimer = setTimeout(() => {
      this.dueChangePollTimer = null;
      void this.loadDueChangeRequests(true);
    }, 3_000);
  }

  private async loadDueChangeRequests(silent = false): Promise<void> {
    if (this.destroyed || this.deleted) {
      this.clearDueChangePoll();
      return;
    }
    const workspaceId = this.state?.task.workspaceId ?? this.project.workspaceId;
    const seq = ++this.dueChangeSeq;
    const res = await listDueChangeRequests(this.opts.taskId, workspaceId);
    if (this.destroyed || this.deleted || seq !== this.dueChangeSeq) return;
    const wasLoaded = this.dueChangeLoaded;
    const prevLatest = this.dueChangeRequests[0] ?? null;
    const prevSnapshot = JSON.stringify(this.dueChangeRequests);
    this.dueChangeLoaded = true;
    if (res.ok) {
      this.dueChangeRequests = res.data.items;
      this.dueChangeError = "";
    } else if (!silent) {
      this.dueChangeError = this.t("taskPane.dueChange.loadError");
    }
    const nextSnapshot = JSON.stringify(this.dueChangeRequests);
    if (!silent || !wasLoaded || nextSnapshot !== prevSnapshot) {
      this.renderDueChangeRequests();
    }
    const latest = this.dueChangeRequests[0];
    if (res.ok && latest?.status === "applied") {
      if (!wasLoaded) {
        // Initial pane open already fetched the authoritative task state, so
        // do not re-fetch for an already-historical applied request.
        this.dueChangeSyncedAppliedOpId = latest.operationId;
      } else if (
        this.dueChangeSyncedAppliedOpId !== latest.operationId &&
        (prevLatest?.operationId !== latest.operationId ||
          prevLatest.status !== "applied") &&
        this.state &&
        !this.draftDirty &&
        this.state.task.dueOn !== latest.requestedDueOn
      ) {
        this.dueChangeSyncedAppliedOpId = latest.operationId;
        void this.syncFromServer();
      }
    }
    this.scheduleDueChangePollIfNeeded();
  }

  private renderDueChangeRequests(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-due-change]");
    if (!host) return;
    const nodes: Array<Node | null> = [
      el("h2", {
        cls: "prood-view-subtitle",
        text: this.t("taskPane.dueChange.region"),
      }),
    ];
    if (this.dueChangeError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-due-change-error": true },
          text: this.dueChangeError,
        }),
      );
    }
    const latest = this.dueChangeRequests[0] ?? null;
    if (!this.dueChangeLoaded) {
      nodes.push(el("p", { cls: "prood-count", text: this.t("auth.loading") }));
    } else if (!latest) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          text: this.t("taskPane.dueChange.empty"),
        }),
      );
    } else {
      nodes.push(
        el("p", {
          cls: "prood-due-change-status",
          attrs: {
            "data-due-change-status": latest.status,
            ...(latest.decisionReason
              ? { "data-due-change-reason": latest.decisionReason }
              : {}),
          },
          text: this.dueChangeStatusText(latest),
        }),
        el("p", {
          cls: "prood-count",
          text: this.t("taskPane.dueChange.dates", {
            previous: latest.previousDueOn ?? "—",
            requested: latest.requestedDueOn,
          }),
        }),
      );
      const canWithdraw =
        !this.deleted &&
        this.opts.currentUserId != null &&
        this.opts.currentUserId === latest.requesterUserId &&
        (latest.status === "pending" || latest.status === "approved");
      if (canWithdraw) {
        nodes.push(
          el("div", { cls: "prood-task-pane-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.dueChangeWithdrawingId !== null,
              attrs: { "data-due-change-withdraw": latest.operationId },
              text: this.t("taskPane.dueChange.withdraw"),
              on: {
                click: () => void this.submitDueChangeWithdraw(latest),
              },
            }),
          ),
        );
      }
    }

    if (this.canWrite && !this.deleted) {
      if (!this.dueChangeFormOpen) {
        const isReturned =
          latest?.status === "rejected" && latest.decisionReason === "returned";
        nodes.push(
          el(
            "div",
            { cls: "prood-task-pane-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: {
                "data-due-change-open": true,
                ...(isReturned ? { "data-due-change-resubmit": true } : {}),
              },
              text: this.t(
                isReturned
                  ? "taskPane.dueChange.resubmitButton"
                  : "taskPane.dueChange.requestButton",
              ),
              on: {
                click: () => {
                  this.dueChangeFormOpen = true;
                  this.dueChangeError = "";
                  if (!this.dueChangeDateDraft) {
                    this.dueChangeDateDraft =
                      (isReturned ? latest?.requestedDueOn : null) ??
                      this.state?.task.dueOn ??
                      "";
                  }
                  this.renderDueChangeRequests();
                },
              },
            }),
          ),
        );
      } else {
        const inputId = "prood-task-pane-due-change-date";
        const dateInput = el("input", {
          id: inputId,
          type: "date",
          cls: "prood-input",
          val: this.dueChangeDateDraft,
          disabled: this.dueChangeSubmitting,
          attrs: { "data-due-change-date": true, required: true },
          on: {
            input: (event) => {
              this.dueChangeDateDraft = (
                event.currentTarget as HTMLInputElement
              ).value;
            },
          },
        });
        const form = el(
          "form",
          {
            cls: "prood-due-change-form",
            attrs: { "data-due-change-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                void this.submitDueChangeRequest(dateInput.value);
              },
            },
          },
          fieldGroup(inputId, this.t("taskPane.dueChange.newDueDate"), dateInput),
          el(
            "div",
            { cls: "prood-task-pane-row" },
            el("button", {
              type: "submit",
              cls: "prood-btn-primary prood-btn-compact",
              disabled: this.dueChangeSubmitting,
              attrs: { "data-due-change-submit": true },
              text: this.t("taskPane.dueChange.submit"),
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.dueChangeSubmitting,
              attrs: { "data-due-change-cancel": true },
              text: this.t("taskPane.dueChange.cancel"),
              on: {
                click: () => {
                  this.dueChangeFormOpen = false;
                  this.dueChangeError = "";
                  this.renderDueChangeRequests();
                },
              },
            }),
          ),
        );
        nodes.push(form);
      }
    }

    host.replaceChildren(...nodes.filter((node): node is Node => node !== null));
  }

  private async submitDueChangeRequest(requestedDueOn: string): Promise<void> {
    if (!this.canWrite || this.deleted || this.dueChangeSubmitting) return;
    const trimmed = requestedDueOn.trim();
    if (!trimmed) {
      this.dueChangeError = this.t("taskPane.dueChange.submitError");
      this.renderDueChangeRequests();
      return;
    }
    const workspaceId = this.state?.task.workspaceId ?? this.project.workspaceId;
    this.dueChangeSubmitting = true;
    this.dueChangeError = "";
    this.renderDueChangeRequests();
    const key = idempotencyKey();
    const res = await createDueChangeRequest(this.opts.taskId, workspaceId, {
      requestedDueOn: trimmed,
      ...(key ? { idempotencyKey: key } : {}),
    });
    if (this.destroyed) return;
    this.dueChangeSubmitting = false;
    if (!res.ok) {
      this.dueChangeError = this.t("taskPane.dueChange.submitError");
      this.renderDueChangeRequests();
      return;
    }
    this.dueChangeFormOpen = false;
    this.dueChangeDateDraft = "";
    this.dueChangeRequests = [
      res.data.request,
      ...this.dueChangeRequests.filter(
        (item) => item.operationId !== res.data.request.operationId,
      ),
    ];
    this.dueChangeLoaded = true;
    this.renderDueChangeRequests();
    void this.loadDueChangeRequests();
  }

  private async submitDueChangeWithdraw(
    request: DueChangeRequestDto,
  ): Promise<void> {
    if (this.deleted || this.dueChangeWithdrawingId !== null) return;
    const workspaceId = this.state?.task.workspaceId ?? this.project.workspaceId;
    this.dueChangeWithdrawingId = request.operationId;
    this.dueChangeError = "";
    this.renderDueChangeRequests();
    const key = idempotencyKey();
    const res = await withdrawDueChangeRequest(request.operationId, workspaceId, {
      ...(key ? { idempotencyKey: key } : {}),
    });
    if (this.destroyed) return;
    this.dueChangeWithdrawingId = null;
    if (!res.ok) {
      this.dueChangeError = this.t("taskPane.dueChange.withdrawError");
      this.renderDueChangeRequests();
      return;
    }
    this.dueChangeRequests = this.dueChangeRequests.map((item) =>
      item.operationId === res.data.request.operationId
        ? res.data.request
        : item,
    );
    this.renderDueChangeRequests();
    void this.loadDueChangeRequests();
  }

  private renderSubtasks(): void {
    if (typeof document === "undefined") return;
    const host = this.element.querySelector("[data-task-pane-subtasks]");
    if (!host) return;
    if (!this.subtasksLoaded) {
      host.replaceChildren();
      return;
    }
    if (this.subtasks.length === 0) {
      host.replaceChildren(
        el("p", { cls: "prood-count", text: this.t("taskPane.subtasksEmpty") }),
      );
      return;
    }
    host.replaceChildren(
      ...this.subtasks.map((subtask) =>
        el(
          "button",
          {
            type: "button",
            cls: "prood-task-pane-subtask",
            attrs: { "data-task-pane-subtask": subtask.id },
            on: { click: () => this.opts.onOpenTask(subtask.id) },
          },
          subtask.issueKey
            ? el("code", { cls: "prood-key-badge", text: subtask.issueKey })
            : null,
          el("span", { text: subtask.title }),
        ),
      ),
    );
  }

  private renderSubtaskForm(): HTMLFormElement {
    const input = el("input", {
      id: "prood-task-pane-subtask-title",
      cls: "prood-input",
      type: "text",
      val: this.subtaskTitleDraft,
      disabled: this.creatingSubtask || this.saving,
      placeholder: this.t("taskPane.subtaskTitle"),
      attrs: { "data-task-pane-subtask-title": true },
      on: {
        input: () => {
          this.subtaskTitleDraft = input.value;
        },
      },
    });
    const button = el("button", {
      type: "submit",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.creatingSubtask || this.saving,
      attrs: { "data-task-pane-subtask-create": true },
      text: this.creatingSubtask
        ? this.t("taskPane.addingSubtask")
        : this.t("taskPane.addSubtask"),
    });
    return el(
      "form",
      {
        cls: "prood-task-pane-row",
        attrs: { "data-task-pane-subtask-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            const submittedRaw = input.value;
            const title = submittedRaw.trim();
            if (!title || this.saving || this.creatingSubtask) return;
            this.creatingSubtask = true;
            input.disabled = true;
            button.disabled = true;
            button.textContent = this.t("taskPane.addingSubtask");
            void createTask(this.project.id, {
              title,
              parentTaskId: this.opts.taskId,
            }).then((res) => {
              this.creatingSubtask = false;
              if (this.destroyed) return;
              const activeInput = this.element.querySelector<HTMLInputElement>(
                "[data-task-pane-subtask-title]",
              );
              const activeButton = this.element.querySelector<HTMLButtonElement>(
                "[data-task-pane-subtask-create]",
              );
              const locked = !this.canWrite || this.deleted;
              if (activeInput) activeInput.disabled = locked;
              if (activeButton) {
                activeButton.disabled = locked;
                activeButton.textContent = this.t("taskPane.addSubtask");
              }
              if (!res.ok) {
                this.error = this.t("error.generic");
                this.renderBanners();
                return;
              }
              if (this.subtaskTitleDraft === submittedRaw) {
                this.subtaskTitleDraft = "";
                if (activeInput) activeInput.value = "";
              }
              this.notice = this.t("taskPane.subtaskAdded");
              this.opts.onSubtaskCreated(res.data.task);
              void this.loadSubtasks();
              this.renderBanners();
            });
          },
        },
      },
      input,
      button,
    );
  }

  private renderMoveForm(): HTMLFormElement {
    const candidates = this.getAvailableProjects().filter(
      (project) =>
        project.id !== this.project.id &&
        (project.myRole === "admin" || project.myRole === "member"),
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
      button,
    );
  }

  private handleFailure(res: {
    code: string;
    messageKey: string;
    currentVersion?: number;
  }): void {
    if (res.code === "VERSION_CONFLICT") {
      const latestVersion = res.currentVersion ?? (this.state?.baseVersion ?? 0);
      this.conflictVersion = latestVersion;
      if (this.state) {
        this.state = applyTaskPaneConflictState(this.state, latestVersion);
      }
    } else {
      this.error = this.t(
        res.messageKey === "error.versionConflict"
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
      "[data-task-pane-clear-due]",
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
    const subInput = this.element.querySelector<HTMLInputElement>(
      "[data-task-pane-subtask-title]",
    );
    const subButton = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-subtask-create]",
    );
    const subDisabled = disabled || this.creatingSubtask;
    if (subInput) subInput.disabled = subDisabled;
    if (subButton) subButton.disabled = subDisabled;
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
      this.creatingSubtask ||
      this.subtaskTitleDraft.trim() !== ""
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
        this.creatingSubtask ||
        this.subtaskTitleDraft.trim() !== ""
      ) {
        return;
      }
    }
    this.moving = true;
    this.saving = true;
    this.setFieldsDisabled(true);
    button.disabled = true;
    button.textContent = this.t("taskPane.moving");
    const res = await moveTask(this.opts.taskId, {
      projectId: targetProjectId,
      expectedVersion: this.state.baseVersion,
    });
    this.moving = false;
    this.saving = false;
    if (this.destroyed) return;
    const activeMoveButton =
      this.element.querySelector<HTMLButtonElement>("[data-task-pane-move-submit]") ??
      button;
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
      void this.loadSubtasks();
    }
  }

  private async save(): Promise<boolean> {
    if (!this.state || !this.fields || this.saving || this.deleted) return false;
    if (!this.canWrite) return false;
    const completedAt = this.fields.completedAt.value.trim();
    if (completedAt !== "" && !isValidIsoTimestamp(completedAt)) {
      this.error = this.t("taskPane.invalidCompletedAt");
      this.renderBanners();
      return false;
    }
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
    const res = await updateTask(this.opts.taskId, {
      title: this.fields.title.value,
      description: this.fields.description.value,
      statusId: (this.fields.status.value || null) as StatusId | null,
      ...(nextAssigneeId !== this.state.task.assigneeId
        ? { assigneeId: nextAssigneeId }
        : {}),
      startOn: startVal,
      dueOn: dueVal,
      completedAt: completedAt || null,
      expectedVersion: this.state.baseVersion,
    });
    this.saving = false;
    if (this.destroyed) return false;
    const activeSaveButton = this.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-save]",
    );
    if (!res.ok) {
      if (activeSaveButton) {
        activeSaveButton.disabled = !this.canWrite || this.deleted || this.moving;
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
    this.notice = this.t("taskPane.saved");
    this.opts.onTaskSaved(
      effectiveTask,
      effectiveTask.effectiveProjectId !== prevProjectId,
    );
    if (this.destroyed) return true;
    if (hasPostSubmitEdits) {
      if (activeSaveButton) {
        activeSaveButton.disabled = !this.canWrite || this.deleted || this.moving;
        activeSaveButton.textContent = this.t("taskPane.save");
      }
      const versionBadge = this.element.querySelector("[data-task-pane-version]");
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
    if (bound.changed) {
      void this.loadSubtasks();
    }
    return true;
  }

  private async reloadLatest(): Promise<void> {
    if (this.destroyed || this.deleted || this.reloading) return;
    this.reloading = true;
    const reloadEditSeq = this.editSeq;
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
      this.renderForm();
      void this.loadSubtasks();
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
          this.element.querySelector<HTMLButtonElement>("[data-task-pane-delete]") ??
          button;
        activeDeleteButton.disabled = !this.canWrite || this.deleted || this.moving;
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
    this.clearDueChangePoll();
    for (const control of this.element.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement
    >("input, textarea, select, button")) {
      if (control.hasAttribute("data-task-pane-close")) continue;
      if (control.hasAttribute("data-task-pane-reload-latest")) continue;
      control.disabled = true;
    }
    this.clearCommentActionPanels();
    this.renderCommentActionsHost();
    this.taskTimeline?.setReadonly(true);
    this.renderBanners();
  }
}
