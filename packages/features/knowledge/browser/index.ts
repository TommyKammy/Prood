import { icon, noteLibrary } from "./library.js";
import { createBlock, createDoc, docToJSON, parseDoc, type Doc, type PageInfo } from "@nobita/core";
import {
  defineNobitaEditor,
  type MediaUrlKind,
  type NobitaChangeDetail,
  type NobitaEditorElement,
  type NobitaPageOpenDetail,
  type NobitaTheme,
} from "@nobita/element";
import { ja as nobitaJa } from "@nobita/element/locales/ja";
import type {
  AiGenerationResponse,
  DeleteNoteResponse,
  ListNoteRevisionsResponse,
  ListNotesResponse,
  NoteDto,
  NotePageSuggestionsResponse,
  NoteResolvedPageDto,
  NoteResponse,
  NoteRevisionSummaryDto,
  NoteSummaryDto,
  SearchNotesResponse,
  UploadAttachmentResponse,
} from "@prood/contracts";
import {
  parseAttachmentProxyPath,
  RESTRICTED_PAGE_PLACEHOLDER,
  type LocaleCode,
  type NoteId,
  type NoteRevisionId,
  type ProjectId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";

export interface KnowledgeViewOptions {
  newOperationKey?: () => string;
  refreshReplayPolicy?: (code: string) => Promise<void>;
  workspaceId: WorkspaceId;
  userId?: string;
  projectName?: (id: ProjectId) => string | undefined;
  projectId: ProjectId | null;
  canWrite: boolean;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenTask?: (taskId: TaskPublicId) => void;
  /** Bypass the library for an explicit search result or deep link. */
  initialNoteId?: NoteId;
  aiNoteDraftEnabled?: boolean;
}

export interface KnowledgeViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
  openNote(noteId: NoteId): Promise<void>;
}

type ApiResult<T> =
  | { ok: true; status: number; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      messageKey: string;
      currentVersion?: number;
    };

function newIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function fetchKnowledgeJson<T>(
  url: string,
  init: RequestInit = {},
): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      credentials: "same-origin",
      ...init,
      headers: {
        ...(init.body && !(init.body instanceof FormData)
          ? { "content-type": "application/json" }
          : {}),
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
    }
    if (res.ok) {
      return { ok: true, status: res.status, data: parsed as unknown as T };
    }
    const errObj =
      parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : {};
    return {
      ok: false,
      status: res.status,
      code: typeof errObj.code === "string" ? errObj.code : "INTERNAL_ERROR",
      messageKey:
        typeof errObj.messageKey === "string"
          ? errObj.messageKey
          : "error.generic",
      ...(typeof errObj.currentVersion === "number"
        ? { currentVersion: errObj.currentVersion }
        : {}),
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "INTERNAL_ERROR",
      messageKey: "error.generic",
    };
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function currentEditorTheme(): NobitaTheme {
  if (typeof document === "undefined") return "light";
  const t = document.documentElement.dataset.theme;
  return t === "dark" ? "dark" : "light";
}

interface PreservedDraft {
  workspaceId: WorkspaceId;
  noteId: NoteId;
  baseVersion: number;
  doc: Doc;
  title: string;
  serialized: string;
  savePromise: Promise<void> | null;
  conflictCurrentVersion: number | null;
  errorText: string;
}

const preservedDrafts = new Map<string, PreservedDraft>();

function draftKey(workspaceId: WorkspaceId, noteId: NoteId): string {
  return `${workspaceId}:${noteId}`;
}

async function awaitWorkspaceDraftSaves(workspaceId: WorkspaceId): Promise<void> {
  const inflight: Promise<void>[] = [];
  for (const draft of preservedDrafts.values()) {
    if (draft.workspaceId === workspaceId && draft.savePromise) {
      inflight.push(draft.savePromise);
    }
  }
  if (inflight.length > 0) {
    await Promise.allSettled(inflight);
  }
}

