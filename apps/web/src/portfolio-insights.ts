import type { OutlookRow, PortfolioDto, PortfolioOutlook } from "@prood/contracts";
import { aggregateInvestmentCosts, overlapsQuarters, quarterRange } from "@prood/domain";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { modal } from "./planning.js";

const line = (...nodes:(Node|string)[])=>el("div",{cls:"inv-row"},...nodes);
const note = (text:string)=>el("small",{text});
const money = (n:number|bigint|null)=>n===null ? "—" : "¥"+n.toLocaleString("en-US");
function relativeQuarter(offset:number) {
  const date = new Date();
  date.setMonth(date.getMonth()+offset*3,1);
  return date.getFullYear()+"-Q"+(Math.floor(date.getMonth()/3)+1);
}
function quarterInput(key:string,offset:number) {
  return el("input",{cls:"prood-input",val:relativeQuarter(offset),attrs:{maxlength:7,placeholder:"YYYY-Q1","data-quarter":key}});
}

export function outlook(selected:PortfolioDto,all:PortfolioDto[],i18n:I18nInstance) {
  const {t} = i18n;
  const {dialog,body,status,busy} = modal(t("wf.outlook"),i18n);
  dialog.classList.add("pf-outlook");
  const names = new Map<string,string>(all.map(p=>[p.id,p.name]));
  const options = all.filter(p=>!p.archivedAt).map(p=>el("input",{type:"checkbox",val:p.id,
    checked:p.id===selected.id,attrs:{"data-outlook-id":p.id}}));
  const from = quarterInput("from",-1), to = quarterInput("to",2);
  const suggestions = el("datalist",{attrs:{id:"pf-quarter-options"}},
    ...Array.from({length:17},(_,i)=>el("option",{val:relativeQuarter(i-8)})));
  for (const field of [from,to]) field.setAttribute("list",suggestions.id);
  const mode = el("select",{cls:"prood-select",attrs:{"data-outlook-mode":true}},
    el("option",{val:"investment",text:t("wf.fundingPeriod")}),el("option",{val:"execution",text:t("wf.executionPeriod")}));
  const apply = el("button",{cls:"prood-btn-primary",text:t("wf.aggregate"),attrs:{"data-outlook-apply":true}});
  const charts = el("div",{cls:"inv-stack"});
  const controls = el("div",{cls:"inv-stack"},note(t("wf.scopeHint")),
    line(...options.map(n=>el("label",{cls:"inv-check"},n,names.get(n.value)!))),
    line(el("label",{cls:"inv-field"},t("wf.scopeMode"),mode),
      el("label",{cls:"inv-field"},t("wf.fromQuarter"),from),
      el("label",{cls:"inv-field"},t("wf.toQuarter"),to),apply));
  body.append(suggestions,controls,charts);
  controls.oninput = ()=>{charts.replaceChildren();status.textContent="";};
  const controller = new AbortController();
  dialog.addEventListener("close",()=>controller.abort());
  apply.onclick = ()=>void refresh();
  window.addEventListener("focus",()=>{ if (charts.childElementCount) void refresh(); },{signal:controller.signal});
  window.addEventListener("prood:portfolios-refresh",()=>void refresh(),{signal:controller.signal});
  let split = false;
  async function refresh() {
    if (!dialog.open || body.inert) return;
    const quarters = quarterRange(from.value,to.value);
    const ids = options.filter(n=>n.checked).map(n=>n.value);
    charts.replaceChildren();
    if (!quarters.length || !ids.length || ids.length>12) {status.textContent=t("wf.scopeHint");return;}
    busy(true);
    status.textContent = t("auth.loading");
    const query = new URLSearchParams({ids:ids.join(","),from:from.value,to:to.value,mode:mode.value});
    const result = await apiRequest<PortfolioOutlook>("/api/v1/workspaces/"+selected.workspaceId+"/portfolio-outlook?"+query);
    if (!dialog.open) return;
    busy(false);
    if (!result.ok) {status.textContent=t(result.status===404 ? "wf.denied" : "planning.failed");return;}
    const {rows} = result.data;
    if (mode.value==="execution") charts.append(note(t("wf.execHint")));
    if (!rows.length) {status.textContent=t("wf.noOutlook");return;}
    const totals = aggregateInvestmentCosts(rows);
    const summary = (title:string,stat:typeof totals.cost)=>el("div",{cls:"pf-total"},
      note(title),el("strong",{text:money(stat.total)}),
      note(t("wf.missingAmount")+" "+stat.missing+" · "+t("wf.conflicting")+" "+stat.conflicts));
    const allocation = el("input",{type:"checkbox",checked:split,attrs:{"data-outlook-split":true}});
    const details = el("div",{cls:"inv-stack"});
    const show = ()=>{
      split = allocation.checked;
      details.replaceChildren();
      if (split && totals.groups.some(group=>group.occurrences>1)) details.append(note(t("wf.allocationHint")));
      for (const group of totals.groups) {
        if (group.occurrences===1) continue;
        const {row,cost,forecast,portfolios} = group;
        const amount = (entry:typeof cost)=>entry.conflict ? t("wf.conflicting") : money(entry.value);
        const card = el("div",{cls:"pf-split"},el("strong",{text:row.name+" · "+row.quarter+" · "+(row.sharedKey ?? row.item)}),
          note(t("wf.baseCost")+" · "+t("wf.amountKey")+" · "+amount(cost)+" / "+amount(forecast)+" · "+portfolios.map(id=>names.get(id)).join("、")));
        if (split) cost.shares.forEach(({portfolio,amount},i)=>card.append(note(names.get(portfolio)+" · 1/"+
          portfolios.length+" ("+Number((100/portfolios.length).toFixed(2))+"%) · "+money(amount)+" / "+money(forecast.shares[i]!.amount))));
        details.append(card);
      }
    };
    allocation.onchange = show;
    show();
    const duplicates = totals.groups.reduce((n,g)=>n+g.occurrences-1,0);
    charts.append(el("section",{attrs:{"data-outlook-total":true}},
      line(summary(t("wf.approvedCost"),totals.cost),summary(t("wf.forecastTotal"),totals.forecast)),
      note(t("wf.countHint")),line(el("strong",{text:t("wf.duplicates")+" "+duplicates}),
        ...(duplicates ? [el("label",{cls:"inv-check"},allocation,t("wf.allocation"))] : [])),details));
    for (const entry of rows) {
      const label = t(`wf.${entry.stage}`);
      const {tasks} = entry;
      const amounts = entry.stage==="existing" ? "" : entry.stage==="approved" ?
        t("wf.amountKey")+" · "+money(entry.cost)+" / "+money(entry.forecast) : t("wf.candidateCost")+" · "+money(entry.cost);
      const chart = el("section",{attrs:{"data-outlook-row":entry.stage}},
        line(el("strong",{text:entry.name}),el("span",{cls:"inv-tag inv-blue",text:label}),
          note([names.get(entry.portfolio),entry.quarter,entry.outsideBudget ? t("wf.foreignBudget") : amounts].filter(Boolean).join(" · "))));
      const track = (title:string,dates:OutlookRow["tasks"]|OutlookRow["current"],kind:string)=>{
        const start = dates?.start, end = dates?.end;
        const left = start || end;
        const cells = quarters.map(q=>el("span",{text:q,cls:overlapsQuarters(dates,q,q) ? "pf-period "+kind : "pf-period"}));
        const marker = dates && "milestoneOn" in dates && dates.milestoneOn;
        const outside = (left || marker) && !overlapsQuarters(dates,from.value,to.value);
        chart.append(el("div",{cls:"pf-horizon"},
          el("div",{},title,outside && el("span",{cls:"inv-tag inv-amber",text:t("wf.outside")}),
            note((!left ? (marker ? "" : t("wf.noDates")) : (start ?? "—")+" – "+(end ?? "—"))+(marker ? " ◆ "+marker : ""))),
          el("div",{cls:"pf-periods"},...cells)));
      };
      if (entry.stage==="approved") {
        track(t("wf.original"),entry.original,"pf-original");
        track(t("wf.currentPlan"),entry.current,"pf-current");
        if (entry.requested) track(t("wf.pendingPlan"),entry.requested,"pf-requested");
      }
      if (tasks?.count) track(t("wf.tasks")+" · "+tasks.completed+"/"+tasks.count+(tasks.partial ? " · "+t("wf.partial") : ""),tasks,"pf-tasks");
      else if (tasks) chart.append(note(t(tasks.partial ? "wf.partial" : "wf.noTasks")));
      else if (entry.stage!=="approved") chart.append(note(t("wf.unlinked")));
      charts.append(chart);
    }
  }
  void refresh();
  return dialog;
}
