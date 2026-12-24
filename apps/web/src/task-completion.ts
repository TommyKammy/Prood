import type { TaskDto, TaskPlacementDto } from "@prood/contracts";
import { isTaskCompleted } from "@prood/domain";
import { el } from "./dom.js";
import type { CompletionFeedback } from "./completion-feedback.js";
import type { I18nInstance } from "./i18n/messages.js";
import { updateTask } from "./task-api.js";

export function completionSummary(tasks: readonly TaskDto[],
  placements: readonly TaskPlacementDto[], { t, formatTaskCount }: I18nInstance) {
  const total = tasks.length + placements.length;
  const count = tasks.filter(isTaskCompleted).length + placements.filter(item => item.completed).length;
  return el("p", {
    cls: "prood-count",
    attrs: { "data-task-count": String(total) },
    text: count ? t("complete.summary", { count, total }) : formatTaskCount(total),
  });
}

export function projectCompletion(version = (task: TaskDto) => task.version,
  feedback?: CompletionFeedback, filtered = false) {
  return (task: TaskDto) => {
    const completed = isTaskCompleted(task);
    const save = () => updateTask(task.id, {
      completedAt: completed ? null : new Date().toISOString(),
      expectedVersion: version(task),
    });
    return {
      completed,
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
