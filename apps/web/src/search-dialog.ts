import type {
  ProjectDto,
  TaskSearchItemDto,
  WorkspaceSearchEntityType,
  WorkspaceSearchItemDto,
  WorkspaceSearchMatchField,
} from "@prood/contracts";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import { searchTasks, searchWorkspace } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { isImeComposing } from "./ime.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";

export interface SearchPaletteCallbacks {
  getContext: () => {
    workspaceId: WorkspaceId | null;
    activeProjectId: ProjectId | null;
    projects: ProjectDto[];
    i18n: I18nInstance;
  };
  onSelectItem: (item: WorkspaceSearchItemDto) => void;
}

type SearchEntityFilter = "all" | WorkspaceSearchEntityType;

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
 * Cmd/Ctrl+K. Searches tasks and knowledge notes through
 * `/api/v1/workspaces/:workspaceId/search` while keeping results DOM isolated
 * from parent re-renders so focus stays in the search box.
 */
export class SearchPaletteController {
  readonly element: HTMLDialogElement;
  private titleEl: HTMLHeadingElement;
  private closeBtn: HTMLButtonElement;
  private searchInput: HTMLInputElement;
  private scopeLabel: HTMLSpanElement;
  private scopeCheckbox: HTMLInputElement;
  private filterBar: HTMLDivElement;
  private filterButtons = new Map<SearchEntityFilter, HTMLButtonElement>();
  private statusEl: HTMLParagraphElement;
  private resultsList: HTMLUListElement;
  private items: WorkspaceSearchItemDto[] = [];
  private activeIndex = -1;
  private searchSeq = 0;
  private filter: SearchEntityFilter = "all";
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: SearchPaletteCallbacks;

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

    this.scopeCheckbox = el("input", {
      type: "checkbox",
      attrs: { "data-search-scope-project": true },
      on: { change: () => void this.executeSearch() },
    });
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
            if (this.filter === choice.value) return;
            this.filter = choice.value;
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
            this.clearDebounce();
            this.searchSeq += 1;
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
        el("label", { cls: "prood-checkbox-row" }, this.scopeCheckbox, this.scopeLabel),
      ),
      this.statusEl,
      this.resultsList,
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
    const { activeProjectId, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    this.titleEl.textContent = t("search.title");
    this.closeBtn.textContent = t("action.close");
    this.searchInput.placeholder = t("search.placeholder");
    this.searchInput.setAttribute("aria-label", t("aria.searchTasks"));
    this.scopeLabel.textContent = t("search.scopeCurrentProject");
    this.scopeCheckbox.disabled = !activeProjectId;
    if (!activeProjectId) this.scopeCheckbox.checked = false;
    this.filterBar.setAttribute("aria-label", t("search.filterLabel"));
    for (const [value, button] of this.filterButtons.entries()) {
      const labelKey = button.dataset.labelKey ?? "";
      button.textContent = t(labelKey as MessageKey);
      const active = value === this.filter;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
    this.resultsList.setAttribute("aria-label", t("aria.searchResults"));
    if (!this.element.open && this.items.length === 0) {
      this.statusEl.textContent = t("search.emptyPrompt");
    }
  }

  open(): void {
    this.filter = "all";
    this.syncLabels();
    if (!this.element.open) {
      if (typeof this.element.showModal === "function") {
        this.element.showModal();
      } else {
        this.element.setAttribute("open", "");
      }
    }
    this.searchInput.focus();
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
    if (typeof this.element.close === "function") {
      this.element.close();
    } else {
      this.element.removeAttribute("open");
      this.element.returnValue = "";
    }
  }

  reset(): void {
    this.clearDebounce();
    this.searchSeq += 1;
    this.searchInput.value = "";
    this.scopeCheckbox.checked = false;
    this.filter = "all";
    this.items = [];
    this.activeIndex = -1;
    this.resultsList.innerHTML = "";
    this.statusEl.textContent = "";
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
    this.clearDebounce();
    this.searchSeq += 1;
    this.items = [];
    this.activeIndex = -1;
    this.renderResults();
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

  async executeSearch(): Promise<void> {
    this.clearDebounce();
    const seq = ++this.searchSeq;
    const { workspaceId, activeProjectId, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const query = this.searchInput.value.trim();
    this.items = [];
    this.activeIndex = -1;
    this.renderResults();
    if (!workspaceId || !query) {
      this.statusEl.textContent = t("search.emptyPrompt");
      return;
    }

    this.statusEl.textContent = t("search.loading");
    const types: WorkspaceSearchEntityType[] | undefined =
      this.filter === "all" ? undefined : [this.filter];
    const projectId =
      this.scopeCheckbox.checked && activeProjectId ? activeProjectId : undefined;

    const res = await searchWorkspace(workspaceId, {
      query,
      ...(types ? { types } : {}),
      ...(projectId ? { projectId } : {}),
      limit: 20,
    });
    const latestCtx = this.callbacks.getContext();
    if (
      seq !== this.searchSeq ||
      latestCtx.workspaceId !== workspaceId ||
      (projectId !== undefined && latestCtx.activeProjectId !== projectId)
    ) {
      return;
    }
    if (res.ok) {
      this.items = sortSearchItems(res.data.items);
      this.activeIndex = this.items.length > 0 ? 0 : -1;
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
      this.filter !== "note"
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
    this.statusEl.textContent = translateApiError(i18n, res.messageKey);
    this.renderResults();
  }

  private selectItem(item: WorkspaceSearchItemDto): void {
    this.close();
    this.callbacks.onSelectItem(item);
  }

  private renderResults(): void {
    const { projects, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

    this.resultsList.innerHTML = "";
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
              "data-entity-type": entry.entityType,
            },
          },
          el(
            "div",
            { cls: "prood-search-item-main" },
            el("span", {
              cls: "prood-badge",
              text: t(`search.match.${entry.matchField}`),
            }),
            el("span", {
              cls: "prood-count prood-search-entity",
              text: t(`search.entity.${entry.entityType}`),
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
            entry.snippet
              ? el("span", {
                  cls: "prood-count prood-search-snippet",
                  text: entry.snippet,
                })
              : null,
            projectName
              ? el("span", { cls: "prood-count", text: projectName })
              : null,
          ),
          el(
            "div",
            { cls: "prood-search-item-meta" },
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
  }
}
