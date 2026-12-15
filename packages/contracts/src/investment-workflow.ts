import type { PortfolioId, ProjectId, UserId } from "@prood/domain";
import type { InvestmentSnapshot } from "./portfolios.js";
import type { CONTRACT_VERSION } from "./index.js";

export type InvestmentStage = "review" | "decision" | "returned" | "withdrawn" | "deferred" | "approved";
export type InvestmentAction = "submit" | "reassign" | "review" | "return" | "withdraw" | "defer" | "approve"
  | "goalSave" | "measure" | "correctMeasurement" | "requestChange" | "acceptChange" | "rejectChange" | "cancelChange"
  | "schedule" | "convert" | "log" | "correctLog" | "removeLog" | "rules";

export interface InvestmentActivity {
  action: InvestmentAction;
  revision: number;
  by: UserId;
  at: string;
  reason: string;
  reviewer: UserId;
  approver: UserId;
  correction?: { kind: "forecast"; item:string; before:number|null; after:number|null } |
    { kind: "log"; before:InvestmentLog; after:InvestmentLog|null };
  scenario?: string;
  item?: string;
}
export interface DeliveryPlan {
  item: string;
  start: string | null;
  end: string | null;
  milestone: string;
  milestoneOn: string | null;
  reached: boolean;
  dependsOn: string | null;
  forecast: number | null;
  goal: string;
  unit: string;
  target: number | null;
  actual: number | null;
}
export interface InvestmentLog {
  id: string;
  item: string;
  date: string;
  person: UserId;
  role: number | null;
  hours: number;
  cost: number | null;
}
export type ScheduleDates = Pick<DeliveryPlan,"start"|"end"|"milestone"|"milestoneOn"|"dependsOn">;
export interface ScheduleChange {
  reachedBefore?:boolean; reachedAfter?:boolean;
  item:string; before:ScheduleDates; after:ScheduleDates; by:UserId; at:string; reason:string;
  decision?: { action:"acceptChange"|"rejectChange"|"cancelChange"; by:UserId; at:string; reason:string };
}
export interface OutcomeMeasurement {
  correctionReason?:string;
  item:string; goal:string; unit:string; baseline:number|null; target:number|null; actual:number|null;
  direction:"increase"|"decrease"; owner:UserId|null; date:string; by:UserId; at:string;
}
export interface InvestmentFlow {
  changes?: ScheduleChange[];
  measurements?: OutcomeMeasurement[];
  goals?: Pick<OutcomeMeasurement,"item"|"baseline"|"direction"|"owner"|"at"|"by">[];
  portfolio: PortfolioId;
  quarter: string;
  version: number;
  revision: number;
  stage: InvestmentStage;
  applicant: UserId;
  reviewer: UserId;
  approver: UserId;
  adopted: string | null;
  history: InvestmentActivity[];
  links: { item: string; project: ProjectId }[];
  schedules: DeliveryPlan[];
  logs: InvestmentLog[];
  rules: { lateDays: number | null; milestoneDays: number | null };
}
export interface InvestmentProjectStats {
  completed?: number; tasks?: number;
  monthlyHours: number[];
  undatedHours: number;
  archived: boolean;
  canCreate: boolean;
  project: ProjectId;
  name: string;
  start: string | null;
  end: string | null;
  milestones: { name: string; date: string }[];
  estimateHours: number | null;
  actualHours: number | null;
  partial: boolean;
  reported: string | null;
}
export type InvestmentNotice = "requestChange" | "review" | "decision" | "returned" | "late" | "milestone";
export interface InvestmentQueueItem {
  portfolio: PortfolioId;
  name: string;
  quarter: string;
  revision: number;
  type: InvestmentNotice;
  project?: ProjectId;
  item?: string;
  itemId?: string;
}
export interface InvestmentRecoveryResponse {
  contractVersion: typeof CONTRACT_VERSION;
  pending: { quarter: string; version: number }[];
}
export interface InvestmentWorkflowResponse {
  /** A new owner can start another round without receiving the prior submission. */
  handoffVersion?: number;
  today?: string;
  contractVersion: typeof CONTRACT_VERSION;
  flow: InvestmentFlow | null;
  proposal: InvestmentSnapshot | null;
  previous?: InvestmentSnapshot;
  archived?: boolean;
  editable: boolean;
  latest: number;
  projects: InvestmentProjectStats[];
  notices: InvestmentQueueItem[];
}
export interface InvestmentQueueResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: InvestmentQueueItem[];
}
