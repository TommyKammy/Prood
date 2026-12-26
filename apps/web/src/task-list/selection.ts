import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import { focusListTarget } from "./focus.js";
import { buildBulkActionBar } from "./toolbar-and-bulk.js";
import type { ListViewLocalState, RunListMutation, TaskListViewOptions } from "./state.js";

export function createListSelection(options: {
  container: HTMLElement;
  state: ListViewLocalState;
  opts: TaskListViewOptions;
  canWrite: boolean;
  tasks: readonly TaskDto[];
  tasksById: ReadonlyMap<TaskPublicId, TaskDto>;
  rowsById: ReadonlyMap<TaskPublicId, HTMLElement>;
  visibleTaskIds: TaskPublicId[];
  sectionsBlocked: boolean;
  runMutation: RunListMutation;
}) {
  const { container, state, opts, canWrite, tasks, tasksById, rowsById, visibleTaskIds, sectionsBlocked, runMutation } = options;
  const { project, sections = [] } = opts;
  const { t } = opts.i18n;
  const selected = state.selectedTaskIds;
  const rowSelector = (id: TaskPublicId) => `[data-task-row="${id}"]`;
  let painted = new Set<TaskPublicId>();
  // Keep the live region mounted across changes so assistive technology hears each count.
  const selectionStatus = el("span", {
    cls: "prood-sr-only", attrs: { role: "status", "aria-atomic": "true", "data-list-selection-status": true },
  });

  function selectRow(id: TaskPublicId, range = false, origin?: TaskPublicId) {
    if (!canWrite) return;
    const end = visibleTaskIds.indexOf(id);
    if (end < 0) return;
    if (range) {
      // A keyboard range starts at the focused row. A first Shift-click starts at the clicked row.
      const anchor = state.selectionAnchor ?? origin;
      const index = anchor ? visibleTaskIds.indexOf(anchor) : -1;
      const start = index < 0 ? end : index;
      state.selectionAnchor = visibleTaskIds[start]!;
      selected.clear();
      for (const taskId of visibleTaskIds.slice(Math.min(start, end), Math.max(start, end) + 1)) selected.add(taskId);
    } else {
      state.selectionAnchor = id;
      if (selected.has(id)) selected.delete(id);
      else selected.add(id);
    }
    state.bulkConfirmDelete = false;
    paintSelection(rowSelector(id));
  }

  function selectAll(anchor?: TaskPublicId) {
    if (!canWrite) return;
    selected.clear();
    for (const id of visibleTaskIds) selected.add(id);
    if (anchor) state.selectionAnchor = anchor;
    state.bulkConfirmDelete = false;
    paintSelection(anchor ? rowSelector(anchor) : "[data-bulk-more]");
  }

  function clearSelection(next?: TaskPublicId) {
    const anchor = next ?? state.selectionAnchor ?? selected.values().next().value;
    state.selectionAnchor = next ?? null;
    selected.clear();
    state.bulkConfirmDelete = false;
    paintSelection(anchor ? rowSelector(anchor) : undefined);
  }

  function focusRow(next: TaskPublicId, field?: string) {
    if (selected.size) return clearSelection(next);
    const row = rowsById.get(next);
    state.selectionAnchor = next;
    const cell = field && row?.querySelector<HTMLElement>(`[${field}]`);
    (cell || row)?.focus();
  }

  function bindRow(row: HTMLElement, task: TaskDto, openMenu: (task: TaskDto, x: number, y: number) => void) {
    if (!canWrite) return;
    // Handle row gestures before a title or other display cell enters edit mode.
    const handleSelection = (event: MouseEvent) => {
      const gutter = (event.target as Element).closest("[data-list-gutter]");
      if (!gutter && !event.shiftKey && !event.metaKey && !event.ctrlKey) return;
      const control = (event.target as Element).closest("a,button,input,select,textarea,[contenteditable]");
      if (control && !control.matches(".prood-list-edit-value")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      selectRow(task.id, event.shiftKey);
    };
    row.addEventListener("click", handleSelection, true);
    // macOS sends contextmenu in place of click for Control + primary click.
    row.addEventListener("contextmenu", (event) => {
      if (event.ctrlKey) handleSelection(event);
      else if (!(event.target as Element).closest("input, select, textarea, a, [contenteditable]")) {
        event.preventDefault();
        openMenu(task, event.clientX, event.clientY);
      }
    }, true);
    row.addEventListener("mousedown", (event) => {
      if (event.shiftKey && !(event.target as Element).closest("input,select,textarea,[contenteditable]")) {
        event.preventDefault(); // Keep Shift-click from selecting table text.
      }
    });
  }

  function paintSelection(focusSelector?: string) {
    const visible = new Set(visibleTaskIds);
    for (const id of selected) {
      if (!visible.has(id)) {
        selected.delete(id);
        state.bulkConfirmDelete = false;
      }
    }
    if (state.selectionAnchor && !visible.has(state.selectionAnchor)) state.selectionAnchor = null;
    for (const id of new Set([...painted, ...selected])) {
      const row = rowsById.get(id);
      const active = selected.has(id);
      if (!row || active === painted.has(id)) continue;
      row.classList.toggle("is-selected", active);
      const task = tasksById.get(id)!;
      const label = t("aria.taskRow", { title: task.title });
      row.setAttribute("aria-label", active ? label + ", " + t("list.tools.selected") : label);
    }
    if (selected.size !== painted.size) {
      selectionStatus.textContent = t("bulk.selectedCount", { count: selected.size });
    }
    painted = new Set(selected);
    container.querySelector(".prood-bulk-dock")?.remove();
    if (canWrite && selected.size) {
      container.append(el("div", { cls: "prood-bulk-dock" }, buildBulkActionBar({
        project, tasks, sections, sectionsBlocked, state, t, opts, runMutation, visibleTaskIds,
        rerenderContainer: paintSelection,
        selectAll: () => selectAll(),
        clearSelection: () => clearSelection(),
      })));
    }
    if (focusSelector) focusListTarget(container, focusSelector);
  }

  return { selectionStatus, bindRow, selectRow, selectAll, focusRow, paintSelection, selected };
}

export type ListSelection = ReturnType<typeof createListSelection>;
