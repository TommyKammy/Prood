import type {
  AiAutomationRuleDraftRequest,
  AiExecutionLogListResponse,
  AiGenerationResponse,
  AiNoteDraftRequest,
  AiProposalListResponse,
  AiSearchAssistRequest,
  AiTaskSummaryRequest,
  UpdateWorkspaceAiSettingsRequest,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import type { AiPurpose, WorkspaceId } from "@prood/domain";
import { apiRequest, type ApiCallResult } from "./api.js";

/** Returns true only when workspace AI is enabled and the given purpose is configured. */
export function isAiPurposeEnabled(
  availability: WorkspaceAiPublicAvailabilityDto | null | undefined,
  purpose: AiPurpose,
): boolean {
  return Boolean(
    availability?.enabled && availability.configuredPurposes.includes(purpose),
  );
}

export function getWorkspaceAiSettings(
  workspaceId: WorkspaceId,
): Promise<ApiCallResult<WorkspaceAiSettingsResponse>> {
  return apiRequest<WorkspaceAiSettingsResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/settings`,
  );
}

export function updateWorkspaceAiSettings(
  workspaceId: WorkspaceId,
  body: UpdateWorkspaceAiSettingsRequest,
): Promise<ApiCallResult<WorkspaceAiSettingsResponse>> {
  return apiRequest<WorkspaceAiSettingsResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/settings`,
    "PATCH",
    body,
  );
}

export function generateAiTaskSummary(
  workspaceId: WorkspaceId,
  body: AiTaskSummaryRequest,
): Promise<ApiCallResult<AiGenerationResponse>> {
  return apiRequest<AiGenerationResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/task-summary`,
    "POST",
    body,
  );
}

export function generateAiNoteDraft(
  workspaceId: WorkspaceId,
  body: AiNoteDraftRequest,
): Promise<ApiCallResult<AiGenerationResponse>> {
  return apiRequest<AiGenerationResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/note-draft`,
    "POST",
    body,
  );
}

export function generateAiSearchAssist(
  workspaceId: WorkspaceId,
  body: AiSearchAssistRequest,
): Promise<ApiCallResult<AiGenerationResponse>> {
  return apiRequest<AiGenerationResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/search-assist`,
    "POST",
    body,
  );
}

export function generateAiAutomationRuleDraft(
  workspaceId: WorkspaceId,
  body: AiAutomationRuleDraftRequest,
): Promise<ApiCallResult<AiGenerationResponse>> {
  return apiRequest<AiGenerationResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/automation-rule-draft`,
    "POST",
    body,
  );
}

export function listAiProposals(
  workspaceId: WorkspaceId,
  limit = 20,
): Promise<ApiCallResult<AiProposalListResponse>> {
  return apiRequest<AiProposalListResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/proposals?limit=${encodeURIComponent(String(limit))}`,
  );
}

export function listAiExecutions(
  workspaceId: WorkspaceId,
  limit = 20,
): Promise<ApiCallResult<AiExecutionLogListResponse>> {
  return apiRequest<AiExecutionLogListResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/executions?limit=${encodeURIComponent(String(limit))}`,
  );
}

export function testCloudConnection(workspaceId: WorkspaceId, provider: import("@prood/domain").CloudProvider, expectedUpdatedAt:string) {
  return apiRequest<{summary:string}>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/ai/connection-test`,
    "POST", {provider,expectedUpdatedAt},
  );
}
