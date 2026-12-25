import type { ProjectOverviewDto, ProjectOverviewRiskReason } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { DEFAULT_TASK_FILTERS } from "../workspace/routing.js";
import type { Translate } from "./shared.js";

function riskReasonLabelKey(reason: ProjectOverviewRiskReason): MessageKey {
  if (reason === "blocked") return "overview.riskReasonBlocked";
  if (reason === "overdue") return "overview.riskReasonOverdue";
  return "overview.riskReasonReportConcern";
}

function riskReasonClass(reason: ProjectOverviewRiskReason): string {
  if (reason === "blocked") return "is-danger";
  if (reason === "overdue") return "is-warn";
  return "is-accent";
}

export function renderMetricsCard(
  ov: ProjectOverviewDto,
  t: Translate,
  opts: { onDrilldownTasks: (filters: TaskFilterState) => void },
): HTMLElement {
  const m = ov.metrics;
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "metrics" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.metricsTitle"),
    }),
  );
  const grid = el("div", { cls: "prood-overview-metrics-grid" });

  grid.append(
    el(
      "div",
      {
        cls: "prood-overview-metric-card is-static",
        attrs: { "data-overview-metric": "completion-rate" },
      },
      el("span", {
        cls: "prood-overview-metric-label",
        text: t("overview.metricCompletion"),
      }),
      el("span", {
        cls: "prood-overview-metric-value",
        text: `${m.completionRate}%`,
      }),
    ),
    el(
      "button",
      {
        type: "button",
        cls: "prood-overview-metric-card",
        attrs: { "data-overview-metric": "completed" },
        on: {
          click: () =>
            opts.onDrilldownTasks({
              ...DEFAULT_TASK_FILTERS,
              completion: "completed",
              includeSubtasks: true,
            }),
        },
      },
      el("span", {
        cls: "prood-overview-metric-label",
        text: t("overview.metricCompleted"),
      }),
      el("span", {
        cls: "prood-overview-metric-value",
        text: String(m.completedTasks),
      }),
    ),
    el(
      "button",
      {
        type: "button",
        cls: "prood-overview-metric-card",
        attrs: { "data-overview-metric": "open" },
        on: {
          click: () =>
            opts.onDrilldownTasks({
              ...DEFAULT_TASK_FILTERS,
              completion: "incomplete",
              includeSubtasks: true,
            }),
        },
      },
      el("span", {
        cls: "prood-overview-metric-label",
        text: t("overview.metricOpen"),
      }),
      el("span", {
        cls: "prood-overview-metric-value",
        text: String(m.openTasks),
      }),
    ),
    el(
      "button",
      {
        type: "button",
        cls:
          m.overdueTasks > 0
            ? "prood-overview-metric-card is-overdue"
            : "prood-overview-metric-card",
        attrs: { "data-overview-metric": "overdue" },
        on: {
          click: () =>
            opts.onDrilldownTasks({
              ...DEFAULT_TASK_FILTERS,
              completion: "incomplete",
              dueBucket: "overdue",
              includeSubtasks: true,
            }),
        },
      },
      el("span", {
        cls: "prood-overview-metric-label",
        text: t("overview.metricOverdue"),
      }),
      el("span", {
        cls: "prood-overview-metric-value",
        text: String(m.overdueTasks),
      }),
    ),
  );
  card.append(
    grid,
    el("p", {
      cls: "prood-overview-metric-basis",
      attrs: { "data-overview-metrics-basis": true },
      text: t("overview.metricsBasis", {
        total: m.totalTasks,
        native: m.nativeTaskCount,
        placements: m.placementCount,
        subtasks: m.subtaskCount,
        date: m.asOfDate,
      }),
    }),
  );
  return card;
}

