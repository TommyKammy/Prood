import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import type { EditContext } from "./inline-edit.js";
import { updateTask } from "../task-api.js";
import { clearEditModes, scheduleFocus } from "./state.js";

export function renderDateEditors(context: EditContext) {
  const { task, state, canWrite, t, runMutation, resolveTaskVersion, rerenderContainer, editValue, cancelCellEdit } = context;
  function startTrigger() {
    return el("button", {
      type: "button",
      cls: "prood-list-edit-value prood-inline-cell-inner",
      attrs: {
        "data-inline-edit-start": task.id,
        "aria-label": t("list.editStart") + ": " + (task.startOn ?? "—"),
        title: t("list.editStart"),
      },
      on: { click: () => {
        clearEditModes(state);
        state.editingStartTaskId = task.id;
        rerenderContainer();
      } },
    }, el("span", { text: task.startOn ?? "—" }));
  }
  let startCellContent: string | HTMLElement = task.startOn ?? "—";
  if (canWrite && state.editingStartTaskId === task.id) {
    let startActionActive = false;
    const commitStartDate = (nextVal: string | null) => {
      if (nextVal === task.startOn) {
        clearEditModes(state);
        rerenderContainer();
        return;
      }
      if (nextVal !== null && task.dueOn !== null && nextVal > task.dueOn) {
        state.errorText = t("error.invalidDateRange");
        clearEditModes(state);
        rerenderContainer();
        return;
      }
      clearEditModes(state);
      rerenderContainer();
      void runMutation(() =>
        updateTask(task.id, {
          startOn: nextVal,
          expectedVersion: resolveTaskVersion(task),
        }),
      );
    };
    const startInput = el("input", {
      type: "date",
      cls: "prood-input prood-input-compact",
      val: task.startOn ?? "",
      attrs: {
        "data-inline-start-input": task.id,
        "aria-label": t("list.editStart"),
      },
      on: {
        change: () => commitStartDate(startInput.value === "" ? null : startInput.value),
        keydown: (raw) => {
          const kb = raw as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            cancelCellEdit(kb, "start");
          }
        },
        blur: (raw) => {
          const focusEvent = raw as FocusEvent;
          if (
            startActionActive ||
            focusEvent.relatedTarget === clearStartBtn ||
            !startInput.isConnected ||
            state.editingStartTaskId !== task.id
          ) {
            return;
          }
          state.editingStartTaskId = null;
          startInput.closest("td")?.replaceChildren(startTrigger());
        },
      },
    });
    const clearStartBtn = el("button", {
      type: "button",
      cls: "prood-icon-btn",
      attrs: {
        "data-inline-clear-start": task.id,
        "aria-label": t("list.clearStart"),
        title: t("list.clearStart"),
      },
      text: "×",
      on: {
        mousedown: (event) => {
          event.preventDefault();
          startActionActive = true;
        },
        mouseleave: () => {
          startActionActive = false;
        },
        blur: (raw) => {
          startActionActive = false;
          const focusEvent = raw as FocusEvent;
          if (
            focusEvent.relatedTarget === startInput ||
            !clearStartBtn.isConnected ||
            state.editingStartTaskId !== task.id
          ) {
            return;
          }
          state.editingStartTaskId = null;
          clearStartBtn.closest("td")?.replaceChildren(startTrigger());
        },
        click: () => {
          startActionActive = false;
          commitStartDate(null);
        },
      },
    });
    scheduleFocus(startInput);
    startCellContent = el(
      "span",
      { cls: "prood-inline-date-wrap" },
      startInput,
      clearStartBtn,
    );
  } else if (canWrite) {
    startCellContent = startTrigger();
  }

  const dueTrigger = () =>
    editValue("due", task.dueOn ?? "—", t("list.editDue"), () => {
      state.editingDueTaskId = task.id;
    });
  let dueCellContent: string | HTMLElement = task.dueOn ?? "—";
  if (canWrite && state.editingDueTaskId === task.id) {
    const dateInput = el("input", {
      type: "date",
      cls: "prood-input prood-input-compact",
      val: task.dueOn ?? "",
      attrs: { "data-inline-due-input": task.id, "aria-label": t("list.editDue") },
      on: {
        change: () => {
          const val = dateInput.value === "" ? null : dateInput.value;
          clearEditModes(state);
          rerenderContainer(`[data-inline-edit-due="${task.id}"]`);
          void runMutation(() =>
            updateTask(task.id, {
              dueOn: val,
              expectedVersion: resolveTaskVersion(task),
            }),
          );
        },
        keydown: (raw) => {
          const kb = raw as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            cancelCellEdit(kb, "due");
          }
        },
        blur: () => queueMicrotask(() => {
          if (!dateInput.isConnected || state.editingDueTaskId !== task.id) {
            return;
          }
          state.editingDueTaskId = null;
          dateInput.replaceWith(dueTrigger());
        }),
      },
    });
    scheduleFocus(dateInput);
    dueCellContent = dateInput;
  } else if (canWrite) {
    dueCellContent = dueTrigger();
  }
  return { startOn: startCellContent, dueOn: dueCellContent };
}
