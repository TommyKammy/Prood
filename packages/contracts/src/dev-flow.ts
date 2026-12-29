import type {
  CycleId,
  GithubLinkKind,
  GithubLinkState,
  GithubWebhookDeliveryId,
  GithubWebhookId,
  ProjectCycleStatus,
  ProjectId,
  SectionId,
  StatusId,
  TaskGithubLinkId,
  TaskPublicId,
  TriageDecision,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION, TaskDto } from "./index.js";

export interface ProjectCycleDto {
  id: CycleId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  number: number;
  name: string;
  description: string;
  startsOn: string;
  endsOn: string;
  status: ProjectCycleStatus;
  completedAt: string | null;
  version: number;
  totalTasks: number;
  completedTasks: number;
  incompleteTasks: number;
  completionPercent: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectCycleListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  cycles: ProjectCycleDto[];
}

export interface ProjectCycleResponse {
  contractVersion: typeof CONTRACT_VERSION;
  cycle: ProjectCycleDto;
}

export interface DeleteProjectCycleResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedCycleId: CycleId;
}

export interface CreateProjectCycleRequest {
  name: string;
  description?: string;
  startsOn: string;
  endsOn: string;
  status?: "upcoming" | "active";
}

export interface UpdateProjectCycleRequest {
  expectedVersion: number;
  name?: string;
  description?: string;
  startsOn?: string;
  endsOn?: string;
  status?: "upcoming" | "active";
}

export interface CompleteProjectCycleRequest {
  expectedVersion: number;
  carryOverCycleId?: CycleId | null;
}

export interface CompleteProjectCycleResponse {
  contractVersion: typeof CONTRACT_VERSION;
  cycle: ProjectCycleDto;
  carriedOverCount: number;
  carriedOverTaskIds: TaskPublicId[];
}

export interface TriageCountsDto {
  pending: number;
  snoozed: number;
  totalQueue: number;
}

/** Only for the authorized HTTP page. Do not include in shared tasks or MCP. */
export interface TriageHttpResponse extends TriageListResponse {
  sourceLinksByTask?: Record<string, import("@prood/domain").TaskSourceLink[]>;
}

export interface TriageListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  tasks: TaskDto[];
  nextCursor?: string | null;
  counts: TriageCountsDto;
}

export interface DecideTriageRequest {
  expectedVersion: number;
  decision: TriageDecision;
  statusId?: StatusId | null;
  sectionId?: SectionId | null;
  assigneeId?: UserId | null;
  cycleId?: CycleId | null;
  dueOn?: string | null;
  snoozedUntil?: string;
  duplicateOfTaskId?: TaskPublicId;
  markCompleted?: boolean;
}

export interface DecideTriageResponse {
  contractVersion: typeof CONTRACT_VERSION;
  task: TaskDto;
}

export interface SimilarTaskItemDto {
  task: TaskDto;
  score: number;
  matchedTerms: string[];
}

export interface SimilarTasksResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: SimilarTaskItemDto[];
}

export interface FindSimilarTasksRequest {
  title: string;
  description?: string;
  excludeTaskId?: TaskPublicId;
  limit?: number;
  scope?: "project" | "workspace";
}

export interface ProjectGithubWebhookDto {
  id: GithubWebhookId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  repositoryFullName: string;
  secretHint: string;
  enabled: boolean;
  prOpenedStatusId: StatusId | null;
  prMergedStatusId: StatusId | null;
  issueClosedStatusId: StatusId | null;
  triageNewIssues: boolean;
  webhookPath: string;
  version: number;
  createdBy: UserId | null;
  updatedBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProjectGithubWebhookRequest {
  expectedVersion?: number;
  repositoryFullName: string;
  enabled?: boolean;
  secret?: string;
  rotateSecret?: boolean;
  prOpenedStatusId?: StatusId | null;
  prMergedStatusId?: StatusId | null;
  issueClosedStatusId?: StatusId | null;
  triageNewIssues?: boolean;
}

export interface ProjectGithubWebhookResponse {
  contractVersion: typeof CONTRACT_VERSION;
  webhook: ProjectGithubWebhookDto | null;
  generatedSecret?: string;
}

export interface DeleteProjectGithubWebhookResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedWebhookId: GithubWebhookId;
}

export interface GithubWebhookDeliveryDto {
  id: GithubWebhookDeliveryId;
  webhookId: GithubWebhookId;
  projectId: ProjectId;
  deliveryId: string;
  eventName: string;
  action: string | null;
  repositoryFullName: string | null;
  outcome: "received" | "processed" | "ignored" | "failed";
  matchedTaskIds: TaskPublicId[];
  transitionedTaskIds: TaskPublicId[];
  createdTaskId: TaskPublicId | null;
  summary: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface GithubWebhookDeliveryListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  deliveries: GithubWebhookDeliveryDto[];
}

export interface TaskGithubLinkDto {
  id: TaskGithubLinkId;
  taskId: TaskPublicId;
  projectId: ProjectId;
  kind: GithubLinkKind;
  repositoryFullName: string;
  number: number;
  title: string;
  state: GithubLinkState;
  url: string | null;
  branchName: string | null;
  lastEventAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskGithubLinkListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  links: TaskGithubLinkDto[];
}

export interface GithubWebhookReceiveResponse {
  contractVersion: typeof CONTRACT_VERSION;
  ok: true;
  deliveryId: string;
  outcome: "processed" | "ignored";
  replayed: boolean;
  reason?: string;
  matchedTaskIds: TaskPublicId[];
  transitionedTaskIds: TaskPublicId[];
  createdTaskId: TaskPublicId | null;
}
