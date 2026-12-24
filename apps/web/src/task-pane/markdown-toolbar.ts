import type { TaskPublicId, WorkspaceId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { uploadAttachment } from "../task-api.js";
import { idempotencyKey } from "./types.js";

export type MarkdownFormatAction =
  | "bold"
  | "italic"
  | "code"
  | "checklist"
  | "link"
  | "image";

export function applyMarkdownWrap(
  textarea: HTMLTextAreaElement,
  prefix: string,
  suffix: string,
  placeholder: string,
): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const selected = textarea.value.slice(start, end) || placeholder;
  const next = `${textarea.value.slice(0, start)}${prefix}${selected}${suffix}${textarea.value.slice(end)}`;
  textarea.value = next;
  const selStart = start + prefix.length;
  textarea.setSelectionRange(selStart, selStart + selected.length);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function applyMarkdownLinePrefix(
  textarea: HTMLTextAreaElement,
  prefix: string,
): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const lineStart =
    start === 0 ? 0 : textarea.value.lastIndexOf("\n", start - 1) + 1;
  const next = `${textarea.value.slice(0, lineStart)}${prefix}${textarea.value.slice(lineStart)}`;
  textarea.value = next;
  const caret = start + prefix.length;
  textarea.setSelectionRange(caret, caret);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function insertMarkdownTextAtCursor(
  textarea: HTMLTextAreaElement,
  insertion: string,
): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const next = `${textarea.value.slice(0, start)}${insertion}${textarea.value.slice(end)}`;
  textarea.value = next;
  const caret = start + insertion.length;
  textarea.setSelectionRange(caret, caret);
  if (!textarea.closest("[hidden]")) {
    textarea.focus();
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

export function createMarkdownToolbar(options: {
  textarea: HTMLTextAreaElement;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  getWorkspaceId?: () => WorkspaceId;
  getTaskId?: () => TaskPublicId;
  enableImageUpload?: boolean;
  disabled?: () => boolean;
  onUploadError?: (msg: string) => void;
  upload?: typeof uploadAttachment;
  preview?: {
    isPreview: () => boolean;
    onToggle: () => void;
  };
  dataPrefix?: string;
}): HTMLElement {
  const prefix = options.dataPrefix ?? "md-toolbar";
  const imageUploadEnabled =
    options.enableImageUpload ??
    Boolean(options.getTaskId && options.getWorkspaceId);
  const bar = el("div", {
    cls: "prood-md-toolbar",
    attrs: {
      role: "toolbar",
      "aria-label": options.t("md.toolbar"),
      [`data-${prefix}`]: "true",
    },
  });

  const fileInput = el("input", {
    type: "file",
    cls: "prood-md-file-input",
    attrs: {
      accept: "image/png,image/jpeg,image/gif,image/webp,image/avif",
      hidden: "true",
      [`data-${prefix}-file`]: "true",
    },
  });

  let uploading = false;

  const isDisabled = () => uploading || Boolean(options.disabled?.());
  const formatButtons: HTMLButtonElement[] = [];

  const isFormatDisabled = () =>
    isDisabled() || Boolean(options.preview?.isPreview());

  const syncFormatDisabled = () => {
    const off = Boolean(options.preview?.isPreview());
    for (const btn of formatButtons) {
      btn.disabled = off;
    }
  };

  const makeBtn = (
    action: MarkdownFormatAction,
    glyph: string,
    labelKey: MessageKey,
    onClick: () => void,
  ) => {
    const btn = el("button", {
      type: "button",
      cls: "prood-md-toolbar-btn",
      text: glyph,
      disabled: Boolean(options.preview?.isPreview()),
      attrs: {
        [`data-${prefix}-${action}`]: "true",
        "aria-label": options.t(labelKey),
        title: options.t(labelKey),
      },
      on: {
        // Keep textarea focus / selection intact when clicking toolbar buttons.
        mousedown: (ev: Event) => ev.preventDefault(),
        click: () => {
          if (isFormatDisabled()) return;
          onClick();
        },
      },
    });
    formatButtons.push(btn);
    return btn;
  };

  bar.append(
    makeBtn("bold", "B", "md.bold", () =>
      applyMarkdownWrap(options.textarea, "**", "**", "bold"),
    ),
    makeBtn("italic", "I", "md.italic", () =>
      applyMarkdownWrap(options.textarea, "*", "*", "italic"),
    ),
    makeBtn("code", "</>", "md.code", () =>
      applyMarkdownWrap(options.textarea, "`", "`", "code"),
    ),
    makeBtn("checklist", "☑", "md.checklist", () =>
      applyMarkdownLinePrefix(options.textarea, "- [ ] "),
    ),
    makeBtn("link", "🔗", "md.link", () =>
      applyMarkdownWrap(options.textarea, "[", "](https://example.com)", "link"),
    ),
  );

  if (imageUploadEnabled && options.getWorkspaceId && options.getTaskId) {
    const getWorkspaceId = options.getWorkspaceId;
    const getTaskId = options.getTaskId;
    bar.append(
      makeBtn("image", "🖼", "md.image", () => {
        fileInput.value = "";
        fileInput.click();
      }),
      fileInput,
    );

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file || isFormatDisabled()) return;
      uploading = true;
      bar.setAttribute("aria-busy", "true");
      void (options.upload ?? uploadAttachment)({
        workspaceId: getWorkspaceId(),
        ownerType: "task",
        ownerId: getTaskId(),
        file,
        idempotencyKey: idempotencyKey(),
      })
        .then((res) => {
          if (!res.ok) {
            options.onUploadError?.(options.t("md.uploadError"));
            return;
          }
          if (options.disabled?.() || !options.textarea.isConnected) {
            return;
          }
          const safeAlt = (res.data.attachment.filename || "image")
            .replace(/[\[\]\r\n]/g, "")
            .trim() || "image";
          insertMarkdownTextAtCursor(
            options.textarea,
            `![${safeAlt}](${res.data.attachment.url})`,
          );
        })
        .catch(() => {
          options.onUploadError?.(options.t("md.uploadError"));
        })
        .finally(() => {
          uploading = false;
          bar.removeAttribute("aria-busy");
        });
    });
  }

  if (options.preview) {
    const previewCfg = options.preview;
    const toggleBtn = el("button", {
      type: "button",
      cls: "prood-md-toolbar-btn prood-md-toolbar-preview",
      text: options.t(previewCfg.isPreview() ? "md.write" : "md.preview"),
      attrs: {
        [`data-${prefix}-preview`]: "true",
        "aria-pressed": String(previewCfg.isPreview()),
      },
      on: {
        click: () => {
          previewCfg.onToggle();
          const active = previewCfg.isPreview();
          toggleBtn.textContent = options.t(active ? "md.write" : "md.preview");
          toggleBtn.setAttribute("aria-pressed", String(active));
          syncFormatDisabled();
        },
      },
    });
    bar.append(toggleBtn);
    syncFormatDisabled();
  }

  return bar;
}
