import type { OutlookRow } from "@prood/contracts";
import { overlapsQuarters } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { delayDays, entryKey, matches, quarterOf, segment, timelineQuarters, variance } from "./outlook-model.js";
import { amount, range, timing, type PortfolioItem } from "./portfolio-item.js";
import { outlookFilters, type OutlookFilter } from "./portfolio-route.js";

function cell(row:OutlookRow,q:string) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns,"svg");
  svg.setAttribute("viewBox","0 0 100 64");
  svg.setAttribute("preserveAspectRatio","none");
  svg.setAttribute("aria-hidden","true");
  const bar = (dates:Parameters<typeof segment>[0],kind:string,y:number,height:number)=>{
    const piece = segment(dates,q);
    if (!piece) return;
    const rect = document.createElementNS(ns,"rect");
    rect.setAttribute("class","pf-"+kind);
    rect.setAttribute("x",String(piece.left));
    rect.setAttribute("y",String(y));
    rect.setAttribute("width",String(piece.width ? Math.max(0.8,piece.width) : 0));
    rect.setAttribute("height",String(height));
    rect.setAttribute("rx","1.5");
    rect.setAttribute("vector-effect","non-scaling-stroke");
    svg.append(rect);
    if (piece.marker!==null) {
      const mark = document.createElementNS(ns,"path");
      mark.setAttribute("d","M"+piece.marker+" "+(y+height/2-4)+" l3 4 -3 4 -3 -4Z");
      mark.setAttribute("class","pf-marker");
      svg.append(mark);
    }
  };
  bar(row.original,"original",7,6);
  bar(row.current,"current",17,18);
  bar(row.requested,"requested",39,9);
  bar(row.tasks,"tasks",53,5);
  const date = row.current?.end;
  return el("span",{cls:"pf-time-cell"},svg,
    date && quarterOf(date)===q && el("small",{text:date.slice(5).replace("-","/")}));
}

