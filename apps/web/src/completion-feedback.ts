import type { TaskDto, TaskResponse, UpdateTaskRequest } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import type { ApiCallResult } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { updateTask } from "./task-api.js";

type Result = ApiCallResult<TaskResponse>;
interface CompletionHost {
  scope(): string;
  i18n(): I18nInstance;
  dirty(id: TaskPublicId): boolean;
  refresh(): void;
  open(id: TaskPublicId): void;
}

// One per shell. A delayed response must never offer an action in a different workspace.
export class CompletionFeedback {
  private readonly pending = new Set<TaskPublicId>();
  private readonly flashes = new Map<TaskPublicId, number>();
  private toast?: HTMLElement;
  private toastLayer?: HTMLElement;
  private paneLayer: HTMLElement | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private scope = "";
  private epoch = 0;
  constructor(private readonly host: CompletionHost) {}

  reset() {
    this.epoch++;
    this.pending.clear();
    this.flashes.clear();
    this.dismiss();
    this.scope = this.host.scope();
  }
  sync() {
    if (this.scope !== this.host.scope()) this.reset();
    for (const id of this.pending) if (!this.flashes.has(id)) this.paint(id, true);
    // Replacing a row during a refresh must not restart or truncate its check animation.
    for (const [id, start] of this.flashes) this.animate(id, start);
  }
  setPaneLayer(pane: HTMLElement | null): void {
    this.paneLayer = pane;
    this.placeToast();
  }
  private placeToast() {
    const toast = this.toast;
    if (!toast) return;
    if (!this.paneLayer) {
      if (toast.parentElement !== document.body) document.body.append(toast);
      this.toastLayer?.remove();
      return;
    }
    const layer = this.toastLayer ??= el("div", {
      cls: "prood-task-pane-toast-layer",
    });
    if (toast.parentElement !== layer) layer.append(toast);
    if (layer.parentElement !== this.paneLayer) this.paneLayer.append(layer);
  }
  private animate(id: TaskPublicId, start: number) {
    const elapsed = performance.now() - start;
    if (elapsed >= 230) return;
    for (const node of document.querySelectorAll<HTMLElement>(
      `[data-completion-id="${id}"].is-completed:not(.is-just-completed)`)) {
      node.style.setProperty("--check-delay", -elapsed + "ms");
      node.classList.add("is-just-completed");
      setTimeout(() => node.classList.remove("is-just-completed"), 240 - elapsed);
    }
  }
  private paint(id: TaskPublicId, busy: boolean, completed?: boolean) {
    for (const node of document.querySelectorAll<HTMLElement>(`[data-completion-id="${id}"]`)) {
      node.setAttribute("aria-busy", String(busy));
      if (completed !== undefined) {
        node.classList.toggle("is-completed", completed);
        if (node.hasAttribute("aria-pressed")) node.setAttribute("aria-pressed", String(completed));
        if (!completed) node.classList.remove("is-just-completed");
      }
    }
  }

  private dismiss() {
    clearTimeout(this.timer);
    this.toast?.remove();
    this.toastLayer?.remove();
    this.toast = undefined;
  }
  private notify(message: string, label?: string, action?: () => void) {
    this.dismiss();
    const toast = el("div", { cls: "prood-completion-toast", attrs: { "data-completion-toast": true } },
      el("span", { attrs: { role: "status" }, text: message }),
      action && el("button", { text: label, attrs: { "data-completion-action": true },
        on: { click: () => { this.dismiss(); action(); } } }));
    this.toast = toast;
    this.placeToast();
    const pause = () => clearTimeout(this.timer);
    const resume = () => {
      pause();
      this.timer = setTimeout(() => {
        if (this.toast === toast && !toast.matches(":hover, :focus-within")) this.dismiss();
      }, 8000);
    };
    toast.onmouseenter = pause;
    toast.addEventListener("focusin", pause);
    toast.onmouseleave = resume;
    toast.addEventListener("focusout", resume);
    resume();
  }
  batch(count: number, failed: number) {
    this.notify(this.host.i18n().t("complete.batch", { count, failed }));
  }
  private failure(status: number, retry?: () => void) {
    const { t } = this.host.i18n();
    if (status === 409 || status === 403 || status === 404) {
      this.notify(t(status === 409 ? "complete.conflict" : "error.forbidden"),
        t("complete.refresh"), () => this.host.refresh());
    } else this.notify(t("complete.failed"), t("complete.retry"), retry);
  }

