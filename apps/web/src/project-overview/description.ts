import type { ProjectOverviewDto } from "@prood/contracts";
import { MAX_PROJECT_DESCRIPTION_LENGTH } from "@prood/domain";
import { el } from "../dom.js";
import type { Translate } from "./shared.js";
import type { DescriptionDraft } from "./drafts.js";

export function renderDescriptionCard(
  ov: ProjectOverviewDto,
  t: Translate,
  draft: DescriptionDraft,
  { saving, render, saveDescription, reloadDescription, discardDescription }: {
    saving: boolean;
    render: () => void;
    saveDescription: () => Promise<void>;
    reloadDescription: () => void;
    discardDescription: () => void;
  },
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "description" },
  });
  const head = el(
    "div",
    { cls: "prood-overview-card-head" },
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.descriptionTitle"),
    }),
  );
  if (ov.canManage && !draft.editing) {
    head.append(
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        text: t("overview.edit"),
        attrs: { "data-overview-desc-edit": true },
        on: {
          click: () => {
            draft.editing = true;
            draft.text = ov.description;
            draft.baseVersion = ov.projectVersion;
            draft.conflict = false;
            draft.error = "";
            render();
          },
        },
      }),
    );
  }
  card.append(head);

  if (draft.conflict) {
    card.append(
      el(
        "div",
        {
          cls: "prood-overview-conflict-banner",
          attrs: { role: "alert", "data-overview-desc-conflict": true },
        },
        el("span", { text: t("overview.conflictDesc") }),
        el(
          "div",
          { cls: "prood-overview-actions" },
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.reloadKeepDraft"),
            attrs: { "data-overview-desc-reload": true },
            on: {
              click: reloadDescription,
            },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.discardDraft"),
            attrs: { "data-overview-desc-discard": true },
            on: {
              click: discardDescription,
            },
          }),
        ),
      ),
    );
  }

  if (draft.error) {
    card.append(
      el("div", {
        cls: "prood-overview-error-banner",
        attrs: { role: "alert" },
        text: draft.error,
      }),
    );
  }

  if (draft.editing && ov.canManage) {
    const textarea = el("textarea", {
      cls: "prood-input prood-overview-textarea",
      val: draft.text,
      disabled: saving,
      placeholder: t("overview.descriptionPlaceholder"),
      attrs: {
        "data-overview-desc-input": true,
        maxlength: MAX_PROJECT_DESCRIPTION_LENGTH,
        "aria-label": t("overview.descriptionTitle"),
      },
      on: {
        input: () => {
          draft.text = textarea.value;
        },
      },
    });
    card.append(
      textarea,
      el(
        "div",
        { cls: "prood-overview-actions" },
        el("button", {
          type: "button",
          cls: "prood-btn-primary prood-btn-compact",
          text: t("overview.save"),
          disabled: saving,
          attrs: { "data-overview-desc-save": true },
          on: { click: () => void saveDescription() },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.cancel"),
          disabled: saving,
          attrs: { "data-overview-desc-cancel": true },
          on: {
            click: () => {
              draft.editing = false;
              draft.conflict = false;
              draft.error = "";
              draft.text = ov.description;
              render();
            },
          },
        }),
      ),
    );
  } else {
    card.append(
      el("p", {
        cls: ov.description
          ? "prood-overview-description-text"
          : "prood-overview-muted",
        attrs: { "data-overview-desc-text": true },
        text: ov.description || t("overview.descriptionEmpty"),
      }),
    );
  }
  return card;
}
