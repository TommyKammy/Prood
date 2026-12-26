import type { TaskDto } from "@prood/contracts";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import type { EditContext } from "./inline-edit.js";
import type { StatusId } from "@prood/domain";
import { choiceTag, singleSelect } from "../single-select.js";
import { appendInlineAssigneeSelectOptions } from "../assignee-options.js";
import { loadProjectMembersCached, peekProjectMembersCached, updateTask } from "../task-api.js";
import { clearEditModes, isListStateCurrent, renderTaskProgressBar, scheduleFocus } from "./state.js";

export function renderStatusEditor(context: EditContext) {
  const { opts, task, state, canWrite, t, stages, statusById,
    runMutation, resolveTaskVersion, rerenderContainer, cancelCellEdit } = context;
  const stage = task.statusId ? statusById.get(task.statusId) : undefined;
  const statusLabel = stage?.label ?? "—";
  function statusTrigger() {
    return el("button", {
      type: "button",
      cls: "prood-list-edit-value prood-inline-cell-inner",
      attrs: {
        "data-inline-edit-status": task.id,
        "aria-label": t("list.editStatus") + ": " + statusLabel,
        title: t("list.editStatus"),
      },
      on: { click: () => {
        clearEditModes(state);
        state.editingStatusTaskId = task.id;
        rerenderContainer();
      } },
    }, choiceTag(stage, t("cf.retired")));
  }
  let statusCellContent: HTMLElement;
  if (canWrite && state.editingStatusTaskId === task.id) {
    const sel = singleSelect(stages, task.statusId, {
      cls: "prood-select prood-select-compact", unset: t("taskPane.statusNone"), emptyValue: "none",
      addStatus: opts.manageStatuses && { label: t("cf.addOption"), open: () => opts.manageStatuses!("add") },
      attrs: { "data-inline-status-select": task.id, "aria-label": t("list.editStatus") },
      on: {
        change: () => {
          const val = sel.value === "none" ? null : (sel.value as StatusId);
          clearEditModes(state);
          rerenderContainer();
          void runMutation(() =>
            updateTask(task.id, {
              statusId: val,
              expectedVersion: resolveTaskVersion(task),
            }),
          );
        },
        keydown: (raw) => {
          const kb = raw as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            cancelCellEdit(kb, "status");
          }
        },
        blur: () => queueMicrotask(() => {
          if (!sel.isConnected || state.editingStatusTaskId !== task.id) return;
          state.editingStatusTaskId = null;
          sel.replaceWith(statusTrigger());
        }),
      },
    });
    scheduleFocus(sel);
    statusCellContent = sel;
  } else if (canWrite) {
    statusCellContent = statusTrigger();
  } else {
    statusCellContent = el(
      "span",
      { cls: "prood-inline-cell-inner" },
      choiceTag(stage, t("cf.retired")),
    );
  }

  return statusCellContent;
}

export function renderAssigneeEditor(context: EditContext) {
  const { task, state, canWrite, t, project, runMutation, resolveTaskVersion,
    rerenderContainer, editValue, cancelCellEdit } = context;
  const assigneeTrigger = () =>
    editValue("assignee", task.assigneeDisplayName ?? task.assigneeId ?? "—", t("list.editAssignee"), () => {
      state.editingAssigneeTaskId = task.id;
    });
  let assigneeCellContent: string | HTMLElement =
    task.assigneeDisplayName ?? task.assigneeId ?? "—";
  if (canWrite && state.editingAssigneeTaskId === task.id) {
    const cached = peekProjectMembersCached(project.id);
    const cachedMembers = cached?.members ?? [];
    const sel = el("select", {
      cls: "prood-select prood-select-compact",
      attrs: { "data-inline-assignee-select": task.id },
      on: {
        change: () => {
          const val = sel.value === "" ? null : sel.value;
          clearEditModes(state);
          rerenderContainer(`[data-inline-edit-assignee="${task.id}"]`);
          void runMutation(() =>
            updateTask(task.id, {
              assigneeId: val as TaskDto["assigneeId"],
              expectedVersion: resolveTaskVersion(task),
            }),
          );
        },
        keydown: (raw) => {
          const kb = raw as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            cancelCellEdit(kb, "assignee");
          }
        },
        blur: () => queueMicrotask(() => {
          if (!sel.isConnected || state.editingAssigneeTaskId !== task.id) {
            return;
          }
          state.editingAssigneeTaskId = null;
          sel.replaceWith(assigneeTrigger());
        }),
      },
    });
    appendInlineAssigneeSelectOptions(
      sel,
      cachedMembers,
      task.assigneeId ?? "",
      t,
    );
    if (!cached?.fresh) {
      void loadProjectMembersCached(project.id).then((members) => {
        if (
          !isListStateCurrent(state) ||
          state.editingAssigneeTaskId !== task.id
        ) {
          return;
        }
        if (sel.isConnected) {
          appendInlineAssigneeSelectOptions(
            sel,
            members,
            sel.value || (task.assigneeId ?? ""),
            t,
          );
        } else if (
          members.length > 0 ||
          Boolean(peekProjectMembersCached(project.id)?.fresh)
        ) {
          state.rerenderLatest?.();
        }
      });
    }
    scheduleFocus(sel);
    assigneeCellContent = sel;
  } else if (canWrite) {
    assigneeCellContent = assigneeTrigger();
  }

  return assigneeCellContent;
}

