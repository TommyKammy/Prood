import type { ProjectMemberDto } from "@prood/contracts";
import type { LocaleCode, ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  renderMarkdownToElement,
  toggleMarkdownChecklistLine,
} from "../markdown-render.js";
import {
  loadProjectMembersCached,
  peekProjectMembersCached,
  uploadAttachment,
} from "../task-api.js";
import { getTheme } from "../theme.js";
import { createMarkdownToolbar } from "./markdown-toolbar.js";
import { MentionPopoverController } from "./mention-popover.js";
import { idempotencyKey } from "./types.js";

type DescriptionMode = "rich" | "markdown";

interface MarkdownEditorHandleLike {
  setMarkdown(markdown: string): void;
  focus(): void;
  setReadonly(readonly: boolean): void;
  setTheme(theme: "light" | "dark"): void;
  destroy(): void;
}

async function loadMarkdownEditorModule() {
  return import("@prood/feature-knowledge/browser/markdown-editor");
}

export interface TaskDescriptionSectionOptions {
  textarea: HTMLTextAreaElement;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  getLocale: () => LocaleCode;
  getWorkspaceId: () => WorkspaceId;
  getProjectId: () => ProjectId;
  getTaskId: () => TaskPublicId;
  uploadAttachment?: typeof uploadAttachment;
  isReadOnly: () => boolean;
  isDestroyed: () => boolean;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

/**
 * Manages the task description section with Rich (default, lazy `@nobita/element/lite`
 * on edit + strict-CSP DOM preview when idle/read-only) and raw Markdown modes.
 *
 * The canonical `<textarea data-task-pane-description>` is always kept in sync
 * so `TaskPaneController.readForm()` reads the authoritative Markdown value in
 * both modes.
 */
export class TaskDescriptionSectionController {
  readonly element: HTMLElement;
  private mode: DescriptionMode = "rich";
  private editingRich = false;
  private loadingEditor = false;
  private composingTarget: EventTarget | null = null;
  private emittingFromEditor = false;
  private editorMountGen = 0;
  private pendingImages = 0;
  private editor: MarkdownEditorHandleLike | null = null;
  private mentionPopover: MentionPopoverController | null = null;
  private members: ProjectMemberDto[] = [];
  private membersProjectId: ProjectId | null = null;
  private themeObserver: MutationObserver | null = null;
  private readonly modeGroup: HTMLElement;
  private readonly richBtn: HTMLButtonElement;
  private readonly mdBtn: HTMLButtonElement;
  private readonly bodySlot: HTMLElement;
  private readonly mdWrap: HTMLElement;
  private readonly mentionHost: HTMLElement;
  private readonly richHost: HTMLElement;
  private readonly previewEl: HTMLElement;

  constructor(private readonly opts: TaskDescriptionSectionOptions) {
    this.element = el("div", {
      cls: "prood-field prood-pane-description",
      attrs: { "data-task-desc-section": "true" },
    });

    const header = el("div", { cls: "prood-desc-header" });
    const label = el("label", {
      cls: "prood-label",
      text: opts.t("taskPane.description"),
      attrs: { for: opts.textarea.id },
    });

    this.richBtn = el("button", {
      type: "button",
      cls: "prood-desc-mode-btn",
      text: opts.t("desc.modeRich"),
      attrs: { "data-task-desc-mode": "rich", "aria-pressed": "true" },
      on: { click: () => this.setMode("rich") },
    });
    this.mdBtn = el("button", {
      type: "button",
      cls: "prood-desc-mode-btn",
      text: opts.t("desc.modeMarkdown"),
      attrs: { "data-task-desc-mode": "markdown", "aria-pressed": "false" },
      on: { click: () => this.setMode("markdown") },
    });
    this.modeGroup = el(
      "div",
      {
        cls: "prood-desc-mode-group",
        attrs: { role: "group", "aria-label": opts.t("desc.modeToggle") },
      },
      this.richBtn,
      this.mdBtn,
    );
    header.append(label, this.modeGroup);

    this.bodySlot = el("div", { cls: "prood-desc-body" });

    // Markdown editing wrapper (keeps canonical textarea mounted at all times).
    this.mdWrap = el("div", {
      cls: "prood-desc-markdown-wrap",
      attrs: { "data-task-desc-markdown-wrap": "true", hidden: "true" },
    });
    const toolbar = createMarkdownToolbar({
      textarea: opts.textarea,
      t: opts.t,
      getWorkspaceId: opts.getWorkspaceId,
      getTaskId: opts.getTaskId,
      upload: opts.uploadAttachment,
      disabled: () => opts.isReadOnly(),
      onUploadError: (msg) => opts.onError?.(msg),
      dataPrefix: "desc-md-toolbar",
    });
    this.mentionHost = el("div", {
      cls: "prood-mention-host",
      attrs: { "data-task-desc-mention-host": "true" },
    });
    this.mdWrap.append(toolbar, opts.textarea, this.mentionHost);

    // Rich preview / lazy Nobita-lite container.
    this.previewEl = el("div", {
      cls: "prood-desc-preview",
      attrs: { "data-task-desc-preview": "true" },
    });
    this.richHost = el("div", {
      cls: "prood-desc-rich-editor",
      attrs: { "data-task-desc-editor": "true", hidden: "true" },
    });
    this.bodySlot.append(this.previewEl, this.richHost, this.mdWrap);
    this.element.append(header, this.bodySlot);

    if (!opts.isReadOnly()) {
      this.ensureMentionPopover();
      this.ensureMembersLoaded();
    }

    this.previewEl.addEventListener("click", (ev) => {
      if (this.opts.isReadOnly() || this.opts.isDestroyed()) return;
      const target = ev.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input[data-md-checklist-line], a.prood-md-link")
      ) {
        return;
      }
      void this.enterRichEdit();
    });
    this.previewEl.addEventListener("keydown", (ev) => {
      if (this.opts.isReadOnly() || this.opts.isDestroyed()) return;
      if (ev.key === "Enter" || ev.key === " ") {
        if (ev.target === this.previewEl) {
          ev.preventDefault();
          void this.enterRichEdit();
        }
      }
    });

