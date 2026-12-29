import { singleSelect, statusChoices } from "../single-select.js";
import type {
  BulkTaskEditRequest,
  ProjectDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
} from "@prood/contracts";
import {
  MAX_BULK_TASK_IDS,
  PROJECT_VIEW_SUB_GROUP_BY_VALUES,
  type ProjectViewGroupBy,
  type ProjectViewSortBy,
  type ProjectViewSubGroupBy,
  type SectionId,
  type StatusId,
  type TaskPublicId,
} from "@prood/domain";
import { renderActiveFilterChips, renderFilterBar, renderQuickFilterPills } from "./filters.js";
import { createNavIcon } from "../nav-icons.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { isDialogEvent, isImeComposing } from "../ime.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  bulkEditProjectTasks,
  downloadCsvExport,
  generateCsvExport,
  importTasksCsv,
  loadProjectMembersCached,
  peekProjectMembersCached,
  startCsvExport,
} from "../task-api.js";
import {
  advanceMutationVersions,
  isListStateCurrent,
  makeSvgIcon,
  type ListViewLocalState,
  type RunListMutation,
  type TaskListViewOptions,
} from "./state.js";
import { bindColumnMove } from "./column-drag.js";

/** Renders the List toolbar (`groupBy`, `sortBy`, subtasks expand/collapse, Columns, CSV, `?`) and binds popover dismiss. */
export function buildListToolbar(params: {
  state: ListViewLocalState;
  project?: ProjectDto;
  canWrite?: boolean;
  layout: Required<Pick<ProjectViewLayoutDto, "groupBy" | "sortBy" | "sortDir" | "subtasksExpanded">> &
    ProjectViewLayoutDto;
  t: I18nInstance["t"];
  emitLayout: (patch: Partial<ProjectViewLayoutDto>) => void;
  rerenderContainer: (selector?: string) => void;
  opts: TaskListViewOptions;
  columns: ReturnType<typeof import("./custom-columns.js").listCustomColumns>;
  onSearch: () => void;
  showCreate: (open: boolean) => void;
  onRefresh?: () => void;
  onOpenShortcuts?: () => void;
}): HTMLElement {
  const { state, project, canWrite, layout, t, emitLayout, rerenderContainer, onRefresh } = params;
  const rerenderNow = () => (state.rerenderLatest ?? rerenderContainer)();

  const sourceColumns = (["appName", "recordLabel", "url"] as const).map(key => ({
    key, input: el("input", { type: "checkbox", attrs: { "data-csv-source": key } }),
  }));
  async function runCsvExport(): Promise<void> {
    if (!project || state.csvBusy) return;
    state.csvBusy = true;
    state.csvNotice = "";
    state.csvError = "";
    rerenderNow();

    const startRes = await startCsvExport(project.id);
    if (!isListStateCurrent(state)) return;
    if (!startRes.ok) {
      state.csvBusy = false;
      state.csvError = t(startRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    const { exportJob, downloadToken } = startRes.data;
    const genRes = await generateCsvExport(project.id, exportJob.id, downloadToken, sourceColumns.filter(c => c.input.checked).map(c => c.key));
    if (!isListStateCurrent(state)) return;
    if (!genRes.ok) {
      state.csvBusy = false;
      state.csvError = t(genRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    const dlRes = await downloadCsvExport(project.id, exportJob.id, downloadToken);
    if (!isListStateCurrent(state)) return;
    state.csvBusy = false;
    if (!dlRes.ok) {
      state.csvError = t(dlRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    if (typeof document !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(dlRes.data.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = dlRes.data.filename;
      link.className = "prood-sr-only-input";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    state.csvNotice = t("list.csv.exported", {
      count: genRes.data.exportJob.rowCount,
    });
    rerenderNow();
  }

  let importControl: Node | null = null;
  if (project && canWrite && project.archivedAt === null) {
    const fileInput = el("input", {
      type: "file",
      cls: "prood-sr-only-input",
      attrs: {
        accept: ".csv,text/csv",
        "aria-label": t("list.csv.import"),
        "data-list-csv-import-input": true,
      },
    });
    fileInput.addEventListener("change", () => {
      const selectedFile = fileInput.files?.[0];
      fileInput.value = "";
      if (!selectedFile || state.csvBusy) return;
      void (async () => {
        state.csvBusy = true;
        state.csvNotice = "";
        state.csvError = "";
        rerenderNow();
        const res = await importTasksCsv(project.id, selectedFile);
        if (!isListStateCurrent(state)) return;
        state.csvBusy = false;
        if (!res.ok) {
          const detailErrors = Array.isArray(res.details?.errors)
            ? (res.details.errors as Array<{ row?: number; field?: string; message?: string }>)
            : [];
          const firstDetail = detailErrors[0];
          const reason = firstDetail?.message
            ? t("list.csv.rowError", {
                row: firstDetail.row ?? 1,
                field: firstDetail.field ?? "csv",
                message: firstDetail.message,
              })
            : t(res.messageKey as MessageKey);
          state.csvError = t("list.csv.importError", { message: reason });
          rerenderNow();
          return;
        }
        state.csvNotice = t("list.csv.imported", {
          count: res.data.importedCount,
        });
        rerenderNow();
        onRefresh?.();
      })();
    });
    importControl = el(
      "span",
      { cls: "prood-toolbar-item" },
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: state.csvBusy,
        attrs: { "data-list-csv-import": true },
        text: state.csvBusy ? t("list.csv.importing") : t("list.csv.import"),
        on: { click: () => fileInput.click() },
      }),
      fileInput,
    );
  }

  const activeSubGroupBy: ProjectViewSubGroupBy = layout.subGroupBy ?? "none";
  const activeShowEmptyGroups = layout.showEmptyGroups !== false;

  const groupSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-group-by": true,
        "aria-label": t("list.groupByLabel"),
      },
      on: {
        change: () => {
          const nextGroup = groupSelect.value as ProjectViewGroupBy;
          const resetSub =
            nextGroup === "none" || nextGroup === activeSubGroupBy;
          emitLayout({
            groupBy: nextGroup,
            ...(resetSub ? { subGroupBy: "none" } : {}),
          });
        },
      },
    },
    ...(["section", "status", "assignee", "due", "sourceApp", "sourceType", "sourcePurpose", "none"] as ProjectViewGroupBy[]).map(
      (axis) =>
        el("option", {
          val: axis,
          selected: layout.groupBy === axis,
          text: t(`list.groupBy.${axis}`),
        }),
    ),
  );

  const subGroupSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      disabled: layout.groupBy === "none",
      attrs: {
        "data-list-subgroup-by": true,
        "aria-label": t("list.subGroupByLabel"),
      },
      on: {
        change: () =>
          emitLayout({
            subGroupBy: subGroupSelect.value as ProjectViewSubGroupBy,
          }),
      },
    },
    ...PROJECT_VIEW_SUB_GROUP_BY_VALUES.filter(axis => axis !== "custom_field").map((axis) =>
      el("option", {
        val: axis,
        disabled: axis !== "none" && axis === layout.groupBy,
        selected: activeSubGroupBy === axis,
        text: t(`list.subGroupBy.${axis}`),
      }),
    ),
  );

  const showEmptyGroupsCheckbox = el("input", {
    type: "checkbox",
    checked: activeShowEmptyGroups,
    attrs: { "data-list-show-empty-groups": true },
    on: {
      change: () =>
        emitLayout({ showEmptyGroups: showEmptyGroupsCheckbox.checked }),
    },
  });

  const { columns } = params;
  const direction = columns.sortDir ?? layout.sortDir;
  const sortSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-sort-by": true,
        "aria-label": t("list.sortByLabel"),
      },
      on: {
        change: () => {
          const field = columns.shown.find(c => c.field.id === sortSelect.value)?.field;
          if (field) columns.sort(field);
          else {
            state.fieldSort = undefined;
            emitLayout({ sortBy: sortSelect.value as ProjectViewSortBy });
          }
        },
      },
    },
    ...(
      [
        "manual",
        "due",
        "start",
        "assignee",
        "status",
        "progress",
        "title",
        "createdAt",
        "updatedAt",
        "completedAt",
      ] as ProjectViewSortBy[]
    ).map((field) =>
      el("option", {
        val: field,
        selected: !columns.sortField && layout.sortBy === field,
        text: t(`list.sortBy.${field}`),
      }),
    ),
  );

  for (const { field } of columns.shown) {
    sortSelect.append(el("option", { val: field.id, text: field.name, selected: columns.sortField === field }));
  }
  const toggleColumnsMenu = el("div", {
    cls: "prood-columns-popover",
    attrs: { "data-list-columns-menu": true, hidden: true },
  });
  toggleColumnsMenu.appendChild(
    el("p", {
      cls: "prood-column-config-heading",
      text: t("list.columnsOrderHeading"),
    }),
  );
  const prefs = columns.prefs;
  toggleColumnsMenu.append(el("small", { cls: "prood-muted", text: t("cf.private") }));
  const choices = el("div", { cls: "prood-column-list" });
  choices.inert = prefs.unavailable;
  prefs.all.forEach((col, index) => {
    const { id, name, field } = col;
    const fixed = id === "title";
    const check = el("input", { type: "checkbox", checked: col.visible, disabled: fixed,
      attrs: { "data-column-toggle": id, "data-list-column-toggle": !field ? id : undefined,
        "data-cf-toggle": field?.id, "aria-label": name },
      on: { change: () => {
        if (field && !col.visible) close();
        prefs.toggle(col, !field || col.visible);
      } },
    });
    const grip = el("button", { cls: "prood-icon-btn", text: fixed ? "" : "⠿", disabled: fixed,
      attrs: { "data-column-grab": id, "aria-label": t("list.columnDrag", { name }) } });
    bindColumnMove(grip, col, prefs, true);
    const width = el("input", { cls: "prood-input", type: "number", disabled: !col.visible,
      val: fixed && prefs.autoTitle ? "" : String(col.width), placeholder: fixed ? t("list.columnAuto") : "",
      attrs: { min: col.min, max: col.max, "data-column-width": id, "aria-label": t("cf.width") + " · " + name } });
    width.onchange = () => {
      if (width.validity.badInput) { width.value = String(col.width); return; }
      prefs.resize(col, width.value ? width.valueAsNumber : undefined, true);
    };
    width.onkeydown = e => {
      if (e.key === "Enter") { e.preventDefault(); width.blur(); }
    };
    function shift(delta: number) {
      const target = prefs.all[index + delta];
      if (target && target.id !== "title") prefs.move(col, target, delta > 0, true);
    }
    grip.onkeydown = e => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      e.preventDefault(); shift(e.key === "ArrowUp" ? -1 : 1);
    };
    function arrow(up: boolean) {
      const label = t(up ? "list.columnMoveUp" : "list.columnMoveDown");
      return el("button", { cls: "prood-icon-btn", text: up ? "↑" : "↓",
        disabled: fixed || (up ? index <= 1 : index === prefs.all.length - 1),
        attrs: { [up ? "data-list-column-move-up" : "data-list-column-move-down"]: id,
          "aria-label": label + " · " + name, title: label },
        on: { click: () => shift(up ? -1 : 1) } });
    }
    choices.append(el("div", { cls: "prood-column-config-row", attrs: { "data-list-column-row": id } },
      grip, el("label", { cls: "prood-checkbox-row" }, check, el("span", { text: name, attrs: { title: name } })),
      width, el("span", { cls: "prood-column-order-btns" }, arrow(true), arrow(false))));
  });
  toggleColumnsMenu.append(choices);
  if (prefs.local && !prefs.unavailable) toggleColumnsMenu.append(el("button", { cls: "prood-popover-item", text: t("cf.reset"),
    attrs: { "data-column-reset-all": true }, on: { click: () => prefs.apply(null, "[data-list-columns-toggle]") } }));
  if (params.opts.canShareFields) toggleColumnsMenu.append(el("button", { cls: "prood-popover-item", text: t("cf.share"),
    attrs: { "data-column-share": true }, on: { click: () => prefs.share() } }));
  if (columns.available) toggleColumnsMenu.append(el("button", {
    cls: "prood-popover-item", text: t("cf.columns"), attrs: { "data-cf-manage-columns": true },
    on: { click: () => { close(true); columns.open(); } },
  }));
  const options = toggleColumnsMenu;
  options.append(el("details", {}, el("summary", {text: "CSV · " + t("origin.filter")}),
    ...sourceColumns.map(({key, input}) => el("label", {cls: "prood-popover-item"}, input,
      t(key === "appName" ? "origin.app" : key === "recordLabel" ? "origin.label" : "origin.url")))));
  options.append(
    el("button", {
      cls: "prood-popover-item",
      attrs: { "data-list-subtasks-toggle": true, "aria-pressed": String(layout.subtasksExpanded) },
      text: layout.subtasksExpanded ? t("list.subtasksCollapse") : t("list.subtasksExpand"),
      on: { click: () => {
        state.collapsedParents.clear();
        state.expandedParents.clear();
        emitLayout({ subtasksExpanded: !layout.subtasksExpanded });
      } },
    }),
    el("button", {
      cls: "prood-popover-item", disabled: state.csvBusy,
      attrs: { "data-list-csv-export": true },
      text: state.csvBusy ? t("list.csv.exporting") : t("list.csv.export"),
      on: { click: () => void runCsvExport() },
    }),
  );
  if (importControl) options.append(importControl);
  if (params.onOpenShortcuts) options.append(el("button", {
    cls: "prood-popover-item", text: t("shortcuts.open"),
    attrs: { "data-open-shortcuts": true },
    on: { click: () => { close(); params.onOpenShortcuts?.(); } },
  }));

  const group = el("div", {},
    el("label", { cls: "prood-toolbar-item" }, t("list.groupByLabel"), groupSelect),
    el("label", { cls: "prood-toolbar-item" }, t("list.subGroupByLabel"), subGroupSelect),
    el("label", { cls: "prood-checkbox-row" }, showEmptyGroupsCheckbox, t("list.showEmptyGroups")),
  );
  const sort = el("div", {}, el("div", { cls: "prood-toolbar-item" },
    sortSelect, el("button", {
      cls: "prood-btn-secondary prood-btn-compact", disabled: !columns.sortField && layout.sortBy === "manual",
      attrs: { "data-list-sort-dir": direction, "aria-label": t("list.sortDirToggle") },
      text: direction === "asc" ? "↑" : "↓",
      on: { click: () => {
        const next = direction === "asc" ? "desc" : "asc";
        if (columns.sortField) columns.sort(columns.sortField, next);
        else emitLayout({ sortDir: next });
      } },
    }),
  ));
  const { opts } = params;
  const filters = el("div", {});
  const quickOptions = {
    ...opts,
    onFiltersChange: (next: NonNullable<TaskListViewOptions["filters"]>) => {
      state.filterDraft.clear();
      opts.onFiltersChange?.(next);
    },
  };
  const chips = renderActiveFilterChips(quickOptions);
  const count = chips?.childElementCount ?? 0;
  function fillFilters() {
    const bar = renderFilterBar({
      ...opts,
      onFiltersChange: next => {
        close(true);
        opts.onFiltersChange?.(next);
      },
      onResetFilters: () => {
        state.filterDraft.clear();
        opts.onResetFilters?.();
      },
    }, "submit", state.filterDraft);
    if (!count) bar.querySelector("[data-task-filter-reset]")?.remove();
    filters.replaceChildren(renderQuickFilterPills(quickOptions), ...(chips ? [chips] : []), bar);
  }

  const toolbar = el("div", { cls: "prood-list-toolbar", attrs: { "data-list-toolbar": true } });
  type Panel = NonNullable<ListViewLocalState["toolbarPanel"]>;
  const panels = new Map<Panel, { button: HTMLButtonElement; body: HTMLElement }>();
  state.toolbarCleanup?.();
  state.toolbarCleanup = null;
  function close(refocus = false) {
    const current = state.toolbarPanel && panels.get(state.toolbarPanel);
    state.toolbarPanel = null;
    state.filterDraft.clear();
    state.toolbarCleanup?.();
    state.toolbarCleanup = null;
    if (!current) return;
    current.body.hidden = true;
    current.button.setAttribute("aria-expanded", "false");
    if (refocus) current.button.focus();
  }
  function open(name: Panel, restoring = false) {
    if (!restoring) close();
    const panel = panels.get(name);
    if (!panel) return;
    if (name === "filter") fillFilters();
    state.toolbarPanel = name;
    panel.body.hidden = false;
    panel.button.setAttribute("aria-expanded", "true");
    const outside = (e: Event) => {
      if ((e.target as Element)?.closest?.("dialog[open], [role=dialog]")) return;
      if (!toolbar.isConnected || !panel.body.contains(e.target as Node) && !panel.button.contains(e.target as Node)) close();
    };
    const escape = (e: KeyboardEvent) => {
      if (!toolbar.isConnected) return close();
      if (e.key !== "Escape" || isImeComposing(e) || isDialogEvent(e, panel.body)) return;
      e.preventDefault();
      e.stopPropagation();
      const choices = panel.body.querySelector<HTMLElement>("[data-filter-choices]:not([hidden])");
      if (choices) {
        const trigger = panel.body.querySelector<HTMLButtonElement>("[data-filter-add]")!;
        trigger.click();
        trigger.focus();
        return;
      }
      close(true);
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    state.toolbarCleanup = () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }
  function tool(name: Panel, label: string, path: string, body: HTMLElement) {
    const button = el("button", {
      cls: "prood-list-tool",
      attrs: {
        "data-list-tool": name, "aria-label": label, title: label, "aria-expanded": "false",
        "data-list-columns-toggle": name === "options",
      },
      on: { click: () => state.toolbarPanel === name ? close() : open(name) },
    }, makeSvgIcon(path), name === "add" ? null : el("span", { text: label }));
    body.classList.add("prood-list-popover");
    body.dataset.listPanel = name;
    body.hidden = true;
    panels.set(name, { button, body });
    return el("div", { cls: name === "options" ? "prood-columns-popover-wrap" : "prood-tool-wrap" }, button, body);
  }
  if (canWrite) {
    const menu = el("div", {},
      el("button", { cls: "prood-popover-item", text: t("list.tools.details"), on: { click: () => params.showCreate(true) } }),
      opts.sectionsLoadError ? null : el("button", {
        cls: "prood-popover-item", text: t("sections.add"), on: { click: () => {
          close();
          state.addSectionOpen = true;
          params.rerenderContainer("[data-add-section-input]");
        } },
      }),
    );
    toolbar.append(el("div", { cls: "prood-list-add" },
      el("button", {
        cls: "prood-list-tool", attrs: { "aria-label": t("list.tools.add"), "data-list-add": true, "aria-expanded": String(state.createOpen) },
        on: { click: () => params.showCreate(!state.createOpen) },
      }, makeSvgIcon("M8 3v10M3 8h10"), el("span", { text: t("list.tools.add") })),
      tool("add", t("list.tools.more"), "M4 6l4 4 4-4", menu),
    ));
  }
  const filter = tool("filter", t("list.tools.filters"), "M2 4h12M4 8h8M6 12h4", filters);
  if (count) filter.querySelector("button")!.append(el("b", { text: String(count) }));
  const right = el("div", { cls: "prood-list-toolbar-right" },
    filter,
    tool("sort", columns.sortField ? columns.sortField.name + (direction === "asc" ? " ↑" : " ↓") :
      layout.sortBy === "manual" ? t("list.tools.sort") : t(`list.sortBy.${layout.sortBy}`) + (direction === "asc" ? " ↑" : " ↓"),
      "M5 14V2L2 5M11 2v12l3-3", sort),
    tool("group", t("list.tools.group"), "M2 3h12v4H2zM2 10h12v3H2z", group),
    tool("options", t("list.tools.options"), "M2 5h3m3 0h6M2 11h6m3 0h3M5 3h3v4H5zM8 9h3v4H8z", options),
  );
  const label = t("list.tools.search");
  const searchButton = el("button", {
    cls: "prood-list-tool", attrs: { "data-list-search-toggle": true },
    on: { click: toggleSearch },
  });
  right.append(searchButton);
  let searchInput: HTMLInputElement | null = null;
  function toggleSearch() {
    state.searchOpen = !state.searchOpen;
    state.searchText = "";
    renderSearch();
    params.onSearch();
    (searchInput ?? searchButton).focus({ preventScroll: true });
  }
  function renderSearch() {
    const title = state.searchOpen ? t("action.close") : label;
    searchButton.title = title;
    searchButton.setAttribute("aria-label", title);
    searchButton.setAttribute("aria-expanded", String(state.searchOpen));
    const icon = state.searchOpen ? makeSvgIcon("M4 4l8 8M4 12l8-8") : createNavIcon("search");
    searchButton.replaceChildren(icon ?? "");
    if (!state.searchOpen) {
      searchInput?.remove();
      searchInput = null;
      return;
    }
    const input = el("input", {
      cls: "prood-input", type: "search", placeholder: label, val: state.searchText,
      attrs: { "data-list-search": true, "aria-label": label, title: t("list.tools.searchHint") },
    });
    input.addEventListener("input", () => {
      state.searchText = input.value;
      params.onSearch();
    });
    input.addEventListener("keydown", e => {
      if (e.key === "Escape" && !isImeComposing(e)) {
        e.preventDefault();
        e.stopPropagation();
        toggleSearch();
      }
    });
    searchInput = input;
    right.insertBefore(input, searchButton);
  }
  renderSearch();
  if (params.onOpenShortcuts) {
    right.append(el("button", {
      type: "button",
      cls: "prood-list-tool prood-shortcuts-btn",
      attrs: {
        "data-shortcuts-trigger": true,
        "aria-label": t("shortcuts.open"),
        title: t("shortcuts.open"),
      },
      text: "?",
      on: { click: () => params.onOpenShortcuts?.() },
    }));
  }
  toolbar.append(right);
  if (state.toolbarPanel) open(state.toolbarPanel, true);
  return toolbar;
}

