import type { ProjectOverviewDto } from "@prood/contracts";
import {
  PROJECT_HEALTH_STATUSES,
  type ProjectHealthStatus,
  type TaskPublicId,
} from "@prood/domain";
import { el } from "../dom.js";
import { parseStatusUpdateDraftSections } from "../overview-ai-draft.js";
import { type Translate, statusLabelKey } from "./shared.js";
import type { StatusDraft } from "./drafts.js";

export function renderStatusUpdatesCard(
  ov: ProjectOverviewDto,
  t: Translate,
  draft: StatusDraft,
  opts: {
    aiNoteDraftEnabled: boolean;
    render: () => void;
    onOpenTask: (id: TaskPublicId) => void;
    openStatusComposer: () => Promise<void>;
    submitStatusUpdate: (action: "publish" | "draft") => Promise<void>;
    reloadStatus: () => void;
    runOverviewAiDraft: () => Promise<void>;
    resetOverviewAiDraft: () => void;
  },
): HTMLElement {
  const {
    aiNoteDraftEnabled, render, openStatusComposer, submitStatusUpdate,
    reloadStatus, runOverviewAiDraft, resetOverviewAiDraft,
  } = opts;
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "status-updates" },
  });
  const head = el(
    "div",
    { cls: "prood-overview-card-head" },
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.statusUpdatesTitle"),
    }),
  );
  if (ov.hasStatusDraft) {
    head.append(
      el("span", {
        cls: "prood-overview-badge is-accent",
        text: t("overview.updateDraftBadge"),
      }),
    );
  }
  if (ov.canManage && !draft.open) {
    head.append(
      el("button", {
        type: "button",
        cls: "prood-btn-primary prood-btn-compact",
        text: t("overview.newUpdateButton"),
        attrs: { "data-overview-new-update": true },
        on: { click: () => void openStatusComposer() },
      }),
    );
  }
  card.append(head);

  if (draft.notice) {
    card.append(
      el("div", {
        cls: "prood-overview-readonly-banner",
        attrs: { role: "status", "data-overview-update-notice": true },
        text: draft.notice,
      }),
    );
  }

  if (draft.open && ov.canManage) {
    const box = el("div", {
      cls: "prood-overview-composer",
      attrs: { "data-overview-update-composer": true },
    });
    if (draft.conflict) {
      box.append(
        el(
          "div",
          {
            cls: "prood-overview-conflict-banner",
            attrs: { role: "alert", "data-overview-update-conflict": true },
          },
          el("span", { text: t("overview.conflict") }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.reloadKeepDraft"),
            attrs: { "data-overview-update-reload": true },
            on: {
              click: reloadStatus,
            },
          }),
        ),
      );
    }
    if (draft.error) {
      box.append(
        el("div", {
          cls: "prood-overview-error-banner",
          attrs: { role: "alert" },
          text: draft.error,
        }),
      );
    }
    if (draft.loading) {
      box.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.loading"),
        }),
      );
    } else {
      const healthSelect = el(
        "select",
        {
          cls: "prood-select",
          disabled: draft.saving,
          attrs: { "data-overview-update-health": true },
          on: {
            change: () => {
              draft.health = healthSelect.value as ProjectHealthStatus;
            },
          },
        },
        ...PROJECT_HEALTH_STATUSES.map((st) =>
          el("option", {
            val: st,
            selected: draft.health === st,
            text: t(statusLabelKey(st)),
          }),
        ),
      );
      const progressArea = el("textarea", {
        cls: "prood-input prood-overview-textarea",
        val: draft.progress,
        disabled: draft.saving,
        attrs: { "data-overview-update-progress": true, maxlength: 4000 },
        on: { input: () => { draft.progress = progressArea.value; } },
      });
      const concernsArea = el("textarea", {
        cls: "prood-input prood-overview-textarea",
        val: draft.concerns,
        disabled: draft.saving,
        attrs: { "data-overview-update-concerns": true, maxlength: 4000 },
        on: { input: () => { draft.concerns = concernsArea.value; } },
      });
      const nextArea = el("textarea", {
        cls: "prood-input prood-overview-textarea",
        val: draft.next,
        disabled: draft.saving,
        attrs: { "data-overview-update-next": true, maxlength: 4000 },
        on: { input: () => { draft.next = nextArea.value; } },
      });
      const renderEvidenceBlock = (): HTMLElement => {
        if (draft.aiDraftEvidenceFailed) {
          return el("p", {
            cls: "prood-auth-feedback",
            attrs: { role: "status", "data-overview-ai-evidence-warning": true },
            text: t("ai.overview.evidenceFetchWarning"),
          });
        }
        if (draft.aiDraftEvidence.length === 0) {
          return el("p", {
            cls: "prood-count",
            attrs: { "data-overview-ai-no-evidence": true },
            text: t("ai.overview.noEvidenceNote"),
          });
        }
        return el(
          "div",
          { cls: "prood-stack", attrs: { "data-overview-ai-evidence-list": true } },
          el("span", { cls: "prood-ai-meta", text: t("ai.overview.evidenceTitle") }),
          el(
            "div",
            { cls: "prood-ai-citations" },
            ...draft.aiDraftEvidence.map((item) =>
              el("button", {
                type: "button",
                cls: "prood-ai-citation-btn",
                attrs: { "data-overview-ai-evidence-task": item.id },
                text: item.issueKey ? `${item.issueKey} ${item.title}` : item.title,
                on: { click: () => opts.onOpenTask(item.id) },
              }),
            ),
          ),
        );
      };

      if (aiNoteDraftEnabled) {
        box.append(
          el(
            "div",
            { cls: "prood-ai-actions" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: draft.saving || draft.aiDraftLoading,
              attrs: { "data-overview-ai-draft-btn": true },
              text: draft.aiDraftLoading ? t("ai.overview.generating") : t("ai.overview.button"),
              on: { click: () => void runOverviewAiDraft() },
            }),
          ),
        );
        if (draft.aiDraftError) {
          box.append(
            el("p", {
              cls: "prood-auth-feedback",
              attrs: { role: "alert", "data-overview-ai-draft-error": true },
              text: draft.aiDraftError,
            }),
          );
        }
        if (draft.aiDraftBody) {
          box.append(
            el(
              "section",
              {
                cls: "prood-ai-panel",
                attrs: { "data-overview-ai-draft-preview": true },
              },
              el("h3", { cls: "prood-ai-title", text: t("ai.overview.previewTitle") }),
              el("p", { cls: "prood-ai-meta", text: t("ai.overview.humanPublishNote") }),
              el("div", { cls: "prood-ai-preview", text: draft.aiDraftBody }),
              renderEvidenceBlock(),
              el(
                "div",
                { cls: "prood-ai-actions" },
                el("button", {
                  type: "button",
                  cls: "prood-btn-primary prood-btn-compact",
                  disabled: draft.saving || draft.aiDraftLoading,
                  attrs: { "data-overview-ai-draft-apply": true },
                  text: t("ai.overview.applyToForm"),
                  on: {
                    click: () => {
                      const parsed = parseStatusUpdateDraftSections(draft.aiDraftBody);
                      if (!parsed.progress && !parsed.concerns && !parsed.next) {
                        const raw = draft.aiDraftBody.trim();
                        if (raw) draft.progress = raw;
                      } else {
                        if (parsed.progress) draft.progress = parsed.progress;
                        if (parsed.concerns) draft.concerns = parsed.concerns;
                        if (parsed.next) draft.next = parsed.next;
                      }
                      draft.notice = t("ai.overview.appliedNotice");
                      draft.aiDraftBody = "";
                      // Keep evidence links visible until publish, cancel, or discard.
                      render();
                    },
                  },
                }),
                el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  disabled: draft.saving || draft.aiDraftLoading,
                  attrs: { "data-overview-ai-draft-discard": true },
                  text: t("ai.overview.discard"),
                  on: {
                    click: () => {
                      resetOverviewAiDraft();
                      render();
                    },
                  },
                }),
              ),
            ),
          );
        } else if (draft.aiDraftEvidence.length > 0 || draft.aiDraftEvidenceFailed) {
          box.append(renderEvidenceBlock());
        }
      }

      box.append(
        el("label", { cls: "prood-overview-field" }, t("overview.updateHealth"), healthSelect),
        el("label", { cls: "prood-overview-field" }, t("overview.updateSummary"), progressArea),
        el("label", { cls: "prood-overview-field" }, t("overview.updateConcerns"), concernsArea),
        el("label", { cls: "prood-overview-field" }, t("overview.updateNext"), nextArea),
        el(
          "div",
          { cls: "prood-overview-actions" },
          el("button", {
            type: "button",
            cls: "prood-btn-primary prood-btn-compact",
            text: t("overview.publishUpdate"),
            disabled: draft.saving,
            attrs: { "data-overview-update-publish": true },
            on: { click: () => void submitStatusUpdate("publish") },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.saveDraft"),
            disabled: draft.saving,
            attrs: { "data-overview-update-draft": true },
            on: { click: () => void submitStatusUpdate("draft") },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.cancel"),
            disabled: draft.saving,
            on: {
              click: () => {
                draft.open = false;
                draft.error = "";
                draft.conflict = false;
                resetOverviewAiDraft();
                render();
              },
            },
          }),
        ),
      );
    }
    card.append(box);
  }

  if (ov.statusUpdates.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.statusUpdatesEmpty"),
      }),
    );
    return card;
  }

  const list = el("div", {
    cls: "prood-overview-list",
    attrs: { "data-overview-updates-list": true },
  });
  for (const upd of ov.statusUpdates) {
    const entry = el(
      "article",
      {
        cls: "prood-overview-update-card",
        attrs: { "data-overview-update-id": upd.id },
      },
      el(
        "div",
        { cls: "prood-overview-update-head" },
        el("span", {
          cls: `prood-overview-badge is-${upd.health}`,
          text: t(statusLabelKey(upd.health)),
        }),
        el("span", { text: upd.week }),
        ...(upd.authorName
          ? [
              el("span", {
                text: t("overview.updateAuthor", { name: upd.authorName }),
              }),
            ]
          : []),
      ),
      el("p", { cls: "prood-overview-update-body", text: upd.summary }),
    );
    if (upd.concerns) {
      entry.append(
        el("p", {
          cls: "prood-overview-muted",
          text: `${t("overview.updateConcerns")}: ${upd.concerns}`,
        }),
      );
    }
    if (upd.next) {
      entry.append(
        el("p", {
          cls: "prood-overview-muted",
          text: `${t("overview.updateNext")}: ${upd.next}`,
        }),
      );
    }
    if (upd.highlights.length > 0) {
      entry.append(
        el(
          "div",
          { cls: "prood-overview-reasons" },
          ...upd.highlights.map((h) =>
            el("button", {
              type: "button",
              cls: "prood-overview-badge is-accent",
              text: h.title,
              on: { click: () => opts.onOpenTask(h.taskId) },
            }),
          ),
        ),
      );
    }
    list.append(entry);
  }
  card.append(list);
  return card;
}
