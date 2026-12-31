import { submissionKey } from "../submission-key.js";
import { isTaskCompleted } from "@prood/domain";
import { completionMark } from "../task-completion.js";
import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId, UserId } from "@prood/domain";
import { createTask, listProjectTasks } from "../api.js";
import { el } from "../dom.js";
import { updateTaskLinks } from "./related-summary.js";
import { calendar, searchPicker } from "./quick-fields.js";
import { loadProjectMembersCached } from "../task-api.js";
import { isImeComposing } from "../ime.js";
import type { TaskPaneSectionHost } from "./types.js";

/** Manages child subtasks loading, rendering, quick creation, and move guards. */
export class TaskPaneSubtasksSection {
  private subtasks: TaskDto[] = [];
  private subtasksLoaded = false;
  private subtasksSeq = 0;
  private subtaskTitleDraft = "";
  private dueOn = "";
  private assigneeId: UserId | null = null;
  private syncFields?: () => void;
  private creatingSubtask = false;

  constructor(private readonly host: TaskPaneSectionHost) {}

  hasUnsavedChanges(): boolean {
    return this.subtaskTitleDraft.trim() !== "" || !!this.dueOn || !!this.assigneeId || this.creatingSubtask;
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
    this.assigneeId = null;
    this.syncFields = undefined;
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

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-subtasks]");
    if (!hostEl) return;
    this.host.onSectionMetaChanged?.();
    if (!this.subtasksLoaded) {
      hostEl.replaceChildren();
      return;
    }
    updateTaskLinks(hostEl,
      this.subtasks.map((subtask) =>
        el(
          "button",
          {
            type: "button",
            cls: "prood-task-pane-subtask",
            attrs: { "data-task-pane-subtask": subtask.id },
            on: { click: () => (this.host.opts.onOpenRelated ?? this.host.opts.onOpenTask)(subtask.id) },
          },
          completionMark(isTaskCompleted(subtask), this.host.t),
          subtask.issueKey
            ? el("code", { cls: "prood-key-badge", text: subtask.issueKey })
            : null,
          el("span", { cls: "prood-subtask-name", text: subtask.title }),
          subtask.dueOn ? el("time", { text: subtask.dueOn, attrs: { datetime: subtask.dueOn } }) : null,
          subtask.assigneeDisplayName ? el("span", {
            cls: "prood-subtask-avatar", text: [...subtask.assigneeDisplayName][0],
            attrs: { title: subtask.assigneeDisplayName, "aria-label": subtask.assigneeDisplayName },
          }) : null,
        ),
      ),
    );
  }

  renderForm(): HTMLFormElement {
    const t = this.host.t;
    // Child creation is independent of the parent's background save.
    const moving = this.host.isMoving();
    const input = el("input", {
      id: "prood-task-pane-subtask-title",
      cls: "prood-input",
      type: "text",
      val: this.subtaskTitleDraft,
      disabled: this.creatingSubtask || moving,
      placeholder: t("taskPane.addSubtask"),
      attrs: { "data-task-pane-subtask-title": true, "aria-label": t("taskPane.subtaskTitle") },
      on: {
        keydown: raw => {
          const key = raw as KeyboardEvent;
          if (key.key !== "Escape" || isImeComposing(key) || !this.hasUnsavedChanges()) return;
          key.preventDefault();
          key.stopPropagation();
          input.value = "";
          this.subtaskTitleDraft = "";
          this.clearFields();
        },
        input: () => {
          this.subtaskTitleDraft = input.value;
        },
      },
    });
    const due = el("input", { type: "hidden", val: this.dueOn });
    const person = el("select", { attrs: { hidden: true } });
    const dateButton = el("button", {
      type: "button", disabled: this.creatingSubtask || moving, cls: "prood-subtask-date",
      attrs: { "data-subtask-date": true, "aria-haspopup": "dialog" },
      on: { click: () => calendar(this.host, dateButton, due) },
    });
    const personButton = el("button", {
      type: "button", disabled: this.creatingSubtask || moving, cls: "prood-subtask-person",
      attrs: { "data-subtask-person": true, "aria-haspopup": "dialog" },
      on: { click: () => searchPicker(this.host, person, t("taskPane.assignee"), true, personButton) },
    });
    const sync = () => {
      due.value = this.dueOn;
      person.value = this.assigneeId ?? "";
      const name = this.assigneeId ? person.selectedOptions[0]?.text ?? "" : "";
      dateButton.textContent = this.dueOn;
      personButton.textContent = [...name][0] ?? "";
      dateButton.title = t("taskPane.dueOn") + (this.dueOn ? " · " + this.dueOn : "");
      personButton.title = t("taskPane.assignee") + (name ? " · " + name : "");
      dateButton.setAttribute("aria-label", dateButton.title);
      personButton.setAttribute("aria-label", personButton.title);
    };
    this.syncFields = sync;
    sync();
    due.addEventListener("change", () => { this.dueOn = due.value; sync(); });
    person.addEventListener("change", () => { this.assigneeId = (person.value || null) as UserId | null; sync(); });
    const projectId = this.host.getProject().id;
    void loadProjectMembersCached(projectId).then(members => {
      if (this.host.isDestroyed() || this.host.getProject().id !== projectId || this.syncFields !== sync) return;
      person.replaceChildren(el("option", { val: "", text: t("taskPane.unassigned") }),
        ...members.filter(member => member.assignable).map(member => el("option", {
          val: member.userId, text: member.displayName, attrs: { "data-email": member.email },
        })));
      sync();
    });
    const button = el("button", {
      type: "submit",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.creatingSubtask || moving,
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
            if (!title || !this.host.canWrite() || this.host.isDeleted() || this.host.isMoving() || this.creatingSubtask) return;
            const keepFocus = document.activeElement === input;
            this.creatingSubtask = true;
            this.setDisabled(true);
            button.textContent = t("taskPane.addingSubtask");
            const parentSectionId = this.host.getState()?.task.sectionId ?? null;
            const project = this.host.getProject();
            const payload = {
              title,
              ...(this.dueOn ? { dueOn: this.dueOn } : {}),
              ...(this.assigneeId ? { assigneeId: this.assigneeId } : {}),
              parentTaskId: this.host.opts.taskId,
              ...(parentSectionId ? { sectionId: parentSectionId } : {}),
            };
            const submission = submissionKey("pane-subtask",
              [this.host.opts.currentUserId, project.workspaceId, project.id, payload]);
            void createTask(project.id, { ...payload, idempotencyKey: submission.key }).then((res) => {
              submission.settle(res);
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
              this.setDisabled(locked || this.host.isMoving());
              if (keepFocus && document.activeElement === document.body) activeInput?.focus({ preventScroll: true });
              if (activeButton) {
                activeButton.textContent = t("taskPane.addSubtask");
              }
              if (!res.ok) {
                this.host.setError(t("error.generic"));
                this.host.renderBanners();
                return;
              }
              if (this.subtaskTitleDraft === submittedRaw) {
                this.subtaskTitleDraft = "";
                this.clearFields();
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
      input, due, person, dateButton, personButton, button,
    );
  }

  private clearFields(): void {
    this.dueOn = "";
    this.assigneeId = null;
    this.syncFields?.();
  }

  setDisabled(disabled: boolean): void {
    for (const control of this.host.element.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>(
      "[data-subtask-add], [data-task-pane-subtask-form] :is(input, button, select)",
    )) control.disabled = disabled || this.creatingSubtask;
  }
}
