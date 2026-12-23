import { calendar, planner } from "./planner.js";
import { personalIds, personalList } from "./personal.js";
import type {
  BulkTaskEditResponse,
  MyTasksResponse,
  PersonalTaskPriority,
  PersonalTaskPriorityResponse,
  ProjectDto,
  TaskDto,
  TaskResponse,
} from "@prood/contracts";
import {
  addDaysToIsoDate,
  canWriteProjectTasks,
  completionWeek,
  getTaskDueWeekBounds,
  isTaskCompleted,
  matchesTaskDueFilter,
  MAX_BULK_TASK_IDS,
  TASK_DUE_QUICK_FILTERS,
  type TaskDueFilter,
  type TaskPublicId,
} from "@prood/domain";
import type { WorkbenchViewOptions } from "./index.js";
import { compareNullableDate, el, request, type ApiResult } from "./shared.js";

type Edit = Pick<TaskDto, "title" | "dueOn">;
export interface MyTasksState {
  due: TaskDueFilter | "";
  completion: Completion;
  group: Group;
  sort: Sort;
}
export interface MyTaskActions {
  myTasksState?: MyTasksState;
  onMyTasksChange?: (value: MyTasksState) => void;
  onAddMyTask?: (dueOn?: string) => void;
  onEditMyTask?: (
    project: ProjectDto, task: TaskDto, change: Edit | "toggle",
  ) => Promise<ApiResult<TaskResponse>>;
  hasUnsavedTask?: (taskId: TaskPublicId) => boolean;
}

type Group = "personal" | "calendar" | "due" | "project" | "none";
type Completion = "completedWeek" | "incomplete" | "completed" | "all";
type Sort = "manual" | "due" | "priority" | "title";
type Priority = PersonalTaskPriority | "";
const rank: Record<Priority, number> = { high: 0, medium: 1, low: 2, "": 3 };
const prefix = "workbench.myTasks.";
const done = (task: TaskDto, project?: ProjectDto) =>
  isTaskCompleted(task, project?.statuses.find(s => s.id === task.statusId)?.category ?? null);

const icons = {
  edit: "m2 14 3.5-1L14 4.5 11.5 2 3 10.5 2 14Zm8-10.5L12.5 6",
  group: "M2 3h12M5 6h7M2 10h12M5 13h7",
  sort: "M5 2v12M2 5l3-3 3 3M11 14V2M8 11l3 3 3-3",
};

function icon(key: keyof typeof icons) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const path = document.createElementNS(ns, "path");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("d", icons[key]);
  svg.append(path);
  return svg;
}

function select<T extends string>(
  key: string, label: string, current: T, values: [T, string][], disabled: boolean,
  change: (value: T) => void,
) {
  const node = el("select", {
    attrs: { "data-my-action": key, "aria-label": label, title: label }, disabled,
  }, ...values.map(([value, text]) => el("option", { text, attrs: { value } })));
  node.value = current;
  node.onchange = () => change(node.value as T);
  return node;
}

function projectName(project?: ProjectDto) {
  if (!project) return null;
  return el("span", { cls: "prood-my-project", attrs: { title: project.name } },
    project.color && el("span", {
      cls: "prood-project-color-dot", attrs: { "data-project-color": project.color, "aria-hidden": true },
    }),
    el("span", { text: project.name }),
  );
}

export class MyTasksList {
  private due: TaskDueFilter | "" = "";
  private completion: Completion = "incomplete";
  private group: Group = "due";
  private sort: Sort = "due";
  private month = "";
  private managing = false;
  private readonly sectionDrafts = new Map<string, string>();
  private asOfDate = "";
  private dragged?: string;
  private rescheduling = false;
  private rescheduleAsOfDate = "";
  private rescheduleDate = "";
  private rescheduleStatus = "";
  private rescheduleError = "";
  private draft: {
    task: TaskDto;
    form: HTMLFormElement;
    changed: () => boolean;
    commit: () => Promise<boolean>;
  } | null = null;
  private dismissPrompt?: () => void;
  private saving = false;
  private error = "";
  private destroyed = false;

  constructor(private redraw: () => void, private reload: () => Promise<void>) {}

  destroy() {
    this.destroyed = true;
    this.dismissPrompt?.();
    this.draft = null;
  }
  addDueOn() { return this.due === "today" ? this.asOfDate : undefined; }
  creationContext() {
    return this.asOfDate ? { due: this.due, completion: this.completion, asOfDate: this.asOfDate } : undefined;
  }

  hasChanges() { return !!this.draft?.changed(); }

