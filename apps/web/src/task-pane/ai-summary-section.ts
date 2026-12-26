import type { NoteResponse } from "@prood/contracts";
import type { NoteId, ProjectId } from "@prood/domain";
import { generateAiTaskSummary } from "../ai-api.js";
import { apiRequest } from "../api.js";
import { copyTextToClipboard } from "../clipboard.js";
import { el } from "../dom.js";
import { translateApiError } from "../i18n/api-error.js";
import { idempotencyKey, type TaskPaneSectionHost } from "./types.js";

function makeNobitaId(prefix: string, index: number): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `${prefix}${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `${prefix}${Date.now().toString(36)}${index.toString(36)}`;
}

function buildPlainTextNoteDocJson(title: string, body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const blocks = (lines.length > 0 ? lines : [""]).map((line, i) => ({
    id: makeNobitaId("b", i),
    type: "paragraph",
    text: [{ text: line }],
    props: {},
    children: [],
  }));
  return JSON.stringify({
    version: 1,
    id: makeNobitaId("d", 0),
    title,
    blocks,
  });
}

/**
 * Manages the collapsible AI Task Summary panel inside Task Detail (UX-198).
 * Strictly hidden unless the workspace has AI enabled and `task_summary` configured.
 */
export class TaskPaneAiSummarySection {
  private open = false;
  private loading = false;
  private savingNote = false;
  private error = "";
  private notice = "";
  private instructions = "";
  private summary = "";
  private model = "";
  private totalTokens = 0;
  private savedNote: { id: NoteId; title: string; projectId: ProjectId | null } | null = null;
  private seq = 0;
  private enabled: boolean;

  constructor(private readonly host: TaskPaneSectionHost) {
    this.enabled = Boolean(host.opts.workspaceId && host.opts.aiTaskSummaryEnabled);
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(this.host.opts.workspaceId && enabled);
    if (this.enabled === next) return;
    this.enabled = next;
    if (!next) {
      this.reset();
      return;
    }
    this.render();
  }

  reset(): void {
    this.seq += 1;
    this.open = false;
    this.loading = false;
    this.savingNote = false;
    this.error = "";
    this.notice = "";
    this.instructions = "";
    this.summary = "";
    this.model = "";
    this.totalTokens = 0;
    this.savedNote = null;
    this.render();
  }

  destroy(): void {
    this.seq += 1;
  }

  render(): void {
    const container = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-ai-summary-host]",
    );
    if (!container) return;
    if (!this.enabled || !this.host.opts.workspaceId) {
      container.replaceChildren();
      container.hidden = true;
      return;
    }
    container.hidden = false;

    const t = this.host.t;
    const triggerBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-task-pane-ai-summarize": true,
        "aria-expanded": String(this.open),
      },
      text: t("ai.taskSummary.button"),
      on: {
        click: () => {
          const nextOpen = !this.open;
          this.open = nextOpen;
          this.render();
          if (nextOpen) {
            this.host.element
              .querySelector<HTMLInputElement>("[data-task-pane-ai-instructions]")
              ?.focus();
          } else {
            this.host.element
              .querySelector<HTMLButtonElement>("[data-task-pane-ai-summarize]")
              ?.focus();
          }
        },
      },
    });

    if (!this.open) {
      container.replaceChildren(
        el("div", { cls: "prood-task-pane-ai-row" }, triggerBtn),
      );
      return;
    }

    const instructionsInput = el("input", {
      type: "text",
      cls: "prood-input prood-input-compact",
      val: this.instructions,
      disabled: this.loading || this.savingNote,
      placeholder: t("ai.taskSummary.instructionsPlaceholder"),
      attrs: {
        "data-task-pane-ai-instructions": true,
        "aria-label": t("ai.taskSummary.instructionsPlaceholder"),
        maxlength: 2000,
      },
      on: {
        input: () => {
          this.instructions = instructionsInput.value;
        },
        keydown: (ev) => {
          const ke = ev as KeyboardEvent;
          if (ke.key === "Enter" && !ke.isComposing) {
            ke.preventDefault();
            void this.runGenerate();
          }
        },
      },
    });

    const generateBtn = el("button", {
      type: "button",
      cls: "prood-btn-primary prood-btn-compact",
      disabled: this.loading || this.savingNote,
      attrs: { "data-task-pane-ai-generate": true },
      text: this.loading
        ? t("ai.taskSummary.generating")
        : this.summary
          ? t("ai.taskSummary.regenerate")
          : t("ai.taskSummary.generate"),
      on: {
        click: () => void this.runGenerate(),
      },
    });

    const closeBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      text: t("ai.taskSummary.close"),
      on: {
        click: () => {
          this.open = false;
          this.render();
          this.host.element
            .querySelector<HTMLButtonElement>("[data-task-pane-ai-summarize]")
            ?.focus();
        },
      },
    });

    const panel = el(
      "section",
      {
        cls: "prood-ai-panel",
        attrs: { "data-task-pane-ai-summary-panel": true },
      },
      el(
        "div",
        { cls: "prood-ai-header" },
        el("h2", { cls: "prood-ai-title", text: t("ai.taskSummary.title") }),
        closeBtn,
      ),
      this.error
        ? el("p", {
            cls: "prood-auth-feedback",
            attrs: { role: "alert", "data-task-pane-ai-error": true },
            text: this.error,
          })
        : null,
      this.notice
        ? el("p", {
            cls: "prood-notice",
            attrs: { role: "status", "data-task-pane-ai-notice": true },
            text: this.notice,
          })
        : null,
      instructionsInput,
      el("div", { cls: "prood-ai-actions" }, generateBtn),
      this.summary
        ? el("div", {
            cls: "prood-ai-preview",
            attrs: { "data-task-pane-ai-summary-text": true },
            text: this.summary,
          })
        : el("p", { cls: "prood-count", text: t("ai.taskSummary.empty") }),
      this.summary && this.model
        ? el("span", {
            cls: "prood-ai-meta",
            attrs: { "data-task-pane-ai-meta": true },
            text: t("ai.taskSummary.meta", {
              model: this.model,
              tokens: this.totalTokens,
            }),
          })
        : null,
      this.summary
        ? el(
            "div",
            { cls: "prood-ai-actions" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-task-pane-ai-copy": true },
              text: t("ai.taskSummary.copy"),
              on: {
                click: () => {
                  void copyTextToClipboard(this.summary).then((ok) => {
                    if (this.host.isDestroyed()) return;
                    if (ok) {
                      this.notice = t("ai.taskSummary.copied");
                      this.error = "";
                    } else {
                      this.error = t("copy.failed");
                      this.notice = "";
                    }
                    this.render();
                  });
                },
              },
            }),
            this.host.canWrite()
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  disabled: this.loading || this.savingNote,
                  attrs: { "data-task-pane-ai-save-note": true },
                  text: this.savingNote
                    ? t("ai.taskSummary.savingNote")
                    : t("ai.taskSummary.saveAsNote"),
                  on: {
                    click: () => void this.saveSummaryAsNote(),
                  },
                })
              : null,
            this.savedNote && this.host.opts.onOpenNote
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-task-pane-ai-open-note": this.savedNote.id },
                  text: t("ai.taskSummary.openNote"),
                  on: {
                    click: () => {
                      if (this.savedNote) {
                        this.host.opts.onOpenNote?.(
                          this.savedNote.id,
                          this.savedNote.projectId,
                        );
                      }
                    },
                  },
                })
              : null,
          )
        : null,
    );

    container.replaceChildren(
      el("div", { cls: "prood-task-pane-ai-row" }, triggerBtn),
      panel,
    );
  }

  private async runGenerate(): Promise<void> {
    const workspaceId = this.host.opts.workspaceId;
    if (!workspaceId || !this.enabled || this.loading || this.savingNote) return;
    const seq = ++this.seq;
    this.error = "";
    this.notice = "";
    this.savedNote = null;
    this.loading = true;
    this.render();

    const trimmedInstructions = this.instructions.trim();
    const res = await generateAiTaskSummary(workspaceId, {
      taskId: this.host.opts.taskId,
      ...(trimmedInstructions ? { instructions: trimmedInstructions } : {}),
      saveAsNewNote: false,
    });
    if (seq !== this.seq || this.host.isDestroyed()) return;

    this.loading = false;
    if (!res.ok) {
      this.error = translateApiError(this.host.opts.i18n, res.messageKey);
      this.render();
      return;
    }

    const content = res.data.proposal.content;
    const summaryText =
      typeof content.summary === "string" ? content.summary : "";
    this.summary = summaryText;
    this.model = res.data.execution.model;
    this.totalTokens = res.data.execution.totalTokens;
    this.render();
  }

  private async saveSummaryAsNote(): Promise<void> {
    const workspaceId = this.host.opts.workspaceId;
    if (
      !workspaceId ||
      !this.summary ||
      this.loading ||
      this.savingNote ||
      !this.host.canWrite()
    ) {
      return;
    }
    const seq = ++this.seq;
    this.savingNote = true;
    this.error = "";
    this.notice = "";
    this.render();

    const projectId =
      this.host.getProject?.()?.id ?? this.host.opts.project?.id ?? null;
    const taskTitle =
      this.host.getState?.()?.task.title?.trim() || this.host.opts.taskId;
    const title = `${taskTitle} — ${this.host.t("ai.taskSummary.title")}`.slice(
      0,
      180,
    );
    const res = await apiRequest<NoteResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/notes`,
      "POST",
      {
        projectId,
        title,
        docJson: buildPlainTextNoteDocJson(title, this.summary),
      },
      idempotencyKey(),
    );
    if (seq !== this.seq || this.host.isDestroyed()) return;

    this.savingNote = false;
    if (!res.ok) {
      this.error = translateApiError(this.host.opts.i18n, res.messageKey);
      this.render();
      return;
    }
    this.savedNote = {
      id: res.data.note.id,
      title: res.data.note.title,
      projectId: res.data.note.projectId,
    };
    this.notice = this.host.t("ai.taskSummary.savedAsNote", {
      title: res.data.note.title,
    });
    this.render();
  }
}
