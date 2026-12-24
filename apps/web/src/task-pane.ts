import { syncChoiceColor } from "./single-select.js";
import type {
  ProjectDto,
  RealtimeChangeEventDto,
  TaskDto,
  UpdateTaskRequest,
} from "@prood/contracts";
import { el, fieldGroup } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";
import { getTask, updateTask } from "./task-api.js";
import { TaskPaneAiSummarySection } from "./task-pane/ai-summary-section.js";
import { TaskPaneApprovalsSection } from "./task-pane/approvals-section.js";
import { TaskPaneAttachmentsSection } from "./task-pane/attachments-section.js";
import { TaskPaneAutomationSection } from "./task-pane/automation-section.js";
import { TaskPaneCommentsSection } from "./task-pane/comments-section.js";
import { TaskPaneCustomFieldsSection } from "./task-pane/custom-fields-section.js";
import { TaskPaneDependenciesSection } from "./task-pane/dependencies-section.js";
import { TaskDescriptionSectionController } from "./task-pane/description-section.js";
import { TaskPaneDevFlowSection } from "./task-pane/dev-flow-section.js";
import { TaskPaneDueChangeSection } from "./task-pane/due-change-section.js";
import { TaskPaneFollowersSection } from "./task-pane/followers-section.js";
import { TaskPaneHeaderController } from "./task-pane/header-actions.js";
import { TaskPaneLeaveGuard, type TaskPaneLeaveDestination } from "./task-pane/leave-dialog.js";
import { TaskPanePlacementsController } from "./task-pane/placements-and-actions.js";
import { TaskPanePropertiesController } from "./task-pane/properties-form.js";
import {
  ReactionBarView,
  TaskReactionsStore,
} from "./task-pane/reactions-bar.js";
import { enhanceFields, type QuickKey } from "./task-pane/quick-fields.js";
import { renderExtraGroups } from "./task-pane/extra-groups.js";
import { renderRelatedSummary } from "./task-pane/related-summary.js";
import { paneWidth } from "./task-pane/pane-width.js";
import { PersonalPriorityField } from "./task-pane/personal-priority.js";
import { TaskPaneRecurrenceSection } from "./task-pane/recurrence-section.js";
import {
  initialTaskPaneState,
  isNewerTaskSnapshot,
} from "./task-pane/state.js";
import { TaskPaneSubtasksSection } from "./task-pane/subtasks-section.js";
import { TaskPaneSyncController } from "./task-pane/sync-controller.js";
import type {
  TaskPaneOptions,
  TaskPaneSectionHost,
  TaskVisit,
} from "./task-pane/types.js";

export type { TaskPaneOptions, TaskPaneState } from "./task-pane/types.js";
export {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  initialTaskPaneState,
} from "./task-pane/state.js";

/**
 * Orchestrates the task detail pane by composing focused controllers for the
 * top bar, editable properties, placements/actions, server/SSE sync, and
 * per-section views.
 */
export class TaskPaneController {
  readonly element: HTMLElement;
  private readonly opts: TaskPaneOptions;
  private readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  private project: ProjectDto;
  private canWrite: boolean;
  private draftDirty = false;
  private editSeq = 0;
  private notice = "";
  private error = "";
  private saving = false;
  private saveRequest: Promise<boolean> | null = null;
  private autosaveTimer?: ReturnType<typeof setTimeout>;
  private saveFailed = false;
  private moving = false;
  private expanded = false;
  private destroyed = false;

  private readonly sectionHost: TaskPaneSectionHost;
  private width?: ReturnType<typeof paneWidth>;
  private readonly priority: PersonalPriorityField;
  private applyingUndo = false;
  private undo: { key: QuickKey; previous: string; version: number } | null = null;
  private readonly header: TaskPaneHeaderController;
  private readonly properties: TaskPanePropertiesController;
  private syncDue?: () => void;
  private readonly placements: TaskPanePlacementsController;
  private readonly sync: TaskPaneSyncController;

  private readonly aiSummarySection: TaskPaneAiSummarySection;
  private readonly dependenciesSection: TaskPaneDependenciesSection;
  private readonly devFlowSection: TaskPaneDevFlowSection;
  private readonly attachmentsSection: TaskPaneAttachmentsSection;
  private readonly followersSection: TaskPaneFollowersSection;
  private readonly reactionsStore: TaskReactionsStore;
  private taskReactionsBar: ReactionBarView | null = null;
  private descriptionSection: TaskDescriptionSectionController | null = null;
  private paneComposingTarget: EventTarget | null = null;
  private readonly commentsSection: TaskPaneCommentsSection;
  private readonly approvalsSection: TaskPaneApprovalsSection;
  private readonly dueChangeSection: TaskPaneDueChangeSection;
  private readonly customFieldsSection: TaskPaneCustomFieldsSection;
  private readonly recurrenceSection: TaskPaneRecurrenceSection;
  private readonly automationSection: TaskPaneAutomationSection;
  private readonly subtasksSection: TaskPaneSubtasksSection;

  private ready: Promise<void>;
  private commentsReady?: Promise<void>;
  private attachmentsReady?: Promise<void>;
  private fieldsReady?: Promise<void>;
  private revealSeq = 0;
  private readonly leaveGuard: TaskPaneLeaveGuard;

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
    this.element.addEventListener("compositionstart", (ev) => {
      this.paneComposingTarget = ev.target;
    });
    const finishComposition = () => {
      if (this.paneComposingTarget) {
        this.paneComposingTarget = null;
        this.scheduleAutosave();
      }
      this.leaveGuard.onMutationSettled();
    };
    this.element.addEventListener("compositionend", finishComposition);
    this.element.addEventListener("focusout", finishComposition);