  // The shell retries the original navigation only after a successful save or explicit discard.
  confirmLeave({ t }: WorkbenchViewOptions): Promise<boolean> | null {
    const draft = this.draft;
    if (!draft) return null;
    if (this.saving || this.dismissPrompt) return Promise.resolve(false);
    if (!draft.changed()) {
      this.cancelEdit();
      return null;
    }
    return new Promise(resolve => {
      const button = (name: string, primary = false) => el("button", {
        cls: primary ? "prood-btn-primary" : "prood-btn-secondary",
        attrs: { "data-my-leave": name }, text: t(prefix + name),
      });
      const stay = button("continueEditing");
      const discard = button("discard");
      const save = button("saveAndLeave", true);
      const dialog = el("dialog", {
        cls: "prood-project-dialog", attrs: { "aria-labelledby": "my-leave-title", "data-my-leave-dialog": true },
      }, el("h2", { attrs: { id: "my-leave-title" }, text: t(prefix + "leaveTitle") }),
      el("div", { cls: "prood-actions" }, stay, discard, save));
      const finish = async (choice: "stay" | "discard" | "save") => {
        this.dismissPrompt = undefined;
        dialog.close();
        dialog.remove();
        if (this.destroyed || this.draft !== draft) return resolve(false);
        if (choice === "discard") this.cancelEdit();
        const proceed = choice === "discard" || (choice === "save" && await draft.commit());
        if (!proceed) (draft.form.querySelector<HTMLInputElement>("input:invalid")
          ?? draft.form.querySelector<HTMLInputElement>("[data-my-action=title]"))?.focus();
        resolve(proceed);
      };
      this.dismissPrompt = () => void finish("stay");
      dialog.oncancel = e => { e.preventDefault(); this.dismissPrompt?.(); };
      dialog.onkeydown = e => e.stopPropagation();
      stay.onclick = this.dismissPrompt;
      discard.onclick = () => void finish("discard");
      save.onclick = () => void finish("save");
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  private cancelEdit() {
    const id = this.draft?.task.id;
    this.draft = null;
    this.error = "";
    this.redraw();
    if (id) document.querySelector<HTMLElement>(`[data-my-action="edit-${id}"]`)?.focus();
  }

  private readonly toggling = new Set<string>();

  private async toggle(opts: WorkbenchViewOptions, project: ProjectDto, task: TaskDto) {
    if (!opts.onEditMyTask || this.toggling.has(task.id) || this.saving || this.draft) return;
    const checks = Array.from(document.querySelectorAll<HTMLElement>(".prood-my-check"));
    const index = checks.findIndex(node => node.dataset.completionId === task.id);
    const neighbor = (checks[index + 1] ?? checks[index - 1])?.dataset.completionId;
    this.toggling.add(task.id);
    this.error = "";
    try {
      const result = await opts.onEditMyTask(project, task, "toggle");
      if (this.destroyed) return;
      if (!result.ok) this.error = opts.t(result.status === 409 ? prefix + "conflict" : result.messageKey);
      if (result.ok || [403, 404, 409].includes(result.status)) await this.reload();
      if (this.destroyed) return;
      this.toggling.delete(task.id);
      this.redraw();
      if (document.activeElement === document.body) {
        const target = document.querySelector<HTMLElement>(`[data-my-action="toggle-${task.id}"]`)
          ?? document.querySelector<HTMLElement>(`[data-my-action="toggle-${neighbor}"]`)
          ?? document.querySelector<HTMLElement>('[data-my-due][aria-pressed="true"]');
        target?.focus({ preventScroll: true });
      }
    } finally {
      this.toggling.delete(task.id);
    }
  }

  private async save(
    opts: WorkbenchViewOptions,
    action: () => Promise<ApiResult<TaskResponse | PersonalTaskPriorityResponse>>,
    focus: string,
  ) {
    if (this.saving || this.destroyed) return false;
    this.saving = true;
    this.error = "";
    this.redraw();
    const result = await action();
    if (this.destroyed) return false;
    if (result.ok) {
      this.draft = null;
    } else {
      const message = opts.t(result.messageKey);
      this.error = result.status === 409 ? opts.t(prefix + "conflict")
        : message === result.messageKey ? opts.t("error.generic") : message;
    }
    if (result.ok || result.status === 409 || result.status === 403 || result.status === 404) {
      await this.reload();
    }
    if (this.destroyed) return false;
    this.saving = false;
    this.redraw();
    if (document.activeElement === document.body) {
      const target = document.querySelector<HTMLElement>(`[data-my-action="${focus}"]`)
        ?? document.querySelector<HTMLElement>('[data-my-due][aria-pressed="true"]');
      target?.focus({ preventScroll: true });
    }
    return result.ok;
  }

  private edit(opts: WorkbenchViewOptions, project: ProjectDto, task: TaskDto, focusDue: boolean) {
    if (this.draft || this.saving || !opts.onEditMyTask) return;
    const { t, onEditMyTask } = opts;
    const title = el("input", { type: "text", cls: "prood-input", attrs: {
      value: task.title, required: true, maxlength: 500, "aria-label": t("task.titleLabel"), "data-my-action": "title",
    } });
    const date = el("input", { type: "date", cls: "prood-input", attrs: {
      value: task.dueOn ?? "", "aria-label": t("taskPane.dueOn"), "data-my-action": "date",
    } });
    const form = el("form", { cls: "prood-my-editor", attrs: { "data-my-editing": task.id } },
      title, date,
      el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("action.cancel"),
        attrs: { "data-my-action": "cancel" }, on: { click: () => this.cancelEdit() } }),
      el("button", { type: "submit", cls: "prood-btn-primary prood-btn-compact", text: t("action.save"),
        attrs: { "data-my-action": "save" } }),
    );
    let composing = false;
    form.addEventListener("compositionstart", () => { composing = true; });
    form.addEventListener("compositionend", () => { composing = false; });
    form.onkeydown = event => {
      event.stopPropagation();
      if (composing || event.isComposing || event.keyCode === 229) {
        if (event.key === "Enter") event.preventDefault();
        return;
      }
      if (event.key === "Escape" && !this.saving) {
        event.preventDefault();
        this.cancelEdit();
      }
    };
    title.oninput = () => title.setCustomValidity("");
    const changed = () => title.value !== task.title || date.value !== (task.dueOn ?? "") || date.validity.badInput;
    const commit = async () => {
      if (composing || this.saving || form.querySelector("button[type=submit]:disabled") || !form.reportValidity()) return false;
      const next = { title: title.value.trim(), dueOn: date.value || null };
      if (!next.title) {
        title.setCustomValidity(t("error.validation"));
        title.reportValidity();
        return false;
      }
      if (next.title === task.title && next.dueOn === task.dueOn) {
        this.cancelEdit();
        return true;
      }
      return this.save(opts, () => onEditMyTask(project, task, next), "edit-" + task.id);
    };
    form.onsubmit = event => {
      event.preventDefault();
      void commit();
    };
    // Keep both the input nodes and the original version through realtime refreshes.
    this.draft = { task, form, changed, commit };
    this.error = "";
    this.redraw();
    (focusDue ? date : title).focus();
    if (!focusDue) title.select();
  }

  private nextMonday(asOfDate: string): string {
    const [y, m, d] = asOfDate.split("-").map(Number);
    if (!y || !m || !d) return addDaysToIsoDate(asOfDate, 7);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const delta = dow === 0 ? 1 : 8 - dow;
    return addDaysToIsoDate(asOfDate, delta);
  }

  private async rescheduleOverdue(
    opts: WorkbenchViewOptions,
    targetDueOn: string,
    openOverdue: TaskDto[],
    writableOverdue: TaskDto[],
  ): Promise<void> {
    if (this.rescheduling || !targetDueOn || targetDueOn < this.asOfDate) return;
    const { t } = opts;
    const eligible = writableOverdue.filter(
      task =>
        (!task.startOn || task.startOn <= targetDueOn) &&
        !opts.hasUnsavedTask?.(task.id),
    );
    const skipped = openOverdue.length - eligible.length;
    if (eligible.length === 0) {
      this.rescheduleError = "";
      this.rescheduleStatus = t(prefix + "rescheduleNoneEligible");
      this.redraw();
      return;
    }

    const byProject = new Map<string, TaskDto[]>();
    for (const task of eligible) {
      const list = byProject.get(task.effectiveProjectId) ?? [];
      list.push(task);
      byProject.set(task.effectiveProjectId, list);
    }

    this.rescheduling = true;
    this.rescheduleError = "";
    this.rescheduleStatus = "";
    this.redraw();

    let updated = 0;
    let failed = 0;
    try {
      for (const [projectId, projectTasks] of byProject.entries()) {
        for (let i = 0; i < projectTasks.length; i += MAX_BULK_TASK_IDS) {
          const chunk = projectTasks.slice(i, i + MAX_BULK_TASK_IDS);
          const expectedVersions: Record<string, number> = {};
          for (const task of chunk) {
            expectedVersions[task.id] = task.version;
          }
          const res = await request<BulkTaskEditResponse>(
            `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/bulk`,
            "POST",
            {
              action: "shiftSchedule",
              taskIds: chunk.map(task => task.id),
              scheduleShift: { dueOn: targetDueOn, expectedVersions },
            },
          );
          if (this.destroyed) return;
          if (res.ok) {
            updated += res.data.affectedCount;
          } else {
            failed += chunk.length;
          }
        }
      }
      if (!this.destroyed) {
        await this.reload();
      }
    } finally {
      this.rescheduling = false;
    }
    if (this.destroyed) return;

    if (failed > 0) {
      this.rescheduleError = t(prefix + "reschedulePartial", {
        updated,
        failed,
        skipped,
      });
    } else {
      this.rescheduleStatus = t(prefix + "rescheduleSuccess", {
        updated,
        date: targetDueOn,
        skipped,
      });
    }
    this.redraw();
  }

  render(opts: WorkbenchViewOptions, data: MyTasksResponse): HTMLElement[] {
    const { t } = opts;
    this.asOfDate = data.asOfDate;
    if (this.rescheduleAsOfDate !== data.asOfDate) {
      this.rescheduleAsOfDate = data.asOfDate;
      this.rescheduleDate = data.asOfDate;
    }
    if (opts.myTasksState) {
      const { due, completion, group, sort } = opts.myTasksState;
      this.due = due;
      this.completion = completion;
      this.group = group;
      this.sort = sort;
    }
    const projects = new Map(opts.projects?.map(p => [p.id, p]));
    const projectFor = (task: TaskDto) => projects.get(task.effectiveProjectId);
    const editable = (project?: ProjectDto) => !!opts.onEditMyTask && !!project &&
      canWriteProjectTasks(project.myRole ?? null) && !project.archivedAt && !project.deletedAt;
    const priority = (task: TaskDto): Priority => data.priorities?.[task.id] ?? "";
    const missing = this.draft && !data.tasks.some(task => task.id === this.draft?.task.id);
    if (missing && !this.hasChanges()) this.draft = null;
    const busy = this.saving || this.rescheduling || !!this.draft;
    const apply = () => {
      this.error = "";
      const next = { due: this.due, completion: this.completion, group: this.group, sort: this.sort };
      opts.myTasksState = next;
      opts.onMyTasksChange?.(next);
      this.redraw();
    };
    const controls = el("div", { cls: "prood-my-tools" },
      el("div", { cls: "prood-my-tabs", attrs: { role: "group", "aria-label": t("filter.dueBucket") } },
        ...(["", ...TASK_DUE_QUICK_FILTERS] as const).map(value => el("button", {
          text: value ? t("filter.due." + value) : t(prefix + "all"),
          disabled: busy, attrs: { "data-my-due": value || "all", "data-my-action": "due-" + value,
            "aria-pressed": String(this.due === value) },
          on: { click: () => { this.due = value; apply(); } },
        }))),
      el("div", { cls: "prood-my-options" },
        select<Completion>("completion", t("filter.completion"), this.completion, [
          ["incomplete", t("filter.completionIncomplete")], ["completed", t("filter.completionCompleted")],
          ["completedWeek", t("home.widget.completedWeek")], ["all", t("filter.completionAll")],
        ], busy, value => { this.completion = value; apply(); }),
        el("label", {}, icon("group"), t(prefix + "group"),
          select<Group>("group", t("list.groupByLabel"), this.group, [
            ["personal", t("planner.section")], ["calendar", t("planner.calendar")],
            ["due", t("list.groupBy.due")], ["project", t("quick.project")], ["none", t("list.groupBy.none")],
          ], busy, value => { this.group = value; apply(); })),
        el("label", {}, icon("sort"), t(prefix + "sort"),
          select<Sort>("sort", t("list.sortByLabel"), this.sort, [
            ["due", t("list.sortBy.due")], ["manual", t("personal.manual")], ["priority", t(prefix + "priority")], ["title", t("list.sortBy.title")],
          ], busy, value => { this.sort = value; apply(); })),
      ),
    );
    const week = this.completion === "completedWeek" ? completionWeek(data.asOfDate, data.timezone) : null;
    const tasks = data.tasks.filter(task => {
      if (task.id === this.draft?.task.id) return true;
      if (week ? !week.includes(task.completedAt)
        : this.completion !== "all" && done(task, projectFor(task)) !== (this.completion === "completed")) return false;
      return !this.due || matchesTaskDueFilter(task.dueOn, data.asOfDate, this.due);
    });
    const plan = planner(opts, data.tasks.filter(task => !done(task, projectFor(task))), data.asOfDate, busy, saved => {
      this.error = saved ? "" : t("personal.failed");
      this.redraw();
    });
    const groups = new Map<string, TaskDto[]>();
    if (this.group === "personal") for (const id of plan.labels.keys()) groups.set(id, []);
    const thisWeekEnd = getTaskDueWeekBounds(data.asOfDate, "this_week").end;
    const order = ["overdue", "today", "thisWeek", "later", "noDue"];
    for (const task of tasks) {
      const key = this.group === "personal" ? plan.placement.get(task.id) ?? "unassigned"
        : this.group === "calendar" ? "all" : this.group === "project" ? task.effectiveProjectId : this.group === "none" ? "all"
        : !task.dueOn ? "noDue" : task.dueOn < data.asOfDate ? "overdue"
        : task.dueOn === data.asOfDate ? "today"
        : task.dueOn <= thisWeekEnd ? "thisWeek" : "later";
      const group = groups.get(key) ?? [];
      group.push(task);
      groups.set(key, group);
    }
    const keys = [...groups.keys()];
    if (this.group === "due") keys.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    if (this.group === "project") {
      const positions = new Map([...projects.keys()].map((id, i) => [String(id), i]));
      keys.sort((a, b) => (positions.get(a) ?? Infinity) - (positions.get(b) ?? Infinity));
    }
    const nodes: HTMLElement[] = [];
    if (week) nodes.push(el("p", { cls: "prood-week-period", text: t("planning.weekNote", { start: week.start, end: week.end }) }));
    const manual = this.sort === "manual";
    const savedOrder = personalIds(opts, "my-order");
    const position = new Map((manual ? savedOrder.read() : []).map((id, i) => [id, i]));
    let saveView: HTMLButtonElement | null = null;
    if (opts.userId) {
      const views = personalList<MyTasksState & { name: string }>(opts, "my-views", v =>
        !!v && typeof v.name === "string" && (!v.due || TASK_DUE_QUICK_FILTERS.some(due => due === v.due)) &&
        ["personal", "calendar", "due", "project", "none"].includes(v.group) && ["manual", "title", "priority", "due"].includes(v.sort) &&
        ["completed", "completedWeek", "all", "incomplete"].includes(v.completion));
      const name = el("input", { cls: "prood-input", disabled: busy, attrs: {
        "data-my-view-name": true, placeholder: t("personal.name"), maxlength: 60, "aria-label": t("personal.name"),
      } });
      const save = () => {
        const label = name.value.trim();
        if (busy || !label) return name.focus();
        const view = { name: label, due: this.due, group: this.group, completion: this.completion, sort: this.sort };
        this.error = views.write([...views.read().filter(v => v.name !== label), view]) ? "" : t("personal.failed");
        this.redraw();
      };
      name.onkeydown = event => {
        if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); save(); }
      };
      nodes.push(el("div", { cls: "prood-saved-tabs", attrs: { role: "group", "aria-label": t("personal.views") } },
        ...views.read().map(v => el("span", {},
          el("button", { text: v.name, disabled: busy, attrs: {
            "data-my-view": v.name,
            "aria-pressed": String(v.sort === this.sort && v.group === this.group && v.due === this.due && v.completion === this.completion),
          }, on: { click: () => {
            this.group = v.group; this.due = v.due; this.completion = v.completion; this.sort = v.sort;
            apply();
          } } }),
          el("button", { text: "×", disabled: busy, attrs: { "aria-label": t("personal.remove") + " " + v.name },
            on: { click: () => {
              if (!views.write(views.read().filter(item => item.name !== v.name))) this.error = t("personal.failed");
              this.redraw();
            } } })))));
      saveView = el("button", { text: t("personal.saveView"), disabled: busy, attrs: { "data-my-save-view": true },
        on: { click: () => {
          const line = el("div", { cls: "prood-save-line" }, name,
            el("button", { cls: "prood-btn-secondary", text: t("action.save"), attrs: {
              "data-my-view-save": true, title: t("personal.save"),
            }, on: { click: save } }),
            el("button", { text: "×", attrs: { "aria-label": t("action.cancel") }, on: { click: () => close() } }));
          const close = () => { line.remove(); saveView!.disabled = false; saveView!.focus(); };
          line.onkeydown = event => {
            if (event.key === "Escape" && !event.isComposing) { event.stopPropagation(); close(); }
          };
          saveView!.disabled = true;
          controls.after(line);
          name.focus();
        } } });
    }
    nodes.push(controls);
    if (this.group === "personal") {
      nodes.push(plan.editor(this.managing, value => { this.managing = value; }, this.sectionDrafts));
    }
    // An assignment or access change can remove a row while the user types.
    // Keep the local form for copying, with no way to submit it against a stale row.
    if (missing && this.draft) nodes.push(this.detachedDraft(t));
    if (this.error) nodes.push(el("p", { cls: "prood-auth-feedback", attrs: { role: "alert" }, text: this.error }));
    if (this.rescheduleError) nodes.push(el("p", { cls: "prood-auth-feedback", attrs: { role: "alert", "data-my-reschedule-error": true }, text: this.rescheduleError }));
    if (this.rescheduleStatus) nodes.push(el("p", { cls: "prood-notice", attrs: { role: "status", "data-my-reschedule-status": true }, text: this.rescheduleStatus }));
    const count = el("span", { cls: "prood-count", text: t(prefix + (tasks.length === 1 ? "one" : "count"), { count: tasks.length }),
      attrs: { "data-my-count": tasks.length, "aria-live": "polite" } });
    if (this.group === "calendar") nodes.push(el("div", { cls: "prood-my-count-tools" }, count, saveView));
    else nodes.push(el("div", { cls: "prood-my-head" },
      el("span", { cls: "prood-my-count-tools" }, count, saveView), this.group !== "project" && el("span", { text: t("quick.project") }),
      el("span", { text: t(prefix + "column"), attrs: { title: t(prefix + "private") } }),
      el("span", { text: t("taskPane.dueOn") })));
    if (!tasks.length) {
      nodes.push(el("p", { cls: "prood-count", attrs: { "data-workbench-empty": true },
        text: t(prefix + (data.tasks.length ? "noMatch" : "empty")) }));
      if (this.due || this.completion !== "all") nodes.push(el("button", {
        cls: "prood-btn-secondary prood-btn-compact", text: t(prefix + "clear"),
        attrs: { "data-my-clear": true },
        on: { click: () => { this.due = ""; this.completion = "all"; apply(); } },
      }));
    }
    if (this.group === "calendar" && !tasks.length) keys.push("all");
    const collator = new Intl.Collator(opts.locale, { numeric: true });
    for (const key of keys) {
      const group = groups.get(key) ?? [];
      group.sort((a, b) => {
        if (manual) return (position.get(a.id) ?? Infinity) - (position.get(b.id) ?? Infinity) ||
          compareNullableDate(a.dueOn, b.dueOn);
        const by = this.sort === "priority" ? rank[priority(a)] - rank[priority(b)]
          : this.sort === "title" ? collator.compare(a.title, b.title) : 0;
        return by || compareNullableDate(a.dueOn, b.dueOn);
      });
      if (this.group === "calendar") {
        nodes.push(calendar(opts, group, data.asOfDate, this.month || data.asOfDate.slice(0, 7) + "-01",
          month => { this.month = month; this.redraw(); }));
        continue;
      }
      const move = (id: string, to: number) => {
        const from = group.findIndex(task => task.id === id);
        if (from < 0 || to < 0 || to >= group.length || from === to || busy) return;
        const order = group.map(task => task.id);
        order.splice(to, 0, order.splice(from, 1)[0]!);
        // Only permute visible slots, preserving other groups and hidden tasks.
        const all = new Set<string>(data.tasks.map(task => task.id));
        const visible = new Set<string>(order);
        const prior = savedOrder.read().filter(item => all.has(item));
        let i = 0;
        const next = [...new Set([...prior, ...order])].map(item => visible.has(item) ? order[i++]! : item);
        this.error = savedOrder.write(next) ? "" : t("personal.failed");
        this.redraw();
        document.querySelector<HTMLElement>(`[data-my-grip="${id}"]`)?.focus();
      };
      const project = group[0] && projectFor(group[0]);
      const heading = this.group === "project" && project ? projectName(project)
        : el("span", { text: this.group === "personal" ? plan.labels.get(key) : this.group === "project" ? t("quick.project") : t(prefix + key) });
      const openOverdue = key === "overdue" && this.completion !== "completed" && this.completion !== "completedWeek"
        ? group.filter(task => !done(task, projectFor(task)))
        : [];
      const writableOverdue = openOverdue.filter(task => editable(projectFor(task)));
      const rescheduleBar = writableOverdue.length > 0
        ? (() => {
            const dateInput = el("input", {
              type: "date",
              cls: "prood-input prood-my-reschedule-date",
              disabled: busy || this.rescheduling,
              attrs: {
                "data-my-reschedule-date": true,
                min: data.asOfDate,
                "aria-label": t(prefix + "rescheduleLabel"),
              },
            }) as HTMLInputElement;
            dateInput.value = this.rescheduleDate;
            const applyBtn = el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: busy || this.rescheduling || !dateInput.value || dateInput.value < data.asOfDate,
              text: t(prefix + "rescheduleApply"),
              attrs: { "data-my-reschedule-apply": true },
              on: {
                click: () => {
                  if (!dateInput.value || dateInput.value < data.asOfDate) return;
                  void this.rescheduleOverdue(opts, dateInput.value, openOverdue, writableOverdue);
                },
              },
            }) as HTMLButtonElement;
            const syncApplyDisabled = () => {
              this.rescheduleDate = dateInput.value;
              applyBtn.disabled = busy || this.rescheduling || !dateInput.value || dateInput.value < data.asOfDate;
            };
            dateInput.addEventListener("input", syncApplyDisabled);
            dateInput.addEventListener("change", syncApplyDisabled);
            const trigger = (targetDate: string) => {
              void this.rescheduleOverdue(opts, targetDate, openOverdue, writableOverdue);
            };
            return el("div", {
              cls: "prood-my-reschedule-bar",
              attrs: { "data-my-overdue-reschedule": true, role: "group", "aria-label": t(prefix + "rescheduleLabel") },
            },
              el("span", { cls: "prood-my-reschedule-label", text: t(prefix + "rescheduleLabel") }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy || this.rescheduling,
                text: t(prefix + "rescheduleToday"),
                attrs: { "data-my-reschedule-preset": "today" },
                on: { click: () => trigger(data.asOfDate) },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy || this.rescheduling,
                text: t(prefix + "rescheduleTomorrow"),
                attrs: { "data-my-reschedule-preset": "tomorrow" },
                on: { click: () => trigger(addDaysToIsoDate(data.asOfDate, 1)) },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy || this.rescheduling,
                text: t(prefix + "rescheduleNextWeek"),
                attrs: { "data-my-reschedule-preset": "nextWeek" },
                on: { click: () => trigger(this.nextMonday(data.asOfDate)) },
              }),
              dateInput,
              applyBtn,
            );
          })()
        : null;
      nodes.push(el("section", { cls: "prood-my-group", attrs: { "data-my-group": key } },
        this.group !== "none" && (rescheduleBar
          ? el("div", { cls: "prood-my-group-head" },
              el("h2", {}, heading, el("span", { cls: "prood-count", text: String(group.length) })),
              rescheduleBar)
          : el("h2", {}, heading, el("span", { cls: "prood-count", text: String(group.length) }))),
        ...group.map((task, index) => {
          const row = this.row(opts, task, projectFor(task), priority(task), editable(projectFor(task)), busy);
          const completedOn = week?.date(task.completedAt);
          if (completedOn) row.querySelector(".prood-my-main")?.prepend(el("time", {
            cls: "prood-week-date", text: completedOn.slice(5).replace("-", "/"),
            attrs: { datetime: completedOn, title: t("filter.completionCompleted") + " · " + completedOn },
          }));
          if (this.group === "personal") row.querySelector(".prood-my-main")?.append(plan.picker(task));
          if (!manual || busy || !opts.userId) return row;
          const grip = el("button", { cls: "prood-icon-btn", text: "⠿", attrs: {
            draggable: "true", "data-my-grip": task.id, title: t("personal.orderHint"),
            "aria-label": t("personal.orderHint") + " · " + task.title, "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
          } });
          grip.ondragstart = event => {
            this.dragged = task.id;
            event.dataTransfer?.setData("text/plain", task.id);
          };
          grip.ondragend = () => { this.dragged = undefined; };
          row.ondragover = event => {
            if (this.dragged && group.some(other => other.id === this.dragged)) event.preventDefault();
          };
          row.ondrop = event => {
            event.preventDefault();
            if (this.dragged) move(this.dragged, index);
            this.dragged = undefined;
          };
          row.onkeydown = event => {
            if (!event.altKey || event.isComposing || !(event.target instanceof HTMLButtonElement)) return;
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
            event.preventDefault();
            move(task.id, index + (event.key === "ArrowUp" ? -1 : 1));
          };
          row.querySelector(".prood-my-main")?.prepend(grip);
          return row;
        }),
      ));
    }
    const root = el("div", { cls: "prood-my-list", attrs: { "data-my-grouping": this.group } }, ...nodes);
    return [root];
  }

  private detachedDraft(t: WorkbenchViewOptions["t"]) {
    const { form } = this.draft!;
    for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input,button")) {
      control.disabled = this.saving || control.type === "submit";
    }
    return el("div", {}, form, el("p", { cls: "prood-auth-feedback", attrs: { role: "alert" },
      text: t(prefix + "unavailable") }));
  }

  private row(
    opts: WorkbenchViewOptions, task: TaskDto, project: ProjectDto | undefined,
    priority: Priority, editable: boolean, busy: boolean,
  ) {
    const { t } = opts;
    const id = task.id;
    if (id === this.draft?.task.id) {
      if (!editable) return this.detachedDraft(opts.t);
      const { form, task: original } = this.draft;
      const stale = original.version !== task.version;
      for (const control of form.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input,button")) {
        control.disabled = this.saving || (stale && control.type === "submit");
      }
      return el("div", {}, form, stale && el("p", { cls: "prood-auth-feedback", attrs: { role: "alert" },
        text: t(prefix + "stale", { title: task.title, date: task.dueOn ?? t(prefix + "noDue") }) }));
    }
    const completed = done(task, project);
    const action = (key: string, label: string) => ({
      "data-my-action": key + "-" + id, "aria-label": label + " · " + task.title, title: label,
    });
    const cls = "prood-check prood-my-check" + (completed ? " is-completed" : "");
    const reopen = project?.statuses.some(s => s.id === task.statusId && s.category === "done")
      ? [...project.statuses].sort((a, b) => a.position - b.position).find(s => s.category !== "done")
      : undefined;
    const label = reopen ? t("complete.backTo", { name: reopen.name }) : t(completed ? "bulk.reopen" : "bulk.complete");
    const toggle = !editable ? el("span", { cls, attrs: {
      role: "img", "aria-label": t(completed ? "filter.completionCompleted" : "filter.completionIncomplete"),
    } }) : el("button", {
      cls, disabled: busy || this.toggling.has(id),
      attrs: { ...action("toggle", task.approvalStatus === "pending" ? t("complete.approval") : label),
        "data-completion-id": id, "aria-pressed": String(completed) },
      on: { click: () => {
        if (task.approvalStatus === "pending") return opts.onOpenTask(id);
        if (project && opts.onEditMyTask) void this.toggle(opts, project, task);
      } },
    });
    const open = el("button", {
      cls: "prood-my-open",
      attrs: { "data-workbench-task": id, title: task.title, "aria-label": t("workbench.openTask", { title: task.title }) },
      on: { click: () => opts.onOpenTask(id) },
    }, task.issueKey && el("code", { cls: "prood-key-badge", text: task.issueKey }),
      el("span", { text: task.title }),
      task.approvalStatus && task.approvalStatus !== "cancelled" &&
        el("span", { cls: "prood-approval-badge is-" + task.approvalStatus, text: t("approval.badge." + task.approvalStatus) }));
    const edit = (date: boolean) => {
      if (project && editable && !busy) this.edit(opts, project, task, date);
    };
    open.onkeydown = event => {
      if (event.key === "F2" && !event.isComposing) { event.preventDefault(); edit(false); }
    };
    const priorityLabel = t(prefix + "priority") + " · " + task.title;
    const choice = select<Priority>("priority-" + id, priorityLabel, priority, [
      ["", t(prefix + "unset")], ["high", t(prefix + "high")], ["medium", t(prefix + "medium")], ["low", t(prefix + "low")],
    ], !editable || busy, value => {
      if (value === priority) return;
      void this.save(opts, () => request<PersonalTaskPriorityResponse>(
        `/api/v1/workspaces/${opts.workspaceId}/my-tasks/${id}/priority`, "PUT",
        { priority: value || null, expectedPriority: priority || null },
      ), "priority-" + id);
    });
    choice.title = t(prefix + "private");
    choice.dataset.myPriority = priority;
    return el("div", { cls: "prood-my-row", attrs: {
      "data-my-row": id, "data-completed": String(completed),
    } },
      el("div", { cls: "prood-my-main" }, toggle, open,
        editable && el("button", { cls: "prood-my-edit", attrs: action("edit", t(prefix + "edit")),
          disabled: busy, on: { click: () => edit(false) } }, icon("edit"))),
      this.group !== "project" && (projectName(project) ?? el("span")),
      choice,
      el("button", { cls: "prood-my-date", attrs: {
        ...action("date", t("taskPane.dueOn")), "data-overdue": !!task.dueOn && task.dueOn < this.asOfDate && !completed,
      }, text: task.dueOn === this.asOfDate ? t(prefix + "today") : task.dueOn ?? t(prefix + "noDue"),
      disabled: !editable || busy, on: { click: () => edit(true) } }),
    );
  }
}
