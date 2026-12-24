import { singleSelect } from "../single-select.js";
import type {
  CustomFieldDefinitionDto,
  ProjectMemberDto,
} from "@prood/contracts";
import type { CustomFieldValue } from "@prood/domain";
import { enableChoiceSearch } from "./quick-fields.js";
import { customFieldLabel } from "../custom-field-label.js";
import { alertBanner, el, fieldGroup } from "../dom.js";
import {
  listCustomFields,
  loadProjectMembersCached,
  setTaskCustomFieldValues,
} from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

function areFieldValuesEqual(
  fieldType: CustomFieldDefinitionDto["fieldType"],
  draftVal: CustomFieldValue | null | undefined,
  savedVal: CustomFieldValue | undefined,
): boolean {
  if (fieldType === "multi_select") {
    const a = Array.isArray(draftVal) ? [...draftVal].sort() : [];
    const b = Array.isArray(savedVal) ? [...savedVal].sort() : [];
    return a.length === b.length && a.every((v, idx) => v === b[idx]);
  }
  return (draftVal ?? null) === (savedVal ?? null);
}

/** Manages typed custom field values on a single task in the Task Pane. */
export class TaskPaneCustomFieldsSection {
  private definitions: CustomFieldDefinitionDto[] = [];
  private members: ProjectMemberDto[] = [];
  private loadedForProjectId: string | null = null;
  private loaded = false;
  private loadFailed = false;
  private seq = 0;
  private saving = false;
  private error = "";
  private notice = "";
  private draft: Record<string, CustomFieldValue | null> = {};
  // Capture the value at first edit. An unrelated SSE update may advance the
  // task version but must not implicitly accept a change to this field.
  private editBase = new Map<string, CustomFieldValue | undefined>();

  constructor(private readonly host: TaskPaneSectionHost) {}

  getFilledCount(): number {
    const saved = this.host.getState()?.task.customFields;
    if (!saved) return 0;
    let count = 0;
    for (const def of this.definitions) {
      const val = saved[def.id];
      if (val === undefined || val === null || val === "") continue;
      if (Array.isArray(val) && val.length === 0) continue;
      count += 1;
    }
    return count;
  }

  resetDraft(): void {
    this.error = "";
    this.notice = "";
    this.editBase.clear();
    this.syncDraftFromTask(false);
  }

  private syncDraftFromTask(preserveDirty = false): void {
    const task = this.host.getState()?.task;
    const next: Record<string, CustomFieldValue | null> = {};
    const existing = task?.customFields ?? {};
    const activeIds = new Set(this.definitions.map((d) => d.id));
    for (const dirtyId of this.editBase.keys()) {
      if (!activeIds.has(dirtyId as CustomFieldDefinitionDto["id"])) {
        this.editBase.delete(dirtyId);
      }
    }
    for (const def of this.definitions) {
      if (preserveDirty && this.editBase.has(def.id) &&
          !areFieldValuesEqual(def.fieldType, this.draft[def.id], existing[def.id])) {
        const cur = this.draft[def.id];
        next[def.id] = Array.isArray(cur) ? [...cur] : (cur ?? null);
        continue;
      }
      this.editBase.delete(def.id);
      const val = existing[def.id];
      if (val === undefined) {
        next[def.id] = null;
      } else if (Array.isArray(val)) {
        next[def.id] = [...val];
      } else {
        next[def.id] = val;
      }
    }
    this.draft = next;
  }

  hasPendingField(id: string): boolean {
    return this.editBase.has(id) && (this.saving || this.hasUnsavedChanges());
  }

  hasUnsavedChanges(): boolean {
    const task = this.host.getState()?.task;
    if (!task) return false;
    const saved = task.customFields ?? {};
    for (const def of this.definitions) {
      if (!areFieldValuesEqual(def.fieldType, this.draft[def.id], saved[def.id])) {
        return true;
      }
    }
    return false;
  }

  hasPendingMutation(): boolean {
    return this.saving;
  }

