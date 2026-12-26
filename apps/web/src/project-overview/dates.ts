import type { ProjectOverviewDto } from "@prood/contracts";
import { PROJECT_HEALTH_STATUSES, type ProjectHealthStatus } from "@prood/domain";
import { el } from "../dom.js";
import { type OverviewEditor, type Translate, statusLabelKey } from "./shared.js";
import type { DatesDraft } from "./drafts.js";

export function renderDateRange(start: string | null, due: string | null): HTMLElement {
  return el(
    "span",
    { cls: "prood-overview-date-range" },
    el("span", { cls: "prood-date-token", text: start ?? "—" }),
    el("span", {
      cls: "prood-date-arrow",
      attrs: { "aria-hidden": "true" },
      text: "→",
    }),
    el("span", { cls: "prood-date-token", text: due ?? "—" }),
  );
}

export function renderDatesStatusCard(
  ov: ProjectOverviewDto,
  t: Translate,
  draft: DatesDraft,
  { saving, render, saveOverviewContent }: OverviewEditor,
  saveProjectStatus: (status: ProjectHealthStatus | null) => Promise<void>,
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "dates-status" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.datesStatusTitle"),
    }),
  );

  const datesGrid = el("div", { cls: "prood-overview-split-grid" });
  const explicitBox = el(
    "div",
    {
      cls: "prood-overview-subbox",
      attrs: { "data-overview-explicit-dates": true },
    },
    el("span", {
      cls: "prood-overview-subbox-label",
      text: t("overview.explicitDatesLabel"),
    }),
  );
  if (ov.canManage) {
    const startInput = el("input", {
      type: "date",
      cls: "prood-input",
      val: draft.startDate,
      disabled: saving,
      attrs: {
        "data-overview-start-date": true,
        "aria-label": t("overview.startDate"),
      },
      on: {
        input: () => {
          draft.startDate = startInput.value;
          draft.dirty = true;
          draft.error = "";
        },
      },
    });
    const dueInput = el("input", {
      type: "date",
      cls: "prood-input",
      val: draft.dueDate,
      disabled: saving,
      attrs: {
        "data-overview-due-date": true,
        "aria-label": t("overview.dueDate"),
      },
      on: {
        input: () => {
          draft.dueDate = dueInput.value;
          draft.dirty = true;
          draft.error = "";
        },
      },
    });
    explicitBox.append(
      el("div", { cls: "prood-overview-date-inputs" }, startInput, dueInput),
    );
    if (draft.error) {
      explicitBox.append(
        el("span", {
          cls: "prood-overview-muted",
          attrs: { role: "alert" },
          text: draft.error,
        }),
      );
    }
    explicitBox.append(
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        text: t("overview.saveDates"),
        disabled: saving,
        attrs: { "data-overview-save-dates": true },
        on: {
          click: () => {
            const s = draft.startDate || null;
            const d = draft.dueDate || null;
            if (s && d && s > d) {
              draft.error = t("overview.datesRangeInvalid");
              render();
              return;
            }
            void saveOverviewContent({ startDate: s, dueDate: d });
          },
        },
      }),
    );
  } else {
    explicitBox.append(
      ov.dates.explicitStartDate || ov.dates.explicitDueDate
        ? renderDateRange(
            ov.dates.explicitStartDate,
            ov.dates.explicitDueDate,
          )
        : el("span", { text: t("overview.datesUnset") }),
    );
  }

  const inferredBox = el(
    "div",
    {
      cls: "prood-overview-subbox",
      attrs: { "data-overview-inferred-dates": true },
    },
    el("span", {
      cls: "prood-overview-subbox-label",
      text: t("overview.inferredDatesLabel"),
    }),
    ov.dates.inferredStartDate || ov.dates.inferredDueDate
      ? renderDateRange(
          ov.dates.inferredStartDate,
          ov.dates.inferredDueDate,
        )
      : el("span", { text: t("overview.datesUnset") }),
  );
  datesGrid.append(explicitBox, inferredBox);

  const statusGrid = el("div", { cls: "prood-overview-split-grid" });
  const projStatusBox = el(
    "div",
    {
      cls: "prood-overview-subbox",
      attrs: { "data-overview-project-status": true },
    },
    el("span", {
      cls: "prood-overview-subbox-label",
      text: t("overview.projectStatusLabel"),
    }),
  );
  if (ov.canManage) {
    const sel = el(
      "select",
      {
        cls: "prood-select",
        attrs: {
          "data-overview-project-status-select": true,
          "aria-label": t("overview.projectStatusLabel"),
        },
        disabled: saving,
        on: {
          change: () => {
            const val = (sel.value || null) as ProjectHealthStatus | null;
            void saveProjectStatus(val);
          },
        },
      },
      el("option", {
        val: "",
        selected: ov.statusSummary.projectStatus === null,
        text: t("overview.projectStatusUnset"),
      }),
      ...PROJECT_HEALTH_STATUSES.map((st) =>
        el("option", {
          val: st,
          selected: ov.statusSummary.projectStatus === st,
          text: t(statusLabelKey(st)),
        }),
      ),
    );
    projStatusBox.append(sel);
  } else {
    const ps = ov.statusSummary.projectStatus;
    projStatusBox.append(
      ps
        ? el("span", {
            cls: `prood-overview-badge is-${ps}`,
            text: t(statusLabelKey(ps)),
          })
        : el("span", {
            cls: "prood-overview-muted",
            text: t("overview.projectStatusUnset"),
          }),
    );
  }

  const reportHealthBox = el(
    "div",
    {
      cls: "prood-overview-subbox",
      attrs: { "data-overview-report-health": true },
    },
    el("span", {
      cls: "prood-overview-subbox-label",
      text: t("overview.reportHealthLabel"),
    }),
  );
  const rh = ov.statusSummary.latestReportHealth;
  if (rh) {
    reportHealthBox.append(
      el("span", {
        cls: `prood-overview-badge is-${rh}`,
        text: t(statusLabelKey(rh)),
      }),
      ...(ov.statusSummary.latestReportWeek
        ? [
            el("span", {
              cls: "prood-overview-muted",
              text: t("overview.reportHealthWeek", {
                date: ov.statusSummary.latestReportWeek,
              }),
            }),
          ]
        : []),
    );
  } else {
    reportHealthBox.append(
      el("span", {
        cls: "prood-overview-muted",
        text: t("overview.reportHealthUnset"),
      }),
    );
  }
  statusGrid.append(projStatusBox, reportHealthBox);
  card.append(datesGrid, statusGrid);
  return card;
}
