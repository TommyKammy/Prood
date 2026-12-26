import type { SearchContext } from "./search-context.js";
import { SearchDetails, type SearchEntityFilter } from "./search-details.js";
import type {
  TaskSearchItemDto,
  WorkspaceSearchEntityType,
  WorkspaceSearchItemDto,
  WorkspaceSearchMatchField,
} from "@prood/contracts";

import { searchTasks, searchWorkspace } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { isImeComposing } from "./ime.js";
import { translateApiError, type MessageKey } from "./i18n/messages.js";
import { SearchAiAssist } from "./search-ai-assist.js";

export interface SearchPaletteCallbacks {
  getContext: () => SearchContext;
  onSelectItem: (item: WorkspaceSearchItemDto) => void;
}

const MATCH_FIELD_RANK: Record<WorkspaceSearchMatchField, number> = {
  exact_id: 0,
  exact_key: 1,
  title_exact: 2,
  title_prefix: 3,
  title_match: 4,
  body_match: 5,
};

/**
 * Sorts search matches so exact ID / exact issue-key hits always appear first
 * while preserving the server's secondary ordering within each tier.
 */
export function sortSearchItems(
  items: readonly WorkspaceSearchItemDto[],
): WorkspaceSearchItemDto[] {
  return [...items].sort((a, b) => {
    const rankDiff =
      (MATCH_FIELD_RANK[a.matchField] ?? 99) -
      (MATCH_FIELD_RANK[b.matchField] ?? 99);
    return rankDiff;
  });
}

/**
 * Native modal cross-entity search palette triggered via button click or
 * Cmd/Ctrl+K. Searches projects, tasks and knowledge notes through
 * `/api/v1/workspaces/:workspaceId/search` while keeping results DOM isolated
 * from parent re-renders so focus stays in the search box.
 */
export class SearchPaletteController {
  readonly element: HTMLDialogElement;
  private titleEl: HTMLHeadingElement;
  private closeBtn: HTMLButtonElement;
  private searchInput: HTMLInputElement;
  private scopeLabel: HTMLSpanElement;
  private filterBar: HTMLDivElement;
  private filterButtons = new Map<SearchEntityFilter, HTMLButtonElement>();
  private statusEl: HTMLParagraphElement;
  private resultsList: HTMLUListElement;
  private items: WorkspaceSearchItemDto[] = [];
  private activeIndex = -1;
  private searchSeq = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: SearchPaletteCallbacks;

  private readonly details: SearchDetails;
  private more = el("button", { cls: "prood-btn-secondary", attrs: { "data-search-more": true, hidden: true } });
  private nextOffset?: number;
  private restoreOpener?: () => void;
  private readonly ai: SearchAiAssist;

  refreshSaved(): void {
    if (this.element.open) this.details.refreshSaved();
  }

