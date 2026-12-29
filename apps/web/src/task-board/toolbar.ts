import { boardLayoutGroup, resolveBoardGrouping } from "../workspace/board-grouping.js";
import type { ProjectViewLayoutDto } from "@prood/contracts";
import { type ProjectViewSubGroupBy } from "@prood/domain";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import { makeSvgIcon } from "../task-list/state.js";
import { renderActiveFilterChips, renderFilterBar, renderQuickFilterPills } from "../task-list/filters.js";
import { type BoardContext } from "./context.js";

export function createBoardToolbar(ctx: BoardContext, renderColumns: () => void) {
  const { opts, project, t, canWrite, stages, activeCustomFields, groupableCustomFields, view,
    supportsSubgroups, sameAxis, filtered, boardState, completion, groupSelect } = ctx;

  let cardFieldsEdited = false;
  const currentLayout = (): ProjectViewLayoutDto => ({
    ...(opts.layout ?? {}),
    ...boardLayoutGroup(view.grouping),
    // Preserve temporarily missing badges when only the grouping changes.
    ...(cardFieldsEdited && { boardCardFields: [...view.activeCardFields] }),
    ...(!view.grouping.unavailable && {
      subGroupBy: view.activeSubGroupBy === "status" && view.rowFieldId ? "custom_field" : view.activeSubGroupBy,
      subGroupByFieldId: view.rowFieldId,
    }),
    showEmptyGroups: view.activeShowEmptyGroups,
  });
  const emitBoardLayout = () => opts.onLayoutChange?.(currentLayout());
  const emitCardFields = () => {
    cardFieldsEdited = true;
    emitBoardLayout();
  };
  const syncSubGroupDisabledOptions = () => {
    for (const option of subGroupSelect.options) {
      option.disabled = option.value === "missing" ||
        (option.value !== "none" && option.value === groupSelect.value);
    }
    subGroupSelect.value = view.missingRow ? "missing" :
      view.activeSubGroupBy === "custom_field" ? "cf:" + view.rowFieldId : view.activeSubGroupBy;
    subGroupSelect.disabled = !!opts.layoutLocked || !supportsSubgroups();
  };

  const cardFieldsPanel = el("div", {
    cls: "prood-board-card-fields-panel",
    attrs: { "data-testid": "board-card-fields-panel" },
  });
  cardFieldsPanel.hidden = !boardState.cardFieldsPanelOpen;
  const cardFieldsBtn = el(
    "button",
    {
      type: "button",
      cls: "prood-list-tool",
      attrs: {
        "data-testid": "board-card-fields-btn",
        "aria-expanded": String(boardState.cardFieldsPanelOpen),
      },
      text: t("board.cardFields.button"),
      on: {
        click: () => {
          boardState.cardFieldsPanelOpen = !boardState.cardFieldsPanelOpen;
          cardFieldsPanel.hidden = !boardState.cardFieldsPanelOpen;
          cardFieldsBtn.setAttribute("aria-expanded", String(boardState.cardFieldsPanelOpen));
          if (boardState.cardFieldsPanelOpen) renderCardFieldsPanel();
        },
      },
    },
  );
  function renderCardFieldsPanel(): void {
    cardFieldsPanel.replaceChildren(
      el("strong", { cls: "prood-label", text: t("board.cardFields.heading") }),
    );
    if (activeCustomFields.length === 0) {
      cardFieldsPanel.append(el("p", { cls: "prood-muted", text: t("board.cardFields.empty") }));
      return;
    }
    const orderedIds = [
      ...view.activeCardFields,
      ...activeCustomFields.map((f) => f.id).filter((id) => !view.activeCardFields.includes(id)),
    ];
    for (const fid of orderedIds) {
      const def = activeCustomFields.find((f) => f.id === fid);
      if (!def) continue;
      const selectedIdx = view.activeCardFields.indexOf(fid);
      const checked = selectedIdx >= 0;
      const atLimit = !checked && view.activeCardFields.length >= 10;
      const cb = el("input", {
        type: "checkbox",
        checked,
        disabled: opts.layoutLocked || atLimit,
        attrs: { "data-cf-card-toggle": fid },
        on: {
          change: () => {
            if (cb.checked) {
              if (!view.activeCardFields.includes(fid) && view.activeCardFields.length < 10) {
                view.activeCardFields.push(fid);
              }
            } else {
              view.activeCardFields = view.activeCardFields.filter((id) => id !== fid);
            }
            emitCardFields();
            renderColumns();
            queueMicrotask(() => {
              if (cardFieldsPanel.isConnected && boardState.cardFieldsPanelOpen) {
                renderCardFieldsPanel();
              }
            });
          },
        },
      });
      const row = el(
        "div",
        { cls: "prood-board-card-field-row" },
        el("label", { cls: "prood-checkbox-row" }, cb, el("span", { text: def.name })),
        checked
          ? el(
              "span",
              { cls: "prood-row prood-row-gap-xs" },
              el("button", {
                type: "button",
                cls: "prood-icon-btn",
                disabled: opts.layoutLocked || selectedIdx === 0,
                attrs: { "data-cf-card-up": fid, "aria-label": t("board.cardFields.moveUp") },
                text: "↑",
                on: {
                  click: () => {
                    if (selectedIdx <= 0) return;
                    const tmp = view.activeCardFields[selectedIdx - 1]!;
                    view.activeCardFields[selectedIdx - 1] = fid;
                    view.activeCardFields[selectedIdx] = tmp;
                    emitCardFields();
                    renderCardFieldsPanel();
                    renderColumns();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-icon-btn",
                disabled: opts.layoutLocked || selectedIdx >= view.activeCardFields.length - 1,
                attrs: { "data-cf-card-down": fid, "aria-label": t("board.cardFields.moveDown") },
                text: "↓",
                on: {
                  click: () => {
                    if (selectedIdx < 0 || selectedIdx >= view.activeCardFields.length - 1) return;
                    const tmp = view.activeCardFields[selectedIdx + 1]!;
                    view.activeCardFields[selectedIdx + 1] = fid;
                    view.activeCardFields[selectedIdx] = tmp;
                    emitCardFields();
                    renderCardFieldsPanel();
                    renderColumns();
                  },
                },
              }),
            )
          : null,
      );
      cardFieldsPanel.append(row);
    }
  }

  const subGroupSelect = el("select", {
    cls: "prood-select prood-select-compact",
    attrs: { "data-board-subgroup-by": true, "aria-label": t("board.subGroupByLabel") },
    on: {
      change: () => {
        const value = subGroupSelect.value;
        const field = groupableCustomFields.find(f => "cf:" + f.id === value);
        const axis = field ? "custom_field" : value as ProjectViewSubGroupBy;
        const fieldId = field?.id ?? (axis === "status" ? project.statusFieldId ?? null : null);
        if (!value || value === "missing" || sameAxis(axis, fieldId)) return;
        view.activeSubGroupBy = axis;
        view.rowFieldId = fieldId;
        view.missingRow = false;
        hint.textContent = getHint();
        hint.hidden = !hint.textContent;
        emitBoardLayout();
        renderColumns();
      },
    },
  });

  const showEmptyColumnsCheckbox = el("input", {
    type: "checkbox",
    checked: view.activeShowEmptyGroups,
    disabled: !!opts.layoutLocked,
    attrs: { "data-board-show-empty-groups": true },
    on: {
      change: () => {
        view.activeShowEmptyGroups = showEmptyColumnsCheckbox.checked;
        emitBoardLayout();
        renderColumns();
      },
    },
  });

  function appendAxes(select: HTMLSelectElement, rows: boolean, missing: boolean) {
    if (missing) select.append(el("option", { val: "missing", disabled: true, text: t("board.missingField") }));
    if (rows) select.append(el("option", { val: "none", text: t("list.subGroupBy.none") }));
    select.append(el("optgroup", { attrs: { label: t("board.standard") } },
      ...(["section", "completion", "assignee", "due", "sourceApp", "sourceType", "sourcePurpose"] as const)
        .filter(axis => !rows || (axis !== "section" && !axis.startsWith("source")))
        .map(axis => el("option", { val: axis, text: t(`list.groupBy.${axis}`) }))));
    if (stages.length || groupableCustomFields.length) {
      const roleLabel = t("list.groupBy.status");
      const collision = groupableCustomFields.some(f =>
        [roleLabel.toLowerCase(), "status", "ステータス"].includes(f.name.trim().toLowerCase()));
      select.append(el("optgroup", { attrs: { label: t("board.fields") } },
        stages.length > 0 && el("option", { val: "status", text: collision ? t("board.workflowStatus") : roleLabel }),
        ...groupableCustomFields.map(field => el("option", { val: "cf:" + field.id, text: field.name }))));
    }
    if (!rows) select.append(el("option", { val: "none", text: t("board.ungrouped") }));
  }
  appendAxes(groupSelect, false, view.grouping.unavailable);
  appendAxes(subGroupSelect, true, view.missingRow);
  groupSelect.value = view.grouping.unavailable ? "missing" :
    view.grouping.axis === "custom_field" ? "cf:" + view.grouping.fieldId : view.grouping.axis;
  const getHint = () => {
    if (view.grouping.unavailable) return opts.fieldsUnavailable ? "" : t("board.groupUnavailable");
    if (view.missingRow) return t("board.rowUnavailable");
    if (!canWrite) return t("board.readOnly");
    if (view.grouping.axis === "due") return t("board.dueHint");
    if (view.grouping.axis === "none") return "";
    if (filtered) return t("board.filteredHint");
    if (view.activeSubGroupBy !== "none") return t("board.rowsHint");
    if (view.grouping.axis === "completion") return t("complete.groupHint");
    if (view.grouping.axis === "assignee") return t("board.assigneeHint");
    return t("board.dragHint");
  };
  const hint = el("p", { cls: "prood-notice", text: getHint(), attrs: { role: "status" } });
  hint.hidden = !hint.textContent;
  const saveView = canWrite && opts.onSaveAsView ? el("button", {
    type: "button", cls: "prood-list-tool", text: t("board.saveAsView"),
    attrs: { "data-board-save-view": true }, disabled: view.grouping.unavailable,
    on: { click: () => opts.onSaveAsView?.(currentLayout()) },
  }) : null;
  groupSelect.addEventListener("change", () => {
    const value = groupSelect.value;
    if (!value || value === "missing") return;
    const field = groupableCustomFields.find(f => "cf:" + f.id === value);
    view.grouping = resolveBoardGrouping(project, groupableCustomFields, view.sections.length > 0,
      field ? { groupBy: "custom_field", groupByFieldId: field.id }
        : { groupBy: value as ProjectViewLayoutDto["groupBy"] });
    if (view.grouping.axis !== "section") boardState.confirmingDeleteSectionId = null;
    if (!supportsSubgroups() || sameAxis(view.activeSubGroupBy, view.rowFieldId)) {
      view.activeSubGroupBy = "none";
      view.rowFieldId = null;
      view.missingRow = false;
    }
    syncSubGroupDisabledOptions();
    hint.textContent = getHint();
    hint.hidden = !hint.textContent;
    if (saveView) saveView.disabled = view.grouping.unavailable;
    emitBoardLayout();
    renderColumns();
  });
  syncSubGroupDisabledOptions();
  const chips = renderActiveFilterChips(opts);
  const filterPanel = el("div", {
    id: "prood-board-filters",
    cls: "prood-board-filters prood-list-toolbar",
    attrs: { hidden: true, "data-board-panel": "filter" },
  });
  const filterButton = el("button", {
    cls: "prood-list-tool",
    attrs: {
      "data-board-tool": "filter",
      "aria-expanded": "false",
      "aria-controls": filterPanel.id,
    },
  }, makeSvgIcon("M2 4h12M4 8h8M6 12h4"), t("list.tools.filters"),
  chips ? el("b", { text: String(chips.childElementCount) }) : null);
  const toggleFilters = () => {
    const opening = filterPanel.hidden;
    filterButton.setAttribute("aria-expanded", String(opening));
    filterPanel.hidden = !opening;
    if (opening) {
      const bar = renderFilterBar(opts, "submit");
      // The reset action sits next to the active chips, even with the panel closed.
      bar.querySelector("[data-task-filter-reset]")?.remove();
      filterPanel.replaceChildren(renderQuickFilterPills(opts), bar);
      filterPanel.querySelector<HTMLButtonElement>("button")?.focus();
    } else {
      filterPanel.replaceChildren();
      filterButton.focus();
    }
  };
  filterButton.addEventListener("click", toggleFilters);
  filterPanel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || isImeComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (filterPanel.querySelector("[data-filter-choices]:not([hidden])")) {
      const add = filterPanel.querySelector<HTMLButtonElement>("[data-filter-add]");
      add?.click();
      add?.focus();
    } else {
      toggleFilters();
    }
  });
  const boardToolbar = el(
    "div",
    { cls: "prood-board-toolbar", attrs: { "data-board-toolbar": true } },
    opts.onFiltersChange ? filterButton : null,
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("board.groupByLabel") }),
      groupSelect,
    ),
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("board.subGroupByLabel") }),
      subGroupSelect,
    ),
    activeCustomFields.length > 0 ? cardFieldsBtn : null,
    saveView,
    el(
      "label",
      { cls: "prood-checkbox-row prood-toolbar-item" },
      showEmptyColumnsCheckbox,
      el("span", { text: t("board.showEmptyGroups") }),
    ),
    opts.onOpenShortcuts
      ? el("button", {
          type: "button",
          cls: "prood-list-tool prood-shortcuts-btn",
          attrs: {
            "data-shortcuts-trigger": true,
            "aria-label": t("shortcuts.open"),
            title: t("shortcuts.open"),
          },
          text: "?",
          on: { click: () => opts.onOpenShortcuts?.() },
        })
      : null,
  );

  if (boardState.cardFieldsPanelOpen) {
    renderCardFieldsPanel();
  }

  return { boardToolbar, chips, filterPanel, cardFieldsPanel, hint };
}
