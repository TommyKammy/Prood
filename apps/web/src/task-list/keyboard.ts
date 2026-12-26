import type { TaskPublicId } from "@prood/domain";
import { isImeComposing } from "../ime.js";
import type { ListViewLocalState } from "./state.js";

const editButton = ".prood-list-edit-value";
const triggers = editButton + ",[data-inline-edit-title],[data-cf-value]";
const standardEditors = "[data-inline-title-input],[data-inline-status-select],[data-inline-assignee-select],[data-inline-progress-input]";

// Walk the rendered order, skipping group headings, collapsed rows, read-only
// cells and tracks temporarily hidden by the detail pane.
export function moveToEditor(cell: HTMLTableCellElement, back: boolean): boolean {
  const table = cell.closest("table");
  const origin = cell.closest("tr");
  if (!table || !origin) return false;
  const delta = back ? -1 : 1;
  for (let r = origin.rowIndex; r >= 0 && r < table.rows.length; r += delta) {
    const row = table.rows[r]!;
    if (!row.hasAttribute("data-task-row") || row.hidden) continue;
    const start = row === origin ? cell.cellIndex + delta : back ? row.cells.length - 1 : 0;
    for (let i = start; i >= 0 && i < row.cells.length; i += delta) {
      const next = row.cells[i]!;
      const control = next.querySelector<HTMLElement>(
        triggers + "," + standardEditors + ",[data-inline-start-input],[data-inline-due-input],[data-cf-input]");
      if (!control || control.matches(":disabled") || !control.getClientRects().length) continue;
      control.focus();
      if (control.isConnected) {
        if (control.matches("[data-inline-edit-title]")) {
          control.dispatchEvent(new CustomEvent("prood-edit-title"));
        } else if (control.matches(triggers)) {
          control.click();
        }
      }
      return true;
    }
  }
  return false;
}

interface ListNavigation {
  container: HTMLElement;
  state: ListViewLocalState;
  visibleTaskIds: TaskPublicId[];
  rowsById: ReadonlyMap<TaskPublicId, HTMLElement>;
  canWrite: boolean;
  refresh: (focusSelector: string) => void;
  moveSibling: (id: TaskPublicId, direction: "up" | "down") => void;
  selectRange: (id: TaskPublicId) => void;
}

