import type {
  CustomFieldDefinitionDto,
  ProjectMemberDto,
} from "@prood/contracts";
import type { CustomFieldValue } from "@prood/domain";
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
  private seq = 0;
  private saving = false;
  private error = "";
  private notice = "";
  private draft: Record<string, CustomFieldValue | null> = {};
  private dirtyFieldIds = new Set<string>();

  constructor(private readonly host: TaskPaneSectionHost) {}

  resetDraft(): void {
    this.error = "";
    this.notice = "";
    this.dirtyFieldIds.clear();
    this.syncDraftFromTask(false);
  }

  private syncDraftFromTask(preserveDirty = false): void {
    const task = this.host.getState()?.task;
    const next: Record<string, CustomFieldValue | null> = {};
    const existing = task?.customFields ?? {};
    const activeIds = new Set(this.definitions.map((d) => d.id));
    for (const dirtyId of Array.from(this.dirtyFieldIds)) {
      if (!activeIds.has(dirtyId as CustomFieldDefinitionDto["id"])) {
        this.dirtyFieldIds.delete(dirtyId);
      }
    }
    for (const def of this.definitions) {
      if (preserveDirty && this.dirtyFieldIds.has(def.id)) {
        const cur = this.draft[def.id];
        next[def.id] = Array.isArray(cur) ? [...cur] : (cur ?? null);
        continue;
      }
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
    if (this.host.isDestroyed() || seq !== this.seq) return;
    this.loaded = true;
    this.loadedForProjectId = project.id;
    if (cfRes.ok && Array.isArray(cfRes.data?.fields)) {
      this.definitions = cfRes.data.fields.filter((f) => f.deletedAt === null);
    } else if (!cfRes.ok) {
      this.definitions = [];
    }
    this.members = Array.isArray(membersRes) ? membersRes : [];
    this.syncDraftFromTask(true);
    this.render();
  }

  /** Re-syncs clean custom-field entries from the current host task snapshot while preserving dirty edits. */
  reconcileFromTask(): void {
    if (!this.loaded) return;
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
      !this.host.canWrite() || this.host.isDeleted() || this.saving;

    if (!this.loaded) {
      slot.replaceChildren(
        el("p", { cls: "prood-muted", text: t("auth.loading") }),
      );
      return;
    }

    if (this.definitions.length === 0) {
      slot.replaceChildren(
        el("p", {
          cls: "prood-muted",
          attrs: { "data-task-cf-empty": true },
          text: t("taskPane.customFields.empty"),
        }),
      );
      return;
    }

    const controls: HTMLElement[] = [];
    for (const def of this.definitions) {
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
                this.dirtyFieldIds.add(def.id);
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
                this.dirtyFieldIds.add(def.id);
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
                this.dirtyFieldIds.add(def.id);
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
                  this.dirtyFieldIds.add(def.id);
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
          const visibleOptions = def.options.filter(
            (o) => !o.archived || val === o.id,
          );
          const select = el(
            "select",
            {
              id: controlId,
              cls: "prood-input",
              disabled: locked,
              attrs: { "data-task-cf-input": def.id },
              on: {
                change: () => {
                  this.dirtyFieldIds.add(def.id);
                  this.draft[def.id] = select.value === "" ? null : select.value;
                },
              },
            },
            el("option", {
              val: "",
              text: t("taskPane.customFields.unset"),
              selected: typeof val !== "string" || val === "",
            }),
            ...visibleOptions.map((opt) =>
              el("option", {
                val: opt.id,
                text: opt.label,
                selected: val === opt.id,
              }),
            ),
          );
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
                    this.dirtyFieldIds.add(def.id);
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
                  this.dirtyFieldIds.add(def.id);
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
            disabled: this.saving,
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
      alertBanner(this.error, this.notice),
      el("div", { cls: "prood-task-pane-grid prood-task-pane-prop-grid" }, ...controls),
      actions,
    ];
    slot.replaceChildren(
      ...nodes.filter((n): n is HTMLElement => n !== null),
    );
  }

  private async handleSave(): Promise<void> {
    const state = this.host.getState();
    if (!state || this.saving) return;
    const saved = state.task.customFields ?? {};
    const changedValues: Record<string, CustomFieldValue | null> = {};
    for (const def of this.definitions) {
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
    if (!res.ok) {
      this.error = this.host.t(res.messageKey as never);
      this.render();
      return;
    }
    this.dirtyFieldIds.clear();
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