export function timeline(rows:OutlookRow[], periods:string[], execution:boolean, names:Map<string,string>, multiple:boolean,
  i18n:I18nInstance, item:PortfolioItem, initial:OutlookFilter, change:(value:OutlookFilter)=>void) {
  const {t} = i18n;
  const axis = timelineQuarters(periods,execution);
  const legend = el("div",{cls:"pf-time-legend"},
    el("span",{cls:"pf-key-original",text:t("wf.original")}),
    el("span",{cls:"pf-key-currentPlan",text:t("wf.currentPlan")}),
    rows.some(row=>matches(row,"delayed")) && el("span",{cls:"pf-key-delayed",text:t("outlook.delayed")}),
    rows.some(row=>row.requested) && el("span",{cls:"pf-key-pendingPlan",text:t("wf.pendingPlan")}),
    rows.some(row=>row.tasks) && el("span",{cls:"pf-key-tasks",text:t("wf.tasks")}));
  const filter = el("select",{cls:"prood-select",attrs:{"aria-label":t("outlook.filter"),"data-outlook-filter":true}},
    ...outlookFilters.map(key=>el("option",{val:key,selected:key===initial,
      text:t(`outlook.${key}`)+" ("+rows.filter(row=>matches(row,key)).length+")"})));
  const viewport = el("div",{cls:"pf-time-scroll",attrs:{tabindex:0,role:"region","aria-label":t("outlook.timeline")}});
  const callout = el("div",{cls:"pf-slips"});
  const root = el("div",{cls:"pf-time"},
    el("div",{cls:"pf-time-heading"},el("h3",{text:t("outlook.timeline")}),legend,filter),
    viewport,callout);
  const draw = (key:OutlookFilter)=>{
    const visible = rows.filter(row=>matches(row,key));
    const origins = new Map<OutlookRow,HTMLElement>();
    const slips = new Map<OutlookRow,HTMLElement>();
    const source = {rows:visible,names,origin:(row:OutlookRow,slip:boolean)=>
      (slip && slips.get(row)) || origins.get(row)};
    const open = (row:OutlookRow,origin:HTMLElement)=>item.open(entryKey(row),origin,source);
    const head = el("div",{cls:"pf-axis pf-time-head"},el("span",{text:t("outlook.item")}),
      ...axis.map(q=>el("span",{text:q.replace("-"," "),cls:periods.includes(q) ? "pf-selected-period" : ""})));
    viewport.replaceChildren(visible.length ? head : el("p",{text:t("outlook.noMatches")}));
    callout.replaceChildren();
    for (const row of visible) {
      const delta = variance(row), late = (delayDays(row) ?? 0)>0;
      const context = [multiple && names.get(row.portfolio),row.quarter].filter(Boolean).join(" · ");
      const meta = [context,t(`wf.${row.stage}`),
        row.outsideBudget && t("wf.foreignBudget")].filter(Boolean).join(" · ");
      const costs = row.stage==="approved" ?
        [timing(row,i18n),delta!==null ? amount(delta,i18n,true) : row.forecast===null ?
          t("outlook.missing") : t("pf.missingAmount")].filter(Boolean).join("　") :
        row.stage==="existing" ? "" : t("wf.candidateCost")+" "+amount(row.cost,i18n);
      const tracks = [
        row.stage==="approved" && t("wf.original")+" "+range(row.original,i18n),
        row.stage==="approved" && t("wf.currentPlan")+" "+range(row.current,i18n),
        row.requested && t("wf.pendingPlan")+" "+range(row.requested,i18n),
        row.tasks && t("wf.tasks")+" "+range(row.tasks,i18n),
        row.stage==="approved" && t("wf.amountKey")+" "+amount(row.cost,i18n)+" / "+amount(row.forecast,i18n),
      ].filter(Boolean).join(" · ");
      const dates = [row.original,row.current,row.requested,row.tasks];
      const outside = dates.some(d=>d && (d.start || d.end || ("milestoneOn" in d && d.milestoneOn)) &&
        !overlapsQuarters(d,axis[0]!,axis[axis.length-1]!));
      const badge = [row.requested && t("wf.pendingPlan"),row.tasks?.partial && t("wf.partial"),
        outside && t("wf.outside"),!dates.some(d=>d && (d.start || d.end || ("milestoneOn" in d && d.milestoneOn))) && t("wf.noDates")]
        .filter(Boolean).join(" · ");
      const origin = el("button",{cls:"pf-axis pf-time-row"+(late ? " is-late" : ""),
        attrs:{"data-outlook-row":row.stage,"data-outlook-entry":entryKey(row),title:tracks,"aria-haspopup":"dialog"}},
        el("span",{cls:"pf-time-label"},el("strong",{text:row.name}),el("small",{text:meta}),
          costs && el("span",{cls:late || (delta ?? 0)>0 ? "pf-over" : "",text:costs}),
          badge && el("small",{text:badge}),el("span",{cls:"pf-time-description",text:tracks})),
        ...axis.map(q=>cell(row,q)));
      origin.onclick = ()=>open(row,origin);
      origins.set(row,origin);
      viewport.append(origin);
      const before = row.original?.end, now = row.current?.end;
      if (before && now && quarterOf(now)>quarterOf(before)) {
        const link = el("button",{attrs:{"data-outlook-slip":entryKey(row),"aria-haspopup":"dialog"}},
          el("span",{text:row.name}), (multiple || execution || periods.length>1) && el("span",{text:context}),
          el("span",{text:before+" → "+now}),
          el("span",{text:timing(row,i18n)+"　→"}));
        slips.set(row,link);
        link.onclick = ()=>open(row,link);
        if (!callout.childElementCount) callout.append(el("strong",{text:t("outlook.spills")}));
        callout.append(link);
      }
    }
    item.update(source);
  };
  filter.onchange = ()=>{
    const key = filter.value as OutlookFilter;
    draw(key);
    change(key);
  };
  draw(initial);
  return root;
}