    opts.textarea.addEventListener("input", () => {
      this.syncEmptyAttr();
      if (this.emittingFromEditor) return;
      if (this.editor) {
        this.editor.setMarkdown(this.opts.textarea.value);
      } else if (this.mode === "rich" && !this.editingRich) {
        this.renderPreview();
      }
    });

    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined" && document.documentElement) {
      this.themeObserver = new MutationObserver(() => {
        if (this.editor && !this.opts.isDestroyed()) {
          this.editor.setTheme(getTheme());
        }
      });
      this.themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    // Wait for click (not pointerdown) so collapsing the editor cannot move
    // the intended target before the browser dispatches its activation.
    this.element.ownerDocument.addEventListener("click", this.onOutsideClick, true);
    this.element.addEventListener("compositionstart", (ev) => {
      this.composingTarget = ev.target;
    });
    this.element.addEventListener("compositionend", () => {
      this.composingTarget = null;
    });
    this.element.addEventListener("focusout", () => {
      this.composingTarget = null;
    });

    this.syncLayout();
    this.renderPreview();
    this.syncEmptyAttr();
    this.syncEditingAttr();
  }

  private readonly onOutsideClick = (event: MouseEvent): void => {
    if ((!this.editingRich && this.mode !== "markdown") || this.composingTarget) return;
    // The heading and the gap above the frame are outside the editing surface.
    const path = event.composedPath();
    if (path.includes(this.richHost) || path.includes(this.mdWrap) || path.includes(this.modeGroup)) return;
    if (this.mode === "markdown") {
      this.setMode("rich");
      return;
    }
    // onChange already mirrors edits into the canonical textarea. Re-serializing
    // an untouched document here would normalize the user's Markdown.
    // Keep the hidden editor alive until Nobita inserts pasted images.
    if (!this.pendingImages) this.destroyEditor();
    this.editingRich = false;
    this.syncLayout();
    this.renderPreview();
  };

  private syncEmptyAttr(): void {
    this.element.dataset.paneDescEmpty = String(
      this.opts.textarea.value.trim() === "",
    );
  }

  private syncEditingAttr(): void {
    this.element.dataset.paneDescEditing = String(
      this.editingRich || this.mode === "markdown",
    );
  }

  private ensureMembersLoaded(): void {
    if (this.opts.isReadOnly() || this.opts.isDestroyed()) return;
    const projectId = this.opts.getProjectId();
    const cached = peekProjectMembersCached(projectId);
    if (cached) {
      this.membersProjectId = projectId;
      this.members = cached.members;
      this.mentionPopover?.refresh();
      return;
    }
    void loadProjectMembersCached(projectId)
      .then((members) => {
        if (this.opts.isDestroyed() || this.opts.getProjectId() !== projectId) return;
        this.membersProjectId = projectId;
        this.members = members;
        this.mentionPopover?.refresh();
      })
      .catch(() => {
        // Non-fatal: autocomplete remains empty on transient fetch failure.
      });
  }

