import { el } from "../dom.js";
import { createMarkdownToolbar } from "../task-pane/markdown-toolbar.js";
import { MentionPopoverController } from "../task-pane/mention-popover.js";
import type { MessageContext } from "./context.js";

export interface MessageDraft {
  body: string;
  preview: boolean;
}

export function createMessageEditor(
  { t, getMembers, buildMarkdownBox }: MessageContext,
  options: {
    draft: MessageDraft;
    isBusy: () => boolean;
    dataPrefix: string;
    bodyAttribute: string;
    reply?: boolean;
    placeholder?: boolean;
  },
) {
  const { draft, isBusy, reply } = options;
  const textarea = el("textarea", {
    cls: "prood-textarea prood-messages-textarea",
    val: draft.body,
    disabled: isBusy(),
    attrs: {
      rows: reply ? "3" : "5",
      "aria-label": t(reply ? "messages.replyLabel" : "messages.bodyLabel"),
      [options.bodyAttribute]: "true",
      ...(options.placeholder
        ? { placeholder: t(reply ? "messages.replyPlaceholder" : "messages.bodyPlaceholder") }
        : {}),
    },
  }) as HTMLTextAreaElement;
  textarea.addEventListener("input", () => {
    if (!isBusy()) draft.body = textarea.value;
  });

  const previewBox = el("div", {
    cls: "prood-md-preview-box prood-messages-preview-box",
  });
  const syncPreview = () => {
    previewBox.hidden = !draft.preview;
    textarea.hidden = draft.preview;
    if (draft.preview) previewBox.replaceChildren(buildMarkdownBox(draft.body));
  };
  syncPreview();
  const toolbar = createMarkdownToolbar({
    textarea,
    t,
    enableImageUpload: false,
    dataPrefix: options.dataPrefix,
    disabled: isBusy,
    preview: {
      isPreview: () => draft.preview,
      onToggle: () => {
        draft.preview = !draft.preview;
        syncPreview();
        if (!draft.preview) textarea.focus();
      },
    },
  });
  const mentionHost = el("div", { cls: "prood-mention-host" });
  const mentions = new MentionPopoverController({
    textarea,
    host: mentionHost,
    t,
    getMembers,
    isDisabled: () => isBusy() || draft.preview,
  });
  return {
    element: el("div", { cls: "prood-messages-editor" }, toolbar, textarea, previewBox, mentionHost),
    textarea,
    destroy: () => mentions.destroy(),
  };
}

export type MessageEditor = ReturnType<typeof createMessageEditor>;
