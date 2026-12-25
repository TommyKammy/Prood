import type { OutlookRow } from "@prood/contracts";
import { aggregateInvestmentCosts } from "@prood/domain";
import type { OutlookFilter } from "./portfolio-route.js";

export function entryKey(row:OutlookRow) {
  return [row.portfolio,row.quarter ?? "existing",row.item ?? row.project].join("/");
}

export function delayDays(row:OutlookRow) {
  const start = row.original?.end, end = row.current?.end;
  return start && end ? (Date.parse(end)-Date.parse(start))/86400000 : null;
}

export function variance(row:OutlookRow) {
  return row.stage==="approved" && row.cost!==null && row.forecast!==null ? row.forecast-row.cost : null;
}

export function matches(row:OutlookRow,filter:OutlookFilter) {
  switch (filter) {
    case "variance": return !!variance(row);
    case "delayed": return (delayDays(row) ?? 0)>0;
    case "missing": return row.stage==="approved" && row.forecast===null;
    case "all": return true;
  }
}

export function outlookTotals(rows:OutlookRow[]) {
  const totals = aggregateInvestmentCosts(rows);
  const comparable = totals.groups.filter(g=>g.cost.value!==null && g.forecast.value!==null).length;
  const delta = comparable===totals.groups.length && totals.cost.total!==null && totals.forecast.total!==null ?
    totals.forecast.total - totals.cost.total : null;
  return {...totals,comparable,delta};
}

export function quarterOf(date:string) {
  return date.slice(0,4)+"-Q"+Math.ceil(Number(date.slice(5,7))/3);
}

// Add context around short funding selections without widening the API query or the budget.
export function timelineQuarters(periods:string[],execution:boolean) {
  if (execution || periods.length>=4 || !periods.length) return periods;
  const first = periods[0]!;
  const ordinal = Number(first.slice(0,4))*4+Number(first.at(-1))-1;
  const left = Math.max(1900*4,Math.min(ordinal-1,2200*4-4));
  return Array.from({length:4},(_,i)=>Math.floor((left+i)/4)+"-Q"+((left+i)%4+1));
}

type Dates = {start:string|null;end:string|null;milestoneOn?:string|null};
export function segment(dates:Dates|undefined,q:string) {
  if (!dates) return null;
  const year = Number(q.slice(0,4)), month = (Number(q.at(-1))-1)*3;
  const left = Date.UTC(year,month,1), right = Date.UTC(year,month+3,1);
  const start = dates.start ?? dates.end, end = dates.end ?? dates.start;
  const from = start ? Math.max(left,Date.parse(start)) : right;
  const to = end ? Math.min(right,Date.parse(end)+86400000) : left;
  const x = (date:number)=>100*(date-left)/(right-left);
  const marker = dates.milestoneOn && quarterOf(dates.milestoneOn)===q ? x(Date.parse(dates.milestoneOn)+43200000) : null;
  return to>from || marker!==null ? {left:x(from),width:Math.max(0,x(to)-x(from)),marker} : null;
}