    this.header = new TaskPaneHeaderController({
      element: this.element,
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      getState: () => this.sync.state,
      canWrite: () => this.canWrite,
      isDeleted: () => this.sync.isLocked(),
      isDestroyed: () => this.destroyed,
      isDraftDirty: () => this.draftDirty,
      saveFailed: () => this.saveFailed || this.sync.conflictVersion !== null,
      isSaving: () => this.saving,
      isMoving: () => this.moving,
      isExpanded: () => this.expanded,
      setExpanded: (expanded) => {
        this.expanded = expanded;
        this.opts.onExpandedChange?.(expanded);
      },
      getDeleteArmed: () => this.placements.getDeleteArmed(),
      getConflictVersion: () => this.sync.conflictVersion,
      hasRemoteUpdate: () => this.sync.remoteUpdate,
      getNotice: () => this.notice,
      getBusyNotice: () => this.leaveGuard?.getBusyNotice(),
      getError: () => this.error,
      setNotice: (message) => {
        this.notice = message;
      },
      setError: (message) => {
        this.error = message;
      },
      save: (complete) => this.save(complete),
      discard: () => this.discardDraft(),
      reloadLatest: () => this.sync.reloadLatest(),
      handleCopy: () => void this.placements.handleCopy(),
      handleDelete: (button) => void this.placements.handleDelete(button),
      openPlacementDialog: (task) => this.placements.openPlacementDialog(task),
    });

    this.properties = new TaskPanePropertiesController({
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      getState: () => this.sync.state,
      canWrite: () => this.canWrite,
      isDeleted: () => this.sync.isLocked(),
      isDestroyed: () => this.destroyed,
      isMoving: () => this.moving,
      isDraftDirty: () => this.draftDirty,
      markDirty: () => this.markDirty(),
      quickChange: key => this.quickChange(key),
      resumeAutosave: () => this.scheduleAutosave(),
    });

    this.placements = new TaskPanePlacementsController({
      element: this.element,
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      getAvailableProjects: () => this.getAvailableProjects(),
      getState: () => this.sync.state,
      canWrite: () => this.canWrite,
      isDeleted: () => this.sync.isLocked(),
      isDestroyed: () => this.destroyed,
      isSaving: () => this.saving,
      isMoving: () => this.moving,
      isDraftDirty: () => this.draftDirty,
      setSaving: (value) => {
        this.saving = value;
        if (!value && !this.destroyed) this.leaveGuard.onMutationSettled();
      },
      setMoving: (value) => {
        this.moving = value;
      },
      getConflictVersion: () => this.sync.conflictVersion,
      setNotice: (message) => {
        this.notice = message;
      },
      setError: (message) => {
        this.error = message;
      },
      renderBanners: () => this.header.renderBanners(),
      setFieldsDisabled: (disabled) => this.setFieldsDisabled(disabled),
      getMoveBlockReason: () => this.leaveGuard.getMoveBlockReason(),
      hasPendingMutation: () => this.leaveGuard.hasPendingMutation(),
      notifyBusy: (key) => this.leaveGuard.notifyBusy(key),
      onMutationSettled: () => this.leaveGuard.onMutationSettled(),
      setContentLocked: (locked) => {
        for (const content of this.element.querySelectorAll<HTMLElement>(
          "[data-task-pane-form-body], [data-task-pane-timeline-section], [data-task-pane-comments]",
        )) content.inert = locked;
      },
      save: (complete, workLog) => this.save(complete, workLog),
      handleFailure: (res) => this.handleFailure(res),
      disableForm: () => this.disableForm(),
      onDeleted: () => {
        this.sync.deleted = true;
        this.disableForm();
      },
      onTaskMoved: (task) => this.handleTaskMoved(task),
    });

    this.sync = new TaskPaneSyncController({
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      setProject: (project, canWrite) => {
        this.project = project;
        this.canWrite = canWrite;
      },
      getAvailableProjects: () => this.getAvailableProjects(),
      canWrite: () => this.canWrite,
      isDestroyed: () => this.destroyed,
      isDraftDirty: () => this.draftDirty,
      isActivelyEditing: () =>
        Boolean(this.descriptionSection?.isEditing()) || this.isPaneComposing() || this.properties.editingDate,
      setDraftDirty: (dirty) => {
        this.draftDirty = dirty;
      },
      setNotice: (message) => {
        this.notice = message;
      },
      setError: (message) => {
        this.error = message;
      },
      getEditSeq: () => this.editSeq,
      renderForm: () => this.renderForm(),
      renderError: () => this.renderError(),
      renderBanners: () => this.header.renderBanners(),
      disableForm: () => this.disableForm(),
      nextMembershipSeq: () => this.placements.nextMembershipSeq(),
      isCurrentMembershipSeq: (seq) =>
        this.placements.isCurrentMembershipSeq(seq),
      updateMemberships: (items) => this.placements.updateMemberships(items),
      setMemberships: (items) => this.placements.setMemberships(items),
      resetMemberships: () => this.placements.resetMemberships(),
      onProjectChanged: () => {
        this.subtasksSection.resetForProjectChange();
        this.followersSection.resetForProjectChange();
      },
      onObservedTask: task => this.priority.observe(task),
      onWriteRevoked: () => {
        this.priority.revoke();
        this.opts.forgetCommentDraft?.();
        this.customFieldsSection.resetDraft();
        this.recurrenceSection.resetDraft();
      },
      onAuthContextChanged: () => {
        this.commentsSection.syncAuthContext();
      },
      onRefreshAllSections: () => {
        this.properties.refreshSections(true);
        void this.customFieldsSection.load(true);
        void this.recurrenceSection.load();
        void this.automationSection.load();
        void this.dependenciesSection.load();
        void this.devFlowSection.load();
        this.properties.ensureCyclesLoaded(true);
        void this.approvalsSection.load();
        void this.dueChangeSection.load();
        void this.followersSection.load();
        void this.reactionsStore.load();
        this.commentsSection.refresh();
      },
      onRefreshCustomFields: (force) => this.customFieldsSection.load(force),
      onReconcileCustomFields: () => this.customFieldsSection.reconcileFromTask(),
      onRefreshRecurrence: () => {
        void this.recurrenceSection.load();
      },
      onRefreshDependencies: () => {
        void this.dependenciesSection.load();
      },
      onRefreshDevFlow: () => {
        void this.devFlowSection.load();
      },
      onRefreshCycles: (force) => this.properties.ensureCyclesLoaded(force),
      onRefreshApprovals: () => {
        void this.approvalsSection.load();
      },
      onRefreshDueChange: () => {
        void this.dueChangeSection.load();
      },
      onRefreshFollowers: () => {
        void this.followersSection.load();
      },
      onRefreshReactions: () => {
        void this.reactionsStore.load();
      },
      onRefreshComments: () => this.commentsSection.refresh(),
      onRefreshSubtasks: () => {
        void this.subtasksSection.load();
      },
      onApplySubtasksFromList: (tasks) =>
        this.subtasksSection.applyFromList(tasks),
      hasDeps: () => this.dependenciesSection.hasDeps(),
      mentionsDepTask: (taskId) => this.dependenciesSection.mentionsTask(taskId),
      hasSubtask: (taskId) => this.subtasksSection.hasSubtask(taskId),
    });

