import { isValidEntityId, quarterRange } from "@prood/domain";

export const sections = ["compare", "ledger", "resources", "settings", "workflow"] as const;
export type PlanRoute = {
  view: "investment"; quarter: string; section: typeof sections[number]; version?: number;
};
export type OutlookRoute = {
  view: "outlook"; from: string; to: string; mode: "investment" | "execution"; ids: string[]; split: boolean;
};
export type PortfolioPage = PlanRoute | OutlookRoute;
export type PortfolioSurface<T extends PortfolioPage> = {
  host: HTMLElement;
  route: T;
  signal: AbortSignal;
  update: (route:T) => void;
  close: () => void;
  canLeave?: () => boolean;
};

export function currentQuarter(offset=0) {
  const d = new Date();
  d.setMonth(d.getMonth()+3*offset,1);
  return d.getFullYear()+"-Q"+(Math.floor(d.getMonth()/3)+1);
}

export function planRoute(quarter=currentQuarter(),section:PlanRoute["section"]="compare"):PlanRoute {
  return {view:"investment",quarter,section};
}

export function outlookRoute(id:string, quarter?:string):OutlookRoute {
  return {view:"outlook",from:quarter ?? currentQuarter(-1),to:quarter ?? currentQuarter(2),mode:"investment",ids:[id],split:false};
}

export function readPortfolioPage(params:URLSearchParams):PortfolioPage | undefined {
  const view = params.get("pfView");
  const id = params.get("portfolio") ?? "";
  if (!isValidEntityId("ptf",id)) return;
  if (view==="investment") {
    const q = params.get("pfQuarter") ?? currentQuarter();
    const section = sections.find(key=>key===params.get("pfSection"));
    const version = params.get("pfVersion") ?? "";
    if (!quarterRange(q,q).length || (version && !/^[1-9]\d{0,8}$/.test(version))) return;
    return {...planRoute(q,section),...(version ? {version:Number(version)} : {})};
  }
  if (view==="outlook") {
    const from = params.get("pfFrom") ?? currentQuarter(), to = params.get("pfTo") ?? from;
    const mode = params.get("pfMode")==="execution" ? "execution" : "investment";
    const ids = (params.get("pfIds") ?? id).split(",");
    if (!quarterRange(from,to).length || ids.length>12 || new Set(ids).size!==ids.length ||
      ids.some(value=>!isValidEntityId("ptf",value))) return;
    return {view,from,to,ids,mode,split:params.get("pfSplit")==="1"};
  }
}

export function writePortfolioPage(params:URLSearchParams,page?:PortfolioPage) {
  for (const key of ["pfView","pfQuarter","pfSection","pfVersion","pfFrom","pfTo","pfMode","pfIds","pfSplit"]) {
    params.delete(key);
  }
  for (const [key,value] of Object.entries(pageParams(page))) params.set(key,value);
}

function pageParams(page?:PortfolioPage):Record<string,string> {
  if (!page) return {};
  if (page.view==="investment") return {pfView:page.view,pfQuarter:page.quarter,pfSection:page.section,
    ...(page.version ? {pfVersion:String(page.version)} : {})};
  return {pfView:page.view,pfFrom:page.from,pfTo:page.to,pfMode:page.mode,pfIds:page.ids.join(","),
    ...(page.split ? {pfSplit:"1"} : {})};
}
