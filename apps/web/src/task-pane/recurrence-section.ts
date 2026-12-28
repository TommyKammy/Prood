import type {
  TaskRecurrenceDto,
  UpsertTaskRecurrenceRequest,
} from "@prood/contracts";
import type { RecurrenceEndMode, RecurrenceFrequency } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  deleteTaskRecurrence,
  getTaskRecurrence,
  upsertTaskRecurrence,
} from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

const WEEKDAY_NUMBERS: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

/** Manages completion-triggered single-task recurrence rules inside the Task Pane. */
export class TaskPaneRecurrenceSection {
  private recurrence: TaskRecurrenceDto | null = null;
  // undefined means no pending refresh. null means the rule was removed remotely.
  private pendingRule: TaskRecurrenceDto | null | undefined;
  private loaded = false;
  private seq = 0;
  private saving = false;
  private error = "";
  private notice = "";
  private frequencyDraft: RecurrenceFrequency | "none" = "none";
  private intervalDraft = 1;
  private daysOfWeekDraft = new Set<number>();
  private dayOfMonthDraft = "";
  private endModeDraft: RecurrenceEndMode = "never";
  private endDateDraft = "";
  private maxOccurrencesDraft = "";
  private enabledDraft = true;

  constructor(private readonly host: TaskPaneSectionHost) {}

  hasActiveRule(): boolean {
    return this.recurrence?.enabled === true;
  }

  private isDraftModified(): boolean {
    if (this.pendingRule !== undefined) return true;
    const rule = this.recurrence;
    if (!rule) {
      return this.frequencyDraft !== "none";
    }
    if (this.frequencyDraft !== rule.frequency) {
      return true;
    }
    if (this.intervalDraft !== rule.interval) {
      return true;
    }
    if (this.endModeDraft !== rule.endMode) {
      return true;
    }
    if (this.enabledDraft !== rule.enabled) {
      return true;
    }
    if (this.frequencyDraft === "weekly") {
      if (
        this.daysOfWeekDraft.size !== rule.daysOfWeek.length ||
        rule.daysOfWeek.some((d) => !this.daysOfWeekDraft.has(d))
      ) {
        return true;
      }
    }
    if (this.frequencyDraft === "monthly") {
      const savedDom = rule.dayOfMonth !== null ? String(rule.dayOfMonth) : "";
      if (this.dayOfMonthDraft.trim() !== savedDom) {
        return true;
      }
    }
    if (this.endModeDraft === "until_date") {
      if (this.endDateDraft.trim() !== (rule.endDate ?? "")) {
        return true;
      }
    }
    if (this.endModeDraft === "max_occurrences") {
      const savedMax =
        rule.maxOccurrences !== null ? String(rule.maxOccurrences) : "";
      if (this.maxOccurrencesDraft.trim() !== savedMax) {
        return true;
      }
    }
    return false;
  }

  private syncDiscardButton(): void {
    if (typeof document === "undefined") return;
    const btn = this.host.element.querySelector<HTMLButtonElement>(
      "[data-recurrence-discard]",
    );
    if (!btn) return;
    const canWrite = this.host.canWrite() && !this.host.isDeleted();
    btn.hidden = !(canWrite && this.isDraftModified());
  }

  hasUnsavedChanges(): boolean {
    return this.isDraftModified();
  }

  hasPendingMutation(): boolean {
    return this.saving;
  }

  async saveDraftForLeave(): Promise<boolean> {
    await this.handleSave();
    return !this.hasUnsavedChanges();
  }

  resetDraft(): void {
    if (this.pendingRule !== undefined) {
      this.recurrence = this.pendingRule;
      this.pendingRule = undefined;
    }
    this.error = "";
    this.notice = "";
    this.syncDraftFromRule(this.recurrence);
    this.render();
  }

  private syncDraftFromRule(rule: TaskRecurrenceDto | null): void {
    if (!rule) {
      this.frequencyDraft = "none";
      this.intervalDraft = 1;
      this.daysOfWeekDraft = new Set();
      this.dayOfMonthDraft = "";
      this.endModeDraft = "never";
      this.endDateDraft = "";
      this.maxOccurrencesDraft = "";
      this.enabledDraft = true;
      return;
    }
    this.frequencyDraft = rule.frequency;
    this.intervalDraft = rule.interval;
    this.daysOfWeekDraft = new Set(rule.daysOfWeek);
    this.dayOfMonthDraft =
      rule.dayOfMonth !== null ? String(rule.dayOfMonth) : "";
    this.endModeDraft = rule.endMode;
    this.endDateDraft = rule.endDate ?? "";
    this.maxOccurrencesDraft =
      rule.maxOccurrences !== null ? String(rule.maxOccurrences) : "";
    this.enabledDraft = rule.enabled;
  }

