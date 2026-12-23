import type {
  ProjectDto,
  ProjectFileItemDto,
  ProjectFileStatusFilter,
  ProjectFileTypeFilter,
} from "@prood/contracts";
import type {
  AttachmentId,
  NoteId,
  ProjectId,
  TaskPublicId,
  WorkspaceId,
} from "@prood/domain";
import type { AttachmentPreviewModalHandle } from "./attachment-preview-modal.js";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { canWriteProject } from "./project-permissions.js";
import {
  deleteAttachment,
  listProjectFiles,
  restoreAttachment,
} from "./task-api.js";

const LAYOUT_STORAGE_KEY = "prood:files:layout";
const PAGE_LIMIT = 40;

export interface ProjectFilesViewOptions {
  i18n: I18nInstance;
  workspaceId: WorkspaceId;
  project: ProjectDto;
  onOpenTask: (taskId: TaskPublicId) => void;
  onOpenNote: (noteId: NoteId, projectId: ProjectId) => void;
}

export interface ProjectFilesViewController {
  element: HTMLElement;
  setContext: (ctx: { workspaceId: WorkspaceId; project: ProjectDto }) => void;
  setI18n: (i18n: I18nInstance) => void;
  refresh: () => void;
  destroy: () => void;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortDate(iso: string): string {
  return iso.length >= 10 ? iso.slice(0, 10) : iso;
}

function loadSavedLayout(): "grid" | "list" {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    return raw === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function saveLayout(layout: "grid" | "list"): void {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, layout);
  } catch {
    // Ignore storage errors.
  }
}

function canPreviewAttachment(item: ProjectFileItemDto): boolean {
  return item.attachment.isInlineImage || item.attachment.mimeType === "application/pdf";
}

function dispatchTaskAttachmentsRefresh(taskId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(
      new CustomEvent("prood:task-attachments-refresh", {
        detail: { taskId },
      }),
    );
  } catch {
    // Ignore in restricted synthetic DOM environments.
  }
}

