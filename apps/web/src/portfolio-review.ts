import type { PortfolioMetric, PortfolioProjectRollupDto as Row, PortfolioRollupResponse } from "@prood/contracts";
import { PROJECT_HEALTH_STATUSES, type ProjectHealthStatus, type ProjectId, type TaskPublicId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import type { Personal } from "./portfolio-editors.js";

const columns = ["lead", "priority", "milestone", "counts"] as const;
type Column = typeof columns[number];
type View = {
  id: string;
  sort: string;
  health: string;
  lead: string;
  report: string;
  manual: boolean;
  hidden: Column[];
};
interface Props {
  data: PortfolioRollupResponse;
  item?: (id:ProjectId, origin:HTMLElement)=>void;
  i18n: I18nInstance;
  personal?: Personal;
  manage: (id: ProjectId) => boolean;
  refresh: () => void;
  select: (id: ProjectId) => void;
  open: (id: TaskPublicId) => void;
  inspect: (metric: PortfolioMetric, ids: ProjectId[], trigger: HTMLButtonElement) => void;
  redraw: () => void;
}
const fresh = (row: Row) => !row.reportDate ? "missing" : row.reportStale ? "stale" : "recent";
const differs = (row: Row) => !!row.reportHealth && row.reportHealth !== row.projectStatus;
const risks: ProjectHealthStatus[] = ["on_track", "at_risk", "off_track"];
export function worsened(row: Row) {
  if (!row.previousHealth || !row.reportHealth) return false;
  const previous = risks.indexOf(row.previousHealth);
  return previous >= 0 && risks.indexOf(row.reportHealth) > previous;
}
export const metricField = { open: "openTasks", completed: "completedTasks", overdue: "overdueTasks" } as const;
export const metricLabel = { open: "portfolios.kpi.openTasks", completed: "portfolios.kpi.completedTasks", overdue: "portfolios.kpi.overdueTasks" } as const;
const priority = { high: 0, normal: 1, low: 2 };
function rank(row: Row) {
  return worsened(row) ? 0 : row.projectStatus === "off_track" ? 1 : differs(row) ? 2 :
    row.overdueTasks ? 3 : row.projectStatus === "at_risk" ? 4 : row.reportStale ? 5 : 6;
}
const option = (val: string, text: string) => el("option", { val, text });
const btn = (text: string, key: string, click: () => void) => el("button", {
  cls: "pf-link", text, attrs: { "data-pf-action": key }, on: { click },
});

export class PortfolioReview {
  private views = new Map<string, { value: View; saved?: string }>();
  private expanded = false;

  private view(id: string, personal?: Personal): View {
    const existing = this.views.get(id);
    const saved = (personal?.read("pf-views") as View[] | undefined)?.find(v => v.id === id);
    const snapshot = JSON.stringify(saved);
    // Syncing unrelated personal lists must not reset an in-progress filter.
    if (existing && existing.saved === snapshot) return existing.value;
    const next = saved ? { ...saved, hidden: [...saved.hidden] } :
      { id, health: "", lead: "", report: "", sort: "attention", manual: false, hidden: [] };
    this.views.set(id, { value: next, saved: snapshot });
    return next;
  }

  render({data, item, personal, i18n, manage, select, refresh, open, inspect, redraw: render}: Props) {
    const redraw = () => {
      this.expanded = tools.open;
      const active = document.activeElement;
      render();
      if (active instanceof HTMLElement && active.id) document.getElementById(active.id)?.focus({ preventScroll: true });
    };
    const { t } = i18n;
    const { portfolio, projects } = data;
    const view = this.view(portfolio.id, personal);
    const show = (column: Column) => !view.hidden.includes(column);
    const label = (status: ProjectHealthStatus | null) => status ? t(`project.status.${status}`) : t("portfolios.health.unset");
    const filtered = projects.filter(row =>
      (!view.health || (row.projectStatus ?? "unset") === view.health) &&
      (!view.lead || (row.profile?.leadId ?? "unset") === view.lead) &&
      (!view.report || (view.report === "diff" ? differs(row) : view.report === "worse" ? worsened(row) : fresh(row) === view.report)));
    filtered.sort((a,b) => {
      switch(view.sort) {
        case "name": return a.name.localeCompare(b.name, i18n.getLocale());
        case "milestone": return (a.milestone?.dueOn ?? "z").localeCompare(b.milestone?.dueOn ?? "z");
        case "priority": return (a.profile?.priority ? priority[a.profile.priority] : 3) - (b.profile?.priority ? priority[b.profile.priority] : 3);
        case "late": return b.overdueTasks - a.overdueTasks;
        default: return rank(a) - rank(b);
      }
    });
    const ids = filtered.map(r => r.projectId);
    const sum = (field: "totalTasks" | "openTasks" | "completedTasks" | "overdueTasks") =>
      filtered.reduce((n,r) => n + r[field], 0);
    const metric = (key: PortfolioMetric, row?: Row) => {
      const field = metricField[key];
      const n = row ? row[field] : sum(field);
      const control = el("button", {
        cls: row ? "pf-number" : "prood-portfolios-kpi" + (key === "overdue" && n ? " prood-portfolios-kpi--danger" : ""),
        disabled: !n, attrs: { "data-pf-metric": key, "aria-label": [row?.name, t(metricLabel[key]), n].filter(v => v != null).join(" ") },
      }, !row && el("span", { cls: "prood-portfolios-kpi-label", text: t(metricLabel[key]) }),
      el("strong", { cls: row ? "" : "prood-portfolios-kpi-value", text: String(n) }));
      control.onclick = () => inspect(key, row ? [row.projectId] : ids, control);
      return control;
    };
    const progress = (row?: Row) => {
      const total = row?.totalTasks ?? sum("totalTasks");
      if (!total) return el("span", { cls: "prood-muted", text: t("pf.noTasks") });
      const done = row?.completedTasks ?? sum("completedTasks");
      const mean = row?.avgProgress ?? (filtered.length === projects.length ? data.totals.avgProgress :
        filtered.reduce((n,r) => n + (r.progressSum ?? r.avgProgress * r.totalTasks), 0) / total);
      const value = Math.round(10 * (view.manual ? mean : 100 * done / total)) / 10;
      return el("div", { cls: "pf-progress" }, el("strong", { text: value + "%" }),
        !view.manual && el("small", { text: done + "/" + total }),
        el("progress", { attrs: { value, max: 100, "aria-label": view.manual ? t("portfolios.kpi.avgProgress") : t("pf.rate") } }));
    };
    const progressLabel = view.manual ? t("portfolios.kpi.avgProgress") : t("pf.rate");
    const kpis = el("div", { cls: "prood-portfolios-kpis pf-kpis" },
      el("div", { cls: "prood-portfolios-kpi" }, el("span", { cls: "prood-portfolios-kpi-label", text: t("portfolios.kpi.projects") }),
        el("strong", { cls: "prood-portfolios-kpi-value", text: filtered.length + " / " + projects.length })),
      metric("open"), metric("completed"), metric("overdue"),
      el("button", { cls: "prood-portfolios-kpi", attrs: { "data-pf-toggle": true, title: t("pf.explain"),
        "aria-pressed": String(view.manual) }, on: { click: () => { view.manual = !view.manual; redraw(); } } },
        el("span", { cls: "prood-portfolios-kpi-label", text: progressLabel + " ⇄" }), progress()));
    const leads = new Map(projects.flatMap(row => row.profile?.leadId ? [[row.profile.leadId, row.leadName ?? "—"] as const] : []));
    const filter = (key: "lead" | "health" | "report" | "sort", title: string, options: HTMLOptionElement[]) => {
      const node = el("select", { cls: "prood-select", id: "pf-" + key, attrs: { "aria-label": title } },
        key !== "sort" && option("", title), ...options);
      node.value = view[key];
      if (node.selectedIndex < 0) node.append(el("option", { val: view[key], selected: true, text: t("pf.unavailable") }));
      node.onchange = () => { view[key] = node.value; redraw(); };
      return node;
    };
    const tools: HTMLDetailsElement = el("details", { cls: "pf-filters", attrs: { open: this.expanded } },
      el("summary", { text: t("pf.filters") + (view.health || view.report || view.lead ? " •" : "") }),
      el("div", { cls: "pf-controls" },
        filter("health", t("portfolios.col.status"), [option("unset", label(null) + " (" + data.totals.statusBreakdown.unset + ")"), ...PROJECT_HEALTH_STATUSES.map(s => option(s,label(s) + " (" + data.totals.statusBreakdown[s] + ")"))]),
        filter("lead", t("pf.lead"), [option("unset",label(null)), ...Array.from(leads, ([id,name]) => option(id,name))]),
        filter("report", t("planning.reports"), (["missing","recent","stale","diff","worse"] as const).map(key => option(key,t(`pf.${key}`)))),
        filter("sort", t("pf.sort"), (["attention","name","milestone","priority","late"] as const).map(key => option(key,t(`pf.${key}`))))),
      el("div", { cls: "pf-controls" }, ...columns.map(key => el("label", { cls: "pf-check" },
        el("input", { type: "checkbox", checked: show(key), attrs: { "data-pf-column": key },
          on: { change: () => { view.hidden = show(key) ? [...view.hidden,key] : view.hidden.filter(k => k !== key); redraw(); } } }),
        t(`pf.${key}`)))),
      el("small", { text: t("pf.explain") }));
    tools.ontoggle = () => { if (tools.isConnected) this.expanded = tools.open; };
    const saved = el("span", { attrs: { role: "status" } });
    const toolbar = el("div", { cls: "pf-controls" }, tools,
      btn(t("filter.reset"), "reset", () => {
        Object.assign(view, { health:"", report:"", lead:"", sort:"attention", manual:false, hidden:[] }); redraw();
      }),
      personal && btn(t("pf.saveView"), "save", () => {
        const others = (personal.read("pf-views") as View[]).filter(v => v.id !== view.id);
        const ok = personal.write("pf-views", [...others, { ...view }]);
        if (ok) this.views.set(view.id, { value: view, saved: JSON.stringify(view) });
        saved.textContent = t(ok ? "planning.saved" : "planning.failed");
      }), saved);
    const body = el("tbody");
    for (const row of filtered) {
      const canEdit = !row.archivedAt && manage(row.projectId);
      const link = (name: string) => el("button", { cls: "prood-portfolios-project-link", text: name,
        on: { click: () => select(row.projectId) } });
      const date = row.reportDate ? " · " + row.reportDate.replaceAll("-", "‑") : "";
      const report = btn(t(`pf.${fresh(row)}`) + date, "report", () =>
        void import("./planning.js").then(m => m.reports({id:row.projectId, name:row.name, workspaceId:portfolio.workspaceId},i18n,false,refresh)));
      report.dataset.portfolioReport = row.projectId;
      const badge = el("span", { cls: "prood-portfolios-health-pill prood-portfolios-health-pill--" + (row.projectStatus ?? "unset"),
        text: label(row.projectStatus) });
      const mark = row.milestone;
      const detail = item && !row.archivedAt ? el("button",{cls:"pf-item-link",text:"›",
        attrs:{"data-pf-project-item":row.projectId,"aria-label":t("outlook.detail")+" · "+row.name}}) : null;
      const tr = el("tr", { attrs: { "data-project-id": row.projectId } },
        el("td", {}, row.archivedAt ? row.name : link(row.name),
          show("lead") && el("small", { cls: "pf-meta", text: t("pf.lead") + " · " + (row.leadName ?? "—") }),
          show("priority") && row.profile?.priority && el("small", { cls: "pf-rank", text: t(`pf.${row.profile.priority}`) }),
          canEdit && el("button", { cls: "pf-link", text: t("pf.modify"),
            attrs: { "data-pf-action": "profile", "aria-label": row.name + " · " + t("pf.profile") },
            on: { click: () => void import("./portfolio-editors.js").then(m => m.profile(row,i18n,refresh)) } })),
        el("td", {}, badge,
          differs(row) && el("small", { cls: "pf-diff", text: t("pf.reportValue") + label(row.reportHealth!) }),
          worsened(row) && el("small", { cls: "pf-diff", text: t("pf.worse") }),
          canEdit && differs(row) && btn(t("pf.apply"), "apply", () => void import("./portfolio-editors.js").then(m => m.applyHealth(row,i18n,refresh))),
          !row.archivedAt && report),
        el("td", { attrs: { "data-label": progressLabel } }, progress(row)),
        ...["approvedCost","forecast","difference"].map(field=>el("td",{attrs:{"data-pf-money":field,hidden:true}})),
        show("milestone") && el("td", { attrs: { "data-label": t("pf.milestone") } }, mark ?
          btn(mark.title + " · " + mark.dueOn, "milestone", () => open(mark.id)) : "—"),
        show("counts") && el("td", { attrs: { "data-label": t("pf.counts") } }, metric("open",row), " / ", metric("completed",row)),
        el("td", { attrs: { "data-label": t("portfolios.col.overdue") } }, metric("overdue",row),detail));
      if (item && detail) tr.onclick = event=>{
        if (event.target instanceof Element && event.target!==detail && event.target.closest("button,a,input,select,textarea,label")) return;
        if (window.getSelection()?.isCollapsed===false && event.target!==detail) return;
        item(row.projectId,detail);
      };
      body.append(tr);
    }
    const th = (text: string) => el("th", { text, attrs: { scope:"col" } });
    return el("div", { cls:"prood-portfolios-rollup-body" }, kpis, toolbar,
      !filtered.length ? el("p", { text: t(projects.length ? "pf.none" : "portfolios.noProjectsLinked") }) :
        el("div", { cls:"prood-portfolios-table-wrap" }, el("table", { cls: "pf-table", attrs:{ "data-testid":"portfolio-rollup-table" } },
          el("thead", {}, el("tr", {}, th(t("portfolios.col.project")), th(t("portfolios.col.status")), th(progressLabel),
            ...["approvedCost","forecast","difference"].map(field=>el("th",{attrs:{scope:"col","data-pf-money":field,hidden:true}})),
            show("milestone") && th(t("pf.milestone")), show("counts") && th(t("pf.counts")), th(t("portfolios.col.overdue")))), body)));
  }
}
