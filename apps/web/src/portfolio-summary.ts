import { createNavIcon } from "./nav-icons.js";
import type { InvestmentSummary, PortfolioDto } from "@prood/contracts";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { currentQuarter, outlookRoute, planRoute, type PortfolioPage } from "./portfolio-route.js";

type Link = (target:PortfolioPage)=>HTMLAnchorElement;
type Result = InvestmentSummary | "denied" | "error";

// Keep the review controls mounted when a summary arrives after the rollup.
export class PortfolioSummary {
  private key = "";
  private result?: Result;
  private seq = 0;
  private redraw?: ()=>void;
  private reload?: ()=>void;

  refresh() {
    this.reload?.();
  }

  clear() {
    this.seq++;
    this.key = "";
    this.result = this.redraw = this.reload = undefined;
  }

  render(p:PortfolioDto, user:string, i18n:I18nInstance, link:Link, root:HTMLElement) {
    const quarter = currentQuarter();
    const key = [user,p.workspaceId,p.id,quarter].join(":");
    const t = i18n.t;
    const panel = el("section",{cls:"pf-summary",attrs:{"data-pf-summary":quarter}});
    const storage = "prood:pf-collapse:"+[user,p.workspaceId,p.id].join(":");
    const toggle = el("summary",{},el("strong",{text:t("pf.quarterSummary")}),
      el("span",{text:quarter.replace("-"," ")}));
    const details = el("details",{cls:"pf-quarter-summary"},toggle,panel);
    details.open = true;
    try { details.open = localStorage.getItem(storage)!=="1"; } catch { /* optional preference */ }
    // Native toggle events are queued. A late rollup can replace the node
    // (or the page can reload) before the preference has been persisted.
    toggle.onclick = event=>{
      event.preventDefault();
      details.open = !details.open;
      try { localStorage.setItem(storage,details.open ? "0" : "1"); } catch { /* optional preference */ }
    };
    const draw = () => {
      details.hidden = this.result==="denied";
      if (this.result==="denied") { panel.replaceChildren(); return; }
      if (this.result==="error") {
        panel.replaceChildren(el("span",{text:t("planning.failed"),attrs:{role:"status"}}),
          el("button",{cls:"prood-btn-secondary",text:t("pf.retry"),on:{click:()=>void load()}}));
      } else if (this.result) {
        panel.replaceChildren(...cards(p.id,this.result,i18n,link));
      } else panel.replaceChildren(el("span",{text:t("auth.loading"),attrs:{role:"status"}}));
    };
    const load = async () => {
      const seq = ++this.seq;
      if (this.result===undefined || this.result==="error") { this.result = undefined; draw(); }
      const response = await apiRequest<InvestmentSummary>(
        "/api/v1/workspaces/"+p.workspaceId+"/portfolios/"+p.id+"/investments/"+quarter+"/summary");
      if (seq!==this.seq) return;
      this.result = response.ok ? response.data : [401,403,404].includes(response.status) ? "denied" : "error";
      this.redraw?.();
      this.columns(root,i18n);
    };
    this.redraw = draw;
    this.reload = load;
    if (this.key!==key) {
      this.key = key;
      this.result = undefined;
      void load();
    } else draw();
    return details;
  }

  columns(root:HTMLElement,i18n:I18nInstance) {
    const plan = typeof this.result==="object" && this.result.plan;
    if (!plan || plan.stage!=="approved") {
      for (const cell of root.querySelectorAll<HTMLElement>("[data-pf-money]:not([hidden])")) {
        cell.hidden = true;
        cell.textContent = "";
      }
      return;
    }
    const projects = new Map<string,typeof plan.projects[number]>(plan.projects.map(r=>[r.id,r]));
    for (const cell of root.querySelectorAll<HTMLElement>("[data-pf-money]")) {
      const field = cell.dataset.pfMoney!;
      const heading = i18n.t(("pf."+field) as MessageKey);
      cell.hidden = false;
      if (cell.tagName==="TH") { cell.textContent = heading; continue; }
      cell.dataset.label = heading;
      const row = projects.get(cell.closest("tr")!.dataset.projectId!);
      const value = !row ? null : field==="approvedCost" ? row.cost : field==="forecast" ? row.forecast :
        difference(row.forecast,row.cost);
      cell.textContent = !row ? field==="difference" ? i18n.t("pf.outside") : "—" :
        value===null ? i18n.t("pf.missingAmount") : money(value,i18n,field==="difference");
      cell.classList.toggle("pf-over",field==="difference" && value!==null && value>0);
    }
  }
}