  private ensureMentionPopover(): void {
    if (this.mentionPopover || this.opts.isReadOnly() || this.opts.isDestroyed()) {
      return;
    }
    this.mentionPopover = new MentionPopoverController({
      textarea: this.opts.textarea,
      host: this.mentionHost,
      t: this.opts.t,
      getMembers: () =>
        this.membersProjectId === this.opts.getProjectId() ? this.members : [],
      isDisabled: () =>
        this.mode !== "markdown" ||
        this.opts.isReadOnly() ||
        this.opts.isDestroyed(),
    });
  }

  private setMode(next: DescriptionMode): void {
    if (this.mode === next) return;
    if (next === "markdown") {
      // onChange already mirrors edits. Serializing an untouched editor
      // would normalize the user's original Markdown on the next save.
      // Unconditionally cancel any in-flight lazy editor mount as well.
      this.destroyEditor();
      this.editingRich = false;
      this.mode = "markdown";
      this.ensureMentionPopover();
      this.syncLayout();
      this.syncEmptyAttr();
      this.ensureMembersLoaded();
      if (!this.opts.isReadOnly()) {
        this.opts.textarea.focus();
      }
    } else {
      this.mentionPopover?.close();
      this.mode = "rich";
      this.editingRich = false;
      this.syncLayout();
      this.renderPreview();
      this.syncEmptyAttr();
    }
  }

  private syncLayout(): void {
    const isRich = this.mode === "rich";
    const readOnly = this.opts.isReadOnly();
    this.richBtn.classList.toggle("is-active", isRich);
    this.richBtn.setAttribute("aria-pressed", String(isRich));
    this.mdBtn.classList.toggle("is-active", !isRich);
    this.mdBtn.setAttribute("aria-pressed", String(!isRich));

    if (readOnly) {
      this.modeGroup.hidden = true;
      this.mdWrap.hidden = true;
      this.richHost.hidden = true;
      this.previewEl.hidden = false;
      this.previewEl.removeAttribute("tabindex");
      this.previewEl.removeAttribute("role");
      return;
    }

    this.modeGroup.hidden = false;
    this.mdWrap.hidden = isRich;
    this.previewEl.hidden = !isRich || this.editingRich;
    this.richHost.hidden = !isRich || !this.editingRich;
    if (isRich && !this.editingRich) {
      this.previewEl.tabIndex = 0;
      this.previewEl.setAttribute("role", "button");
      this.previewEl.setAttribute(
        "aria-label",
        this.opts.t("desc.clickToEdit"),
      );
    } else {
      this.previewEl.removeAttribute("tabindex");
      this.previewEl.removeAttribute("role");
    }
    this.syncEditingAttr();
  }

  private renderPreview(): void {
    const value = this.opts.textarea.value;
    if (!value.trim()) {
      const empty = el("p", {
        cls: "prood-desc-placeholder",
        text: this.opts.t("taskPane.descriptionHint"),
      });
      this.previewEl.replaceChildren(empty);
      return;
    }
    const rendered = renderMarkdownToElement(value, {
      readonly: this.opts.isReadOnly() || this.pendingImages > 0,
      resolveMentionTitle: (id) => {
        const match = this.members.find(
          (m) => m.email.toLowerCase() === id || m.userId.toLowerCase() === id,
        );
        return match?.displayName ?? undefined;
      },
      onToggleChecklist: this.opts.isReadOnly() || this.pendingImages > 0
        ? undefined
        : (lineIndex, checked) => {
            const next = toggleMarkdownChecklistLine(
              this.opts.textarea.value,
              lineIndex,
              checked,
            );
            if (next !== this.opts.textarea.value) {
              this.opts.textarea.value = next;
              this.opts.textarea.dispatchEvent(
                new Event("input", { bubbles: true }),
              );
              this.previewEl
                .querySelector<HTMLInputElement>(
                  `input[data-md-checklist-line="${lineIndex}"]`,
                )
                ?.focus();
            }
          },
    });
    this.previewEl.replaceChildren(rendered);
  }