  async saveDraftForLeave(): Promise<boolean> {
    await this.handleSave();
    return !this.hasUnsavedChanges();
  }

  async load(force = false): Promise<void> {
    const state = this.host.getState();
    const project = this.host.getProject();
    if (!state) return;
    if (!force && this.loaded && this.loadedForProjectId === project.id) {
      if (!this.hasUnsavedChanges()) {
        this.syncDraftFromTask(true);
        this.render();
      }
      return;
    }
    const seq = ++this.seq;
    const [cfRes, membersRes] = await Promise.all([
      listCustomFields(project.id, false),
      loadProjectMembersCached(project.id),
    ]);
    if (this.host.isDestroyed() || seq !== this.seq || this.host.getProject().id !== project.id) return;
    if (cfRes.ok && Array.isArray(cfRes.data?.fields)) {
      this.loadFailed = false;
      this.definitions = cfRes.data.fields.filter(f => f.deletedAt === null && f.projectId === project.id);
      this.members = Array.isArray(membersRes) ? membersRes : [];
    } else {
      // An unavailable definition list does not mean the fields were deleted.
      // Never carry cached values across projects or access revocation.
      this.loadFailed = true;
      const transient = !cfRes.ok && (cfRes.status === 0 || cfRes.status === 408 ||
        cfRes.status === 429 || cfRes.status >= 500);
      if (!transient || this.loadedForProjectId !== project.id) {
        this.definitions = [];
        this.members = [];
      }
    }
    this.loaded = true;
    this.loadedForProjectId = project.id;
    this.syncDraftFromTask(true);
    this.render();
  }

  /** Re-syncs clean custom-field entries from the current host task snapshot while preserving dirty edits. */
  reconcileFromTask(): void {
    // A task can move before the first definition request finishes.
    const project = this.host.getProject();
    if (this.loadedForProjectId !== project.id) {
      void this.load(true);
      return;
    }
    this.syncDraftFromTask(true);
    this.render();
  }

