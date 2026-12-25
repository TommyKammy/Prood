import type { ProjectMessageDto, TaskReactionSummaryDto } from "@prood/contracts";
import type { ProjectId, ProjectMessageId } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { listProjectMessages } from "../messages-api.js";
import { formatDateTime, summarizePlainText, type Translate } from "./context.js";

const PAGE_LIMIT = 25;

function totalReactions(reactions: readonly TaskReactionSummaryDto[]): number {
  let sum = 0;
  for (const r of reactions) sum += r.count;
  return sum;
}

export function createMessageList(options: {
  toolbarHost: HTMLElement;
  listPane: HTMLElement;
  t: Translate;
  readonly i18n: I18nInstance;
  canWrite: () => boolean;
  getProjectId: () => ProjectId;
  getSelectedId: () => ProjectMessageId | null;
  onSelect: (id: ProjectMessageId) => void;
  onFirst: (id: ProjectMessageId) => void;
  onNew: () => void;
}) {
  const { toolbarHost, listPane, t, canWrite } = options;
  let pinnedOnly = false;
  let query = "";
  let items: ProjectMessageDto[] = [];
  let nextCursor: string | null = null;
  let loading = false;
  let loadingMore = false;
  let listError = "";

  let loadSeq = 0;
  const activeListLoads = new Set<number>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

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
    on: { click: options.onNew },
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
      const active = msg.id === options.getSelectedId();
      const snippet = summarizePlainText(msg.body).slice(0, 140);
      const rxCount = totalReactions(msg.reactions);
      const metaParts = [
        msg.author.displayName,
        formatDateTime(options.i18n, msg.createdAt),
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
              click: () => options.onSelect(msg.id),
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

  const loadList = async (
    append: boolean,
    opts?: { silent?: boolean },
  ): Promise<void> => {
    if (append && (loading || loadingMore || !nextCursor)) return;
    const seq = ++loadSeq;
    activeListLoads.add(seq);
    const projId = options.getProjectId();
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
      if (destroyed || seq !== loadSeq || options.getProjectId() !== projId) return;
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
      if (items.length > 0 && !append && !silent) {
        options.onFirst(items[0]!.id);
      }
      renderList();
    } finally {
      activeListLoads.delete(seq);
    }
  };

  const reset = (): void => {
    invalidateListLoads();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    items = [];
    nextCursor = null;
    listError = "";
  };

  return {
    syncToolbar,
    render: renderList,
    load: () => loadList(false),
    refresh: () => loadList(false, { silent: true }),
    find: (id: ProjectMessageId) => items.find((entry) => entry.id === id),
    upsert: upsertListItem,
    remove(id: ProjectMessageId) {
      items = items.filter((entry) => entry.id !== id);
      return items[0]?.id ?? null;
    },
    invalidateStaleLoads: invalidateStaleListLoads,
    reset,
    destroy() {
      destroyed = true;
      reset();
    },
  };
}

export type MessageList = ReturnType<typeof createMessageList>;
