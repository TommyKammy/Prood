import type { z } from "zod";
import type {
  AuditBackpressureGuard,
  AuthorizationEvaluatorPort,
  Clock,
  IdGenerator,
  McpTokenVerifier,
  McpVerifiedToken,
  RealtimeHub,
  TelemetryPort,
  UnitOfWork,
  WorkflowApprovalUseCases,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type CreateNoteRequest,
  type DeleteNoteRequest,
  type DeleteNoteResponse,
  type ListAttachmentsResponse,
  type ListNoteRevisionsResponse,
  type ListNotesResponse,
  type McpToolErrorPayload,
  type NoteResponse,
  type RestoreNoteRevisionRequest,
  type UpdateNoteRequest,
} from "@prood/contracts";

export type McpPortResult<T> =
  | { ok: true; status?: number; data: T }
  | {
      ok: false;
      status: number;
      code: ApiErrorCode;
      messageKey: string;
      currentVersion?: number;
      details?: Record<string, unknown>;
    };

export interface KnowledgeMcpPort {
  withTransaction(uow: UnitOfWork, realtimeHub: RealtimeHub, auditBackpressure?: AuditBackpressureGuard): Omit<KnowledgeMcpPort, "withTransaction">;
  listNotes(
    actor: import("@prood/domain").AuditActorContext,
    workspaceId: string,
    options?: { projectId?: string | null; limit?: number },
  ): Promise<McpPortResult<ListNotesResponse>>;
  getNote(
    actor: import("@prood/domain").AuditActorContext,
    noteId: string,
  ): Promise<McpPortResult<NoteResponse>>;
  createNote(
    actor: import("@prood/domain").AuditActorContext,
    workspaceId: string,
    input: CreateNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
  updateNote(
    actor: import("@prood/domain").AuditActorContext,
    noteId: string,
    input: UpdateNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
  deleteNote(
    actor: import("@prood/domain").AuditActorContext,
    noteId: string,
    input?: DeleteNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<DeleteNoteResponse>>;
  listRevisions(
    actor: import("@prood/domain").AuditActorContext,
    noteId: string,
    limit?: number,
  ): Promise<McpPortResult<ListNoteRevisionsResponse>>;
  restoreRevision(
    actor: import("@prood/domain").AuditActorContext,
    noteId: string,
    input: RestoreNoteRevisionRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
}

export interface AttachmentMcpPort {
  listOwnerAttachments(
    actor: import("@prood/domain").AuditActorContext,
    input: { ownerType: string; ownerId: string },
  ): Promise<McpPortResult<ListAttachmentsResponse>>;
}

export interface ProodMcpServerDeps {
  resource: string;
  tokenVerifier: McpTokenVerifier;
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  realtimeHub?: RealtimeHub;
  authzEvaluator?: AuthorizationEvaluatorPort;
  knowledgeUseCases?: KnowledgeMcpPort;
  attachmentUseCases?: AttachmentMcpPort;
  workflowApprovals?: WorkflowApprovalUseCases;
  telemetry?: TelemetryPort;
  auditBackpressure?: AuditBackpressureGuard;
  onWhoamiExecuted?: () => void;
  onAuthFailure?: (info: {
    path: string;
    reasonCode: string;
    detail?: string;
  }) => Promise<void> | void;
  sessionIdleTtlMs?: number;
  maxActiveSessions?: number;
  maxSessionsPerPrincipal?: number;
  trustedOrigins?: string[];
}

export type ProodMcpSessionAuth = McpVerifiedToken & Record<string, unknown>;

export type McpToolRiskLevel = "read" | "write" | "destructive";

export type McpOptionalCapability = "knowledge" | "attachments";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

export interface McpToolMetadata {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly action: string;
  readonly resource: string;
  readonly requiredScopes: readonly string[];
  readonly riskLevel: McpToolRiskLevel;
  readonly requiresApproval: boolean;
  readonly maxOutputBytes: number;
  readonly maxItems?: number;
  readonly optionalCapability?: McpOptionalCapability;
  readonly annotations: McpToolAnnotations;
}

export interface McpWithheldToolMetadata {
  readonly name: string;
  readonly action: string;
  readonly resource: string;
  readonly riskLevel: Exclude<McpToolRiskLevel, "read">;
  readonly reason: string;
  readonly requiredAdr: "ADR-036";
}

export class McpToolExecutionError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly messageKey: string;
  readonly currentVersion?: number;
  readonly details?: Record<string, unknown>;
  readonly payload: McpToolErrorPayload;

  constructor(
    status: number,
    code: ApiErrorCode,
    messageKey: string,
    extra?: { currentVersion?: number; details?: Record<string, unknown> },
  ) {
    const payload: McpToolErrorPayload = {
      contractVersion: CONTRACT_VERSION,
      error: {
        code,
        status,
        messageKey,
        ...(extra?.currentVersion !== undefined
          ? { currentVersion: extra.currentVersion }
          : {}),
        ...(extra?.details !== undefined ? { details: extra.details } : {}),
      },
    };
    super(JSON.stringify(payload));
    this.name = "McpToolExecutionError";
    this.status = status;
    this.code = code;
    this.messageKey = messageKey;
    this.currentVersion = extra?.currentVersion;
    this.details = extra?.details;
    this.payload = payload;
  }
}

export interface RegisteredMcpTool<TArgs = Record<string, unknown>> {
  readonly meta: McpToolMetadata;
  readonly parameters: z.ZodType<TArgs>;
  execute(
    args: TArgs,
    sessionAuth: ProodMcpSessionAuth | undefined,
  ): Promise<string>;
}

export interface ProodMcpToolRegistry {
  readonly tools: ReadonlyArray<RegisteredMcpTool<any>>;
  readonly metadata: readonly McpToolMetadata[];
  readonly requiredScopes: ReadonlyMap<string, readonly string[]>;
}
