import type { OutlookRow, PortfolioDto, PortfolioOutlook } from "@prood/contracts";
import { aggregateInvestmentCosts, overlapsQuarters, quarterRange } from "@prood/domain";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { currentQuarter, type PortfolioSurface, type OutlookRoute } from "./portfolio-route.js";

const line = (...nodes:(Node|string)[])=>el("div",{cls:"inv-row"},...nodes);
const note = (text:string)=>el("small",{text});
const money = (n:number|bigint|null)=>n===null ? "—" : "¥"+n.toLocaleString("en-US");
function quarterInput(key:string,value:string) {
  return el("input",{cls:"prood-input",val:value,attrs:{maxlength:7,placeholder:"YYYY-Q1","data-quarter":key}});
}

export function outlook(selected:PortfolioDto,all:PortfolioDto[],i18n:I18nInstance,page:PortfolioSurface<OutlookRoute>) {
  const {t} = i18n;
  const {host,route,signal} = page;
  const body = el("div",{cls:"prood-planning-body"});
  const status = el("div",{attrs:{role:"status"}});
  function busy(value:boolean) {
    body.inert = value;
    body.setAttribute("aria-busy",String(value));
    status.textContent = value ? t("auth.loading") : "";
  }
  host.classList.add("prood-planning","pf-outlook");
  host.replaceChildren(el("header",{},el("h2",{text:t("wf.outlook")}),
    el("button",{cls:"prood-btn-secondary",text:t("pf.overview"),on:{click:page.close}})),status,body);
  const names = new Map<string,string>();
  const choices = line();
  let options:HTMLInputElement[] = [];
  function setChoices(list:PortfolioDto[],ids:string[]) {
    names.clear();
    options = list.filter(p=>!p.archivedAt).map(p=>{
      names.set(p.id,p.name);
      return el("input",{type:"checkbox",val:p.id,checked:ids.includes(p.id),attrs:{"data-outlook-id":p.id}});
    });
    choices.replaceChildren(...options.map(n=>el("label",{cls:"inv-check"},n,names.get(n.value)!)));
  }
  setChoices(all,route.ids);
  const from = quarterInput("from",route.from), to = quarterInput("to",route.to);
  const suggestions = el("datalist",{attrs:{id:"pf-quarter-options"}},
    ...Array.from({length:17},(_,i)=>el("option",{val:currentQuarter(i-8)})));
  for (const field of [from,to]) field.setAttribute("list",suggestions.id);
  const mode = el("select",{cls:"prood-select",attrs:{"data-outlook-mode":true}},
    el("option",{val:"investment",text:t("wf.fundingPeriod")}),el("option",{val:"execution",text:t("wf.executionPeriod")}));
  mode.value = route.mode;
  const apply = el("button",{cls:"prood-btn-primary",text:t("wf.aggregate"),attrs:{"data-outlook-apply":true}});
  const charts = el("div",{cls:"inv-stack"});
  const controls = el("div",{cls:"inv-stack"},note(t("wf.scopeHint")),
    choices,
    line(el("label",{cls:"inv-field"},t("wf.scopeMode"),mode),
      el("label",{cls:"inv-field"},t("wf.fromQuarter"),from),
      el("label",{cls:"inv-field"},t("wf.toQuarter"),to),apply));
  body.append(suggestions,controls,charts);
  let pending = route.ids.some(id=>!options.some(n=>n.value===id));
  controls.oninput = ()=>{pending=true;charts.replaceChildren();status.textContent=t("pf.applyScope");};
  apply.onclick = ()=>void refresh(true);
  const revalidate = ()=>{ if (!pending) void refresh(); };
  window.addEventListener("focus",revalidate,{signal});
  window.addEventListener("prood:portfolios-refresh",revalidate,{signal});
  let split = route.split;
  let request = 0;
  async function refresh(commit=false) {
    if (signal.aborted) return;
    // A permission change may arrive during the first request. Only the
    // latest result may render or release the pending controls.
    const seq = ++request;
    const quarters = quarterRange(from.value,to.value);
    const ids = options.filter(n=>n.checked).map(n=>n.value);
    charts.replaceChildren();
    if (!quarters.length || !ids.length || ids.length>12) {status.textContent=t("wf.scopeHint");return;}
    pending = false;
    const sync = ()=>page.update({view:"outlook",from:from.value,to:to.value,ids,split,
      mode:mode.value==="execution" ? "execution" : "investment"});
    if (commit) sync();
    busy(true);
    const query = new URLSearchParams({ids:ids.join(","),from:from.value,to:to.value,mode:mode.value});
    const result = await apiRequest<PortfolioOutlook>("/api/v1/workspaces/"+selected.workspaceId+"/portfolio-outlook?"+query);
    if (signal.aborted || seq!==request) return;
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
    allocation.onchange = ()=>{show();sync();};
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
  if (pending) status.textContent=t("pf.unavailable");
  else void refresh();
  return (list:PortfolioDto[])=>{
    if (signal.aborted || (list.length===names.size && list.every(p=>names.get(p.id)===p.name))) return;
    const checked = options.filter(n=>n.checked).map(n=>n.value);
    setChoices(list,checked);
    // Do not apply the user's draft range or selection on a background update.
    if (checked.some(id=>!names.has(id))) {
      pending = true;
      charts.replaceChildren();
      status.textContent = t("pf.unavailable");
    } else revalidate();
  };
}
