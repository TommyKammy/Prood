import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import type { MessageKey } from "../i18n/messages.js";
import { el } from "../dom.js";
import type { TaskPaneDependenciesSection } from "./dependencies-section.js";
import type { TaskPaneSectionHost } from "./types.js";

export function renderRelatedSummary(
  host: TaskPaneSectionHost, task: TaskDto, dependencies: TaskPaneDependenciesSection,
  children: readonly TaskDto[], pending: boolean,
) {
  const { opts, t, element } = host;
  const warnings = element.querySelector("[data-quick-alerts]");
  const links = element.querySelector("[data-quick-links]");
  if (!warnings || !links) return;
  const open = opts.onOpenRelated ?? opts.onOpenTask;
  const notices: HTMLElement[] = [];
  const rows: HTMLElement[] = [];
  const row = (id: TaskPublicId, title: string, label: MessageKey, completed?: boolean) => {
    rows.push(el("button", {
      cls: "prood-quick-link", attrs: { "data-quick-related": id },
      on: { click: () => open(id) },
    }, el("span", { cls: "prood-quick-check", text: completed ? "✓" : "",
      attrs: { "data-complete": String(!!completed), "aria-hidden": "true" } }),
    el("span", { text: title }), el("small", { text: t(label) }), "›"));
  };
  for (const item of dependencies.related()) {
    if (!item.title) continue;
    row(item.id, item.title, item.before ? "taskPane.quick.before" : "taskPane.quick.after", item.completed);
    if (item.before && item.completed === false) {
      notices.push(el("button", { cls: "prood-quick-alert", attrs: { "data-quick-blocked": item.id },
        on: { click: () => open(item.id) } },
        el("strong", { text: t("taskPane.quick.blocker") }), el("span", { text: item.title }), "›"));
    }
  }
  const done = new Set(host.getProject().statuses.filter(s => s.category === "done").map(s => s.id));
  for (const child of children) {
    row(child.id, child.title, "taskPane.quick.child", !!child.completedAt || !!child.statusId && done.has(child.statusId));
  }
  const parent = task.parentTaskId && opts.getTasks?.().find(item => item.id === task.parentTaskId);
  if (parent) row(parent.id, parent.title, "taskPane.parentTask", !!parent.completedAt || !!parent.statusId && done.has(parent.statusId));
  if (pending) {
    notices.push(el("button", { cls: "prood-quick-alert", text: t("taskPane.quick.approval") + " ›",
      attrs: { "data-quick-approval": true }, on: { click: () => {
        const requests = element.querySelector<HTMLDetailsElement>("[data-pane-group=requests]");
        if (requests) {
          requests.open = true;
          requests.querySelector("summary")?.focus();
          requests.scrollIntoView({ block: "center" });
        }
      } } }));
  }
  // Replacing an unchanged button between pointerdown and pointerup cancels
  // the click. Other sections finish loading independently of these rows.
  const update = (root: Element, nodes: HTMLElement[]) => {
    nodes.forEach((node, index) => {
      const previous = root.children[index];
      if (!previous) root.append(node);
      else if (!previous.isEqualNode(node)) {
        const focused = previous === document.activeElement;
        previous.replaceWith(node);
        if (focused) node.focus({ preventScroll: true });
      }
    });
    while (root.children.length > nodes.length) root.lastElementChild!.remove();
  };
  update(warnings, notices);
  update(links, rows.length ? [el("h2", { cls: "prood-view-subtitle", text: t("taskPane.quick.related") + "  " + rows.length }), ...rows] : []);
}