    const host: TaskPaneSectionHost = {
      element: this.element,
      opts: this.opts,
      t: this.t,
      getProject: () => this.project,
      getState: () => this.sync.state,
      canWrite: () => this.canWrite,
      isDeleted: () => this.sync.isLocked(),
      isDestroyed: () => this.destroyed,
      isDraftDirty: () => this.draftDirty,
      isMoving: () => this.moving,
      setError: (message) => {
        this.error = message;
      },
      setNotice: (message) => {
        this.notice = message;
      },
      renderBanners: () => this.header.renderBanners(),
      refreshTimeline: () => this.commentsSection.refresh(),
      onMutationSettled: () => this.leaveGuard.onMutationSettled(),
      uploadAttachment: (input) => this.attachmentsSection.uploadFromEditor(input),
      syncFromServer: () => this.sync.syncFromServer(),
      applyCustomFieldsSaved: (
        submittedTaskVersion,
        nextTaskVersion,
        customFields,
      ) =>
        this.sync.applyCustomFieldsSaved(
          submittedTaskVersion,
          nextTaskVersion,
          customFields,
        ),
      onSectionMetaChanged: () => this.updateGroupBadges(),
    };

    this.sectionHost = host;
    this.priority = new PersonalPriorityField(host);
    this.aiSummarySection = new TaskPaneAiSummarySection(host);
    this.dependenciesSection = new TaskPaneDependenciesSection(host);
    this.devFlowSection = new TaskPaneDevFlowSection(host);
    this.attachmentsSection = new TaskPaneAttachmentsSection(host);
    this.followersSection = new TaskPaneFollowersSection(host);
    this.reactionsStore = new TaskReactionsStore({
      taskId: options.taskId,
      getWorkspaceId: () => this.project.workspaceId,
      canWrite: () => this.canWrite,
      isDeleted: () => this.sync.isLocked(),
      isDestroyed: () => this.destroyed,
      t: this.t,
      onError: (msg) => {
        this.error = msg;
        this.header.renderBanners();
      },
    });
    this.commentsSection = new TaskPaneCommentsSection(
      host,
      this.reactionsStore,
    );
    this.approvalsSection = new TaskPaneApprovalsSection(host);
    this.dueChangeSection = new TaskPaneDueChangeSection(host);
    this.customFieldsSection = new TaskPaneCustomFieldsSection(host);
    this.recurrenceSection = new TaskPaneRecurrenceSection(host);
    this.automationSection = new TaskPaneAutomationSection(host);
    this.subtasksSection = new TaskPaneSubtasksSection(host);
    this.leaveGuard = new TaskPaneLeaveGuard({
      pane: this.element,
      t: this.t,
      comments: this.commentsSection,
      discardComment: () => this.opts.forgetCommentDraft?.(),
      explicitActions: [this.subtasksSection, this.approvalsSection, this.dueChangeSection],
      saveableSections: [this.customFieldsSection, this.recurrenceSection],
      pendingMutations: [this.attachmentsSection, this.placements, this.priority, this.followersSection, this.dependenciesSection],
      form: {
        hasUnsavedChanges: () => this.draftDirty || this.properties.editingDate,
        hasPendingMutation: () => this.saving || this.moving,
        saveDraftForLeave: async () => await this.save() && !this.draftDirty,
      },
      isComposing: () => this.isPaneComposing(),
      canWrite: () => !this.destroyed && this.canWrite && !this.sync.isLocked(),
      canSave: () => this.sync.conflictVersion === null,
      renderBanners: () => this.header.renderBanners(),
      focusPane: () => this.focusHeading(),
    });

