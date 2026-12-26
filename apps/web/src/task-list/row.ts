import type { TaskDto } from "@prood/contracts";
import { el, type ElOptions } from "../dom.js";
import { approvalBadge, makeSvgIcon, milestoneBadge, type TaskListViewOptions } from "./state.js";

export function renderTaskRow(task: TaskDto, options: {
  t: TaskListViewOptions["i18n"]["t"];
  depth: number;
  completed: boolean;
  highlighted: boolean;
  canWrite: boolean;
  draggable: boolean;
  searchOpen: boolean;
  collapsed: boolean;
  childCount: number;
  toggleChildren: () => void;
  addChild?: () => void;
  open?: () => void;
  on: ElOptions["on"];
  completion: HTMLElement;
  menu: HTMLElement;
  titleText: HTMLElement;
  cells: (HTMLElement | undefined)[];
  columnTools: boolean;
}) {
  const { t, depth, completed, canWrite, draggable, collapsed, childCount, titleText } = options;
  const selectLabel = t("bulk.selectTask", { title: task.title });
  const rowLabel = t("aria.taskRow", { title: task.title });
  const countLabel = t("list.subtaskCount", { count: childCount });
  const toggle = childCount ? el("button", {
    cls: "prood-icon-btn",
    attrs: {
      "data-subtask-toggle": task.id, disabled: options.searchOpen, title: countLabel,
      "aria-expanded": String(!collapsed),
      "aria-label": collapsed ? t("list.expandSubtasks") : t("list.collapseSubtasks"),
    },
    on: { click: options.toggleChildren },
  }, makeSvgIcon(collapsed ? "M6 4l4 4-4 4" : "M4 6l4 4 4-4")) : null;
  const leading = el("td", {
    cls: "prood-list-leading-cell",
    attrs: canWrite ? { "data-list-gutter": task.id, title: selectLabel } : {},
  }, el("span", { cls: "prood-leading-controls" },
    canWrite ? el("span", {
      cls: "prood-list-grip",
      attrs: { "data-list-grip": task.id, title: draggable ? t("list.dragToMove") : selectLabel },
      text: draggable ? "⠿" : "",
    }) : null, toggle, options.completion));
  const content = el("div", { cls: "prood-list-title-content" },
    milestoneBadge(task, t), titleText, approvalBadge(task, t),
    toggle ? el("button", {
      cls: "prood-list-child-count", disabled: options.searchOpen,
      attrs: { "data-subtask-count": task.id, "data-count": childCount, "aria-label": countLabel,
        "aria-expanded": String(!collapsed) },
      on: { click: () => toggle.click() },
    }) : null);
  const actions = el("span", { cls: "prood-row-actions" },
    options.addChild ? el("button", {
      cls: "prood-icon-btn prood-list-subtask-add",
      attrs: { "data-inline-add-subtask": task.id, "aria-label": t("taskPane.addSubtask"), title: t("taskPane.addSubtask") },
      on: { click: options.addChild },
    }) : null,
    options.menu,
    options.open ? el("button", {
      cls: "prood-icon-btn prood-list-open",
      attrs: { "data-list-open-task": task.id, "aria-label": rowLabel, title: rowLabel },
      on: { click: options.open },
    }) : null);
  const title = el("th", {
    cls: depth ? "prood-col-title prood-subtask-title-cell" : "prood-col-title",
    attrs: { scope: "row" },
  }, el("div", { cls: "prood-list-title-line" }, content, actions));
  if (depth) title.style.paddingInlineStart = `${depth * 1.25}rem`;
  return el("tr", {
    cls: [options.highlighted && "prood-row-highlight", depth > 0 && "prood-subtask-row"].filter(Boolean).join(" "),
    attrs: {
      "data-task-row": task.id, "data-task-depth": depth, "data-completed": String(completed),
      "data-task-kind": task.taskKind,
      ...(task.sectionId ? { "data-task-section-id": task.sectionId } : {}),
      ...(draggable ? { draggable: "true" } : {}),
      ...(options.open ? { tabindex: 0, "aria-label": rowLabel } : {}),
    },
    on: options.on,
  }, leading, title, ...options.cells, options.columnTools && el("td", { cls: "prood-cf-end" }));
}
