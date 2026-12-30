import type {
  AiExecutionId,
  AiExecutionOutcome,
  AiModelsConfig,
  AiProposalId,
  AiProposalStatus,
  AiProviderKind,
  AiPurpose,
  NoteId,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface WorkspaceAiUsageSummaryDto {
  readonly periodStartIso: string;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly executionCount: number;
}

export interface WorkspaceAiSettingsDto {
  readonly workspaceId: WorkspaceId;
  readonly enabled: boolean;
  readonly providerKind: AiProviderKind;
  readonly baseUrl: string | null;
  readonly hasApiKey: boolean;
  readonly apiKeyLast4: string | null;
  readonly blockedProviders?: import("@prood/domain").CloudProvider[];
  readonly cloud?: {
    catalogs?: Partial<Record<import("@prood/domain").CloudProvider, import("@prood/domain").CloudCatalog>>;
    last4: Partial<Record<import("@prood/domain").CloudProvider, string>>;
    routes: import("@prood/domain").CloudRoutes;
  };
  readonly models: AiModelsConfig;
  readonly monthlyBudgetMicros: number | null;
  readonly monthlyTokenLimit: number | null;
  readonly timeoutMs: number;
  readonly updatedBy: UserId | null;
  readonly updatedAt: string | null;
}

export interface WorkspaceAiPublicAvailabilityDto {
  readonly workspaceId: WorkspaceId;
  readonly enabled: boolean;
  readonly configuredPurposes: readonly AiPurpose[];
}

export interface WorkspaceAiSettingsResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly isAdminView: boolean;
  readonly settings?: WorkspaceAiSettingsDto;
  readonly usage?: WorkspaceAiUsageSummaryDto;
  readonly availability: WorkspaceAiPublicAvailabilityDto;
}

export interface UpdateWorkspaceAiSettingsRequest {
  readonly enabled?: boolean;
  readonly providerKind?: AiProviderKind;
  readonly baseUrl?: string | null;
  readonly apiKey?: string | null;
  readonly clearApiKey?: boolean;
  readonly selectCloudModel?: { provider: import("@prood/domain").CloudProvider; model:string };
  readonly refreshProvider?: import("@prood/domain").CloudProvider;
  readonly cloudKeys?: Partial<Record<import("@prood/domain").CloudProvider, string | null>>;
  readonly cloudRoutes?: import("@prood/domain").CloudRoutes;
  readonly models?: Partial<Record<AiPurpose, string | null>>;
  readonly monthlyBudgetMicros?: number | null;
  readonly monthlyTokenLimit?: number | null;
  readonly timeoutMs?: number;
  readonly expectedUpdatedAt?: string | null;
}

export interface AiProposalDto {
  readonly id: AiProposalId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly sourceType: "task" | "note" | "project" | "workspace";
  readonly sourceId: string;
  readonly title: string;
  readonly content: Record<string, unknown>;
  readonly status: AiProposalStatus;
  readonly savedNoteId: NoteId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AiExecutionLogDto {
  readonly id: AiExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly model: string;
  readonly targetType: "task" | "note" | "project" | "workspace";
  readonly targetId: string;
  readonly outcome: AiExecutionOutcome;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly resultNoteId: NoteId | null;
  readonly resultProposalId: AiProposalId | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
}

export interface AiTaskSummaryRequest {
  readonly taskId: TaskPublicId;
  readonly saveAsNewNote?: boolean;
  readonly instructions?: string;
}

export interface AiNoteDraftRequest {
  readonly projectId?: ProjectId | null;
  readonly title?: string;
  readonly prompt: string;
  readonly sourceTaskIds?: readonly TaskPublicId[];
  readonly sourceNoteIds?: readonly NoteId[];
  readonly saveAsNewNote?: boolean;
}

export interface AiSearchAssistRequest {
  readonly query: string;
  readonly projectId?: ProjectId | null;
}

export interface AiAutomationRuleDraftRequest {
  readonly projectId: ProjectId;
  readonly prompt: string;
}

export interface AiGenerationResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly execution: AiExecutionLogDto;
  readonly proposal: AiProposalDto;
  readonly createdNote?: {
    readonly id: NoteId;
    readonly title: string;
    readonly projectId: ProjectId | null;
  };
}

export interface AiProposalListResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly proposals: AiProposalDto[];
}

export interface AiExecutionLogListResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly executions: AiExecutionLogDto[];
}