export function renderProjectFilesView(
  options: ProjectFilesViewOptions,
): ProjectFilesViewController {
  let i18n = options.i18n;
  let currentLocale = i18n.getLocale();
  let workspaceId = options.workspaceId;
  let project = options.project;
  let lastCanWrite = canWriteProject(project);
  let typeFilter: ProjectFileTypeFilter = "all";
  let statusFilter: ProjectFileStatusFilter = "active";
  let query = "";
  let layout: "grid" | "list" = loadSavedLayout();
  let items: ProjectFileItemDto[] = [];
  let nextCursor: string | null = null;
  let loading = false;
  let loadingMore = false;
  let errorText = "";
  let noticeText = "";
  let lastDeleted: {
    id: AttachmentId;
    filename: string;
    version: number;
    ownerType: "task" | "note";
    ownerId: string;
  } | null = null;
  const busyIds = new Set<AttachmentId>();
  let loadSeq = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activePreview: AttachmentPreviewModalHandle | null = null;
  let previewOpenSeq = 0;
  let destroyed = false;

  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    i18n.t(key, params);
  const canWrite = () => canWriteProject(project);

  const root = el("section", {
    cls: "prood-files-view",
    attrs: { "data-testid": "project-files-view" },
  });
  const toolbarHost = el("div", { cls: "prood-files-toolbar-host" });
  const feedbackHost = el("div", { cls: "prood-files-feedback" });
  const contentHost = el("div", { cls: "prood-files-content" });
  root.append(toolbarHost, feedbackHost, contentHost);

  const closeActivePreview = (): void => {
    previewOpenSeq += 1;
    activePreview?.close();
    activePreview = null;
  };

  const openPreview = async (
    targetItem: ProjectFileItemDto,
    opener: HTMLElement | null,
  ): Promise<void> => {
    const seq = ++previewOpenSeq;
    activePreview?.close();
    activePreview = null;
    const previewable = items.filter(canPreviewAttachment);
    const initialIndex = previewable.findIndex(
      (entry) => entry.attachment.id === targetItem.attachment.id,
    );
    const mod = await import("./attachment-preview-modal.js");
    if (destroyed || seq !== previewOpenSeq) return;
    activePreview = mod.openAttachmentPreviewModal({
      items: (initialIndex >= 0 ? previewable : [targetItem]).map((entry) => ({
        attachment: entry.attachment,
        ownerType: entry.ownerType,
        ownerId: entry.ownerId,
        ownerTitle: entry.ownerTitle,
        ownerIssueKey: entry.ownerIssueKey,
      })),
      initialIndex: Math.max(0, initialIndex),
      i18n,
      opener,
      onOpenOwner: (entry) => {
        if (entry.ownerType === "task" && entry.ownerId) {
          options.onOpenTask(entry.ownerId as TaskPublicId);
        } else if (entry.ownerType === "note" && entry.ownerId) {
          options.onOpenNote(entry.ownerId as NoteId, project.id);
        }
      },
    });
  };

  // L3 + M8: Mount toolbar once so search input retains focus and IME state across updates.
  const typeGroup = el("div", {
    cls: "prood-files-filter-group",
    attrs: { role: "group" },
  });
  const typeEntries: ReadonlyArray<{ id: ProjectFileTypeFilter; key: MessageKey }> = [
    { id: "all", key: "files.filterAll" },
    { id: "image", key: "files.filterImage" },
    { id: "pdf", key: "files.filterPdf" },
    { id: "other", key: "files.filterOther" },
  ];
  const typeButtons = new Map<ProjectFileTypeFilter, HTMLButtonElement>();
  for (const entry of typeEntries) {
    const btn = el("button", {
      type: "button",
      cls: "prood-filter-chip",
      attrs: { "data-files-type": entry.id, "aria-pressed": "false" },
      on: {
        click: () => {
          if (typeFilter === entry.id) return;
          typeFilter = entry.id;
          syncToolbar();
          void loadFiles(false);
        },
      },
    }) as HTMLButtonElement;
    typeButtons.set(entry.id, btn);
    typeGroup.append(btn);
  }

  const searchInput = el("input", {
    type: "search",
    cls: "prood-input prood-files-search",
    attrs: { "data-files-search": true },
  }) as HTMLInputElement;
  let composing = false;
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

  const statusToggle = el("div", {
    cls: "prood-segmented-toggle",
    attrs: { role: "group" },
  });
  const statusButtons = new Map<ProjectFileStatusFilter, HTMLButtonElement>();
  for (const st of ["active", "deleted"] as const) {
    const btn = el("button", {
      type: "button",
      attrs: { "data-files-status": st, "aria-pressed": "false" },
      on: {
        click: () => {
          if (statusFilter === st) return;
          statusFilter = st;
          // M4: Never show stale items under the newly selected status tab.
          items = [];
          nextCursor = null;
          lastDeleted = null;
          noticeText = "";
          errorText = "";
          syncToolbar();
          renderFeedback();
          void loadFiles(false);
        },
      },
    }) as HTMLButtonElement;
    statusButtons.set(st, btn);
    statusToggle.append(btn);
  }

  const layoutToggle = el("div", {
    cls: "prood-segmented-toggle",
    attrs: { role: "group" },
  });
  const layoutButtons = new Map<"grid" | "list", HTMLButtonElement>();
  for (const mode of ["grid", "list"] as const) {
    const btn = el("button", {
      type: "button",
      attrs: { "data-files-layout": mode, "aria-pressed": "false" },
      on: {
        click: () => {
          if (layout === mode) return;
          layout = mode;
          saveLayout(mode);
          syncToolbar();
          renderContent();
        },
      },
    }) as HTMLButtonElement;
    layoutButtons.set(mode, btn);
    layoutToggle.append(btn);
  }

  toolbarHost.replaceChildren(
    el(
      "div",
      { cls: "prood-files-toolbar" },
      typeGroup,
      searchInput,
      el("div", { cls: "prood-files-toolbar-right" }, statusToggle, layoutToggle),
    ),
  );

  const syncToolbar = (): void => {
    typeGroup.setAttribute("aria-label", t("files.filterLabel"));
    for (const entry of typeEntries) {
      const btn = typeButtons.get(entry.id)!;
      btn.setAttribute("aria-pressed", String(typeFilter === entry.id));
      btn.textContent = t(entry.key);
    }
    searchInput.setAttribute("placeholder", t("files.searchPlaceholder"));
    searchInput.setAttribute("aria-label", t("files.searchLabel"));
    if (searchInput.value !== query && !composing) {
      searchInput.value = query;
    }
    statusToggle.hidden = !canWrite();
    statusToggle.setAttribute("aria-label", t("files.statusLabel"));
    for (const st of ["active", "deleted"] as const) {
      const btn = statusButtons.get(st)!;
      btn.setAttribute("aria-pressed", String(statusFilter === st));
      btn.textContent = t(st === "active" ? "files.statusActive" : "files.statusDeleted");
    }
    layoutToggle.setAttribute("aria-label", t("files.layoutLabel"));
    for (const mode of ["grid", "list"] as const) {
      const btn = layoutButtons.get(mode)!;
      btn.setAttribute("aria-pressed", String(layout === mode));
      btn.textContent = t(mode === "grid" ? "files.layoutGrid" : "files.layoutList");
    }
  };

  const renderFeedback = (): void => {
    const nodes: Node[] = [];
    if (noticeText) {
      const undoBtn =
        lastDeleted && canWrite()
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-files-undo": lastDeleted.id },
              text: t("files.undo"),
              on: { click: () => void handleUndoDelete() },
            })
          : null;
      nodes.push(
        el(
          "div",
          {
            cls: "prood-notice prood-files-notice",
            attrs: { role: "status", "aria-live": "polite", "data-files-notice": true },
          },
          el("span", { text: noticeText }),
          undoBtn,
        ),
      );
    }
    if (errorText) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-files-error": true },
          text: errorText,
        }),
      );
    }
    feedbackHost.replaceChildren(...nodes);
  };

  const renderContent = (): void => {
    if (loading && items.length === 0) {
      contentHost.replaceChildren(
        el("p", { cls: "prood-count prood-files-status", text: t("files.loading") }),
      );
      return;
    }
    if (items.length === 0) {
      const hasFilter = typeFilter !== "all" || query.trim() !== "";
      const emptyKey: MessageKey =
        statusFilter === "deleted"
          ? "files.emptyDeleted"
          : hasFilter
            ? "files.empty"
            : "files.emptyActive";
      const emptyNodes: Node[] = [
        el("div", {
          cls: "prood-empty-state prood-files-empty",
          attrs: { "data-files-empty": true },
          text: t(emptyKey),
        }),
      ];
      // M1 + M5: Keep Load more accessible even when an authorized page came back empty.
      if (nextCursor) {
        emptyNodes.push(
          el(
            "div",
            { cls: "prood-files-more" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary",
              disabled: loadingMore,
              attrs: { "data-files-load-more": true },
              text: loadingMore ? t("files.loading") : t("files.loadMore"),
              on: { click: () => void loadFiles(true) },
            }),
          ),
        );
      }
      contentHost.replaceChildren(...emptyNodes);
      return;
    }

    const container = el("div", {
      cls: layout === "grid" ? "prood-files-grid" : "prood-files-list",
      attrs: { "data-files-container": layout },
    });

    for (const item of items) {
      const att = item.attachment;
      const isPdf = att.mimeType === "application/pdf";
      const previewable = canPreviewAttachment(item);
      const isBusy = busyIds.has(att.id);
      const itemCanWrite = canWrite() && item.canWrite;

      let visual: HTMLElement;
      if (att.isInlineImage && statusFilter === "active") {
        const img = el("img", {
          cls: "prood-file-thumb-img",
          attrs: {
            src: att.url,
            alt: att.filename,
            loading: "lazy",
          },
        });
        const thumbBtn = el(
          "button",
          {
            type: "button",
            cls: "prood-file-thumb",
            attrs: {
              "data-file-preview-thumb": att.id,
              "aria-label": `${t("files.preview")}: ${att.filename}`,
            },
            on: {
              click: () => void openPreview(item, thumbBtn),
            },
          },
          img,
        );
        visual = thumbBtn;
      } else {
        const badgeCls = isPdf ? "prood-file-badge is-pdf" : "prood-file-badge";
        const badgeLabel = isPdf ? t("files.badgePdf") : t("files.badgeFile");
        visual =
          isPdf && statusFilter === "active"
            ? el("button", {
                type: "button",
                cls: `prood-file-thumb ${badgeCls}`,
                attrs: {
                  "data-file-preview-thumb": att.id,
                  "aria-label": `${t("files.preview")}: ${att.filename}`,
                },
                text: badgeLabel,
                on: {
                  click: (ev) =>
                    void openPreview(item, ev.currentTarget as HTMLElement | null),
                },
              })
            : el("div", {
                cls: `prood-file-thumb ${badgeCls}`,
                attrs: { "aria-hidden": "true" },
                text: badgeLabel,
              });
      }

      const ownerPrefix =
        item.ownerType === "task"
          ? item.ownerIssueKey ?? t("files.ownerTask")
          : t("files.ownerNote");
      const ownerBtn = el("button", {
        type: "button",
        cls: "prood-file-owner-link",
        attrs: { "data-file-owner": item.ownerId },
        text: `${ownerPrefix} · ${item.ownerTitle}`,
        on: {
          click: () => {
            if (item.ownerType === "task") {
              options.onOpenTask(item.ownerId as TaskPublicId);
            } else {
              options.onOpenNote(item.ownerId as NoteId, project.id);
            }
          },
        },
      });

      const metaParts = [formatFileSize(att.sizeBytes)];
      if (statusFilter === "deleted" && att.deletedAt) {
        metaParts.push(
          t("files.deletedAtLabel", { date: formatShortDate(att.deletedAt) }),
        );
      } else {
        metaParts.push(formatShortDate(att.createdAt));
      }
      if (item.uploadedByDisplayName) {
        metaParts.push(t("files.uploadedBy", { name: item.uploadedByDisplayName }));
      }

      const actions = el("div", { cls: "prood-file-actions" });
      if (statusFilter === "active") {
        if (previewable) {
          actions.append(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-file-preview": att.id },
              text: t("files.preview"),
              on: {
                click: (ev) =>
                  void openPreview(item, ev.currentTarget as HTMLElement | null),
              },
            }),
          );
        }
        actions.append(
          el("a", {
            cls: "prood-btn-secondary prood-btn-compact",
            attrs: {
              href: att.url,
              download: att.filename,
              "data-file-download": att.id,
            },
            text: t("files.download"),
          }),
        );
        if (itemCanWrite) {
          actions.append(
            el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              disabled: isBusy,
              attrs: { "data-file-delete": att.id },
              text: t("files.delete"),
              on: { click: () => void handleDelete(item) },
            }),
          );
        }
      } else if (itemCanWrite) {
        actions.append(
          el("button", {
            type: "button",
            cls: "prood-btn prood-btn-compact",
            disabled: isBusy,
            attrs: { "data-file-restore": att.id },
            text: t("files.restore"),
            on: { click: () => void handleRestore(item) },
          }),
        );
      }

      const bodyEl = el(
        "div",
        { cls: "prood-file-body" },
        el("div", {
          cls: "prood-file-name",
          attrs: { title: att.filename },
          text: att.filename,
        }),
        el("div", { cls: "prood-file-meta", text: metaParts.join(" · ") }),
        ownerBtn,
        actions,
      );

      container.append(
        el(
          "article",
          {
            cls: "prood-file-card",
            attrs: { "data-file-id": att.id, "data-file-owner-type": item.ownerType },
          },
          visual,
          bodyEl,
        ),
      );
    }

    const children: Node[] = [container];
    if (nextCursor) {
      children.push(
        el(
          "div",
          { cls: "prood-files-more" },
          el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: loadingMore,
            attrs: { "data-files-load-more": true },
            text: loadingMore ? t("files.loading") : t("files.loadMore"),
            on: { click: () => void loadFiles(true) },
          }),
        ),
      );
    }
    contentHost.replaceChildren(...children);
  };

  const scheduleSearchLoad = (): void => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void loadFiles(false);
    }, 250);
  };

  const getFilterKey = (): string =>
    `${typeFilter}|${statusFilter}|${query.trim()}`;

  const invalidateInFlightLoads = (): void => {
    loadSeq += 1;
    loading = false;
    loadingMore = false;
  };

  const loadFiles = async (append: boolean): Promise<void> => {
    // M5: Never append while a fresh filter/status load is already running.
    if (append && (loading || loadingMore || !nextCursor)) return;
    const seq = ++loadSeq;
    const projectIdAtStart = project.id;
    const cursor = append ? nextCursor : null;
    if (append) {
      loadingMore = true;
    } else {
      loading = true;
      loadingMore = false;
      errorText = "";
    }
    renderFeedback();
    renderContent();

    const res = await listProjectFiles(projectIdAtStart, {
      type: typeFilter,
      status: statusFilter,
      ...(query.trim() ? { q: query.trim() } : {}),
      limit: PAGE_LIMIT,
      cursor,
    });
    if (destroyed || seq !== loadSeq || project.id !== projectIdAtStart) return;
    loading = false;
    loadingMore = false;
    if (!res.ok) {
      errorText = t("files.loadError");
      renderFeedback();
      renderContent();
      return;
    }
    items = append ? [...items, ...res.data.items] : res.data.items;
    nextCursor = res.data.nextCursor;
    renderFeedback();
    renderContent();
  };

  const handleDelete = async (item: ProjectFileItemDto): Promise<void> => {
    if (!canWrite() || !item.canWrite || busyIds.has(item.attachment.id)) return;
    const projectIdAtStart = project.id;
    const filterAtStart = getFilterKey();
    busyIds.add(item.attachment.id);
    errorText = "";
    noticeText = "";
    lastDeleted = null;
    renderFeedback();
    renderContent();
    try {
      const res = await deleteAttachment(
        item.attachment.id,
        item.attachment.version,
        makeIdempotencyKey(),
      );
      if (destroyed || project.id !== projectIdAtStart) return;
      if (!res.ok) {
        errorText = t("files.actionError");
        renderFeedback();
        return;
      }
      const filterChanged = getFilterKey() !== filterAtStart;
      const shouldReloadCurrent = filterChanged || loading;
      // M5: Invalidate any in-flight list request and reset loading flags so Load more never sticks disabled.
      invalidateInFlightLoads();
      if (!filterChanged) {
        items = items.filter((entry) => entry.attachment.id !== item.attachment.id);
        lastDeleted = {
          id: res.data.attachmentId,
          filename: item.attachment.filename,
          version: res.data.version,
          ownerType: item.ownerType,
          ownerId: item.ownerId,
        };
      }
      noticeText = t("files.deletedNotice", { name: item.attachment.filename });
      renderFeedback();
      renderContent();
      if (item.ownerType === "task") {
        dispatchTaskAttachmentsRefresh(item.ownerId);
      }
      if (shouldReloadCurrent) {
        void loadFiles(false);
      }
    } finally {
      busyIds.delete(item.attachment.id);
      if (!destroyed && project.id === projectIdAtStart) renderContent();
    }
  };

  const handleUndoDelete = async (): Promise<void> => {
    if (!lastDeleted || !canWrite() || busyIds.has(lastDeleted.id)) return;
    const target = lastDeleted;
    const projectIdAtStart = project.id;
    busyIds.add(target.id);
    errorText = "";
    try {
      const res = await restoreAttachment(
        target.id,
        target.version,
        makeIdempotencyKey(),
      );
      if (destroyed || project.id !== projectIdAtStart) return;
      if (!res.ok) {
        errorText = t("files.actionError");
        renderFeedback();
        return;
      }
      invalidateInFlightLoads();
      lastDeleted = null;
      noticeText = t("files.restoredNotice", { name: target.filename });
      renderFeedback();
      if (target.ownerType === "task") {
        dispatchTaskAttachmentsRefresh(target.ownerId);
      }
      void loadFiles(false);
    } finally {
      busyIds.delete(target.id);
    }
  };

  const handleRestore = async (item: ProjectFileItemDto): Promise<void> => {
    if (!canWrite() || !item.canWrite || busyIds.has(item.attachment.id)) return;
    const projectIdAtStart = project.id;
    const filterAtStart = getFilterKey();
    busyIds.add(item.attachment.id);
    errorText = "";
    noticeText = "";
    lastDeleted = null;
    renderFeedback();
    renderContent();
    try {
      const res = await restoreAttachment(
        item.attachment.id,
        item.attachment.version,
        makeIdempotencyKey(),
      );
      if (destroyed || project.id !== projectIdAtStart) return;
      if (!res.ok) {
        errorText = t("files.actionError");
        renderFeedback();
        return;
      }
      const filterChanged = getFilterKey() !== filterAtStart;
      const shouldReloadCurrent = filterChanged || loading;
      invalidateInFlightLoads();
      if (!filterChanged) {
        items = items.filter((entry) => entry.attachment.id !== item.attachment.id);
      }
      noticeText = t("files.restoredNotice", { name: item.attachment.filename });
      renderFeedback();
      renderContent();
      if (item.ownerType === "task") {
        dispatchTaskAttachmentsRefresh(item.ownerId);
      }
      if (shouldReloadCurrent) {
        void loadFiles(false);
      }
    } finally {
      busyIds.delete(item.attachment.id);
      if (!destroyed && project.id === projectIdAtStart) renderContent();
    }
  };

  const onRefreshEvent = () => {
    if (!destroyed) void loadFiles(false);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:files-refresh", onRefreshEvent);
  }

  syncToolbar();
  renderFeedback();
  void loadFiles(false);

  return {
    element: root,
    setContext(ctx) {
      const projectChanged = ctx.project.id !== project.id || ctx.workspaceId !== workspaceId;
      workspaceId = ctx.workspaceId;
      project = ctx.project;
      const nextCanWrite = canWrite();
      const canWriteChanged = nextCanWrite !== lastCanWrite;
      lastCanWrite = nextCanWrite;

      if (projectChanged) {
        invalidateInFlightLoads();
        closeActivePreview();
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        items = [];
        nextCursor = null;
        noticeText = "";
        errorText = "";
        lastDeleted = null;
        query = "";
        typeFilter = "all";
        statusFilter = "active";
        syncToolbar();
        renderFeedback();
        void loadFiles(false);
        return;
      }
      if (!nextCanWrite && statusFilter === "deleted") {
        statusFilter = "active";
        items = [];
        nextCursor = null;
        lastDeleted = null;
        noticeText = "";
        errorText = "";
        syncToolbar();
        renderFeedback();
        void loadFiles(false);
        return;
      }
      // M8: Skip rebuilding DOM/<img> thumbnails on unrelated shell renders.
      if (canWriteChanged) {
        syncToolbar();
        renderFeedback();
        renderContent();
      }
    },
    setI18n(next) {
      i18n = next;
      const nextLocale = next.getLocale();
      if (nextLocale === currentLocale) return;
      currentLocale = nextLocale;
      syncToolbar();
      renderFeedback();
      renderContent();
    },
    refresh() {
      if (!destroyed) void loadFiles(false);
    },
    destroy() {
      destroyed = true;
      invalidateInFlightLoads();
      closeActivePreview();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:files-refresh", onRefreshEvent);
      }
      root.replaceChildren();
    },
  };
}
