import { sourceGroup } from "./source-filters.js";
import type { WorkspaceSearchItemDto } from "@prood/contracts";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { isImeComposing } from "./ime.js";
import type { SearchContext } from "./search-context.js";

interface ResultCallbacks {
  getContext(): SearchContext;
  select(item: WorkspaceSearchItemDto): void;
  close(): void;
}

export class SearchResults {
  readonly element = el("ul", {
    cls: "prood-search-results",
    attrs: { "data-search-results": true },
  });
  private items: readonly WorkspaceSearchItemDto[] = [];
  private activeIndex = -1;

  constructor(private readonly callbacks: ResultCallbacks) {}

  get empty(): boolean { return this.items.length === 0; }
  get selected(): WorkspaceSearchItemDto | undefined { return this.items[this.activeIndex]; }

  handleKeydown(event: KeyboardEvent): void {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      this.callbacks.close();
    } else if (event.key === "Enter" && this.selected) {
      event.preventDefault();
      this.callbacks.select(this.selected);
    } else if (!this.empty && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      const count = this.items.length;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = this.activeIndex < 0 ? (step > 0 ? 0 : count - 1)
        : (this.activeIndex + step + count) % count;
      this.moveTo(next);
    }
  }

  private moveTo(index: number): void {
    // Preserve each row's native details state and copy controls.
    const old = this.element.querySelectorAll(":scope > [data-search-result-id]")[this.activeIndex];
    old?.classList.remove("is-active");
    old?.querySelector("[data-search-select]")?.removeAttribute("aria-current");
    this.activeIndex = index;
    const row = this.element.querySelectorAll(":scope > [data-search-result-id]")[index];
    row?.classList.add("is-active");
    row?.querySelector("[data-search-select]")?.setAttribute("aria-current", "true");
    row?.scrollIntoView?.({ block: "nearest" });
  }

  clear(): void {
    this.items = [];
    this.activeIndex = -1;
    this.element.replaceChildren();
  }

  render(items: readonly WorkspaceSearchItemDto[], activeIndex: number, axis = ""): void {
    this.items = items;
    this.activeIndex = activeIndex;
    const { projects, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

    this.element.replaceChildren();
    const group = (item: WorkspaceSearchItemDto) => sourceGroup(item, axis, t("origin.human"));
    if (axis) {
      const selected = items[activeIndex];
      this.items = [...items].sort((a, b) => group(a).key.localeCompare(group(b).key));
      if (activeIndex > 0 && selected) this.activeIndex = activeIndex = this.items.indexOf(selected);
    }
    let last = "";
    this.items.forEach((entry, index) => {
      if (axis && last !== group(entry).key) {
        last = group(entry).key;
        this.element.append(el("li", {text: group(entry).label, attrs: {role: "presentation"}}));
      }
      const projectName = entry.projectId
        ? projectNameById.get(entry.projectId)
        : undefined;
      const idCode = el("code", {
        id: `search-id-${entry.id}`,
        cls: "prood-mono",
        text: entry.id,
      });

      this.element.appendChild(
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
              attrs: { "data-search-select": entry.id, "aria-current": index === activeIndex ? "true" : undefined },
              text: entry.title,
              on: { click: () => this.callbacks.select(entry) },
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
    this.element.querySelectorAll(":scope > [data-search-result-id]")[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }
}