/** Builds the floating multi-select bulk actions bar for List View. */
export function buildBulkActionBar(params: {
  project: ProjectDto;
  tasks: readonly TaskDto[];
  sections: readonly ProjectSectionDto[];
  sectionsBlocked: boolean;
  state: ListViewLocalState;
  t: I18nInstance["t"];
  visibleTaskIds: TaskPublicId[];
  selectAll: () => void;
  clearSelection: () => void;
  opts: Pick<TaskListViewOptions, "onRefresh" | "feedback" | "unsectioned" | "manageStatuses">;
  runMutation: RunListMutation;
  rerenderContainer: (selector?: string) => void;
}): HTMLElement {
  const {
    project,
    tasks,
    sections,
    sectionsBlocked,
    state,
    t,
    opts,
    runMutation,
    rerenderContainer,
  } = params;

  const filterTopLevelDeleteTargets = (
    selectedIds: readonly TaskPublicId[],
  ): TaskPublicId[] => {
    const taskById = new Map(tasks.map((item) => [item.id, item]));
    const selectedSet = new Set(selectedIds);
    return selectedIds.filter((id) => {
      let cur = taskById.get(id);
      const seen = new Set<TaskPublicId>();
      while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (selectedSet.has(cur.parentTaskId)) return false;
        cur = taskById.get(cur.parentTaskId);
      }
      return true;
    });
  };

  const needsBatches = state.selectedTaskIds.size > MAX_BULK_TASK_IDS;
  const allowBatches = el("button", {
    cls: "prood-btn-secondary prood-btn-compact", text: t("list.tools.allowBatches"),
    attrs: { "data-allow-batches": true },
    on: { click: () => {
      actions.disabled = false;
      extraActions.disabled = false;
      warning.remove();
    } },
  });
  const warning = el("div", { cls: "prood-bulk-warning" }, t("list.tools.batch", { limit: MAX_BULK_TASK_IDS }), allowBatches);
  const runBulkAction = (
    actionName: BulkTaskEditRequest["action"],
    buildBody: (chunkIds: TaskPublicId[]) => BulkTaskEditRequest,
  ): void => {
    if (actions.disabled) return;
    const selectedSnapshot = params.visibleTaskIds.filter(id => state.selectedTaskIds.has(id));
    const targetIds =
      actionName === "delete"
        ? filterTopLevelDeleteTargets(selectedSnapshot)
        : selectedSnapshot;
    if (targetIds.length === 0) return;
    const versions = new Map(tasks.map(task => [task.id, task.version]));
    if (targetIds.some(id => !versions.has(id))) return;
    closeMore();
    if (actionName === "delete") {
      state.bulkConfirmDelete = false;
    }
    void runMutation(async () => {
      let remaining = [...targetIds];
      let lastRes: Awaited<ReturnType<typeof bulkEditProjectTasks>> | null =
        null;
      let anySucceeded = false;
      while (remaining.length > 0) {
        if (!isListStateCurrent(state)) {
          return { ok: false };
        }
        const chunk = remaining.splice(0, MAX_BULK_TASK_IDS);
        const res = await bulkEditProjectTasks(project.id, {
          ...buildBody(chunk),
          expectedVersions: Object.fromEntries(chunk.map(id => [id, versions.get(id)!])),
        });
        if (!isListStateCurrent(state)) {
          return { ok: false };
        }
        lastRes = res;
        if (!res.ok) {
          if (actionName === "complete" || actionName === "reopen") {
            opts.feedback?.batch(targetIds.length - remaining.length - chunk.length, remaining.length + chunk.length);
          }
          for (const id of [...chunk, ...remaining]) {
            state.selectedTaskIds.add(id);
          }
          if (anySucceeded) {
            opts.onRefresh?.();
          }
          return res;
        }
        anySucceeded = true;
        advanceMutationVersions(state, res.data);
        const removed = new Set<TaskPublicId>([
          ...chunk,
          ...(res.data.deletedTaskIds ?? []),
          ...(res.data.deletedDescendantIds ?? []),
        ]);
        for (const id of removed) {
          state.selectedTaskIds.delete(id);
        }
        if (actionName === "delete") {
          remaining = remaining.filter((id) => !removed.has(id));
        }
      }
      if (!isListStateCurrent(state)) {
        return { ok: false };
      }
      if (actionName === "delete") {
        for (const id of selectedSnapshot) {
          state.selectedTaskIds.delete(id);
        }
      }
      if (actionName === "complete" || actionName === "reopen") opts.feedback?.batch(targetIds.length, 0);
      state.bulkConfirmDelete = false;
      return (
        lastRes ?? {
          ok: true,
          data: { contractVersion: 1, tasks: [], deletedTaskIds: [] },
        }
      );
    });
  };

  const bulkSectionSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      disabled: sectionsBlocked,
      attrs: { "data-bulk-section": true, "aria-label": t("bulk.setSection") },
      on: {
        change: () => {
          const val = bulkSectionSelect.value;
          if (val === "__prompt__") return;
          const targetSectionId = val === "none" ? null : (val as SectionId);
          runBulkAction("setSection", (chunkIds) => ({
            action: "setSection",
            taskIds: chunkIds,
            sectionId: targetSectionId,
          }));
        },
      },
    },
    el("option", { val: "__prompt__", text: t("bulk.setSection") }),
    el("option", { val: "none", text: opts.unsectioned?.name || t("sections.noSection") }),
    ...sections.map((s) => el("option", { val: s.id, text: s.name })),
  );

  const bulkStatusSelect = singleSelect(statusChoices(project.statuses), null, {
    cls: "prood-select prood-select-compact", unset: t("taskPane.statusNone"), emptyValue: "none",
    addStatus: opts.manageStatuses && { label: t("cf.addOption"), open: () => opts.manageStatuses!("add") },
    attrs: { "data-bulk-status": true, "aria-label": t("bulk.setStatus") },
  });
  bulkStatusSelect.prepend(el("option", { val: "__prompt__", text: t("bulk.setStatus") }));
  bulkStatusSelect.value = "__prompt__";
  bulkStatusSelect.onchange = () => {
    const val = bulkStatusSelect.value;
    if (val === "__prompt__") return;
    const statusId = val === "none" ? null : (val as StatusId);
    runBulkAction("setStatus", (chunkIds) => ({ action: "setStatus", taskIds: chunkIds, statusId }));
  };

  let displayedMembers = peekProjectMembersCached(project.id)?.members;
  const bulkAssigneeSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-bulk-assignee": true,
        "aria-label": t("bulk.setAssignee"),
      },
      on: {
        change: () => {
          const val = bulkAssigneeSelect.value;
          if (val === "__prompt__") return;
          const targetAssignee = val === "unassigned" ? null : val;
          runBulkAction("setAssignee", (chunkIds) => ({
            action: "setAssignee",
            taskIds: chunkIds,
            assigneeId: targetAssignee as TaskDto["assigneeId"],
          }));
        },
      },
    },
    el("option", { val: "__prompt__", text: t("bulk.setAssignee") }),
    el("option", { val: "unassigned", text: t("taskPane.unassigned") }),
    ...(displayedMembers ?? []).map((m) =>
      el("option", { val: m.userId, text: m.displayName }),
    ),
  );
  // Do not fetch members just because a row was selected. Warm the native
  // picker on approach and support keyboard focus and touch activation.
  let loadingMembers = false;
  function prepareAssignees() {
    const cached = peekProjectMembersCached(project.id);
    if (loadingMembers || (cached?.fresh && cached.members === displayedMembers)) return;
    loadingMembers = true;
    void loadProjectMembersCached(project.id).then((members) => {
      loadingMembers = false;
      if (!isListStateCurrent(state) || !bulkAssigneeSelect.isConnected) return;
      displayedMembers = members;
      const prevVal = bulkAssigneeSelect.value;
      bulkAssigneeSelect.replaceChildren(
        el("option", { val: "__prompt__", text: t("bulk.setAssignee") }),
        el("option", { val: "unassigned", text: t("taskPane.unassigned") }),
        ...members.map((m) =>
          el("option", { val: m.userId, text: m.displayName }),
        ),
      );
      bulkAssigneeSelect.value = prevVal;
    });
  }

  bulkAssigneeSelect.addEventListener("pointerenter", prepareAssignees);
  bulkAssigneeSelect.addEventListener("focus", prepareAssignees);
  bulkAssigneeSelect.addEventListener("pointerdown", prepareAssignees);

  // A labelled native select retains its keyboard and touch picker without showing
  // the width of the longest section or member name in the floating bar.
  function picker(select: HTMLSelectElement, label: string, path: string) {
    return el("label", { cls: "prood-bulk-tool", attrs: { title: select.getAttribute("aria-label") } },
      makeSvgIcon(path), el("span", { text: label }), makeSvgIcon("M4 6l4 4 4-4"), select);
  }
  const pendingApproval = tasks.some(task => task.approvalStatus === "pending" && state.selectedTaskIds.has(task.id));
  const complete = el("button", {
    cls: "prood-bulk-tool", disabled: pendingApproval,
    attrs: { "data-bulk-complete": true, "aria-label": t("bulk.complete"), title: t(pendingApproval ? "complete.approval" : "bulk.complete") },
    on: { click: () => runBulkAction("complete", taskIds => ({ action: "complete", taskIds })) },
  }, makeSvgIcon("M3 8l3 3 7-7"), el("span", { text: t("filter.completionCompleted") }));
  const actions = el("fieldset", { cls: "prood-bulk-actions", disabled: needsBatches },
    complete,
    el("button", { cls: "prood-bulk-tool", attrs: { "data-bulk-schedule": true, title: t("bulk.schedule"),
      "aria-label": t("bulk.schedule") }, on: { click: () => {
        const selected = tasks.filter(task => state.selectedTaskIds.has(task.id));
        void import("./schedule-preview.js").then(mod => {
          if (isListStateCurrent(state)) mod.schedulePreview(project.id, selected, state, t, runMutation, opts.onRefresh);
        });
      } } }, makeSvgIcon("M2 4h12v10H2zM5 2v4M11 2v4M2 8h12"), el("span", {text:t("bulk.schedule")})),
    picker(bulkSectionSelect, t("filter.section"), "M2 4h12M2 8h12M2 12h12"),
    picker(bulkAssigneeSelect, t("filter.assignee"), "M11 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0M2 14c0-6 12-6 12 0"),
  );

  const deleteButton = el("button", {
    cls: "prood-popover-item is-danger", attrs: { "data-bulk-delete": true },
    text: t("bulk.delete"),
    on: { click: () => {
      if (!state.bulkConfirmDelete) {
        state.bulkConfirmDelete = true;
        deleteButton.textContent = t("bulk.confirmDelete");
        return;
      }
      runBulkAction("delete", taskIds => ({ action: "delete", taskIds }));
    } },
  });
  state.bulkConfirmDelete = false;
  const extraActions = el("fieldset", { cls: "prood-bulk-actions", disabled: needsBatches },
    el("button", {
      cls: "prood-popover-item", text: t("bulk.reopen"), disabled: pendingApproval,
      attrs: { "data-bulk-reopen": true, title: pendingApproval ? t("complete.approval") : null },
      on: { click: () => runBulkAction("reopen", taskIds => ({ action: "reopen", taskIds })) },
    }),
    project.statuses.length > 0 && bulkStatusSelect,
    deleteButton,
  );
  const selectAll = el("button", {
    cls: "prood-popover-item", text: t("bulk.selectAll"), attrs: { "data-bulk-select-all": true },
    on: { click: params.selectAll },
  });
  const menu = el("div", {
    cls: "prood-bulk-menu",
    attrs: { hidden: true, "data-bulk-menu": true, role: "group", "aria-label": t("bulk.more") },
  }, selectAll, extraActions);
  function closeMore() {
    menu.hidden = true;
    more.setAttribute("aria-expanded", "false");
    state.bulkConfirmDelete = false;
    deleteButton.textContent = t("bulk.delete");
  }
  const more = el("button", {
    cls: "prood-bulk-tool", text: "⋯",
    attrs: { "data-bulk-more": true, "aria-label": t("bulk.more"), title: t("bulk.more"), "aria-expanded": "false" },
    on: { click: () => {
      if (!menu.hidden) return closeMore();
      menu.hidden = false;
      more.setAttribute("aria-expanded", "true");
      selectAll.focus({ preventScroll: true });
    } },
  });
  const disclosure = el("div", { cls: "prood-bulk-more" }, more, menu);
  disclosure.addEventListener("focusout", event => {
    if (!disclosure.contains(event.relatedTarget as Node | null)) closeMore();
  });
  disclosure.addEventListener("keydown", event => {
    if (event.key !== "Escape" || menu.hidden || isImeComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    closeMore();
    more.focus({ preventScroll: true });
  });
  const root = el("div", {
    cls: "prood-bulk-bar",
    attrs: { role: "group", "aria-label": t("bulk.selectedCount", { count: state.selectedTaskIds.size }), "data-bulk-bar": true },
  },
    needsBatches ? warning : null,
    el("span", {
      cls: "prood-bulk-count",
      attrs: { "data-bulk-count": String(state.selectedTaskIds.size) },
      text: t("bulk.selectedCount", { count: state.selectedTaskIds.size }),
    }),
    actions,
    disclosure,
    el("button", {
      cls: "prood-bulk-tool", attrs: { "data-bulk-clear": true, "aria-label": t("bulk.clear"), title: t("bulk.clear") },
      on: { click: params.clearSelection },
    }, makeSvgIcon("M4 4l8 8M4 12l8-8")),
  );
  return root;
}