  constructor(callbacks: SearchPaletteCallbacks) {
    this.callbacks = callbacks;
    this.titleEl = el("h1", {
      id: "prood-search-dialog-title",
      cls: "prood-view-subtitle",
    });
    this.closeBtn = el("button", {
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-search-close": true },
      on: { click: () => this.close() },
    });
    this.ai = new SearchAiAssist({
      getContext: () => this.callbacks.getContext(),
      getQuery: () => this.searchInput.value.trim(),
      isOpen: () => this.element.open,
      getProjectId: () => this.details.projectId,
      selectItem: item => this.selectItem(item),
      applyFilters: filters => this.details.applySuggestedFilters(filters),
    });

    this.searchInput = el("input", {
      type: "search",
      cls: "prood-input",
      attrs: { autofocus: true, "data-search-input": true },
      on: {
        input: () => this.scheduleSearch(),
        keydown: (raw) => {
          const event = raw as KeyboardEvent;
          // Never react to Enter/Escape/arrow keys while an IME composition is
          // active: the first keypress confirms the conversion instead.
          if (isImeComposing(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            this.close();
          } else if (event.key === "ArrowDown" && this.items.length > 0) {
            event.preventDefault();
            this.activeIndex = (this.activeIndex + 1) % this.items.length;
            this.renderResults();
          } else if (event.key === "ArrowUp" && this.items.length > 0) {
            event.preventDefault();
            this.activeIndex =
              this.activeIndex <= 0
                ? this.items.length - 1
                : this.activeIndex - 1;
            this.renderResults();
          } else if (
            event.key === "Enter" &&
            this.items.length > 0 &&
            this.activeIndex >= 0
          ) {
            event.preventDefault();
            const chosen = this.items[this.activeIndex];
            if (chosen) this.selectItem(chosen);
          }
        },
      },
    });

    this.details = new SearchDetails({
      getContext: () => this.callbacks.getContext(),
      searchInput: this.searchInput,
      hasFilter: filter => this.filterButtons.has(filter),
      resetAi: () => this.ai.reset(),
      syncLabels: () => this.syncLabels(),
      executeSearch: () => void this.executeSearch(),
      showError: message => { this.statusEl.textContent = message; },
    });
    this.more.onclick = () => void this.executeSearch(this.nextOffset);
    this.scopeLabel = el("span");

    this.filterBar = el("div", {
      cls: "prood-search-filters",
      attrs: {
        role: "group",
        "data-search-filters": true,
      },
    });
    const filterChoices: Array<{ value: SearchEntityFilter; labelKey: string }> = [
      { value: "all", labelKey: "search.filter.all" },
      { value: "task", labelKey: "search.filter.task" },
      { value: "project", labelKey: "search.filter.project" },
      { value: "note", labelKey: "search.filter.note" },
    ];
    for (const choice of filterChoices) {
      const button = el("button", {
        type: "button",
        cls: "prood-search-filter-btn",
        text: "",
        attrs: {
          "data-search-type-filter": true,
          "data-search-type": choice.value,
        },
        on: {
          click: () => {
            if (this.details.filter === choice.value) return;
            this.details.filter = choice.value;
            if (choice.value !== "task") {
              this.details.clearTaskFilters();
            }
            this.syncLabels();
            void this.executeSearch();
          },
        },
      });
      button.dataset.labelKey = choice.labelKey;
      this.filterButtons.set(choice.value, button);
      this.filterBar.appendChild(button);
    }

    this.statusEl = el("p", { cls: "prood-count", attrs: { role: "status" } });
    this.resultsList = el("ul", {
      cls: "prood-search-results",
      attrs: { "data-search-results": true },
    });

    const dialog = el(
      "dialog",
      {
        cls: "prood-search-dialog",
        attrs: {
          closedby: "any",
          "aria-labelledby": "prood-search-dialog-title",
          "data-search-dialog": true,
        },
        on: {
          close: () => {
            dialog.returnValue = "";
            if (dialog.open) return;
            this.restoreFocusAfterClose();
            this.clearDebounce();
            this.searchSeq += 1;
            this.ai.reset();
          },
        },
      },
      el("div", { cls: "prood-dialog-head" }, this.titleEl, this.closeBtn),
      el(
        "form",
        {
          cls: "prood-search-controls",
          on: {
            submit: (e) => {
              e.preventDefault();
              const chosen =
                this.activeIndex >= 0 ? this.items[this.activeIndex] : undefined;
              if (chosen) {
                this.selectItem(chosen);
              } else {
                void this.executeSearch();
              }
            },
          },
        },
        this.searchInput,
        this.filterBar,
        el("div", { cls: "prood-search-ai-bar" }, this.ai.trigger),
        this.details.element,
        el("label", { cls: "prood-checkbox-row" }, this.details.scopeCheckbox, this.scopeLabel),
      ),
      this.ai.panel,
      this.statusEl,
      this.resultsList,
      this.more,
    );

    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e: MouseEvent) => {
        const r = dialog.getBoundingClientRect();
        return (
          r.width > 0 &&
          (e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom)
        );
      };
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e)) this.close();
        pressedOutside = false;
      });
    }

    this.element = dialog;
    this.syncLabels();
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  syncLabels(): void {
    const { i18n } = this.callbacks.getContext();
    const { t } = i18n;
    this.titleEl.textContent = t("search.title");
    this.closeBtn.textContent = t("action.close");
    this.searchInput.placeholder = t("search.placeholder");
    this.searchInput.setAttribute("aria-label", t("aria.searchTasks"));
    this.scopeLabel.textContent = t("search.scopeCurrentProject");
    this.details.syncScope(this.element.open);
    this.ai.syncLabels();
    this.filterBar.setAttribute("aria-label", t("search.filterLabel"));
    for (const [value, button] of this.filterButtons.entries()) {
      const labelKey = button.dataset.labelKey ?? "";
      button.textContent = t(labelKey as MessageKey);
      const active = value === this.details.filter;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
    this.resultsList.setAttribute("aria-label", t("aria.searchResults"));
    if (!this.element.open && this.items.length === 0) {
      this.statusEl.textContent = t("search.emptyPrompt");
    }
  }

  open(restoreOpener?: () => void, savedName?: string): void {
    if (!this.element.open) this.restoreOpener = restoreOpener;
    this.more.hidden = true;
    this.details.setup();
    this.syncLabels();
    if (!this.element.open) {
      if (typeof this.element.showModal === "function") {
        this.element.showModal();
      } else {
        this.element.setAttribute("open", "");
      }
    }
    this.searchInput.focus();
    if (savedName) {
      const button = Array.from(this.details.element.querySelectorAll<HTMLButtonElement>("[data-search-saved]"))
        .find(node => node.textContent === savedName);
      if (button) { button.click(); return; }
    }
    if (this.searchInput.value.trim()) {
      this.items = [];
      this.activeIndex = -1;
      this.renderResults();
      void this.executeSearch();
    } else {
      this.searchSeq += 1;
      this.items = [];
      this.activeIndex = -1;
      this.statusEl.textContent =
        this.callbacks.getContext().i18n.t("search.emptyPrompt");
      this.renderResults();
    }
  }

  close(): void {
    this.clearDebounce();
    this.searchSeq += 1;
    this.ai.reset();
    if (typeof this.element.close === "function") {
      this.element.close();
    } else {
      this.element.removeAttribute("open");
      this.element.returnValue = "";
    }
  }

  reset(): void {
    this.restoreOpener = undefined;
    this.clearDebounce();
    this.searchSeq += 1;
    this.details.reset();
    this.searchInput.value = "";
    this.items = [];
    this.activeIndex = -1;
    this.resultsList.replaceChildren();
    this.statusEl.textContent = "";
    this.ai.reset();
    this.syncLabels();
    if (this.element.open) {
      this.close();
    }
  }

  destroy(): void {
    this.reset();
    this.element.remove();
  }

  private scheduleSearch(): void {
    this.more.hidden = true;
    this.clearDebounce();
    this.searchSeq += 1;
    this.items = [];
    this.activeIndex = -1;
    this.renderResults();
    this.ai.reset();
    if (!this.searchInput.value.trim()) {
      void this.executeSearch();
      return;
    }
    this.statusEl.textContent = this.callbacks.getContext().i18n.t("search.loading");
    this.debounceTimer = setTimeout(() => {
      void this.executeSearch();
    }, 150);
  }

  private fallbackMatchField(item: TaskSearchItemDto): WorkspaceSearchMatchField {
    if (item.matchKind === "exact_id") return "exact_id";
    if (item.matchKind === "exact_key") return "exact_key";
    return "title_match";
  }

  private toCrossItem(item: TaskSearchItemDto): WorkspaceSearchItemDto {
    return {
      entityType: "task",
      id: item.task.id,
      projectId: item.task.effectiveProjectId,
      title: item.task.title,
      snippet: item.task.description,
      matchField: this.fallbackMatchField(item),
      issueKey: item.task.issueKey ?? null,
      updatedAt: item.task.updatedAt,
    };
  }

  async executeSearch(offset = 0): Promise<void> {
    this.clearDebounce();
    const seq = ++this.searchSeq;
    const { workspaceId, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const query = this.searchInput.value.trim();
    this.more.hidden = true;
    if (!offset) {
      this.items = [];
      this.activeIndex = -1;
      this.renderResults();
    }
    if (!workspaceId || (!query && !this.details.hasActiveFilter)) {
      this.statusEl.textContent = t("search.emptyPrompt");
      return;
    }
    this.statusEl.textContent = t("search.loading");
    const types: WorkspaceSearchEntityType[] = this.details.filter === "all" ? ["task", "note", "project"] : [this.details.filter];
    const scoped = this.details.scopeCheckbox.checked;
    const projectId = this.details.projectId ?? undefined;
    const res = await searchWorkspace(workspaceId, {
      query, types, projectId,
      limit: offset ? 100 : 20, offset,
      ...this.details.taskFilters(),
    });
    const latestCtx = this.callbacks.getContext();
    if (
      seq !== this.searchSeq ||
      latestCtx.workspaceId !== workspaceId ||
      (scoped && latestCtx.activeProjectId !== projectId)
    ) {
      return;
    }
    if (res.ok) {
      const seen = new Set(this.items.map(item => item.id));
      const start = this.items.length;
      this.items.push(...sortSearchItems(res.data.items).filter(item => !seen.has(item.id)));
      this.nextOffset = res.data.nextOffset;
      this.more.hidden = this.nextOffset === undefined;
      this.more.textContent = t(offset ? "search.next" : "search.more");
      this.activeIndex = Math.min(start, this.items.length - 1);
      if (offset) this.searchInput.focus();
      this.statusEl.textContent =
        this.items.length === 0 ? t("search.noResults") : "";
      this.renderResults();
      return;
    }

    // Compatibility fallback for older servers (and legacy shell mocks) that
    // only expose `/tasks/search`. Real deployments always hit the cross-search
    // endpoint above.
    if (
      (res.status === 0 || res.status === 404 || res.status === 405) &&
      this.details.filter !== "note" && this.details.filter !== "project" && !this.details.taskOnly && !offset && !projectId
    ) {
      const legacy = await searchTasks(workspaceId, {
        query,
        ...(projectId ? { projectId } : {}),
        limit: 20,
      });
      const latestLegacyCtx = this.callbacks.getContext();
      if (
        seq !== this.searchSeq ||
        latestLegacyCtx.workspaceId !== workspaceId ||
        (projectId !== undefined &&
          latestLegacyCtx.activeProjectId !== projectId)
      ) {
        return;
      }
      if (legacy.ok) {
        this.items = sortSearchItems(
          legacy.data.items.map((item) => this.toCrossItem(item)),
        );
        this.activeIndex = this.items.length > 0 ? 0 : -1;
        this.statusEl.textContent =
          this.items.length === 0 ? t("search.noResults") : "";
        this.renderResults();
        return;
      }
    }

    this.items = [];
    this.activeIndex = -1;
    this.statusEl.textContent = res.status === 404 && projectId
      ? t("search.unavailable") : translateApiError(i18n, res.messageKey);
    this.renderResults();
  }

  private selectItem(item: WorkspaceSearchItemDto): void {
    this.close();
    // Result navigation records the source focus before the native close event.
    this.restoreFocusAfterClose();
    this.callbacks.onSelectItem(item);
  }

  private restoreFocusAfterClose(): void {
    const restore = this.restoreOpener;
    this.restoreOpener = undefined;
    const document = this.element.ownerDocument;
    const active = document.activeElement;
    if (active === document.body || this.element.contains(active)) restore?.();
  }

  private renderResults(): void {
    const { projects, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

    this.resultsList.replaceChildren();
    this.items.forEach((entry, index) => {
      const projectName = entry.projectId
        ? projectNameById.get(entry.projectId)
        : undefined;
      const idCode = el("code", {
        id: `search-id-${entry.id}`,
        cls: "prood-mono",
        text: entry.id,
      });

      this.resultsList.appendChild(
        el(
          "li",
          {
            cls:
              index === this.activeIndex
                ? "prood-search-item is-active"
                : "prood-search-item",
            attrs: {
              "data-search-result-id": entry.id,
              "data-match-kind": entry.matchField,
              "data-detail-match": entry.detailMatch?.kind,
              "data-entity-type": entry.entityType,
            },
          },
          el(
            "div",
            { cls: "prood-search-item-main" },
            el("span", {
              cls: "prood-count prood-search-entity",
              text: entry.detailMatch ? t(`search.hit.${entry.detailMatch.kind}`) : t(`search.entity.${entry.entityType}`),
            }),
            entry.entityType === "task" && entry.issueKey
              ? el("code", {
                  id: `search-key-${entry.id}`,
                  cls: "prood-key-badge",
                  text: entry.issueKey,
                })
              : null,
            el("button", {
              cls: "prood-search-select-btn",
              attrs: { "data-search-select": entry.id },
              text: entry.title,
              on: { click: () => this.selectItem(entry) },
            }),
            entry.snippet && entry.snippet.trim() !== entry.title.trim()
              ? el("span", {
                  cls: "prood-count prood-search-snippet",
                  text: entry.snippet,
                })
              : null,
            projectName && entry.entityType !== "project"
              ? el("span", { cls: "prood-count", text: projectName })
              : null,
          ),
          el(
            "details",
            { cls: "prood-search-item-meta" },
            el("summary", { text: "•••", attrs: { "aria-label": t("search.actions"), title: t("search.actions") } }),
            entry.entityType === "task" && entry.issueKey
              ? createCopyControl({
                  targetId: `search-key-${entry.id}`,
                  buttonText: t("action.copyKey"),
                  screenReaderSuffix: entry.issueKey,
                  copyKind: "key",
                })
              : null,
            idCode,
            createCopyControl({
              targetId: idCode.id,
              buttonText: t("action.copyId"),
              screenReaderSuffix: entry.id,
              copyKind: "id",
            }),
          ),
        ),
      );
    });
    this.resultsList.children[this.activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }
}
