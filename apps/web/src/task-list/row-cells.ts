import type { CustomFieldDefinitionDto, TaskDto } from "@prood/contracts";
import { createCopyControl } from "../clipboard.js";
import { el } from "../dom.js";
import type { Column } from "./column-layout.js";

export interface RowCellContent {
  status: HTMLElement;
  assignee: string | HTMLElement;
  startOn: string | HTMLElement;
  dueOn: string | HTMLElement;
  progress: HTMLElement | null;
}

export function renderRowCells(
  task: TaskDto,
  columns: readonly Column[],
  content: RowCellContent,
  options: {
    sectionName: string;
    canWrite: boolean;
    overdue: boolean;
    copyLabel: string;
    custom: (field: CustomFieldDefinitionDto) => HTMLElement;
  },
) {
  return columns.map(({ id, name, field }) => {
    if (field) return options.custom(field);
    const attrs = { "data-label": name };
    function cell(key: keyof RowCellContent, attribute: string, value: string | null) {
      const cls = key === "progress" ? "prood-progress-cell" : "prood-col-nowrap";
      return el("td", {
        cls: (options.canWrite ? "prood-inline-cell " : "") + cls +
          (key === "dueOn" && options.overdue ? " prood-due-overdue" : ""),
        attrs: { ...attrs, [attribute]: value ?? "" },
      }, content[key]);
    }
    switch (id) {
      case "issueKey": {
        const key = task.issueKey;
        const targetId = `key-${task.id}`;
        return el("td", { attrs: { ...attrs, "data-list-key-column": true } },
          key ? el("div", { cls: "prood-id-cell" },
            el("code", { id: targetId, cls: "prood-key-badge", attrs: { "data-task-key": key }, text: key }),
            createCopyControl({ targetId, buttonText: options.copyLabel, screenReaderSuffix: key, copyKind: "key" }),
          ) : "—");
      }
      case "section":
        return el("td", { attrs: { ...attrs, "data-task-section": task.sectionId ?? "" }, text: options.sectionName });
      case "status": return cell(id, "data-task-status", task.statusId);
      case "assignee": return cell(id, "data-task-assignee", task.assigneeId);
      case "startOn": return cell(id, "data-task-start", task.startOn);
      case "dueOn": return cell(id, "data-task-due", task.dueOn);
      case "progress": return cell(id, "data-task-progress-cell", String(task.progress));
    }
  });
}
