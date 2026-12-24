import type {
  ProjectCycleDto,
  ProjectDto,
  TaskDto,
  UpdateTaskRequest,
} from "@prood/contracts";
import {
  isTaskKind,
  isValidIsoTimestamp,
  isValidTaskProgress,
  type CycleId,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskKind,
  type UserId,
} from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import { actualSummary } from "../hours.js";
import type { MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import { listProjectCycles, loadProjectMembersCached } from "../task-api.js";
import { dateRangeLabel, setTaskDates } from "./task-dates.js";
import type { PaneFields } from "./state.js";
import type { TaskPaneOptions, TaskPaneState } from "./types.js";

export interface TaskPanePropertiesHost {
  readonly opts: TaskPaneOptions;
  readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  getProject(): ProjectDto;
  getState(): TaskPaneState | null;
  canWrite(): boolean;
  isDeleted(): boolean;
  isDestroyed(): boolean;
  isMoving(): boolean;
  isDraftDirty(): boolean;
  markDirty(): void;
  quickChange?(key: import("./quick-fields.js").QuickKey): void;
  resumeAutosave(): void;
}

export type BuildTaskPatchResult =
  | {
      ok: false;
      errorKey?: MessageKey;
      field?: HTMLInputElement | HTMLTextAreaElement;
    }
  | {
      ok: true;
      patch: UpdateTaskRequest;
      statusId: StatusId | null;
      completedAt: string;
      submittedStatus: string;
      submittedTimestamp: string;
    };

/**
 * Owns TaskPane editable field controls, async option loaders (assignees,
 * sections, cycles) with generation guards, date-clear wrappers, and
 * validation/patch construction for `save()`.
 */
export class TaskPanePropertiesController {
  fields: PaneFields | null = null;
  editingDate = false;
  private sectionsLoadedFor: ProjectId | null = null;
  private sectionsLoadingFor: ProjectId | null = null;
  private sectionsLoadSeq = 0;
  private cyclesByProject = new Map<ProjectId, ProjectCycleDto[]>();
  private cyclesLoadedFor: ProjectId | null = null;
  private cyclesLoadSeq = 0;

  constructor(private readonly host: TaskPanePropertiesHost) {}

  createFields(task: TaskDto, fieldsLocked: boolean): {
    fields: PaneFields;
    comparison: HTMLElement;
    isDoneStatus: (statusId: string) => boolean;
    isEffectivelyComplete: () => boolean;
  } {
    const project = this.host.getProject();
    const t = this.host.t;

    const title = el("textarea", {
      id: "prood-task-pane-title",
      cls: "prood-input prood-task-pane-title-input",
      val: task.title,
      disabled: fieldsLocked,
      attrs: { "data-task-pane-title": true, title: task.title, rows: 1 },
      on: {
        beforeinput: (event) => {
          if (
            event instanceof InputEvent &&
            !isImeComposing(event) &&
            (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph")
          ) {
            event.preventDefault();
          }
        },
        input: (event) => {
          if (!(event instanceof InputEvent && isImeComposing(event))) syncTitle();
        },
        compositionend: () => syncTitle(),
      },
    });
    const syncTitle = () => {
      const value = title.value.replace(/\n/g, " ");
      if (value !== title.value) {
        const { selectionStart, selectionEnd, selectionDirection } = title;
        title.value = value;
        title.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
      }
      title.title = value;
    };
    const description = el("textarea", {
      id: "prood-task-pane-description",
      cls: "prood-input prood-task-pane-desc-input",
      val: task.description,
      disabled: fieldsLocked,
      placeholder: t("taskPane.descriptionHint"),
      attrs: { "data-task-pane-description": true, rows: 1 },
    });
    const section = el("select", {
      id: "prood-task-pane-section",
      cls: "prood-select",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-section": true },
      on: { focus: () => this.ensureSectionsLoaded() },
    });
    this.populateSectionSelect(section, task.sectionId);
    const cycle = el("select", {
      id: "prood-task-pane-cycle",
      cls: "prood-select",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-cycle": true },
      on: { focus: () => this.ensureCyclesLoaded() },
    });
    this.populateCycleSelect(cycle, task.cycleId);
    const status = el(
      "select",
      {
        id: "prood-task-pane-status",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-status": true },
      },
      el("option", {
        val: "",
        text: t("taskPane.statusNone"),
        selected: task.statusId === null,
      }),
      ...project.statuses.map((item) =>
        el("option", {
          val: item.id,
          text: item.name,
          selected: item.id === task.statusId,
        }),
      ),
    );
    status.value =
      task.statusId !== null &&
      project.statuses.some((item) => item.id === task.statusId)
        ? task.statusId
        : "";
    const currentAssignee = task.assigneeId;
    const assignee = el(
      "select",
      {
        id: "prood-task-pane-assignee",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-assignee": true },
      },
      el("option", {
        val: "",
        text: t("taskPane.unassigned"),
        selected: currentAssignee === null,
      }),
      ...(currentAssignee
        ? [
            el("option", {
              val: currentAssignee,
              text: task.assigneeDisplayName ?? currentAssignee,
              selected: true,
            }),
          ]
        : []),
    );
    const estimate = el("input", {
      id: "prood-task-pane-estimate",
      cls: "prood-input",
      type: "number",
      val: task.estimateHours == null ? "" : String(task.estimateHours),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-estimate": true,
        min: 0,
        max: 100000,
        step: "0.01",
        placeholder: t("planning.default"),
      },
    });
    const actual = el("input", {
      id: "prood-task-pane-actual",
      cls: "prood-input",
      type: "number",
      val: task.actualHours == null ? "" : String(task.actualHours),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-actual": true,
        min: 0,
        max: 100000,
        step: "0.01",
        "aria-describedby": "prood-actual-summary",
        placeholder: t("planning.unrecorded"),
      },
    });
    if (task.loggedHours) actual.min = String(task.loggedHours);
    const comparison = el("small", {
      id: "prood-actual-summary",
      cls: "prood-muted",
      attrs: { "aria-live": "polite" },
    });
    const compare = () => {
      comparison.textContent = actualSummary(
        this.host.opts.i18n,
        estimate.valueAsNumber,
        actual.valueAsNumber,
        false,
      );
    };
    actual.addEventListener("input", compare);
    estimate.addEventListener("input", compare);
    compare();
    const start = el("input", {
      id: "prood-task-pane-start",
      cls: "prood-input",
      type: "date",
      val: task.startOn ?? "",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-start": true },
    });
    const due = el("input", {
      id: "prood-task-pane-due",
      cls: "prood-input",
      type: "date",
      val: task.dueOn ?? "",
      disabled: fieldsLocked,
      attrs: { "data-task-pane-due": true },
    });
    const kind = el(
      "select",
      {
        id: "prood-task-pane-kind",
        cls: "prood-select",
        disabled: fieldsLocked,
        attrs: { "data-task-pane-kind": true },
      },
      el("option", {
        val: "task",
        text: t("task.kind.task"),
        selected: task.taskKind === "task",
      }),
      el("option", {
        val: "milestone",
        text: t("task.kind.milestone"),
        selected: task.taskKind === "milestone",
      }),
    );
    const progress = el("input", {
      id: "prood-task-pane-progress",
      cls: "prood-input prood-task-pane-progress-num",
      type: "number",
      val: String(task.progress),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-progress": true,
        min: "0",
        max: "100",
        step: "1",
      },
    });
    const progressRange = el("input", {
      cls: "prood-task-pane-progress-slider",
      type: "range",
      val: String(task.progress),
      disabled: fieldsLocked,
      attrs: {
        "data-task-pane-progress-range": true,
        "aria-label": t("taskPane.progress"),
        min: "0",
        max: "100",
        step: "5",
      },
    });
    const syncRangeFromNum = () => {
      const n = Number(progress.value);
      if (Number.isFinite(n)) {
        progressRange.value = String(Math.min(100, Math.max(0, Math.round(n))));
      }
    };
    const syncNumFromRange = () => {
      progress.value = progressRange.value;
    };
    progress.addEventListener("input", syncRangeFromNum);
    progressRange.addEventListener("input", syncNumFromRange);
    const completedAt = el("input", {
      id: "prood-task-pane-completed-at",
      cls: "prood-input",
      type: "text",
      val: task.completedAt ?? "",
      placeholder: t("taskPane.completedAtPlaceholder"),
      disabled: fieldsLocked,
      attrs: { "data-task-pane-completed-at": true },
    });

    const fields: PaneFields = {
      title,
      description,
      section,
      cycle,
      status,
      assignee,
      estimate,
      actual,
      start,
      due,
      kind,
      progress,
      progressRange,
      completedAt,
    };
    this.fields = fields;
    // Chrome sends a native change for every digit of a date segment. Keep
    // the control mounted until the user finishes entering the whole date.
    this.editingDate = false;
    for (const field of [start, due]) {
      let original: string | undefined;
      const finishDate = (cancel = false) => {
        if (original === undefined) return;
        const before = original;
        original = undefined;
        if (cancel) {
          field.value = before;
          // Refresh the label and clear button without marking the form dirty.
          field.dispatchEvent(new Event("input", { bubbles: true }));
        }
        this.editingDate = false;
        if (cancel || (before === field.value && !field.validity.badInput)) {
          this.host.resumeAutosave();
        } else if (field === due) this.host.quickChange?.("dueOn");
        else this.host.markDirty();
      };
      field.addEventListener("keydown", event => {
        if (isImeComposing(event)) return;
        if (original !== undefined && (event.key === "Enter" || event.key === "Escape")) {
          event.preventDefault();
          event.stopPropagation();
          finishDate(event.key === "Escape");
        } else if (/^(?:[0-9]|ArrowUp|ArrowDown|Delete|Backspace)$/.test(event.key)) {
          original ??= field.value;
          this.editingDate = true;
        }
      });
      field.addEventListener("blur", () => finishDate());
    }
    for (const control of Object.values(fields)) {
      const key = control === status ? "statusId" : control === assignee ? "assigneeId" :
        control === due ? "dueOn" : null;
      if (key && this.host.quickChange) {
        control.addEventListener("change", () => {
          if (control === due && this.editingDate) return;
          this.host.quickChange?.(key);
        });
        continue;
      }
      // Textarea change fires on blur, often after the input was already saved.
      let lastInput: string | undefined;
      control.addEventListener("input", () => {
        if (control === start && this.editingDate) return;
        lastInput = control.value;
        this.host.markDirty();
      });
      control.addEventListener("change", () => {
        if (control === start && this.editingDate) return;
        if (lastInput !== control.value) this.host.markDirty();
        lastInput = undefined;
      });
    }

    const isDoneStatus = (statusId: string): boolean =>
      this.host
        .getProject()
        .statuses.some((st) => st.id === statusId && st.category === "done");
    const isEffectivelyComplete = (): boolean =>
      completedAt.value.trim() !== "" || isDoneStatus(status.value);

    return { fields, comparison, isDoneStatus, isEffectivelyComplete };
  }

  dateField(
    key: "due" | "start",
    input: HTMLInputElement,
    label: string,
    clearLabel: string,
    readOnly: boolean,
    fieldsLocked: boolean,
  ): HTMLElement {
    const start = key === "due" ? this.fields?.start : undefined;
    const clear = el("button", {
      type: "button",
      cls: "prood-icon-btn",
      disabled: fieldsLocked,
      attrs: {
        ["data-task-pane-clear-" + key]: true,
        "aria-label": clearLabel,
        title: clearLabel,
      },
      text: "×",
      on: {
        click: () => {
          if (
            this.host.isMoving() ||
            this.host.isDeleted() ||
            !this.host.canWrite() ||
            (!input.value && !start?.value)
          ) {
            return;
          }
          setTaskDates(input, "", start);
          const calendar = group.querySelector<HTMLElement>("[data-quick-calendar]");
          (calendar ?? input).focus({ preventScroll: true });
        },
      },
    });
    const group = fieldGroup(
      input.id,
      label,
      input,
      "prood-field prood-pane-date",
      clear,
    );
    const sync = () => {
      const from = start?.value ?? "";
      clear.hidden = (!input.value && !from) || readOnly;
      clear.title = from ? this.host.t("taskPane.clearDates") : clearLabel;
      clear.setAttribute("aria-label", clear.title);
      group.dataset.date = dateRangeLabel(from, input.value, this.host.opts.i18n.getLocale()) ||
        this.host.t("taskPane.dateUnset");
      if (start) {
        const dates = from ? [from, input.value].join(" – ") : group.dataset.date;
        group.title = dates;
        input.setAttribute("aria-description", dates);
      }
    };
    sync();
    input.addEventListener("input", sync);
    input.addEventListener("change", sync);
    start?.addEventListener("input", sync);
    start?.addEventListener("change", sync);
    return group;
  }

  populateSectionSelect(
    select: HTMLSelectElement,
    currentSectionId: SectionId | null,
  ): void {
    const sections = [
      ...(this.host.opts.getSections?.(this.host.getProject().id) ?? []),
    ].sort((a, b) =>
      a.sortOrder !== b.sortOrder
        ? a.sortOrder < b.sortOrder
          ? -1
          : 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0,
    );
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.host.t("taskPane.sectionNone"),
        selected: currentSectionId === null,
      }),
    ];
    let found = currentSectionId === null;
    for (const sec of sections) {
      if (sec.id === currentSectionId) found = true;
      options.push(
        el("option", {
          val: sec.id,
          text: sec.name,
          selected: sec.id === currentSectionId,
        }),
      );
    }
    if (currentSectionId !== null && !found) {
      options.push(
        el("option", {
          val: currentSectionId,
          text: currentSectionId,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
    select.value = currentSectionId ?? "";
  }

  populateCycleSelect(
    select: HTMLSelectElement,
    currentCycleId: CycleId | null,
  ): void {
    const projectCycles =
      this.cyclesByProject.get(this.host.getProject().id) ?? [];
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.host.t("taskPane.cycleNone"),
        selected: currentCycleId === null,
      }),
    ];
    let found = currentCycleId === null;
    for (const c of projectCycles) {
      if (c.status === "completed" && c.id !== currentCycleId) continue;
      if (c.id === currentCycleId) found = true;
      options.push(
        el("option", {
          val: c.id,
          text: `#${c.number} · ${c.name}`,
          selected: c.id === currentCycleId,
        }),
      );
    }
    if (currentCycleId !== null && !found) {
      options.push(
        el("option", {
          val: currentCycleId,
          text: currentCycleId,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
    select.value = currentCycleId ?? "";
  }

  ensureCyclesLoaded(force = false): void {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const projectId = this.host.getProject().id;
    if (!force && this.cyclesLoadedFor === projectId) return;
    const seq = ++this.cyclesLoadSeq;
    void listProjectCycles(projectId).then((res) => {
      if (
        this.host.isDestroyed() ||
        seq !== this.cyclesLoadSeq ||
        this.host.getProject().id !== projectId
      ) {
        return;
      }
      if (res.ok) {
        this.cyclesByProject.set(projectId, res.data.cycles);
        this.cyclesLoadedFor = projectId;
        const state = this.host.getState();
        if (this.fields?.cycle && state) {
          const selected = this.host.isDraftDirty()
            ? ((this.fields.cycle.value || null) as CycleId | null)
            : state.task.cycleId;
          this.populateCycleSelect(this.fields.cycle, selected);
        }
      }
    });
  }

  refreshSections(forceReload = false): void {
    if (this.host.isDestroyed()) return;
    if (forceReload) {
      this.sectionsLoadedFor = null;
      this.sectionsLoadingFor = null;
      this.sectionsLoadSeq += 1;
    }
    const state = this.host.getState();
    if (this.fields?.section && state) {
      const selected = this.host.isDraftDirty()
        ? ((this.fields.section.value || null) as SectionId | null)
        : state.task.sectionId;
      this.populateSectionSelect(this.fields.section, selected);
    }
    if (forceReload) {
      this.ensureSectionsLoaded(true);
    }
  }

  ensureSectionsLoaded(force = false): void {
    const loader = this.host.opts.loadSections;
    if (!loader || this.host.isDestroyed() || this.host.isDeleted()) return;
    const projectId = this.host.getProject().id;
    if (
      !force &&
      (this.sectionsLoadedFor === projectId ||
        this.sectionsLoadingFor === projectId)
    ) {
      return;
    }
    this.sectionsLoadingFor = projectId;
    const seq = ++this.sectionsLoadSeq;
    void loader(projectId, force).then(
      () => {
        if (
          seq === this.sectionsLoadSeq &&
          this.sectionsLoadingFor === projectId
        ) {
          this.sectionsLoadingFor = null;
        }
        if (
          this.host.isDestroyed() ||
          seq !== this.sectionsLoadSeq ||
          this.host.getProject().id !== projectId
        ) {
          return;
        }
        this.sectionsLoadedFor = projectId;
        this.refreshSections();
      },
      () => {
        if (
          seq === this.sectionsLoadSeq &&
          this.sectionsLoadingFor === projectId
        ) {
          this.sectionsLoadingFor = null;
        }
      },
    );
  }

  async populateAssignees(): Promise<void> {
    const select = this.fields?.assignee;
    if (!select) return;
    const projectId = this.host.getProject().id;
    const members = await loadProjectMembersCached(projectId);
    if (
      this.host.isDestroyed() ||
      typeof document === "undefined" ||
      select !== this.fields?.assignee ||
      this.host.getProject().id !== projectId
    ) {
      return;
    }
    const state = this.host.getState();
    const current = this.host.isDraftDirty()
      ? select.value || null
      : (state?.task.assigneeId ?? null);
    const options: HTMLOptionElement[] = [
      el("option", {
        val: "",
        text: this.host.t("taskPane.unassigned"),
        selected: current === null,
      }),
    ];
    let currentFound = current === null;
    for (const member of members) {
      if (!member.assignable && member.userId !== current) continue;
      if (member.userId === current) currentFound = true;
      options.push(
        el("option", {
          val: member.userId,
          text: member.displayName + (member.outOfOffice?.status === "active"
            ? " · " + this.host.t("settings.ooo.badgeShort") : ""),
          attrs: { "data-email": member.email, title: member.email },
          selected: member.userId === current,
        }),
      );
    }
    if (!currentFound && current) {
      options.push(
        el("option", {
          val: current,
          text: state?.task.assigneeDisplayName ?? current,
          selected: true,
        }),
      );
    }
    select.replaceChildren(...options);
    select.dispatchEvent(new Event("optionsready"));
  }

  buildTaskPatch(
    complete?: boolean,
    workLog?: UpdateTaskRequest["workLog"],
  ): BuildTaskPatchResult {
    const state = this.host.getState();
    const fields = this.fields;
    if (!state || !fields) return { ok: false };
    const project = this.host.getProject();
    const draftDirty = this.host.isDraftDirty();
    const completedAt =
      complete === undefined
        ? fields.completedAt.value.trim()
        : complete
          ? new Date().toISOString()
          : "";
    let statusId = (fields.status.value || null) as StatusId | null;
    if (
      complete === false &&
      project.statuses.some((s) => s.id === statusId && s.category === "done")
    ) {
      statusId =
        [...project.statuses]
          .sort((a, b) => a.position - b.position)
          .find((s) => s.category !== "done")?.id ?? null;
    }
    if (completedAt !== "" && !isValidIsoTimestamp(completedAt)) {
      return { ok: false, errorKey: "taskPane.invalidCompletedAt", field: fields.completedAt };
    }
    if (!fields.title.value.trim()) {
      return { ok: false, errorKey: "taskPane.emptyTitle", field: fields.title };
    }
    const invalidHours = [fields.estimate, fields.actual].find(
      (field) => !field.validity.valid,
    );
    if (invalidHours) {
      return { ok: false, field: invalidHours };
    }
    const actual =
      fields.actual.value === "" ? null : fields.actual.valueAsNumber;
    const estimate =
      fields.estimate.value === "" ? null : fields.estimate.valueAsNumber;
    const rawProgress = Number(fields.progress.value);
    if (!isValidTaskProgress(rawProgress)) {
      return { ok: false, errorKey: "taskPane.invalidProgress", field: fields.progress };
    }
    const nextTaskKind: TaskKind = isTaskKind(fields.kind.value)
      ? fields.kind.value
      : "task";
    const startVal = fields.start.value || null;
    const dueVal = fields.due.value || null;
    for (const field of [fields.start, fields.due]) {
      if (field.validity.badInput) return { ok: false, field };
    }
    if (startVal && dueVal && startVal > dueVal) {
      return { ok: false, errorKey: "error.invalidDateRange", field: fields.start };
    }
    const nextAssigneeId = (fields.assignee.value || null) as UserId | null;
    const nextSectionId = (fields.section.value || null) as SectionId | null;
    const nextCycleId = (fields.cycle.value || null) as CycleId | null;
    const before = state.task;
    const submittedStatus = fields.status.value;
    const submittedTimestamp = fields.completedAt.value;

    const patch: UpdateTaskRequest = workLog
      ? { workLog, expectedVersion: state.baseVersion }
      : complete !== undefined && !draftDirty
        ? {
            completedAt: completedAt || null,
            ...(statusId !== before.statusId && { statusId }),
            expectedVersion: state.baseVersion,
          }
        : {
            title: fields.title.value,
            description: fields.description.value,
            ...(nextSectionId !== state.task.sectionId
              ? { sectionId: nextSectionId }
              : {}),
            ...(nextCycleId !== state.task.cycleId
              ? { cycleId: nextCycleId }
              : {}),
            statusId,
            ...(nextAssigneeId !== state.task.assigneeId
              ? { assigneeId: nextAssigneeId }
              : {}),
            ...(actual !== (state.task.actualHours ?? null)
              ? { actualHours: actual }
              : {}),
            ...(estimate !== (state.task.estimateHours ?? null)
              ? { estimateHours: estimate }
              : {}),
            startOn: startVal,
            dueOn: dueVal,
            ...(nextTaskKind !== state.task.taskKind
              ? { taskKind: nextTaskKind }
              : {}),
            ...(rawProgress !== state.task.progress
              ? { progress: rawProgress }
              : {}),
            completedAt: completedAt || null,
            expectedVersion: state.baseVersion,
          };

    return {
      ok: true,
      patch,
      statusId,
      completedAt,
      submittedStatus,
      submittedTimestamp,
    };
  }

  setDisabled(disabled: boolean): void {
    if (this.fields) {
      for (const control of Object.values(this.fields)) {
        control.disabled = disabled;
      }
    }
  }
}
