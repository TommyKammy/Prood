import { isTaskCompleted } from "@prood/domain";
import { completionMark } from "../task-completion.js";
import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { createTask, listProjectTasks } from "../api.js";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import type { TaskPaneSectionHost } from "./types.js";

/** Manages child subtasks loading, rendering, quick creation, and move guards. */
export class TaskPaneSubtasksSection {
  private subtasks: TaskDto[] = [];
  private subtasksLoaded = false;
  private subtasksSeq = 0;
  private subtaskTitleDraft = "";
  private creatingSubtask = false;

  constructor(private readonly host: TaskPaneSectionHost) {}

  hasUnsavedChanges(): boolean {
    return this.subtaskTitleDraft.trim() !== "" || this.creatingSubtask;
  }

  hasPendingMutation(): boolean {
    return this.creatingSubtask;
  }

  hasSubtask(taskId: TaskPublicId): boolean {
    return this.subtasks.some((subtask) => subtask.id === taskId);
  }

  resetForProjectChange(): void {
    this.subtasksSeq += 1;
    this.subtasks = [];
    this.subtasksLoaded = false;
  }

  applyFromList(tasks: readonly TaskDto[]): void {
    this.subtasksSeq += 1;
    this.subtasksLoaded = true;
    this.subtasks = tasks
      .filter((item) => item.parentTaskId === this.host.opts.taskId)
      .sort((a, b) =>
        a.sortOrder === b.sortOrder
          ? a.id < b.id
            ? -1
            : 1
          : a.sortOrder < b.sortOrder
            ? -1
            : 1,
      );
    this.render();
  }

  async load(): Promise<void> {
    if (!this.host.getState()) return;
    const seq = ++this.subtasksSeq;
    const projectId = this.host.getProject().id;
    const res = await listProjectTasks(projectId);
    if (
      this.host.isDestroyed() ||
      !this.host.getState() ||
      seq !== this.subtasksSeq ||
      this.host.getProject().id !== projectId
    ) {
      return;
    }
    this.applyFromList(res.ok ? res.data.tasks : []);
  }

  related() { return this.subtasks; }

  getCount(): number {
    return this.subtasks.length;
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-subtasks]");
    if (!hostEl) return;
    this.host.onSectionMetaChanged?.();
    if (!this.subtasksLoaded) {
      hostEl.replaceChildren();
      return;
    }
    if (this.subtasks.length === 0) {
      hostEl.replaceChildren(
        el("p", {
          cls: "prood-count",
          text: this.host.t("taskPane.subtasksEmpty"),
        }),
      );
      return;
    }
    hostEl.replaceChildren(
      ...this.subtasks.map((subtask) =>
        el(
          "button",
          {
            type: "button",
            cls: "prood-task-pane-subtask",
            attrs: { "data-task-pane-subtask": subtask.id },
            on: { click: () => (this.host.opts.onOpenRelated ?? this.host.opts.onOpenTask)(subtask.id) },
          },
          completionMark(isTaskCompleted(subtask, this.host.getProject().statuses.find(s => s.id === subtask.statusId)?.category ?? null), this.host.t),
          subtask.issueKey
            ? el("code", { cls: "prood-key-badge", text: subtask.issueKey })
            : null,
          el("span", { text: subtask.title }),
        ),
      ),
    );
  }

  renderForm(): HTMLFormElement {
    const t = this.host.t;
    const saving = this.host.isSaving();
    const input = el("input", {
      id: "prood-task-pane-subtask-title",
      cls: "prood-input",
      type: "text",
      val: this.subtaskTitleDraft,
      disabled: this.creatingSubtask || saving,
      placeholder: "＋ " + t("taskPane.addSubtask"),
      attrs: { "data-task-pane-subtask-title": true, "aria-label": t("taskPane.subtaskTitle") },
      on: {
        keydown: raw => {
          const key = raw as KeyboardEvent;
          if (key.key !== "Escape" || isImeComposing(key) || !input.value) return;
          key.preventDefault();
          key.stopPropagation();
          input.value = "";
          this.subtaskTitleDraft = "";
        },
        input: () => {
          this.subtaskTitleDraft = input.value;
        },
      },
    });
    const button = el("button", {
      type: "submit",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.creatingSubtask || saving,
      attrs: { "data-task-pane-subtask-create": true },
      text: this.creatingSubtask
        ? t("taskPane.addingSubtask")
        : t("taskPane.addSubtask"),
    });
    return el(
      "form",
      {
        cls: "prood-task-pane-row",
        attrs: { "data-task-pane-subtask-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            const submittedRaw = input.value;
            const title = submittedRaw.trim();
            if (!title || this.host.isSaving() || this.creatingSubtask) return;
            const keepFocus = document.activeElement === input;
            this.creatingSubtask = true;
            input.disabled = true;
            button.disabled = true;
            button.textContent = t("taskPane.addingSubtask");
            const parentSectionId = this.host.getState()?.task.sectionId ?? null;
            void createTask(this.host.getProject().id, {
              title,
              parentTaskId: this.host.opts.taskId,
              ...(parentSectionId ? { sectionId: parentSectionId } : {}),
            }).then((res) => {
              this.creatingSubtask = false;
              this.host.onMutationSettled?.();
              if (this.host.isDestroyed()) return;
              const activeInput = this.host.element.querySelector<HTMLInputElement>(
                "[data-task-pane-subtask-title]",
              );
              const activeButton =
                this.host.element.querySelector<HTMLButtonElement>(
                  "[data-task-pane-subtask-create]",
                );
              const locked = !this.host.canWrite() || this.host.isDeleted();
              if (activeInput) {
                activeInput.disabled = locked;
                if (keepFocus && document.activeElement === document.body) activeInput.focus({ preventScroll: true });
              }
              if (activeButton) {
                activeButton.disabled = locked;
                activeButton.textContent = t("taskPane.addSubtask");
              }
              if (!res.ok) {
                this.host.setError(t("error.generic"));
                this.host.renderBanners();
                return;
              }
              if (this.subtaskTitleDraft === submittedRaw) {
                this.subtaskTitleDraft = "";
                if (activeInput) activeInput.value = "";
              }
              this.host.setNotice(t("taskPane.subtaskAdded"));
              this.host.opts.onSubtaskCreated(res.data.task);
              void this.load();
              this.host.renderBanners();
            });
          },
        },
      },
      input,
      button,
    );
  }

  setDisabled(disabled: boolean): void {
    const subInput = this.host.element.querySelector<HTMLInputElement>(
      "[data-task-pane-subtask-title]",
    );
    const subButton = this.host.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-subtask-create]",
    );
    const subDisabled = disabled || this.creatingSubtask;
    if (subInput) subInput.disabled = subDisabled;
    if (subButton) subButton.disabled = subDisabled;
  }
}
