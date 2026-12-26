import type { ProjectOverviewInvestmentSummaryDto, ProjectOverviewDto } from "@prood/contracts";
import type { PortfolioId } from "@prood/domain";
import { el } from "../dom.js";
import type { Translate } from "./shared.js";

function formatYen(amount: number | null, unsetLabel: string): string {
  if (amount === null) return unsetLabel;
  return `¥${amount.toLocaleString("en-US")}`;
}

function renderInvestmentSummary(
  t: Translate,
  inv: ProjectOverviewInvestmentSummaryDto,
): HTMLElement {
  const unset = t("overview.invUnset");
  const fmtDays = (days: number | null, incomplete?: boolean) => {
    if (days !== null) {
      return ` / ${t("overview.invDays", { days: incomplete ? `${days}+?` : days })}`;
    }
    return incomplete ? ` / ${t("overview.invDays", { days: "?" })}` : "";
  };
  return el(
    "div",
    {
      cls: "prood-overview-investment-box",
      attrs: { "data-overview-investment-quarter": inv.quarter },
    },
    el("span", {
      cls: "prood-overview-muted",
      text: t("overview.invQuarter", {
        quarter: inv.quarter,
        stage: inv.stage,
      }),
    }),
    el(
      "div",
      { cls: "prood-overview-investment-grid" },
      el(
        "div",
        { cls: "prood-overview-inv-cell" },
        el("span", {
          cls: "prood-overview-inv-label",
          text: t("overview.invApprovedLabel"),
        }),
        el("span", {
          cls: "prood-overview-inv-val",
          text: inv.approvedRevision
            ? `${formatYen(inv.approvedCost, unset)}${fmtDays(inv.approvedDays, inv.approvedDaysIncomplete)}`
            : unset,
        }),
      ),
      el(
        "div",
        { cls: "prood-overview-inv-cell" },
        el("span", {
          cls: "prood-overview-inv-label",
          text: t("overview.invCurrentLabel"),
        }),
        el("span", {
          cls: "prood-overview-inv-val",
          text: `${formatYen(inv.currentCost, unset)}${fmtDays(inv.currentDays, inv.currentDaysIncomplete)}`,
        }),
      ),
    ),
  );
}

export function renderPortfoliosCard(
  ov: ProjectOverviewDto,
  t: Translate,
  opts: { onOpenPortfolio: (id: PortfolioId) => void },
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "portfolios" },
  });
  card.append(
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.portfoliosTitle"),
    }),
  );
  if (ov.portfolios.length === 0) {
    card.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.portfoliosEmpty"),
      }),
    );
    return card;
  }
  const list = el("ul", {
    cls: "prood-overview-list",
    attrs: { "data-overview-portfolios-list": true },
  });
  for (const p of ov.portfolios) {
    const main = el(
      "div",
      { cls: "prood-overview-row-main" },
      p.archivedAt
        ? el(
            "div",
            { cls: "prood-overview-reasons" },
            el("span", {
              cls: "prood-overview-portfolio-dot prood-project-color-dot",
              attrs: {
                "data-project-color": p.color ?? "slate",
                "aria-hidden": "true",
              },
            }),
            el("span", { text: p.name }),
            el("span", {
              cls: "prood-overview-badge",
              attrs: { "data-overview-portfolio-archived": p.id },
              text: t("overview.portfolioArchived"),
            }),
          )
        : el(
            "button",
            {
              type: "button",
              cls: "prood-overview-link-btn",
              attrs: { "data-overview-portfolio-open": p.id },
              on: { click: () => opts.onOpenPortfolio(p.id) },
            },
            el("span", {
              cls: "prood-overview-portfolio-dot prood-project-color-dot",
              attrs: {
                "data-project-color": p.color ?? "slate",
                "aria-hidden": "true",
              },
            }),
            p.name,
          ),
    );
    for (const inv of p.investments) {
      main.append(renderInvestmentSummary(t, inv));
    }
    list.append(
      el(
        "li",
        {
          cls: "prood-overview-row",
          attrs: { "data-overview-portfolio-id": p.id },
        },
        main,
      ),
    );
  }
  card.append(list);
  return card;
}
