import type { ProjectOverviewDto } from "@prood/contracts";
import { MAX_OVERVIEW_GOALS, MAX_OVERVIEW_SUCCESS_CRITERIA } from "@prood/domain";
import { el } from "../dom.js";
import { type OverviewEditor, type Translate, makeItemId } from "./shared.js";
import type { GoalsDraft } from "./drafts.js";

export function renderGoalsCard(
  ov: ProjectOverviewDto,
  t: Translate,
  draft: GoalsDraft,
  { saving, saveOverviewContent }: OverviewEditor,
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "goals" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.goalsTitle"),
    }),
    el("h3", {
      cls: "prood-overview-subgroup-title",
      text: t("overview.goalsSubheading"),
    }),
  );

  if (ov.goals.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.goalsEmpty"),
      }),
    );
  } else {
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-goals-list": true },
    });
    for (const goal of ov.goals) {
      const row = el("li", {
        cls: "prood-overview-row",
        attrs: { "data-overview-goal-id": goal.id },
      });
      if (ov.canManage) {
        const cb = el("input", {
          type: "checkbox",
          disabled: saving,
          attrs: { checked: goal.achieved },
          on: {
            change: () => {
              const next = ov.goals.map((g) =>
                g.id === goal.id ? { ...g, achieved: cb.checked } : g,
              );
              void saveOverviewContent({ goals: next });
            },
          },
        });
        row.append(
          el(
            "label",
            {
              cls: goal.achieved
                ? "prood-overview-check-label is-done"
                : "prood-overview-check-label",
            },
            cb,
            el(
              "div",
              { cls: "prood-overview-row-main" },
              el("span", { text: goal.title }),
              ...(goal.detail
                ? [
                    el("span", {
                      cls: "prood-overview-muted",
                      text: goal.detail,
                    }),
                  ]
                : []),
            ),
          ),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.remove"),
            disabled: saving,
            on: {
              click: () => {
                const next = ov.goals.filter((g) => g.id !== goal.id);
                void saveOverviewContent({ goals: next });
              },
            },
          }),
        );
      } else {
        row.append(
          el(
            "div",
            { cls: "prood-overview-row-main" },
            el("span", { text: goal.title }),
            ...(goal.detail
              ? [el("span", { cls: "prood-overview-muted", text: goal.detail })]
              : []),
          ),
          ...(goal.achieved
            ? [
                el("span", {
                  cls: "prood-overview-badge is-ok",
                  text: t("overview.achieved"),
                }),
              ]
            : []),
        );
      }
      list.append(row);
    }
    card.append(list);
  }

  if (ov.canManage && ov.goals.length < MAX_OVERVIEW_GOALS) {
    const titleInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.goalTitle,
      placeholder: t("overview.goalTitlePlaceholder"),
      attrs: { "data-overview-goal-title": true },
      on: { input: () => { draft.goalTitle = titleInput.value; } },
    });
    const detailInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.goalDetail,
      placeholder: t("overview.goalDetailPlaceholder"),
      attrs: { "data-overview-goal-detail": true },
      on: { input: () => { draft.goalDetail = detailInput.value; } },
    });
    card.append(
      el(
        "div",
        { cls: "prood-overview-form-row" },
        titleInput,
        detailInput,
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.add"),
          disabled: saving,
          attrs: { "data-overview-goal-add": true },
          on: {
            click: () => {
              const submittedTitle = draft.goalTitle;
              const submittedDetail = draft.goalDetail;
              const title = submittedTitle.trim();
              if (!title) return;
              const next = [
                ...ov.goals,
                {
                  id: makeItemId("gol"),
                  title,
                  detail: submittedDetail.trim(),
                  achieved: false,
                },
              ];
              void saveOverviewContent({ goals: next }, () => {
                if (draft.goalTitle === submittedTitle) draft.goalTitle = "";
                if (draft.goalDetail === submittedDetail) draft.goalDetail = "";
              });
            },
          },
        }),
      ),
    );
  }

  card.append(
    el("h3", {
      cls: "prood-overview-subgroup-title",
      text: t("overview.criteriaSubheading"),
    }),
  );

  if (ov.successCriteria.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.criteriaEmpty"),
      }),
    );
  } else {
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-criteria-list": true },
    });
    for (const crit of ov.successCriteria) {
      const row = el("li", {
        cls: "prood-overview-row",
        attrs: { "data-overview-criterion-id": crit.id },
      });
      if (ov.canManage) {
        const cb = el("input", {
          type: "checkbox",
          disabled: saving,
          attrs: { checked: crit.met },
          on: {
            change: () => {
              const next = ov.successCriteria.map((c) =>
                c.id === crit.id ? { ...c, met: cb.checked } : c,
              );
              void saveOverviewContent({ successCriteria: next });
            },
          },
        });
        row.append(
          el(
            "label",
            {
              cls: crit.met
                ? "prood-overview-check-label is-done"
                : "prood-overview-check-label",
            },
            cb,
            el(
              "div",
              { cls: "prood-overview-row-main" },
              el("span", { text: crit.text }),
              ...(crit.target
                ? [
                    el("span", {
                      cls: "prood-overview-muted",
                      text: crit.target,
                    }),
                  ]
                : []),
            ),
          ),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.remove"),
            disabled: saving,
            on: {
              click: () => {
                const next = ov.successCriteria.filter(
                  (c) => c.id !== crit.id,
                );
                void saveOverviewContent({ successCriteria: next });
              },
            },
          }),
        );
      } else {
        row.append(
          el(
            "div",
            { cls: "prood-overview-row-main" },
            el("span", { text: crit.text }),
            ...(crit.target
              ? [el("span", { cls: "prood-overview-muted", text: crit.target })]
              : []),
          ),
          ...(crit.met
            ? [
                el("span", {
                  cls: "prood-overview-badge is-ok",
                  text: t("overview.met"),
                }),
              ]
            : []),
        );
      }
      list.append(row);
    }
    card.append(list);
  }

  if (ov.canManage && ov.successCriteria.length < MAX_OVERVIEW_SUCCESS_CRITERIA) {
    const textInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.criterionText,
      placeholder: t("overview.criterionTextPlaceholder"),
      attrs: { "data-overview-criterion-text": true },
      on: { input: () => { draft.criterionText = textInput.value; } },
    });
    const targetInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.criterionTarget,
      placeholder: t("overview.criterionTargetPlaceholder"),
      attrs: { "data-overview-criterion-target": true },
      on: { input: () => { draft.criterionTarget = targetInput.value; } },
    });
    card.append(
      el(
        "div",
        { cls: "prood-overview-form-row" },
        textInput,
        targetInput,
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.add"),
          disabled: saving,
          attrs: { "data-overview-criterion-add": true },
          on: {
            click: () => {
              const submittedText = draft.criterionText;
              const submittedTarget = draft.criterionTarget;
              const text = submittedText.trim();
              if (!text) return;
              const next = [
                ...ov.successCriteria,
                {
                  id: makeItemId("crt"),
                  text,
                  target: submittedTarget.trim(),
                  met: false,
                },
              ];
              void saveOverviewContent({ successCriteria: next }, () => {
                if (draft.criterionText === submittedText) {
                  draft.criterionText = "";
                }
                if (draft.criterionTarget === submittedTarget) {
                  draft.criterionTarget = "";
                }
              });
            },
          },
        }),
      ),
    );
  }
  return card;
}
