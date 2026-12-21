import type { ProjectTabSettings, ProjectViewTabDto, SaveProjectTabsRequest } from "@prood/contracts";
import { PROJECT_TAB_KEYS, PROJECT_VIEW_KINDS, resolveProjectTabs, type ProjectViewKind, type ProjectViewTabId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";
import { attachTabControls, tabOverflow } from "./tab-controls.js";
import { viewKindSupportsFilters, type BuiltinProjectTabView } from "./project-view-data.js";
export * from "./project-view-data.js";

export const PROJECT_VIEW_TAB_ICONS = [
  "",
  "list",
  "board",
  "calendar",
  "timeline",
  "star",
  "flag",
  "bug",
  "rocket",
  "target",
  "folder",
  "filter",
  "clock",
] as const;

const VIEW_TAB_ICON_PATHS: Record<string, string> = {
  list: "M3 4h10M3 8h10M3 12h10",
  board: "M3 3h3v10H3zM7 3h3v7H7zM11 3h2v8h-2z",
  calendar: "M3 4h10v9H3zM5 2v2M11 2v2M3 7h10",
  timeline: "M2 5h6M6 8h7M4 11h6",
  star: "M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4L2.2 6.4l4-.6z",
  flag: "M4 2.5v11M4 3h7l-1.5 2.5L11 8H4",
  bug: "M5 6h6v5a3 3 0 0 1-6 0zM6.5 4h3M2.5 7h2.5M11 7h2.5M3 10.5h2M11 10.5h2",
  rocket: "M8 2.5c2.2 1.2 3.5 3.6 3.5 6.5l-3.5 2.5-3.5-2.5c0-2.9 1.3-5.3 3.5-6.5zM8 6.5v1",
  target: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5.8a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z",
  folder: "M2.5 4h4l1.2 1.5h5.8V12.5h-11z",
  filter: "M2.5 3.5h11l-4 4.8v4.2l-3-1.5V8.3z",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2.2 1.4",
};

function renderTabIconBadge(iconId: string | null | undefined): HTMLElement | null {
  if (!iconId) return null;
  if (Object.hasOwn(VIEW_TAB_ICON_PATHS, iconId)) {
    const pathD = VIEW_TAB_ICON_PATHS[iconId]!;
    const badge = el("span", {
      cls: "prood-view-tab-icon",
      attrs: {
        "data-view-tab-icon": iconId,
        "aria-hidden": "true",
      },
    });
    if (typeof document !== "undefined") {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("width", "14");
      svg.setAttribute("height", "14");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.5");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", pathD);
      svg.appendChild(path);
      badge.appendChild(svg);
    }
    return badge;
  }
  const svg = createNavIcon(iconId as NavIconName, 14);
  if (!svg) return null;
  const badge = el("span", {
    cls: "prood-view-tab-icon",
    attrs: {
      "data-view-tab-icon": iconId,
      "aria-hidden": "true",
    },
  });
  badge.appendChild(svg);
  return badge;
}

export interface ProjectViewTabsOptions {
  i18n: I18nInstance;
  tabs: ProjectViewTabDto[];
  settings?: ProjectTabSettings | undefined;
  onSaveLayout?: (change: Omit<SaveProjectTabsRequest, "expectedRevision">, focus?: string) => void;
  undo?: (() => void) | undefined;
  undoShared?: boolean;
  savingPersonal?: boolean;
  retryLoad?: (() => void) | undefined;
  notice?: string;
  activeView: BuiltinProjectTabView;
  activeCustomTabId: ProjectViewTabId | null;
  canManage: boolean;
  loading: boolean;
  error: string;
  formOpen: boolean;
  nameDraft: string;
  kindDraft: ProjectViewKind;
  iconDraft?: string;
  saveFilters: boolean;
  makeDefault: boolean;
  renamingTabId: ProjectViewTabId | null;
  renameDraft: string;
  renameIconDraft?: string;
  submitting: boolean;
  onSelectBuiltin: (kind: BuiltinProjectTabView) => void;
  onSelectTab: (tab: ProjectViewTabDto) => void;
  onToggleForm: () => void;
  onNameChange: (name: string) => void;
  onKindChange: (kind: ProjectViewKind) => void;
  onIconChange?: (icon: string) => void;
  onSaveFiltersChange: (checked: boolean) => void;
  onMakeDefaultChange: (checked: boolean) => void;
  onSubmit: () => void;
  onCancelForm: () => void;
  onStartRename: (tab: ProjectViewTabDto) => void;
  onRenameDraftChange: (name: string) => void;
  onRenameIconChange?: (icon: string) => void;
  onRenameSubmit: (tab: ProjectViewTabDto) => void;
  onCancelRename: () => void;
  onMove: (tab: ProjectViewTabDto, direction: -1 | 1) => void;
  onMakeDefault: (tab: ProjectViewTabDto) => void;
  onDelete: (tab: ProjectViewTabDto) => void;
}