export function renderProgressEditor(context: EditContext) {
  const { task, state, canWrite, effectivelyCompleted, t, showProgressColumn,
    runMutation, resolveTaskVersion, rerenderContainer, cancelCellEdit } = context;
  function progressTrigger(progress: number) {
    const barEl = effectivelyCompleted
      ? el("span", { text: "—", attrs: { title: t("complete.progress", { value: progress }) } })
      : renderTaskProgressBar(progress);
    if (!canWrite) return barEl;
    return el("button", {
      type: "button",
      cls: "prood-list-edit-value prood-inline-cell-inner",
      attrs: {
        "data-inline-edit-progress": task.id,
        "aria-label": t("list.editProgress") + ": " + t("complete.progress", { value: progress }),
        title: t("list.editProgress"),
      },
      on: { click: () => {
        clearEditModes(state);
        state.editingProgressTaskId = task.id;
        rerenderContainer();
      } },
    }, barEl);
  }
  let progressCellContent: HTMLElement | null = null;
  if (showProgressColumn) {
    if (canWrite && state.editingProgressTaskId === task.id) {
      let committed = false;
      const commitProgress = (restoreFocus: boolean) => {
        if (committed) return;
        committed = true;
        const raw = progressInput.valueAsNumber;
        clearEditModes(state);
        const valid = Number.isInteger(raw) && raw >= 0 && raw <= 100;
        const trigger = progressTrigger(valid ? raw : task.progress);
        progressInput.replaceWith(trigger);
        if (restoreFocus) trigger.focus();
        if (!valid || raw === task.progress) return;
        void runMutation(() =>
          updateTask(task.id, {
            progress: raw,
            expectedVersion: resolveTaskVersion(task),
          }),
        );
      };
      const progressInput = el("input", {
        type: "number",
        cls: "prood-input prood-input-compact prood-inline-progress-input",
        val: state.progressDraft ?? String(task.progress),
        attrs: {
          "data-inline-progress-input": task.id,
          min: "0",
          max: "100",
          step: "1",
        },
        on: {
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (isImeComposing(kb)) return;
            if (kb.key === "Escape") {
              committed = true;
              cancelCellEdit(kb, "progress");
            } else if (kb.key === "Enter") {
              kb.preventDefault();
              commitProgress(true);
            }
          },
          input: () => { state.progressDraft = progressInput.value; },
          blur: event => {
            // DOM replacement can fire blur while the old input is still connected.
            // Leave the draft for its replacement, including an empty numeric input.
            if ((event as FocusEvent).relatedTarget) commitProgress(false);
            else queueMicrotask(() => {
              if (progressInput.isConnected && state.editingProgressTaskId === task.id) commitProgress(false);
            });
          },
        },
      });
      scheduleFocus(progressInput);
      progressCellContent = progressInput;
    } else {
      progressCellContent = progressTrigger(task.progress);
    }
  }
  return progressCellContent;
}
