import type {
  ProjectId,
  TaskDependencyId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export type TaskDependencyType = "blocks" | "blocked_by";

export interface TaskDependencyDto {
  id: TaskDependencyId;
  workspaceId: WorkspaceId;
  blockerTaskId: TaskPublicId;
  blockedTaskId: TaskPublicId;
  blockerTitle?: string;
  blockerCompleted?: boolean;
  blockedCompleted?: boolean;
  blockerIssueKey?: string | null;
  blockedTitle?: string;
  blockedIssueKey?: string | null;
  createdBy: UserId | null;
  createdAt: string;
}

export interface CreateTaskDependencyRequest {
  targetTaskId: TaskPublicId;
  type: TaskDependencyType;
  expectedVersion?: number;
}

export interface TaskDependencyResponse {
  contractVersion: typeof CONTRACT_VERSION;
  dependency: TaskDependencyDto;
  idempotentReplay?: boolean;
}

export interface TaskDependenciesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  blockers: TaskDependencyDto[];
  blocking: TaskDependencyDto[];
}

export interface ProjectDependenciesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  dependencies: TaskDependencyDto[];
}

export interface DeleteTaskDependencyResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedDependencyId: TaskDependencyId;
  idempotentReplay?: boolean;
}