    this.renderLoading();
    this.ready = this.load();
  }

  private getAvailableProjects(): ProjectDto[] {
    return this.opts.getProjects?.() ?? this.opts.projects;
  }

  async revealMatch(match: { kind: string; id: string }): Promise<void> {
    const seq = ++this.revealSeq;
    await this.ready;
    const comment = match.kind === "comment";
    const attachment = match.kind === "attachment";
    await (comment
      ? this.commentsReady
      : attachment
        ? this.attachmentsReady
        : this.fieldsReady);
    if (this.destroyed || this.sync.isLocked() || seq !== this.revealSeq) return;
    if (comment) return this.commentsSection.revealComment(match.id);
    const key = attachment ? "data-attachment-id" : "data-task-cf-input";
    const target = this.element.querySelector<HTMLElement>(
      "[" + key + '="' + CSS.escape(match.id) + '"]',
    );
    if (!target) return;
    for (let parent = target.parentElement; parent; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    target.tabIndex = target.tabIndex < 0 ? -1 : target.tabIndex;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
    target.dataset.searchHit = match.kind;
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      target.animate(
        [
          { backgroundColor: "rgba(90,150,255,.24)" },
          { backgroundColor: "transparent" },
        ],
        1800,
      );
    }
  }

  setAiTaskSummaryEnabled(enabled: boolean): void {
    this.aiSummarySection.setEnabled(enabled);
  }

  isPaneComposing(): boolean {
    return (
      this.paneComposingTarget !== null && this.paneComposingTarget instanceof Node &&
      this.paneComposingTarget.isConnected
    );
  }

  destroy(): void {
    clearTimeout(this.autosaveTimer);
    this.destroyed = true;
    this.closeQuickPicker();
    this.width?.destroy();
    this.leaveGuard.destroy();
    this.paneComposingTarget = null;
    this.aiSummarySection.destroy();
    this.attachmentsSection.destroy();
    this.placements.destroy();
    this.header.destroy();
    this.dueChangeSection.destroy();
    this.sync.clearPending();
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
    return this.leaveGuard.hasUnsavedChanges();
  }

  blocksNavigation(): boolean {
    return this.leaveGuard.blocksNavigation();
  }

  canChangeView(): boolean {
    return this.leaveGuard.canChangeView();
  }

  focusHeading(): void {
    (this.element.querySelector<HTMLElement>("[data-task-pane-heading]") ?? this.element)
      .focus({ preventScroll: true });
  }

  confirmLeave(destination: TaskPaneLeaveDestination = "close", sessionDrafts = false): Promise<boolean> | null {
    const confirm = () => this.leaveGuard.confirm(destination, sessionDrafts);
    if (!this.saveRequest && (!this.draftDirty || this.saveFailed || this.sync.conflictVersion !== null)) {
      return confirm();
    }
    return this.flushEdits().then(saved => saved && !this.destroyed && (confirm() ?? true));
  }

  // A switch requested while typing must wait for the submitted version.
  // If the user resumes editing during that wait, keep the pane open.
  async flushEdits(): Promise<boolean> {
    const seq = this.editSeq;
    if (this.saveRequest && !await this.saveRequest) return false;
    if (this.destroyed || this.editSeq !== seq || this.isPaneComposing() || this.properties.editingDate) return false;
    if (!this.draftDirty) return true;
    if (this.saveFailed || this.sync.conflictVersion !== null) return false;
    return await this.save() && !this.draftDirty && !this.destroyed;
  }

  suspendForRelated(afterConfirmation = false): TaskVisit | null {
    const state = this.sync.state;
    const fields = this.properties.fields;
    if (!state || !fields || this.sync.isLocked()) return null;
    if (!afterConfirmation && (!this.leaveGuard.canSuspend() ||
        fields.start.validity.badInput || fields.due.validity.badInput)) return null;
    if (!afterConfirmation) this.commentsSection.prepareKeepDraft()?.();
    return {
      taskId: state.task.id,
      projectId: this.project.id,
      scrollTop: this.element.scrollTop,
      groups: [...this.element.querySelectorAll<HTMLDetailsElement>("[data-pane-group][open]")]
        .map(group => group.dataset.paneGroup!),
      commentsOnly: this.commentsSection.getCommentsOnly(),
    };
  }

  syncFromServer(): Promise<void> {
    return this.sync.syncFromServer();
  }

  reconcileTask(task: TaskDto | null, projectTasks?: readonly TaskDto[]): void {
    this.sync.reconcileTask(task, projectTasks);
  }

  handleRealtimeEvent(event: RealtimeChangeEventDto): void {
    this.sync.handleRealtimeEvent(event);
  }

  updateNavigation(): void {
    this.header.updateNavigation();
  }

  refreshSections(forceReload = false): void {
    this.properties.refreshSections(forceReload);
  }

  refreshMemberships(): Promise<void> {
    return this.placements.refreshMemberships();
  }

  private async load(): Promise<void> {
    const res = await getTask(this.opts.taskId);
    if (this.destroyed) return;
    if (!res.ok) {
      const denied = res.status === 401 || res.status === 403 || res.status === 404;
      if (denied) {
        this.opts.visit = undefined;
        this.opts.forgetCommentDraft?.();
      }
      this.sync.clearPending();
      this.error =
        res.code === "NOT_FOUND"
          ? this.t("error.notFound")
          : this.t("taskPane.loadError");
      this.renderError(!denied);
      return;
    }
    this.error = "";
    const bound = this.sync.rebindProject(res.data.task.effectiveProjectId);
    if (!bound.ok) {
      this.opts.visit = undefined;
      this.opts.forgetCommentDraft?.();
      this.sync.clearPending();
      this.error = this.t("error.notFound");
      this.renderError();
      return;
    }
    this.sync.syncSeq += 1;
    this.sync.recordObservedTask(res.data.task);
    this.placements.setMemberships(res.data.memberships ?? []);
    const visit = this.opts.visit;
    this.opts.visit = undefined;
    if (visit && visit.projectId === this.project.id) {
      this.commentsSection.setCommentsOnly(visit.commentsOnly);
    }
    this.priority.initialize(res.data.personalPriority);
    this.sync.state = initialTaskPaneState(res.data.task);
    this.renderForm(visit);
    void this.subtasksSection.load();
    void this.followersSection.load();
    void this.reactionsStore.load();
    this.attachmentsReady = this.attachmentsSection.load();
    this.fieldsReady = this.customFieldsSection.load();
    void this.recurrenceSection.load();
    void this.automationSection.load();
    void this.dependenciesSection.load();
    void this.devFlowSection.load();
    this.properties.ensureCyclesLoaded();
    void this.approvalsSection.load();
    void this.dueChangeSection.load();
    this.commentsReady = this.commentsSection.mount();
    const queued = this.sync.pendingRealtimeEvents;
    this.sync.pendingRealtimeEvents = [];
    for (const event of queued) {
      if (this.destroyed) return;
      this.sync.handleRealtimeEvent(event);
    }
    const needsSync = this.sync.pendingSyncAfterLoad;
    this.sync.pendingSyncAfterLoad = false;
    if (needsSync && !this.destroyed && !this.sync.isLocked()) {
      void this.sync.syncFromServer();
    }
  }

  private backButton() {
    return el("button", {
      cls: "prood-icon-btn", text: "←", attrs: { "data-quick-back": true,
        "aria-label": this.t("taskPane.quick.back"), title: this.t("taskPane.quick.back") },
      on: { click: () => this.opts.onBack?.() },
    });
  }

  private renderLoading(): void {
    this.element.replaceChildren(
      this.header.closeButton(),
      el("p", { cls: "prood-count", text: this.t("auth.loading") }),
    );
  }

  private renderError(retry = false): void {
    this.descriptionSection?.destroy();
    this.descriptionSection = null;
    this.taskReactionsBar?.destroy();
    this.taskReactionsBar = null;
    this.element.replaceChildren(
      el(
        "div",
        { cls: "prood-task-pane-inner" },
        this.opts.onBack ? this.backButton() : null,
        this.header.closeButton(),
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-error": true },
          text: this.error,
        }),
        retry ? el("button", {
          cls: "prood-btn-secondary", text: this.t("workbench.retry"),
          attrs: { "data-task-pane-retry": true },
          on: { click: () => {
            this.renderLoading();
            this.ready = this.load();
          } },
        }) : null,
      ),
    );
  }

  private scheduleAutosave(): void {
    clearTimeout(this.autosaveTimer);
    if (this.destroyed || !this.draftDirty || this.saveFailed || this.saveRequest ||
        this.isPaneComposing() || this.properties.editingDate || this.sync.conflictVersion !== null) return;
    this.autosaveTimer = setTimeout(() => {
      if (!this.destroyed && this.draftDirty && !this.saving && !this.moving &&
          !this.isPaneComposing() && !this.properties.editingDate && this.sync.conflictVersion === null) {
        void this.save();
      }
    }, 600);
  }

  private markDirty(): void {
    this.undo = null;
    this.element.querySelector("[data-quick-undo]")?.remove();
    this.editSeq += 1;
    this.draftDirty = true;
    this.saveFailed = false;
    this.scheduleAutosave();
    this.header.syncDirtyBar();
    this.header.syncCompletion();
  }

  private discardDraft(): void {
    if (this.saving || this.sync.isLocked()) return;
    if (this.sync.conflictVersion !== null) {
      void this.sync.reloadLatest();
      return;
    }
    this.draftDirty = false;
    this.descriptionSection?.destroy();
    this.descriptionSection = null;
    this.paneComposingTarget = null;
    this.error = "";
    this.notice = "";
    if (
      this.sync.latestObservedTask &&
      this.sync.state &&
      isNewerTaskSnapshot(this.sync.latestObservedTask, this.sync.state.task)
    ) {
      const prevState = this.sync.state;
      this.sync.applyReconciledTask(this.sync.latestObservedTask);
      if (this.sync.state === prevState) {
        this.sync.remoteUpdate = false;
        this.renderForm();
      }
      return;
    }
    this.sync.remoteUpdate = false;
    this.sync.conflictVersion = null;
    this.renderForm();
  }

  private handleTaskMoved(task: TaskDto): void {
    this.sync.syncSeq += 1;
    this.sync.recordObservedTask(task);
    const effectiveTask = this.sync.newestKnownTask(task);
    this.notice = this.t("taskPane.moved");
    this.opts.onTaskSaved(effectiveTask, true);
    if (this.destroyed) return;
    const bound = this.sync.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.error = this.t("error.notFound");
      this.renderError();
      return;
    }
    this.sync.state = initialTaskPaneState(effectiveTask);
    this.draftDirty = false;
    this.sync.remoteUpdate = false;
    if (bound.changed) {
      this.customFieldsSection.reconcileFromTask();
    }
    this.renderForm();
    if (bound.changed) {
      void this.subtasksSection.load();
    }
  }

  private renderForm(visit?: TaskVisit): void {
    const task = this.sync.state?.task;
    if (!task) return;
    const scrollTop = this.element.scrollTop;
    this.paneComposingTarget = null;
    this.header.closeMoreMenu();
    this.closeQuickPicker();
    this.placements.resetDeleteArmed();
    const readOnly = !this.canWrite || this.sync.isLocked();
    const fieldsLocked = readOnly || this.moving;

    const { fields, comparison, isEffectivelyComplete } =
      this.properties.createFields(task, fieldsLocked);
    const {
      title,
      description,
      status,
      assignee,
      due,
      completedAt,
    } = fields;

    const deleteButton =
      this.canWrite && !this.sync.isLocked()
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
        this.placements.handleDelete(deleteButton),
      );
    }

    const copyButton =
      this.canWrite && !this.sync.isLocked()
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: fieldsLocked,
            attrs: { "data-task-pane-copy": true },
            text: this.t("taskPane.copy"),
            on: { click: () => void this.placements.handleCopy() },
          })
        : null;

    const moveForm =
      this.canWrite && !this.sync.isLocked()
        ? this.placements.renderMoveForm()
        : null;

    const topBar = this.header.renderTopBar({
      task,
      title,
      status,
      readOnly,
      fieldsLocked,
      isEffectivelyComplete,
      hasCopyAction: copyButton !== null,
      hasMoveForm: moveForm !== null,
      hasDeleteAction: deleteButton !== null,
    });

    if (this.opts.onBack) topBar.querySelector(".prood-task-pane-context")?.prepend(this.backButton());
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
                (this.opts.onOpenRelated ?? this.opts.onOpenTask)(task.parentTaskId);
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
      this.canWrite && !this.sync.isLocked()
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
      this.width?.destroy();
      this.width = paneWidth(this.element, this.opts);
      this.element.replaceChildren(this.width.element, inner);
    }

    // Keep navigation and pending edits reachable even while reading the timeline.
    inner.querySelector(":scope > .prood-pane-top")?.remove();
    inner.prepend(topBar);

    this.descriptionSection?.destroy();
    this.descriptionSection = new TaskDescriptionSectionController({
      textarea: description,
      t: this.t,
      getLocale: () => this.opts.i18n.getLocale(),
      getWorkspaceId: () => this.project.workspaceId,
      getProjectId: () => this.project.id,
      getTaskId: () => this.opts.taskId,
      uploadAttachment: this.attachmentsSection.uploadFromEditor,
      isReadOnly: () => !this.canWrite || this.sync.isLocked() || this.moving,
      isDestroyed: () => this.destroyed,
      onNotice: (msg) => {
        this.notice = msg;
        this.header.renderBanners();
      },
      onError: (msg) => {
        this.error = msg;
        this.header.renderBanners();
      },
    });

    this.taskReactionsBar?.destroy();
    this.taskReactionsBar = new ReactionBarView({
      store: this.reactionsStore,
      canWrite: () => this.canWrite && !this.sync.isLocked(),
      t: this.t,
    });

    const dueField = this.properties.dateField(
      "due",
      due,
      this.t("taskPane.dueOn"),
      this.t("taskPane.clearDue"),
      readOnly,
      fieldsLocked,
    );
    const overdue = el("span", {
      id: "prood-task-pane-overdue",
      cls: "prood-task-pane-overdue",
      attrs: { "aria-hidden": true, hidden: true },
      text: this.t("filter.due.overdue"),
    });
    dueField.querySelector("label")?.append(overdue);
    const syncDue = () => {
      const today = this.opts.today?.() ?? new Date().toISOString().slice(0, 10);
      const isOverdue = Boolean(due.value && due.value < today && !isEffectivelyComplete());
      dueField.dataset.overdue = String(isOverdue);
      overdue.hidden = !isOverdue;
      if (isOverdue) overdue.textContent = this.t("taskPane.quick.overdue", {
        days: Math.round((Date.parse(today) - Date.parse(due.value)) / 86400000),
      });
      if (isOverdue) {
        due.setAttribute("aria-describedby", overdue.id);
      } else {
        due.removeAttribute("aria-describedby");
      }
    };
    this.syncDue = syncDue;
    syncDue();
    for (const control of [due, completedAt]) {
      control.addEventListener("input", syncDue);
      control.addEventListener("change", syncDue);
    }

    const formNodes: Array<Node | null> = [
      this.sync.deleted && this.canWrite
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
      task.triageState !== "none"
        ? el("span", {
            cls: "prood-triage-badge",
            attrs: { "data-task-pane-triage-badge": task.triageState },
            text: this.t(`devFlow.triage.state.${task.triageState}`),
          })
        : null,
      el("div", {
        attrs: { "data-task-pane-ai-summary-host": true, hidden: true },
      }),
      el(
        "div",
        {
          cls: "prood-pane-properties",
          attrs: { "data-task-pane-primary-grid": "true" },
        },
        fieldGroup(
          "prood-task-pane-assignee",
          this.t("taskPane.assignee"),
          assignee,
        ),
        dueField,
        this.priority.render(task),
      ),
      el("div", { attrs: { "data-quick-alerts": true } }),
      this.descriptionSection.element,
      el("section", {
        cls: "prood-task-pane-section prood-inline-subtasks",
        attrs: { "data-subtask-drop": subtaskForm ? task.id : undefined, "aria-label": this.t("taskPane.subtasks") },
      },
        el("div", { cls: "prood-subtask-heading" },
          el("h2", { cls: "prood-view-subtitle", text: this.t("taskPane.subtasks") }),
          subtaskForm ? el("button", {
            type: "button", cls: "prood-icon-btn", text: "＋",
            attrs: { "aria-label": this.t("taskPane.addSubtask"), "data-subtask-add": true },
            on: { click: () => subtaskForm.querySelector<HTMLInputElement>("[data-task-pane-subtask-title]")?.focus() },
          }) : null,
        ),
        subtaskList, subtaskForm,
      ),
      el("div", { cls: "prood-task-social" },
        this.taskReactionsBar.element,
        el("div", {
          cls: "prood-pane-followers",
          attrs: {
            "data-task-pane-followers": true,
            role: "region",
            "aria-label": this.t("taskPane.followers"),
          },
        }),
      ),
      el("div", { attrs: { "data-quick-links": true } }),
      typeof location !== "undefined" &&
        task.description?.startsWith(location.origin + "/?workspace=")
        ? el("a", {
            text: this.t("personal.source"),
            attrs: {
              href: task.description,
              target: "_blank",
              rel: "noopener noreferrer",
              "data-task-source": true,
            },
          })
        : null,
      renderExtraGroups({
        task, fields, comparison, formBody, readOnly, fieldsLocked,
        attachmentList, attachmentUpload, deleteButton, copyButton, moveForm,
        canWrite: this.canWrite, t: this.t, properties: this.properties, placements: this.placements,
      }),
    ];
    formBody.replaceChildren(
      ...formNodes.filter((node): node is Node => node !== null),
    );
    this.header.renderBanners();
    enhanceFields(this.sectionHost, fields, task);
    const priority = this.element.querySelector<HTMLElement>(".prood-quick-priority");
    if (priority) priority.hidden = assignee.value !== this.opts.currentUserId;
    this.renderUndo();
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
    this.updateGroupBadges();
    this.commentsSection.renderActionsHost();
    this.commentsSection.attachSlot();
    void this.properties.populateAssignees();
    this.properties.ensureSectionsLoaded();
    if (visit?.projectId === this.project.id) {
      for (const group of this.element.querySelectorAll<HTMLDetailsElement>("[data-pane-group]")) {
        group.open = visit.groups.includes(group.dataset.paneGroup!);
      }
      this.restoreScroll(visit.scrollTop);
    } else this.element.scrollTop = scrollTop;
  }

  private restoreScroll(target: number) {
    if (!target) return;
    const pane = this.element;
    pane.scrollTop = target;
    if (typeof ResizeObserver === "undefined") return;
    const inner = pane.querySelector(".prood-task-pane-inner");
    if (!inner) return;
    const controller = new AbortController();
    const observer = new ResizeObserver(() => { pane.scrollTop = target; });
    const stop = () => { observer.disconnect(); controller.abort(); };
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      pane.addEventListener(type, stop, { signal: controller.signal, once: true });
    }
    observer.observe(inner);
    setTimeout(stop, 1800);
  }

  private updateGroupBadges(): void {
    if (typeof document === "undefined") return;
    const task = this.sync.state?.task;
    if (!task) return;
    const fieldsCount =
      this.customFieldsSection.getFilledCount() +
      (this.recurrenceSection.hasActiveRule() ? 1 : 0) +
      this.devFlowSection.getGithubLinkCount() +
      (task.startOn ? 1 : 0) +
      (task.sectionId ? 1 : 0) +
      (task.estimateHours != null ? 1 : 0) +
      (task.actualHours != null ? 1 : 0) +
      (task.cycleId ? 1 : 0) +
      (task.taskKind === "milestone" ? 1 : 0) +
      (task.progress > 0 ? 1 : 0) +
      (task.completedAt ? 1 : 0);
    const requestsCount =
      Math.max(this.approvalsSection.getPendingCount(), task.approvalStatus === "pending" ? 1 : 0) +
      this.dueChangeSection.getActiveCount();
    const relatedCount =
      this.attachmentsSection.getCount() +
      this.dependenciesSection.getCount();
    const apply = (key: "fields" | "related" | "requests", count: number) => {
      const group = this.element.querySelector<HTMLDetailsElement>(
        `[data-pane-group="${key}"]`,
      );
      if (group) {
        if (key === "requests" && count > 0 && group.dataset.hasItems !== "true") {
          group.open = true;
        }
        group.dataset.hasItems = count > 0 ? "true" : "false";
      }
      const badge = this.element.querySelector<HTMLElement>(
        `[data-pane-group-badge="${key}"]`,
      );
      if (badge) {
        badge.textContent = String(count);
        badge.hidden = count === 0;
      }
    };
    renderRelatedSummary(this.sectionHost, task, this.dependenciesSection,
      this.approvalsSection.getPendingCount() > 0 ||
        task.approvalStatus === "pending" || this.dueChangeSection.hasPendingApproval());
    apply("fields", fieldsCount);
    apply("related", relatedCount);
    apply("requests", requestsCount);
    const blockerBadge = this.element.querySelector<HTMLElement>("[data-task-pane-blockers]");
    if (blockerBadge) {
      const count = this.dependenciesSection.getBlockerCount();
      blockerBadge.hidden = count === 0;
      blockerBadge.textContent = this.t("taskPane.blockersCount", { count });
    }
  }

  private handleFailure(res: {
    code: string;
    messageKey: string;
    currentVersion?: number;
  }): void {
    if (res.code === "VERSION_CONFLICT") {
      const latestVersion =
        res.currentVersion ?? this.sync.state?.baseVersion ?? 0;
      this.sync.applyConflict(latestVersion);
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
    this.header.renderBanners();
  }

  private setFieldsDisabled(disabled: boolean): void {
    this.properties.setDisabled(disabled);
    for (const selector of [
      "[data-task-pane-complete-toggle]",
      "[data-task-pane-clear-start]",
      "[data-task-pane-clear-due]",
      "[data-task-pane-discard]",
      "[data-task-pane-save]",
      "[data-task-pane-copy]",
      "[data-task-pane-delete]",
      "[data-task-pane-move-project]",
      "[data-work-add]",
      "[data-work-details]",
    ]) {
      const control = this.element.querySelector<
        HTMLButtonElement | HTMLSelectElement
      >(selector);
      if (control) control.disabled = disabled;
    }
    this.subtasksSection.setDisabled(disabled);
    this.descriptionSection?.syncReadOnly();
  }

  private quickField(key: QuickKey) {
    const fields = this.properties.fields;
    return fields && (key === "statusId" ? fields.status : key === "assigneeId" ? fields.assignee : fields.due);
  }

  private closeQuickPicker() {
    const picker = this.element.querySelector<HTMLDialogElement>("[data-quick-picker]");
    picker?.close();
    picker?.remove();
  }

  private lockQuickFields(value: boolean) {
    for (const control of this.element.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(
      "[data-quick-status], [data-quick-person], [data-quick-calendar], [data-task-pane-status], [data-task-pane-assignee], [data-task-pane-due], [data-task-pane-clear-due]",
    )) control.disabled = value || !this.canWrite || this.moving;
  }

  private quickChange(key: QuickKey) {
    const state = this.sync.state;
    const field = this.quickField(key);
    if (!field || !state || this.destroyed || this.sync.isLocked() || !this.canWrite || this.moving) return;
    const priority = this.element.querySelector<HTMLElement>(".prood-quick-priority");
    if (priority && key === "assigneeId") priority.hidden = field.value !== this.opts.currentUserId;
    const stage = this.draftDirty || this.saving || this.sync.remoteUpdate ||
      this.sync.conflictVersion !== null || this.isPaneComposing();
    if (!stage && !field.validity.badInput && (field.value || null) === state.task[key]) return;
    this.markDirty();
    if (!stage && !field.validity.badInput) void this.save(undefined, undefined, key, this.applyingUndo);
  }

  private renderUndo() {
    const undo = this.undo;
    if (!undo || this.sync.state?.baseVersion !== undo.version || !this.canWrite || this.sync.isLocked()) return;
    const banner = this.element.querySelector("[data-task-pane-banners] .prood-status-banner");
    banner?.append(el("button", {
      cls: "prood-link-btn", text: this.t("complete.undo"), attrs: { "data-quick-undo": undo.key },
      on: { click: () => {
        const field = this.quickField(undo.key);
        if (this.undo !== undo || !field || field.disabled || this.saving || this.draftDirty ||
            this.sync.state?.baseVersion !== undo.version || this.sync.remoteUpdate) return;
        if (field instanceof HTMLSelectElement && ![...field.options].some(o => o.value === undo.previous)) {
          this.error = this.t("taskPane.saveError");
          this.header.renderBanners();
          return;
        }
        field.value = undo.previous;
        this.applyingUndo = true;
        try { field.dispatchEvent(new Event("change", { bubbles: true })); }
        finally { this.applyingUndo = false; }
      } },
    }));
  }

  private save(
    complete?: boolean,
    workLog?: UpdateTaskRequest["workLog"],
    quick?: QuickKey,
    undoing = false,
  ): Promise<boolean> {
    if (this.destroyed || this.saving || this.saveRequest || this.moving || this.properties.editingDate) return Promise.resolve(false);
    clearTimeout(this.autosaveTimer);
    const submittedSeq = this.editSeq;
    this.saveRequest = this.submitTask(complete, workLog, quick, undoing).then(saved => {
      this.saveRequest = null;
      if (!this.destroyed) {
        // A failed autosave belongs to its submitted snapshot. Never loop
        // on the same draft or retry an explicit action or a conflict.
        const newerDraft = this.editSeq !== submittedSeq && complete === undefined && !workLog && !quick &&
          this.canWrite && !this.sync.isLocked() && this.sync.conflictVersion === null;
        this.saveFailed = !saved && this.draftDirty && !newerDraft;
        this.header.syncDirtyBar();
        this.header.syncCompletion();
        if (saved || newerDraft) this.scheduleAutosave();
      }
      return saved;
    });
    return this.saveRequest;
  }

  private async submitTask(
    complete?: boolean,
    workLog?: UpdateTaskRequest["workLog"],
    quick?: QuickKey,
    undoing = false,
  ): Promise<boolean> {
    if (
      !this.sync.state ||
      !this.properties.fields ||
      this.saving ||
      this.sync.isLocked() ||
      !this.canWrite
    ) {
      return false;
    }
    const autosave = complete === undefined && !workLog && !quick;
    const built = this.properties.buildTaskPatch(complete, workLog);
    if (!built.ok) {
      this.error = this.t(built.errorKey ?? "taskPane.saveError");
      this.header.renderBanners();
      if (built.field && !autosave) {
        const group = built.field.closest("details");
        if (group) group.open = true;
        if (built.errorKey) {
          built.field.focus();
        } else {
          built.field.reportValidity();
        }
      }
      return false;
    }
    const { submittedStatus, submittedTimestamp } = built;
    const before = this.sync.state.task;
    const patch: UpdateTaskRequest = quick
      ? { [quick]: built.patch[quick] ?? null, expectedVersion: this.sync.state.baseVersion }
      : built.patch;
    this.undo = null;
    this.element.querySelector("[data-quick-undo]")?.remove();
    if (quick) this.lockQuickFields(true);

    this.saving = true;
    this.error = "";
    this.notice = "";
    const saveEditSeq = this.editSeq;
    this.header.syncDirtyBar();
    this.header.syncCompletion();
    const submit = () => updateTask(this.opts.taskId, patch);
    const res =
      complete !== undefined && this.opts.feedback
        ? await this.opts.feedback.run(before, submit, {
            pane: true,
            withEdits: this.draftDirty,
            retry: () =>
              this.element
                .querySelector<HTMLButtonElement>(
                  "[data-task-pane-complete-toggle]",
                )
                ?.click(),
          })
        : await submit();
    this.saving = false;
    if (quick && !this.destroyed && !this.sync.isLocked()) this.lockQuickFields(false);
    if (!this.destroyed) this.leaveGuard.onMutationSettled();
    this.header.syncCompletion();
    if (this.destroyed) return false;
    if (!res.ok) {
      this.handleFailure(res);
      if (quick && this.editSeq === saveEditSeq && document.activeElement === document.body) {
        this.quickField(quick)?.focus({ preventScroll: true });
      }
      return false;
    }
    if (this.sync.isLocked()) {
      this.disableForm();
      return true;
    }
    const prevProjectId = this.sync.state.task.effectiveProjectId;
    const hasPostSubmitEdits = this.editSeq !== saveEditSeq;
    this.sync.syncSeq += 1;
    this.sync.recordObservedTask(res.data.task);
    const newerRemote =
      this.sync.latestObservedTask &&
      isNewerTaskSnapshot(this.sync.latestObservedTask, res.data.task)
        ? this.sync.latestObservedTask
        : null;
    const effectiveTask = newerRemote ?? res.data.task;
    this.sync.state = {
      ...initialTaskPaneState(hasPostSubmitEdits ? res.data.task : effectiveTask),
      isDirty: hasPostSubmitEdits,
      remoteUpdate: hasPostSubmitEdits && newerRemote !== null,
    };
    this.draftDirty = hasPostSubmitEdits;
    this.sync.remoteUpdate = hasPostSubmitEdits && newerRemote !== null;
    this.sync.conflictVersion = null;
    this.notice = res.data.nextRecurringTask
      ? this.t("taskPane.recurrence.nextSpawned", {
          title: res.data.nextRecurringTask.title,
        })
      : autosave ? "" : this.t("taskPane.saved");
    if (quick && !undoing && !hasPostSubmitEdits && !newerRemote && !res.data.nextRecurringTask &&
        before.approvalStatus !== "pending" && effectiveTask.approvalStatus !== "pending" &&
        !this.dueChangeSection.hasPendingApproval() && !this.recurrenceSection.hasActiveRule() &&
        before.completedAt === effectiveTask.completedAt) {
      this.undo = { key: quick, previous: before[quick] ?? "", version: effectiveTask.version };
    }
    this.opts.onTaskSaved(
      effectiveTask,
      effectiveTask.effectiveProjectId !== prevProjectId,
    );
    if (res.data.nextRecurringTask) {
      void this.recurrenceSection.load();
      this.opts.onNextRecurringTaskCreated?.(res.data.nextRecurringTask);
    }
    if (this.destroyed) return true;
    // Keep the live controls, selection and Nobita undo stack during autosave.
    const editing = this.descriptionSection?.isEditing() || this.properties.editingDate ||
      (quick && (this.element.ownerDocument.activeElement === this.properties.fields.title ||
        this.element.querySelector("[data-task-pane-subtask-form]:focus-within, [data-quick-picker][open]")));
    if (hasPostSubmitEdits || (!newerRemote && (autosave || editing))) {
      if (complete !== undefined || quick === "statusId" || autosave) {
        if (this.properties.fields.completedAt.value === submittedTimestamp) {
          this.properties.fields.completedAt.value =
            effectiveTask.completedAt ?? "";
          // A retained form receives no input event for a programmatic change.
          this.syncDue?.();
        }
        if (this.properties.fields.status.value === submittedStatus) {
          this.properties.fields.status.value = effectiveTask.statusId ?? "";
          syncChoiceColor(this.properties.fields.status);
        }
        this.header.syncCompletion();
      }
      if (before.assigneeId !== effectiveTask.assigneeId &&
          effectiveTask.assigneeId === this.opts.currentUserId && !this.element.querySelector(".prood-quick-priority")) {
        const priority = this.priority.render(effectiveTask);
        if (priority) this.element.querySelector("[data-task-pane-primary-grid]")?.append(priority);
      }
      this.header.syncVersion();
      this.updateGroupBadges();
      this.header.renderBanners();
      this.renderUndo();
      return true;
    }
    const bound = this.sync.rebindProject(effectiveTask.effectiveProjectId);
    if (!bound.ok) {
      this.error = this.t("error.notFound");
      this.renderError();
      return true;
    }
    if (bound.changed) {
      this.customFieldsSection.reconcileFromTask();
    }
    this.renderForm();
    if (quick && (document.activeElement === document.body || document.activeElement === this.element)) {
      this.quickField(quick)?.focus({ preventScroll: true });
    }
    if (complete !== undefined && document.activeElement === document.body) {
      this.element
        .querySelector<HTMLButtonElement>("[data-task-pane-complete-toggle]")
        ?.focus({ preventScroll: true });
    }
    if (bound.changed) {
      void this.subtasksSection.load();
    }
    void this.followersSection.load();
    return true;
  }

  private disableForm(): void {
    this.priority.revoke();
    this.closeQuickPicker();
    this.opts.forgetCommentDraft?.();
    this.header.closeMoreMenu();
    this.dueChangeSection.clearPoll();
    for (const control of this.element.querySelectorAll<
      | HTMLInputElement
      | HTMLTextAreaElement
      | HTMLSelectElement
      | HTMLButtonElement
    >("input, textarea, select, button")) {
      if (control.hasAttribute("data-quick-back")) continue;
      if (control.hasAttribute("data-task-pane-close")) continue;
      if (control.hasAttribute("data-task-pane-reload-latest")) continue;
      if (control.hasAttribute("data-task-pane-expand")) continue;
      control.disabled = true;
    }
    this.header.syncDirtyBar();
    this.descriptionSection?.syncReadOnly();
    this.taskReactionsBar?.render();
    this.commentsSection.clearActionPanels();
    this.commentsSection.renderActionsHost();
    this.commentsSection.setReadonly(true);
    this.header.renderBanners();
  }
}
