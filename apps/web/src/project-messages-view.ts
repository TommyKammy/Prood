import type {
  ProjectDto,
  ProjectMemberDto,
  ProjectMessageDto,
  ProjectMessageReplyDto,
  ProjectSectionDto,
  TaskReactionSummaryDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectMessageId,
  ProjectMessageReplyId,
  ReactionEmoji,
  SectionId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { renderMarkdownToElement } from "./markdown-render.js";
import {
  addProjectMessageReaction,
  addProjectMessageReplyReaction,
  convertProjectMessageToTask,
  createProjectMessage,
  createProjectMessageReply,
  deleteProjectMessage,
  deleteProjectMessageReply,
  getProjectMessageDetail,
  listProjectMessages,
  pinProjectMessage,
  removeProjectMessageReaction,
  removeProjectMessageReplyReaction,
  updateProjectMessage,
  updateProjectMessageReply,
} from "./messages-api.js";
import { canWriteProject } from "./project-permissions.js";
import {
  loadProjectMembersCached,
  peekProjectMembersCached,
} from "./task-api.js";
import { createMarkdownToolbar } from "./task-pane/markdown-toolbar.js";
import { MentionPopoverController } from "./task-pane/mention-popover.js";
import {
  ReactionBarView,
  type ReactionBarSource,
} from "./task-pane/reactions-bar.js";

const PAGE_LIMIT = 25;

export interface ProjectMessagesViewOptions {
  i18n: I18nInstance;
  workspaceId: WorkspaceId;
  project: ProjectDto;
  getSections?: () => readonly ProjectSectionDto[];
  onOpenTask: (taskId: TaskPublicId) => void;
  onTaskCreated?: () => void;
  onMessageUrlChange?: (
    messageId: ProjectMessageId | null,
    opts?: { push?: boolean },
  ) => void;
}

export interface ProjectMessagesViewController {
  element: HTMLElement;
  setContext: (ctx: {
    workspaceId: WorkspaceId;
    project: ProjectDto;
    clearMessageUrl?: boolean;
  }) => void;
  setI18n: (i18n: I18nInstance) => void;
  openMessage: (
    messageId: ProjectMessageId,
    opts?: { syncUrl?: boolean },
  ) => void;
  getSelectedMessageId: () => ProjectMessageId | null;
  refresh: () => void;
  destroy: () => void;
}

function formatDateTime(i18n: I18nInstance, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  try {
    return new Intl.DateTimeFormat(i18n.getLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(d);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

function summarizePlainText(markdown: string): string {
  return markdown
    .replace(/[#>*_`~[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function totalReactions(reactions: readonly TaskReactionSummaryDto[]): number {
  let sum = 0;
  for (const r of reactions) sum += r.count;
  return sum;
}

function makeSimpleReactionSource(opts: {
  getReactions: () => readonly TaskReactionSummaryDto[];
  isBusy: () => boolean;
  onToggle: (emoji: ReactionEmoji) => Promise<boolean>;
  dataAttrs: Record<string, string>;
}): { source: ReactionBarSource; notify: () => void } {
  const listeners = new Set<() => void>();
  return {
    source: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getReactions: opts.getReactions,
      isBusy: opts.isBusy,
      toggle: opts.onToggle,
      dataAttrs: opts.dataAttrs,
    },
    notify: () => {
      for (const l of listeners) l();
    },
  };
}

export function renderProjectMessagesView(
  options: ProjectMessagesViewOptions,
): ProjectMessagesViewController {
  let i18n = options.i18n;
  let currentLocale = i18n.getLocale();
  let workspaceId = options.workspaceId;
  let project = options.project;
  let lastCanWrite = canWriteProject(project) && !project.archivedAt;
  let members: ProjectMemberDto[] =
    peekProjectMembersCached(project.id)?.members ?? [];

  let pinnedOnly = false;
  let query = "";
  let items: ProjectMessageDto[] = [];
  let nextCursor: string | null = null;
  let loading = false;
  let loadingMore = false;
  let listError = "";

  let selectedId: ProjectMessageId | null = null;
  let selectedMessage: ProjectMessageDto | null = null;
  let replies: ProjectMessageReplyDto[] = [];
  let detailLoading = false;
  let detailError = "";

  let noticeText = "";
  let actionError = "";
  let composerOpen = false;
  let composerTitle = "";
  let composerBody = "";
  let composerPreview = false;
  let composerBusy = false;
  let composerGeneration = 0;

  let editingMessage = false;
  let editMsgTitle = "";
  let editMsgBody = "";
  let editMsgPreview = false;
  let confirmDeleteMsg = false;

  let editingReplyId: ProjectMessageReplyId | null = null;
  let editReplyBody = "";
  let editReplyPreview = false;
  let confirmDeleteReplyId: ProjectMessageReplyId | null = null;

  let convertTarget: {
    replyId?: ProjectMessageReplyId;
    title: string;
    sectionId: SectionId | "";
    assigneeId: UserId | "";
    dueOn: string;
  } | null = null;
  const busyConvertKeys = new Set<string>();
  const convertKey = (msgId: ProjectMessageId, replyId?: ProjectMessageReplyId): string =>
    replyId ? `${msgId}:${replyId}` : msgId;
  const isCurrentConvertBusy = (): boolean =>
    Boolean(
      selectedId &&
        convertTarget &&
        busyConvertKeys.has(convertKey(selectedId, convertTarget.replyId)),
    );

  const replyDrafts = new Map<string, { body: string; preview: boolean }>();
  const busyReplyMessageIds = new Set<ProjectMessageId>();
  const busyEditMessageIds = new Set<ProjectMessageId>();
  const busyEditReplyIds = new Set<ProjectMessageReplyId>();
  let replyFocused = false;
  let replyComposing = false;
  let pendingSilentRefresh = false;

  const busyReactionKeys = new Set<string>();
  const messageReactionSeqs = new Map<ProjectMessageId, number>();
  const replyReactionSeqs = new Map<ProjectMessageReplyId, number>();
  const activeReactionBars: ReactionBarView[] = [];
  const activeMentionControllers: MentionPopoverController[] = [];
  let activeMsgReactionNotify: (() => void) | null = null;
  const activeReplyReactionNotifies = new Map<ProjectMessageReplyId, () => void>();

  let loadSeq = 0;
  const activeListLoads = new Set<number>();
  let detailSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  const draftKey = (projId: ProjectId, msgId: ProjectMessageId): string =>
    `${projId}:${msgId}`;
  const getReplyDraft = (msgId: ProjectMessageId): { body: string; preview: boolean } =>
    replyDrafts.get(draftKey(project.id, msgId)) ?? { body: "", preview: false };
  const setReplyDraft = (
    msgId: ProjectMessageId,
    patch: Partial<{ body: string; preview: boolean }>,
  ): void => {
    const key = draftKey(project.id, msgId);
    const prev = replyDrafts.get(key) ?? { body: "", preview: false };
    const next = { ...prev, ...patch };
    if (!next.body && !next.preview) {
      replyDrafts.delete(key);
    } else {
      replyDrafts.set(key, next);
    }
  };
  const clearReplyDraft = (msgId: ProjectMessageId): void => {
    replyDrafts.delete(draftKey(project.id, msgId));
  };

  const hasCurrentBusyReaction = (): boolean => {
    if (!selectedId) return false;
    if (busyReactionKeys.has(`msg:${selectedId}`)) return true;
    return replies.some((r) => busyReactionKeys.has(`reply:${r.id}`));
  };

  const isDetailRefreshDeferred = (): boolean =>
    editingMessage ||
    editingReplyId !== null ||
    convertTarget !== null ||
    replyFocused ||
    replyComposing ||
    activeReactionBars.some((bar) => bar.isPickerOpen()) ||
    hasCurrentBusyReaction() ||
    (selectedId !== null && busyReplyMessageIds.has(selectedId)) ||
    (selectedId !== null && busyEditMessageIds.has(selectedId)) ||
    busyEditReplyIds.size > 0 ||
    isCurrentConvertBusy() ||
    confirmDeleteMsg ||
    confirmDeleteReplyId !== null;

  const matchesCurrentFilter = (msg: ProjectMessageDto): boolean => {
    if (pinnedOnly && !msg.pinnedAt) return false;
    const trimmed = query.trim().toLowerCase();
    if (trimmed) {
      const hay = `${msg.title}\n${msg.body}`.toLowerCase();
      if (!hay.includes(trimmed)) return false;
    }
    return true;
  };

  const dedupeById = <T extends { id: string }>(arr: T[]): T[] => {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const item of arr) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  };

  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    i18n.t(key, params);
  const canWrite = () => canWriteProject(project) && !project.archivedAt;

  const root = el("section", {
    cls: "prood-messages-view",
    attrs: { "data-testid": "project-messages-view" },
  });
  const toolbarHost = el("div", { cls: "prood-messages-toolbar-host" });
  const feedbackHost = el("div", { cls: "prood-messages-feedback" });
  const composerHost = el("div", { cls: "prood-messages-composer-host" });
  const splitHost = el("div", { cls: "prood-messages-split" });
  const listPane = el("div", { cls: "prood-messages-list-pane" });
  const detailPane = el("div", { cls: "prood-messages-detail-pane" });
  splitHost.append(listPane, detailPane);
  root.append(toolbarHost, feedbackHost, composerHost, splitHost);

  const disposeDetailWidgets = (): void => {
    replyFocused = false;
    replyComposing = false;
    activeMsgReactionNotify = null;
    activeReplyReactionNotifies.clear();
    while (activeReactionBars.length > 0) {
      activeReactionBars.pop()?.destroy();
    }
    while (activeMentionControllers.length > 0) {
      activeMentionControllers.pop()?.destroy();
    }
  };

  let composerMentionCtrl: MentionPopoverController | null = null;
  const disposeComposerWidgets = (): void => {
    composerMentionCtrl?.destroy();
    composerMentionCtrl = null;
  };

  const populateAssigneeOptions = (
    selectEl: HTMLSelectElement,
    selectedValue: UserId | "",
  ): void => {
    selectEl.replaceChildren(
      el("option", { val: "", text: t("messages.convertAssigneeNone") }),
      ...members.map((m) => {
        const opt = el("option", {
          val: m.userId,
          text: m.displayName,
        }) as HTMLOptionElement;
        if (selectedValue === m.userId) opt.selected = true;
        return opt;
      }),
    );
  };

  const ensureMembersLoaded = (projId: ProjectId): void => {
    const cached = peekProjectMembersCached(projId);
    if (cached) {
      members = cached.members;
      return;
    }
    members = [];
    void loadProjectMembersCached(projId).then((list) => {
      if (destroyed || project.id !== projId) return;
      members = list;
      const openAssigneeSelect = detailPane.querySelector<HTMLSelectElement>(
        "[data-message-convert-assignee]",
      );
      if (openAssigneeSelect && convertTarget) {
        if (
          convertTarget.assigneeId &&
          !members.some((m) => m.userId === convertTarget!.assigneeId)
        ) {
          convertTarget.assigneeId = "";
        }
        populateAssigneeOptions(openAssigneeSelect, convertTarget.assigneeId);
      }
    });
  };
  ensureMembersLoaded(project.id);

  // Toolbar mounted once so search retains focus and IME state.
  const allChip = el("button", {
    type: "button",
    cls: "prood-filter-chip",
    attrs: { "data-messages-filter": "all", "aria-pressed": "true" },
    on: {
      click: () => {
        if (!pinnedOnly) return;
        pinnedOnly = false;
        syncToolbar();
        void loadList(false);
      },
    },
  }) as HTMLButtonElement;

  const pinnedChip = el("button", {
    type: "button",
    cls: "prood-filter-chip",
    attrs: { "data-messages-filter": "pinned", "aria-pressed": "false" },
    on: {
      click: () => {
        if (pinnedOnly) return;
        pinnedOnly = true;
        syncToolbar();
        void loadList(false);
      },
    },
  }) as HTMLButtonElement;

  const filterGroup = el(
    "div",
    { cls: "prood-messages-filter-group", attrs: { role: "group" } },
    allChip,
    pinnedChip,
  );

  const searchInput = el("input", {
    type: "search",
    cls: "prood-input prood-messages-search",
    attrs: { "data-messages-search": true },
  }) as HTMLInputElement;
  let composing = false;
  const scheduleSearchLoad = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void loadList(false);
    }, 250);
  };
  searchInput.addEventListener("compositionstart", () => {
    composing = true;
  });
  searchInput.addEventListener("compositionend", () => {
    composing = false;
    query = searchInput.value;
    scheduleSearchLoad();
  });
  searchInput.addEventListener("input", () => {
    if (composing) return;
    query = searchInput.value;
    scheduleSearchLoad();
  });

  const newBtn = el("button", {
    type: "button",
    cls: "prood-btn-primary prood-btn-compact",
    attrs: { "data-messages-new": "true" },
    on: {
      click: () => {
        if (!canWrite()) return;
        composerOpen = !composerOpen;
        actionError = "";
        noticeText = "";
        renderFeedback();
        renderComposer();
      },
    },
  }) as HTMLButtonElement;

  toolbarHost.replaceChildren(
    el(
      "div",
      { cls: "prood-messages-toolbar" },
      filterGroup,
      searchInput,
      el("div", { cls: "prood-messages-toolbar-right" }, newBtn),
    ),
  );

  const syncToolbar = (): void => {
    filterGroup.setAttribute("aria-label", t("messages.filterLabel"));
    allChip.textContent = t("messages.filterAll");
    allChip.setAttribute("aria-pressed", String(!pinnedOnly));
    pinnedChip.textContent = t("messages.filterPinned");
    pinnedChip.setAttribute("aria-pressed", String(pinnedOnly));
    searchInput.setAttribute("placeholder", t("messages.searchPlaceholder"));
    searchInput.setAttribute("aria-label", t("messages.searchLabel"));
    if (searchInput.value !== query && !composing) {
      searchInput.value = query;
    }
    newBtn.textContent = t("messages.newButton");
    newBtn.hidden = !canWrite();
  };

  const renderFeedback = (): void => {
    const nodes: Node[] = [];
    if (actionError) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-error",
          attrs: { role: "alert", "data-messages-error": "true" },
          text: actionError,
        }),
      );
    }
    if (noticeText) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-notice",
          attrs: { role: "status", "data-messages-notice": "true" },
          text: noticeText,
        }),
      );
    }
    if (project.archivedAt) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-muted",
          text: t("messages.archivedReadOnly"),
        }),
      );
    }
    feedbackHost.replaceChildren(...nodes);
  };

  const resolveMentionTitle = (handle: string): string | undefined => {
    const lower = handle.toLowerCase();
    for (const m of members) {
      const email = m.email.toLowerCase();
      const local = email.includes("@") ? email.slice(0, email.indexOf("@")) : email;
      const compact = m.displayName.toLowerCase().replace(/\s+/g, "");
      const dotted = m.displayName.toLowerCase().trim().replace(/\s+/g, ".");
      if (lower === email || lower === local || lower === compact || lower === dotted) {
        return m.displayName;
      }
    }
    return undefined;
  };

  const buildMarkdownBox = (body: string): HTMLElement =>
    renderMarkdownToElement(body, {
      readonly: true,
      className: "prood-md prood-messages-md",
      resolveMentionTitle,
    });

  const renderComposer = (): void => {
    disposeComposerWidgets();
    if (!composerOpen || !canWrite()) {
      composerHost.hidden = true;
      composerHost.replaceChildren();
      return;
    }
    composerHost.hidden = false;

    const titleInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: composerTitle,
      disabled: composerBusy,
      attrs: {
        placeholder: t("messages.titlePlaceholder"),
        "aria-label": t("messages.titleLabel"),
        "data-messages-composer-title": "true",
        maxlength: "200",
      },
    }) as HTMLInputElement;
    titleInput.addEventListener("input", () => {
      if (composerBusy) return;
      composerTitle = titleInput.value;
    });

    const textarea = el("textarea", {
      cls: "prood-textarea prood-messages-textarea",
      val: composerBody,
      disabled: composerBusy,
      attrs: {
        rows: "5",
        placeholder: t("messages.bodyPlaceholder"),
        "aria-label": t("messages.bodyLabel"),
        "data-messages-composer-body": "true",
      },
    }) as HTMLTextAreaElement;
    textarea.addEventListener("input", () => {
      if (composerBusy) return;
      composerBody = textarea.value;
    });

    const previewBox = el("div", {
      cls: "prood-md-preview-box prood-messages-preview-box",
    });
    previewBox.hidden = !composerPreview;
    textarea.hidden = composerPreview;
    if (composerPreview) {
      previewBox.replaceChildren(buildMarkdownBox(composerBody));
    }

    const toolbar = createMarkdownToolbar({
      textarea,
      t,
      enableImageUpload: false,
      dataPrefix: "msg-composer-md",
      disabled: () => composerBusy,
      preview: {
        isPreview: () => composerPreview,
        onToggle: () => {
          composerPreview = !composerPreview;
          textarea.hidden = composerPreview;
          previewBox.hidden = !composerPreview;
          if (composerPreview) {
            previewBox.replaceChildren(buildMarkdownBox(composerBody));
          } else {
            textarea.focus();
          }
        },
      },
    });

    const mentionHost = el("div", { cls: "prood-mention-host" });
    composerMentionCtrl = new MentionPopoverController({
      textarea,
      host: mentionHost,
      t,
      getMembers: () => members,
      isDisabled: () => composerBusy || composerPreview,
    });

    const submitBtn = el("button", {
      type: "submit",
      cls: "prood-btn-primary prood-btn-compact",
      disabled: composerBusy,
      text: t(composerBusy ? "messages.posting" : "messages.post"),
      attrs: { "data-messages-composer-submit": "true" },
    }) as HTMLButtonElement;

    const cancelBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: composerBusy,
      text: t("messages.cancel"),
      on: {
        click: () => {
          composerOpen = false;
          composerPreview = false;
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
      el("div", { cls: "prood-messages-editor" }, toolbar, textarea, previewBox, mentionHost),
      el("div", { cls: "prood-messages-composer-actions" }, submitBtn, cancelBtn),
    );
    composerHost.replaceChildren(form);
  };

  const upsertListItem = (
    msg: ProjectMessageDto,
    opts?: { insertIfMissing?: boolean; removeIfFiltered?: boolean },
  ): void => {
    const idx = items.findIndex((entry) => entry.id === msg.id);
    if (idx >= 0) {
      if (opts?.removeIfFiltered && pinnedOnly && !msg.pinnedAt) {
        items = [...items.slice(0, idx), ...items.slice(idx + 1)];
      } else {
        items = [...items.slice(0, idx), msg, ...items.slice(idx + 1)];
      }
    } else if (opts?.insertIfMissing !== false && matchesCurrentFilter(msg)) {
      items = [msg, ...items];
    } else {
      return;
    }
    items = dedupeById(items);
    sortItemsInPlace();
  };

  const sortItemsInPlace = (): void => {
    items = [...items].sort((a, b) => {
      const ap = a.pinnedAt ? 0 : 1;
      const bp = b.pinnedAt ? 0 : 1;
      if (ap !== bp) return ap - bp;
      if (a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
        return b.pinnedAt.localeCompare(a.pinnedAt);
      }
      if (a.createdAt !== b.createdAt) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      return b.id.localeCompare(a.id);
    });
  };

  const renderList = (): void => {
    const nodes: Node[] = [];
    if (loading && items.length === 0) {
      nodes.push(el("p", { cls: "prood-messages-empty", text: t("messages.loading") }));
      listPane.replaceChildren(...nodes);
      return;
    }
    if (listError) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-error",
          attrs: { role: "alert" },
          text: listError,
        }),
      );
    }
    if (items.length === 0) {
      nodes.push(
        el("p", {
          cls: "prood-messages-empty",
          attrs: { "data-messages-empty": "true" },
          text: t(
            query.trim() || pinnedOnly
              ? "messages.emptyFiltered"
              : "messages.empty",
          ),
        }),
      );
      listPane.replaceChildren(...nodes);
      return;
    }

    const listEl = el("div", {
      cls: "prood-messages-list",
      attrs: { role: "list", "aria-label": t("messages.listLabel") },
    });
    for (const msg of items) {
      const active = msg.id === selectedId;
      const snippet = summarizePlainText(msg.body).slice(0, 140);
      const rxCount = totalReactions(msg.reactions);
      const metaParts = [
        msg.author.displayName,
        formatDateTime(i18n, msg.createdAt),
        t("messages.replyCount", { count: msg.replyCount }),
      ];
      if (rxCount > 0) metaParts.push(t("messages.reactionCount", { count: rxCount }));

      const row = el(
        "div",
        {
          cls: active
            ? "prood-message-row-item is-selected"
            : "prood-message-row-item",
          attrs: { role: "listitem" },
        },
        el(
          "button",
          {
            type: "button",
            cls: active ? "prood-message-row is-selected" : "prood-message-row",
            attrs: {
              "data-message-row": msg.id,
              "aria-current": active ? "true" : "false",
            },
            on: {
              click: () => {
                if (selectedId === msg.id && selectedMessage) return;
                void selectMessage(msg.id, { syncUrl: true, push: true });
              },
            },
          },
          el(
            "div",
            { cls: "prood-message-row-head" },
            msg.pinnedAt
              ? el("span", {
                  cls: "prood-badge prood-message-pin-badge",
                  text: t("messages.pinnedBadge"),
                })
              : null,
            el("span", { cls: "prood-message-row-title", text: msg.title }),
          ),
          snippet
            ? el("div", { cls: "prood-message-row-snippet", text: snippet })
            : null,
          el(
            "div",
            { cls: "prood-message-row-meta" },
            el("span", { text: metaParts.join(" · ") }),
            msg.convertedTask && !msg.convertedTask.deleted
              ? el("span", {
                  cls: "prood-badge prood-message-task-badge",
                  text: msg.convertedTask.issueKey ?? t("messages.convertedBadge"),
                })
              : null,
          ),
        ),
      );
      listEl.append(row);
    }
    nodes.push(listEl);

    if (nextCursor) {
      nodes.push(
        el(
          "div",
          { cls: "prood-messages-more" },
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: loadingMore,
            text: t(loadingMore ? "messages.loading" : "messages.loadMore"),
            attrs: { "data-messages-load-more": "true" },
            on: { click: () => void loadList(true) },
          }),
        ),
      );
    }

    listPane.replaceChildren(...nodes);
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

  const renderConvertForm = (): HTMLElement | null => {
    if (!convertTarget || !canWrite()) return null;
    const target = convertTarget;
    const convertBusy = isCurrentConvertBusy();
    const sections = options.getSections?.() ?? [];

    const titleInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: target.title,
      disabled: convertBusy,
      attrs: {
        "aria-label": t("messages.convertTitleLabel"),
        "data-message-convert-title": "true",
        maxlength: "200",
      },
    }) as HTMLInputElement;
    titleInput.addEventListener("input", () => {
      if (isCurrentConvertBusy()) return;
      if (convertTarget) convertTarget.title = titleInput.value;
    });

    const sectionSelect = el("select", {
      cls: "prood-input",
      disabled: convertBusy,
      attrs: {
        "aria-label": t("messages.convertSectionLabel"),
        "data-message-convert-section": "true",
      },
    }) as HTMLSelectElement;
    sectionSelect.append(
      el("option", { val: "", text: t("messages.convertSectionNone") }),
    );
    for (const sec of sections) {
      const opt = el("option", {
        val: sec.id,
        text: sec.name,
      }) as HTMLOptionElement;
      if (target.sectionId === sec.id) opt.selected = true;
      sectionSelect.append(opt);
    }
    sectionSelect.addEventListener("change", () => {
      if (isCurrentConvertBusy()) return;
      if (convertTarget) convertTarget.sectionId = sectionSelect.value as SectionId | "";
    });

    const assigneeSelect = el("select", {
      cls: "prood-input",
      disabled: convertBusy,
      attrs: {
        "aria-label": t("messages.convertAssigneeLabel"),
        "data-message-convert-assignee": "true",
      },
    }) as HTMLSelectElement;
    populateAssigneeOptions(assigneeSelect, target.assigneeId);
    assigneeSelect.addEventListener("change", () => {
      if (isCurrentConvertBusy()) return;
      if (convertTarget) convertTarget.assigneeId = assigneeSelect.value as UserId | "";
    });

    const dueInput = el("input", {
      type: "date",
      cls: "prood-input",
      val: target.dueOn,
      disabled: convertBusy,
      attrs: {
        "aria-label": t("messages.convertDueLabel"),
        "data-message-convert-due": "true",
      },
    }) as HTMLInputElement;
    dueInput.addEventListener("input", () => {
      if (isCurrentConvertBusy()) return;
      if (convertTarget) convertTarget.dueOn = dueInput.value;
    });

    return el(
      "form",
      {
        cls: "prood-messages-convert-form",
        attrs: { "data-message-convert-form": "true" },
        on: {
          submit: (ev: Event) => {
            ev.preventDefault();
            void submitConvertToTask();
          },
        },
      },
      el("div", { cls: "prood-messages-convert-heading", text: t("messages.convertHeading") }),
      titleInput,
      el(
        "div",
        { cls: "prood-messages-convert-grid" },
        el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertSectionLabel") }), sectionSelect),
        el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertAssigneeLabel") }), assigneeSelect),
        el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertDueLabel") }), dueInput),
      ),
      el(
        "div",
        { cls: "prood-messages-composer-actions" },
        el("button", {
          type: "submit",
          cls: "prood-btn-primary prood-btn-compact",
          disabled: convertBusy,
          text: t(convertBusy ? "messages.converting" : "messages.convertSubmit"),
          attrs: { "data-message-convert-submit": "true" },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: convertBusy,
          text: t("messages.cancel"),
          on: {
            click: () => {
              convertTarget = null;
              renderDetail();
              flushPendingSilentRefresh();
            },
          },
        }),
      ),
    );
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
    const rxKey = `msg:${msg.id}`;
    const msgRx = makeSimpleReactionSource({
      getReactions: () => selectedMessage?.reactions ?? [],
      isBusy: () => busyReactionKeys.has(rxKey),
      onToggle: async (emoji) => toggleMessageReaction(msg.id, emoji),
      dataAttrs: { "data-message-reactions": msg.id },
    });
    activeMsgReactionNotify = msgRx.notify;
    const msgRxBar = new ReactionBarView({
      source: msgRx.source,
      canWrite: () => writable,
      t,
      onPickerOpenChange: (open) => {
        if (!open) queueMicrotask(() => flushPendingSilentRefresh());
      },
    });
    activeReactionBars.push(msgRxBar);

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
              editMsgBody = msg.body;
              editMsgPreview = false;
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
      const textarea = el("textarea", {
        cls: "prood-textarea prood-messages-textarea",
        val: editMsgBody,
        disabled: isEditMsgBusy,
        attrs: {
          rows: "5",
          "aria-label": t("messages.bodyLabel"),
          "data-message-edit-body": "true",
        },
      }) as HTMLTextAreaElement;
      textarea.addEventListener("input", () => {
        if (busyEditMessageIds.has(msg.id)) return;
        editMsgBody = textarea.value;
      });
      const previewBox = el("div", {
        cls: "prood-md-preview-box prood-messages-preview-box",
      });
      previewBox.hidden = !editMsgPreview;
      textarea.hidden = editMsgPreview;
      if (editMsgPreview) previewBox.replaceChildren(buildMarkdownBox(editMsgBody));

      const toolbar = createMarkdownToolbar({
        textarea,
        t,
        enableImageUpload: false,
        dataPrefix: "msg-edit-md",
        disabled: () => busyEditMessageIds.has(msg.id),
        preview: {
          isPreview: () => editMsgPreview,
          onToggle: () => {
            editMsgPreview = !editMsgPreview;
            textarea.hidden = editMsgPreview;
            previewBox.hidden = !editMsgPreview;
            if (editMsgPreview) previewBox.replaceChildren(buildMarkdownBox(editMsgBody));
            else textarea.focus();
          },
        },
      });
      const mentionHost = el("div", { cls: "prood-mention-host" });
      activeMentionControllers.push(
        new MentionPopoverController({
          textarea,
          host: mentionHost,
          t,
          getMembers: () => members,
          isDisabled: () => editMsgPreview || busyEditMessageIds.has(msg.id),
        }),
      );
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
        el("div", { cls: "prood-messages-editor" }, toolbar, textarea, previewBox, mentionHost),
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
            text: `${msg.author.displayName} · ${formatDateTime(i18n, msg.createdAt)}`,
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
      msgRxBar.element,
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
      const rKey = `reply:${reply.id}`;
      const rRx = makeSimpleReactionSource({
        getReactions: () =>
          replies.find((entry) => entry.id === reply.id)?.reactions ?? [],
        isBusy: () => busyReactionKeys.has(rKey),
        onToggle: async (emoji) => toggleReplyReaction(msg.id, reply.id, emoji),
        dataAttrs: { "data-reply-reactions": reply.id },
      });
      activeReplyReactionNotifies.set(reply.id, rRx.notify);
      const rRxBar = new ReactionBarView({
        source: rRx.source,
        canWrite: () => writable,
        t,
        onPickerOpenChange: (open) => {
          if (!open) queueMicrotask(() => flushPendingSilentRefresh());
        },
      });
      activeReactionBars.push(rRxBar);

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
                editReplyBody = reply.body;
                editReplyPreview = false;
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
        const ta = el("textarea", {
          cls: "prood-textarea prood-messages-textarea",
          val: editReplyBody,
          disabled: isEditReplyBusy,
          attrs: {
            rows: "3",
            "aria-label": t("messages.replyLabel"),
            "data-reply-edit-body": "true",
          },
        }) as HTMLTextAreaElement;
        ta.addEventListener("input", () => {
          if (busyEditReplyIds.has(reply.id)) return;
          editReplyBody = ta.value;
        });
        const pv = el("div", {
          cls: "prood-md-preview-box prood-messages-preview-box",
        });
        pv.hidden = !editReplyPreview;
        ta.hidden = editReplyPreview;
        if (editReplyPreview) pv.replaceChildren(buildMarkdownBox(editReplyBody));
        const tb = createMarkdownToolbar({
          textarea: ta,
          t,
          enableImageUpload: false,
          dataPrefix: `reply-edit-md-${reply.id}`,
          disabled: () => busyEditReplyIds.has(reply.id),
          preview: {
            isPreview: () => editReplyPreview,
            onToggle: () => {
              editReplyPreview = !editReplyPreview;
              ta.hidden = editReplyPreview;
              pv.hidden = !editReplyPreview;
              if (editReplyPreview) pv.replaceChildren(buildMarkdownBox(editReplyBody));
              else ta.focus();
            },
          },
        });
        const mh = el("div", { cls: "prood-mention-host" });
        activeMentionControllers.push(
          new MentionPopoverController({
            textarea: ta,
            host: mh,
            t,
            getMembers: () => members,
            isDisabled: () => editReplyPreview || busyEditReplyIds.has(reply.id),
          }),
        );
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
          el("div", { cls: "prood-messages-editor" }, tb, ta, pv, mh),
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
              text: `${reply.author.displayName} · ${formatDateTime(i18n, reply.createdAt)}`,
            }),
            rActions.length > 0
              ? el("div", { cls: "prood-message-detail-actions" }, ...rActions)
              : null,
          ),
          reply.convertedTask
            ? el("div", { cls: "prood-message-converted-bar" }, renderConvertedTaskLink(reply.convertedTask))
            : null,
          rBodyNode,
          rRxBar.element,
          convertTarget?.replyId === reply.id ? renderConvertForm() : null,
        ),
      );
    }

    if (writable) {
      const draft = getReplyDraft(msg.id);
      const isReplyBusy = busyReplyMessageIds.has(msg.id);
      const replyTextarea = el("textarea", {
        cls: "prood-textarea prood-messages-textarea",
        val: draft.body,
        disabled: isReplyBusy,
        attrs: {
          rows: "3",
          placeholder: t("messages.replyPlaceholder"),
          "aria-label": t("messages.replyLabel"),
          "data-message-reply-body": "true",
        },
      }) as HTMLTextAreaElement;
      replyTextarea.addEventListener("input", () => {
        if (busyReplyMessageIds.has(msg.id)) return;
        setReplyDraft(msg.id, { body: replyTextarea.value });
      });
      replyTextarea.addEventListener("focus", () => {
        replyFocused = true;
      });
      replyTextarea.addEventListener("blur", () => {
        replyFocused = false;
        flushPendingSilentRefresh();
      });
      replyTextarea.addEventListener("compositionstart", () => {
        replyComposing = true;
      });
      replyTextarea.addEventListener("compositionend", () => {
        replyComposing = false;
        setReplyDraft(msg.id, { body: replyTextarea.value });
        flushPendingSilentRefresh();
      });
      const replyPv = el("div", {
        cls: "prood-md-preview-box prood-messages-preview-box",
      });
      replyPv.hidden = !draft.preview;
      replyTextarea.hidden = draft.preview;
      if (draft.preview) replyPv.replaceChildren(buildMarkdownBox(draft.body));
      const replyToolbar = createMarkdownToolbar({
        textarea: replyTextarea,
        t,
        enableImageUpload: false,
        dataPrefix: "msg-reply-md",
        disabled: () => busyReplyMessageIds.has(msg.id),
        preview: {
          isPreview: () => getReplyDraft(msg.id).preview,
          onToggle: () => {
            const cur = getReplyDraft(msg.id);
            const nextPreview = !cur.preview;
            setReplyDraft(msg.id, { preview: nextPreview });
            replyTextarea.hidden = nextPreview;
            replyPv.hidden = !nextPreview;
            if (nextPreview) replyPv.replaceChildren(buildMarkdownBox(getReplyDraft(msg.id).body));
            else replyTextarea.focus();
          },
        },
      });
      const replyMentionHost = el("div", { cls: "prood-mention-host" });
      activeMentionControllers.push(
        new MentionPopoverController({
          textarea: replyTextarea,
          host: replyMentionHost,
          t,
          getMembers: () => members,
          isDisabled: () => busyReplyMessageIds.has(msg.id) || getReplyDraft(msg.id).preview,
        }),
      );
      repliesSection.append(
        el(
          "form",
          {
            cls: "prood-messages-reply-composer",
            attrs: { "data-message-reply-form": "true" },
            on: {
              submit: (ev: Event) => {
                ev.preventDefault();
                void submitReply(msg.id);
              },
            },
          },
          el("div", { cls: "prood-messages-editor" }, replyToolbar, replyTextarea, replyPv, replyMentionHost),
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
        ),
      );
    }

    detailPane.replaceChildren(article, repliesSection);
  };

  const invalidateListLoads = (): boolean => {
    const hadActive = activeListLoads.size > 0;
    activeListLoads.clear();
    loadSeq += 1;
    loading = false;
    loadingMore = false;
    return hadActive;
  };

  const invalidateStaleListLoads = (): void => {
    const hadActive = invalidateListLoads();
    if (hadActive && !destroyed) {
      void loadList(false, { silent: true });
    }
  };

  const resetSelectionState = (nextSelectedId: ProjectMessageId | null): void => {
    detailSeq += 1;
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
    replyFocused = false;
    replyComposing = false;
    pendingSilentRefresh = false;
  };

  const mergeDetailPreservingReactions = (
    incomingMsg: ProjectMessageDto,
    incomingReplies: ProjectMessageReplyDto[],
    startMsgRxSeq: number,
    startReplyRxSeqs: ReadonlyMap<ProjectMessageReplyId, number>,
  ): { message: ProjectMessageDto; replies: ProjectMessageReplyDto[] } => {
    const message =
      (messageReactionSeqs.get(incomingMsg.id) ?? 0) !== startMsgRxSeq &&
      selectedMessage?.id === incomingMsg.id
        ? { ...incomingMsg, reactions: selectedMessage.reactions }
        : incomingMsg;
    const mergedReplies = incomingReplies.map((incoming) => {
      if ((replyReactionSeqs.get(incoming.id) ?? 0) !== (startReplyRxSeqs.get(incoming.id) ?? 0)) {
        const existing = replies.find((r) => r.id === incoming.id);
        if (existing) {
          return { ...incoming, reactions: existing.reactions };
        }
      }
      return incoming;
    });
    return { message, replies: mergedReplies };
  };

  const silentRefreshSelected = async (messageId: ProjectMessageId): Promise<void> => {
    if (destroyed || selectedId !== messageId) return;
    if (isDetailRefreshDeferred()) {
      pendingSilentRefresh = true;
      return;
    }
    const seq = ++detailSeq;
    const projId = project.id;
    const startMsgRxSeq = messageReactionSeqs.get(messageId) ?? 0;
    const startReplyRxSeqs = new Map(replyReactionSeqs);
    const res = await getProjectMessageDetail(projId, messageId);
    if (destroyed || seq !== detailSeq || project.id !== projId || selectedId !== messageId) {
      return;
    }
    if (isDetailRefreshDeferred()) {
      pendingSilentRefresh = true;
      return;
    }
    if (!res.ok) {
      if (res.status === 404) {
        selectedMessage = null;
        replies = [];
        detailError = t("messages.notFound");
        renderDetail();
      }
      return;
    }
    const merged = mergeDetailPreservingReactions(
      res.data.message,
      res.data.replies,
      startMsgRxSeq,
      startReplyRxSeqs,
    );
    selectedMessage = merged.message;
    replies = merged.replies;
    upsertListItem(merged.message, { insertIfMissing: false });
    renderList();
    renderDetail();
  };

  const reloadDetailPreservingEdit = async (
    projId: ProjectId,
    messageId: ProjectMessageId,
  ): Promise<void> => {
    const seq = ++detailSeq;
    const startMsgRxSeq = messageReactionSeqs.get(messageId) ?? 0;
    const startReplyRxSeqs = new Map(replyReactionSeqs);
    const res = await getProjectMessageDetail(projId, messageId);
    if (destroyed || seq !== detailSeq || project.id !== projId || selectedId !== messageId) {
      return;
    }
    if (!res.ok) return;
    const merged = mergeDetailPreservingReactions(
      res.data.message,
      res.data.replies,
      startMsgRxSeq,
      startReplyRxSeqs,
    );
    selectedMessage = merged.message;
    replies = merged.replies;
    upsertListItem(merged.message, { insertIfMissing: false });
    renderList();
    renderDetail();
  };

  const flushPendingSilentRefresh = (): void => {
    if (!pendingSilentRefresh || destroyed || !selectedId) return;
    if (isDetailRefreshDeferred()) return;
    pendingSilentRefresh = false;
    void silentRefreshSelected(selectedId);
  };

  const loadList = async (
    append: boolean,
    opts?: { silent?: boolean },
  ): Promise<void> => {
    if (append && (loading || loadingMore || !nextCursor)) return;
    const seq = ++loadSeq;
    activeListLoads.add(seq);
    const projId = project.id;
    const cursor = append ? nextCursor : null;
    const silent = Boolean(opts?.silent) && !append;
    const limit = silent
      ? Math.min(100, Math.max(PAGE_LIMIT, items.length))
      : PAGE_LIMIT;
    if (append) {
      loadingMore = true;
      renderList();
    } else if (!silent) {
      loading = true;
      loadingMore = false;
      listError = "";
      renderList();
    }

    try {
      const res = await listProjectMessages(projId, {
        pinnedOnly,
        ...(query.trim() ? { q: query.trim() } : {}),
        limit,
        cursor,
      });
      if (destroyed || seq !== loadSeq || project.id !== projId) return;
      loading = false;
      loadingMore = false;
      if (!res.ok) {
        if (!silent) {
          listError = t("messages.loadError");
          renderList();
        }
        return;
      }
      items = append
        ? dedupeById([...items, ...res.data.items])
        : dedupeById(res.data.items);
      nextCursor = res.data.nextCursor;
      if (!selectedId && !detailError && items.length > 0 && !append && !silent) {
        void selectMessage(items[0]!.id);
      }
      renderList();
    } finally {
      activeListLoads.delete(seq);
    }
  };

  const selectMessage = async (
    messageId: ProjectMessageId,
    opts?: { syncUrl?: boolean; push?: boolean },
  ): Promise<void> => {
    resetSelectionState(messageId);
    const seq = detailSeq;
    const projId = project.id;
    detailLoading = true;
    const cached = items.find((entry) => entry.id === messageId) ?? null;
    if (cached) selectedMessage = cached;
    if (opts?.syncUrl !== false) {
      updateUrlMessage(messageId, { push: opts?.push });
    }
    renderList();
    renderDetail();

    const startMsgRxSeq = messageReactionSeqs.get(messageId) ?? 0;
    const startReplyRxSeqs = new Map(replyReactionSeqs);
    const res = await getProjectMessageDetail(projId, messageId);
    if (destroyed || seq !== detailSeq || project.id !== projId) return;
    detailLoading = false;
    if (!res.ok) {
      selectedMessage = null;
      replies = [];
      detailError = t(res.status === 404 ? "messages.notFound" : "messages.loadError");
      renderDetail();
      return;
    }
    const merged = mergeDetailPreservingReactions(
      res.data.message,
      res.data.replies,
      startMsgRxSeq,
      startReplyRxSeqs,
    );
    selectedMessage = merged.message;
    replies = merged.replies;
    upsertListItem(merged.message, { insertIfMissing: false });
    renderList();
    if (isDetailRefreshDeferred()) {
      pendingSilentRefresh = true;
      return;
    }
    renderDetail();
  };

  const updateUrlMessage = (
    id: ProjectMessageId | null,
    opts?: { push?: boolean },
  ): void => {
    options.onMessageUrlChange?.(id, opts);
  };

  const submitNewMessage = async (): Promise<void> => {
    if (!canWrite() || composerBusy) return;
    if (!composerTitle.trim() || !composerBody.trim()) {
      actionError = t("messages.validationRequired");
      renderFeedback();
      return;
    }
    const projId = project.id;
    const startSelectedId = selectedId;
    // Returning to the same project creates a new composer, even for the same project ID.
    const generation = composerGeneration;
    const isCurrent = () => !destroyed && generation === composerGeneration;
    composerBusy = true;
    actionError = "";
    noticeText = "";
    renderFeedback();
    renderComposer();
    try {
      const res = await createProjectMessage(projId, {
        title: composerTitle.trim(),
        body: composerBody.trim(),
      });
      if (!isCurrent()) return;
      if (!res.ok) {
        actionError = t("messages.actionError");
        renderFeedback();
        return;
      }
      composerTitle = "";
      composerBody = "";
      composerPreview = false;
      composerOpen = false;
      noticeText = t("messages.createdNotice");
      upsertListItem(res.data.message);
      invalidateStaleListLoads();
      const canAutoSelect =
        selectedId === startSelectedId &&
        !editingMessage &&
        editingReplyId === null &&
        convertTarget === null &&
        !confirmDeleteMsg &&
        confirmDeleteReplyId === null &&
        !replyFocused &&
        !replyComposing &&
        !activeReactionBars.some((bar) => bar.isPickerOpen()) &&
        !hasCurrentBusyReaction();
      if (canAutoSelect) {
        resetSelectionState(res.data.message.id);
        selectedMessage = res.data.message;
        updateUrlMessage(res.data.message.id, { push: true });
      }
      renderFeedback();
      renderComposer();
      renderList();
      if (canAutoSelect) {
        renderDetail();
      }
    } finally {
      if (isCurrent()) {
        composerBusy = false;
        renderComposer();
      }
    }
  };

  const handleUpdateMessage = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canEdit || busyEditMessageIds.has(msg.id)) return;
    const trimmedTitle = editMsgTitle.trim();
    const trimmedBody = editMsgBody.trim();
    if (!trimmedTitle || !trimmedBody) {
      actionError = t("messages.validationRequired");
      renderFeedback();
      return;
    }
    const projId = project.id;
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    busyEditMessageIds.add(msg.id);
    actionError = "";
    renderFeedback();
    renderDetail();
    try {
      const res = await updateProjectMessage(projId, msg.id, {
        expectedVersion: current.version,
        title: trimmedTitle,
        body: trimmedBody,
      });
      if (destroyed || project.id !== projId) return;
      if (!res.ok) {
        actionError = t(res.status === 409 ? "messages.conflictError" : "messages.actionError");
        renderFeedback();
        if (res.status === 409 && selectedId === msg.id) {
          void reloadDetailPreservingEdit(projId, msg.id);
        }
        return;
      }
      upsertListItem(res.data.message, { insertIfMissing: false });
      invalidateStaleListLoads();
      if (selectedId === msg.id) {
        detailSeq += 1;
        if (editingMessage) editingMessage = false;
        selectedMessage = res.data.message;
        noticeText = t("messages.updatedNotice");
        renderFeedback();
        renderList();
        renderDetail();
        flushPendingSilentRefresh();
      } else {
        renderList();
      }
    } finally {
      busyEditMessageIds.delete(msg.id);
      if (!destroyed && project.id === projId && selectedId === msg.id) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  const togglePin = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canPin) return;
    const projId = project.id;
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    actionError = "";
    const res = await pinProjectMessage(projId, msg.id, {
      expectedVersion: current.version,
      pinned: !current.pinnedAt,
    });
    if (destroyed || project.id !== projId) return;
    if (!res.ok) {
      actionError = t(res.status === 409 ? "messages.conflictError" : "messages.actionError");
      renderFeedback();
      if (res.status === 409 && selectedId === msg.id) {
        void silentRefreshSelected(msg.id);
      }
      return;
    }
    upsertListItem(res.data.message, {
      insertIfMissing: Boolean(res.data.message.pinnedAt),
      removeIfFiltered: true,
    });
    invalidateStaleListLoads();
    if (selectedId === msg.id) {
      detailSeq += 1;
      selectedMessage = res.data.message;
      renderList();
      renderDetail();
    } else {
      renderList();
    }
  };

  const handleDeleteMessage = async (msg: ProjectMessageDto): Promise<void> => {
    if (!canWrite() || !msg.canDelete) return;
    const projId = project.id;
    const current = selectedMessage?.id === msg.id ? selectedMessage : msg;
    actionError = "";
    const res = await deleteProjectMessage(projId, msg.id, current.version);
    if (destroyed || project.id !== projId) return;
    if (!res.ok) {
      actionError = t(res.status === 409 ? "messages.conflictError" : "messages.actionError");
      renderFeedback();
      if (res.status === 409 && selectedId === msg.id) {
        confirmDeleteMsg = false;
        void silentRefreshSelected(msg.id);
      }
      return;
    }
    items = items.filter((entry) => entry.id !== msg.id);
    invalidateStaleListLoads();
    clearReplyDraft(msg.id);
    noticeText = t("messages.deletedNotice");
    if (selectedId === msg.id) {
      const nextId = items[0]?.id ?? null;
      resetSelectionState(nextId);
      updateUrlMessage(nextId);
      if (nextId) void selectMessage(nextId);
    }
    renderFeedback();
    renderList();
    renderDetail();
  };

  const submitReply = async (messageId: ProjectMessageId): Promise<void> => {
    if (!canWrite() || busyReplyMessageIds.has(messageId)) return;
    const draft = getReplyDraft(messageId);
    if (!draft.body.trim()) {
      actionError = t("messages.validationRequired");
      renderFeedback();
      return;
    }
    const projId = project.id;
    busyReplyMessageIds.add(messageId);
    actionError = "";
    renderFeedback();
    renderDetail();
    try {
      const res = await createProjectMessageReply(projId, messageId, {
        body: draft.body.trim(),
      });
      if (res.ok && !destroyed) {
        replyDrafts.delete(draftKey(projId, messageId));
      }
      if (destroyed || project.id !== projId || selectedId !== messageId) return;
      if (!res.ok) {
        actionError = t("messages.actionError");
        renderFeedback();
        return;
      }
      detailSeq += 1;
      const existingIdx = replies.findIndex((r) => r.id === res.data.reply.id);
      if (existingIdx >= 0) {
        replies = [
          ...replies.slice(0, existingIdx),
          res.data.reply,
          ...replies.slice(existingIdx + 1),
        ];
      } else {
        replies = [...replies, res.data.reply];
      }
      if (selectedMessage && selectedMessage.id === messageId) {
        const updated: ProjectMessageDto = {
          ...selectedMessage,
          replyCount: selectedMessage.replyCount + (existingIdx >= 0 ? 0 : 1),
          lastReplyAt: res.data.reply.createdAt,
        };
        selectedMessage = updated;
        upsertListItem(updated, { insertIfMissing: false });
      }
      invalidateStaleListLoads();
      renderList();
      renderDetail();
    } finally {
      busyReplyMessageIds.delete(messageId);
      if (!destroyed && project.id === projId && selectedId === messageId) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  const handleUpdateReply = async (
    messageId: ProjectMessageId,
    reply: ProjectMessageReplyDto,
  ): Promise<void> => {
    if (!canWrite() || !reply.canEdit || busyEditReplyIds.has(reply.id)) return;
    const trimmedBody = editReplyBody.trim();
    if (!trimmedBody) {
      actionError = t("messages.validationRequired");
      renderFeedback();
      return;
    }
    const projId = project.id;
    const currentReply = replies.find((r) => r.id === reply.id) ?? reply;
    busyEditReplyIds.add(reply.id);
    actionError = "";
    renderFeedback();
    renderDetail();
    try {
      const res = await updateProjectMessageReply(projId, messageId, reply.id, {
        expectedVersion: currentReply.version,
        body: trimmedBody,
      });
      if (destroyed || project.id !== projId || selectedId !== messageId) return;
      if (!res.ok) {
        actionError = t(res.status === 409 ? "messages.conflictError" : "messages.actionError");
        renderFeedback();
        if (res.status === 409) {
          void reloadDetailPreservingEdit(projId, messageId);
        }
        return;
      }
      if (editingReplyId === reply.id) {
        editingReplyId = null;
      }
      detailSeq += 1;
      replies = replies.map((r) => (r.id === reply.id ? res.data.reply : r));
      renderDetail();
      flushPendingSilentRefresh();
    } finally {
      busyEditReplyIds.delete(reply.id);
      if (!destroyed && project.id === projId && selectedId === messageId) {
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
    const projId = project.id;
    const currentReply = replies.find((r) => r.id === reply.id) ?? reply;
    actionError = "";
    const res = await deleteProjectMessageReply(
      projId,
      messageId,
      reply.id,
      currentReply.version,
    );
    if (destroyed || project.id !== projId || selectedId !== messageId) return;
    if (!res.ok) {
      actionError = t(res.status === 409 ? "messages.conflictError" : "messages.actionError");
      renderFeedback();
      if (res.status === 409) {
        confirmDeleteReplyId = null;
        void silentRefreshSelected(messageId);
      }
      return;
    }
    if (confirmDeleteReplyId === reply.id) confirmDeleteReplyId = null;
    if (editingReplyId === reply.id) editingReplyId = null;
    if (convertTarget?.replyId === reply.id) convertTarget = null;
    detailSeq += 1;
    replies = replies.filter((r) => r.id !== reply.id);
    if (selectedMessage && selectedMessage.id === messageId) {
      const updated: ProjectMessageDto = {
        ...selectedMessage,
        replyCount: Math.max(0, selectedMessage.replyCount - 1),
      };
      selectedMessage = updated;
      upsertListItem(updated, { insertIfMissing: false });
    }
    invalidateStaleListLoads();
    renderList();
    renderDetail();
    flushPendingSilentRefresh();
  };

  const toggleMessageReaction = async (
    messageId: ProjectMessageId,
    emoji: ReactionEmoji,
  ): Promise<boolean> => {
    if (!canWrite()) return false;
    const key = `msg:${messageId}`;
    if (busyReactionKeys.has(key)) return false;
    const reacted = Boolean(
      selectedMessage?.id === messageId &&
        selectedMessage.reactions.some((r) => r.emoji === emoji && r.reactedByMe),
    );
    const projId = project.id;
    busyReactionKeys.add(key);
    activeMsgReactionNotify?.();
    try {
      const res = reacted
        ? await removeProjectMessageReaction(projId, messageId, emoji)
        : await addProjectMessageReaction(projId, messageId, emoji);
      if (destroyed || project.id !== projId || selectedId !== messageId) return false;
      if (!res.ok) {
        actionError = t("messages.actionError");
        renderFeedback();
        return false;
      }
      if (selectedMessage && selectedMessage.id === messageId) {
        messageReactionSeqs.set(
          messageId,
          (messageReactionSeqs.get(messageId) ?? 0) + 1,
        );
        const updated: ProjectMessageDto = {
          ...selectedMessage,
          reactions: res.data.reactions,
        };
        selectedMessage = updated;
        upsertListItem(updated, { insertIfMissing: false });
      }
      invalidateStaleListLoads();
      renderList();
      return true;
    } finally {
      busyReactionKeys.delete(key);
      if (!destroyed && project.id === projId && selectedId === messageId) {
        activeMsgReactionNotify?.();
        flushPendingSilentRefresh();
      }
    }
  };

  const toggleReplyReaction = async (
    messageId: ProjectMessageId,
    replyId: ProjectMessageReplyId,
    emoji: ReactionEmoji,
  ): Promise<boolean> => {
    if (!canWrite()) return false;
    const key = `reply:${replyId}`;
    if (busyReactionKeys.has(key)) return false;
    const target = replies.find((r) => r.id === replyId);
    const reacted = Boolean(
      target?.reactions.some((r) => r.emoji === emoji && r.reactedByMe),
    );
    const projId = project.id;
    busyReactionKeys.add(key);
    activeReplyReactionNotifies.get(replyId)?.();
    try {
      const res = reacted
        ? await removeProjectMessageReplyReaction(projId, messageId, replyId, emoji)
        : await addProjectMessageReplyReaction(projId, messageId, replyId, emoji);
      if (destroyed || project.id !== projId || selectedId !== messageId) return false;
      if (!res.ok) {
        actionError = t("messages.actionError");
        renderFeedback();
        return false;
      }
      replyReactionSeqs.set(
        replyId,
        (replyReactionSeqs.get(replyId) ?? 0) + 1,
      );
      replies = replies.map((r) =>
        r.id === replyId ? { ...r, reactions: res.data.reactions } : r,
      );
      return true;
    } finally {
      busyReactionKeys.delete(key);
      if (!destroyed && project.id === projId && selectedId === messageId) {
        activeReplyReactionNotifies.get(replyId)?.();
        flushPendingSilentRefresh();
      }
    }
  };

  const submitConvertToTask = async (): Promise<void> => {
    if (!canWrite() || !convertTarget || !selectedId) return;
    const projId = project.id;
    const messageId = selectedId;
    const target = convertTarget;
    const key = convertKey(messageId, target.replyId);
    if (busyConvertKeys.has(key)) return;
    busyConvertKeys.add(key);
    actionError = "";
    renderFeedback();
    renderDetail();
    try {
      const res = await convertProjectMessageToTask(projId, messageId, {
        ...(target.replyId ? { replyId: target.replyId } : {}),
        ...(target.title.trim() ? { title: target.title.trim() } : {}),
        ...(target.sectionId ? { sectionId: target.sectionId } : {}),
        ...(target.assigneeId ? { assigneeId: target.assigneeId } : {}),
        ...(target.dueOn ? { dueOn: target.dueOn } : {}),
      });
      if (destroyed || project.id !== projId || selectedId !== messageId) return;
      if (!res.ok) {
        actionError = t(
          res.status === 409 ? "messages.alreadyConverted" : "messages.actionError",
        );
        renderFeedback();
        if (res.status === 409) {
          if (convertTarget === target) convertTarget = null;
          void silentRefreshSelected(messageId);
        }
        return;
      }
      if (convertTarget === target) convertTarget = null;
      detailSeq += 1;
      if (res.data.message) {
        selectedMessage = res.data.message;
        upsertListItem(res.data.message, { insertIfMissing: false });
        invalidateStaleListLoads();
      }
      if (res.data.reply) {
        const updatedReply = res.data.reply;
        replies = replies.map((r) => (r.id === updatedReply.id ? updatedReply : r));
      }
      noticeText = t("messages.convertedNotice", { title: res.data.task.title });
      options.onTaskCreated?.();
      renderFeedback();
      renderList();
      renderDetail();
    } finally {
      busyConvertKeys.delete(key);
      if (!destroyed && project.id === projId && selectedId === messageId) {
        renderDetail();
        flushPendingSilentRefresh();
      }
    }
  };

  const onRefreshEvent = (ev: Event) => {
    if (destroyed) return;
    const detail = (ev as CustomEvent<{ projectId?: string | null; messageId?: string | null }>).detail;
    if (detail?.projectId && detail.projectId !== project.id) return;
    void loadList(false, { silent: true });
    if (selectedId && (!detail?.messageId || detail.messageId === selectedId)) {
      if (isDetailRefreshDeferred()) {
        pendingSilentRefresh = true;
      } else {
        void silentRefreshSelected(selectedId);
      }
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:project-messages-refresh", onRefreshEvent);
  }

  syncToolbar();
  renderFeedback();
  renderComposer();
  renderList();
  renderDetail();
  void loadList(false);

  return {
    element: root,
    setContext(ctx) {
      const nextCanWrite = canWriteProject(ctx.project) && !ctx.project.archivedAt;
      const projectChanged =
        ctx.workspaceId !== workspaceId || ctx.project.id !== project.id;
      const permChanged =
        nextCanWrite !== lastCanWrite ||
        ctx.project.archivedAt !== project.archivedAt;
      if (!projectChanged && !permChanged) return;

      workspaceId = ctx.workspaceId;
      project = ctx.project;
      lastCanWrite = nextCanWrite;

      if (projectChanged) {
        composerGeneration++;
        invalidateListLoads();
        resetSelectionState(null);
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        items = [];
        nextCursor = null;
        listError = "";
        noticeText = "";
        actionError = "";
        composerOpen = false;
        composerTitle = "";
        composerBody = "";
        composerPreview = false;
        composerBusy = false;
        replyDrafts.clear();
        if (ctx.clearMessageUrl !== false) {
          updateUrlMessage(null);
        }
        ensureMembersLoaded(project.id);
        syncToolbar();
        renderFeedback();
        renderComposer();
        renderList();
        renderDetail();
        void loadList(false);
      } else {
        syncToolbar();
        renderFeedback();
        renderComposer();
        renderDetail();
      }
    },
    setI18n(nextI18n) {
      const nextLocale = nextI18n.getLocale();
      i18n = nextI18n;
      if (nextLocale === currentLocale) return;
      currentLocale = nextLocale;
      syncToolbar();
      renderFeedback();
      renderComposer();
      renderList();
      renderDetail();
    },
    openMessage(messageId, opts) {
      if (destroyed) return;
      void selectMessage(messageId, opts);
    },
    getSelectedMessageId() {
      return selectedId;
    },
    refresh() {
      if (destroyed) return;
      void loadList(false, { silent: true });
      if (selectedId) {
        if (isDetailRefreshDeferred()) {
          pendingSilentRefresh = true;
        } else {
          void silentRefreshSelected(selectedId);
        }
      }
    },
    destroy() {
      destroyed = true;
      invalidateListLoads();
      resetSelectionState(null);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      disposeComposerWidgets();
      disposeDetailWidgets();
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:project-messages-refresh", onRefreshEvent);
      }
    },
  };
}
