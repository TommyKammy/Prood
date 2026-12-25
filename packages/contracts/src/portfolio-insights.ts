import type { PortfolioId, ProjectId, UserId, ProjectHealthStatus } from "@prood/domain";
import type { CONTRACT_VERSION, InvestmentStage, ScheduleDates } from "./index.js";

export interface OutlookRow {
  revision?: number;
  adoptedName?: string;
  leadName?: string;
  forecastReason?: string;
  scheduleReason?: string;
  requestReason?: string;
  sharedKey?: string;
  outsideBudget?: boolean;
  portfolio: PortfolioId;
  quarter: string | null;
  stage: InvestmentStage | "draft" | "existing";
  name: string;
  project: ProjectId | null;
  item: string | null;
  cost: number | null;
  forecast: number | null;
  original?: ScheduleDates;
  current?: ScheduleDates;
  requested?: ScheduleDates;
  tasks?: { start:string|null; end:string|null; completed:number; count:number; partial:boolean };
}
export interface InvestmentSummary {
  contractVersion: typeof CONTRACT_VERSION;
  quarter: string;
  plan: null | {
    stage: InvestmentStage | "draft";
    revision: number;
    scenario: string | null;
    comparisons: number;
    delayed: number;
    latest: number;
    budget: number | null;
    cost: number | null;
    forecast: number | null;
    missingCost: number;
    missingForecast: number;
    projects: { id: ProjectId; cost: number | null; forecast: number | null }[];
  };
}
export interface PortfolioOutlook {
  contractVersion: typeof CONTRACT_VERSION;
  rows: OutlookRow[];
}
export interface Briefing {
  week:string;
  revision:number;
  author:UserId;
  at:string;
  readers:UserId[];
  notes:{changes:string; concerns:string; decisions:string};
  owner:UserId|null;
  due:string|null;
  sources:{project:ProjectId; name:string; health:ProjectHealthStatus|null; prior:ProjectHealthStatus|null;
    progress:string; concerns:string; next:string; date:string|null}[];
}
export interface BriefingPin {
  project:ProjectId;
  current:number;
  previous:number;
  name:string;
}
export interface BriefingResponse {
  own:{week:string; revision:number; state:"published"|"hidden"|"withdrawn"}[];
  available:{project:ProjectId;name:string;date:string|null}[];
  preview?:{report:Briefing; pins:BriefingPin[]};
  contractVersion: typeof CONTRACT_VERSION;
  week:string;
  reports:Briefing[];
}
