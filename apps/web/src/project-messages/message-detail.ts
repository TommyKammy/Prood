import type {
  ProjectMessageDto,
  ProjectMessageReplyDto,
  ProjectSectionDto,
} from "@prood/contracts";
import type { ProjectMessageId, ProjectMessageReplyId, TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import {
  convertProjectMessageToTask,
  deleteProjectMessage,
  deleteProjectMessageReply,
  pinProjectMessage,
  updateProjectMessage,
  updateProjectMessageReply,
} from "../messages-api.js";
import { createMessageReactions } from "./reactions.js";
import { formatDateTime, summarizePlainText, type MessageContext } from "./context.js";
import { populateAssigneeOptions, renderConversionForm, type ConversionTarget } from "./conversion-form.js";
import { createDetailLoader } from "./detail-loader.js";
import { createMessageEditor, type MessageEditor } from "./editor.js";
import type { MessageList } from "./message-list.js";
import { createReplyComposer } from "./reply-composer.js";

export function createMessageDetail(
  context: MessageContext,
  detailPane: HTMLElement,
  list: MessageList,
  options: {
    getSections?: () => readonly ProjectSectionDto[];
    onOpenTask: (id: TaskPublicId) => void;
    onTaskCreated?: () => void;
    onMessageUrlChange?: (id: ProjectMessageId | null, opts?: { push?: boolean }) => void;
  },
) {
  const { t, canWrite, projectId, buildMarkdownBox, feedback } = context;
  let destroyed = false;
  let selectedId: ProjectMessageId | null = null;
  let selectedMessage: ProjectMessageDto | null = null;
  let replies: ProjectMessageReplyDto[] = [];
  let detailLoading = false;
  let detailError = "";

  let editingMessage = false;
  let editMsgTitle = "";
  let messageDraft = { body: "", preview: false };
  let confirmDeleteMsg = false;

  let editingReplyId: ProjectMessageReplyId | null = null;
  let replyDraft = { body: "", preview: false };
  let confirmDeleteReplyId: ProjectMessageReplyId | null = null;

  let convertTarget: ConversionTarget | null = null;
  const busyConvertKeys = new Set<string>();
  const convertKey = (msgId: ProjectMessageId, replyId?: ProjectMessageReplyId): string =>
    replyId ? `${msgId}:${replyId}` : msgId;
  const isCurrentConvertBusy = (): boolean =>
    Boolean(
      selectedId &&
        convertTarget &&
        busyConvertKeys.has(convertKey(selectedId, convertTarget.replyId)),
    );

  const busyEditMessageIds = new Set<ProjectMessageId>();
  const busyEditReplyIds = new Set<ProjectMessageReplyId>();

  const activeEditors: MessageEditor[] = [];

  const isDetailRefreshDeferred = (): boolean =>
    editingMessage ||
    editingReplyId !== null ||
    convertTarget !== null ||
    replyComposer.isEditing() ||
    reactions.isActive() ||
    (selectedId !== null && replyComposer.isPending(selectedId)) ||
    (selectedId !== null && busyEditMessageIds.has(selectedId)) ||
    replies.some(reply => busyEditReplyIds.has(reply.id)) ||
    isCurrentConvertBusy() ||
    confirmDeleteMsg ||
    confirmDeleteReplyId !== null;

  const loader = createDetailLoader(projectId, {
    isEditing: isDetailRefreshDeferred,
    onLoaded(message, incomingReplies, render) {
      detailLoading = false;
      detailError = "";
      selectedMessage = message;
      replies = incomingReplies;
      list.upsert(message, { insertIfMissing: false });
      list.render();
      if (render) renderDetail();
    },
    onError(notFound) {
      detailLoading = false;
      selectedMessage = null;
      replies = [];
      detailError = t(notFound ? "messages.notFound" : "messages.loadError");
      renderDetail();
    },
  });
  const flushPendingSilentRefresh = loader.flush;
  const reactions = createMessageReactions(context, {
    getSelectedId: () => selectedId,
    getReactions: (replyId) => replyId
      ? replies.find(reply => reply.id === replyId)?.reactions ?? []
      : selectedMessage?.reactions ?? [],
    onChange(next, replyId) {
      if (replyId) {
        loader.replyReacted(replyId, next);
        replies = replies.map(reply => reply.id === replyId ? { ...reply, reactions: next } : reply);
      } else if (selectedMessage) {
        loader.messageReacted(selectedMessage.id, next);
        selectedMessage = { ...selectedMessage, reactions: next };
        list.upsert(selectedMessage, { insertIfMissing: false });
        list.invalidateStaleLoads();
        list.render();
      }
    },
    flushRefresh: loader.flush,
  });
  const replyComposer = createReplyComposer(context, {
    getSelectedId: () => selectedId,
    renderDetail: () => renderDetail(),
    flushRefresh: loader.flush,
    onCreated(messageId, reply) {
      loader.invalidate();
      const existingIdx = replies.findIndex((r) => r.id === reply.id);
      if (existingIdx >= 0) {
        replies = [
          ...replies.slice(0, existingIdx),
          reply,
          ...replies.slice(existingIdx + 1),
        ];
      } else {
        replies = [...replies, reply];
      }
      if (selectedMessage && selectedMessage.id === messageId) {
        const updated: ProjectMessageDto = {
          ...selectedMessage,
          replyCount: selectedMessage.replyCount + (existingIdx >= 0 ? 0 : 1),
          lastReplyAt: reply.createdAt,
        };
        selectedMessage = updated;
        list.upsert(updated, { insertIfMissing: false });
      }
      list.invalidateStaleLoads();
      list.render();
    },
  });

  const disposeDetailWidgets = (): void => {
    replyComposer.unmount();
    reactions.unmount();
    while (activeEditors.length > 0) {
      activeEditors.pop()?.destroy();
    }
  };

  const refreshAssignees = () => {
    const select = detailPane.querySelector<HTMLSelectElement>("[data-message-convert-assignee]");
    const target = convertTarget;
    if (!select || !target) return;
    const members = context.getMembers();
    if (!members.some(m => m.userId === target.assigneeId)) target.assigneeId = "";
    populateAssigneeOptions(select, target.assigneeId, members, t);
  };

  const renderConvertedTaskLink = (
    task: NonNullable<ProjectMessageDto["convertedTask"]>,
  ): HTMLElement => {
    if (task.deleted) {
      return el("span", {
        cls: "prood-badge is-muted",
        text: t("messages.convertedTaskDeleted"),
      });
    }
    return el("button", {
      type: "button",
      cls: "prood-message-task-link",
      text: `↗ ${task.issueKey ? `${task.issueKey} ` : ""}${task.title}`,
      attrs: { "data-message-open-task": task.id },
      on: { click: () => options.onOpenTask(task.id) },
    });
  };

  const renderConvertForm = () => {
    if (!convertTarget || !canWrite()) return null;
    return renderConversionForm({
      target: convertTarget,
      sections: options.getSections?.() ?? [],
      members: context.getMembers(),
      t,
      isBusy: isCurrentConvertBusy,
      onSubmit: () => void submitConvertToTask(),
      onCancel: () => {
        convertTarget = null;
        renderDetail();
        flushPendingSilentRefresh();
      },
    });
  };

  const renderDetail = (): void => {
    disposeDetailWidgets();
    if (!selectedId) {
      detailPane.replaceChildren(
        el("p", { cls: "prood-messages-empty", text: t("messages.selectPrompt") }),
      );
      return;
    }
    if (detailLoading && !selectedMessage) {
      detailPane.replaceChildren(
        el("p", { cls: "prood-messages-empty", text: t("messages.loading") }),
      );
      return;
    }
    if (detailError) {
      detailPane.replaceChildren(
        el("div", {
          cls: "prood-messages-banner is-error",
          attrs: { role: "alert" },
          text: detailError,
        }),
      );
      return;
    }
    if (!selectedMessage) {
      detailPane.replaceChildren(
        el("p", { cls: "prood-messages-empty", text: t("messages.notFound") }),
      );
      return;
    }

    const msg = selectedMessage;
    const writable = canWrite();
    const headerActions: Node[] = [];
    if (writable && msg.canPin) {
      headerActions.push(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t(msg.pinnedAt ? "messages.unpin" : "messages.pin"),
          attrs: { "data-message-pin": msg.id },
          on: { click: () => void togglePin(msg) },
        }),
      );
    }
    if (writable && (!msg.convertedTask || msg.convertedTask.deleted)) {
      headerActions.push(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("messages.convertToTask"),
          attrs: { "data-message-convert": msg.id },
          on: {
            click: () => {
              convertTarget = {
                expectedVersion: msg.version,
                title: msg.title,
                sectionId: "",
                assigneeId: "",
                dueOn: "",
              };
              renderDetail();
            },
          },
        }),
      );
    }
    if (writable && msg.canEdit && !editingMessage) {
      headerActions.push(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("messages.edit"),
          attrs: { "data-message-edit": msg.id },
          on: {
            click: () => {
              editingMessage = true;
              editMsgTitle = msg.title;
              messageDraft = { body: msg.body, preview: false };
              confirmDeleteMsg = false;
              renderDetail();
            },
          },
        }),
      );
    }
    if (writable && msg.canDelete) {
      if (confirmDeleteMsg) {
        headerActions.push(
          el("button", {
            type: "button",
            cls: "prood-btn-danger prood-btn-compact",
            text: t("messages.confirmDelete"),
            attrs: { "data-message-delete-confirm": msg.id },
            on: { click: () => void handleDeleteMessage(msg) },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("messages.cancel"),
            on: {
              click: () => {
                confirmDeleteMsg = false;
                renderDetail();
                flushPendingSilentRefresh();
              },
            },
          }),
        );
      } else {
        headerActions.push(
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("messages.delete"),
            attrs: { "data-message-delete": msg.id },
            on: {
              click: () => {
                confirmDeleteMsg = true;
                renderDetail();
              },
            },
          }),
        );
      }
    }

    let bodyNode: Node;
    if (editingMessage) {
      const isEditMsgBusy = busyEditMessageIds.has(msg.id);
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: editMsgTitle,
        disabled: isEditMsgBusy,
        attrs: {
          "aria-label": t("messages.titleLabel"),
          "data-message-edit-title": "true",
          maxlength: "200",
        },
      }) as HTMLInputElement;
      titleInput.addEventListener("input", () => {
        if (busyEditMessageIds.has(msg.id)) return;
        editMsgTitle = titleInput.value;
      });
      const editor = createMessageEditor(context, {
        draft: messageDraft,
        isBusy: () => busyEditMessageIds.has(msg.id),
        dataPrefix: "msg-edit-md",
        bodyAttribute: "data-message-edit-body",
      });
      activeEditors.push(editor);
      bodyNode = el(
        "form",
        {
          cls: "prood-messages-edit-form",
          on: {
            submit: (ev: Event) => {
              ev.preventDefault();
              void handleUpdateMessage(msg);
            },
          },
        },
        titleInput,
        editor.element,
        el(
          "div",
          { cls: "prood-messages-composer-actions" },
          el("button", {
            type: "submit",
            cls: "prood-btn-primary prood-btn-compact",
            disabled: isEditMsgBusy,
            text: t("messages.save"),
            attrs: { "data-message-edit-save": "true" },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: isEditMsgBusy,
            text: t("messages.cancel"),
            on: {
              click: () => {
                editingMessage = false;
                renderDetail();
                flushPendingSilentRefresh();
              },
            },
          }),
        ),
      );
    } else {
      bodyNode = buildMarkdownBox(msg.body);
    }

    const article = el(
      "article",
      {
        cls: "prood-message-detail-card",
        attrs: { "data-message-detail": msg.id },
      },
      el(
        "header",
        { cls: "prood-message-detail-header" },
        el(
          "div",
          { cls: "prood-message-detail-titles" },
          msg.pinnedAt
            ? el("span", {
                cls: "prood-badge prood-message-pin-badge",
                text: t("messages.pinnedBadge"),
              })
            : null,
          el("h2", { cls: "prood-message-detail-title", text: msg.title }),
          el("p", {
            cls: "prood-message-detail-meta",
            text: `${msg.author.displayName} · ${formatDateTime(context.i18n, msg.createdAt)}`,
          }),
        ),
        headerActions.length > 0
          ? el("div", { cls: "prood-message-detail-actions" }, ...headerActions)
          : null,
      ),
      msg.convertedTask
        ? el("div", { cls: "prood-message-converted-bar" }, renderConvertedTaskLink(msg.convertedTask))
        : null,
      bodyNode,
      reactions.render(msg.id),
      convertTarget && !convertTarget.replyId ? renderConvertForm() : null,
    );

    const repliesSection = el("div", {
      cls: "prood-message-replies",
      attrs: { "data-message-replies": "true" },
    });
    repliesSection.append(
      el("h3", {
        cls: "prood-message-replies-heading",
        text: t("messages.repliesHeading", { count: replies.length }),
      }),
    );

    for (const reply of replies) {
      const rActions: Node[] = [];
      if (writable && (!reply.convertedTask || reply.convertedTask.deleted)) {
        rActions.push(
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("messages.convertToTask"),
            attrs: { "data-reply-convert": reply.id },
            on: {
              click: () => {
                convertTarget = {
                  expectedVersion: reply.version,
                  replyId: reply.id,
                  title: summarizePlainText(reply.body).slice(0, 120) || msg.title,
                  sectionId: "",
                  assigneeId: "",
                  dueOn: "",
                };
                renderDetail();
              },
            },
          }),
        );
      }
      if (writable && reply.canEdit && editingReplyId !== reply.id) {
        rActions.push(
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("messages.edit"),
            attrs: { "data-reply-edit": reply.id },
            on: {
              click: () => {
                editingReplyId = reply.id;
                replyDraft = { body: reply.body, preview: false };
                confirmDeleteReplyId = null;
                renderDetail();
              },
            },
          }),
        );
      }
      if (writable && reply.canDelete) {
        if (confirmDeleteReplyId === reply.id) {
          rActions.push(
            el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              text: t("messages.confirmDelete"),
              attrs: { "data-reply-delete-confirm": reply.id },
              on: { click: () => void handleDeleteReply(msg.id, reply) },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("messages.cancel"),
              on: {
                click: () => {
                  confirmDeleteReplyId = null;
                  renderDetail();
                  flushPendingSilentRefresh();
                },
              },
            }),
          );
        } else {
          rActions.push(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("messages.delete"),
              attrs: { "data-reply-delete": reply.id },
              on: {
                click: () => {
                  confirmDeleteReplyId = reply.id;
                  renderDetail();
                },
              },
            }),
          );
        }
      }

      let rBodyNode: Node;
      if (editingReplyId === reply.id) {
        const isEditReplyBusy = busyEditReplyIds.has(reply.id);
        const editor = createMessageEditor(context, {
          draft: replyDraft,
          isBusy: () => busyEditReplyIds.has(reply.id),
          reply: true,
          dataPrefix: `reply-edit-md-${reply.id}`,
          bodyAttribute: "data-reply-edit-body",
        });
        activeEditors.push(editor);
        rBodyNode = el(
          "form",
          {
            cls: "prood-messages-edit-form",
            on: {
              submit: (ev: Event) => {
                ev.preventDefault();
                void handleUpdateReply(msg.id, reply);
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
              disabled: isEditReplyBusy,
              text: t("messages.save"),
              attrs: { "data-reply-edit-save": "true" },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: isEditReplyBusy,
              text: t("messages.cancel"),
              on: {
                click: () => {
                  editingReplyId = null;
                  renderDetail();
                  flushPendingSilentRefresh();
                },
              },
            }),
          ),
        );
      } else {
        rBodyNode = buildMarkdownBox(reply.body);
      }

      repliesSection.append(
        el(
          "article",
          {
            cls: "prood-message-reply-card",
            attrs: { "data-message-reply": reply.id },
          },
          el(
            "header",
            { cls: "prood-message-reply-header" },
            el("span", {
              cls: "prood-message-reply-meta",
              text: `${reply.author.displayName} · ${formatDateTime(context.i18n, reply.createdAt)}`,
            }),
            rActions.length > 0
              ? el("div", { cls: "prood-message-detail-actions" }, ...rActions)
              : null,
          ),
          reply.convertedTask
            ? el("div", { cls: "prood-message-converted-bar" }, renderConvertedTaskLink(reply.convertedTask))
            : null,
          rBodyNode,
          reactions.render(msg.id, reply.id),
          convertTarget?.replyId === reply.id ? renderConvertForm() : null,
        ),
      );
    }

    if (writable) repliesSection.append(replyComposer.render(msg.id));

    detailPane.replaceChildren(article, repliesSection);
  };

  const resetSelectionState = (nextSelectedId: ProjectMessageId | null): void => {
    loader.reset();
    selectedId = nextSelectedId;
    selectedMessage = null;
    replies = [];
    detailLoading = false;
    detailError = "";
    editingMessage = false;
    confirmDeleteMsg = false;
    editingReplyId = null;
    confirmDeleteReplyId = null;
    convertTarget = null;
  };

  const selectMessage = (
    messageId: ProjectMessageId,
    opts?: { syncUrl?: boolean; push?: boolean },
  ): void => {
    if (destroyed) return;
    resetSelectionState(messageId);
    detailLoading = true;
    selectedMessage = list.find(messageId) ?? null;
    if (opts?.syncUrl !== false) {
      updateUrlMessage(messageId, { push: opts?.push });
    }
    list.render();
    renderDetail();
    if (!destroyed && selectedId === messageId) void loader.load(messageId, "select");
  };

  const updateUrlMessage = (
    id: ProjectMessageId | null,
    opts?: { push?: boolean },
  ): void => {
    options.onMessageUrlChange?.(id, opts);
  };

  const handleUpdateMessage = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canEdit || busyEditMessageIds.has(msg.id)) return;
    const trimmedTitle = editMsgTitle.trim();
    const trimmedBody = messageDraft.body.trim();
    if (!trimmedTitle || !trimmedBody) {
      feedback.error(t("messages.validationRequired"));
      return;
    }
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    busyEditMessageIds.add(msg.id);
    feedback.error("");
    renderDetail();
    try {
      const res = await updateProjectMessage(projectId, msg.id, {
        expectedVersion: current.version,
        title: trimmedTitle,
        body: trimmedBody,
      });
      if (destroyed) return;
      if (!res.ok) {
        feedback.error(t(res.status === 409 ? "messages.conflictError" : "messages.actionError"));
        if (res.status === 409 && selectedId === msg.id) {
          void loader.load(msg.id, "conflict");
        }
        return;
      }
      list.upsert(res.data.message, { insertIfMissing: false });
      list.invalidateStaleLoads();
      if (selectedId === msg.id) {
        loader.invalidate();
        editingMessage = false;
        selectedMessage = res.data.message;
        feedback.notice(t("messages.updatedNotice"));
      }
      list.render();
    } finally {
      busyEditMessageIds.delete(msg.id);
      if (!destroyed && selectedId === msg.id) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  const togglePin = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canPin) return;
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    feedback.error("");
    const res = await pinProjectMessage(projectId, msg.id, {
      expectedVersion: current.version,
      pinned: !current.pinnedAt,
    });
    if (destroyed) return;
    if (!res.ok) {
      feedback.error(t(res.status === 409 ? "messages.conflictError" : "messages.actionError"));
      if (res.status === 409 && selectedId === msg.id) {
        void loader.load(msg.id, "silent");
      }
      return;
    }
    list.upsert(res.data.message, {
      insertIfMissing: Boolean(res.data.message.pinnedAt),
      removeIfFiltered: true,
    });
    list.invalidateStaleLoads();
    if (selectedId === msg.id) {
      loader.invalidate();
      selectedMessage = res.data.message;
      list.render();
      renderDetail();
    } else {
      list.render();
    }
  };

  const handleDeleteMessage = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canDelete) return;
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    feedback.error("");
    const res = await deleteProjectMessage(projectId, msg.id, current.version);
    if (destroyed) return;
    if (!res.ok) {
      feedback.error(t(res.status === 409 ? "messages.conflictError" : "messages.actionError"));
      if (res.status === 409 && selectedId === msg.id) {
        confirmDeleteMsg = false;
        void loader.load(msg.id, "silent");
      }
      return;
    }
    const nextId = list.remove(msg.id);
    list.invalidateStaleLoads();
    replyComposer.clear(msg.id);
    feedback.notice(t("messages.deletedNotice"));
    if (selectedId !== msg.id) {
      list.render();
      return;
    }
    if (nextId) {
      selectMessage(nextId);
      return;
    }
    resetSelectionState(null);
    updateUrlMessage(null);
    list.render();
    renderDetail();
  };

  const handleUpdateReply = async (
    messageId: ProjectMessageId,
    reply: ProjectMessageReplyDto,
  ): Promise<void> => {
    if (!canWrite() || !reply.canEdit || busyEditReplyIds.has(reply.id)) return;
    const trimmedBody = replyDraft.body.trim();
    if (!trimmedBody) {
      feedback.error(t("messages.validationRequired"));
      return;
    }
    const currentReply = replies.find((r) => r.id === reply.id) ?? reply;
    busyEditReplyIds.add(reply.id);
    feedback.error("");
    renderDetail();
    try {
      const res = await updateProjectMessageReply(projectId, messageId, reply.id, {
        expectedVersion: currentReply.version,
        body: trimmedBody,
      });
      if (destroyed || selectedId !== messageId) return;
      if (!res.ok) {
        feedback.error(t(res.status === 409 ? "messages.conflictError" : "messages.actionError"));
        if (res.status === 409) {
          void loader.load(messageId, "conflict");
        }
        return;
      }
      if (editingReplyId === reply.id) {
        editingReplyId = null;
      }
      loader.invalidate();
      replies = replies.map((r) => (r.id === reply.id ? res.data.reply : r));
    } finally {
      busyEditReplyIds.delete(reply.id);
      if (!destroyed && selectedId === messageId) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  const handleDeleteReply = async (
    messageId: ProjectMessageId,
    reply: ProjectMessageReplyDto,
  ): Promise<void> => {
    if (!canWrite() || !reply.canDelete) return;
    const currentReply = replies.find((r) => r.id === reply.id) ?? reply;
    feedback.error("");
    const res = await deleteProjectMessageReply(
      projectId,
      messageId,
      reply.id,
      currentReply.version,
    );
    if (destroyed || selectedId !== messageId) return;
    if (!res.ok) {
      feedback.error(t(res.status === 409 ? "messages.conflictError" : "messages.actionError"));
      if (res.status === 409) {
        confirmDeleteReplyId = null;
        void loader.load(messageId, "silent");
      }
      return;
    }
    if (confirmDeleteReplyId === reply.id) confirmDeleteReplyId = null;
    if (editingReplyId === reply.id) editingReplyId = null;
    if (convertTarget?.replyId === reply.id) convertTarget = null;
    loader.invalidate();
    replies = replies.filter((r) => r.id !== reply.id);
    if (selectedMessage && selectedMessage.id === messageId) {
      const updated: ProjectMessageDto = {
        ...selectedMessage,
        replyCount: Math.max(0, selectedMessage.replyCount - 1),
      };
      selectedMessage = updated;
      list.upsert(updated, { insertIfMissing: false });
    }
    list.invalidateStaleLoads();
    list.render();
    renderDetail();
    flushPendingSilentRefresh();
  };

  const submitConvertToTask = async (): Promise<void> => {
    if (!canWrite() || !convertTarget || !selectedId) return;
    const messageId = selectedId;
    const target = convertTarget;
    const key = convertKey(messageId, target.replyId);
    if (busyConvertKeys.has(key)) return;
    busyConvertKeys.add(key);
    feedback.error("");
    renderDetail();
    try {
      const res = await convertProjectMessageToTask(projectId, messageId, {
        expectedVersion: target.expectedVersion,
        ...(target.replyId ? { replyId: target.replyId } : {}),
        ...(target.title.trim() ? { title: target.title.trim() } : {}),
        ...(target.sectionId ? { sectionId: target.sectionId } : {}),
        ...(target.assigneeId ? { assigneeId: target.assigneeId } : {}),
        ...(target.dueOn ? { dueOn: target.dueOn } : {}),
      });
      if (destroyed || selectedId !== messageId) return;
      if (!res.ok) {
        feedback.error(t(
          res.code === "VERSION_CONFLICT" ? "messages.conflictError" : res.status === 409 ? "messages.alreadyConverted" : "messages.actionError",
        ));
        if (res.status === 409) {
          if (convertTarget === target) convertTarget = null;
          void loader.load(messageId, "silent");
        }
        return;
      }
      if (convertTarget === target) convertTarget = null;
      loader.invalidate();
      if (res.data.message) {
        selectedMessage = res.data.message;
        list.upsert(res.data.message, { insertIfMissing: false });
        list.invalidateStaleLoads();
      }
      if (res.data.reply) {
        const updatedReply = res.data.reply;
        replies = replies.map((r) => (r.id === updatedReply.id ? updatedReply : r));
      }
      feedback.notice(t("messages.convertedNotice", { title: res.data.task.title }));
      options.onTaskCreated?.();
      list.render();
    } finally {
      busyConvertKeys.delete(key);
      if (!destroyed && selectedId === messageId) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  return {
    render: renderDetail,
    refreshAssignees,
    getSelectedId: () => selectedId,
    select: selectMessage,
    selectFirst(id: ProjectMessageId) {
      if (!selectedId && !detailError) selectMessage(id);
    },
    selectRow(id: ProjectMessageId) {
      if (selectedId !== id || !selectedMessage) selectMessage(id, { push: true });
    },
    onCreated(message: ProjectMessageDto, previousId: ProjectMessageId | null) {
      if (selectedId !== previousId || isDetailRefreshDeferred()) return;
      resetSelectionState(message.id);
      selectedMessage = message;
      updateUrlMessage(message.id, { push: true });
      renderDetail();
    },
    refresh(messageId?: string | null) {
      if (selectedId && (!messageId || selectedId === messageId)) {
        void loader.load(selectedId, "silent");
      }
    },
    destroy() {
      destroyed = true;
      resetSelectionState(null);
      disposeDetailWidgets();
      replyComposer.destroy();
    },
  };
}