export function bindListNavigation(table: HTMLElement, options: ListNavigation) {
  const { container, state, visibleTaskIds, rowsById, canWrite, refresh, selectRange } = options;
  const selected = state.selectedTaskIds;

  // Let Tab move normally. A second key while Tab is held acts on its original row.
  let tabOrigin: HTMLElement | null = null;
  container.addEventListener("keyup", event => { if (event.key === "Tab") tabOrigin = null; });
  container.addEventListener("pointerdown", () => { tabOrigin = null; });
  container.addEventListener("keydown", event => {
    if (isImeComposing(event) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (event.key === "Tab") {
      tabOrigin = target.closest("input:not([type=checkbox]),select,textarea,[contenteditable]") ? null : target;
      return;
    }
    const source = tabOrigin;
    tabOrigin = null;
    const origin = source?.closest<HTMLElement>("[data-task-row]");
    if (!source || !origin) return;
    const action = event.key === "Enter" ? origin.querySelector<HTMLElement>("[data-list-open-task]")
      : event.key === "s" ? origin.querySelector<HTMLElement>("[data-inline-add-subtask]")
      : event.key === "n" ? container.querySelector<HTMLElement>("[data-add-section-btn]") : null;
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Enter") source.focus({ preventScroll: true });
      action.click();
    }
  }, true);

  table.addEventListener("copy", event => {
    if (!event.clipboardData || !selected.size || !window.getSelection()?.isCollapsed) return;
    if (!(event.target instanceof HTMLElement) || !event.target.matches("[data-task-row]")) return;
    const titles = visibleTaskIds.filter(id => selected.has(id))
      .map(id => rowsById.get(id)?.querySelector("[data-inline-edit-title]")?.textContent);
    if (!titles.length || titles.some(title => !title)) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", titles.join("\n"));
  });

  table.addEventListener("keydown", event => {
    if (isImeComposing(event) || event.defaultPrevented || event.altKey) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const row = target.closest<HTMLElement>("[data-task-row]");
    if (!row) return;
    // Leave native date segments, checkboxes and non-editor Tab order alone.
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey && target.matches(standardEditors)) {
      const cell = target.closest("td, th") as HTMLTableCellElement | null;
      if (cell && moveToEditor(cell, event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (target !== row && !target.matches(editButton)) return;
    const id = row.dataset.taskRow as TaskPublicId;
    const key = event.key;
    // With details open, J/K belongs to the workspace pane navigator.
    if ((key === "j" || key === "k") && container.closest("body")?.querySelector("[data-task-pane]:not([hidden])")) return;
    const command = event.ctrlKey || event.metaKey;
    const index = visibleTaskIds.indexOf(id);
    const handle = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    const focusRow = (next: TaskPublicId) => {
      state.selectionAnchor = next;
      if (selected.size) {
        selected.clear();
        state.bulkConfirmDelete = false;
        refresh(`[data-task-row="${next}"]`);
      } else rowsById.get(next)?.focus();
    };
    if (command) {
      if (!canWrite || event.shiftKey) return;
      if (key === "Enter") {
        handle();
        if (event.repeat) return;
        if (selected.has(id)) container.querySelector<HTMLButtonElement>("[data-bulk-complete]")?.click();
        else row.querySelector<HTMLButtonElement>("[data-task-complete-toggle]")?.click();
      } else if (key === "ArrowDown" || key === "ArrowUp") {
        handle();
        if (selected.size > 1) return;
        const direction = key === "ArrowDown" ? "down" : "up";
        options.moveSibling(id, direction);
      } else if (key.toLowerCase() === "a") {
        handle();
        selected.clear();
        for (const taskId of visibleTaskIds) selected.add(taskId);
        state.selectionAnchor = id;
        state.bulkConfirmDelete = false;
        refresh(`[data-task-row="${id}"]`);
      }
      return;
    }
    if (key === "Escape" && (selected.size || target !== row)) {
      handle();
      focusRow(id);
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp" || key === "j" || key === "k") {
      handle();
      const next = visibleTaskIds[index + (key === "ArrowDown" || key === "j" ? 1 : -1)];
      if (!next) return;
      if (event.shiftKey && canWrite) {
        if (!state.selectionAnchor || !visibleTaskIds.includes(state.selectionAnchor)) state.selectionAnchor = id;
        selectRange(next);
      } else if (target.matches(editButton) && !selected.size) {
        const field = Array.from(target.attributes).find(attr => attr.name.startsWith("data-inline-edit-"));
        const nextRow = rowsById.get(next)!;
        const cell = field && nextRow.querySelector<HTMLElement>(`[${field.name}]`);
        (cell || nextRow).focus();
        state.selectionAnchor = next;
      } else focusRow(next);
      return;
    }
    if (event.shiftKey) return;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      handle();
      const fields = Array.from(row.querySelectorAll<HTMLElement>(editButton))
        .filter(button => button.checkVisibility?.() ?? true);
      const position = fields.indexOf(target);
      const next = position + (key === "ArrowRight" ? 1 : -1);
      if (next < 0) row.focus();
      else fields[next]?.focus();
    } else if (key === "F2" && canWrite) {
      handle();
      if (target.matches("[data-inline-edit-title]")) {
        target.dispatchEvent(new CustomEvent("prood-edit-title"));
      } else if (target.matches(editButton)) {
        target.click();
      } else {
        row.querySelector<HTMLElement>("[data-inline-edit-title]")?.dispatchEvent(
          new CustomEvent("prood-edit-title"),
        );
      }
    }
  });
}

export function handleRowKey(
  event: KeyboardEvent,
  open: () => void,
  insert?: (before: boolean) => void,
) {
  if (event.target !== event.currentTarget || isImeComposing(event) ||
      event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key !== "Enter" && event.key !== " ") return;
  event.preventDefault();
  if (event.key === "Enter" && insert) insert(event.shiftKey);
  else open();
}