  private async enterRichEdit(): Promise<void> {
    if (
      this.opts.isReadOnly() ||
      this.opts.isDestroyed() ||
      this.mode !== "rich" ||
      this.editingRich ||
      this.loadingEditor
    ) {
      return;
    }
    this.ensureMembersLoaded();
    this.editingRich = true;
    if (this.editor) {
      this.syncLayout();
      this.editor.focus();
      return;
    }
    this.loadingEditor = true;
    this.syncLayout();
    this.richHost.replaceChildren(
      el("p", { cls: "prood-count", text: this.opts.t("desc.loadingEditor") }),
    );
    const mountGen = ++this.editorMountGen;
    try {
      const mod = await loadMarkdownEditorModule();
      if (
        this.opts.isDestroyed() ||
        this.opts.isReadOnly() ||
        this.mode !== "rich" ||
        !this.editingRich ||
        mountGen !== this.editorMountGen
      ) {
        return;
      }
      this.richHost.replaceChildren();
      this.editor = mod.mountMarkdownEditor({
        container: this.richHost,
        layout: "description",
        markdown: this.opts.textarea.value,
        readonly: false,
        locale: this.opts.getLocale(),
        theme: getTheme(),
        placeholder: this.opts.t("taskPane.descriptionHint"),
        getMentionMembers: () =>
          this.membersProjectId === this.opts.getProjectId()
            ? this.members.filter((m) => m.effectiveRole !== null)
            : [],
        onBlockedMediaUrl: () => {
          this.opts.onNotice?.(this.opts.t("md.blockedImageUrl"));
        },
        uploadImage: async (file) => {
          this.pendingImages++;
          this.mdBtn.disabled = true;
          const res = await (this.opts.uploadAttachment ?? uploadAttachment)({
            workspaceId: this.opts.getWorkspaceId(),
            ownerType: "task",
            ownerId: this.opts.getTaskId(),
            file,
            idempotencyKey: idempotencyKey(),
          }).finally(() => {
            // Nobita applies the result after this callback resolves.
            setTimeout(() => {
              if (mountGen !== this.editorMountGen || this.opts.isDestroyed()) return;
              if (--this.pendingImages > 0) return;
              this.mdBtn.disabled = false;
              if (!this.editingRich) {
                this.destroyEditor();
                this.renderPreview();
              }
            }, 0);
          });
          if (!res.ok) {
            this.opts.onError?.(this.opts.t("md.uploadError"));
            throw new Error(res.code);
          }
          return {
            src: res.data.attachment.url,
            alt: res.data.attachment.filename,
          };
        },
        onChange: (nextMarkdown) => {
          if (mountGen !== this.editorMountGen || this.opts.isDestroyed() || this.opts.isReadOnly()) return;
          if (this.opts.textarea.value !== nextMarkdown) {
            this.opts.textarea.value = nextMarkdown;
            this.syncEmptyAttr();
            this.emittingFromEditor = true;
            try {
              this.opts.textarea.dispatchEvent(
                new Event("input", { bubbles: true }),
              );
            } finally {
              this.emittingFromEditor = false;
            }
          }
        },
      });
      this.editor.focus();
    } catch {
      if (this.opts.isDestroyed() || mountGen !== this.editorMountGen) return;
      // Graceful fallback to Markdown textarea when Nobita lite fails to load.
      this.editingRich = false;
      this.mode = "markdown";
      this.syncLayout();
      this.opts.textarea.focus();
    } finally {
      if (mountGen === this.editorMountGen) {
        this.loadingEditor = false;
      }
    }
  }

  private destroyEditor(): void {
    this.editorMountGen += 1;
    this.pendingImages = 0;
    this.mdBtn.disabled = false;
    this.loadingEditor = false;
    this.composingTarget = null;
    this.editor?.destroy();
    this.editor = null;
    this.richHost.replaceChildren();
  }

  isEditing(): boolean {
    const composing =
      this.composingTarget !== null && this.composingTarget instanceof Node && this.composingTarget.isConnected;
    if (this.editingRich || this.loadingEditor || this.pendingImages || composing) {
      return true;
    }
    if (
      this.mode === "markdown" &&
      typeof document !== "undefined" &&
      document.activeElement === this.opts.textarea
    ) {
      return true;
    }
    return false;
  }

  syncValueFromTextarea(): void {
    this.syncEmptyAttr();
    if (this.editor) {
      this.editor.setMarkdown(this.opts.textarea.value);
    }
    this.renderPreview();
  }

  syncReadOnly(): void {
    if (this.opts.isReadOnly()) {
      this.destroyEditor();
      this.editingRich = false;
      this.mentionPopover?.destroy();
      this.mentionPopover = null;
    } else {
      this.ensureMentionPopover();
    }
    this.syncLayout();
    this.renderPreview();
    this.syncEmptyAttr();
    this.syncEditingAttr();
  }

  destroy(): void {
    this.element.ownerDocument.removeEventListener("click", this.onOutsideClick, true);
    this.destroyEditor();
    this.mentionPopover?.destroy();
    this.mentionPopover = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
  }
}