  render(): void {
    if (typeof document === "undefined") return;
    const slot = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-custom-fields]",
    );
    if (!slot) return;
    const state = this.host.getState();
    if (!state) {
      slot.replaceChildren();
      return;
    }
    const t = this.host.t;
    const locked =
      !this.host.canWrite() || this.host.isDeleted() || this.saving || this.loadFailed;

    if (!this.loaded || this.loadedForProjectId !== this.host.getProject().id) {
      slot.replaceChildren(
        el("p", { cls: "prood-muted", text: t("auth.loading") }),
      );
      this.host.onSectionMetaChanged?.();
      return;
    }

    const retry = this.loadFailed ? el("div", { cls: "prood-auth-feedback", attrs: { role: "alert" } },
      t("taskPane.customFields.loadFailed"), " ",
      el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("personal.retry"),
        attrs: { "data-task-cf-retry": true }, disabled: this.host.isDeleted(),
        on: { click: () => void this.load(true) } })) : null;

    if (this.definitions.length === 0) {
      slot.replaceChildren(
        retry ?? el("p", {
          cls: "prood-muted",
          attrs: { "data-task-cf-empty": true },
          text: t("taskPane.customFields.empty"),
        }),
      );
      this.host.onSectionMetaChanged?.();
      return;
    }

    const controls: HTMLElement[] = [];
    let hasConflict = false;
    for (const def of this.definitions) {
      const saved = state.task.customFields?.[def.id];
      const beginEdit = () => {
        if (!this.editBase.has(def.id)) this.editBase.set(def.id, saved);
      };
      const val = this.draft[def.id] ?? null;
      const controlId = `prood-task-cf-${def.id}`;
      let control: HTMLElement;

      switch (def.fieldType) {
        case "text": {
          const input = el("input", {
            id: controlId,
            type: "text",
            cls: "prood-input",
            val: typeof val === "string" ? val : "",
            disabled: locked,
            attrs: { "data-task-cf-input": def.id },
            on: {
              input: () => {
                beginEdit();
                this.draft[def.id] = input.value === "" ? null : input.value;
              },
            },
          });
          control = input;
          break;
        }
        case "number": {
          const input = el("input", {
            id: controlId,
            type: "number",
            cls: "prood-input",
            val: typeof val === "number" ? String(val) : "",
            disabled: locked,
            attrs: { step: "any", "data-task-cf-input": def.id },
            on: {
              input: () => {
                beginEdit();
                if (input.value.trim() === "") {
                  this.draft[def.id] = null;
                } else {
                  const num = Number(input.value);
                  this.draft[def.id] = Number.isFinite(num) ? num : null;
                }
              },
            },
          });
          control = input;
          break;
        }
        case "date": {
          const input = el("input", {
            id: controlId,
            type: "date",
            cls: "prood-input",
            val: typeof val === "string" ? val : "",
            disabled: locked,
            attrs: { "data-task-cf-input": def.id },
            on: {
              change: () => {
                beginEdit();
                this.draft[def.id] = input.value === "" ? null : input.value;
              },
            },
          });
          control = input;
          break;
        }
        case "boolean": {
          const select = el(
            "select",
            {
              id: controlId,
              cls: "prood-input",
              disabled: locked,
              attrs: { "data-task-cf-input": def.id },
              on: {
                change: () => {
                  beginEdit();
                  this.draft[def.id] =
                    select.value === "true"
                      ? true
                      : select.value === "false"
                        ? false
                        : null;
                },
              },
            },
            el("option", {
              val: "",
              text: t("taskPane.customFields.unset"),
              selected: val === null,
            }),
            el("option", {
              val: "true",
              text: t("taskPane.customFields.boolTrue"),
              selected: val === true,
            }),
            el("option", {
              val: "false",
              text: t("taskPane.customFields.boolFalse"),
              selected: val === false,
            }),
          );
          control = select;
          break;
        }
        case "single_select": {
          const select = singleSelect(def.options, typeof val === "string" ? val : null, {
            id: controlId, disabled: locked, unset: t("taskPane.customFields.unset"),
            archivedLabel: t("cf.retired"), attrs: { "data-task-cf-input": def.id },
          });
          select.onchange = () => {
            beginEdit();
            this.draft[def.id] = select.value || null;
          };
          enableChoiceSearch(this.host, select, def.name);
          control = select;
          break;
        }
        case "multi_select": {
          const selectedSet = new Set(Array.isArray(val) ? val : []);
          const visibleOptions = def.options.filter(
            (o) => !o.archived || selectedSet.has(o.id),
          );
          control = el(
            "div",
            {
              id: controlId,
              cls: "prood-row prood-row-wrap prood-row-gap-xs",
              attrs: { "data-task-cf-input": def.id },
            },
            ...visibleOptions.map((opt) => {
              const cb = el("input", {
                type: "checkbox",
                disabled: locked,
                attrs: {
                  "data-task-cf-multi": def.id,
                  value: opt.id,
                },
                on: {
                  change: () => {
                    beginEdit();
                    const nextSet = new Set(
                      Array.isArray(this.draft[def.id])
                        ? (this.draft[def.id] as string[])
                        : [],
                    );
                    if (cb.checked) nextSet.add(opt.id);
                    else nextSet.delete(opt.id);
                    this.draft[def.id] =
                      nextSet.size > 0 ? Array.from(nextSet) : null;
                  },
                },
              });
              cb.checked = selectedSet.has(opt.id);
              return el(
                "label",
                { cls: "prood-checkbox-row" },
                cb,
                el("span", { text: opt.label }),
              );
            }),
          );
          break;
        }
        case "user": {
          const select = el(
            "select",
            {
              id: controlId,
              cls: "prood-input",
              disabled: locked,
              attrs: { "data-task-cf-input": def.id },
              on: {
                change: () => {
                  beginEdit();
                  this.draft[def.id] = select.value === "" ? null : select.value;
                },
              },
            },
            el("option", {
              val: "",
              text: t("taskPane.customFields.unset"),
              selected: typeof val !== "string" || val === "",
            }),
            ...this.members.map((m) =>
              el("option", {
                val: m.userId,
                text: m.displayName,
                selected: val === m.userId,
              }),
            ),
          );
          control = select;
          break;
        }
      }

      if (!locked && this.editBase.has(def.id) &&
          !areFieldValuesEqual(def.fieldType, this.editBase.get(def.id), saved)) {
        hasConflict = true;
        const current = customFieldLabel(def, saved, t, this.members);
        control = el("div", { cls: "prood-stack", attrs: { "data-task-cf-conflict": def.id } },
          control, alertBanner(t("cf.conflict")),
          el("span", { text: t("cf.latest") + " · " + current }),
          el("div", { cls: "prood-row prood-row-wrap prood-row-gap-xs" },
            el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("cf.discard"),
              on: { click: () => { this.editBase.delete(def.id); this.reconcileFromTask(); } } }),
            el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("cf.keep"),
              attrs: { "data-task-cf-keep": def.id },
              on: { click: () => { this.editBase.set(def.id, saved); this.render(); } } })));
      }
      controls.push(
        fieldGroup(
          controlId,
          def.required ? `${def.name} *` : def.name,
          control,
        ),
      );
    }

    const actions = !locked
      ? el(
          "div",
          { cls: "prood-row prood-row-gap-xs" },
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: this.saving || hasConflict,
            attrs: { "data-task-cf-save": true },
            text: this.saving
              ? t("taskPane.customFields.saving")
              : t("taskPane.customFields.save"),
            on: {
              click: () => void this.handleSave(),
            },
          }),
        )
      : null;

    const nodes: Array<HTMLElement | null> = [
      retry ?? alertBanner(this.error, this.notice),
      el("div", { cls: "prood-task-pane-grid prood-task-pane-prop-grid" }, ...controls),
      actions,
    ];
    slot.replaceChildren(
      ...nodes.filter((n): n is HTMLElement => n !== null),
    );
    this.host.onSectionMetaChanged?.();
  }

  private async handleSave(): Promise<void> {
    const state = this.host.getState();
    if (!state || this.saving || this.loadFailed || this.loadedForProjectId !== this.host.getProject().id ||
        !this.host.canWrite() || this.host.isDeleted()) return;
    const saved = state.task.customFields ?? {};
    const changedValues: Record<string, CustomFieldValue | null> = {};
    for (const def of this.definitions) {
      if (!this.editBase.has(def.id)) continue;
      if (!areFieldValuesEqual(def.fieldType, this.editBase.get(def.id), saved[def.id])) {
        this.render();
        return;
      }
      const nextVal = this.draft[def.id] ?? null;
      if (!areFieldValuesEqual(def.fieldType, nextVal, saved[def.id])) {
        changedValues[def.id] = nextVal;
      }
    }
    if (Object.keys(changedValues).length === 0) {
      return;
    }
    const submittedTaskVersion = state.task.version;
    this.saving = true;
    this.error = "";
    this.notice = "";
    this.render();
    const res = await setTaskCustomFieldValues(state.task.id, {
      expectedTaskVersion: submittedTaskVersion,
      values: changedValues,
    });
    this.saving = false;
    if (this.host.isDestroyed()) return;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      if (res.status === 409 && !this.host.isDraftDirty()) {
        await this.host.syncFromServer();
        if (this.host.isDestroyed()) return;
      }
      this.error = this.host.t(res.messageKey as never);
      this.render();
      return;
    }
    this.editBase.clear();
    this.notice = this.host.t("taskPane.customFields.saved");
    this.host.applyCustomFieldsSaved?.(
      submittedTaskVersion,
      res.data.taskVersion,
      res.data.customFields,
    );
    if (!this.host.isDraftDirty()) {
      await this.host.syncFromServer();
    }
    this.syncDraftFromTask(false);
    this.render();
  }
}