function tabButton(
  label: string,
  active: boolean,
  attrs: Record<string, string | boolean>,
  onClick: () => void,
  iconId?: string | null,
): HTMLButtonElement {
  return el(
    "button",
    {
      type: "button",
      cls: active ? "prood-view-tab is-active" : "prood-view-tab",
      attrs: {
        role: "tab",
        "aria-selected": String(active),
        ...attrs,
      },
      on: { click: onClick },
    },
    renderTabIconBadge(iconId),
    el("span", { cls: "prood-tab-name", text: label }),
  );
}

export interface TabItemBounds {
  key: string;
  left: number;
  right: number;
}

/**
 * Computes which tab keys are partially or fully clipped outside the visible
 * horizontal bounds of the tab list container (allowing a 2px subpixel tolerance).
 */
export function computeOverflowTabs(
  listRect: { left: number; right: number },
  items: readonly TabItemBounds[],
): string[] {
  if (listRect.right <= listRect.left) return [];
  const clipped: string[] = [];
  for (const item of items) {
    if (item.left < listRect.left - 2 || item.right > listRect.right + 2) {
      clipped.push(item.key);
    }
  }
  return clipped;
}

function attachTabOverflowSync(
  scroller: HTMLElement,
  list: HTMLElement,
  controls: HTMLElement,
  prevBtn: HTMLButtonElement,
  nextBtn: HTMLButtonElement,
  setOverflow: (clippedKeys: readonly string[]) => void,
): void {
  if (typeof document === "undefined") return;
  let observer: ResizeObserver | null = null;
  let initializedActive = false;
  let wasConnected = scroller.isConnected;

  const update = () => {
    if (scroller.isConnected) {
      wasConnected = true;
    } else if (wasConnected) {
      observer?.disconnect();
      observer = null;
      return;
    } else {
      return;
    }
    const clientWidth = list.clientWidth;
    const scrollWidth = list.scrollWidth;
    if (clientWidth <= 0) return;

    const isRtl =
      typeof getComputedStyle === "function" &&
      getComputedStyle(list).direction === "rtl";
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const offset = isRtl ? Math.abs(list.scrollLeft) : list.scrollLeft;
    const hasLeading = offset > 2;
    const hasTrailing = offset < maxScroll - 2;
    const canScrollLeft = isRtl ? hasTrailing : hasLeading;
    const canScrollRight = isRtl ? hasLeading : hasTrailing;
    const hasAnyOverflow = canScrollLeft || canScrollRight;
    scroller.dataset.overflowLeft = String(canScrollLeft);
    scroller.dataset.overflowRight = String(canScrollRight);
    controls.hidden = !hasAnyOverflow;
    prevBtn.hidden = !hasAnyOverflow;
    nextBtn.hidden = !hasAnyOverflow;
    prevBtn.disabled = !canScrollLeft;
    nextBtn.disabled = !canScrollRight;

    const listRect = list.getBoundingClientRect();
    const items: TabItemBounds[] = [];
    for (const itemEl of list.querySelectorAll<HTMLElement>("[data-tab-key]")) {
      const key = itemEl.dataset.tabKey;
      if (!key) continue;
      const rect = itemEl.getBoundingClientRect();
      items.push({ key, left: rect.left, right: rect.right });
    }
    setOverflow(computeOverflowTabs({ left: listRect.left, right: listRect.right }, items));
  };

  const scrollStep = (dir: -1 | 1) => {
    const delta = dir * Math.max(120, Math.round(list.clientWidth * 0.7));
    if (typeof list.scrollBy === "function") {
      list.scrollBy({ left: delta, behavior: "smooth" });
    } else {
      list.scrollLeft += delta;
    }
  };
  prevBtn.addEventListener("click", () => scrollStep(-1));
  nextBtn.addEventListener("click", () => scrollStep(1));
  list.addEventListener("scroll", update, { passive: true });

  const scheduleInitial = () => {
    if (!scroller.isConnected) {
      if (wasConnected) {
        observer?.disconnect();
        observer = null;
      }
      return;
    }
    wasConnected = true;
    if (!initializedActive) {
      initializedActive = true;
      const activeBtn = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (activeBtn && list.clientWidth > 0 && list.scrollWidth > list.clientWidth + 2) {
        const listRect = list.getBoundingClientRect();
        const activeRect = activeBtn.getBoundingClientRect();
        if (activeRect.left < listRect.left - 2 || activeRect.right > listRect.right + 2) {
          activeBtn.scrollIntoView?.({ inline: "nearest", block: "nearest" });
        }
      }
    }
    update();
  };

  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => update());
    observer.observe(scroller);
    observer.observe(list);
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(scheduleInitial);
  } else {
    queueMicrotask(scheduleInitial);
  }
}

