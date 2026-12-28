import { businessToday } from "../business-clock.js";
import type {
  ProjectDto,
  TaskDto,
  TaskMembershipDto,
  UpdateTaskRequest,
} from "@prood/contracts";
import type { ProjectId, SectionId } from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { canWriteProject } from "../project-permissions.js";
import {
  changeTaskPlacement,
  copyTask,
  deleteTask,
  getTask,
  listProjectSections,
  moveTask,
} from "../task-api.js";
import type { TaskPaneOptions, TaskPaneState } from "./types.js";
import { showWorkLog } from "./work-log.js";
import type { TaskPaneBusyNotice } from "./leave-dialog.js";

export interface TaskPanePlacementsHost {
  readonly element: HTMLElement;
  readonly opts: TaskPaneOptions;
  readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  getProject(): ProjectDto;
  getAvailableProjects(): ProjectDto[];
  getState(): TaskPaneState | null;
  canWrite(): boolean;
  isDeleted(): boolean;
  isDestroyed(): boolean;
  isSaving(): boolean;
  isMoving(): boolean;
  isDraftDirty(): boolean;
  setSaving(value: boolean): void;
  setMoving(value: boolean): void;
  getConflictVersion(): number | null;
  setNotice(message: string): void;
  setError(message: string): void;
  renderBanners(): void;
  setFieldsDisabled(disabled: boolean): void;
  setContentLocked(locked: boolean): void;
  getMoveBlockReason(): MessageKey | null;
  hasPendingMutation(): boolean;
  notifyBusy(key?: TaskPaneBusyNotice): void;
  onMutationSettled(): void;
  save(
    complete?: boolean,
    workLog?: UpdateTaskRequest["workLog"],
  ): Promise<boolean>;
  handleFailure(res: {
    code: string;
    messageKey: string;
    currentVersion?: number;
  }): void;
  disableForm(): void;
  onDeleted(): void;
  onTaskMoved(task: TaskDto): void;
}

/**
 * Manages multi-home project placements, cross-project task move (including
 * custom-field loss confirmation), work-log dialogs, copy, and two-step delete.
 */
export class TaskPanePlacementsController {
  private memberships: TaskMembershipDto[] = [];
  private membershipSeq = 0;
  private deleteVersion: number | null = null;
  private taskMutationPending = false;
  private logDialog?: HTMLDialogElement;
  private fieldLossDialog?: HTMLDialogElement;

  constructor(private readonly host: TaskPanePlacementsHost) {}

  getDeleteArmed(): boolean {
    return this.deleteVersion !== null;
  }

  hasPendingMutation(): boolean {
    return this.taskMutationPending;
  }

  resetDeleteArmed(): void {
    this.deleteVersion = null;
  }

  setMemberships(items: TaskMembershipDto[]): void {
    this.memberships = items;
  }

  resetMemberships(): void {
    this.memberships = [];
    this.membershipSeq += 1;
  }

  nextMembershipSeq(): number {
    return ++this.membershipSeq;
  }

  isCurrentMembershipSeq(seq: number): boolean {
    return seq === this.membershipSeq;
  }

  private visibleMemberships(): TaskMembershipDto[] {
    const available = new Set(
      this.host
        .getAvailableProjects()
        .filter((p) => !p.deletedAt && !p.archivedAt)
        .map((p) => p.id),
    );
    return this.memberships.filter((m) => available.has(m.projectId));
  }

  private moveWarning(): string {
    return [
      this.host.t("placement.moveWarning"),
      ...this.visibleMemberships().map((m) => m.projectName),
    ].join(" · ");
  }

  updateMemberships(items: TaskMembershipDto[]): void {
    const state = this.host.getState();
    if (!state || this.host.isDestroyed()) return;
    const prior = this.host.element.querySelector("[data-memberships]");
    const focused =
      prior?.contains(document.activeElement) &&
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    this.memberships = items;
    const current = this.renderMemberships(state.task);
    prior?.replaceWith(current);
    if (focused) {
      const id = focused.dataset.membershipEdit;
      const edit =
        id &&
        current.querySelector<HTMLButtonElement>(
          `[data-membership-edit="${id}"]`,
        );
      (
        edit ||
        current.querySelector<HTMLButtonElement>("[data-membership-add]")
      )?.focus({ preventScroll: true });
    }
    const warning = this.host.element.querySelector("[data-move-warning]");
    if (warning) warning.textContent = this.moveWarning();
  }

