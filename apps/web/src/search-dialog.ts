import type { SearchContext } from "./search-context.js";
import { SearchDetails, type SearchEntityFilter } from "./search-details.js";
import type {
  WorkspaceSearchItemDto,
} from "@prood/contracts";

import { SearchExecution } from "./search-execution.js";
import { SearchResults } from "./search-results.js";
import { el } from "./dom.js";
import { SearchDialogFocus } from "./search-dialog-focus.js";
import type { MessageKey } from "./i18n/messages.js";
import { SearchAiAssist } from "./search-ai-assist.js";

export interface SearchPaletteCallbacks {
  getContext: () => SearchContext;
  onSelectItem: (item: WorkspaceSearchItemDto) => void;
}

export { sortSearchItems } from "./search-execution.js";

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
  private readonly results: SearchResults;
  private readonly focus: SearchDialogFocus;
  private readonly search: SearchExecution;
  private callbacks: SearchPaletteCallbacks;

  private readonly details: SearchDetails;
  private more = el("button", { cls: "prood-btn-secondary", attrs: { "data-search-more": true, hidden: true } });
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

    this.results = new SearchResults({
      getContext: () => this.callbacks.getContext(),
      select: item => this.selectItem(item),
      close: () => this.close(),
    });
    this.searchInput = el("input", {
      type: "search",
      cls: "prood-input",
      attrs: { autofocus: true, "data-search-input": true },
      on: {
        input: () => this.scheduleSearch(),
        keydown: event => this.results.handleKeydown(event as KeyboardEvent),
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
    this.search = new SearchExecution({
      getContext: () => this.callbacks.getContext(),
      getQuery: () => this.searchInput.value.trim(),
      details: this.details,
      setStatus: (text, moreLabel) => {
        this.statusEl.textContent = text;
        this.more.hidden = !moreLabel;
        if (moreLabel) this.more.textContent = moreLabel;
      },
      showResults: (items, activeIndex, appended) => {
        if (appended) this.searchInput.focus();
        this.results.render(items, activeIndex, this.details.group.value);
      },
    });
    this.more.onclick = () => void this.search.loadMore();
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
    const dialog = el(
      "dialog",
      {
        cls: "prood-search-dialog",
        attrs: {
          closedby: "any",
          "aria-labelledby": "prood-search-dialog-title",
          "data-search-dialog": true,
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
              const chosen = this.results.selected;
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
      this.results.element,
      this.more,
    );

    this.element = dialog;
    this.focus = new SearchDialogFocus(dialog, this.searchInput, () => {
      this.search.cancel();
      this.ai.reset();
    });
    this.syncLabels();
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
    this.results.element.setAttribute("aria-label", t("aria.searchResults"));
    if (!this.element.open && this.results.empty) {
      this.statusEl.textContent = t("search.emptyPrompt");
    }
  }

  open(restoreOpener?: () => void, savedName?: string): void {
    this.more.hidden = true;
    this.details.setup();
    this.syncLabels();
    this.focus.open(restoreOpener);
    if (savedName) {
      const button = Array.from(this.details.element.querySelectorAll<HTMLButtonElement>("[data-search-saved]"))
        .find(node => node.textContent === savedName);
      if (button) { button.click(); return; }
    }
    void this.executeSearch();
  }

  close(): void {
    this.focus.close();
  }

  reset(): void {
    this.focus.forgetOpener();
    this.search.cancel();
    this.details.reset();
    this.searchInput.value = "";
    this.results.clear();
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
    this.ai.reset();
    this.search.schedule();
  }

  executeSearch(offset = 0): Promise<void> {
    return this.search.execute(offset);
  }

  private selectItem(item: WorkspaceSearchItemDto): void {
    this.close();
    // Result navigation records the source focus before the native close event.
    this.focus.restore();
    this.callbacks.onSelectItem(item);
  }
}