export function renderMilestonesCard(
  ov: ProjectOverviewDto,
  t: Translate,
  opts: {
    onOpenTask: (id: TaskPublicId) => void;
    onOpenMilestoneInTimeline: (id: TaskPublicId) => void;
  },
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "milestones" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.milestonesTitle"),
    }),
  );
  if (ov.milestones.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.milestonesEmpty"),
      }),
    );
    return card;
  }
  const list = el("ul", {
    cls: "prood-overview-list",
    attrs: { "data-overview-milestones-list": true },
  });
  for (const ms of ov.milestones) {
    const badgeCls = ms.completed
      ? "prood-overview-badge is-ok"
      : ms.overdue
        ? "prood-overview-badge is-danger"
        : "prood-overview-badge";
    const badgeLabel = ms.completed
      ? t("overview.milestoneCompleted")
      : ms.overdue
        ? t("overview.milestoneOverdue")
        : t("overview.milestoneOpen");
    list.append(
      el(
        "li",
        {
          cls: "prood-overview-row",
          attrs: { "data-overview-milestone-id": ms.id },
        },
        el(
          "div",
          { cls: "prood-overview-row-main" },
          el("button", {
            type: "button",
            cls: "prood-overview-link-btn",
            text: ms.title,
            attrs: { "data-overview-milestone-open": ms.id },
            on: { click: () => opts.onOpenTask(ms.id) },
          }),
          el(
            "div",
            { cls: "prood-overview-reasons" },
            el("span", { cls: badgeCls, text: badgeLabel }),
            ...(ms.dueOn
              ? [el("span", { cls: "prood-overview-muted", text: ms.dueOn })]
              : []),
            ...(ms.assigneeDisplayName
              ? [
                  el("span", {
                    cls: "prood-overview-muted",
                    text: ms.assigneeDisplayName,
                  }),
                ]
              : []),
          ),
        ),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.openInTimeline"),
          attrs: { "data-overview-milestone-timeline": ms.id },
          on: { click: () => opts.onOpenMilestoneInTimeline(ms.id) },
        }),
      ),
    );
  }
  card.append(list);
  return card;
}

export function renderRisksCard(
  ov: ProjectOverviewDto,
  t: Translate,
  opts: { onOpenTask: (id: TaskPublicId) => void },
  root: HTMLElement,
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "risks" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.risksTitle"),
    }),
  );
  if (ov.risks.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.risksEmpty"),
      }),
    );
    return card;
  }
  const list = el("ul", {
    cls: "prood-overview-list",
    attrs: { "data-overview-risks-list": true },
  });
  for (const risk of ov.risks) {
    const main = el("div", { cls: "prood-overview-row-main" });
    if (risk.kind === "task" && risk.taskId) {
      const tid = risk.taskId;
      main.append(
        el("button", {
          type: "button",
          cls: "prood-overview-link-btn",
          text: risk.title,
          attrs: { "data-overview-risk-task": tid },
          on: { click: () => opts.onOpenTask(tid) },
        }),
      );
    } else {
      main.append(
        el("button", {
          type: "button",
          cls: "prood-overview-link-btn",
          text: t("overview.riskReportHeading", {
            week: risk.reportWeek ?? risk.title,
          }),
          on: {
            click: () => {
              root
                .querySelector('[data-overview-section="status-updates"]')
                ?.scrollIntoView({ behavior: "smooth", block: "start" });
            },
          },
        }),
        el("p", {
          cls: "prood-overview-update-body",
          text: risk.detail,
        }),
      );
    }
    main.append(
      el(
        "div",
        { cls: "prood-overview-reasons" },
        ...risk.reasons.map((r) =>
          el("span", {
            cls: `prood-overview-badge ${riskReasonClass(r)}`,
            attrs: { "data-overview-risk-reason": r },
            text: t(riskReasonLabelKey(r)),
          }),
        ),
        ...(risk.dueOn
          ? [el("span", { cls: "prood-overview-muted", text: risk.dueOn })]
          : []),
      ),
    );
    if (risk.blockerCount && risk.blockerCount > 0) {
      const parts: string[] = [
        t("overview.riskBlockersCount", { count: risk.blockerCount }),
      ];
      if (risk.blockerTitles && risk.blockerTitles.length > 0) {
        parts.push(risk.blockerTitles.join(", "));
      }
      if (risk.hasRestrictedBlocker) {
        parts.push(t("overview.riskRestrictedBlocker"));
      }
      main.append(
        el("span", {
          cls: "prood-overview-muted",
          text: parts.join(" — "),
        }),
      );
    }
    list.append(
      el(
        "li",
        {
          cls: "prood-overview-row",
          attrs: { "data-overview-risk-key": risk.key },
        },
        main,
      ),
    );
  }
  card.append(list);
  return card;
}