/**
 * Renders the project view tab bar. Loaded only after authentication so none
 * of this markup or copy enters the eager shell critical path.
 */
export function renderProjectViewTabs(
  opts: ProjectViewTabsOptions,
): HTMLElement {
  const { t } = opts.i18n;
  const bar = el("nav", {
    cls: "prood-view-tabs",
    attrs: {
      "data-project-view-tabs": true,
      ...(opts.activeCustomTabId
        ? { "data-active-custom-tab": opts.activeCustomTabId }
        : {}),
      "aria-label": t("viewTabs.label"),
    },
  });
  const list = el("div", {
    cls: "prood-view-tab-list",
    attrs: { role: "tablist" },
  });

  const layout = resolveProjectTabs(opts.tabs, opts.settings?.personal, opts.settings?.shared);
  const active = opts.activeCustomTabId ?? opts.activeView;
  const rows = layout.order.map(key => {
    const tab = opts.tabs.find(item => item.id === key);
    const kind = PROJECT_TAB_KEYS.find(k => k === key);
    if (!kind && !tab) throw new Error("Unknown project tab");
    const name = tab ? tab.name : t(`nav.${kind!}`);
    const select = () => tab ? opts.onSelectTab(tab) : opts.onSelectBuiltin(kind!);
    return { key, name, tab, kind, select };
  });
  for (const row of rows) {
    const { key, name, tab, kind, select } = row;
    const isActive = key === active;
    // A bookmarked hidden tab remains reachable until the user leaves it.
    if (layout.hidden.includes(key) && !isActive) continue;
    const wrapper = el("div", { cls: "prood-view-tab-item", attrs: { "data-tab-key": key } });
    const button = tabButton(name, isActive, tab ? {
      "data-custom-view-tab": key,
      ...(isActive ? { "data-active-custom-tab": key } : {}),
    } : {
      "data-builtin-view-tab": key, "data-nav-view": key,
      // The built-in route stays current while aria-selected identifies the exact saved tab.
      ...(opts.activeView === key ? { "aria-current": "page" } : {}),
    }, select, tab ? tab.icon : kind);
    button.title = name;
    wrapper.append(button);
    if (key === layout.defaultKey) wrapper.append(el("span", {
      cls: "prood-view-tab-default", text: t("viewTabs.defaultBadge"),
      attrs: { "data-view-tab-default-badge": true, "aria-label": t("viewTabs.defaultBadge") },
    }));
    attachTabControls(opts, layout, row, wrapper, button, list, bar);
    list.append(wrapper);

    if (tab && opts.renamingTabId === tab.id) {
      const renameSaveButton = el("button", {
        type: "submit",
        cls: "prood-btn-primary prood-btn-compact",
        disabled: opts.submitting || opts.renameDraft.trim() === "",
        text: t("viewTabs.renameSave"),
      });
      const renameInput = el("input", {
        type: "text",
        cls: "prood-input prood-view-tab-input",
        val: opts.renameDraft,
        placeholder: t("viewTabs.namePlaceholder"),
        attrs: {
          "data-rename-view-tab-input": tab.id,
          "aria-label": t("viewTabs.renameLabel"),
          maxlength: 80,
        },
        on: {
          input: () => {
            opts.onRenameDraftChange(renameInput.value);
            renameSaveButton.disabled =
              opts.submitting || renameInput.value.trim() === "";
          },
        },
      });
      const currentRenameIcon = opts.renameIconDraft ?? tab.icon ?? "";
      const renameIconSelect = opts.onRenameIconChange
        ? el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              attrs: {
                "data-rename-view-tab-icon": tab.id,
                "aria-label": t("viewTabs.iconLabel"),
              },
              on: {
                change: (event) =>
                  opts.onRenameIconChange?.(
                    (event.currentTarget as HTMLSelectElement).value,
                  ),
              },
            },
            ...PROJECT_VIEW_TAB_ICONS.map((iconId) =>
              el("option", {
                val: iconId,
                selected: currentRenameIcon === iconId,
                text: t(
                  iconId === ""
                    ? "viewTabs.icon.none"
                    : (`viewTabs.icon.${iconId}` as const),
                ),
              }),
            ),
            currentRenameIcon !== "" &&
              !PROJECT_VIEW_TAB_ICONS.includes(
                currentRenameIcon as (typeof PROJECT_VIEW_TAB_ICONS)[number],
              )
              ? el("option", {
                  val: currentRenameIcon,
                  selected: true,
                  text: currentRenameIcon,
                })
              : null,
          )
        : null;
      bar.appendChild(
        el(
          "form",
          {
            cls: "prood-view-tab-inline-form",
            attrs: { "data-rename-view-tab-form": tab.id },
            on: {
              submit: (event) => {
                event.preventDefault();
                opts.onRenameSubmit(tab);
              },
            },
          },
          renameInput,
          renameIconSelect,
          renameSaveButton,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("action.cancel"),
            on: { click: opts.onCancelRename },
          }),
        ),
      );
    }

  }

  const prevBtn = el("button", {
    type: "button",
    cls: "prood-tab-scroll-btn is-prev",
    attrs: {
      "data-tab-scroll": "prev",
      tabindex: "-1",
      "aria-label": t("viewTabs.scrollLeft"),
      title: t("viewTabs.scrollLeft"),
      hidden: true,
      disabled: true,
    },
    text: "‹",
  });
  const nextBtn = el("button", {
    type: "button",
    cls: "prood-tab-scroll-btn is-next",
    attrs: {
      "data-tab-scroll": "next",
      tabindex: "-1",
      "aria-label": t("viewTabs.scrollRight"),
      title: t("viewTabs.scrollRight"),
      hidden: true,
      disabled: true,
    },
    text: "›",
  });
  const fadeBox = el("div", { cls: "prood-view-tab-fade-box" }, list);
  const scrollControls = el(
    "div",
    { cls: "prood-tab-scroll-controls", attrs: { hidden: true } },
    prevBtn,
    nextBtn,
  );
  const scroller = el(
    "div",
    {
      cls: "prood-view-tab-scroller",
      attrs: { "data-overflow-left": "false", "data-overflow-right": "false" },
    },
    fadeBox,
    scrollControls,
  );
  bar.prepend(scroller);
  const more = tabOverflow(opts, layout, rows, bar);
  bar.append(more.trigger);
  attachTabOverflowSync(scroller, list, scrollControls, prevBtn, nextBtn, more.setOverflow);
  if (opts.notice) bar.append(el("span", {
    cls: "prood-tab-notice", attrs: { role: "status" }, text: opts.notice,
  }));

  if (opts.canManage) {
    const addButton = el("button", {
      type: "button",
      cls: "prood-tab-tool",
      attrs: {
        "data-add-view-tab": true,
        "aria-label": t(opts.formOpen ? "action.cancel" : "viewTabs.add"),
        title: t(opts.formOpen ? "action.cancel" : "viewTabs.add"),
        "aria-expanded": String(opts.formOpen),
        "aria-controls": "prood-view-tab-form",
      },
      text: opts.formOpen ? "×" : "+",
      on: { click: opts.onToggleForm },
    });
    bar.insertBefore(addButton, more.trigger);

    if (opts.formOpen) {
      const submitButton = el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.submitting || opts.nameDraft.trim() === "",
        attrs: { "data-view-tab-submit": true },
        text: t("viewTabs.create"),
      });
      const nameInput = el("input", {
        id: "prood-view-tab-name",
        type: "text",
        cls: "prood-input",
        val: opts.nameDraft,
        placeholder: t("viewTabs.namePlaceholder"),
        attrs: { "data-view-tab-name-input": true, maxlength: 80 },
        on: {
          input: () => {
            opts.onNameChange(nameInput.value);
            submitButton.disabled =
              opts.submitting || nameInput.value.trim() === "";
          },
        },
      });
      const initialSupportsFilters = viewKindSupportsFilters(opts.kindDraft);
      const saveFiltersCheck = el("input", {
        type: "checkbox",
        checked: initialSupportsFilters && opts.saveFilters,
        disabled: !initialSupportsFilters,
        attrs: { "data-view-tab-save-filters": true },
        on: {
          change: () => opts.onSaveFiltersChange(saveFiltersCheck.checked),
        },
      });
      const kindSelect = el("select", {
        id: "prood-view-tab-kind",
        cls: "prood-select",
        attrs: { "data-view-tab-kind-select": true },
        on: {
          change: () => {
            const nextKind = kindSelect.value as ProjectViewKind;
            opts.onKindChange(nextKind);
            const supports = viewKindSupportsFilters(nextKind);
            saveFiltersCheck.disabled = !supports;
            if (!supports && saveFiltersCheck.checked) {
              saveFiltersCheck.checked = false;
              opts.onSaveFiltersChange(false);
            }
          },
        },
      });
      for (const kind of PROJECT_VIEW_KINDS) {
        kindSelect.appendChild(
          el("option", {
            val: kind,
            selected: opts.kindDraft === kind,
            text: t(`nav.${kind}`),
          }),
        );
      }
      const defaultCheck = el("input", {
        type: "checkbox",
        checked: opts.makeDefault,
        attrs: { "data-view-tab-default": true },
        on: {
          change: () => opts.onMakeDefaultChange(defaultCheck.checked),
        },
      });
      const currentIconDraft = opts.iconDraft ?? "";
      const iconSelect = opts.onIconChange
        ? el(
            "select",
            {
              id: "prood-view-tab-icon",
              cls: "prood-select",
              attrs: { "data-view-tab-icon-select": true },
              on: {
                change: (event) =>
                  opts.onIconChange?.(
                    (event.currentTarget as HTMLSelectElement).value,
                  ),
              },
            },
            ...PROJECT_VIEW_TAB_ICONS.map((iconId) =>
              el("option", {
                val: iconId,
                selected: currentIconDraft === iconId,
                text: t(
                  iconId === ""
                    ? "viewTabs.icon.none"
                    : (`viewTabs.icon.${iconId}` as const),
                ),
              }),
            ),
          )
        : null;
      bar.appendChild(
        el(
          "form",
          {
            id: "prood-view-tab-form",
            cls: "prood-view-tab-form prood-view-tab-popover",
            attrs: { "data-view-tab-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                opts.onSubmit();
              },
            },
          },
          el(
            "label",
            { cls: "prood-field" },
            el("span", { cls: "prood-label", text: t("viewTabs.nameLabel") }),
            nameInput,
          ),
          el(
            "label",
            { cls: "prood-field" },
            el("span", { cls: "prood-label", text: t("viewTabs.kindLabel") }),
            kindSelect,
          ),
          iconSelect
            ? el(
                "label",
                { cls: "prood-field" },
                el("span", { cls: "prood-label", text: t("viewTabs.iconLabel") }),
                iconSelect,
              )
            : null,
          el(
            "label",
            { cls: "prood-checkbox-row" },
            saveFiltersCheck,
            el("span", { text: t("viewTabs.saveFilters") }),
          ),
          el(
            "label",
            { cls: "prood-checkbox-row" },
            defaultCheck,
            el("span", { text: t("viewTabs.setDefault") }),
          ),
          el(
            "div",
            { cls: "prood-actions" },
            submitButton,
            el("button", {
              type: "button",
              cls: "prood-btn-secondary",
              text: t("action.cancel"),
              on: { click: opts.onCancelForm },
            }),
          ),
        ),
      );
    }
  }

  if (opts.error) {
    bar.appendChild(
      el("p", {
        cls: "prood-view-tabs-error",
        attrs: { role: "alert", "data-view-tabs-error": true },
        text: opts.error,
      }),
    );
    if (opts.retryLoad) bar.append(el("button", {
      type: "button", cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-tab-retry": true }, text: t("viewTabs.retry"),
      disabled: opts.loading, on: { click: opts.retryLoad },
    }));
  } else if (opts.loading) {
    bar.appendChild(
      el("p", {
        cls: "prood-count",
        attrs: { role: "status", "data-view-tabs-loading": true },
        text: t("viewTabs.loading"),
      }),
    );
  }

  return bar;
}