export function createKnowledgeView(
  options: KnowledgeViewOptions,
): KnowledgeViewController {
  defineNobitaEditor();
  async function fetchJson<T>(url: string, init: RequestInit = {}): Promise<ApiResult<T>> {
    const result = await fetchKnowledgeJson<T>(url, init);
    if (!result.ok) await options.refreshReplayPolicy?.(result.code);
    return result;
  }

  const root = el("section", "prood-knowledge");
  root.setAttribute("data-knowledge-view", "true");

  let destroyed = false;
  let notes: NoteSummaryDto[] = [];
  let activeNote: NoteDto | null = null;
  let revisions: NoteRevisionSummaryDto[] = [];
  let historyOpen = false;
  let searchQuery = "";
  type NoteScopeMode = "project" | "workspace" | "all";
  let scopeMode: NoteScopeMode = options.projectId ? "project" : "all";
  let saving = false;
  let saveInFlight: Promise<boolean> | null = null;
  let dirty = false;
  let conflictCurrentVersion: number | null = null;
  let statusText = "";
  let errorText = "";
  let toastText = "";
  let deleteArmed = false;
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let loadListSeq = 0;
  let loadNoteSeq = 0;
  let pendingDoc: Doc | null = null;
  let editorEl: NobitaEditorElement | null = null;
  let applyingRemoteDoc = false;

  const resolvedPageMap = new Map<string, NoteResolvedPageDto>();

  // Layout containers
  const library = noteLibrary(options, id => {
    if (activeNote?.id !== id || conflictCurrentVersion !== null) void openNote(id);
  });
  const sidebar = el("div", "prood-knowledge-sidebar");
  const sidebarHeader = el("div", "prood-knowledge-sidebar-header");
  const searchInput = el("input", "prood-input prood-knowledge-search");
  searchInput.type = "search";
  searchInput.placeholder = options.t("knowledge.searchPlaceholder");
  searchInput.setAttribute("data-knowledge-search", "true");
  searchInput.setAttribute("aria-label", options.t("knowledge.searchPlaceholder"));

  const scopeBar = el("div", "prood-knowledge-scope");
  scopeBar.setAttribute("role", "group");
  scopeBar.setAttribute("data-knowledge-scope-bar", "true");
  const scopeChoices: Array<{ mode: NoteScopeMode; labelKey: string }> = [
    ...(options.projectId
      ? [{ mode: "project" as const, labelKey: "knowledge.scopeProject" }]
      : []),
    { mode: "workspace", labelKey: "knowledge.scopeWorkspace" },
    { mode: "all", labelKey: "knowledge.scopeAll" },
  ];
  const scopeButtons = new Map<NoteScopeMode, HTMLButtonElement>();
  function syncScopeButtons(): void {
    for (const [mode, btn] of scopeButtons.entries()) {
      const active = mode === scopeMode;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }
  for (const choice of scopeChoices) {
    const btn = el("button", "prood-knowledge-scope-btn", options.t(choice.labelKey));
    btn.type = "button";
    btn.setAttribute("data-knowledge-scope", choice.mode);
    btn.addEventListener("click", () => {
      if (scopeMode === choice.mode) return;
      scopeMode = choice.mode;
      syncScopeButtons();
      void loadNotesList();
    });
    scopeButtons.set(choice.mode, btn);
    scopeBar.append(btn);
  }
  syncScopeButtons();

  const createBtn = el("button", "prood-btn prood-btn-primary", options.t("knowledge.newNote"));
  createBtn.type = "button";
  createBtn.setAttribute("data-knowledge-create", "true");
  createBtn.hidden = !options.canWrite;

  const heading = el("div", "prood-note-heading");
  heading.append(el("h1", undefined, options.t("nav.notes")), el("p", undefined, options.t("knowledge.subtitle")));
  const search = el("label", "prood-note-search");
  search.append(icon("search"), searchInput);
  createBtn.prepend(icon("plus"));
  sidebarHeader.append(heading, search, createBtn);
  const libraryHead = el("div", "prood-note-library-head");
  const listHeading = el("h2", undefined, options.t("knowledge.library"));
  const count = el("span", "prood-count");
  count.setAttribute("role", "status");
  listHeading.append(count);
  const filters = el("div", "prood-note-filters");
  filters.append(scopeBar, library.sort);
  libraryHead.append(listHeading, filters);
  library.sort.addEventListener("change", renderNoteList);
  const noteListHost = el("div", "prood-knowledge-list");
  noteListHost.setAttribute("data-knowledge-list", "true");
  noteListHost.setAttribute("aria-busy", "true");
  const collection = el("div", "prood-note-collection");
  collection.append(libraryHead, noteListHost);
  sidebar.append(sidebarHeader, library.feature, collection, library.aside);
  library.feature.hidden = library.aside.hidden = library.sort.hidden = true;

  const mainPane = el("div", "prood-knowledge-main");
  const toolbar = el("div", "prood-knowledge-toolbar");
  const statusBadge = el("span", "prood-count prood-knowledge-status");
  statusBadge.setAttribute("data-knowledge-save-status", "true");

  const saveBtn = el("button", "prood-btn-primary", options.t("knowledge.save"));
  saveBtn.type = "button";
  saveBtn.setAttribute("data-knowledge-save", "true");
  saveBtn.hidden = !options.canWrite;

  const historyBtn = el("button", "prood-btn-secondary", options.t("knowledge.history"));
  historyBtn.type = "button";
  historyBtn.setAttribute("data-knowledge-history-toggle", "true");

  const deleteBtn = el("button", "prood-btn prood-btn-danger", options.t("knowledge.delete"));
  deleteBtn.type = "button";
  deleteBtn.setAttribute("data-knowledge-delete", "true");
  deleteBtn.hidden = !options.canWrite;

  const back = el("button", "prood-btn-secondary prood-note-back", options.t("knowledge.back"));
  back.type = "button";
  back.dataset.knowledgeBack = "true";
  back.prepend(icon("back"));
  back.addEventListener("click", async () => {
    const current = activeNote;
    if (!current || createBtn.disabled || !(await ensureSavedBeforeLeave()) || destroyed || current.id !== activeNote?.id) return;
    loadNoteSeq++;
    clearSaveTimer();
    activeNote = null;
    editorEl = null;
    editorHost.replaceChildren();
    errorText = statusText = "";
    deleteArmed = false;
    historyOpen = false;
    resetAiDraftState(true);
    renderHistory();
    renderStatus();
    renderBanners();
    renderNoteList();
    const previous = noteListHost.querySelector<HTMLButtonElement>(`[data-knowledge-note-id="${CSS.escape(current.id)}"]`);
    (previous ?? searchInput).focus();
  });
  const aiDraftBtn = el("button", "prood-btn-secondary prood-btn-compact");
  aiDraftBtn.type = "button";
  aiDraftBtn.textContent = options.t("ai.noteDraft.button");
  aiDraftBtn.setAttribute("data-knowledge-ai-draft-btn", "true");
  aiDraftBtn.setAttribute("aria-expanded", "false");
  aiDraftBtn.hidden = !(options.aiNoteDraftEnabled && options.canWrite);

  const aiDraftHost = el("div", "prood-knowledge-ai-host");
  aiDraftHost.hidden = true;
  const aiUndoHost = el("div", "prood-knowledge-ai-undo-host");
  aiUndoHost.hidden = true;

  let aiPanelOpen = false;
  let aiGenerating = false;
  let aiError = "";
  let aiPromptDraft = "";
  let aiTitleDraft = "";
  let aiPreviewBody = "";
  let aiPreviewTitle = "";
  let aiSeq = 0;
  let preInsertSnapshot: { noteId: NoteId; docJson: string } | null = null;

  const translateError = (messageKey?: string): string => {
    if (messageKey) {
      const translated = options.t(messageKey);
      if (translated && translated !== messageKey) {
        return translated;
      }
    }
    return options.t("error.generic");
  };

  const clearPreInsertSnapshot = () => {
    if (!preInsertSnapshot) return;
    preInsertSnapshot = null;
    renderAiUndoBar();
  };

  const resetAiDraftState = (closePanel = false) => {
    aiSeq += 1;
    aiGenerating = false;
    aiError = "";
    aiPreviewBody = "";
    aiPreviewTitle = "";
    preInsertSnapshot = null;
    if (closePanel) {
      aiPanelOpen = false;
    }
    renderAiUndoBar();
    renderAiDraftPanel();
  };

  const renderAiUndoBar = () => {
    if (
      !preInsertSnapshot ||
      !activeNote ||
      activeNote.id !== preInsertSnapshot.noteId ||
      !options.canWrite
    ) {
      aiUndoHost.hidden = true;
      aiUndoHost.replaceChildren();
      return;
    }
    aiUndoHost.hidden = false;
    const bar = el("div", "prood-ai-undo-bar");
    bar.setAttribute("data-knowledge-ai-undo-bar", "true");
    bar.setAttribute("role", "status");
    const msg = el("span", undefined, options.t("ai.noteDraft.insertedNotice"));
    const undoBtn = el("button", "prood-btn-secondary prood-btn-compact", options.t("ai.noteDraft.undoInsert"));
    undoBtn.type = "button";
    undoBtn.setAttribute("data-knowledge-ai-undo", "true");
    undoBtn.addEventListener("click", () => {
      if (
        !preInsertSnapshot ||
        !editorEl ||
        !activeNote ||
        activeNote.id !== preInsertSnapshot.noteId ||
        conflictCurrentVersion !== null
      ) {
        return;
      }
      const snapshot = preInsertSnapshot.docJson;
      preInsertSnapshot = null;
      const restored = parseDoc(snapshot);
      applyingRemoteDoc = true;
      editorEl.doc = restored;
      queueMicrotask(() => {
        applyingRemoteDoc = false;
      });
      pendingDoc = restored;
      dirty = true;
      clearSaveTimer();
      saveTimer = setTimeout(() => {
        void flushSave();
      }, 800);
      showToast(options.t("ai.noteDraft.undoneNotice"));
      renderStatus();
      renderAiUndoBar();
    });
    bar.append(msg, undoBtn);
    aiUndoHost.replaceChildren(bar);
  };

  const runAiDraft = async () => {
    const prompt = aiPromptDraft.trim();
    if (!prompt || aiGenerating || !options.aiNoteDraftEnabled || !options.canWrite) return;
    const seq = ++aiSeq;
    aiGenerating = true;
    aiError = "";
    renderAiDraftPanel();
    const targetProjectId = activeNote
      ? activeNote.projectId
      : scopeMode === "project"
        ? options.projectId
        : null;
    const res = await fetchJson<AiGenerationResponse>(
      `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/ai/note-draft`,
      {
        method: "POST",
        body: JSON.stringify({
          projectId: targetProjectId,
          ...(aiTitleDraft.trim() ? { title: aiTitleDraft.trim() } : {}),
          prompt,
          saveAsNewNote: false,
        }),
      },
    );
    if (destroyed || seq !== aiSeq) return;
    aiGenerating = false;
    if (!res.ok) {
      aiError = translateError(res.messageKey);
      renderAiDraftPanel();
      return;
    }
    const content = res.data.proposal.content;
    aiPreviewBody = typeof content.body === "string" ? content.body : "";
    aiPreviewTitle = typeof content.title === "string" ? content.title : aiTitleDraft.trim();
    renderAiDraftPanel();
  };

  const saveAiPreviewAsNewNote = async () => {
    if (!aiPreviewBody || aiGenerating || !options.canWrite) return;
    const seq = ++aiSeq;
    aiGenerating = true;
    aiError = "";
    renderAiDraftPanel();
    const targetProjectId = activeNote
      ? activeNote.projectId
      : scopeMode === "project"
        ? options.projectId
        : null;
    const title =
      aiPreviewTitle.trim() ||
      aiTitleDraft.trim() ||
      options.t("knowledge.untitledNote");
    const lines = aiPreviewBody.replace(/\r\n?/g, "\n").split("\n");
    const blocks = lines.map((line) => createBlock("paragraph", { text: line }));
    const docJson = docToJSON(createDoc({ title, blocks }));
    const res = await fetchJson<NoteResponse>(
      `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/notes`,
      {
        method: "POST",
        headers: {
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body: JSON.stringify({
          projectId: targetProjectId,
          title,
          docJson,
        }),
      },
    );
    if (destroyed || seq !== aiSeq) return;
    aiGenerating = false;
    if (!res.ok) {
      aiError = translateError(res.messageKey);
      renderAiDraftPanel();
      return;
    }
    aiPreviewBody = "";
    aiPreviewTitle = "";
    aiPanelOpen = false;
    renderAiDraftPanel();
    await loadNotesList();
    if (destroyed || seq !== aiSeq) return;
    await openNote(res.data.note.id);
  };

  const insertAiPreviewIntoActiveNote = () => {
    if (
      !aiPreviewBody ||
      !editorEl ||
      !activeNote ||
      !options.canWrite ||
      aiGenerating ||
      conflictCurrentVersion !== null
    ) {
      return;
    }
    const rawCurrent = pendingDoc ?? editorEl.doc;
    let currentDoc: Doc;
    try {
      currentDoc =
        typeof rawCurrent === "string"
          ? parseDoc(rawCurrent)
          : rawCurrent
            ? parseDoc(docToJSON(rawCurrent))
            : parseDoc(activeNote.docJson);
    } catch {
      currentDoc = parseDoc(activeNote.docJson);
    }
    preInsertSnapshot = { noteId: activeNote.id, docJson: docToJSON(currentDoc) };
    const lines = aiPreviewBody.replace(/\r\n?/g, "\n").split("\n");
    const newBlocks = lines.map((line) => createBlock("paragraph", { text: line }));
    const nextDoc: Doc = {
      ...currentDoc,
      blocks: [...currentDoc.blocks, ...newBlocks],
    };
    applyingRemoteDoc = true;
    editorEl.doc = nextDoc;
    queueMicrotask(() => {
      applyingRemoteDoc = false;
    });
    pendingDoc = nextDoc;
    dirty = true;
    aiPreviewBody = "";
    aiPreviewTitle = "";
    aiPanelOpen = false;
    renderAiDraftPanel();
    renderAiUndoBar();
    renderStatus();
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      void flushSave();
    }, 800);
  };

  const renderAiDraftPanel = () => {
    aiDraftBtn.setAttribute("aria-expanded", String(aiPanelOpen));
    if (!aiPanelOpen || !options.aiNoteDraftEnabled || !options.canWrite) {
      aiDraftHost.hidden = true;
      aiDraftHost.replaceChildren();
      return;
    }
    aiDraftHost.hidden = false;
    const panel = el("section", "prood-ai-panel");
    panel.setAttribute("data-knowledge-ai-draft-panel", "true");
    const header = el("div", "prood-ai-header");
    const titleEl = el("h2", "prood-ai-title", options.t("ai.noteDraft.title"));
    const closeBtn = el("button", "prood-btn-secondary prood-btn-compact", options.t("action.close"));
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => {
      aiPanelOpen = false;
      renderAiDraftPanel();
    });
    header.append(titleEl, closeBtn);
    panel.append(header);

    if (aiError) {
      const err = el("p", "prood-auth-feedback", aiError);
      err.setAttribute("role", "alert");
      err.setAttribute("data-knowledge-ai-error", "true");
      panel.append(err);
    }

    const titleInput = el("input", "prood-input prood-input-compact");
    titleInput.type = "text";
    titleInput.value = aiTitleDraft;
    titleInput.placeholder = options.t("ai.noteDraft.titlePlaceholder");
    titleInput.setAttribute("data-knowledge-ai-title", "true");
    titleInput.setAttribute("aria-label", options.t("ai.noteDraft.titleLabel"));
    titleInput.disabled = aiGenerating;
    titleInput.addEventListener("input", () => {
      aiTitleDraft = titleInput.value;
    });

    const promptInput = el("textarea", "prood-input");
    promptInput.rows = 3;
    promptInput.value = aiPromptDraft;
    promptInput.placeholder = options.t("ai.noteDraft.promptPlaceholder");
    promptInput.setAttribute("data-knowledge-ai-prompt", "true");
    promptInput.setAttribute("aria-label", options.t("ai.noteDraft.promptLabel"));
    promptInput.disabled = aiGenerating;
    promptInput.addEventListener("input", () => {
      aiPromptDraft = promptInput.value;
    });

    const actions = el("div", "prood-ai-actions");
    const generateBtn = el(
      "button",
      "prood-btn-primary prood-btn-compact",
      aiGenerating ? options.t("ai.noteDraft.generating") : options.t("ai.noteDraft.generate"),
    );
    generateBtn.type = "button";
    generateBtn.disabled = aiGenerating;
    generateBtn.setAttribute("data-knowledge-ai-generate", "true");
    generateBtn.addEventListener("click", () => void runAiDraft());
    actions.append(generateBtn);

    panel.append(titleInput, promptInput, actions);

    if (aiPreviewBody) {
      const previewLabel = el("span", "prood-ai-meta", options.t("ai.noteDraft.previewTitle"));
      const previewTitleEl = aiPreviewTitle
        ? el("strong", "prood-ai-title", aiPreviewTitle)
        : null;
      const previewBox = el("div", "prood-ai-preview", aiPreviewBody);
      previewBox.setAttribute("data-knowledge-ai-preview", "true");
      const previewActions = el("div", "prood-ai-actions");
      if (activeNote) {
        const insertBtn = el(
          "button",
          "prood-btn-primary prood-btn-compact",
          options.t("ai.noteDraft.insert"),
        );
        insertBtn.type = "button";
        insertBtn.disabled = aiGenerating || conflictCurrentVersion !== null;
        insertBtn.setAttribute("data-knowledge-ai-insert", "true");
        insertBtn.addEventListener("click", insertAiPreviewIntoActiveNote);
        previewActions.append(insertBtn);
      }
      const saveNewBtn = el(
        "button",
        "prood-btn-secondary prood-btn-compact",
        options.t("ai.noteDraft.saveAsNew"),
      );
      saveNewBtn.type = "button";
      saveNewBtn.disabled = aiGenerating;
      saveNewBtn.setAttribute("data-knowledge-ai-save-new", "true");
      saveNewBtn.addEventListener("click", () => void saveAiPreviewAsNewNote());
      const discardBtn = el(
        "button",
        "prood-btn-secondary prood-btn-compact",
        options.t("ai.noteDraft.discard"),
      );
      discardBtn.type = "button";
      discardBtn.setAttribute("data-knowledge-ai-discard", "true");
      discardBtn.addEventListener("click", () => {
        aiPreviewBody = "";
        aiPreviewTitle = "";
        renderAiDraftPanel();
      });
      previewActions.append(saveNewBtn, discardBtn);
      panel.append(previewLabel);
      if (previewTitleEl) panel.append(previewTitleEl);
      panel.append(previewBox, previewActions);
    }

    aiDraftHost.replaceChildren(panel);
  };

  aiDraftBtn.addEventListener("click", () => {
    aiPanelOpen = !aiPanelOpen;
    renderAiDraftPanel();
  });

  toolbar.append(back, statusBadge, aiDraftBtn, historyBtn, saveBtn, deleteBtn);

  const bannerHost = el("div", "prood-knowledge-banners");
  const toastHost = el("div", "prood-knowledge-toast-host");
  const editorHost = el("div", "prood-knowledge-editor-host");
  const historyHost = el("aside", "prood-knowledge-history");
  historyHost.hidden = true;
  historyHost.setAttribute("data-knowledge-revisions", "true");

  const bodyRow = el("div", "prood-knowledge-body-row");
  bodyRow.append(editorHost, historyHost);
  mainPane.hidden = true;
  mainPane.append(toolbar, aiDraftHost, aiUndoHost, bodyRow);
  const layout = el("div", "prood-knowledge-layout");
  layout.append(sidebar, mainPane);
  root.append(bannerHost, toastHost, layout);

  function clearSaveTimer(): void {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function showToast(message: string): void {
    toastText = message;
    renderToast();
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastText = "";
      if (!destroyed) renderToast();
    }, 5000);
  }

  function renderToast(): void {
    toastHost.replaceChildren();
    if (!toastText) return;
    const toast = el("div", "prood-notice prood-knowledge-toast", toastText);
    toast.setAttribute("role", "status");
    toast.setAttribute("data-knowledge-toast", "true");
    toastHost.append(toast);
  }

  function renderStatus(): void {
    if (!activeNote) {
      statusBadge.textContent = "";
      saveBtn.disabled = true;
      historyBtn.disabled = true;
      deleteBtn.disabled = true;
      return;
    }
    historyBtn.disabled = false;
    deleteBtn.disabled = !options.canWrite || saving;
    saveBtn.disabled = !options.canWrite || saving || conflictCurrentVersion !== null;

    if (conflictCurrentVersion !== null) {
      statusBadge.textContent = options.t("knowledge.conflictStatus", {
        version: conflictCurrentVersion,
      });
    } else if (saving) {
      statusBadge.textContent = options.t("knowledge.saving");
    } else if (dirty) {
      statusBadge.textContent = options.t("knowledge.unsaved");
    } else if (statusText) {
      statusBadge.textContent = statusText;
    } else {
      statusBadge.textContent = `v${activeNote.version}`;
    }
    deleteBtn.textContent = deleteArmed
      ? options.t("knowledge.deleteConfirm")
      : options.t("knowledge.delete");
  }

  function renderBanners(): void {
    bannerHost.replaceChildren();
    if (errorText) {
      const err = el("p", "prood-auth-feedback", errorText);
      err.setAttribute("role", "alert");
      err.setAttribute("data-knowledge-error", "true");
      bannerHost.append(err);
    }
    if (conflictCurrentVersion !== null && activeNote) {
      const box = el("div", "prood-conflict-banner prood-knowledge-conflict");
      box.setAttribute("role", "alert");
      box.setAttribute("data-knowledge-conflict", "true");
      const msg = el(
        "span",
        undefined,
        options.t("knowledge.conflictMessage", {
          version: conflictCurrentVersion,
        }),
      );
      const reloadBtn = el("button", "prood-btn prood-btn-primary", options.t("knowledge.reloadLatest"));
      reloadBtn.type = "button";
      reloadBtn.setAttribute("data-knowledge-conflict-reload", "true");
      reloadBtn.addEventListener("click", () => {
        if (activeNote) void openNote(activeNote.id, { discardPending: true });
      });
      const openHistoryBtn = el("button", "prood-btn", options.t("knowledge.viewHistory"));
      openHistoryBtn.type = "button";
      openHistoryBtn.setAttribute("data-knowledge-conflict-history", "true");
      openHistoryBtn.addEventListener("click", () => {
        historyOpen = true;
        historyHost.hidden = false;
        if (activeNote) void loadRevisions(activeNote.id);
      });
      box.append(msg, reloadBtn, openHistoryBtn);
      bannerHost.append(box);
    }
  }

  function renderNoteList(): void {
    const opening = mainPane.hidden && !!activeNote;
    mainPane.hidden = !activeNote;
    root.classList.toggle("is-editing", !!activeNote);
    count.textContent = String(notes.length);
    library.render(noteListHost, notes, activeNote?.id, !!searchQuery.trim());
    if (opening) {
      back.focus({ preventScroll: true });
      back.scrollIntoView({ block: "nearest" });
    }
  }

  function renderHistory(): void {
    historyBtn.setAttribute("aria-expanded", String(historyOpen && !!activeNote));
    historyHost.replaceChildren();
    if (!historyOpen || !activeNote) {
      historyHost.hidden = true;
      return;
    }
    historyHost.hidden = false;
    const header = el("div", "prood-knowledge-history-header");
    header.append(el("h3", "prood-view-subtitle", options.t("knowledge.history")));
    const closeBtn = el("button", "prood-btn-secondary", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", options.t("knowledge.closeHistory"));
    closeBtn.addEventListener("click", () => {
      historyOpen = false;
      renderHistory();
      historyBtn.focus();
    });
    header.append(closeBtn);
    historyHost.append(header);

    if (revisions.length === 0) {
      historyHost.append(el("p", "prood-count", options.t("knowledge.noRevisions")));
      return;
    }

    const list = el("ul", "prood-knowledge-revision-list");
    for (const rev of revisions) {
      const li = el("li", "prood-knowledge-revision-item");
      const info = el("div", "prood-knowledge-revision-info");
      info.append(
        el("strong", undefined, `v${rev.version} — ${rev.title}`),
        el("span", "prood-count", new Date(rev.createdAt).toLocaleString(options.locale)),
      );
      li.append(info);
      if (options.canWrite) {
        const restoreBtn = el("button", "prood-btn-secondary", options.t("knowledge.restore"));
        restoreBtn.type = "button";
        restoreBtn.setAttribute("data-knowledge-restore-revision", rev.id);
        restoreBtn.setAttribute("data-knowledge-restore-version", String(rev.version));
        restoreBtn.addEventListener("click", () => {
          void handleRestoreRevision(rev.id);
        });
        li.append(restoreBtn);
      }
      list.append(li);
    }
    historyHost.append(list);
  }

  function strictSanitizeMediaUrl(url: string, _kind: MediaUrlKind): string | null {
    // ADR-0004 §3.2: Only canonical same-origin attachment proxy paths are permitted.
    return parseAttachmentProxyPath(url) !== null ? url : null;
  }

  function handleBlockedMediaUrl(_url: string, _kind: MediaUrlKind): void {
    showToast(options.t("knowledge.externalImageBlocked"));
  }

  function mountEditorForNote(note: NoteDto, initialDocOverride?: string): void {
    editorHost.replaceChildren();
    editorEl = null;

    const ed = document.createElement("nobita-editor") as NobitaEditorElement;
    ed.setAttribute("data-knowledge-editor", "true");
    ed.setAttribute("theme", currentEditorTheme());
    ed.setAttribute("min-height", "420px");
    if (!options.canWrite) {
      ed.setAttribute("readonly", "");
    }
    if (options.locale === "ja") {
      ed.dictionary = nobitaJa;
    }

    ed.sanitizeMediaUrl = strictSanitizeMediaUrl;
    ed.onBlockedMediaUrl = handleBlockedMediaUrl;

    ed.uploadImage = async (file: File) => {
      const current = activeNote;
      if (!current) {
        throw new Error("No active note");
      }
      const form = new FormData();
      form.set("workspaceId", current.workspaceId);
      form.set("ownerType", "note");
      form.set("ownerId", current.id);
      form.set("filename", file.name || "image");
      form.set("file", file, file.name || "image");

      const res = await fetchJson<UploadAttachmentResponse>("/api/v1/attachments", {
        method: "POST",
        headers: {
          "X-Prood-Upload": "1",
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body: form,
      });
      if (!res.ok) {
        showToast(options.t("knowledge.uploadFailed"));
        throw new Error(res.code);
      }
      return { src: res.data.attachment.url, alt: res.data.attachment.filename };
    };

    ed.pageProvider = {
      search: async (query: string): Promise<PageInfo[]> => {
        const res = await fetchJson<NotePageSuggestionsResponse>(
          `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/pages/suggest?q=${encodeURIComponent(query)}`,
        );
        if (!res.ok) return [];
        const items: PageInfo[] = [];
        for (const page of res.data.pages) {
          resolvedPageMap.set(page.id, {
            id: page.id,
            title: page.title,
            ...(page.icon ? { icon: page.icon } : {}),
            kind: page.kind,
          });
          items.push({
            id: page.id,
            title: page.title,
            ...(page.icon ? { icon: page.icon } : {}),
          });
        }
        return items;
      },
    };

    ed.resolvePage = (pageId: string): PageInfo => {
      const authorized = resolvedPageMap.get(pageId);
      if (authorized) {
        return {
          id: authorized.id,
          title: authorized.title,
          ...(authorized.icon ? { icon: authorized.icon } : {}),
        };
      }
      return {
        id: pageId,
        title: RESTRICTED_PAGE_PLACEHOLDER,
      };
    };

    ed.addEventListener("nobita-page-open", (ev: Event) => {
      const detail = (ev as CustomEvent<NobitaPageOpenDetail>).detail;
      if (!detail?.pageId) return;
      if (detail.pageId.startsWith("not_")) {
        void openNote(detail.pageId as NoteId);
      } else if (detail.pageId.startsWith("tsk_")) {
        options.onOpenTask?.(detail.pageId as TaskPublicId);
      }
    });

    ed.addEventListener("nobita-change", (ev: Event) => {
      if (applyingRemoteDoc || destroyed || !activeNote || !options.canWrite) return;
      const detail = (ev as CustomEvent<NobitaChangeDetail>).detail;
      if (!detail?.doc) return;
      pendingDoc = detail.doc;
      dirty = true;
      errorText = "";
      statusText = "";
      clearPreInsertSnapshot();
      renderStatus();
      if (conflictCurrentVersion === null) {
        clearSaveTimer();
        saveTimer = setTimeout(() => {
          void flushSave();
        }, 800);
      }
    });

    applyingRemoteDoc = true;
    ed.doc = initialDocOverride ?? note.docJson;
    editorHost.append(ed);
    editorEl = ed;
    queueMicrotask(() => {
      applyingRemoteDoc = false;
    });
  }

  function applyAuthorizedPages(pages: Record<string, NoteResolvedPageDto>): void {
    for (const [id, info] of Object.entries(pages)) {
      resolvedPageMap.set(id, info);
    }
  }

  async function loadNotesList(): Promise<void> {
    noteListHost.setAttribute("aria-busy", "true");
    const seq = ++loadListSeq;
    await awaitWorkspaceDraftSaves(options.workspaceId);
    if (destroyed || seq !== loadListSeq) return;
    const params = new URLSearchParams();
    if (scopeMode === "project" && options.projectId) {
      params.set("projectId", options.projectId);
    } else if (scopeMode === "workspace") {
      params.set("projectId", "workspace");
    }
    if (searchQuery.trim()) {
      params.set("q", searchQuery.trim());
    }
    const qs = params.toString();
    const url = `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/notes${qs ? `?${qs}` : ""}`;
    const res = await fetchJson<ListNotesResponse | SearchNotesResponse>(url);
    if (destroyed || seq !== loadListSeq) return;
    noteListHost.setAttribute("aria-busy", "false");
    if (!res.ok) {
      notes = [];
      renderNoteList();
      noteListHost.replaceChildren();
      errorText = options.t("knowledge.loadError");
      renderBanners();
      return;
    }
    if (errorText === options.t("knowledge.loadError")) {
      errorText = "";
      renderBanners();
    }
    notes = res.data.notes;
    renderNoteList();
  }

  async function ensureSavedBeforeLeave(): Promise<boolean> {
    if (!activeNote || !options.canWrite) return true;
    if (conflictCurrentVersion !== null) return false;
    while (dirty || saving) {
      const ok = await flushSave();
      if (!ok || destroyed) return false;
    }
    return true;
  }

  async function openNote(
    noteId: NoteId,
    openOpts: { discardPending?: boolean } = {},
  ): Promise<void> {
    if (createBtn.disabled) return;
    if (!openOpts.discardPending) {
      const canLeave = await ensureSavedBeforeLeave();
      if (!canLeave || destroyed) return;
    } else if (activeNote) {
      preservedDrafts.delete(draftKey(options.workspaceId, activeNote.id));
    }
    const targetDraftKey = draftKey(options.workspaceId, noteId);
    if (openOpts.discardPending) {
      preservedDrafts.delete(targetDraftKey);
    } else {
      const existingDraft = preservedDrafts.get(targetDraftKey);
      if (existingDraft?.savePromise) {
        await existingDraft.savePromise;
        if (destroyed) return;
      }
    }
    clearSaveTimer();
    const seq = ++loadNoteSeq;
    const lockedEditor = editorEl;
    if (lockedEditor && options.canWrite) {
      lockedEditor.setAttribute("readonly", "");
    }
    deleteArmed = false;
    conflictCurrentVersion = null;
    errorText = "";
    resetAiDraftState(false);
    const res = await fetchJson<NoteResponse>(
      `/api/v1/notes/${encodeURIComponent(noteId)}`,
    );
    if (destroyed || seq !== loadNoteSeq) return;
    if (!res.ok) {
      if (lockedEditor && editorEl === lockedEditor && options.canWrite) {
        lockedEditor.removeAttribute("readonly");
      }
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        preservedDrafts.delete(targetDraftKey);
      }
      errorText =
        res.code === "NOT_FOUND"
          ? options.t("error.notFound")
          : options.t("knowledge.loadError");
      renderBanners();
      return;
    }
    // Defense-in-depth: if an edit arrived on the outgoing note while the next
    // note's GET was in flight (e.g. programmatically), preserve & flush it
    // instead of silently discarding it before replacing `activeNote`.
    if (
      activeNote &&
      activeNote.id !== noteId &&
      !openOpts.discardPending &&
      dirty &&
      options.canWrite
    ) {
      preserveAndFlushCurrentDraft();
    }
    activeNote = res.data.note;
    applyAuthorizedPages(activeNote.resolvedPages);

    const remainingDraft = options.canWrite
      ? preservedDrafts.get(targetDraftKey)
      : undefined;
    if (!options.canWrite) {
      preservedDrafts.delete(targetDraftKey);
    }

    if (remainingDraft && !openOpts.discardPending) {
      pendingDoc = remainingDraft.doc;
      dirty = true;
      conflictCurrentVersion =
        remainingDraft.conflictCurrentVersion ??
        (activeNote.version !== remainingDraft.baseVersion
          ? activeNote.version
          : null);
      errorText = remainingDraft.errorText;
      statusText = "";
      mountEditorForNote(activeNote, remainingDraft.serialized);
    } else {
      pendingDoc = null;
      dirty = false;
      statusText = options.t("knowledge.savedVersion", { version: activeNote.version });
      mountEditorForNote(activeNote);
    }
    renderNoteList();
    renderBanners();
    renderStatus();
    if (historyOpen) {
      void loadRevisions(activeNote.id);
    }
  }

  async function loadRevisions(noteId: NoteId): Promise<void> {
    const res = await fetchJson<ListNoteRevisionsResponse>(
      `/api/v1/notes/${encodeURIComponent(noteId)}/revisions`,
    );
    if (destroyed || activeNote?.id !== noteId) return;
    if (!res.ok) {
      revisions = [];
      renderHistory();
      return;
    }
    revisions = res.data.revisions;
    renderHistory();
  }

  function mapSaveFailure(
    res: Extract<ApiResult<NoteResponse>, { ok: false }>,
    expectedVersion: number,
  ): { conflictVersion: number | null; errorMsg: string; clearDraft: boolean } {
    if (res.status === 409 && res.code === "VERSION_CONFLICT") {
      return {
        conflictVersion: res.currentVersion ?? expectedVersion + 1,
        errorMsg: "",
        clearDraft: false,
      };
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return {
        conflictVersion: null,
        errorMsg: options.t("knowledge.saveError"),
        clearDraft: true,
      };
    }
    if (res.status === 422 && res.code === "INVALID_NOTE_MEDIA_REFERENCE") {
      return {
        conflictVersion: null,
        errorMsg: options.t("knowledge.invalidMediaError"),
        clearDraft: false,
      };
    }
    if (res.status === 413) {
      return {
        conflictVersion: null,
        errorMsg: options.t("knowledge.noteTooLarge"),
        clearDraft: false,
      };
    }
    return {
      conflictVersion: null,
      errorMsg: options.t("knowledge.saveError"),
      clearDraft: false,
    };
  }

  async function persistDraftInBackground(draft: PreservedDraft): Promise<void> {
    const key = draftKey(draft.workspaceId, draft.noteId);
    const body = JSON.stringify({
      title: draft.title,
      docJson: draft.serialized,
      expectedVersion: draft.baseVersion,
    });
    const res = await fetchJson<NoteResponse>(
      `/api/v1/notes/${encodeURIComponent(draft.noteId)}`,
      {
        method: "PATCH",
        headers: {
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body,
        // Keepalive allows small edits to finish even during tab unload;
        // larger payloads fall back to normal fetch (safe across SPA navigation).
        ...(body.length <= 60_000 ? { keepalive: true } : {}),
      },
    );
    const currentDraft = preservedDrafts.get(key);
    if (res.ok) {
      if (currentDraft === draft) {
        preservedDrafts.delete(key);
      }
      return;
    }
    const mapped = mapSaveFailure(res, draft.baseVersion);
    if (mapped.clearDraft) {
      if (currentDraft === draft) {
        preservedDrafts.delete(key);
      }
      return;
    }
    draft.conflictCurrentVersion = mapped.conflictVersion;
    draft.errorText = mapped.errorMsg;
    draft.savePromise = null;
  }

  let inFlightDoc: Doc | null = null;

  async function flushSave(opts: { keepaliveIfSmall?: boolean } = {}): Promise<boolean> {
    clearSaveTimer();
    if (saveInFlight) {
      return saveInFlight;
    }
    if (
      destroyed ||
      !activeNote ||
      !options.canWrite ||
      conflictCurrentVersion !== null
    ) {
      return conflictCurrentVersion === null;
    }
    const doc = pendingDoc ?? editorEl?.doc;
    if (!doc) return true;
    const noteId = activeNote.id;
    const expectedVersion = activeNote.version;
    const serialized = docToJSON(doc);
    const title = doc.title?.trim() || activeNote.title;
    const key = draftKey(options.workspaceId, noteId);
    const body = JSON.stringify({
      title,
      docJson: serialized,
      expectedVersion,
    });

    saving = true;
    inFlightDoc = doc;
    errorText = "";
    renderStatus();
    renderBanners();

    const run = (async (): Promise<boolean> => {
      const res = await fetchJson<NoteResponse>(
        `/api/v1/notes/${encodeURIComponent(noteId)}`,
        {
          method: "PATCH",
          headers: {
            "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
          },
          body,
          ...(opts.keepaliveIfSmall && body.length <= 60_000 ? { keepalive: true } : {}),
        },
      );
      saving = false;

      if (!res.ok) {
        const mapped = mapSaveFailure(res, expectedVersion);
        if (destroyed) {
          const preserved = preservedDrafts.get(key);
          if (preserved) {
            if (mapped.clearDraft) {
              preservedDrafts.delete(key);
            } else {
              preserved.conflictCurrentVersion = mapped.conflictVersion;
              preserved.errorText = mapped.errorMsg;
              preserved.savePromise = null;
            }
          }
          return false;
        }
        if (activeNote?.id !== noteId) {
          return false;
        }
        if (mapped.conflictVersion !== null) {
          conflictCurrentVersion = mapped.conflictVersion;
        } else {
          errorText = mapped.errorMsg;
        }
        renderBanners();
        renderStatus();
        return false;
      }

      const stillDirty = pendingDoc !== null && pendingDoc !== doc;
      if (destroyed) {
        if (activeNote?.id === noteId) {
          activeNote = res.data.note;
        }
        if (!stillDirty) {
          preservedDrafts.delete(key);
        }
        return true;
      }
      if (activeNote?.id !== noteId) {
        preservedDrafts.delete(key);
        return false;
      }

      activeNote = res.data.note;
      conflictCurrentVersion = null;
      applyAuthorizedPages(activeNote.resolvedPages);
      dirty = stillDirty;
      if (!stillDirty) {
        pendingDoc = null;
        preservedDrafts.delete(key);
      }
      statusText = options.t("knowledge.savedVersion", { version: activeNote.version });
      notes = notes.map((item) =>
        item.id === activeNote!.id
          ? {
              ...item,
              title: activeNote!.title,
              version: activeNote!.version,
              updatedAt: activeNote!.updatedAt,
            }
          : item,
      );
      renderNoteList();
      renderBanners();
      renderStatus();
      if (historyOpen) {
        void loadRevisions(activeNote.id);
      }
      if (stillDirty) {
        saveTimer = setTimeout(() => {
          void flushSave();
        }, 600);
      }
      return true;
    })();

    saveInFlight = run;
    try {
      return await run;
    } finally {
      if (saveInFlight === run) {
        saveInFlight = null;
        inFlightDoc = null;
      }
    }
  }

  async function handleCreateNote(): Promise<void> {
    if (!options.canWrite || createBtn.disabled) return;
    if (!(await ensureSavedBeforeLeave()) || destroyed || createBtn.disabled) return;
    loadNoteSeq++;
    const lockedEditor = editorEl;
    if (lockedEditor) {
      lockedEditor.setAttribute("readonly", "");
    }
    createBtn.disabled = true;
    errorText = "";
    renderBanners();
    const targetProjectId = scopeMode === "project" ? options.projectId : null;
    const res = await fetchJson<NoteResponse>(
      `/api/v1/workspaces/${encodeURIComponent(options.workspaceId)}/notes`,
      {
        method: "POST",
        headers: {
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body: JSON.stringify({
          projectId: targetProjectId,
          title: options.t("knowledge.untitledNote"),
        }),
      },
    );
    createBtn.disabled = false;
    if (destroyed) return;
    if (!res.ok) {
      if (lockedEditor && editorEl === lockedEditor && options.canWrite) {
        lockedEditor.removeAttribute("readonly");
      }
      errorText = options.t("knowledge.createError");
      renderBanners();
      return;
    }
    if (activeNote && dirty && options.canWrite) {
      preserveAndFlushCurrentDraft();
    }
    const created = res.data.note;
    if (searchQuery) {
      if (searchTimer !== null) clearTimeout(searchTimer);
      searchQuery = searchInput.value = "";
      void loadNotesList();
    }
    deleteArmed = false;
    activeNote = created;
    pendingDoc = null;
    dirty = false;
    conflictCurrentVersion = null;
    resetAiDraftState(false);
    applyAuthorizedPages(created.resolvedPages);
    notes = [created, ...notes.filter((n) => n.id !== created.id)];
    statusText = options.t("knowledge.savedVersion", { version: created.version });
    mountEditorForNote(created);
    renderNoteList();
    renderStatus();
    if (historyOpen) {
      void loadRevisions(created.id);
    }
  }

  async function handleRestoreRevision(revisionId: NoteRevisionId): Promise<void> {
    if (!activeNote || !options.canWrite) return;
    clearSaveTimer();
    const noteId = activeNote.id;
    // If recovering from a 409 conflict, fetch current version first so restore
    // uses the authoritative latest version rather than the stale local version.
    let expectedVersion = activeNote.version;
    if (conflictCurrentVersion !== null) {
      const fresh = await fetchJson<NoteResponse>(
        `/api/v1/notes/${encodeURIComponent(noteId)}`,
      );
      if (destroyed) return;
      if (fresh.ok) {
        expectedVersion = fresh.data.note.version;
      }
    }

    const res = await fetchJson<NoteResponse>(
      `/api/v1/notes/${encodeURIComponent(noteId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      {
        method: "POST",
        headers: {
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body: JSON.stringify({ expectedVersion }),
      },
    );
    if (destroyed) return;
    if (!res.ok) {
      if (res.status === 409 && res.code === "VERSION_CONFLICT") {
        conflictCurrentVersion = res.currentVersion ?? expectedVersion + 1;
      } else {
        errorText = options.t("knowledge.restoreError");
      }
      renderBanners();
      renderStatus();
      return;
    }
    activeNote = res.data.note;
    pendingDoc = null;
    dirty = false;
    conflictCurrentVersion = null;
    errorText = "";
    clearPreInsertSnapshot();
    preservedDrafts.delete(draftKey(options.workspaceId, noteId));
    applyAuthorizedPages(activeNote.resolvedPages);
    statusText = options.t("knowledge.restoredVersion", { version: activeNote.version });
    mountEditorForNote(activeNote);
    renderBanners();
    renderStatus();
    void loadNotesList();
    void loadRevisions(activeNote.id);
  }

  async function handleDeleteNote(): Promise<void> {
    if (!activeNote || !options.canWrite) return;
    if (!deleteArmed) {
      deleteArmed = true;
      renderStatus();
      return;
    }
    clearSaveTimer();
    const noteId = activeNote.id;
    const expectedVersion = activeNote.version;
    deleteBtn.disabled = true;
    const res = await fetchJson<DeleteNoteResponse>(
      `/api/v1/notes/${encodeURIComponent(noteId)}`,
      {
        method: "DELETE",
        headers: {
          "Idempotency-Key": options.newOperationKey?.() ?? newIdempotencyKey(),
        },
        body: JSON.stringify({ expectedVersion }),
      },
    );
    if (destroyed) return;
    deleteArmed = false;
    if (!res.ok) {
      errorText = options.t("knowledge.deleteError");
      renderBanners();
      renderStatus();
      return;
    }
    notes = notes.filter((n) => n.id !== noteId);
    preservedDrafts.delete(draftKey(options.workspaceId, noteId));
    activeNote = null;
    pendingDoc = null;
    dirty = false;
    conflictCurrentVersion = null;
    editorEl = null;
    editorHost.replaceChildren();
    historyOpen = false;
    resetAiDraftState(true);
    renderNoteList();
    renderHistory();
    renderStatus();
    searchInput.focus();
  }

  // Event listeners
  createBtn.addEventListener("click", () => {
    void handleCreateNote();
  });
  saveBtn.addEventListener("click", () => {
    void flushSave();
  });
  historyBtn.addEventListener("click", () => {
    historyOpen = !historyOpen;
    if (historyOpen && activeNote) {
      void loadRevisions(activeNote.id);
    } else {
      renderHistory();
    }
  });
  deleteBtn.addEventListener("click", () => {
    void handleDeleteNote();
  });

  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  searchInput.addEventListener("input", () => {
    loadListSeq++;
    searchQuery = searchInput.value;
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void loadNotesList();
    }, 200);
  });

  function preserveAndFlushCurrentDraft(): void {
    if (
      !options.canWrite ||
      !activeNote ||
      !(dirty || saving || conflictCurrentVersion !== null)
    ) {
      return;
    }
    const doc = pendingDoc ?? editorEl?.doc;
    if (!doc) return;
    const noteId = activeNote.id;
    const key = draftKey(options.workspaceId, noteId);
    const draft: PreservedDraft = {
      workspaceId: options.workspaceId,
      noteId,
      baseVersion: activeNote.version,
      doc,
      title: doc.title?.trim() || activeNote.title,
      serialized: docToJSON(doc),
      savePromise: null,
      conflictCurrentVersion,
      errorText,
    };
    preservedDrafts.set(key, draft);
    if (conflictCurrentVersion !== null) {
      return;
    }
    if (saveInFlight) {
      const inflight = saveInFlight;
      const flushedDoc = inFlightDoc;
      draft.savePromise = (async () => {
        const ok = await inflight;
        if (!ok) return;
        if (
          activeNote &&
          activeNote.id === noteId &&
          pendingDoc &&
          pendingDoc !== flushedDoc
        ) {
          draft.baseVersion = activeNote.version;
          draft.doc = pendingDoc;
          draft.title = pendingDoc.title?.trim() || activeNote.title;
          draft.serialized = docToJSON(pendingDoc);
          await persistDraftInBackground(draft);
        } else if (preservedDrafts.get(key) === draft) {
          preservedDrafts.delete(key);
        }
      })();
    } else if (dirty) {
      draft.savePromise = persistDraftInBackground(draft);
    }
  }

  function handleRealtimeEvent(): void {
    if (destroyed) return;
    void loadNotesList();
    if (activeNote) {
      const noteId = activeNote.id;
      void (async () => {
        // Wait for any in-flight save to settle before comparing versions so
        // our own autosave's SSE notification never flags a false conflict.
        if (saveInFlight) {
          await saveInFlight;
          if (destroyed || activeNote?.id !== noteId) return;
        }
        const res = await fetchJson<NoteResponse>(
          `/api/v1/notes/${encodeURIComponent(noteId)}`,
        );
        if (destroyed || activeNote?.id !== noteId || !res.ok) return;
        if (saveInFlight) {
          await saveInFlight;
          if (destroyed || activeNote?.id !== noteId) return;
        }
        applyAuthorizedPages(res.data.note.resolvedPages);
        editorEl?.refreshPageLinks();
        if (res.data.note.version > activeNote.version) {
          if (dirty || saving) {
            conflictCurrentVersion = res.data.note.version;
            renderBanners();
            renderStatus();
          } else {
            // Apply remote update cleanly when there are no local pending edits.
            activeNote = res.data.note;
            conflictCurrentVersion = null;
            errorText = "";
            clearPreInsertSnapshot();
            statusText = options.t("knowledge.savedVersion", {
              version: activeNote.version,
            });
            applyingRemoteDoc = true;
            if (editorEl) {
              editorEl.doc = activeNote.docJson;
            } else {
              mountEditorForNote(activeNote);
            }
            queueMicrotask(() => {
              applyingRemoteDoc = false;
            });
            renderNoteList();
            renderBanners();
            renderStatus();
            if (historyOpen) {
              void loadRevisions(activeNote.id);
            }
          }
        }
      })();
    }
  }

  const onRefreshEvent = () => handleRealtimeEvent();
  const onPageHide = () => {
    if (
      !destroyed &&
      options.canWrite &&
      activeNote &&
      dirty &&
      conflictCurrentVersion === null &&
      !saveInFlight
    ) {
      void flushSave({ keepaliveIfSmall: true });
    }
  };
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      onPageHide();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:knowledge-refresh", onRefreshEvent);
    window.addEventListener("pagehide", onPageHide);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  // Observe theme changes on <html> so <nobita-editor> stays in sync
  let themeObserver: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
    themeObserver = new MutationObserver(() => {
      if (editorEl) {
        editorEl.setAttribute("theme", currentEditorTheme());
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  renderStatus();
  historyBtn.setAttribute("aria-expanded", "false");
  void loadNotesList();
  if (options.initialNoteId) void openNote(options.initialNoteId);

  return {
    element: root,
    handleRealtimeEvent,
    openNote(noteId: NoteId): Promise<void> {
      return openNote(noteId);
    },
    destroy(): void {
      if (destroyed) return;
      clearSaveTimer();
      // Persist or preserve any pending edits before tearing down the view
      // (e.g. switching to List/Board/Settings or switching project/workspace).
      preserveAndFlushCurrentDraft();
      destroyed = true;
      aiSeq += 1;
      preInsertSnapshot = null;
      if (toastTimer !== null) clearTimeout(toastTimer);
      if (searchTimer !== null) clearTimeout(searchTimer);
      themeObserver?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:knowledge-refresh", onRefreshEvent);
        window.removeEventListener("pagehide", onPageHide);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      root.replaceChildren();
    },
  };
}