function money(value:number|null, i18n:I18nInstance, signed=false) {
  if (value===null) return "—";
  return (signed && value>0 ? "+" : "") + (i18n.getLocale()==="ja"
    ? (value/10000).toLocaleString("ja-JP",{maximumFractionDigits:4})+"万円"
    : "¥"+value.toLocaleString("en-US"));
}
const difference = (a:number|null,b:number|null)=>a===null || b===null ? null : a-b;

function cards(id:string,{quarter,plan}:InvestmentSummary,i18n:I18nInstance,link:Link) {
  const t = i18n.t;
  const approved = plan?.stage==="approved";
  const reviewing = plan?.stage==="review" || plan?.stage==="decision";
  const target = planRoute(quarter,!plan ? "ledger" : reviewing ? "workflow" : "compare");
  if (plan && plan.revision!==plan.latest) target.version = plan.revision;
  const investment = link(target);
  const outlook = link(outlookRoute(id,quarter));
  const title = (name:"inv.title"|"wf.outlook",badge:string,tone="")=>el("span",{cls:"pf-card-title"},
    el("strong",{},createNavIcon(name==="inv.title" ? "notes" : "timeline",16),t(name)), badge && el("span",{cls:"pf-stage "+tone,text:badge}));
  const action = (text:string)=>el("span",{cls:"pf-next"},text,el("span",{text:"→",attrs:{"aria-hidden":true}}));
  const stage = !plan ? t("pf.emptyPlan") : plan.stage==="draft" ? t("pf.comparing") : t(`wf.${plan.stage}`);
  investment.append(title("inv.title",plan?.scenario ?
    (approved ? t("pf.adoption") : stage+" · "+t("pf.proposal"))+" "+plan.scenario : stage,approved ? "pf-approved" : ""));
  const diff = plan && difference(plan.forecast,plan.cost);
  outlook.append(title("wf.outlook",!approved ? t("pf.noAdoption") :
    plan.missingForecast ? t("pf.missingAmount")+" "+plan.missingForecast :
    plan.delayed ? t("pf.shifted")+" "+plan.delayed :
    plan.budget!==null && plan.forecast!==null && plan.forecast>plan.budget ? t("pf.over") : "","pf-alert"));
  const metric = (label:string,value:number|null,signed=false,warning=false)=>el("span",{},
    el("small",{text:label}),el("strong",{cls:warning ? "pf-over" : "",text:money(value,i18n,signed)}));
  const bar = (amount:number|null,budget:number|null,missing:number,forecast=false)=>{
    if (missing) return el("small",{text:forecast ? t("pf.pendingForecast") : t("pf.missingAmount")+" "+missing});
    if (budget===null || amount===null) return el("small",{text:t(budget===null ? "wf.unsetBudget" : "pf.missingAmount")});
    const extra = amount-budget;
    return el("span",{cls:"pf-budget"},
      budget>0 && el("progress",{attrs:{max:budget,value:Math.min(amount,budget),"aria-label":t("pf.usage")}}),
      el("small",{cls:extra>0 ? "pf-over" : "",text:extra>0 ? t("pf.over")+" "+money(extra,i18n) :
        budget ? t("pf.usage")+" "+Math.round(100*amount/budget)+"%" : ""}),
      el("small",{text:forecast ? t("pf.remaining")+" "+money(budget-amount,i18n) : t("pf.budget")+" "+money(budget,i18n)}));
  };
  if (approved) {
    const left = difference(plan.budget,plan.cost);
    investment.append(el("span",{cls:"pf-amounts"},metric(t("pf.approvedCost"),plan.cost),
      metric(t("pf.remaining"),left,false,left!==null && left<0)),bar(plan.cost,plan.budget,plan.missingCost));
    outlook.append(el("span",{cls:"pf-amounts"},metric(t("pf.forecast"),plan.forecast),
      metric(t("pf.vsApproved"),diff,true,diff!==null && diff>0)),bar(plan.forecast,plan.budget,plan.missingForecast,true));
  } else {
    investment.append(el("span",{text:plan ? t("pf.budget")+" "+money(plan.budget,i18n) : t("pf.steps")}));
    outlook.append(el("span",{text:t("pf.outlookHelp")}));
  }
  investment.append(action(!plan ? t("pf.startPlan") : reviewing ? t("pf.inspectPlan") : plan.comparisons+t("pf.comparePlans")));
  outlook.append(action(t("pf.inspectOutlook")));
  return [investment,outlook];
}
