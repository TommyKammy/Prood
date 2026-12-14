import type { ProjectDto, TaskDto, TaskPlacementDto } from "@prood/contracts";
import { isTaskCompleted } from "@prood/domain";
import { el } from "./dom.js";
import type { CompletionFeedback } from "./completion-feedback.js";
import type { I18nInstance } from "./i18n/messages.js";
import { updateTask } from "./task-api.js";

export function completionSummary(project: ProjectDto, tasks: readonly TaskDto[],
  placements: readonly TaskPlacementDto[], { t, formatTaskCount }: I18nInstance) {
  const categories = new Map(project.statuses.map(status => [status.id, status.category]));
  const total = tasks.length + placements.length;
  const count = tasks.filter(task =>
    isTaskCompleted(task, task.statusId ? categories.get(task.statusId) ?? null : null)
  ).length + placements.filter(item => item.completed).length;
  return el("p", {
    cls: "prood-count",
    attrs: { "data-task-count": String(total) },
    text: count ? t("complete.summary", { count, total }) : formatTaskCount(total),
  });
}

/** Completion may come from either a timestamp or a Done status. */
export function projectCompletion(project: ProjectDto, version = (task: TaskDto) => task.version,
  feedback?: CompletionFeedback, filtered = false) {
  const categories = new Map(project.statuses.map(status => [status.id, status.category]));
  const reopen = [...project.statuses].sort((a, b) => a.position - b.position)
    .find(status => status.category !== "done");
  return (task: TaskDto) => {
    const category = task.statusId ? categories.get(task.statusId) ?? null : null;
    const completed = isTaskCompleted(task, category);
    const save = () => updateTask(task.id, {
      completedAt: completed ? null : new Date().toISOString(),
      ...(category === "done" ? { statusId: reopen?.id ?? null } : {}),
      expectedVersion: version(task),
    });
    return {
      completed,
      reopen: category === "done" ? reopen?.name : undefined,
      toggle: () => feedback ? feedback.run(task, save, {
        filtered,
        retry: () => document.querySelector<HTMLButtonElement>(`button[data-completion-id="${task.id}"][aria-pressed="${completed}"]:not([data-task-pane-complete-toggle])`)?.click(),
      }) : save(),
    };
  };
}

export function completionMark(done: boolean, t: I18nInstance["t"]) {
  return el("span", { cls: "prood-check" + (done ? " is-completed" : ""),
    attrs: { role: "img", "aria-label": t(done ? "filter.completionCompleted" : "filter.completionIncomplete") } });
}

export function completionControl(task: TaskDto, state: ReturnType<ReturnType<typeof projectCompletion>>,
  t: I18nInstance["t"], attr: string, click?: () => void) {
  if (!click) return completionMark(state.completed, t);
  const label = task.approvalStatus === "pending" ? t("complete.approval") :
    state.reopen ? t("complete.backTo", { name: state.reopen }) :
      t(state.completed ? "list.markIncomplete" : "list.markComplete");
  return el("button", {
    cls: "prood-check" + (state.completed ? " is-completed" : ""),
    attrs: { [attr]: task.id, "data-completion-id": task.id, "aria-pressed": String(state.completed),
      "aria-label": label + " · " + task.title, title: label },
    on: { click: e => {
      e.stopPropagation();
      if ((e.currentTarget as HTMLElement).getAttribute("aria-busy") !== "true") click();
    } },
  });
}