  async refreshMemberships(): Promise<void> {
    if (
      !this.host.getState() ||
      this.host.isDeleted() ||
      this.host.isDestroyed()
    ) {
      return;
    }
    const seq = ++this.membershipSeq;
    const result = await getTask(this.host.opts.taskId);
    if (seq !== this.membershipSeq || this.host.isDestroyed()) return;
    if (!result.ok) return;
    this.updateMemberships(
      result.data.task.effectiveProjectId === this.host.getProject().id
        ? (result.data.memberships ?? [])
        : [],
    );
  }

  renderMemberships(task: TaskDto): HTMLElement {
    const editable =
      this.host.canWrite() &&
      !this.host.isDeleted() &&
      !task.parentTaskId &&
      !this.host.isMoving();
    const t = this.host.t;
    const row = (name: string, info: string, action?: HTMLElement) =>
      el(
        "div",
        { cls: "prood-membership" },
        el("span", { text: name }),
        el("span", { cls: "prood-count", text: info }),
        action ?? null,
      );
    const visible = this.visibleMemberships();
    return el(
      "section",
      {
        cls: "prood-memberships",
        attrs: {
          "data-memberships": true,
          "data-memberships-single": String(
            visible.length === 0 && !task.parentTaskId,
          ),
        },
      },
      row(
        t("placement.projects"),
        "",
        editable
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: "+",
              attrs: {
                "aria-label": t("placement.addTo"),
                "data-membership-add": true,
              },
              on: {
                click: () => {
                  const state = this.host.getState();
                  if (state) this.openPlacementDialog(state.task);
                },
              },
            })
          : undefined,
      ),
      row(this.host.getProject().name, t("placement.primary")),
      task.parentTaskId
        ? el("small", { cls: "prood-count", text: t("placement.child") })
        : null,
      ...visible.map((m) =>
        row(
          m.projectName,
          m.sectionName ?? t("sections.noSection"),
          editable && m.canEdit
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                text: "⋯",
                attrs: {
                  "aria-label": m.projectName + " · " + t("placement.edit"),
                  "data-membership-edit": m.projectId,
                },
                on: {
                  click: () => {
                    const state = this.host.getState();
                    if (state) this.openPlacementDialog(state.task, m);
                  },
                },
              })
            : undefined,
        ),
      ),
    );
  }

  openPlacementDialog(task: TaskDto, editing?: TaskMembershipDto): void {
    if (
      this.host.isSaving() ||
      this.host.isDeleted() ||
      !this.host.canWrite()
    ) {
      return;
    }
    const t = this.host.t;
    const existing = new Set(this.visibleMemberships().map((m) => m.projectId));
    const candidates = this.host
      .getAvailableProjects()
      .filter(
        (p) =>
          (editing ? p.id === editing.projectId : !existing.has(p.id)) &&
          p.id !== task.effectiveProjectId &&
          !p.archivedAt &&
          !p.deletedAt &&
          canWriteProject(p),
      );
    const dialog = el("dialog", {
      cls: "prood-project-dialog",
      attrs: {
        "aria-labelledby": "placement-heading",
        "data-placement-dialog": true,
      },
    });
    const project = el(
      "select",
      { id: "placement-project", cls: "prood-select", required: true },
      el("option", { val: "", text: t("taskPane.selectProject") }),
      ...candidates.map((p) => el("option", { val: p.id, text: p.name })),
    );
    const section = el("select", {
      id: "placement-section",
      cls: "prood-select",
      disabled: true,
    });
    const error = el("div", {
      attrs: { role: "alert" },
      cls: "prood-error",
    });
    const add = el("button", {
      type: "submit",
      cls: "prood-btn prood-btn-primary",
      disabled: true,
      text: t(editing ? "action.save" : "placement.add"),
    });
    const cancel = el("button", {
      cls: "prood-btn-secondary",
      text: t("action.cancel"),
      on: { click: () => dialog.close() },
    });
    let seq = 0;
    const noSection = () =>
      el("option", { val: "", text: t("sections.noSection") });
    section.append(noSection());
    project.addEventListener("change", async () => {
      const current = ++seq;
      add.disabled = section.disabled = true;
      error.textContent = "";
      section.replaceChildren(noSection());
      if (!project.value) return;
      const res = await listProjectSections(project.value as ProjectId);
      if (current !== seq || !dialog.open) return;
      if (!res.ok) {
        error.textContent = t("error.generic");
        return;
      }
      section.append(
        ...res.data.sections.map((s) =>
          el("option", { val: s.id, text: s.name }),
        ),
      );
      if (editing) section.value = editing.sectionId ?? "";
      section.disabled = !res.data.sections.length;
      add.disabled = false;
    });
    const form = el(
      "form",
      {},
      el("div", {
        cls: "prood-muted",
        text: candidates.length ? t("placement.hint") : t("placement.empty"),
      }),
      candidates.length > 0 &&
        fieldGroup(project.id, t("taskPane.selectProject"), project),
      candidates.length > 0 &&
        fieldGroup(section.id, t("taskPane.section"), section),
      error,
      editing &&
        el("button", {
          type: "button",
          cls: "prood-btn-secondary",
          text: t("placement.remove"),
          attrs: { "data-membership-remove": true },
          on: {
            click: async (event) => {
              if (
                cancel.disabled ||
                this.host.isDeleted() ||
                !this.host.canWrite() ||
                this.host.isSaving()
              ) {
                return;
              }
              const remove = event.currentTarget as HTMLButtonElement;
              remove.disabled =
                cancel.disabled =
                add.disabled =
                section.disabled =
                  true;
              ++seq;
              const result = await changeTaskPlacement(task.id, {
                action: "remove",
                projectId: editing.projectId,
                createdAt: editing.createdAt,
                expectedVersion: task.version,
              });
              if (!dialog.open) return;
              if (!result.ok) {
                error.textContent = t(
                  result.code === "VERSION_CONFLICT"
                    ? "error.conflict"
                    : "error.generic",
                );
                cancel.disabled = false;
                return;
              }
              dialog.close();
              await this.refreshMemberships();
              this.host.opts.onMembershipChanged?.(editing.projectId);
            },
          },
        }),
      el("div", { cls: "prood-actions" }, cancel, candidates.length > 0 && add),
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (
        !project.value ||
        add.disabled ||
        this.host.isDeleted() ||
        !this.host.canWrite() ||
        this.host.isSaving()
      ) {
        return;
      }
      project.disabled =
        section.disabled =
        add.disabled =
        cancel.disabled =
          true;
      const res = await changeTaskPlacement(task.id, {
        ...(editing
          ? {
              action: "section" as const,
              createdAt: editing.createdAt,
              previousSectionId: editing.sectionId,
            }
          : { action: "add" as const }),
        projectId: project.value as ProjectId,
        sectionId: (section.value || null) as SectionId | null,
        expectedVersion: task.version,
      });
      if (!dialog.open || !dialog.isConnected) return;
      if (!res.ok) {
        cancel.disabled = false;
        project.disabled = !!editing;
        section.disabled = section.options.length <= 1;
        add.disabled = res.code === "VERSION_CONFLICT";
        error.textContent = t(
          res.code === "VERSION_CONFLICT" ? "error.conflict" : "error.generic",
        );
        return;
      }
      dialog.close();
      await this.refreshMemberships();
      this.host.opts.onMembershipChanged?.(project.value as ProjectId);
      this.host.setNotice(
        t(
          editing
            ? "placement.updated"
            : res.data.changed
              ? "placement.added"
              : "placement.already",
        ),
      );
      this.host.renderBanners();
    });
    const trigger = document.activeElement;
    dialog.addEventListener("cancel", (e) => {
      if (cancel.disabled) e.preventDefault();
    });
    dialog.addEventListener(
      "close",
      () => {
        dialog.remove();
        if (
          trigger instanceof HTMLElement &&
          trigger.isConnected &&
          !trigger.closest("[hidden]")
        ) {
          trigger.focus();
        } else {
          this.host.element
            .querySelector<HTMLButtonElement>("[data-membership-add]")
            ?.focus();
        }
      },
      { once: true },
    );
    dialog.append(
      el("h2", {
        id: "placement-heading",
        text: t(editing ? "placement.edit" : "placement.addTo"),
      }),
      form,
    );
    this.host.element.append(dialog);
    dialog.showModal();
    if (editing) {
      project.value = editing.projectId;
      project.disabled = true;
      project.dispatchEvent(new Event("change"));
      cancel.focus();
    } else {
      project.focus();
    }
  }

  renderMoveForm(): HTMLFormElement {
    const t = this.host.t;
    const candidates = this.host
      .getAvailableProjects()
      .filter(
        (project) =>
          project.id !== this.host.getProject().id && canWriteProject(project),
      );
    const select = el(
      "select",
      {
        id: "prood-task-pane-move-project",
        cls: "prood-select",
        disabled: this.host.isMoving(),
        attrs: { "data-task-pane-move-project": true },
      },
      el("option", { val: "", text: t("taskPane.selectProject") }),
      ...candidates.map((project) =>
        el("option", { val: project.id, text: project.name }),
      ),
    );
    const button = el("button", {
      type: "submit",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.host.isSaving() || this.host.isMoving(),
      attrs: { "data-task-pane-move-submit": true },
      text: this.host.isMoving() ? t("taskPane.moving") : t("taskPane.move"),
    });
    const warning = el("div", {
      cls: "prood-move-warning",
      attrs: { role: "status", "data-move-warning": true },
      text: this.moveWarning(),
    });
    const cancel = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      text: t("action.cancel"),
      on: {
        click: () => {
          select.value = "";
          warning.hidden = cancel.hidden = true;
          select.focus();
        },
      },
    });
    warning.hidden = cancel.hidden = true;
    select.addEventListener("change", () => {
      warning.hidden = cancel.hidden = !select.value;
      if (select.value) void this.refreshMemberships();
    });
    return el(
      "form",
      {
        cls: "prood-task-pane-row",
        attrs: { "data-task-pane-move-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            const target = select.value as ProjectId | "";
            if (
              !target ||
              this.host.isDeleted() ||
              !this.host.getState()
            ) {
              return;
            }
            void this.handleMove(target, button);
          },
        },
      },
      fieldGroup("prood-task-pane-move-project", t("taskPane.moveTo"), select),
      warning,
      cancel,
      button,
    );
  }

  private confirmFieldLoss(tasks: number, values: number): Promise<boolean> {
    const t = this.host.t;
    const cancel = el("button", {
      cls: "prood-btn-secondary",
      text: t("action.cancel"),
    });
    const apply = el("button", {
      cls: "prood-btn-primary prood-btn-danger",
      text: t("cf.move"),
      attrs: { "data-cf-confirm-move": true },
    });
    const dialog = el(
      "dialog",
      {
        cls: "prood-cf-dialog",
        attrs: { "aria-label": t("taskPane.move") },
      },
      el(
        "div",
        { cls: "prood-cf-body" },
        el("strong", { text: t("cf.loss") }),
        el("p", { text: t("cf.affected", { tasks, values }) }),
        el("div", { cls: "prood-cf-actions" }, cancel, apply),
      ),
    );
    this.host.element.append(dialog);
    this.fieldLossDialog = dialog;
    return new Promise((resolve) => {
      dialog.onkeydown = (e) => e.stopPropagation();
      cancel.onclick = () => dialog.close();
      apply.onclick = () => dialog.close("confirm");
      dialog.onclose = () => {
        if (this.fieldLossDialog === dialog) this.fieldLossDialog = undefined;
        dialog.remove();
        resolve(dialog.returnValue === "confirm");
      };
      dialog.showModal();
      cancel.focus();
    });
  }

  private async handleMove(
    targetProjectId: ProjectId,
    button: HTMLButtonElement,
  ): Promise<void> {
    if (
      !this.host.getState() ||
      this.host.isDeleted() ||
      !this.host.canWrite() ||
      this.reportMoveBlock()
    ) {
      return;
    }
    if (this.host.isDraftDirty()) {
      const saved = await this.host.save();
      if (
        !saved ||
        this.host.isDestroyed() ||
        !this.host.getState() ||
        this.host.isDraftDirty() ||
        this.reportMoveBlock()
      ) {
        return;
      }
    }
    const activeState = this.host.getState()!;
    const expectedVersion = activeState.baseVersion;
    const move = (customFieldGuard: string) =>
      moveTask(this.host.opts.taskId, {
        projectId: targetProjectId,
        expectedVersion,
        customFieldGuard,
      });
    this.host.setMoving(true);
    this.host.setSaving(true);
    this.host.setError("");
    this.host.renderBanners();
    let res: Awaited<ReturnType<typeof moveTask>>;
    try {
      this.host.setFieldsDisabled(true);
      this.host.setContentLocked(true);
      button.disabled = true;
      button.textContent = this.host.t("taskPane.moving");
      res = await move("check");
      while (
        !res.ok &&
        res.status === 409 &&
        res.messageKey === "cf.loss" &&
        typeof res.details?.confirmation === "string" &&
        !this.host.isDestroyed()
      ) {
        const { confirmation, tasks, values } = res.details;
        const approved = await this.confirmFieldLoss(Number(tasks), Number(values));
        if (this.host.isDestroyed() || !approved || !this.host.canWrite() ||
            this.host.isDeleted() || this.host.getState()?.baseVersion !== expectedVersion) return;
        res = await move(confirmation);
      }
    } catch {
      if (!this.host.isDestroyed()) {
        this.host.setError(this.host.t("error.generic"));
        this.host.renderBanners();
      }
      return;
    } finally {
      this.host.setMoving(false);
      this.host.setSaving(false);
      if (!this.host.isDestroyed()) {
        this.host.setContentLocked(false);
        const readOnly = !this.host.canWrite() || this.host.isDeleted();
        this.host.setFieldsDisabled(readOnly);
        const activeMoveButton =
          this.host.element.querySelector<HTMLButtonElement>(
            "[data-task-pane-move-submit]",
          ) ?? button;
        activeMoveButton.disabled = readOnly;
        activeMoveButton.textContent = this.host.t("taskPane.move");
        this.updateMemberships(this.memberships);
      }
    }
    if (this.host.isDestroyed()) return;
    if (!res.ok) {
      this.host.handleFailure(res);
      return;
    }
    if (this.host.isDeleted()) {
      this.host.disableForm();
      return;
    }
    this.host.onTaskMoved(res.data.task);
  }

  private reportMoveBlock(): boolean {
    const reason = this.host.getMoveBlockReason();
    if (!reason) return false;
    if (reason === "taskPane.moveBusy") {
      this.host.notifyBusy(reason);
      return true;
    }
    this.host.setError(this.host.t(reason));
    this.host.renderBanners();
    return true;
  }

  addWork(details = false): void {
    const state = this.host.getState();
    if (
      !state ||
      this.host.isSaving() ||
      this.host.isDeleted() ||
      !this.host.canWrite() ||
      this.logDialog?.open
    ) {
      return;
    }
    const t = this.host.t;
    if (this.host.isDraftDirty()) {
      this.host.setError(t("workLog.saveFirst"));
      this.host.renderBanners();
      return;
    }
    const today = this.host.opts.today?.() ?? businessToday();
    if (details) {
      const version = state.baseVersion;
      this.logDialog = showWorkLog(
        this.host.opts.taskId,
        version,
        today,
        t,
        async (entry) => {
          if (
            this.host.isDraftDirty() ||
            this.host.getState()?.baseVersion !== version
          ) {
            return "planning.conflict";
          }
          if (await this.host.save(undefined, entry)) return null;
          return this.host.getConflictVersion() != null
            ? "planning.conflict"
            : "workLog.invalid";
        },
      );
      return;
    }
    const date = el("input", {
      cls: "prood-input",
      type: "date",
      val: today,
      attrs: { max: today, required: true, "data-work-date": true },
    });
    const hours = el("input", {
      cls: "prood-input",
      type: "number",
      attrs: {
        min: 0.01,
        max: 24,
        step: 0.01,
        required: true,
        "data-work-hours": true,
      },
    });
    const submit = el("button", {
      type: "submit",
      cls: "prood-btn-primary",
      text: t("taskPane.save"),
      attrs: { "data-work-submit": true },
    });
    const cancel = el("button", {
      type: "button",
      cls: "prood-btn-secondary",
      text: t("action.cancel"),
    });
    const status = el("small", {
      attrs: { role: "status" },
      text: t("workLog.self"),
    });
    const form = el(
      "form",
      { cls: "work-entry" },
      el("strong", { text: t("workLog.add") }),
      status,
      el("label", {}, t("wf.workDay"), date),
      el("label", {}, t("wf.hours"), hours),
      el("footer", {}, cancel, submit),
    );
    const dialog = (this.logDialog = el(
      "dialog",
      {
        cls: "shift-dialog work-dialog",
        attrs: { "aria-label": t("workLog.add") },
      },
      form,
    ));
    dialog.onkeydown = (e) => e.stopPropagation();
    dialog.oncancel = (e) => {
      if (this.host.isSaving()) e.preventDefault();
    };
    dialog.onclose = () => dialog.remove();
    cancel.onclick = () => dialog.close();
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
      n.toString(16).padStart(8, "0"),
    ).join("");
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled || this.host.isDraftDirty() || this.host.isDestroyed()) {
        return;
      }
      submit.disabled =
        cancel.disabled =
        hours.disabled =
        date.disabled =
          true;
      if (
        await this.host.save(undefined, {
          id,
          date: date.value,
          hours: hours.valueAsNumber,
        })
      ) {
        dialog.close();
        this.host.element
          .querySelector<HTMLButtonElement>("[data-work-add]")
          ?.focus({ preventScroll: true });
      } else {
        cancel.disabled = false;
        submit.disabled =
          hours.disabled =
          date.disabled =
            this.host.getConflictVersion() != null;
        status.textContent = t(
          this.host.getConflictVersion() != null
            ? "planning.conflict"
            : "workLog.invalid",
        );
      }
    };
    document.body.append(dialog);
    dialog.showModal();
    hours.focus();
  }

  async handleCopy(): Promise<void> {
    if (!this.canStartTaskMutation()) return;
    this.taskMutationPending = true;
    let res: Awaited<ReturnType<typeof copyTask>> | null;
    try {
      res = await copyTask(this.host.opts.taskId);
    } catch {
      res = null;
    } finally {
      this.taskMutationPending = false;
      if (!this.host.isDestroyed()) this.host.onMutationSettled();
    }
    if (this.host.isDestroyed()) return;
    if (!res?.ok) {
      this.host.setError(this.host.t("error.generic"));
      this.host.renderBanners();
      return;
    }
    this.host.setNotice(this.host.t("taskPane.copied"));
    this.host.renderBanners();
    this.host.opts.onCopyCreated(res.data.task);
  }

  async handleDelete(button: HTMLButtonElement): Promise<void> {
    if (!this.canStartTaskMutation()) return;
    const version = this.host.getState()?.baseVersion;
    if (version === undefined || this.host.getConflictVersion() !== null) return;
    if (this.deleteVersion !== version) {
      this.deleteVersion = version;
      button.textContent = this.host.t("taskPane.deleteConfirm");
      button.setAttribute("data-task-pane-delete-confirm", "");
      return;
    }
    this.taskMutationPending = true;
    this.host.setError("");
    let res: Awaited<ReturnType<typeof deleteTask>> | null;
    try {
      button.disabled = true;
      this.host.setContentLocked(true);
      res = await deleteTask(this.host.opts.taskId, version);
    } catch {
      res = null;
    } finally {
      this.taskMutationPending = false;
      if (!this.host.isDestroyed()) {
        this.host.setContentLocked(false);
        this.host.onMutationSettled();
      }
    }
    if (this.host.isDestroyed()) return;
    if (!res?.ok) {
      const activeDeleteButton =
        this.host.element.querySelector<HTMLButtonElement>(
          "[data-task-pane-delete]",
        ) ?? button;
      this.resetDeleteArmed();
      activeDeleteButton.removeAttribute("data-task-pane-delete-confirm");
      activeDeleteButton.textContent = this.host.t("taskPane.delete");
      if (res?.code === "VERSION_CONFLICT") {
        activeDeleteButton.disabled = true;
        this.host.handleFailure(res);
        return;
      }
      activeDeleteButton.disabled =
        !this.host.canWrite() || this.host.isDeleted() || this.host.isMoving();
      this.host.setError(this.host.t("taskPane.deleteError"));
      this.host.renderBanners();
      return;
    }
    this.host.setNotice(this.host.t("taskPane.deletedNotice"));
    this.host.onDeleted();
    this.host.opts.onTaskDeleted(this.host.opts.taskId);
  }

  private canStartTaskMutation(): boolean {
    if (this.host.isDestroyed() || this.host.isDeleted() || !this.host.canWrite()) return false;
    if (!this.host.hasPendingMutation()) return true;
    this.host.notifyBusy();
    return false;
  }

  destroy(): void {
    this.logDialog?.close();
    this.fieldLossDialog?.close();
  }
}
