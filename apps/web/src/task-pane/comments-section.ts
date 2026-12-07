import type { TaskCommentId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import { deleteTaskComment, updateTaskComment } from "../task-api.js";
import { getTheme } from "../theme.js";
import type { TaskPaneSectionHost, TaskTimelineHandle } from "./types.js";

async function loadTaskTimelineFeature() {
  return import("@prood/feature-task-timeline/browser");
}

/** Manages the lazy-loaded TimelineKit comments/activity view and edit/delete action panels. */
export class TaskPaneCommentsSection {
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

  constructor(private readonly host: TaskPaneSectionHost) {}

  destroy(): void {
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.taskTimeline?.destroy();
    this.taskTimeline = null;
  }

  hasUnsavedChanges(): boolean {
    const hasCommentEdit =
      this.editingCommentId !== null &&
      this.commentEditDraft !== this.editingCommentOriginalBody;
    return (
      this.taskTimelineDraftPresent ||
      (this.taskTimeline?.hasDraft() ?? false) ||
      hasCommentEdit
    );
  }

  syncAuthContext(): void {
    this.taskTimeline?.setAuthContext({
      readonly: !this.host.canWrite() || this.host.isDeleted(),
    });
  }

  setReadonly(readonly: boolean): void {
    this.taskTimeline?.setReadonly(readonly);
  }

  async mount(): Promise<void> {
    if (
      this.host.isDestroyed() ||
      this.host.isDeleted() ||
      !this.host.getState() ||
      this.taskTimeline !== null ||
      this.taskTimelineLoading
    ) {
      return;
    }
    this.taskTimelineLoading = true;
    this.taskTimelineLoadError = "";
    this.attachSlot();
    try {
      const mod = await loadTaskTimelineFeature();
      if (
        this.host.isDestroyed() ||
        this.host.isDeleted() ||
        !this.host.getState()
      ) {
        return;
      }
      const opts = this.host.opts;
      const viewerKey = opts.currentUserId ?? "session";
      this.taskTimeline = mod.createTaskTimelineView({
        workspaceId: this.host.getProject().workspaceId,
        taskId: opts.taskId,
        viewerKey,
        ...(opts.currentUserId !== undefined
          ? { currentUserId: opts.currentUserId }
          : {}),
        ...(opts.isWorkspaceAdmin !== undefined
          ? { isWorkspaceAdmin: opts.isWorkspaceAdmin }
          : {}),
        readonly: !this.host.canWrite() || this.host.isDeleted(),
        locale: opts.i18n.getLocale(),
        theme: getTheme(),
        t: (key, params) => this.host.t(key as MessageKey, params),
        onEditComment: ({ commentId, expectedVersion, body }) => {
          this.openEditPanel(commentId, expectedVersion, body);
        },
        onDeleteComment: ({ commentId, expectedVersion }) => {
          this.openDeletePanel(commentId, expectedVersion);
        },
        onDraftStateChange: ({ hasDraft, frozen }) => {
          this.taskTimelineDraftPresent = hasDraft || frozen;
        },
      });
      this.ensureThemeObserver();
      this.attachSlot();
    } catch {
      if (this.host.isDestroyed()) return;
      this.taskTimelineLoadError = this.host.t("taskPane.timelineLoadError");
      this.attachSlot();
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
      if (this.host.isDestroyed()) return;
      this.taskTimeline?.setTheme(getTheme());
      const docLang = document.documentElement.lang?.toLowerCase() ?? "";
      this.taskTimeline?.setLocale(docLang.startsWith("ja") ? "ja" : "en");
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "lang"],
    });
  }

  refresh(): void {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    if (this.taskTimeline) {
      this.taskTimeline.refresh();
    } else if (this.host.getState() && !this.taskTimelineLoading) {
      void this.mount();
    }
  }

  attachSlot(): void {
    if (typeof document === "undefined") return;
    const slot = this.host.element.querySelector("[data-task-pane-timeline-slot]");
    if (!slot) return;
    if (this.taskTimeline) {
      this.taskTimeline.setAuthContext({
        readonly: !this.host.canWrite() || this.host.isDeleted(),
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
      el("p", { cls: "prood-count", text: this.host.t("auth.loading") }),
    );
  }

  private openEditPanel(
    commentId: TaskCommentId,
    expectedVersion: number,
    body: string,
  ): void {
    if (!this.host.canWrite() || this.host.isDeleted()) return;
    this.deletingCommentId = null;
    this.deletingCommentVersion = null;
    this.editingCommentId = commentId;
    this.editingCommentVersion = expectedVersion;
    this.editingCommentOriginalBody = body;
    this.commentEditDraft = body;
    this.commentError = "";
    this.commentNotice = "";
    this.renderActionsHost();
    const input = this.host.element.querySelector<HTMLTextAreaElement>(
      `[data-task-pane-comment-edit-input="${commentId}"]`,
    );
    input?.focus();
  }

  private openDeletePanel(
    commentId: TaskCommentId,
    expectedVersion: number,
  ): void {
    if (!this.host.canWrite() || this.host.isDeleted()) return;
    this.editingCommentId = null;
    this.editingCommentVersion = null;
    this.editingCommentOriginalBody = "";
    this.commentEditDraft = "";
    this.deletingCommentId = commentId;
    this.deletingCommentVersion = expectedVersion;
    this.commentError = "";
    this.commentNotice = "";
    this.renderActionsHost();
    const confirmBtn = this.host.element.querySelector<HTMLButtonElement>(
      `[data-task-pane-comment-delete-confirm="${commentId}"]`,
    );
    confirmBtn?.focus();
  }

  clearActionPanels(): void {
    this.editingCommentId = null;
    this.editingCommentVersion = null;
    this.editingCommentOriginalBody = "";
    this.commentEditDraft = "";
    this.deletingCommentId = null;
    this.deletingCommentVersion = null;
  }

  renderActionsHost(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector(
      "[data-task-pane-comment-actions-host]",
    );
    if (!hostEl) return;
    const t = this.host.t;
    const canWrite = this.host.canWrite();
    const deleted = this.host.isDeleted();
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
    if (this.editingCommentId !== null && canWrite && !deleted) {
      const commentId = this.editingCommentId;
      const busy = this.commentBusyId === commentId;
      const editInput = el("textarea", {
        cls: "prood-input",
        val: this.commentEditDraft,
        disabled: busy,
        attrs: {
          rows: 3,
          "data-task-pane-comment-edit-input": commentId,
          "aria-label": t("taskPane.commentEdit"),
        },
      });
      editInput.value = this.commentEditDraft;
      editInput.addEventListener("input", () => {
        this.commentEditDraft = editInput.value;
      });
      editInput.addEventListener("keydown", (event) => {
        const keyboard = event as KeyboardEvent;
        if (keyboard.key === "Escape" && !isImeComposing(keyboard)) {
          event.preventDefault();
          this.clearActionPanels();
          this.renderActionsHost();
          return;
        }
        if (
          keyboard.key === "Enter" &&
          (keyboard.metaKey || keyboard.ctrlKey) &&
          !keyboard.altKey &&
          !isImeComposing(keyboard)
        ) {
          event.preventDefault();
          void this.saveEdit(commentId);
        }
      });
      nodes.push(
        el(
          "div",
          {
            cls: "prood-task-timeline-action-panel",
            attrs: {
              role: "region",
              "aria-label": t("taskPane.commentEditTitle"),
              "data-task-pane-comment-edit-dialog": commentId,
            },
          },
          el("p", {
            cls: "prood-task-timeline-action-title",
            text: t("taskPane.commentEditTitle"),
          }),
          editInput,
          el(
            "div",
            { cls: "prood-workbench-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              text: t("taskPane.commentSave"),
              disabled: busy,
              attrs: { "data-task-pane-comment-save": commentId },
              on: { click: () => void this.saveEdit(commentId) },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("taskPane.commentCancel"),
              disabled: busy,
              attrs: { "data-task-pane-comment-cancel": commentId },
              on: {
                click: () => {
                  this.clearActionPanels();
                  this.renderActionsHost();
                },
              },
            }),
          ),
        ),
      );
    }
    if (this.deletingCommentId !== null && canWrite && !deleted) {
      const commentId = this.deletingCommentId;
      const busy = this.commentBusyId === commentId;
      nodes.push(
        el(
          "div",
          {
            cls: "prood-task-timeline-action-panel",
            attrs: {
              role: "region",
              "aria-label": t("taskPane.commentDeleteTitle"),
              "data-task-pane-comment-delete-dialog": commentId,
            },
          },
          el("p", {
            cls: "prood-task-timeline-action-title",
            text: t("taskPane.commentDeleteTitle"),
          }),
          el("p", {
            cls: "prood-count",
            text: t("taskPane.commentDeleteConfirm"),
          }),
          el(
            "div",
            { cls: "prood-workbench-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              text: t("taskPane.commentDeleteConfirmBtn"),
              disabled: busy,
              attrs: { "data-task-pane-comment-delete-confirm": commentId },
              on: { click: () => void this.confirmDelete(commentId) },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("taskPane.commentCancel"),
              disabled: busy,
              attrs: { "data-task-pane-comment-delete-cancel": commentId },
              on: {
                click: () => {
                  this.clearActionPanels();
                  this.renderActionsHost();
                },
              },
            }),
          ),
        ),
      );
    }
    hostEl.replaceChildren(...nodes.filter((node): node is Node => node !== null));
  }

  private async saveEdit(commentId: TaskCommentId): Promise<void> {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.commentBusyId !== null ||
      this.editingCommentId !== commentId ||
      this.editingCommentVersion === null
    ) {
      return;
    }
    const input = this.host.element.querySelector<HTMLTextAreaElement>(
      `[data-task-pane-comment-edit-input="${commentId}"]`,
    );
    const body = (input?.value ?? this.commentEditDraft).trim();
    if (body === "") return;
    this.commentBusyId = commentId;
    this.commentError = "";
    this.renderActionsHost();
    const expectedVersion = this.editingCommentVersion;
    const res = await updateTaskComment(this.host.opts.taskId, commentId, {
      body,
      expectedVersion,
    });
    if (this.host.isDestroyed()) return;
    this.commentBusyId = null;
    if (!res.ok) {
      this.commentError =
        res.status === 409
          ? this.host.t("taskPane.commentConflict")
          : this.host.t("taskPane.commentUpdateError");
      this.renderActionsHost();
      if (res.status === 409) {
        this.refresh();
      }
      return;
    }
    this.clearActionPanels();
    this.renderActionsHost();
    this.refresh();
  }

  private async confirmDelete(commentId: TaskCommentId): Promise<void> {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.commentBusyId !== null ||
      this.deletingCommentId !== commentId ||
      this.deletingCommentVersion === null
    ) {
      return;
    }
    this.commentBusyId = commentId;
    this.commentError = "";
    this.renderActionsHost();
    const res = await deleteTaskComment(
      this.host.opts.taskId,
      commentId,
      this.deletingCommentVersion,
    );
    if (this.host.isDestroyed()) return;
    this.commentBusyId = null;
    if (!res.ok) {
      this.commentError =
        res.status === 409
          ? this.host.t("taskPane.commentConflict")
          : this.host.t("taskPane.commentDeleteError");
      this.renderActionsHost();
      if (res.status === 409) {
        this.refresh();
      }
      return;
    }
    this.clearActionPanels();
    this.renderActionsHost();
    this.refresh();
  }
}
