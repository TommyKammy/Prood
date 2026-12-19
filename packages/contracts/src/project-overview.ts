import type {
  NoteId,
  PortfolioColor,
  PortfolioId,
  ProjectHealthStatus,
  ProjectId,
  ProjectOverviewRiskReason,
  TaskPublicId,
  UserId,
} from "@prood/domain";
import type { CONTRACT_VERSION, ReportHighlight } from "./index.js";

export type { ProjectOverviewRiskReason } from "@prood/domain";

export interface ProjectOverviewGoalDto {
  id: string;
  title: string;
  detail: string;
  achieved: boolean;
}

export interface ProjectOverviewCriterionDto {
  id: string;
  text: string;
  target: string;
  met: boolean;
}

export interface ProjectOverviewResourceDto {
  id: string;
  kind: "link" | "note";
  title: string;
  url?: string;
  noteId?: NoteId;
  noteProjectId?: ProjectId | null;
  noteUpdatedAt?: string;
  description: string;
}

export interface ProjectOverviewResourceInput {
  id: string;
  kind: "link" | "note";
  title: string;
  url?: string;
  noteId?: NoteId;
  description: string;
}

export interface ProjectOverviewDatesDto {
  explicitStartDate: string | null;
  explicitDueDate: string | null;
  inferredStartDate: string | null;
  inferredDueDate: string | null;
}

export interface ProjectOverviewStatusSummaryDto {
  projectStatus: ProjectHealthStatus | null;
  latestReportHealth: ProjectHealthStatus | null;
  latestReportWeek: string | null;
  latestReportPublishedAt: string | null;
}

export interface ProjectOverviewMetricsDto {
  basis: "visible_project_tasks_including_subtasks";
  totalTasks: number;
  completedTasks: number;
  openTasks: number;
  overdueTasks: number;
  completionRate: number;
  nativeTaskCount: number;
  placementCount: number;
  subtaskCount: number;
  asOfDate: string;
}

export interface ProjectOverviewMilestoneDto {
  id: TaskPublicId;
  title: string;
  dueOn: string | null;
  startOn: string | null;
  completed: boolean;
  overdue: boolean;
  assigneeId: UserId | null;
  assigneeDisplayName: string | null;
}

export interface ProjectOverviewStatusUpdateDto {
  id: string;
  week: string;
  health: ProjectHealthStatus;
  summary: string;
  concerns: string;
  next: string;
  publishedAt: string;
  authorName: string;
  highlights: ReportHighlight[];
}

export interface ProjectOverviewRecentNoteDto {
  id: NoteId;
  projectId: ProjectId | null;
  title: string;
  updatedAt: string;
}

export interface ProjectOverviewInvestmentSummaryDto {
  quarter: string;
  stage: string;
  approvedRevision: number | null;
  latestRevision: number;
  approvedCost: number | null;
  currentCost: number | null;
  approvedDays: number | null;
  approvedDaysIncomplete?: boolean;
  currentDays: number | null;
  currentDaysIncomplete?: boolean;
  approvedScenarioName: string | null;
  currentScenarioName: string | null;
  budget: number | null;
}

export interface ProjectOverviewPortfolioDto {
  id: PortfolioId;
  name: string;
  color: PortfolioColor;
  archivedAt: string | null;
  ownerDisplayName: string | null;
  investments: ProjectOverviewInvestmentSummaryDto[];
}

export interface ProjectOverviewRiskDto {
  key: string;
  kind: "task" | "report_concern";
  taskId?: TaskPublicId;
  title: string;
  detail: string;
  dueOn?: string | null;
  reasons: ProjectOverviewRiskReason[];
  blockerCount?: number;
  blockerTitles?: string[];
  hasRestrictedBlocker?: boolean;
  reportWeek?: string;
}

export interface ProjectOverviewDto {
  projectId: ProjectId;
  revision: number;
  updatedAt: string | null;
  canManage: boolean;
  archived: boolean;
  description: string;
  projectVersion: number;
  dates: ProjectOverviewDatesDto;
  statusSummary: ProjectOverviewStatusSummaryDto;
  goals: ProjectOverviewGoalDto[];
  successCriteria: ProjectOverviewCriterionDto[];
  metrics: ProjectOverviewMetricsDto;
  milestones: ProjectOverviewMilestoneDto[];
  statusUpdates: ProjectOverviewStatusUpdateDto[];
  hasStatusDraft: boolean;
  reportRevision: number;
  resources: ProjectOverviewResourceDto[];
  recentNotes: ProjectOverviewRecentNoteDto[];
  portfolios: ProjectOverviewPortfolioDto[];
  risks: ProjectOverviewRiskDto[];
}

export interface ProjectOverviewResponse {
  contractVersion: typeof CONTRACT_VERSION;
  overview: ProjectOverviewDto;
}

export interface UpdateProjectOverviewRequest {
  expectedRevision: number;
  startDate: string | null;
  dueDate: string | null;
  goals: ProjectOverviewGoalDto[];
  successCriteria: ProjectOverviewCriterionDto[];
  resources: ProjectOverviewResourceInput[];
}
