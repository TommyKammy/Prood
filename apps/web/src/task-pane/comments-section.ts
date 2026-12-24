import type { ProjectMemberDto } from "@prood/contracts";
import type { ProjectId, TaskCommentId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import { renderMarkdownToElement } from "../markdown-render.js";
import {
  deleteTaskComment,
  loadProjectMembersCached,
  peekProjectMembersCached,
  updateTaskComment,
} from "../task-api.js";
import { getTheme } from "../theme.js";
import { mountCommentEditor } from "./comment-editor.js";
import { createMarkdownToolbar } from "./markdown-toolbar.js";
import { MentionPopoverController } from "./mention-popover.js";
import { ReactionBarView, type TaskReactionsStore } from "./reactions-bar.js";
import type { TaskPaneSectionHost, TaskTimelineHandle } from "./types.js";

async function loadTaskTimelineFeature() {
  return import("@prood/feature-task-timeline/browser");
}

const composerCollapseRoots = new WeakSet<ShadowRoot>();

function ensureComposerCollapseSheet(root: ShadowRoot): void {
  if (
    composerCollapseRoots.has(root) ||
    typeof CSSStyleSheet === "undefined" ||
    !("adoptedStyleSheets" in root)
  ) {
    return;
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .composer-form [hidden] { display: none !important; }
    .prood-comment-head {
      display: flex; align-items: center; gap: .4rem; min-width: 0; justify-content: flex-end;
    }
    .prood-comment-modes {
      display: flex; border-radius: 6px; border: 1px solid var(--timeline-border, #8885);
      flex-shrink: 0; overflow: hidden;
    }
    .prood-comment-modes button, [data-comment-start] {
      background: transparent; color: inherit; border: 0; font: inherit; cursor: pointer;
    }
    .prood-comment-modes button { padding: 4px 7px; font-size: 12px; }
    .prood-comment-modes button[aria-pressed=true] { font-weight: 650; background: #8882; }
    .prood-comment-modes button:focus-visible { outline-offset: -2px; }
    [data-comment-start] {
      flex: 1; min-width: 0; text-align: start; padding: .4rem .25rem; color: inherit;
      overflow: hidden; white-space: nowrap; text-overflow: ellipsis; cursor: text;
    }
    [data-prood-collapsed=true] [data-comment-start] { opacity: .72; }
    [data-comment-editor] {
      min-width: 0; max-height: min(30vh, 16rem); overflow: auto;
      border: 1px solid #8885; border-radius: 7px;
    }
    [data-comment-editor]:focus-within { border-color: var(--timeline-accent, #6973ce); }
    [data-comment-draft]:not([hidden]) {
      display: flex; gap: 8px; align-items: center; font-size: 12px; opacity: .85; flex-wrap: wrap;
    }
    [data-comment-draft] button {
      background: transparent; color: inherit; border: none; font: inherit;
      text-decoration: underline; cursor: pointer; padding: 4px;
    }
    [data-prood-collapsed="true"] :is(.audience-static, .audience-field, .audience-hint, .composer-actions) {
      display: none !important;
    }
    [data-prood-collapsed="true"] .composer-text {
      height: var(--timeline-composer-min-height, 1.8rem);
      min-height: var(--timeline-composer-min-height, 1.8rem);
      overflow: hidden;
    }
    [data-prood-collapsed="true"] .composer-form {
      padding: 0.35rem 0.6rem;
      gap: 0;
    }
  `);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  composerCollapseRoots.add(root);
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
  private themeObserver: MutationObserver | null = null;
  private mentionMembers: ProjectMemberDto[] = [];
  private mentionMembersProjectId: ProjectId | null = null;
  private mentionLoadGeneration = 0;
  private composerMention: MentionPopoverController | null = null;
  private commentsOnly = true;
  private editMention: MentionPopoverController | null = null;
  private editPreview = false;
  private composerResetPreview: (() => void) | null = null;
  private editAbort: AbortController | null = null;
  private editEditor: ReturnType<typeof mountCommentEditor> | null = null;
  private composerEditor: ReturnType<typeof mountCommentEditor> | null = null;
  private composerTextarea: HTMLTextAreaElement | null = null;

  constructor(
    private readonly host: TaskPaneSectionHost,
    private readonly reactionsStore?: TaskReactionsStore,
  ) {}

  destroy(): void {
    this.editAbort?.abort();
    this.mentionLoadGeneration += 1;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.editMention?.destroy();
    this.editMention = null;
    this.mentionMembers = [];
    this.mentionMembersProjectId = null;
    this.taskTimeline?.destroy();
    this.taskTimeline = null;
  }

  hasUnsavedChanges(): boolean {
    return (this.taskTimeline?.hasDraft() ?? false) || this.hasEditedCommentDraft();
  }

  hasEditedCommentDraft(): boolean {
    return (
      this.editingCommentId !== null &&
      this.commentEditDraft !== this.editingCommentOriginalBody
    );
  }

  hasPendingMutation(): boolean {
    return this.commentBusyId !== null || (this.taskTimeline?.hasPendingComment() ?? false);
  }

  prepareKeepDraft(): (() => void) | null {
    const keep = this.host.opts.keepCommentDraft;
    const text = this.composerTextarea?.value;
    if (!keep || !text?.trim() || !this.host.canWrite() || this.host.isDeleted() ||
        this.hasEditedCommentDraft()) return null;
    const projectId = this.host.getProject().id;
    return () => {
      if (!this.host.isDestroyed() && this.host.canWrite() && !this.host.isDeleted() &&
          this.host.getProject().id === projectId) keep(projectId, text);
    };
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
    this.editAbort?.abort();
    this.editEditor = null;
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
        onDiscussionChange: value => this.updateSwitcher(value),
        onDraftStateChange: () => this.host.onMutationSettled?.(),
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
        onCommentCommitted: () => {
          this.host.opts.forgetCommentDraft?.();
          const indicator = this.composerTextarea?.parentElement?.querySelector<HTMLElement>("[data-comment-draft]");
          if (indicator) indicator.hidden = true;
          this.composerMention?.close();
          this.composerResetPreview?.();
          this.composerEditor?.clear();
        },
        renderCommentBody: ({ commentId, body, readonly }) => {
          const COMMENT_PREVIEW_CODE_POINTS = 2000;
          const wrap = el("div", {
            cls: "prood-comment-body-wrap",
            attrs: { "data-comment-body": commentId },
          });
          const resolveMentionTitle = (id: string) => {
            const match = this.mentionMembers.find(
              (m) => m.email.toLowerCase() === id || m.userId.toLowerCase() === id,
            );
            return match?.displayName ?? undefined;
          };
          const renderBody = (source: string) =>
            renderMarkdownToElement(source, {
              readonly: true,
              resolveMentionTitle,
            });
          const codePoints =
            body.length > COMMENT_PREVIEW_CODE_POINTS ? Array.from(body) : null;
          if (codePoints && codePoints.length > COMMENT_PREVIEW_CODE_POINTS) {
            const truncatedBody = `${codePoints.slice(0, COMMENT_PREVIEW_CODE_POINTS).join("")}…`;
            let expanded = false;
            const bodyHost = el("div", { cls: "prood-comment-md-body" });
            bodyHost.replaceChildren(renderBody(truncatedBody));
            const toggleBtn = el("button", {
              type: "button",
              cls: "prood-comment-expand-btn",
              text: this.host.t("comments.showFullText"),
              attrs: {
                "data-comment-expand": "true",
                "aria-expanded": "false",
              },
              on: {
                click: () => {
                  expanded = !expanded;
                  bodyHost.replaceChildren(renderBody(expanded ? body : truncatedBody));
                  toggleBtn.setAttribute("aria-expanded", String(expanded));
                  toggleBtn.textContent = this.host.t(
                    expanded ? "comments.showLess" : "comments.showFullText",
                  );
                },
              },
            });
            wrap.append(bodyHost, toggleBtn);
          } else {
            wrap.append(renderBody(body));
          }
          let reactionBar: ReactionBarView | null = null;
          if (this.reactionsStore) {
            reactionBar = new ReactionBarView({
              store: this.reactionsStore,
              commentId,
              canWrite: () => !readonly && this.host.canWrite() && !this.host.isDeleted(),
              t: this.host.t,
            });
            wrap.append(reactionBar.element);
          }
          return {
            element: wrap,
            destroy: () => {
              reactionBar?.destroy();
            },
          };
        },
        onComposerMount: ({ textarea, container, signal }) => {
          const slot = this.host.element.querySelector("[data-task-pane-timeline-slot]");
          if (!slot || this.host.isDestroyed()) return;
          this.composerTextarea = textarea;
          const host = el("div", {
            cls: "prood-mention-host",
            attrs: { "data-task-pane-mention-host": true },
          });
          slot.insertAdjacentElement("afterend", host);
          const shadow = container.getRootNode();
          if (typeof ShadowRoot !== "undefined" && shadow instanceof ShadowRoot) {
            ensureComposerCollapseSheet(shadow);
          }
          let composerPreview = false;
          const previewBox = el("div", {
            cls: "prood-md-preview-box",
            attrs: { "data-composer-preview": "true", hidden: "true" },
          });
          const syncPreview = () => {
            if (!composerPreview) return;
            const rendered = renderMarkdownToElement(textarea.value, {
              readonly: true,
              resolveMentionTitle: (id) => {
                const match = this.mentionMembers.find(
                  (m) => m.email.toLowerCase() === id || m.userId.toLowerCase() === id,
                );
                return match?.displayName ?? undefined;
              },
            });
            previewBox.replaceChildren(rendered);
          };
          const toolbar = createMarkdownToolbar({
            textarea,
            t: this.host.t,
            getWorkspaceId: () => this.host.getProject().workspaceId,
            getTaskId: () => this.host.opts.taskId,
            upload: this.host.uploadAttachment,
            disabled: () =>
              signal.aborted || this.host.isDestroyed() || this.host.isDeleted() || !this.host.canWrite(),
            onUploadError: (msg) => {
              this.commentError = msg;
              this.renderActionsHost();
            },
            dataPrefix: "composer-md-toolbar",
            preview: {
              isPreview: () => composerPreview,
              onToggle: () => {
                composerPreview = !composerPreview;
                previewBox.hidden = !composerPreview;
                textarea.hidden = composerPreview;
                if (composerPreview) {
                  this.composerMention?.close();
                  syncPreview();
                } else {
                  textarea.focus();
                }
              },
            },
          });
          const resetComposerPreview = () => {
            if (!composerPreview) return;
            composerPreview = false;
            previewBox.hidden = true;
            textarea.hidden = false;
            const previewBtn = toolbar.querySelector<HTMLButtonElement>(
              "[data-composer-md-toolbar-preview]",
            );
            if (previewBtn) {
              previewBtn.textContent = this.host.t("md.preview");
              previewBtn.setAttribute("aria-pressed", "false");
            }
            for (const btn of toolbar.querySelectorAll<HTMLButtonElement>(
              ".prood-md-toolbar-btn:not(.prood-md-toolbar-preview)",
            )) {
              btn.disabled = false;
            }
          };
          this.composerResetPreview = resetComposerPreview;
          textarea.insertAdjacentElement("beforebegin", toolbar);
          textarea.insertAdjacentElement("afterend", previewBox);
          const saved = el("span", { attrs: { role: "status" } });
          const discard = el("button", {
            type: "button", text: this.host.t("taskPane.quick.discardDraft"),
            attrs: { "data-comment-draft-discard": true },
            on: { click: () => {
              if (this.hasPendingMutation() || textarea.disabled || textarea.readOnly) return;
              resetComposerPreview();
              textarea.value = "";
              textarea.dispatchEvent(new Event("input", { bubbles: true }));
              this.composerEditor?.clear();
              this.composerEditor?.focus();
            } },
          });
          const indicator = el("div", { attrs: { "data-comment-draft": true, hidden: true } }, saved, discard);
          previewBox.after(indicator);
          const store = () => {
            if (signal.aborted || this.host.isDestroyed() || !this.host.canWrite() || this.host.isDeleted()) return;
            indicator.hidden = !textarea.value.trim();
            if (indicator.hidden) {
              opts.forgetCommentDraft?.();
              return;
            }
            const durable = opts.keepCommentDraft?.(this.host.getProject().id, textarea.value);
            const text = this.host.t(durable ? "taskPane.quick.savedDraft" : "taskPane.quick.tempDraft");
            if (text !== saved.textContent) saved.textContent = text;
          };
          textarea.addEventListener("input", e => {
            if (!(e instanceof InputEvent && e.isComposing)) store();
          }, { signal });
          textarea.addEventListener("compositionend", store, { signal });
          signal.addEventListener("abort", () => indicator.remove(), { once: true });
          let activePointer: number | null = null;
          let releaseFrame: number | null = null;
          const syncComposerExpanded = () => {
            if (signal.aborted || this.host.isDestroyed()) return;
            const hasNotice = Boolean(
              container
                .querySelector(".submission-notice:not([hidden])")
                ?.textContent?.trim(),
            );
            const expanded =
              activePointer !== null ||
              container.matches(":focus-within") ||
              textarea.value.trim().length > 0 ||
              hasNotice;
            if (!expanded) {
              resetComposerPreview();
            }
            container.dataset.proodCollapsed = expanded ? "false" : "true";
            this.host.element.dataset.composerExpanded = String(expanded);
          };
          const stopRelease = () => {
            if (releaseFrame !== null) cancelAnimationFrame(releaseFrame);
            releaseFrame = null;
          };
          const trackPointer = (event: PointerEvent) => {
            if (!event.isPrimary || event.button !== 0) return;
            stopRelease();
            activePointer = event.composedPath().includes(container) || container.matches(":focus-within")
              ? event.pointerId : null;
          };
          const releasePointer = (event: PointerEvent) => {
            if (activePointer !== event.pointerId) return;
            stopRelease();
            // A blur can resize the pane and displace the clicked button. Keep
            // the composer in place until the pointer interaction has finished.
            releaseFrame = requestAnimationFrame(() => {
              releaseFrame = null;
              activePointer = null;
              syncComposerExpanded();
            });
          };
          if (typeof window !== "undefined") {
            window.addEventListener("pointerdown", trackPointer, { capture: true, signal });
            window.addEventListener("pointerup", releasePointer, { capture: true, signal });
            window.addEventListener("pointercancel", releasePointer, { capture: true, signal });
          }
          container.addEventListener("focusin", () => {
            // Expanding on pointerdown moves the clicked control before click.
            if (activePointer === null) syncComposerExpanded();
          }, { signal });
          container.addEventListener(
            "focusout",
            (event) => {
              const next = (event as FocusEvent).relatedTarget;
              if (next instanceof Node && container.contains(next)) return;
              queueMicrotask(syncComposerExpanded);
            },
            { signal },
          );
          textarea.addEventListener("input", syncComposerExpanded, { signal });
          const form = container.querySelector("form");
          form?.addEventListener("reset", () => {
            resetComposerPreview();
            queueMicrotask(syncComposerExpanded);
          }, { signal });
          form?.addEventListener("submit", () => {
            resetComposerPreview();
            queueMicrotask(syncComposerExpanded);
          }, { signal });
          syncComposerExpanded();
          queueMicrotask(() => {
            if (signal.aborted || !this.host.canWrite() || this.host.isDeleted() || textarea.value) return;
            const draft = opts.takeCommentDraft?.(this.host.getProject().id);
            if (draft === undefined) return;
            textarea.value = draft;
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          });
          const noticeObserver =
            typeof MutationObserver !== "undefined"
              ? new MutationObserver(() => queueMicrotask(syncComposerExpanded))
              : null;
          noticeObserver?.observe(container, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["hidden"],
          });
          const resize = new ResizeObserver(() => {
            this.host.element.style.setProperty("--prood-composer-height", container.clientHeight + "px");
          });
          resize.observe(container);
          this.composerMention = new MentionPopoverController({
            textarea, host, t: this.host.t,
            getMembers: () => this.mentionMembersProjectId === this.host.getProject().id
              ? this.mentionMembers : [],
            isDisabled: () => textarea.hidden || signal.aborted || this.host.isDestroyed() ||
              this.host.isDeleted() || !this.host.canWrite(),
          });
          const composerEditor = mountCommentEditor({
            host: this.host, textarea, toolbar, signal, resetPreview: resetComposerPreview,
            closeMentions: () => this.composerMention?.close(),
            getMembers: () => this.mentionMembersProjectId === this.host.getProject().id
              ? this.mentionMembers : [],
          });
          this.composerEditor = composerEditor;
          signal.addEventListener("abort", () => {
            if (this.composerEditor === composerEditor) this.composerEditor = null;
            stopRelease();
            if (this.composerTextarea === textarea) this.composerTextarea = null;
            noticeObserver?.disconnect();
            resize.disconnect();
            this.composerResetPreview = null;
            toolbar.remove();
            previewBox.remove();
            textarea.hidden = false;
            this.host.element.style.removeProperty("--prood-composer-height");
            delete this.host.element.dataset.composerExpanded;
            this.composerMention?.destroy();
            this.composerMention = null;
            host.remove();
          }, { once: true });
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
      this.composerEditor?.setTheme();
      this.editEditor?.setTheme();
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

  revealComment(id: string) {
    this.setCommentsOnly(true);
    return this.taskTimeline?.revealComment(id);
  }

  getCommentsOnly() { return this.commentsOnly; }

  setCommentsOnly(value: boolean): void {
    if (this.commentsOnly === value) return;
    this.taskTimeline?.setCommentsOnly(value);
    this.updateSwitcher(value);
  }

  private updateSwitcher(value: boolean): void {
    this.commentsOnly = value;
    for (const item of this.host.element.querySelectorAll("[data-discussion]")) {
      item.setAttribute("aria-pressed", String((item.getAttribute("data-discussion") === "comments") === value));
    }
  }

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
        on: { click: () => this.setCommentsOnly(comments) },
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
    this.editPreview = false;
    this.commentError = "";
    this.commentNotice = "";
    this.renderActionsHost();
    void this.editEditor?.activate();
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
    this.editPreview = false;
    this.commentError = "";
    this.commentNotice = "";
    this.renderActionsHost();
    const confirmBtn = this.host.element.querySelector<HTMLButtonElement>(
      `[data-task-pane-comment-delete-confirm="${commentId}"]`,
    );
    confirmBtn?.focus();
  }

  clearActionPanels(): void {
    this.editMention?.destroy();
    this.editMention = null;
    this.editPreview = false;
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
    this.editAbort?.abort();
    this.editAbort = null;
    this.editEditor = null;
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
          editInput.hidden ||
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
      const editPreviewBox = el("div", {
        cls: "prood-md-preview-box",
        attrs: {
          "data-task-pane-comment-edit-preview": commentId,
          ...(this.editPreview ? {} : { hidden: "true" }),
        },
      });
      const syncEditPreview = () => {
        if (!this.editPreview) return;
        editPreviewBox.replaceChildren(
          renderMarkdownToElement(editInput.value, {
            readonly: true,
            resolveMentionTitle: (id) => {
              const match = this.mentionMembers.find(
                (m) => m.email.toLowerCase() === id || m.userId.toLowerCase() === id,
              );
              return match?.displayName ?? undefined;
            },
          }),
        );
      };
      editInput.hidden = this.editPreview;
      syncEditPreview();
      const editToolbar = createMarkdownToolbar({
        textarea: editInput,
        t,
        getWorkspaceId: () => this.host.getProject().workspaceId,
        getTaskId: () => this.host.opts.taskId,
        upload: this.host.uploadAttachment,
        disabled: () => this.commentBusyId === commentId,
        onUploadError: (msg) => {
          this.commentError = msg;
          this.renderActionsHost();
        },
        dataPrefix: "edit-md-toolbar",
        preview: {
          isPreview: () => this.editPreview,
          onToggle: () => {
            this.editPreview = !this.editPreview;
            editInput.hidden = this.editPreview;
            editPreviewBox.hidden = !this.editPreview;
            if (this.editPreview) {
              this.editMention?.close();
              syncEditPreview();
            } else {
              editInput.focus();
            }
          },
        },
      });
      const editPanel = el(
        "div",
        {
          cls: "prood-task-timeline-action-panel",
          attrs: {
            role: "region",
            "aria-label": t("taskPane.commentEditTitle"),
            "data-task-pane-comment-edit-dialog": commentId,
          },
          on: {
            keydown: (event) => {
              if (event.defaultPrevented) return;
              const keyboard = event as KeyboardEvent;
              if (keyboard.key === "Escape" && !isImeComposing(keyboard)) {
                event.preventDefault();
                event.stopPropagation();
                this.clearActionPanels();
                this.renderActionsHost();
              }
            },
          },
        },
        el("p", {
          cls: "prood-task-timeline-action-title",
          text: t("taskPane.commentEditTitle"),
        }),
        editToolbar,
        editInput,
        editPreviewBox,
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
      );
      if (!busy) {
        this.editAbort = new AbortController();
        this.editEditor = mountCommentEditor({
          host: this.host, editing: true, textarea: editInput, toolbar: editToolbar,
          signal: this.editAbort.signal,
          getMembers: () => this.mentionMembersProjectId === this.host.getProject().id
            ? this.mentionMembers : [],
          closeMentions: () => this.editMention?.close(),
          resetPreview: () => {
            if (this.editPreview) editToolbar.querySelector<HTMLButtonElement>("[data-edit-md-toolbar-preview]")?.click();
          },
        });
        editPanel.addEventListener("keydown", event => {
          if (event.defaultPrevented || event.target === editInput || isImeComposing(event)) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey) {
            event.preventDefault();
            void this.saveEdit(commentId);
          }
        });
      }
      nodes.push(editPanel);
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
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.commentError =
        res.status === 409
          ? this.host.t("taskPane.commentConflict")
          : res.messageKey === "error.invalidMediaReference"
            ? this.host.t("error.invalidMediaReference")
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
    this.host.onMutationSettled?.();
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
