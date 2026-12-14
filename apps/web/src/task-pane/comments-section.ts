import type { ProjectMemberDto } from "@prood/contracts";
import type { ProjectId, TaskCommentId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import {
  deleteTaskComment,
  loadProjectMembersCached,
  peekProjectMembersCached,
  updateTaskComment,
} from "../task-api.js";
import { getTheme } from "../theme.js";
import { MentionPopoverController } from "./mention-popover.js";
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
  private mentionMembers: ProjectMemberDto[] = [];
  private mentionMembersProjectId: ProjectId | null = null;
  private mentionLoadGeneration = 0;
  private composerMention: MentionPopoverController | null = null;
  private composerMentionHost: HTMLElement | null = null;
  private composerTextarea: HTMLTextAreaElement | null = null;
  private commentsOnly = true;
  private composerSize: ResizeObserver | null = null;
  private composerShadowObserver: MutationObserver | null = null;
  private editMention: MentionPopoverController | null = null;

  constructor(private readonly host: TaskPaneSectionHost) {}

  destroy(): void {
    this.mentionLoadGeneration += 1;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.composerSize?.disconnect();
    this.composerShadowObserver?.disconnect();
    this.composerShadowObserver = null;
    this.composerMention?.destroy();
    this.composerMention = null;
    this.composerMentionHost = null;
    this.composerTextarea = null;
    this.editMention?.destroy();
    this.editMention = null;
    this.mentionMembers = [];
    this.mentionMembersProjectId = null;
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
    const readonly = !this.host.canWrite() || this.host.isDeleted();
    this.taskTimeline?.setAuthContext({ readonly });
    if (readonly) {
      this.closeMentionsAndClearMembers();
    } else {
      void this.ensureMentionMembersLoaded();
      this.composerMention?.refresh();
      this.editMention?.refresh();
    }
  }

  setReadonly(readonly: boolean): void {
    this.taskTimeline?.setReadonly(readonly);
    if (readonly) {
      this.closeMentionsAndClearMembers();
    } else {
      void this.ensureMentionMembersLoaded();
      this.composerMention?.refresh();
      this.editMention?.refresh();
    }
  }

  private closeMentionsAndClearMembers(): void {
    this.mentionLoadGeneration += 1;
    this.mentionMembers = [];
    this.mentionMembersProjectId = null;
    this.composerMention?.close();
    this.editMention?.destroy();
    this.editMention = null;
  }

  private async ensureMentionMembersLoaded(): Promise<void> {
    if (
      this.host.isDestroyed() ||
      this.host.isDeleted() ||
      !this.host.canWrite()
    ) {
      return;
    }
    const projectId = this.host.getProject().id;
    const cached = peekProjectMembersCached(projectId);
    if (cached) {
      this.mentionMembersProjectId = projectId;
      this.mentionMembers = cached.members;
      this.composerMention?.refresh();
      this.editMention?.refresh();
      if (cached.fresh) {
        return;
      }
    }
    const gen = ++this.mentionLoadGeneration;
    try {
      const members = await loadProjectMembersCached(projectId);
      if (
        this.host.isDestroyed() ||
        this.host.isDeleted() ||
        !this.host.canWrite() ||
        this.mentionLoadGeneration !== gen ||
        this.host.getProject().id !== projectId
      ) {
        return;
      }
      this.mentionMembersProjectId = projectId;
      this.mentionMembers = members;
      this.composerMention?.refresh();
      this.editMention?.refresh();
    } catch {
      // Non-fatal: mention autocomplete simply has no cached members on transient error.
    }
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
      this.taskTimeline.setCommentsOnly(this.commentsOnly);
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

  findComment(id: string) { return this.taskTimeline?.findComment(id) ?? null; }

  renderSwitcher(): HTMLElement {
    const group = el("div", {
      cls: "prood-pane-discussion",
      attrs: {
        role: "group",
        "aria-label": this.host.t("taskPane.timeline"),
        "data-task-pane-timeline-section": true,
      },
    });
    for (const comments of [true, false]) {
      const button = el("button", {
        text: this.host.t(comments ? "taskPane.comments" : "taskPane.allActivity"),
        attrs: {
          "data-discussion": comments ? "comments" : "activity",
          "aria-pressed": String(this.commentsOnly === comments),
        },
        on: { click: () => {
          if (this.commentsOnly === comments) return;
          this.commentsOnly = comments;
          for (const item of group.querySelectorAll("[data-discussion]")) {
            item.setAttribute("aria-pressed", String(item === button));
          }
          this.taskTimeline?.setCommentsOnly(comments);
        } },
      });
      group.append(button);
    }
    const refresh = this.host.t("workbench.refresh");
    group.append(el("button", {
      cls: "prood-discussion-refresh",
      text: "↻",
      attrs: { "aria-label": refresh, title: refresh },
      on: { click: () => this.refresh() },
    }));
    return group;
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
      this.ensureComposerMentionBound(slot);
      void this.ensureMentionMembersLoaded();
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

  private ensureComposerMentionBound(slot: Element): void {
    if (typeof document === "undefined" || !this.taskTimeline) return;
    const commentsWrap =
      slot.closest("[data-task-pane-comments]") ?? slot.parentElement;
    if (!commentsWrap) return;
    let mentionHost = commentsWrap.querySelector<HTMLElement>(
      "[data-task-pane-mention-host]",
    );
    if (!mentionHost) {
      mentionHost = el("div", {
        cls: "prood-mention-host",
        attrs: { "data-task-pane-mention-host": true },
      });
      slot.insertAdjacentElement("afterend", mentionHost);
    }

    const timelineKitEl = this.taskTimeline.element.querySelector(
      "[data-task-pane-timeline-kit]",
    );
    const shadow = timelineKitEl?.shadowRoot ?? null;
    const bindTextarea = () => {
      if (this.host.isDestroyed() || !mentionHost || !shadow) return;
      const ta = shadow.querySelector<HTMLTextAreaElement>(
        "textarea.composer-text",
      );
      if (
        ta &&
        (ta !== this.composerTextarea ||
          mentionHost !== this.composerMentionHost)
      ) {
        this.composerMention?.destroy();
        this.composerTextarea = ta;
        const composer = ta.closest("[part~=composer]");
        if (composer && typeof ResizeObserver !== "undefined") {
          this.composerSize?.disconnect();
          this.composerSize = new ResizeObserver(() => {
            this.host.element.style.setProperty("--prood-composer-height", composer.clientHeight + "px");
          });
          this.composerSize.observe(composer);
        }
        this.composerMentionHost = mentionHost;
        this.composerMention = new MentionPopoverController({
          textarea: ta,
          host: mentionHost,
          t: this.host.t,
          getMembers: () =>
            this.mentionMembersProjectId === this.host.getProject().id
              ? this.mentionMembers
              : [],
          isDisabled: () =>
            this.host.isDestroyed() ||
            this.host.isDeleted() ||
            !this.host.canWrite(),
        });
      }
    };
    bindTextarea();
    if (shadow && !this.composerShadowObserver && typeof MutationObserver !== "undefined") {
      applyDiscussionStyles(shadow);
      this.composerShadowObserver = new MutationObserver(() => bindTextarea());
      this.composerShadowObserver.observe(shadow, {
        childList: true,
        subtree: true,
      });
    }
  }

  clearActionPanels(): void {
    this.editMention?.destroy();
    this.editMention = null;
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
    this.editMention?.destroy();
    this.editMention = null;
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
      const editMentionHost = el("div", {
        cls: "prood-mention-host",
        attrs: { "data-task-pane-edit-mention-host": commentId },
      });
      this.editMention = new MentionPopoverController({
        textarea: editInput,
        host: editMentionHost,
        t: this.host.t,
        getMembers: () =>
          this.mentionMembersProjectId === this.host.getProject().id
            ? this.mentionMembers
            : [],
        isDisabled: () =>
          this.host.isDestroyed() ||
          this.host.isDeleted() ||
          !this.host.canWrite() ||
          this.commentBusyId === commentId,
      });
      void this.ensureMentionMembersLoaded();
      editInput.addEventListener("input", () => {
        this.commentEditDraft = editInput.value;
      });
      editInput.addEventListener("keydown", (event) => {
        if (event.defaultPrevented) {
          return;
        }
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
          editMentionHost,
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

// TimelineKit owns the form, submission state and accessible labels. Scope
// the compact layout to this shadow root and keep strict style-src intact.
function applyDiscussionStyles(shadow: ShadowRoot): void {
  if (typeof CSSStyleSheet === "undefined" || !CSSStyleSheet.prototype.replaceSync ||
      !("adoptedStyleSheets" in shadow)) return;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .heading, .field-label, .field-hint, .composer-label, .composer-hint, .audience-hint {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
    .refresh, :host([data-comments-only]) .header, .empty, .status:empty, .list:empty { display: none; }
    .header { padding: .45rem 0 0; border: none; gap: 0; }
    .header-top { justify-content: flex-end; }
    .controls { align-items: center; gap: .5rem; }
    .controls :is(button, select) { min-height: 1.8rem; font-size: .8rem; padding: .25rem .5rem; }
    .entry.family-comment:not(.internal) { padding: .3rem 0; border: 0; }
    .entry + .entry.family-comment { padding-top: .8rem; border-top: 1px solid var(--timeline-border); }
    .entry .meta { gap: .4rem; }
    .entry .audience { border: 0; padding: 0; color: var(--timeline-muted); }
    .entry .time { font-size: .75rem; }
    /* The task pane does not have a separate entry detail screen. */
    .entry .details { display: none; }
    .entry .content { font-size: .875rem; }
    .entry [part=entry-action] { padding: .2rem .4rem; font-size: .78rem; border-color: transparent; }
    .submission-notice { border: none; padding: 0; font-size: .78rem; }
    .status { margin-top: .9rem; }
    .composer-text::placeholder { color: var(--timeline-muted); }
    .list { padding-block: .4rem; }
    .group-heading { font-size: .78rem; font-weight: 500; }
    .composer-form { padding: .5rem .7rem; gap: .25rem; }
    .composer-form:focus-within { border-color: var(--timeline-accent); }
    .composer-text {
      field-sizing: content;
      min-height: 1.8rem;
      max-height: min(8rem, 20dvh);
      padding: .2rem 0;
      border: none;
      resize: none;
      font-size: .875rem;
      background: transparent;
    }
    .composer-text:focus-visible { outline: none; }
    .composer-form:not(:focus-within):has(.composer-text:placeholder-shown) :is(.composer-actions, .audience-static) {
      display: none;
    }
    .composer-buttons button { min-height: 2rem; font-size: .82rem; padding: .3rem .8rem; }
    .audience-static, .composer-count { font-size: .75rem; color: var(--timeline-muted); }
  `);
  shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
}
