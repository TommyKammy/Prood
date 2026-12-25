import type {
  CustomFieldId,
  CustomFieldType,
  SectionId,
  PortfolioColor,
  PortfolioId,
  ProjectHealthStatus,
  ProjectId,
  ProjectVisibility,
  TaskDueBucket,
  TaskPublicId,
  UserId,
  WorkspaceCustomFieldId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface InvestmentSnapshot {
  revision: number;
  quarter: string;
  author: UserId;
  authorName: string;
  savedAt: string;
  plan: import("@prood/domain").InvestmentPlan;
  results: import("@prood/domain").InvestmentResults;
}

export interface InvestmentReview {
  revision: number;
  stage: import("./investment-workflow.js").InvestmentStage;
  // Details describe only the snapshot returned alongside this review.
  decision?: {
    by: string | null;
    at: string;
    reason: string;
    pendingWith?: string;
    adopted?: string;
    changedItems?: number;
  };
}

export interface InvestmentResponse {
  review?: InvestmentReview;
  contractVersion: typeof CONTRACT_VERSION;
  editable: boolean;
  latest: number;
  snapshot: InvestmentSnapshot | null;
}

export interface PortfolioDto {
  deletionProtected?: boolean;
  archivedAt?: string | null;
  id: PortfolioId;
  workspaceId: WorkspaceId;
  name: string;
  description: string;
  color: PortfolioColor;
  ownerUserId: UserId | null;
  ownerDisplayName: string | null;
  projectIds: ProjectId[];
  projectCount: number;
  version: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReportHighlight {
  taskId: TaskPublicId;
  section: "progress" | "concerns" | "next";
  title: string;
  date: string | null;
}

export interface WeeklyReport {
  highlights?: ReportHighlight[];
  health: ProjectHealthStatus;
  progress: string;
  concerns: string;
  next: string;
  date: string;
  author: UserId;
}

export interface RequestQuestion {
  when: string;
  label: string;
  kind: "text" | "date";
  required: boolean;
}

export interface RequestForm {
  questions?: RequestQuestion[];
  typeLabels?: string[];
  token: string;
  name: string;
  descriptionRequired: boolean;
  dueRequired: boolean;
}

export interface PlanningResponse {
  contractVersion: typeof CONTRACT_VERSION;
  published: WeeklyReport[];
  editor?: {
    draft: WeeklyReport | null;
    suggestions: ReportHighlight[];
    week: { start: string; end: string };
    routing?: { sectionId?: SectionId; fieldId?: CustomFieldId; stale?: boolean };
    reportRevision: number;
    profile?: PortfolioProfile;
    formRevision: number;
    form: RequestForm | null;
  };
}

export type PortfolioProfile = {
  leadId: UserId | null;
  priority: "high" | "normal" | "low" | null;
};

export interface PortfolioReviewTask {
  id: TaskPublicId;
  projectId: ProjectId;
  title: string;
  dueOn: string | null;
}

export type PortfolioMetric = "open" | "completed" | "overdue";

export interface PortfolioProjectRollupDto {
  profile?: PortfolioProfile;
  leadName?: string | null;
  projectVersion?: number;
  progressSum?: number;
  summary?: Pick<WeeklyReport, "progress" | "concerns" | "next">;
  reportHealth?: ProjectHealthStatus | null;
  previousHealth?: ProjectHealthStatus | null;
  milestone?: PortfolioReviewTask;

  reportDate?: string | null;
  reportStale?: boolean;
  projectId: ProjectId;
  name: string;
  visibility: ProjectVisibility;
  color: string | null;
  icon: string | null;
  projectStatus: ProjectHealthStatus | null;
  archivedAt: string | null;
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  overdueTasks: number;
  avgProgress: number;
  completionPct: number;
  dueBucketCounts: Record<TaskDueBucket, number>;
}

export interface PortfolioSummaryTotalsDto {
  projectCount: number;
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  overdueTasks: number;
  avgProgress: number;
  completionPct: number;
  statusBreakdown: Record<ProjectHealthStatus | "unset", number>;
}

export interface PortfolioCustomFieldProjectBreakdownDto {
  projectId: ProjectId;
  projectName: string;
  fieldId: CustomFieldId;
  populatedCount: number;
  emptyCount: number;
  totalCount: number;
  sum?: number;
  avg?: number | null;
}

export interface PortfolioCustomFieldRollupDto {
  rollupKey: string;
  libraryFieldId: WorkspaceCustomFieldId | null;
  scope: "library" | "project";
  name: string;
  fieldType: CustomFieldType;
  unit: string | null;
  populatedCount: number;
  emptyCount: number;
  totalCount: number;
  numeric?: {
    sum: number;
    avg: number | null;
    min: number | null;
    max: number | null;
  };
  buckets?: Array<{ key: string; label: string; count: number }>;
  projects: PortfolioCustomFieldProjectBreakdownDto[];
}

export interface PortfolioRollupResponse {
  detail?: PortfolioReviewTask[];
  contractVersion: typeof CONTRACT_VERSION;
  portfolio: PortfolioDto;
  asOfDate: string;
  includeSubtasks: boolean;
  totals: PortfolioSummaryTotalsDto;
  projects: PortfolioProjectRollupDto[];
  customFieldRollups?: PortfolioCustomFieldRollupDto[];
}

export interface UserCapacityDto {
  workspaceId: WorkspaceId;
  userId: UserId;
  displayName: string;
  email: string;
  role: WorkspaceRole;
  weeklyCapacityTasks: number;
  weeklyCapacityHours: number;
  defaultTaskHours: number;
  version: number;
  isCustom: boolean;
  updatedAt: string | null;
}

export interface MemberWorkloadProjectSliceDto {
  projectId: ProjectId;
  projectName: string;
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  overdueTasks: number;
}

export interface MemberWorkloadDto {
  userId: UserId;
  displayName: string;
  role: WorkspaceRole;
  weeklyCapacityTasks: number;
  weeklyCapacityHours: number;
  defaultTaskHours: number;
  capacityVersion: number;
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  overdueTasks: number;
  dueTodayTasks: number;
  dueNext7DaysTasks: number;
  defaultEstimateCount?: number;
  estimatedHours: number;
  utilizationPct: number;
  overloaded: boolean;
  byProject: MemberWorkloadProjectSliceDto[];
}

export type WorkloadPeriod = "all" | "this_week" | "next_week" | "none";

export interface WorkloadTaskDto {
  startOn?: string | null;
  actualHours?: number | null;
  estimateHours?: number | null;
  allocatedHours?: number;
  version?: number;
  assigneeId?: UserId | null;
  id: TaskPublicId;
  title: string;
  projectId: ProjectId;
  dueOn: string | null;
}

export interface WorkspaceWorkloadResponse {
  allocation?: "deadline" | "workdays";
  period: WorkloadPeriod;
  previousOpenTasks?: number;
  groupDetail?: { group: "unassigned" | "previous"; tasks: WorkloadTaskDto[] };
  /** Only supplied for a requested member. Aggregate permission alone does not grant task listing. */
  detail?: { userId: UserId; tasks: WorkloadTaskDto[] };
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  portfolioId: PortfolioId | null;
  asOfDate: string;
  includeSubtasks: boolean;
  projectCount: number;
  totalOpenTasks: number;
  totalCompletedTasks: number;
  unassignedOpenTasks: number;
  unassignedTotalTasks: number;
  overloadedMemberCount: number;
  members: MemberWorkloadDto[];
}

export interface CreatePortfolioRequest {
  name: string;
  description?: string;
  color?: PortfolioColor;
  ownerUserId?: UserId | null;
  projectIds?: ProjectId[];
}

export interface UpdatePortfolioRequest {
  archived?: boolean;
  expectedVersion: number;
  name?: string;
  description?: string;
  color?: PortfolioColor;
  ownerUserId?: UserId | null;
}

export interface SetPortfolioProjectsRequest {
  expectedVersion: number;
  projectIds: ProjectId[];
}

export interface UpsertUserCapacityRequest {
  expectedVersion?: number;
  weeklyCapacityTasks: number;
  weeklyCapacityHours: number;
  defaultTaskHours?: number;
}

export interface PortfolioResponse {
  contractVersion: typeof CONTRACT_VERSION;
  portfolio: PortfolioDto;
}

export interface PortfolioListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  portfolios: PortfolioDto[];
  archived?: PortfolioDto[];
}

export interface DeletePortfolioResponse {
  contractVersion: typeof CONTRACT_VERSION;
  portfolioId: PortfolioId;
  deleted: true;
}

export interface UserCapacityResponse {
  contractVersion: typeof CONTRACT_VERSION;
  capacity: UserCapacityDto;
}

export interface UserCapacityListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  capacities: UserCapacityDto[];
}