  async move(task: TaskDto, patch: UpdateTaskRequest, restore?: UpdateTaskRequest): Promise<Result> {
    const epoch = this.epoch;
    const result = await updateTask(task.id, { ...patch, expectedVersion: task.version });
    if (result.ok && epoch === this.epoch && result.data.task.version === task.version + 1) {
      const { t } = this.host.i18n();
      this.notify(t("board.moved", { title: task.title }), t("complete.undo"),
        restore && (() => void this.undo(task, result.data.task, restore)));
    }
    return result;
  }

  private async undo(before: TaskDto, after: TaskDto, restore?: UpdateTaskRequest) {
    const { t } = this.host.i18n();
    if (this.host.dirty(before.id) || this.pending.has(before.id)) {
      this.notify(t("taskPane.unsavedBlocked"));
      return;
    }
    const epoch = this.epoch;
    this.flashes.delete(before.id);
    this.pending.add(before.id);
    this.paint(before.id, true);
    const result = await updateTask(before.id, {
      ...(restore ?? { completedAt: before.completedAt }),
      expectedVersion: after.version,
    });
    if (this.epoch !== epoch) return;
    this.pending.delete(before.id);
    this.paint(before.id, false);
    if (!result.ok) {
      this.failure(result.status, () => void this.undo(before, after, restore));
      return;
    }
    this.notify(t(restore ? "board.moveUndone" : "complete.undone"));
    this.host.refresh();
  }

  async run(task: TaskDto, save: () => Promise<Result>, options: {
    pane?: boolean; filtered?: boolean; retry?: () => void; withEdits?: boolean;
  } = {}): Promise<Result> {
    const { t } = this.host.i18n();
    if (this.pending.has(task.id) || (!options.pane && this.host.dirty(task.id))) {
      return { ok: false, status: 0, code: "UNSAVED", messageKey: "taskPane.unsavedBlocked" };
    }
    const epoch = this.epoch;
    const id = task.id;
    this.flashes.delete(id);
    this.pending.add(id);
    this.paint(id, true);
    try {
      const response = await save();
      if (epoch !== this.epoch) return response;
      if (!response.ok) {
        this.failure(response.status, options.retry);
        return response;
      }
      const { task: saved, nextRecurringTask } = response.data;
      const complete = saved.completedAt !== null;
      this.paint(id, false, complete);
      if (complete && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const start = performance.now();
        this.flashes.set(id, start);
        this.animate(id, start);
        setTimeout(() => {
          if (this.flashes.get(id) === start) this.flashes.delete(id);
        }, 240);
        if (options.filtered) await new Promise(resolve => setTimeout(resolve, 220));
        if (epoch !== this.epoch) return response;
      }
      const message = t(complete ? "complete.saved" : "complete.opened", { title: saved.title });
      if (nextRecurringTask) {
        this.notify(message, t("complete.next"), () => this.host.open(nextRecurringTask.id));
      } else if (options.withEdits || task.approvalStatus || saved.approvalStatus ||
          task.statusId !== saved.statusId || task.version + 1 !== saved.version) {
        this.notify(message);
      } else {
        this.notify(message, t("complete.undo"), () => void this.undo(task, saved));
      }
      return response;
    } finally {
      if (epoch === this.epoch) {
        this.pending.delete(id);
        this.paint(id, false);
      }
    }
  }
}
