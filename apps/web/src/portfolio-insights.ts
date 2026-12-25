import type { OutlookRow, PortfolioDto, PortfolioOutlook } from "@prood/contracts";
import { quarterRange } from "@prood/domain";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { amount, type PortfolioItem } from "./portfolio-item.js";
import { timeline } from "./outlook-timeline.js";
import { outlookTotals } from "./outlook-model.js";
import { currentQuarter, type PortfolioSurface, type OutlookRoute } from "./portfolio-route.js";

const line = (...nodes:(Node|string)[])=>el("div",{cls:"inv-row"},...nodes);
const note = (text:string)=>el("small",{text});
function quarterInput(key:string,value:string) {
  return el("input",{cls:"prood-input",val:value,attrs:{maxlength:7,placeholder:"YYYY-Q1","data-quarter":key}});
}

export function outlook(selected:PortfolioDto,all:PortfolioDto[],i18n:I18nInstance,page:PortfolioSurface<OutlookRoute>,item:PortfolioItem) {
  const money = (n:number|bigint|null)=>amount(n,i18n);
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
  // The outlook can load before the workspace mounts it. A detached timeline
  // has no geometry and its zero offset is not a saved scroll position.
  let alignment: ResizeObserver | undefined;
  const stopAlignment = ()=>{
    alignment?.disconnect();
    alignment = undefined;
  };
  signal.addEventListener("abort",stopAlignment,{once:true});
  const clearCharts = ()=>{
    stopAlignment();
    charts.replaceChildren();
  };
  const controls = el("div",{cls:"pf-scope",attrs:{title:t("wf.scopeHint")}},
    choices,
    line(el("label",{cls:"inv-field"},t("wf.scopeMode"),mode),
      el("label",{cls:"inv-field"},t("wf.fromQuarter"),from),
      el("label",{cls:"inv-field"},t("wf.toQuarter"),to),apply));
  body.append(suggestions,controls,charts);
  let pending = route.ids.some(id=>!options.some(n=>n.value===id));
  controls.oninput = ()=>{pending=true;clearCharts();status.textContent=t("pf.applyScope");};
  apply.onclick = ()=>void refresh(true);
  const revalidate = ()=>{ if (!pending) void refresh(); };
  window.addEventListener("focus",revalidate,{signal});
  window.addEventListener("prood:portfolios-refresh",revalidate,{signal});
  let split = route.split;
  let filter = route.filter ?? "all";
  let request = 0;
  async function refresh(commit=false) {
    if (signal.aborted) return;
    // A permission change may arrive during the first request. Only the
    // latest result may render or release the pending controls.
    const seq = ++request;
    const quarters = quarterRange(from.value,to.value);
    const ids = options.filter(n=>n.checked).map(n=>n.value);
    if (!quarters.length || !ids.length || ids.length>12) {status.textContent=t("wf.scopeHint");return;}
    pending = false;
    const sync = ()=>page.update({view:"outlook",from:from.value,to:to.value,ids,split,filter,
      mode:mode.value==="execution" ? "execution" : "investment"});
    if (commit) sync();
    busy(true);
    const query = new URLSearchParams({ids:ids.join(","),from:from.value,to:to.value,mode:mode.value});
    const result = await apiRequest<PortfolioOutlook>("/api/v1/workspaces/"+selected.workspaceId+"/portfolio-outlook?"+query);
    if (signal.aborted || seq!==request) return;
    busy(false);
    const previous = charts.querySelector(".pf-time-scroll");
    const position = previous && !alignment && {left:previous.scrollLeft,top:previous.scrollTop};
    clearCharts();
    if (!result.ok) {item.unavailable();status.textContent=t(result.status===404 ? "wf.denied" : "planning.failed");return;}
    const {rows} = result.data;
    charts.append(note(t(mode.value==="execution" ? "outlook.scopeExecution" : "outlook.scopeFunding")+
      "　"+[...new Set([from.value,to.value])].join(" – ")));
    if (mode.value==="execution") charts.append(note(t("wf.execHint")));
    if (!rows.length) {item.unavailable();status.textContent=t("wf.noOutlook");return;}
    const totals = outlookTotals(rows);
    const summary = (title:string,stat:typeof totals.cost)=>el("div",{cls:"pf-total"},
      note(title),el("strong",{text:money(stat.total)}),
      (stat.missing || stat.conflicts) ? note(t("wf.missingAmount")+" "+stat.missing+" · "+t("wf.conflicting")+" "+stat.conflicts) : null);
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
      line(summary(t("wf.approvedCost"),totals.cost),summary(t("wf.forecastTotal"),totals.forecast),
        el("div",{cls:"pf-total",attrs:{"data-outlook-variance":true}},note(t("pf.vsApproved")),
          el("strong",{text:amount(totals.delta,i18n,true),cls:(totals.delta ?? 0n)>0n ? "pf-over" : ""}),
          note(t("outlook.comparable")+" "+totals.comparable+" / "+totals.groups.length))),
      duplicates ? line(el("strong",{text:t("wf.duplicates")+" "+duplicates}),
        el("label",{cls:"inv-check"},allocation,t("wf.allocation"))) : null,duplicates ? details : null));
    charts.append(timeline(rows,quarters,mode.value==="execution",names,ids.length>1,i18n,item,filter,value=>{
      filter = value;
      sync();
    }));
    charts.append(el("div",{cls:"pf-count-notes"},note(t("outlook.subtotal")+" "+t("wf.countHint")),note(t("wf.scopeHint"))));
    status.textContent = "";
    const viewport = charts.querySelector(".pf-time-scroll");
    if (!viewport) return;
    if (position) {
      viewport.scrollTo(position);
      return;
    }
    const alignQuarter = ()=>{
      if (!viewport.isConnected || !viewport.clientWidth) return;
      stopAlignment();
      if (viewport.scrollWidth<=viewport.clientWidth || viewport.scrollLeft) return;
      const first = viewport.querySelector(".pf-selected-period");
      const label = viewport.querySelector(".pf-time-head > span");
      if (first && label) viewport.scrollLeft = first.getBoundingClientRect().left - label.getBoundingClientRect().right;
    };
    if (typeof ResizeObserver==="undefined") requestAnimationFrame(alignQuarter);
    else {
      alignment = new ResizeObserver(alignQuarter);
      alignment.observe(viewport);
    }
  }
  if (pending) { item.unavailable(); status.textContent=t("pf.unavailable"); }
  else void refresh();
  return (list:PortfolioDto[])=>{
    if (signal.aborted || (list.length===names.size && list.every(p=>names.get(p.id)===p.name))) return;
    const checked = options.filter(n=>n.checked).map(n=>n.value);
    setChoices(list,checked);
    // Do not apply the user's draft range or selection on a background update.
    if (checked.some(id=>!names.has(id))) {
      pending = true;
      clearCharts();
      status.textContent = t("pf.unavailable");
    } else revalidate();
  };
}
