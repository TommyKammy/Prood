import type {
  ProjectId,
  ProjectMessageId,
  ProjectMessageReplyId,
  ReactionEmoji,
  SectionId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { TaskReactionSummaryDto } from "./collaboration.js";
import type { CONTRACT_VERSION, TaskDto } from "./index.js";

export interface ProjectMessageAuthorDto {
  id: UserId;
  displayName: string;
  email?: string;
}

export interface ProjectMessageConvertedTaskDto {
  id: TaskPublicId;
  issueKey: string | null;
  title: string;
  deleted: boolean;
}

export interface ProjectMessageReplyDto {
  id: ProjectMessageReplyId;
  messageId: ProjectMessageId;
  projectId: ProjectId;
  workspaceId: WorkspaceId;
  author: ProjectMessageAuthorDto;
  body: string;
  convertedTask: ProjectMessageConvertedTaskDto | null;
  reactions: TaskReactionSummaryDto[];
  version: number;
  canEdit: boolean;
  canDelete: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMessageDto {
  id: ProjectMessageId;
  projectId: ProjectId;
  workspaceId: WorkspaceId;
  author: ProjectMessageAuthorDto;
  title: string;
  body: string;
  pinnedAt: string | null;
  pinnedBy: ProjectMessageAuthorDto | null;
  convertedTask: ProjectMessageConvertedTaskDto | null;
  replyCount: number;
  lastReplyAt: string | null;
  reactions: TaskReactionSummaryDto[];
  version: number;
  canEdit: boolean;
  canDelete: boolean;
  canPin: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMessageDetailDto {
  message: ProjectMessageDto;
  replies: ProjectMessageReplyDto[];
}

export interface ListProjectMessagesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: ProjectMessageDto[];
  nextCursor: string | null;
}

export interface ProjectMessageResponse {
  contractVersion: typeof CONTRACT_VERSION;
  message: ProjectMessageDto;
}

export interface ProjectMessageDetailResponse {
  contractVersion: typeof CONTRACT_VERSION;
  message: ProjectMessageDto;
  replies: ProjectMessageReplyDto[];
}

export interface CreateProjectMessageRequest {
  title: string;
  body: string;
}

export interface UpdateProjectMessageRequest {
  expectedVersion: number;
  title?: string;
  body?: string;
}

export interface PinProjectMessageRequest {
  expectedVersion: number;
  pinned: boolean;
}

export interface DeleteProjectMessageRequest {
  expectedVersion: number;
}

export interface DeleteProjectMessageResponse {
  contractVersion: typeof CONTRACT_VERSION;
  messageId: ProjectMessageId;
  deletedAt: string;
}

export interface CreateProjectMessageReplyRequest {
  body: string;
}

export interface UpdateProjectMessageReplyRequest {
  expectedVersion: number;
  body: string;
}

export interface ProjectMessageReplyResponse {
  contractVersion: typeof CONTRACT_VERSION;
  reply: ProjectMessageReplyDto;
}

export interface DeleteProjectMessageReplyRequest {
  expectedVersion: number;
}

export interface DeleteProjectMessageReplyResponse {
  contractVersion: typeof CONTRACT_VERSION;
  messageId: ProjectMessageId;
  replyId: ProjectMessageReplyId;
  deletedAt: string;
}

export interface ProjectMessageReactionMutationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  messageId: ProjectMessageId;
  replyId?: ProjectMessageReplyId;
  emoji: ReactionEmoji;
  reacted: boolean;
  reactions: TaskReactionSummaryDto[];
}

export interface ConvertProjectMessageToTaskRequest {
  expectedVersion?: number;
  replyId?: ProjectMessageReplyId;
  title?: string;
  sectionId?: SectionId | null;
  assigneeId?: UserId | null;
  dueOn?: string | null;
  idempotencyKey?: string;
}

export interface ConvertProjectMessageToTaskResponse {
  contractVersion: typeof CONTRACT_VERSION;
  task: TaskDto;
  message?: ProjectMessageDto;
  reply?: ProjectMessageReplyDto;
}
