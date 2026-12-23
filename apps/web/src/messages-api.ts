import type {
  ConvertProjectMessageToTaskRequest,
  ConvertProjectMessageToTaskResponse,
  CreateProjectMessageReplyRequest,
  CreateProjectMessageRequest,
  DeleteProjectMessageReplyResponse,
  DeleteProjectMessageResponse,
  ListProjectMessagesResponse,
  PinProjectMessageRequest,
  ProjectMessageDetailResponse,
  ProjectMessageReactionMutationResponse,
  ProjectMessageReplyResponse,
  ProjectMessageResponse,
  UpdateProjectMessageReplyRequest,
  UpdateProjectMessageRequest,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectMessageId,
  ProjectMessageReplyId,
  ReactionEmoji,
} from "@prood/domain";
import { apiRequest, type ApiCallResult } from "./api.js";

export function listProjectMessages(
  projectId: ProjectId,
  params: {
    pinnedOnly?: boolean;
    q?: string;
    limit?: number;
    cursor?: string | null;
  } = {},
): Promise<ApiCallResult<ListProjectMessagesResponse>> {
  const qs = new URLSearchParams();
  if (params.pinnedOnly) qs.set("pinnedOnly", "true");
  if (params.q && params.q.trim()) qs.set("q", params.q.trim());
  if (params.limit !== undefined) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  const query = qs.toString();
  return apiRequest<ListProjectMessagesResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages${query ? `?${query}` : ""}`,
  );
}

export function getProjectMessageDetail(
  projectId: ProjectId,
  messageId: ProjectMessageId,
): Promise<ApiCallResult<ProjectMessageDetailResponse>> {
  return apiRequest<ProjectMessageDetailResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}`,
  );
}

export function createProjectMessage(
  projectId: ProjectId,
  input: CreateProjectMessageRequest,
): Promise<ApiCallResult<ProjectMessageResponse>> {
  return apiRequest<ProjectMessageResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages`,
    "POST",
    input,
  );
}

export function updateProjectMessage(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  input: UpdateProjectMessageRequest,
): Promise<ApiCallResult<ProjectMessageResponse>> {
  return apiRequest<ProjectMessageResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}`,
    "PATCH",
    input,
  );
}

export function pinProjectMessage(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  input: PinProjectMessageRequest,
): Promise<ApiCallResult<ProjectMessageResponse>> {
  return apiRequest<ProjectMessageResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/pin`,
    "POST",
    input,
  );
}

export function deleteProjectMessage(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  expectedVersion: number,
): Promise<ApiCallResult<DeleteProjectMessageResponse>> {
  return apiRequest<DeleteProjectMessageResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}?expectedVersion=${encodeURIComponent(String(expectedVersion))}`,
    "DELETE",
  );
}

export function convertProjectMessageToTask(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  input: ConvertProjectMessageToTaskRequest = {},
): Promise<ApiCallResult<ConvertProjectMessageToTaskResponse>> {
  return apiRequest<ConvertProjectMessageToTaskResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/convert-to-task`,
    "POST",
    input,
  );
}

export function createProjectMessageReply(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  input: CreateProjectMessageReplyRequest,
): Promise<ApiCallResult<ProjectMessageReplyResponse>> {
  return apiRequest<ProjectMessageReplyResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/replies`,
    "POST",
    input,
  );
}

export function updateProjectMessageReply(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  replyId: ProjectMessageReplyId,
  input: UpdateProjectMessageReplyRequest,
): Promise<ApiCallResult<ProjectMessageReplyResponse>> {
  return apiRequest<ProjectMessageReplyResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/replies/${encodeURIComponent(replyId)}`,
    "PATCH",
    input,
  );
}

export function deleteProjectMessageReply(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  replyId: ProjectMessageReplyId,
  expectedVersion: number,
): Promise<ApiCallResult<DeleteProjectMessageReplyResponse>> {
  return apiRequest<DeleteProjectMessageReplyResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/replies/${encodeURIComponent(replyId)}?expectedVersion=${encodeURIComponent(String(expectedVersion))}`,
    "DELETE",
  );
}

export function addProjectMessageReaction(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  emoji: ReactionEmoji,
): Promise<ApiCallResult<ProjectMessageReactionMutationResponse>> {
  return apiRequest<ProjectMessageReactionMutationResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/reactions`,
    "POST",
    { emoji },
  );
}

export function removeProjectMessageReaction(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  emoji: ReactionEmoji,
): Promise<ApiCallResult<ProjectMessageReactionMutationResponse>> {
  return apiRequest<ProjectMessageReactionMutationResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
    "DELETE",
  );
}

export function addProjectMessageReplyReaction(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  replyId: ProjectMessageReplyId,
  emoji: ReactionEmoji,
): Promise<ApiCallResult<ProjectMessageReactionMutationResponse>> {
  return apiRequest<ProjectMessageReactionMutationResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/replies/${encodeURIComponent(replyId)}/reactions`,
    "POST",
    { emoji },
  );
}

export function removeProjectMessageReplyReaction(
  projectId: ProjectId,
  messageId: ProjectMessageId,
  replyId: ProjectMessageReplyId,
  emoji: ReactionEmoji,
): Promise<ApiCallResult<ProjectMessageReactionMutationResponse>> {
  return apiRequest<ProjectMessageReactionMutationResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/replies/${encodeURIComponent(replyId)}/reactions/${encodeURIComponent(emoji)}`,
    "DELETE",
  );
}
