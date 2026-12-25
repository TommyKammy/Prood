import type { ProjectMessageReplyDto } from "@prood/contracts";
import type { ProjectMessageId } from "@prood/domain";
import { el } from "../dom.js";
import { createProjectMessageReply } from "../messages-api.js";
import type { MessageContext } from "./context.js";
import { createMessageEditor, type MessageDraft, type MessageEditor } from "./editor.js";

export function createReplyComposer(context: MessageContext, options: {
  getSelectedId: () => ProjectMessageId | null;
  onCreated: (messageId: ProjectMessageId, reply: ProjectMessageReplyDto) => void;
  renderDetail: () => void;
  flushRefresh: () => void;
}) {
  const { projectId, t, feedback, canWrite } = context;
  const drafts = new Map<ProjectMessageId, MessageDraft>();
  const pending = new Set<ProjectMessageId>();
  let mounted: { id: ProjectMessageId; editor: MessageEditor } | null = null;
  let focused = false;
  let composing = false;
  let destroyed = false;

  const unmount = () => {
    focused = false;
    composing = false;
    if (!mounted) return;
    const draft = drafts.get(mounted.id);
    if (draft && !draft.body && !draft.preview) drafts.delete(mounted.id);
    mounted.editor.destroy();
    mounted = null;
  };

  const submitReply = async (id: ProjectMessageId): Promise<void> => {
    if (destroyed || options.getSelectedId() !== id || !canWrite() || pending.has(id)) return;
    const body = drafts.get(id)?.body.trim();
    if (!body) {
      feedback.error(t("messages.validationRequired"));
      return;
    }
    pending.add(id);
    feedback.error("");
    options.renderDetail();
    try {
      const res = await createProjectMessageReply(projectId, id, { body });
      if (destroyed) return;
      // A successful reply clears only its own thread, even if another one is open.
      if (res.ok) drafts.delete(id);
      if (options.getSelectedId() !== id) return;
      if (res.ok) options.onCreated(id, res.data.reply);
      else feedback.error(t("messages.actionError"));
    } finally {
      pending.delete(id);
      if (!destroyed && options.getSelectedId() === id) {
        options.renderDetail();
        options.flushRefresh();
      }
    }
  };

  const render = (id: ProjectMessageId) => {
    const draft = drafts.get(id) ?? { body: "", preview: false };
    drafts.set(id, draft);
    const isReplyBusy = pending.has(id);
    const editor = createMessageEditor(context, {
      draft,
      isBusy: () => pending.has(id),
      reply: true,
      placeholder: true,
      dataPrefix: "msg-reply-md",
      bodyAttribute: "data-message-reply-body",
    });
    mounted = { id, editor };
    const { textarea } = editor;
    textarea.addEventListener("focus", () => {
      focused = true;
    });
    textarea.addEventListener("blur", () => {
      focused = false;
      options.flushRefresh();
    });
    textarea.addEventListener("compositionstart", () => {
      composing = true;
    });
    textarea.addEventListener("compositionend", () => {
      composing = false;
      if (!pending.has(id)) draft.body = textarea.value;
      options.flushRefresh();
    });
    return el(
      "form",
      {
        cls: "prood-messages-reply-composer",
        attrs: { "data-message-reply-form": "true" },
        on: {
          submit: (ev: Event) => {
            ev.preventDefault();
            void submitReply(id);
          },
        },
      },
      editor.element,
      el(
        "div",
        { cls: "prood-messages-composer-actions" },
        el("button", {
          type: "submit",
          cls: "prood-btn-primary prood-btn-compact",
          disabled: isReplyBusy,
          text: t(isReplyBusy ? "messages.replying" : "messages.replySubmit"),
          attrs: { "data-message-reply-submit": "true" },
        }),
      ),
    );
  };

  return {
    render,
    unmount,
    isEditing: () => focused || composing,
    isPending: (id: ProjectMessageId) => pending.has(id),
    clear: (id: ProjectMessageId) => drafts.delete(id),
    destroy() {
      destroyed = true;
      unmount();
      drafts.clear();
    },
  };
}
