import type { PersonalTaskPriority, TaskDto } from "@prood/contracts";
import { el, fieldGroup } from "../dom.js";
import { getTask, setPersonalPriority } from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

export class PersonalPriorityField {
  // null is a confirmed "unset". undefined must never be used as an expected value.
  private value: PersonalTaskPriority | null | undefined;
  private generation = 0;
  private saving = false;
  private loading = false;
  private conflict = false;
  private failed = false;

  constructor(private readonly host: TaskPaneSectionHost) {}

  hasPendingMutation() { return this.saving; }

  initialize(value: PersonalTaskPriority | null | undefined) {
    this.generation++;
    this.loading = this.conflict = this.failed = false;
    this.value = value;
  }

  revoke() {
    this.initialize(undefined);
    this.host.element.querySelector(".prood-quick-priority")?.remove();
  }

  // Reassignment is authoritative even when the main form is kept for conflict resolution.
  observe(task: TaskDto) {
    if (task.assigneeId !== this.host.opts.currentUserId ||
        task.effectiveProjectId !== this.host.getProject().id) this.revoke();
  }

  private async refresh(task: TaskDto) {
    if (this.loading || this.host.isDeleted() || !this.host.canWrite()) return;
    const seq = ++this.generation;
    this.loading = true;
    this.failed = false;
    this.value = undefined;
    this.sync();
    const result = await getTask(task.id);
    if (seq !== this.generation || this.host.isDestroyed() || this.host.isDeleted()) return;
    this.loading = false;
    if (result.ok) {
      if (result.data.task.effectiveProjectId !== task.effectiveProjectId ||
          result.data.task.assigneeId !== this.host.opts.currentUserId ||
          result.data.personalPriority === undefined) return this.revoke();
      this.value = result.data.personalPriority;
    } else if ([401, 403, 404].includes(result.status)) {
      return this.revoke();
    } else {
      this.failed = true;
    }
    this.sync();
  }

  private sync(root = this.host.element.querySelector(".prood-quick-priority")) {
    const select = root?.querySelector<HTMLSelectElement>("[data-quick-priority]");
    if (!root || !select) return;
    select.disabled = this.saving || this.value === undefined || !this.host.canWrite() || this.host.isDeleted();
    select.value = this.value ?? "";
    select.dataset.quickPriority = select.value;
    select.options[0]!.text = this.host.t(this.loading ? "auth.loading" : "taskPane.dateUnset");
    const message = root.querySelector<HTMLElement>("[data-priority-error]")!;
    message.hidden = !this.failed && !this.conflict;
    message.textContent = message.hidden ? "" : this.host.t(
      this.failed ? "error.generic" : "taskPane.quick.changed",
    );
    root.querySelector<HTMLElement>("[data-priority-retry]")!.hidden = !this.failed || this.value !== undefined;
  }

  render(task: TaskDto) {
    const { opts, t } = this.host;
    const project = this.host.getProject();
    if (!opts.currentUserId || opts.currentUserId !== task.assigneeId || !this.host.canWrite() ||
        project.archivedAt || this.host.isDeleted()) {
      this.initialize(undefined);
      return null;
    }
    const id = "prood-task-pane-priority";
    const select = el("select", {
      id, cls: "prood-select", disabled: true,
      attrs: { "data-quick-priority": "", "aria-describedby": id + "-error" },
    }, el("option", { val: "", text: t("taskPane.dateUnset") }),
    ...(["high", "medium", "low"] as const).map(key => el("option", {
      val: key, text: t(`workbench.myTasks.${key}`),
    })));
    const field = fieldGroup(id, t("taskPane.quick.priority"), select, "prood-field prood-quick-priority");
    field.append(
      el("small", { id: id + "-error", attrs: { "data-priority-error": true, role: "alert", hidden: true } }),
      el("button", {
        cls: "prood-link-btn", text: t("workbench.retry"),
        attrs: { "data-priority-retry": true, hidden: true },
        on: { click: () => void this.refresh(task) },
      }),
    );
    if (this.value === undefined && !this.saving && !this.failed && !this.loading) void this.refresh(task);
    this.sync(field);
    select.addEventListener("change", async () => {
      if (select.disabled || this.saving || this.value === undefined || !this.host.canWrite() || this.host.isDeleted()) return;
      const priority = (select.value || null) as PersonalTaskPriority | null;
      const seq = ++this.generation;
      this.saving = select.disabled = true;
      try {
        const res = await setPersonalPriority(project.workspaceId, task.id, { priority, expectedPriority: this.value });
        if (this.host.isDestroyed() || seq !== this.generation || this.host.isDeleted()) return;
        this.failed = this.conflict = false;
        if (res.ok) {
          this.value = res.data.priority;
          opts.onPrioritySaved?.();
        } else if (res.status === 409) {
          this.conflict = true;
          await this.refresh(task);
        } else if ([401, 403, 404].includes(res.status)) {
          this.revoke();
        } else {
          this.failed = true;
        }
      } finally {
        this.saving = false;
        if (!this.host.isDestroyed()) {
          this.sync();
          if (this.value === undefined && !this.failed && !this.loading &&
              this.host.element.querySelector("[data-quick-priority]")) void this.refresh(task);
          this.host.onMutationSettled?.();
        }
      }
    });
    return field;
  }
}
