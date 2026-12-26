import type { SearchContext } from "./search-context.js";
import { SearchDetails, type SearchEntityFilter } from "./search-details.js";
import type {
  WorkspaceSearchItemDto,
} from "@prood/contracts";

import { SearchExecution } from "./search-execution.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { isImeComposing } from "./ime.js";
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
  private resultsList: HTMLUListElement;
  private items: WorkspaceSearchItemDto[] = [];
  private activeIndex = -1;
  private readonly search: SearchExecution;
  private callbacks: SearchPaletteCallbacks;

  private readonly details: SearchDetails;
  private more = el("button", { cls: "prood-btn-secondary", attrs: { "data-search-more": true, hidden: true } });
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
        this.items = items;
        this.activeIndex = activeIndex;
        if (appended) this.searchInput.focus();
        this.renderResults();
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
            this.search.cancel();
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
    void this.executeSearch();
  }

  close(): void {
    this.search.cancel();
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
    this.search.cancel();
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
    this.ai.reset();
    this.search.schedule();
  }

  executeSearch(offset = 0): Promise<void> {
    return this.search.execute(offset);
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