  async load(): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted() || this.saving) return;
    const seq = ++this.seq;
    const res = await getTaskRecurrence(this.host.opts.taskId);
    if (this.host.isDestroyed() || seq !== this.seq) return;
    this.loaded = true;
    if (!res.ok) {
      this.render();
      return;
    }
    const wasModified = this.isDraftModified();
    const latest = res.data.recurrence ?? null;
    if (wasModified && (this.pendingRule !== undefined ||
        latest?.id !== this.recurrence?.id || latest?.version !== this.recurrence?.version)) {
      this.pendingRule = latest;
      this.notice = "";
    } else {
      this.recurrence = latest;
      if (!wasModified) this.syncDraftFromRule(latest);
    }
    this.render();
  }

  private async handleSave(): Promise<void> {
    if (this.saving || this.pendingRule !== undefined || !this.host.canWrite() || this.host.isDeleted()) return;
    if (this.frequencyDraft === "none") {
      if (!this.recurrence) return;
      await this.handleDelete();
      return;
    }
    const seq = ++this.seq;

    const payload: UpsertTaskRecurrenceRequest = {
      frequency: this.frequencyDraft,
      interval: Math.max(1, Math.min(365, Math.trunc(this.intervalDraft) || 1)),
      ...(this.frequencyDraft === "weekly" && this.daysOfWeekDraft.size > 0
        ? { daysOfWeek: Array.from(this.daysOfWeekDraft).sort((a, b) => a - b) }
        : {}),
      ...(this.frequencyDraft === "monthly" && this.dayOfMonthDraft.trim() !== ""
        ? { dayOfMonth: Number(this.dayOfMonthDraft.trim()) }
        : {}),
      endMode: this.endModeDraft,
      ...(this.endModeDraft === "until_date"
        ? { endDate: this.endDateDraft.trim() || null }
        : {}),
      ...(this.endModeDraft === "max_occurrences"
        ? {
            maxOccurrences:
              this.maxOccurrencesDraft.trim() !== ""
                ? Number(this.maxOccurrencesDraft.trim())
                : null,
          }
        : {}),
      enabled: this.enabledDraft,
      ...(this.recurrence ? {
        expectedVersion: this.recurrence.version,
        expectedRecurrenceId: this.recurrence.id,
      } : {}),
    };

    this.saving = true;
    this.error = "";
    this.notice = "";
    this.render();
    const res = await upsertTaskRecurrence(this.host.opts.taskId, payload);
    this.saving = false;
    if (this.host.isDestroyed() || seq !== this.seq) return;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.error = this.host.t(res.messageKey as MessageKey);
      if (res.status === 409) {
        void this.load();
      }
      this.render();
      return;
    }
    this.recurrence = res.data.recurrence;
    this.syncDraftFromRule(this.recurrence);
    this.notice = this.host.t("taskPane.recurrence.saved");
    this.render();
  }

  private async handleDelete(): Promise<void> {
    if (this.saving || this.pendingRule !== undefined || !this.host.canWrite() || this.host.isDeleted()) return;
    const rule = this.recurrence;
    if (!rule) return;
    const seq = ++this.seq;
    this.saving = true;
    this.error = "";
    this.notice = "";
    this.render();
    const res = await deleteTaskRecurrence(this.host.opts.taskId, rule.id, rule.version);
    this.saving = false;
    if (this.host.isDestroyed() || seq !== this.seq) return;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.error = this.host.t(res.messageKey as MessageKey);
      if (res.code === "VERSION_CONFLICT") void this.load();
      this.render();
      return;
    }
    this.recurrence = null;
    this.syncDraftFromRule(null);
    this.notice = this.host.t("taskPane.recurrence.removed");
    this.render();
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-recurrence]");
    if (!hostEl) return;

    const t = this.host.t;
    const canWrite = this.host.canWrite() && !this.host.isDeleted();
    const nodes: Array<Node | null> = [];

    if (this.error || this.pendingRule !== undefined) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-recurrence-error": true },
          text: this.pendingRule !== undefined ? t("taskPane.recurrence.conflict") : this.error,
        }),
      );
    }
    if (this.notice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { role: "status", "data-recurrence-notice": true },
          text: this.notice,
        }),
      );
    }

    const freqSelect = el(
      "select",
      {
        cls: "prood-select",
        disabled: !canWrite || this.saving,
        attrs: {
          "aria-label": t("taskPane.recurrence.frequency"),
          "data-recurrence-frequency": true,
        },
        on: {
          change: () => {
            this.frequencyDraft = freqSelect.value as
              | RecurrenceFrequency
              | "none";
            this.error = "";
            this.notice = "";
            this.render();
          },
        },
      },
      el("option", {
        val: "none",
        text: t("taskPane.recurrence.none"),
        selected: this.frequencyDraft === "none",
      }),
      ...(["daily", "weekly", "monthly", "yearly"] as RecurrenceFrequency[]).map(
        (freq) =>
          el("option", {
            val: freq,
            text: t(`taskPane.recurrence.freq.${freq}`),
            selected: this.frequencyDraft === freq,
          }),
      ),
    );

    if (this.frequencyDraft === "none") {
      nodes.push(
        el(
          "div",
          { cls: "prood-recurrence-grid" },
          el(
            "label",
            { cls: "prood-field" },
            el("span", { cls: "prood-label", text: t("taskPane.recurrence.frequency") }),
            freqSelect,
          ),
        ),
      );
      if (canWrite && (this.recurrence || this.pendingRule !== undefined)) {
        nodes.push(
          el(
            "div",
            { cls: "prood-recurrence-actions" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.saving || this.pendingRule !== undefined,
              attrs: { "data-recurrence-delete": true, hidden: !this.recurrence },
              text: t("taskPane.recurrence.remove"),
              on: { click: () => void this.handleDelete() },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.saving,
              attrs: {
                "data-recurrence-discard": true,
                ...(this.isDraftModified() ? {} : { hidden: true }),
              },
              text: t("taskPane.discard"),
              on: { click: () => this.resetDraft() },
            }),
          ),
        );
      }
      hostEl.replaceChildren(...nodes.filter((n): n is Node => n !== null));
      return;
    }

    const intervalInput = el("input", {
      type: "number",
      cls: "prood-input",
      val: String(this.intervalDraft),
      disabled: !canWrite || this.saving,
      attrs: {
        min: "1",
        max: "365",
        "aria-label": t("taskPane.recurrence.interval"),
        "data-recurrence-interval": true,
      },
      on: {
        input: () => {
          const parsed = Number(intervalInput.value);
          if (Number.isFinite(parsed) && parsed >= 1) {
            this.intervalDraft = Math.trunc(parsed);
          }
          this.syncDiscardButton();
        },
      },
    });

    const endModeSelect = el(
      "select",
      {
        cls: "prood-select",
        disabled: !canWrite || this.saving,
        attrs: {
          "aria-label": t("taskPane.recurrence.endMode"),
          "data-recurrence-end-mode": true,
        },
        on: {
          change: () => {
            this.endModeDraft = endModeSelect.value as RecurrenceEndMode;
            this.render();
          },
        },
      },
      ...(
        ["never", "until_date", "max_occurrences"] as RecurrenceEndMode[]
      ).map((mode) =>
        el("option", {
          val: mode,
          text: t(`taskPane.recurrence.end.${mode}`),
          selected: this.endModeDraft === mode,
        }),
      ),
    );

    const gridChildren: HTMLElement[] = [
      el(
        "label",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("taskPane.recurrence.frequency") }),
        freqSelect,
      ),
      el(
        "label",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("taskPane.recurrence.interval") }),
        intervalInput,
      ),
      el(
        "label",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("taskPane.recurrence.endMode") }),
        endModeSelect,
      ),
    ];

    if (this.frequencyDraft === "monthly") {
      const domInput = el("input", {
        type: "number",
        cls: "prood-input",
        val: this.dayOfMonthDraft,
        disabled: !canWrite || this.saving,
        attrs: {
          min: "1",
          max: "31",
          "aria-label": t("taskPane.recurrence.dayOfMonth"),
          "data-recurrence-day-of-month": true,
        },
        on: {
          input: () => {
            this.dayOfMonthDraft = domInput.value;
            this.syncDiscardButton();
          },
        },
      });
      gridChildren.push(
        el(
          "label",
          { cls: "prood-field" },
          el("span", {
            cls: "prood-label",
            text: t("taskPane.recurrence.dayOfMonth"),
          }),
          domInput,
        ),
      );
    }

    if (this.endModeDraft === "until_date") {
      const endDateInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: this.endDateDraft,
        disabled: !canWrite || this.saving,
        attrs: {
          "aria-label": t("taskPane.recurrence.endDate"),
          "data-recurrence-end-date": true,
        },
        on: {
          input: () => {
            this.endDateDraft = endDateInput.value;
            this.syncDiscardButton();
          },
        },
      });
      gridChildren.push(
        el(
          "label",
          { cls: "prood-field" },
          el("span", {
            cls: "prood-label",
            text: t("taskPane.recurrence.endDate"),
          }),
          endDateInput,
        ),
      );
    } else if (this.endModeDraft === "max_occurrences") {
      const maxOccInput = el("input", {
        type: "number",
        cls: "prood-input",
        val: this.maxOccurrencesDraft,
        disabled: !canWrite || this.saving,
        attrs: {
          min: "1",
          max: "1000",
          "aria-label": t("taskPane.recurrence.maxOccurrences"),
          "data-recurrence-max-occurrences": true,
        },
        on: {
          input: () => {
            this.maxOccurrencesDraft = maxOccInput.value;
            this.syncDiscardButton();
          },
        },
      });
      gridChildren.push(
        el(
          "label",
          { cls: "prood-field" },
          el("span", {
            cls: "prood-label",
            text: t("taskPane.recurrence.maxOccurrences"),
          }),
          maxOccInput,
        ),
      );
    }

    nodes.push(el("div", { cls: "prood-recurrence-grid" }, ...gridChildren));

    if (this.frequencyDraft === "weekly") {
      nodes.push(
        el(
          "div",
          {
            cls: "prood-recurrence-days",
            attrs: {
              role: "group",
              "aria-label": t("taskPane.recurrence.daysOfWeek"),
            },
          },
          ...WEEKDAY_NUMBERS.map((dayNum) => {
            const label = t(`taskPane.recurrence.weekday.${dayNum}` as MessageKey);
            const cb = el("input", {
              type: "checkbox",
              checked: this.daysOfWeekDraft.has(dayNum),
              disabled: !canWrite || this.saving,
              attrs: { "data-recurrence-day": String(dayNum) },
              on: {
                change: () => {
                  if (cb.checked) {
                    this.daysOfWeekDraft.add(dayNum);
                  } else {
                    this.daysOfWeekDraft.delete(dayNum);
                  }
                  this.syncDiscardButton();
                },
              },
            });
            return el(
              "label",
              { cls: "prood-recurrence-day-chip" },
              cb,
              el("span", { text: label }),
            );
          }),
        ),
      );
    }

    const enabledCheckbox = el("input", {
      type: "checkbox",
      checked: this.enabledDraft,
      disabled: !canWrite || this.saving,
      attrs: { "data-recurrence-enabled": true },
      on: {
        change: () => {
          this.enabledDraft = enabledCheckbox.checked;
          this.syncDiscardButton();
        },
      },
    });

    nodes.push(
      el(
        "div",
        { cls: "prood-recurrence-actions" },
        el(
          "label",
          { cls: "prood-recurrence-day-chip" },
          enabledCheckbox,
          el("span", { text: t("taskPane.recurrence.enabled") }),
        ),
        this.recurrence
          ? el("span", {
              cls: "prood-count",
              attrs: { "data-recurrence-occurrences": true },
              text: t("taskPane.recurrence.occurrencesCreated", {
                count: this.recurrence.occurrencesCreated,
              }),
            })
          : null,
        canWrite
          ? el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              disabled: this.saving || this.pendingRule !== undefined,
              attrs: { "data-recurrence-save": true },
              text: this.saving
                ? t("taskPane.recurrence.saving")
                : t("taskPane.recurrence.save"),
              on: { click: () => void this.handleSave() },
            })
          : null,
        canWrite
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.saving,
              attrs: {
                "data-recurrence-discard": true,
                ...(this.isDraftModified() ? {} : { hidden: true }),
              },
              text: t("taskPane.discard"),
              on: { click: () => this.resetDraft() },
            })
          : null,
        canWrite && this.recurrence
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.saving || this.pendingRule !== undefined,
              attrs: { "data-recurrence-delete": true },
              text: t("taskPane.recurrence.remove"),
              on: { click: () => void this.handleDelete() },
            })
          : null,
      ),
    );

    if (!this.loaded && !this.recurrence) {
      hostEl.replaceChildren(...nodes.filter((n): n is Node => n !== null));
      this.host.onSectionMetaChanged?.();
      return;
    }
    hostEl.replaceChildren(...nodes.filter((n): n is Node => n !== null));
    this.host.onSectionMetaChanged?.();
  }
}
