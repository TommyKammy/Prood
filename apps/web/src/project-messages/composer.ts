import type { ProjectMessageDto } from "@prood/contracts";
import type { ProjectMessageId } from "@prood/domain";
import { el } from "../dom.js";
import { createProjectMessage } from "../messages-api.js";
import type { MessageContext } from "./context.js";
import { createMessageEditor, type MessageEditor } from "./editor.js";

export function createMessageComposer(
  context: MessageContext,
  composerHost: HTMLElement,
  getSelectedId: () => ProjectMessageId | null,
  onCreated: (message: ProjectMessageDto, previousId: ProjectMessageId | null) => void,
) {
  const { t, canWrite, feedback, projectId } = context;
  let destroyed = false;
  let editor: MessageEditor | null = null;
  let draft = { title: "", body: "", preview: false };
  let open = false;
  let busy = false;

  const renderComposer = (): void => {
    editor?.destroy();
    editor = null;
    if (!open || !canWrite()) {
      composerHost.hidden = true;
      composerHost.replaceChildren();
      return;
    }
    composerHost.hidden = false;

    const titleInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.title,
      disabled: busy,
      attrs: {
        placeholder: t("messages.titlePlaceholder"),
        "aria-label": t("messages.titleLabel"),
        "data-messages-composer-title": "true",
        maxlength: "200",
      },
    }) as HTMLInputElement;
    titleInput.addEventListener("input", () => {
      if (busy) return;
      draft.title = titleInput.value;
    });

    editor = createMessageEditor(context, {
      draft,
      isBusy: () => busy,
      dataPrefix: "msg-composer-md",
      bodyAttribute: "data-messages-composer-body",
      placeholder: true,
    });

    const submitBtn = el("button", {
      type: "submit",
      cls: "prood-btn-primary prood-btn-compact",
      disabled: busy,
      text: t(busy ? "messages.posting" : "messages.post"),
      attrs: { "data-messages-composer-submit": "true" },
    }) as HTMLButtonElement;

    const cancelBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: busy,
      text: t("messages.cancel"),
      on: {
        click: () => {
          open = false;
          draft.preview = false;
          renderComposer();
        },
      },
    });

    const form = el(
      "form",
      {
        cls: "prood-messages-composer",
        attrs: { "data-messages-composer": "true" },
        on: {
          submit: (ev: Event) => {
            ev.preventDefault();
            void submitNewMessage();
          },
        },
      },
      el("div", { cls: "prood-messages-composer-title", text: t("messages.newHeading") }),
      titleInput,
      editor.element,
      el("div", { cls: "prood-messages-composer-actions" }, submitBtn, cancelBtn),
    );
    composerHost.replaceChildren(form);
  };

  const submitNewMessage = async (): Promise<void> => {
    if (destroyed || !canWrite() || busy) return;
    const title = draft.title.trim();
    const body = draft.body.trim();
    if (!title || !body) {
      feedback.error(t("messages.validationRequired"));
      return;
    }
    const previousId = getSelectedId();
    busy = true;
    feedback.clear();
    renderComposer();
    try {
      const res = await createProjectMessage(projectId, { title, body });
      if (destroyed) return;
      if (!res.ok) {
        feedback.error(t("messages.actionError"));
        return;
      }
      draft = { title: "", body: "", preview: false };
      open = false;
      feedback.notice(t("messages.createdNotice"));
      onCreated(res.data.message, previousId);
    } finally {
      if (!destroyed) {
        busy = false;
        renderComposer();
      }
    }
  };

  return {
    render: renderComposer,
    toggle() {
      if (destroyed || !canWrite()) return;
      open = !open;
      feedback.clear();
      renderComposer();
    },
    destroy() {
      destroyed = true;
      editor?.destroy();
    },
  };
}
