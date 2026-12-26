import type { TaskDto } from "@prood/contracts";
import { el } from "../dom.js";
import { clearEditModes, type ListViewLocalState, type RunListMutation, type TaskListViewOptions } from "./state.js";
import { renderTitleEditor } from "./title-editor.js";
import { renderDateEditors } from "./date-editors.js";
import { renderAssigneeEditor, renderProgressEditor, renderStatusEditor } from "./field-editors.js";
import type { RowCellContent } from "./row-cells.js";
import type { statusChoices } from "../single-select.js";

type Stages = ReturnType<typeof statusChoices>;

interface EditHost {
  opts: TaskListViewOptions;
  state: ListViewLocalState;
  canWrite: boolean;
  stages: Stages;
  showProgressColumn: boolean;
  runMutation: RunListMutation;
  resolveTaskVersion: (task: TaskDto) => number;
  rerenderContainer: (focusSelector?: string) => void;
}

export function createInlineEditors(host: EditHost) {
  const { state, rerenderContainer, stages, opts } = host;
  const statusById = new Map(stages.map(stage => [stage.id, stage]));
  return (task: TaskDto, effectivelyCompleted: boolean) => {
    function editValue(
      field: "assignee" | "due",
      value: string,
      label: string,
      beginEdit: () => void,
    ): HTMLButtonElement {
      return el("button", {
        type: "button",
        cls: "prood-list-edit-value",
        text: value,
        attrs: { [`data-inline-edit-${field}`]: task.id, "aria-label": `${label}: ${value}`, title: field === "assignee" && value !== "—" ? value : label },
        on: {
          click: () => {
            clearEditModes(state);
            beginEdit();
            rerenderContainer();
          },
        },
      });
    }

    function cancelCellEdit(event: KeyboardEvent, field: "title" | "assignee" | "due" | "status" | "start" | "progress") {
      event.preventDefault();
      event.stopPropagation();
      clearEditModes(state);
      rerenderContainer(`[data-inline-edit-${field}="${task.id}"]`);
    }

    const context = {
      ...host, task, effectivelyCompleted, statusById, editValue, cancelCellEdit,
      project: opts.project, t: opts.i18n.t,
    };
    const titleText = renderTitleEditor(context);
    const content: RowCellContent = {
      status: renderStatusEditor(context),
      assignee: renderAssigneeEditor(context),
      ...renderDateEditors(context),
      progress: renderProgressEditor(context),
    };
    return { titleText, content };
  };
}

export interface EditContext extends EditHost {
  task: TaskDto;
  effectivelyCompleted: boolean;
  statusById: ReadonlyMap<Stages[number]["id"], Stages[number]>;
  project: TaskListViewOptions["project"];
  t: TaskListViewOptions["i18n"]["t"];
  editValue: (field: "assignee" | "due", value: string, label: string, begin: () => void) => HTMLButtonElement;
  cancelCellEdit: (event: KeyboardEvent, field: "title" | "assignee" | "due" | "status" | "start" | "progress") => void;
}
