import { DEFAULT_WORKSPACE_TIMEZONE } from "@prood/domain";
import { japanDate } from "@prood/domain";
import {
  CONTRACT_VERSION,
  type AnswerApprovalRequestBody,
  type AnswerApprovalRequestResponse,
  type ApprovalAssigneeSummaryDto,
  type ApprovalCancellationSource,
  type ApprovalDelegationDto,
  type ApprovalDelegationStatus,
  type ApprovalRequestDetailDto,
  type ApprovalRequestDetailResponse,
  type ApprovalSnapshotDto,
  type ApprovalSnapshotPayloadDto,
  type ApprovalSnapshotResponse,
  type ApprovalUnanswerableReason,
  type ChangeSetFieldDiffDto,
  type ChangeSetRequestDto,
  type ChangeSetRequestResponse,
  type ChangeSetRequestStatus,
  type ChangeSetTaskDiffDto,
  type CreateApprovalDelegationBody,
  type CreateApprovalDelegationResponse,
  type CreateDueChangeRequestBody,
  type DueChangeCalendarState,
  type DueChangeRequestDto,
  type DueChangeRequestResponse,
  type DueChangeRequestStatus,
  type ListApprovalDelegationsResponse,
  type ListApprovalRequestsResponse,
  type ListChangeSetRequestsResponse,
  type ListDueChangeRequestsResponse,
  type PendingApprovalRequestDto,
  type ReassignApprovalRequestBody,
  type ReassignApprovalRequestResponse,
  type RevokeApprovalDelegationResponse,
  type TaskChangeSetApprovalDto,
  type WithdrawDueChangeRequestBody,
} from "@prood/contracts";
import {
  aggregateApprovalAnswers,
  canReadProject,
  canWriteProjectTasks,
  canonicalApprovalCreateFingerprint,
  canonicalCancelOperationFingerprint,
  canonicalExecuteCommandFingerprint,
  fromWorkflowApprovalResult,
  isValidEntityId,
  isValidTaskDateRange,
  isValidWorkflowApprovalAnswer,
  isValidWorkflowApprovalId,
  isValidWorkflowApprovalMode,
  MAX_AGENT_CHANGE_SET_SIZE,
  normalizeApprovalAssignees,
  normalizeIdempotencyKey,
  parseIssueKey,
  resolveApprovalDecisionReason,
  toWorkflowApprovalResult,
  WORKFLOW_OPERATION_TYPES,
  type ApprovalDelegationId,
  type ApprovalOperationId,
  type ApprovalSnapshotId,
  type AuditActorContext,
  type ProjectId,
  type StatusId,
  type TaskApprovalId,
  type TaskApprovalStatus,
  type TaskPublicId,
  type UserId,
  type WorkflowApprovalAnswerValue,
  type WorkflowApprovalCreateRequest,
  type WorkflowApprovalDecision,
  type WorkflowApprovalDecisionEvent,
  type WorkflowApprovalMode,
  type WorkflowApprovalPort,
  type WorkflowApprovalReason,
  type WorkflowApprovalReassignmentRecord,
  type WorkflowApprovalReceipt,
  type WorkflowApprovalResult,
  type WorkflowBusinessEvent,
  type WorkflowCancelOperationCommand,
  type WorkflowCancelOperationOutcome,
  type WorkflowCommandType,
  type WorkflowDelegateOutcome,
  type WorkflowExecuteCommand,
  type WorkflowExecuteOutcome,
  type WorkflowReassignOutcome,
  type WorkflowRejectReason,
  type WorkflowRevokeDelegationOutcome,
  type WorkspaceId,
} from "@prood/domain";
import { routeTaskEvent } from "../automation.js";
import type { AuditBackpressureGuard } from "../audit-backpressure.js";
import { evaluateWorkspaceAdminAudit } from "../audit.js";
import type { DraflowDecisionComparison, DraflowDecisionReader } from "../draflow-decisions.js";
import type { AuthorizationEvaluatorPort } from "../authz-port.js";
import type { Clock } from "../index.js";
import type { IdGenerator } from "../id.js";
import type {
  ApprovalDelegationRecord,
  ApprovalOperationChangeRecord,
  ApprovalOperationRecord,
  ApprovalPolicyRecord,
  ApprovalSnapshotRecord,
  HostPortCommandType,
  TaskApprovalReceiptRecord,
  TaskApprovalRecord,
  TransactionRepositories,
  UnitOfWork,
  WorkspaceMembershipRecord,
} from "../persistence.js";
import type { RealtimeHub } from "../realtime.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import {
  autoFollowInTx,
  isRecipientInAppKindEnabledInTx,
  notifyTaskFollowersInTx,
  notifyTaskRecipientsInTx,
} from "./task-followers-use-cases.js";
import {
  createWorkRuntime,
  fail,
  RebalanceRequiredRetryError,
  type WorkUseCaseResult,
} from "./shared.js";
import { createIssueKeyHelpers } from "./issue-keys-use-cases.js";
import { createTaskUseCases } from "./tasks-use-cases.js";
import {
  createRecurrenceUseCases,
  type TriggerTaskRecurrenceOnCompleteFn,
} from "./recurrence-use-cases.js";

export const DEFAULT_APPROVAL_STEP_IDS = ["manager", "reviewer"] as const;
export const APPROVAL_DECISION_EVENT_TYPE = "approval.decision.committed";
export const APPROVAL_REASSIGNED_EVENT_TYPE = "approval.reassigned";
export const APPROVAL_DELEGATION_CREATED_EVENT_TYPE =
  "approval.delegation.created";
export const APPROVAL_DELEGATION_REVOKED_EVENT_TYPE =
  "approval.delegation.revoked";
const MAX_HTTP_DELEGATION_MS = 365 * 86_400_000;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;
const MAX_REASSIGN_REASON_LENGTH = 500;

function parseDelegationTimestampMs(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && Math.abs(value) <= MAX_JS_DATE_MS
      ? value
      : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      return null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) &&
      Number.isSafeInteger(parsed) &&
      Math.abs(parsed) <= MAX_JS_DATE_MS
      ? parsed
      : null;
  }
  return null;
}

function deriveDelegationStatus(
  record: ApprovalDelegationRecord,
  nowMs: number,
): ApprovalDelegationStatus {
  if (record.revokedAtMs !== null) {
    return "revoked";
  }
  if (nowMs < record.startsAtMs) {
    return "scheduled";
  }
  if (nowMs >= record.endsAtMs) {
    return "expired";
  }
  return "active";
}

function formatUserDisplayName(
  user: { displayName: string; email: string } | undefined,
  fallbackId: UserId,
): string {
  return user?.displayName || user?.email || fallbackId;
}
export const OPERATION_REQUESTED_DELIVERY_EVENT_TYPE = "operation.requested";
export const DUE_CHANGE_REQUESTED_EVENT_TYPE = "dueChange.requested";
export const DUE_DATE_CHANGED_EVENT_TYPE = "task.dueDateChanged";
export const CHANGE_SET_REQUESTED_EVENT_TYPE = "changeSet.requested";
export const CHANGE_SET_APPLIED_EVENT_TYPE = "task.changeSetApplied";
export const OPERATION_CANCELED_EVENT_TYPE = "operation.canceled";

export interface WorkflowOperationRequestedPayload {
  tenantId: string;
  operationId: string;
  operationType: string;
  resourceType: string;
  resourceId: string;
  subject: Record<string, unknown>;
  subjectContentVersion: number;
  facts: Record<string, unknown>;
}

export type WorkflowDeliveryItem = {
  deliveryId: string;
  eventId: string;
  attempt: number;
} & (
  | {
      eventType: "operation.requested";
      payload: WorkflowOperationRequestedPayload;
    }
  | {
      eventType: "approval.decision.committed";
      payload: WorkflowApprovalDecisionEvent;
    }
);

export interface DraflowHostCommand {
  type: string;
  commandId: string;
  operationId: string;
  input: Record<string, unknown>;
}

export type DraflowHostCommandOutcome =
  | { status: "succeeded"; data: Record<string, unknown>; replayed: boolean }
  | { status: "refused"; reason: string }
  | { status: "retryable" };

export interface DraflowHostCommandPort {
  execute(
    command: DraflowHostCommand,
    signal: AbortSignal,
  ): Promise<DraflowHostCommandOutcome>;
  result(
    ref: { type: string; commandId: string },
    signal: AbortSignal,
  ): Promise<DraflowHostCommandOutcome | { status: "unknown" }>;
}

export interface WorkflowOperationReflection {
  commandId: string;
  target: string;
  status: "reflected" | "failed";
  reference?: string;
  recordedAt: number;
}

export interface WorkflowApprovalFaultHooks {
  beforeCommit?(): void;
  afterCommit?(): void;
  receiptLookup?(): void;
  beforeApplyWrite?(): Promise<void> | void;
}

export interface WorkflowApprovalUseCasesDeps {
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  realtimeHub?: RealtimeHub;
  /**
   * When true (default, H1b level), ALL/ANY multi-approver policies are
   * accepted and aggregated under Proposal v0.3 §7.4. Set to false to enforce
   * H1a single-approver-only refusal for policies resolving to 2+ assignees.
   */
  allowMultiApproval?: boolean;
  allowedStepIds?: readonly string[];
  faultHooks?: WorkflowApprovalFaultHooks;
  authzEvaluator?: AuthorizationEvaluatorPort;
  auditBackpressure?: AuditBackpressureGuard;
}

export interface WorkflowAnswerInput {
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  requestId: string;
  answer: WorkflowApprovalAnswerValue;
  requestKey: string;
  onBehalfOfUserId?: UserId;
}

export interface WorkflowReassignInput {
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  requestId: string;
  fromUserId: UserId;
  toUserId: UserId;
  reason: string;
  requestKey: string;
}

export interface WorkflowDelegateInput {
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  toUserId: UserId;
  startsAtMs: number;
  endsAtMs: number;
  requestKey: string;
}

export interface WorkflowRevokeDelegationInput {
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  delegationId: string;
}

export type WorkflowAnswerOutcome =
  | { status: "accepted"; result: WorkflowApprovalResult; replayed: boolean }
  | { status: "recorded"; replayed: boolean }
  | { status: "conflict" }
  | { status: "closed"; result: WorkflowApprovalResult }
  | { status: "denied"; reason: string };

export interface WorkflowCancelTaskInput {
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  requestId: string;
}

export type WorkflowCancelTaskOutcome =
  | { status: "canceled" }
  | { status: "alreadyTerminal"; result: WorkflowApprovalResult }
  | { status: "denied"; reason: string };

export interface OpenApprovalOperationInput {
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  requesterUserId: UserId;
  requestedDueOn: string;
  purpose?: string;
  reason?: string;
}

export interface AgentTaskChangeSetItemInput {
  taskRef: string;
  statusId?: StatusId | null;
  assigneeId?: UserId | null;
  dueOn?: string | null;
}

export interface RequestAgentTaskChangeSetBody {
  workspaceId: WorkspaceId;
  agentId: string;
  changes: readonly AgentTaskChangeSetItemInput[];
  reason?: string;
  idempotencyKey?: string;
}

export interface OpenChangeSetOperationInput {
  workspaceId: WorkspaceId;
  requesterUserId: UserId;
  agentId: string;
  changes: readonly AgentTaskChangeSetItemInput[];
  reason?: string;
}

export interface WorkflowApprovalProgress {
  requestId: TaskApprovalId;
  operationId: string;
  taskId: TaskPublicId;
  status: TaskApprovalStatus;
  mode: WorkflowApprovalMode;
  dueAtMs: number | null;
  assignees: UserId[];
  answers: Array<{
    actorUserId: UserId;
    answer: WorkflowApprovalAnswerValue;
    seq: number;
    createdAt: string;
  }>;
  receipt: WorkflowApprovalReceipt | undefined;
}

function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "UNIQUE_VIOLATION";
}

function parseIsoCalendarDateUtcMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function formatDateInTimeZone(date: Date, timeZone: string): string {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    const parts = formatter.formatToParts(date);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) {
      return `${y}-${m}-${d}`;
    }
  } catch {
    // Unknown zone: use the standard business day.
  }
  return japanDate(date);
}

function computeDelayDays(
  previousDueOn: string | null,
  requestedDueOn: string,
  now: Date,
  timeZone: string,
): number {
  const requestedMs = parseIsoCalendarDateUtcMs(requestedDueOn);
  if (requestedMs === null) {
    throw new RangeError("The requested due date is not a valid YYYY-MM-DD date");
  }
  const baseDate = previousDueOn ?? formatDateInTimeZone(now, timeZone);
  const baseMs = parseIsoCalendarDateUtcMs(baseDate);
  if (baseMs === null) {
    throw new RangeError("The previous due date is not a valid YYYY-MM-DD date");
  }
  return Math.round((requestedMs - baseMs) / 86_400_000);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function canonicalizeJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeJson(entry);
    }
  }
  return sorted;
}

async function computeSnapshotContentDigest(
  payload: ApprovalSnapshotPayloadDto,
): Promise<string> {
  const canonical = JSON.stringify(canonicalizeJson(payload));
  const bytes = new TextEncoder().encode(canonical);
  const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256:${hex}`;
}

function parseSnapshotRecord(
  record: ApprovalSnapshotRecord,
): ApprovalSnapshotDto | null {
  try {
    const parsed = JSON.parse(record.snapshotJson) as ApprovalSnapshotPayloadDto;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.changes)) {
      return null;
    }
    return {
      snapshotId: record.id,
      operationId: record.operationId,
      approvalId: record.approvalId,
      operationType: record.operationType,
      contentDigest: record.contentDigest,
      createdAt: record.createdAt,
      payload: parsed,
    };
  } catch {
    return null;
  }
}

function normalizeWorkflowOperationRequestedPayload(
  raw: Record<string, unknown>,
): WorkflowOperationRequestedPayload {
  if (
    typeof raw.operationType === "string" &&
    raw.subject !== null &&
    typeof raw.subject === "object" &&
    !Array.isArray(raw.subject) &&
    raw.facts !== null &&
    typeof raw.facts === "object" &&
    !Array.isArray(raw.facts)
  ) {
    return raw as unknown as WorkflowOperationRequestedPayload;
  }
  return {
    tenantId: typeof raw.tenantId === "string" ? raw.tenantId : "",
    operationId: typeof raw.operationId === "string" ? raw.operationId : "",
    operationType: WORKFLOW_OPERATION_TYPES.dueChange,
    resourceType: typeof raw.resourceType === "string" ? raw.resourceType : "task",
    resourceId: typeof raw.resourceId === "string" ? raw.resourceId : "",
    subject: {
      previousDueOn:
        typeof raw.previousSubject === "string" ? raw.previousSubject : "",
      requestedDueOn:
        typeof raw.requestedSubject === "string" ? raw.requestedSubject : "",
    },
    subjectContentVersion:
      typeof raw.subjectContentVersion === "number"
        ? raw.subjectContentVersion
        : 1,
    facts: {
      delayDays: typeof raw.delayDays === "number" ? raw.delayDays : 0,
    },
  };
}

const HOST_PORT_COMMANDS = new Set<HostPortCommandType>([
  "apply",
  "close",
  "record",
]);
const HOST_CLOSE_REASONS = new Set<"rejected" | "expired" | "canceled">([
  "rejected",
  "expired",
  "canceled",
]);

function toReceiptView(
  record: TaskApprovalReceiptRecord,
): WorkflowApprovalReceipt {
  return {
    receiptId: record.id,
    requestId: record.approvalId,
    tenantId: record.workspaceId,
    resourceType: record.resourceType,
    resourceId: record.resourceId,
    purpose: record.purpose,
    operationId: record.operationId,
    approvalStepId: record.approvalStepId,
    occurrence: record.occurrence,
    subjectContentVersion: record.subjectContentVersion,
    definitionId: record.definitionId,
    definitionRevision: record.definitionRevision,
    result: record.result,
    ...(record.reason === "returned" ? { reason: "returned" as const } : {}),
    decidedAt: record.decidedAtMs,
    mode: record.mode,
    assignees: [...record.assignees],
    decisions: record.decisions.map((entry) => ({
      actor: entry.actor,
      answer: entry.answer,
      ...(entry.onBehalfOf !== undefined
        ? { onBehalfOf: entry.onBehalfOf }
        : {}),
    })),
    ...(record.reassignments && record.reassignments.length > 0
      ? {
          reassignments: record.reassignments.map((entry) => ({
            from: entry.from,
            to: entry.to,
            actor: entry.actor,
            reason: entry.reason,
            at: entry.at,
          })),
        }
      : {}),
    ...(record.immutableSnapshotRef
      ? { immutableSnapshotRef: record.immutableSnapshotRef }
      : {}),
  };
}

function toDecisionFromReceipt(
  record: TaskApprovalReceiptRecord,
): WorkflowApprovalDecision {
  return {
    requestId: record.approvalId,
    operationId: record.operationId,
    approvalStepId: record.approvalStepId,
    occurrence: record.occurrence,
    result: record.result,
    decidedAt: record.decidedAtMs,
    recordRef: record.id,
    ...(record.reason === "returned" ? { reason: "returned" as const } : {}),
  };
}

function parseDecisionEventFromPayload(
  payload: Record<string, unknown>,
): WorkflowApprovalDecision | null {
  const decision = payload.decision;
  if (!decision || typeof decision !== "object") {
    return null;
  }
  const rec = decision as Record<string, unknown>;
  if (
    typeof rec.requestId !== "string" ||
    typeof rec.operationId !== "string" ||
    typeof rec.approvalStepId !== "string" ||
    typeof rec.occurrence !== "number" ||
    typeof rec.result !== "string" ||
    typeof rec.decidedAt !== "number" ||
    typeof rec.recordRef !== "string"
  ) {
    return null;
  }
  return {
    requestId: rec.requestId,
    operationId: rec.operationId,
    approvalStepId: rec.approvalStepId,
    occurrence: rec.occurrence,
    result: rec.result as WorkflowApprovalResult,
    decidedAt: rec.decidedAt,
    recordRef: rec.recordRef,
    ...(rec.reason === "returned" ? { reason: "returned" as const } : {}),
  };
}

/**
 * Application use cases implementing Proposal v0.3 Chapter 7 (workflow
 * approval records, policy resolution, Draflow `ApprovalPort`, idempotent
 * answers, atomic expiry sweeps, receipts, and decision outbox events)
 * integrated into Prood's unified `task_approvals` & `inbox_items` model (D1).
 */
export function createWorkflowApprovalUseCases(deps: WorkflowApprovalUseCasesDeps) {
  return {
    ...buildWorkflowApprovalUseCases(deps),
    withTransaction(scope: Pick<WorkflowApprovalUseCasesDeps, "uow" | "realtimeHub" | "auditBackpressure">) {
      return buildWorkflowApprovalUseCases({ ...deps, ...scope });
    },
  };
}

function buildWorkflowApprovalUseCases(
  deps: WorkflowApprovalUseCasesDeps,
) {
  const workRuntime = createWorkRuntime({
    uow: deps.uow,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    realtimeHub: deps.realtimeHub,
    ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
    ...(deps.auditBackpressure
      ? { auditBackpressure: deps.auditBackpressure }
      : {}),
  });
  const issueKeyHelpers = createIssueKeyHelpers(workRuntime);
  const recurrenceHooks: {
    onTaskCompletedInTx?: TriggerTaskRecurrenceOnCompleteFn;
  } = {};
  const { createTaskInTx } = createTaskUseCases(
    workRuntime,
    issueKeyHelpers,
    recurrenceHooks,
  );
  const { triggerTaskRecurrenceOnCompleteInTx } = createRecurrenceUseCases(
    workRuntime,
    createTaskInTx,
  );
  recurrenceHooks.onTaskCompletedInTx = triggerTaskRecurrenceOnCompleteInTx;

  const allowMultiApproval = deps.allowMultiApproval ?? true;
  const allowedSteps = new Set<string>(
    deps.allowedStepIds ?? DEFAULT_APPROVAL_STEP_IDS,
  );

  async function auditDenial(
    repos: TransactionRepositories, workspaceId: WorkspaceId, userId: UserId,
    action: string, reason: string, ids: Record<string, unknown>,
    channel: "api" | "system" = "api",
  ) {
    const prefixes = {
      requestId: "apr", operationId: "opr", taskId: "tsk", receiptRef: "arc",
      fromUserId: "usr", toUserId: "usr", onBehalfOfUserId: "usr",
      snapshotId: "asn", delegationId: "adg", workspaceId: "wks",
    } as const;
    const payload: Record<string, string> = {};
    for (const key of Object.keys(prefixes) as Array<keyof typeof prefixes>) {
      const value = ids[key];
      if (typeof value === "string" && isValidEntityId(prefixes[key], value)) payload[key] = value;
    }
    const taskIds = Array.isArray(ids.taskIds)
      ? ids.taskIds.filter((id): id is string => typeof id === "string" && isValidEntityId("tsk", id))
      : [];
    const primaryKey = Object.keys(payload)[0];
    const targetId = Object.values(payload)[0] ?? taskIds[0] ?? null;
    // Principals supplied by a workflow can be external to the local user table.
    const user = await repos.users.findById(userId);
    const workspace = await repos.workspaces.findById(workspaceId);
    if (!user && isValidEntityId("usr", userId)) payload.principalId = userId;
    await workRuntime.appendOutbox(repos, {
      workspaceId: workspace?.id ?? null, projectId: null, eventType: action + ".denied", action,
      outcome: "denied", actor: { userId: user?.id ?? null, actorType: "user", channel },
      targetType: primaryKey?.replace(/Id$/, "") ?? (taskIds.length ? "task" : "workflow"),
      targetId, reasonCode: reason.toUpperCase(),
      payload: { ...payload, ...(taskIds.length ? { taskIds } : {}) },
    });
  }

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);
  }

  async function runMutatingTx<T>(
    fn: (
      repos: TransactionRepositories,
      notifyWorkspace: (workspaceId: WorkspaceId) => void,
    ) => Promise<{ result: T; mutated: boolean }>,
    signal?: AbortSignal,
  ): Promise<T> {
    const workspacesToNotify = new Set<WorkspaceId>();
    const outcome = await deps.uow.run(async (repos) => {
      signal?.throwIfAborted();
      workspacesToNotify.clear();
      const inner = await fn(repos, (wsId) => {
        workspacesToNotify.add(wsId);
      });
      if (inner.mutated) {
        deps.faultHooks?.beforeCommit?.();
      }
      // A host timeout may arrive while waiting on a lock or writing effects.
      // Throw inside the unit of work so all staged writes roll back together.
      signal?.throwIfAborted();
      return inner;
    });
    if (outcome.mutated) {
      if (deps.realtimeHub) {
        for (const wsId of workspacesToNotify) {
          deps.realtimeHub.notify(wsId);
        }
      }
      deps.faultHooks?.afterCommit?.();
    }
    return outcome.result;
  }

  async function appendRealtimeInTx(
    repos: TransactionRepositories,
    notifyWorkspace: (workspaceId: WorkspaceId) => void,
    input: {
      workspaceId: WorkspaceId;
      projectId: ProjectId | null;
      eventType:
        | "task.approval.requested"
        | "task.approval.decided"
        | "task.approval.cancelled"
        | "task.updated"
        | "inbox.created";
      targetType: "approval" | "inbox_item" | "task";
      targetId: string;
      payload: Record<string, unknown>;
      occurredAt: string;
    },
  ): Promise<void> {
    if (!repos.realtimeEvents) {
      return;
    }
    await repos.realtimeEvents.append({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      eventId: deps.idGenerator.next("evt"),
      eventType: input.eventType,
      targetType: input.targetType,
      targetId: input.targetId,
      payload: input.payload,
      occurredAt: input.occurredAt,
      createdAt: input.occurredAt,
    });
    notifyWorkspace(input.workspaceId);
  }

  async function findActiveWorkspaceMembership(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<WorkspaceMembershipRecord | null> {
    const user = await repos.users.findById(userId);
    if (!user || user.disabledAt !== null) {
      return null;
    }
    return repos.memberships.findByWorkspaceAndUser(workspaceId, userId);
  }

  async function isActiveDelegateForAnyAssignee(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    actorUserId: UserId,
    assignees: readonly UserId[],
    nowMs: number,
  ): Promise<boolean> {
    for (const assigneeId of assignees) {
      if (assigneeId === actorUserId) {
        continue;
      }
      const hasDelegation = await repos.workflowApprovals.hasActiveDelegation({
        workspaceId,
        fromUserId: assigneeId,
        toUserId: actorUserId,
        nowMs,
      });
      if (hasDelegation) {
        return true;
      }
    }
    return false;
  }

  async function evaluateOperationTaskReadAccess(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
    operation: ApprovalOperationRecord | null,
    fallbackTaskId: TaskPublicId,
  ): Promise<{ active: boolean; deniedByDual: boolean }> {
    const actor: AuditActorContext = { userId, actorType: "user", channel: "api" };
    if (
      !operation ||
      operation.operationType !== WORKFLOW_OPERATION_TYPES.changeSet
    ) {
      const targetTaskId = operation?.taskId ?? fallbackTaskId;
      const membership = await findActiveWorkspaceMembership(
        repos,
        workspaceId,
        userId,
      );
      if (!membership) {
        return { active: false, deniedByDual: false };
      }
      const task = await repos.tasks.findById(targetTaskId);
      if (!task || task.workspaceId !== workspaceId || task.deletedAt !== null) {
        return { active: false, deniedByDual: false };
      }
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (!resolved || resolved.project.workspaceId !== workspaceId) {
        return { active: false, deniedByDual: false };
      }
      const role = await resolveActorProjectRole(repos, userId, resolved.project);
      const authz = await workRuntime.evaluateProjectAuthz(
        repos,
        actor,
        resolved.project,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "api",
        },
      );
      return {
        active: authz.allowed,
        deniedByDual: authz.deniedByDualEnforcement,
      };
    }
    const membership = await findActiveWorkspaceMembership(
      repos,
      workspaceId,
      userId,
    );
    if (!membership) {
      return { active: false, deniedByDual: false };
    }
    const changes = await repos.approvalOperations.listChangesByOperation(
      workspaceId,
      operation.id,
    );
    if (changes.length === 0) {
      return evaluateOperationTaskReadAccess(
        repos,
        workspaceId,
        userId,
        null,
        operation.taskId,
      );
    }
    for (const change of changes) {
      const task = await repos.tasks.findById(change.taskId);
      if (!task || task.workspaceId !== workspaceId || task.deletedAt !== null) {
        return { active: false, deniedByDual: false };
      }
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (!resolved || resolved.project.workspaceId !== workspaceId) {
        return { active: false, deniedByDual: false };
      }
      const role = await resolveActorProjectRole(
        repos,
        userId,
        resolved.project,
      );
      const authz = await workRuntime.evaluateProjectAuthz(
        repos,
        actor,
        resolved.project,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "api",
        },
      );
      if (!authz.allowed) {
        return {
          active: false,
          deniedByDual: authz.deniedByDualEnforcement,
        };
      }
    }
    return { active: true, deniedByDual: false };
  }

  async function isUserActiveForTask(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
    taskId: TaskPublicId,
  ): Promise<boolean> {
    const access = await evaluateOperationTaskReadAccess(
      repos,
      workspaceId,
      userId,
      null,
      taskId,
    );
    return access.active;
  }

  async function isUserActiveForOperation(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
    operation: ApprovalOperationRecord | null,
    fallbackTaskId: TaskPublicId,
  ): Promise<boolean> {
    const access = await evaluateOperationTaskReadAccess(
      repos,
      workspaceId,
      userId,
      operation,
      fallbackTaskId,
    );
    return access.active;
  }

  function resolveApprovalCancellationSource(
    approvals: readonly TaskApprovalRecord[],
  ): ApprovalCancellationSource | null {
    return approvals.some(
      (a) =>
        a.status === "cancelled" &&
        a.cancelIdempotencyKey !== null &&
        a.cancelIdempotencyKey !== undefined,
    )
      ? "workflow_canceled"
      : "withdrawn";
  }

  async function computeOperationSubjectStale(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    operation: ApprovalOperationRecord,
    preloadedTask?: Awaited<ReturnType<typeof repos.tasks.findById>>,
  ): Promise<boolean> {
    if (operation.state === "stale") {
      return true;
    }
    if (operation.operationType === WORKFLOW_OPERATION_TYPES.changeSet) {
      const changeRows = await repos.approvalOperations.listChangesByOperation(
        workspaceId,
        operation.id,
      );
      if (changeRows.length === 0) {
        return false;
      }
      for (const change of changeRows) {
        const targetTask = await repos.tasks.findById(change.taskId);
        if (
          !targetTask ||
          targetTask.workspaceId !== workspaceId ||
          targetTask.deletedAt !== null
        ) {
          return true;
        }
        const currentVer = targetTask.subjectContentVersion ?? 1;
        if (
          currentVer !== change.subjectContentVersion ||
          (change.hasStatusChange &&
            targetTask.statusId !== change.previousStatusId) ||
          (change.hasAssigneeChange &&
            targetTask.assigneeId !== change.previousAssigneeId) ||
          (change.hasDueOnChange && targetTask.dueOn !== change.previousDueOn)
        ) {
          return true;
        }
      }
      return false;
    }
    const task =
      preloadedTask !== undefined
        ? preloadedTask
        : await repos.tasks.findById(operation.taskId);
    if (!task || task.workspaceId !== workspaceId || task.deletedAt !== null) {
      return true;
    }
    const currentVer = task.subjectContentVersion ?? 1;
    return (
      currentVer !== operation.subjectContentVersion ||
      task.dueOn !== operation.previousDueOn
    );
  }

  function isApprovalOriginator(
    approval: TaskApprovalRecord,
    operation: ApprovalOperationRecord | null,
    userId: UserId,
  ) {
    return userId === approval.requestedBy || userId === operation?.requesterUserId ||
      userId === operation?.agentId;
  }

  function hasAnsweredAllModeRequest(
    approval: TaskApprovalRecord,
    answers: readonly { actorUserId: UserId }[],
    actor: UserId,
  ) {
    return approval.approvalMode === "all" && answers.some((answer) => answer.actorUserId === actor);
  }

  // Older pending requests may already contain duplicate or self approvals.
  function hasInvalidPriorAnswers(
    approval: TaskApprovalRecord,
    operation: ApprovalOperationRecord | null,
    answers: readonly { actorUserId: UserId; slotUserId: UserId }[],
  ) {
    if (approval.approvalMode !== "all") return false;
    const actors = new Set<UserId>();
    for (const { actorUserId, slotUserId } of answers) {
      if (
        actors.has(actorUserId) ||
        isApprovalOriginator(approval, operation, actorUserId) ||
        isApprovalOriginator(approval, operation, slotUserId)
      ) return true;
      actors.add(actorUserId);
    }
    return false;
  }

  async function resolveActorDelegationSlot(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    actorUserId: UserId,
    approval: TaskApprovalRecord,
    operation: ApprovalOperationRecord,
    assignees: readonly UserId[],
    nowMs: number,
    answeredSlots?: ReadonlySet<UserId>,
  ): Promise<UserId | undefined> {
    if (
      isApprovalOriginator(approval, operation, actorUserId) ||
      assignees.includes(actorUserId)
    ) {
      return undefined;
    }
    let firstAnsweredSlot: UserId | undefined;
    for (const assigneeId of assignees) {
      if (isApprovalOriginator(approval, operation, assigneeId)) continue;
      const [hasDelegation, delegatorActive] = await Promise.all([
        repos.workflowApprovals.hasActiveDelegation({
          workspaceId,
          fromUserId: assigneeId,
          toUserId: actorUserId,
          nowMs,
        }),
        isUserActiveForOperation(
          repos,
          workspaceId,
          assigneeId,
          operation,
          approval.taskId,
        ),
      ]);
      if (hasDelegation && delegatorActive) {
        if (!answeredSlots?.has(assigneeId)) {
          return assigneeId;
        }
        firstAnsweredSlot ??= assigneeId;
      }
    }
    return firstAnsweredSlot;
  }

  async function computeAnswerabilityForActor(
    repos: TransactionRepositories,
    input: {
      workspaceId: WorkspaceId;
      actorUserId: UserId;
      operation: ApprovalOperationRecord;
      approval: TaskApprovalRecord | null;
      assignees: readonly UserId[];
      answers: readonly { actorUserId: UserId; slotUserId: UserId }[];
      isSubjectStale: boolean;
      activeForOperation: boolean;
      nowMs: number;
      preferredOnBehalfOfUserId?: UserId;
    },
  ): Promise<{
    canAnswer: boolean;
    unanswerableReason: ApprovalUnanswerableReason | null;
    onBehalfOfUserId?: UserId;
  }> {
    const {
      workspaceId,
      actorUserId,
      operation,
      approval,
      assignees,
      isSubjectStale,
      activeForOperation,
      nowMs,
      preferredOnBehalfOfUserId,
    } = input;
    if (!approval) {
      return { canAnswer: false, unanswerableReason: null };
    }
    if (
      approval.status === "expired" ||
      (approval.status === "pending" &&
        approval.dueAtMs !== null &&
        approval.dueAtMs !== undefined &&
        nowMs >= approval.dueAtMs)
    ) {
      return { canAnswer: false, unanswerableReason: "expired" };
    }
    if (approval.status === "cancelled" || operation.state === "canceled") {
      return { canAnswer: false, unanswerableReason: null };
    }
    if (operation.state === "committed") {
      return { canAnswer: false, unanswerableReason: null };
    }
    if (approval.status === "approved" || approval.status === "rejected") {
      return { canAnswer: false, unanswerableReason: "already_answered" };
    }

    const answeredSlots = new Set(input.answers.map((answer) => answer.slotUserId));
    const directAssigned = assignees.includes(actorUserId);
    const delegatedSlot =
      preferredOnBehalfOfUserId ??
      (await resolveActorDelegationSlot(
        repos,
        workspaceId,
        actorUserId,
        approval,
        operation,
        assignees,
        nowMs,
        answeredSlots,
      ));
    const slotUserId = directAssigned ? actorUserId : delegatedSlot;

    if (!slotUserId) {
      return {
        canAnswer: false,
        unanswerableReason: "not_assigned_or_forbidden",
      };
    }
    if (
      isApprovalOriginator(approval, operation, actorUserId) ||
      isApprovalOriginator(approval, operation, slotUserId) ||
      hasInvalidPriorAnswers(approval, operation, input.answers)
    ) {
      return {
        canAnswer: false,
        unanswerableReason: "not_assigned_or_forbidden",
      };
    }
    if (answeredSlots.has(slotUserId) || hasAnsweredAllModeRequest(approval, input.answers, actorUserId)) {
      return {
        canAnswer: false,
        unanswerableReason: "already_answered",
        ...(delegatedSlot ? { onBehalfOfUserId: delegatedSlot } : {}),
      };
    }
    if (isSubjectStale) {
      return {
        canAnswer: false,
        unanswerableReason: "stale_subject",
        ...(delegatedSlot ? { onBehalfOfUserId: delegatedSlot } : {}),
      };
    }
    if (!activeForOperation) {
      return {
        canAnswer: false,
        unanswerableReason: "not_assigned_or_forbidden",
      };
    }
    return {
      canAnswer: true,
      unanswerableReason: null,
      ...(delegatedSlot ? { onBehalfOfUserId: delegatedSlot } : {}),
    };
  }

  async function buildDueChangeRequestDto(
    repos: TransactionRepositories,
    operation: ApprovalOperationRecord,
    nowMs: number,
    options?: {
      actorUserId?: UserId;
      task?: Awaited<ReturnType<typeof repos.tasks.findById>>;
      actorActive?: boolean;
    },
  ): Promise<DueChangeRequestDto> {
    const approvals = await repos.workflowApprovals.listByOperation(
      operation.workspaceId,
      operation.id,
    );
    const approval =
      approvals.length > 0 ? approvals[approvals.length - 1]! : null;
    const reflections = await repos.workflowCommands.listReflections(
      operation.workspaceId,
      operation.id,
    );
    const cmdResults = await repos.workflowCommands.listResultsByOperation(
      operation.workspaceId,
      operation.id,
    );

    const calendarReflected = [...reflections]
      .reverse()
      .find((r) => r.target === "calendar" && r.status === "reflected");
    const calendar: DueChangeCalendarState = calendarReflected
      ? {
          status: "reflected",
          ...(calendarReflected.reference !== null
            ? { reference: calendarReflected.reference }
            : {}),
        }
      : { status: "pending" };

    const applyRefused = cmdResults.some((r) => {
      if (r.commandType !== "apply") return false;
      try {
        const parsed = JSON.parse(r.outcomeJson) as { status?: string };
        return parsed.status === "refused";
      } catch {
        return false;
      }
    });

    const hasRejected = approvals.some((a) => a.status === "rejected");
    const hasExpired = approvals.some(
      (a) =>
        a.status === "expired" ||
        (a.status === "pending" &&
          a.dueAtMs !== null &&
          a.dueAtMs !== undefined &&
          nowMs >= a.dueAtMs),
    );
    const hasCancelled = approvals.some((a) => a.status === "cancelled");
    const latestApproved = approval?.status === "approved";

    let status: DueChangeRequestStatus;
    if (hasRejected) {
      status = "rejected";
    } else if (hasExpired) {
      status = "expired";
    } else if (operation.state === "canceled" || hasCancelled) {
      status = "canceled";
    } else if (
      operation.state === "stale" ||
      (latestApproved && operation.state !== "committed" && applyRefused)
    ) {
      status = "notApplied";
    } else if (operation.state === "committed") {
      status = "applied";
    } else if (latestApproved) {
      status = "approved";
    } else {
      status = "pending";
    }

    const updatedAt =
      approval && approval.updatedAt > operation.updatedAt
        ? approval.updatedAt
        : operation.updatedAt;
    let decisionReason: "returned" | undefined;
    if (status === "rejected" && approval) {
      const receipt =
        await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
          operation.workspaceId,
          approval.id,
        );
      if (receipt?.reason === "returned") {
        decisionReason = "returned";
      }
    }
    const cancellationSource =
      status === "canceled" ? resolveApprovalCancellationSource(approvals) : null;

    let canAnswer = false;
    let unanswerableReason: ApprovalUnanswerableReason | null = null;
    let onBehalfOfUserId: UserId | undefined;
    let onBehalfOfName: string | undefined;

    if (options?.actorUserId && approval) {
      const [assignees, answers, isSubjectStale] = await Promise.all([
        repos.workflowApprovals.listAssignees(approval.id),
        repos.workflowApprovals.listAnswers(approval.id),
        computeOperationSubjectStale(
          repos,
          operation.workspaceId,
          operation,
          options.task,
        ),
      ]);
      const activeForOperation =
        options.actorActive ??
        (await isUserActiveForOperation(
          repos,
          operation.workspaceId,
          options.actorUserId,
          operation,
          operation.taskId,
        ));
      const evalRes = await computeAnswerabilityForActor(repos, {
        workspaceId: operation.workspaceId,
        actorUserId: options.actorUserId,
        operation,
        approval,
        assignees,
        answers,
        isSubjectStale,
        activeForOperation,
        nowMs,
      });
      canAnswer = evalRes.canAnswer;
      unanswerableReason = evalRes.unanswerableReason;
      onBehalfOfUserId = evalRes.onBehalfOfUserId;
      if (onBehalfOfUserId) {
        const delegator = await repos.users.findById(onBehalfOfUserId);
        onBehalfOfName = formatUserDisplayName(
          delegator ?? undefined,
          onBehalfOfUserId,
        );
      }
    }

    return {
      operationId: operation.id,
      operationType: WORKFLOW_OPERATION_TYPES.dueChange,
      purpose: operation.purpose,
      taskRef: operation.taskId,
      requestedDueOn: operation.requestedDueOn,
      previousDueOn: operation.previousDueOn,
      subjectContentVersion: operation.subjectContentVersion,
      status,
      ...(decisionReason ? { decisionReason } : {}),
      ...(cancellationSource ? { cancellationSource } : {}),
      calendar,
      approvalRequestId: approval ? approval.id : null,
      requesterUserId: operation.requesterUserId,
      ...(options?.actorUserId
        ? {
            canAnswer,
            unanswerableReason,
            ...(onBehalfOfUserId ? { onBehalfOfUserId, onBehalfOfName } : {}),
          }
        : {}),
      createdAt: operation.createdAt,
      updatedAt,
    };
  }

  async function buildTaskChangeSetApprovalDto(
    repos: TransactionRepositories,
    operation: ApprovalOperationRecord,
    taskSubjectContentVersion: number,
    nowMs: number,
    actorUserId: UserId,
  ): Promise<TaskChangeSetApprovalDto> {
    const approvals = await repos.workflowApprovals.listByOperation(
      operation.workspaceId,
      operation.id,
    );
    const approval =
      approvals.length > 0 ? approvals[approvals.length - 1]! : null;
    const cmdResults = await repos.workflowCommands.listResultsByOperation(
      operation.workspaceId,
      operation.id,
    );
    const applyRefused = cmdResults.some((r) => {
      if (r.commandType !== "apply") return false;
      try {
        const parsed = JSON.parse(r.outcomeJson) as { status?: string };
        return parsed.status === "refused";
      } catch {
        return false;
      }
    });
    const hasRejected = approvals.some((a) => a.status === "rejected");
    const hasExpired = approvals.some(
      (a) =>
        a.status === "expired" ||
        (a.status === "pending" &&
          a.dueAtMs !== null &&
          a.dueAtMs !== undefined &&
          nowMs >= a.dueAtMs),
    );
    const hasCancelled = approvals.some((a) => a.status === "cancelled");
    const latestApproved = approval?.status === "approved";

    let status: ChangeSetRequestStatus;
    if (hasRejected) {
      status = "rejected";
    } else if (hasExpired) {
      status = "expired";
    } else if (operation.state === "canceled" || hasCancelled) {
      status = "canceled";
    } else if (
      operation.state === "stale" ||
      (latestApproved && operation.state !== "committed" && applyRefused)
    ) {
      status = "notApplied";
    } else if (operation.state === "committed") {
      status = "applied";
    } else if (latestApproved) {
      status = "approved";
    } else {
      status = "pending";
    }

    const receipt = approval
      ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
          operation.workspaceId,
          approval.id,
        )
      : null;
    const decisionReason =
      status === "rejected" && receipt?.reason === "returned"
        ? ("returned" as const)
        : undefined;
    const cancellationSource =
      status === "canceled" ? resolveApprovalCancellationSource(approvals) : null;
    const snapshotRecord = operation.immutableSnapshotRef
      ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
          operation.workspaceId,
          operation.immutableSnapshotRef,
        )
      : null;
    const snapshot = snapshotRecord ? parseSnapshotRecord(snapshotRecord) : null;
    const targetCount = snapshot?.payload.targetCount ?? 0;

    let canAnswer = false;
    let unanswerableReason: ApprovalUnanswerableReason | null = null;
    let onBehalfOfUserId: UserId | undefined;
    let onBehalfOfName: string | undefined;
    if (approval) {
      const [assignees, answers, isSubjectStale, activeForOperation] =
        await Promise.all([
          repos.workflowApprovals.listAssignees(approval.id),
          repos.workflowApprovals.listAnswers(approval.id),
          computeOperationSubjectStale(repos, operation.workspaceId, operation),
          isUserActiveForOperation(
            repos,
            operation.workspaceId,
            actorUserId,
            operation,
            operation.taskId,
          ),
        ]);
      const evalRes = await computeAnswerabilityForActor(repos, {
        workspaceId: operation.workspaceId,
        actorUserId,
        operation,
        approval,
        assignees,
        answers,
        isSubjectStale,
        activeForOperation,
        nowMs,
      });
      canAnswer = evalRes.canAnswer;
      unanswerableReason = evalRes.unanswerableReason;
      onBehalfOfUserId = evalRes.onBehalfOfUserId;
      if (onBehalfOfUserId) {
        const delegator = await repos.users.findById(onBehalfOfUserId);
        onBehalfOfName = formatUserDisplayName(
          delegator ?? undefined,
          onBehalfOfUserId,
        );
      }
    }

    const updatedAt =
      approval && approval.updatedAt > operation.updatedAt
        ? approval.updatedAt
        : operation.updatedAt;

    return {
      operationId: operation.id,
      operationType: WORKFLOW_OPERATION_TYPES.changeSet,
      purpose: operation.purpose,
      status,
      ...(decisionReason ? { decisionReason } : {}),
      ...(cancellationSource ? { cancellationSource } : {}),
      approvalRequestId: approval ? approval.id : null,
      immutableSnapshotRef:
        receipt?.immutableSnapshotRef ??
        approval?.immutableSnapshotRef ??
        operation.immutableSnapshotRef ??
        null,
      subjectContentVersion: taskSubjectContentVersion,
      targetCount,
      agent: operation.agentId ?? null,
      requesterUserId: operation.requesterUserId,
      canAnswer,
      unanswerableReason,
      ...(onBehalfOfUserId ? { onBehalfOfUserId, onBehalfOfName } : {}),
      createdAt: operation.createdAt,
      updatedAt,
    };
  }

  async function findPrimaryApprovalForOperation(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<TaskApprovalRecord | null> {
    const approvals = await repos.workflowApprovals.listByOperation(
      workspaceId,
      operationId,
    );
    const matching = approvals.filter(
      (entry) =>
        entry.occurrence === 1 &&
        typeof entry.approvalStepId === "string" &&
        allowedSteps.has(entry.approvalStepId),
    );
    return matching.length > 0 ? matching[matching.length - 1]! : null;
  }

  async function resolveTaskProjectId(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    taskId: TaskPublicId,
  ): Promise<{ projectId: typeof resolvedProjectId; taskTitle: string }> {
    const task = await repos.tasks.findById(taskId);
    let resolvedProjectId = task?.projectId ?? null;
    if (task) {
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (resolved && resolved.project.workspaceId === workspaceId) {
        resolvedProjectId = resolved.project.id;
      }
    }
    return {
      projectId: resolvedProjectId,
      taskTitle: task?.title ?? taskId,
    };
  }

  async function commitTerminalInTx(
    repos: TransactionRepositories,
    notifyWorkspace: (workspaceId: WorkspaceId) => void,
    approval: TaskApprovalRecord,
    result: WorkflowApprovalResult,
    decidedBy: UserId | null,
    decidedAtMs: number,
    options?: {
      cancelIdempotencyKey?: string | null;
      action?: string;
      reason?: WorkflowApprovalReason;
    },
  ): Promise<{
    receipt: TaskApprovalReceiptRecord;
    decision: WorkflowApprovalDecision;
  }> {
    const decidedAtIso = new Date(decidedAtMs).toISOString();
    const updated = await repos.workflowApprovals.markTerminal({
      id: approval.id,
      status: fromWorkflowApprovalResult(result),
      decidedBy,
      decidedAt: decidedAtIso,
      decidedAtMs,
      ...(options?.cancelIdempotencyKey !== undefined
        ? { cancelIdempotencyKey: options.cancelIdempotencyKey }
        : {}),
    });
    if (!updated) {
      throw new Error(
        `Approval ${approval.id} could not transition to terminal state ${result}`,
      );
    }

    const assignees = await repos.workflowApprovals.listAssignees(approval.id);
    const answers = await repos.workflowApprovals.listAnswers(approval.id);
    const reassignments = await repos.workflowApprovals.listReassignments(
      approval.id,
    );
    const receiptReassignments: WorkflowApprovalReassignmentRecord[] =
      reassignments.map((entry) => ({
        from: entry.fromUserId,
        to: entry.toUserId,
        actor: entry.actorUserId,
        reason: entry.reason,
        at: entry.reassignedAtMs,
      }));
    const operation = approval.operationId
      ? await repos.approvalOperations.findByWorkspaceAndId(
          approval.workspaceId,
          approval.operationId,
        )
      : null;
    const isChangeSet =
      operation?.operationType === WORKFLOW_OPERATION_TYPES.changeSet;
    const immutableSnapshotRef =
      approval.immutableSnapshotRef ?? operation?.immutableSnapshotRef ?? null;
    const receiptId = deps.idGenerator.next("arc");
    const receipt = await repos.workflowApprovals.createReceipt({
      id: receiptId,
      approvalId: approval.id,
      workspaceId: approval.workspaceId,
      resourceType: operation?.resourceType ?? "task",
      resourceId: operation?.resourceId ?? approval.taskId,
      purpose: approval.purpose ?? "change-due-date",
      operationId: approval.operationId!,
      approvalStepId: approval.approvalStepId!,
      occurrence: approval.occurrence ?? 1,
      subjectContentVersion: approval.subjectContentVersion ?? 1,
      definitionId: approval.policyId!,
      definitionRevision: approval.policyRevision ?? 1,
      result,
      ...(options?.reason === "returned"
        ? { reason: "returned" as const }
        : {}),
      decidedAtMs,
      mode: approval.approvalMode ?? "single",
      assignees,
      decisions: answers.map((entry) => ({
        actor: entry.actorUserId,
        answer: entry.answer,
        ...(entry.onBehalfOfUserId !== null
          ? { onBehalfOf: entry.onBehalfOfUserId }
          : {}),
      })),
      ...(receiptReassignments.length > 0
        ? { reassignments: receiptReassignments }
        : {}),
      immutableSnapshotRef,
      createdAt: decidedAtIso,
    });

    const decision = toDecisionFromReceipt(receipt);
    const { projectId, taskTitle } = await resolveTaskProjectId(
      repos,
      approval.workspaceId,
      approval.taskId,
    );

    const outboxId = deps.idGenerator.next("out");
    const eventId = deps.idGenerator.next("evt");
    await repos.outbox.append({
      id: outboxId,
      eventId,
      schemaVersion: 1,
      workspaceId: approval.workspaceId,
      projectId,
      eventType: APPROVAL_DECISION_EVENT_TYPE,
      action:
        options?.action ??
        (result === "expired"
          ? "approval.expire"
          : result === "canceled"
            ? "approval.cancel"
            : "approval.decide"),
      outcome: "succeeded",
      actorUserId: decidedBy,
      actorType: decidedBy ? "user" : "system",
      channel: decidedBy ? "web" : "system",
      targetType: "approval",
      targetId: approval.id,
      reasonCode: null,
      payload: {
        decision,
        taskId: approval.taskId,
        receiptId: receipt.id,
        ...(immutableSnapshotRef ? { immutableSnapshotRef } : {}),
      },
      occurredAt: decidedAtIso,
    });

    const decisionEvent: WorkflowApprovalDecisionEvent = {
      organization: approval.workspaceId,
      eventId,
      decision,
    };
    await repos.workflowDeliveries.enqueue({
      id: deps.idGenerator.next("wfd"),
      workspaceId: approval.workspaceId,
      eventId,
      eventType: APPROVAL_DECISION_EVENT_TYPE,
      payloadJson: JSON.stringify(decisionEvent),
      createdAt: decidedAtIso,
    });

    // D1 unified inbox: notify the requester when a workflow approval finishes.
    const inboxItemId = deps.idGenerator.next("ibx");
    const inboxTaskId = isChangeSet ? null : approval.taskId;
    const approvalDecidedInAppEnabled = await isRecipientInAppKindEnabledInTx(
      repos,
      approval.workspaceId,
      approval.requestedBy,
      "approval_decided",
    );
    if (approvalDecidedInAppEnabled) {
      await repos.inboxItems.create({
        id: inboxItemId,
        workspaceId: approval.workspaceId,
        recipientUserId: approval.requestedBy,
        kind: "approval_decided",
        actorUserId: decidedBy,
        projectId,
        taskId: inboxTaskId,
        commentId: null,
        approvalId: approval.id,
        title: isChangeSet
          ? `Approval ${result}: Agent change set`
          : `Approval ${result}: ${taskTitle}`,
        bodyPreview: approval.requestNote || (isChangeSet ? "Agent change set" : taskTitle),
        createdAt: decidedAtIso,
      });
    }
    await enqueueEmailNotificationInTx(repos, deps, {
      workspaceId: approval.workspaceId,
      projectId,
      recipientUserId: approval.requestedBy,
      kind: "approval_decided",
      sourceEventId: eventId,
      taskId: inboxTaskId,
      approvalId: approval.id,
      approvalDecision: result,
    });

    // Publish supported realtime events in the same transaction so open task
    // boards, panes, and unified inboxes refresh without reload.
    await appendRealtimeInTx(repos, notifyWorkspace, {
      workspaceId: approval.workspaceId,
      projectId,
      eventType:
        result === "canceled"
          ? "task.approval.cancelled"
          : "task.approval.decided",
      targetType: "approval",
      targetId: approval.id,
      payload: {
        taskId: approval.taskId,
        approvalId: approval.id,
        status: updated.status,
        result,
        approvalVersion: updated.version,
      },
      occurredAt: decidedAtIso,
    });
    if (approvalDecidedInAppEnabled) {
      await appendRealtimeInTx(repos, notifyWorkspace, {
        workspaceId: approval.workspaceId,
        projectId,
        eventType: "inbox.created",
        targetType: "inbox_item",
        targetId: inboxItemId,
        payload: {
          recipientUserId: approval.requestedBy,
          kind: "approval_decided",
          taskId: inboxTaskId,
          approvalId: approval.id,
        },
        occurredAt: decidedAtIso,
      });
    }

    return { receipt, decision };
  }

  return {
    async upsertPolicy(input: {
      workspaceId: WorkspaceId;
      policyId: string;
      revision: number;
      mode: WorkflowApprovalMode;
      approvalMs: number;
      approvers: readonly UserId[];
    }): Promise<ApprovalPolicyRecord> {
      if (!isValidWorkflowApprovalId(input.policyId)) {
        throw new RangeError("Invalid policyId");
      }
      if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
        throw new RangeError("Invalid policy revision");
      }
      if (!isValidWorkflowApprovalMode(input.mode)) {
        throw new RangeError("Invalid approval mode");
      }
      if (!Number.isSafeInteger(input.approvalMs) || input.approvalMs <= 0) {
        throw new RangeError("Invalid approvalMs");
      }
      await deps.auditBackpressure?.enforceOrThrow("approval.policy.upsert");
      const nowIso = deps.clock.now().toISOString();
      return deps.uow.run((repos) =>
        repos.approvalPolicies.upsert({
          workspaceId: input.workspaceId,
          policyId: input.policyId,
          revision: input.revision,
          mode: input.mode,
          approvalMs: input.approvalMs,
          approvers: input.approvers,
          nowIso,
        }),
      );
    },

    async setPolicyApprovers(input: {
      workspaceId: WorkspaceId;
      policyId: string;
      approvers: readonly UserId[];
    }): Promise<ApprovalPolicyRecord | null> {
      if (!isValidWorkflowApprovalId(input.policyId)) {
        throw new RangeError("Invalid policyId");
      }
      await deps.auditBackpressure?.enforceOrThrow(
        "approval.policy.approvers.set",
      );
      const updatedAt = deps.clock.now().toISOString();
      return deps.uow.run((repos) =>
        repos.approvalPolicies.updateApprovers({
          workspaceId: input.workspaceId,
          policyId: input.policyId,
          approvers: input.approvers,
          updatedAt,
        }),
      );
    },

    async openOperation(
      input: OpenApprovalOperationInput,
    ): Promise<ApprovalOperationRecord> {
      if (parseIsoCalendarDateUtcMs(input.requestedDueOn) === null) {
        throw new RangeError("The requested due date is not a valid YYYY-MM-DD date");
      }
      const nowDate = deps.clock.now();
      const nowIso = nowDate.toISOString();
      const purpose = input.purpose?.trim() || "change-due-date";
      const reason = input.reason?.trim() || "";
      return runMutatingTx<ApprovalOperationRecord>(async (repos) => {
        const active = await isUserActiveForTask(
          repos,
          input.workspaceId,
          input.requesterUserId,
          input.taskId,
        );
        if (!active) {
          throw new Error("Requester is not authorized for task");
        }
        const task = await repos.tasks.findById(input.taskId);
        if (
          !task ||
          task.workspaceId !== input.workspaceId ||
          task.deletedAt !== null
        ) {
          throw new Error("Task not found");
        }
        const { projectId } = await resolveTaskProjectId(
          repos,
          input.workspaceId,
          input.taskId,
        );
        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          input.workspaceId,
        );
        const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const delayDays = computeDelayDays(
          task.dueOn,
          input.requestedDueOn,
          nowDate,
          timeZone,
        );
        const operationId: ApprovalOperationId = deps.idGenerator.next("opr");
        const operation = await repos.approvalOperations.create({
          id: operationId,
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          operationType: WORKFLOW_OPERATION_TYPES.dueChange,
          resourceType: "task",
          resourceId: task.id,
          purpose,
          requesterUserId: input.requesterUserId,
          previousDueOn: task.dueOn,
          requestedDueOn: input.requestedDueOn,
          reason,
          subjectContentVersion: task.subjectContentVersion ?? 1,
          createdAt: nowIso,
        });
        const eventId = deps.idGenerator.next("evt");
        await repos.outbox.append({
          id: deps.idGenerator.next("out"),
          eventId,
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          projectId,
          eventType: DUE_CHANGE_REQUESTED_EVENT_TYPE,
          action: "operation.open",
          outcome: "succeeded",
          actorUserId: input.requesterUserId,
          actorType: "user",
          channel: "web",
          targetType: "operation",
          targetId: operation.id,
          reasonCode: null,
          payload: {
            operationId: operation.id,
            taskId: task.id,
            previousDueOn: task.dueOn,
            requestedDueOn: input.requestedDueOn,
            subjectContentVersion: operation.subjectContentVersion,
            delayDays,
          },
          occurredAt: nowIso,
        });
        const deliveryPayload: WorkflowOperationRequestedPayload = {
          tenantId: input.workspaceId,
          operationId: operation.id,
          operationType: WORKFLOW_OPERATION_TYPES.dueChange,
          resourceType: "task",
          resourceId: task.id,
          subject: {
            previousDueOn: task.dueOn ?? "",
            requestedDueOn: input.requestedDueOn,
          },
          subjectContentVersion: operation.subjectContentVersion,
          facts: { delayDays },
        };
        await repos.workflowDeliveries.enqueue({
          id: deps.idGenerator.next("wfd"),
          workspaceId: input.workspaceId,
          eventId,
          eventType: OPERATION_REQUESTED_DELIVERY_EVENT_TYPE,
          payloadJson: JSON.stringify(deliveryPayload),
          createdAt: nowIso,
        });
        return { result: operation, mutated: true };
      });
    },

    createApprovalPort(workspaceId: WorkspaceId): WorkflowApprovalPort {
      return {
        async create(
          request: WorkflowApprovalCreateRequest,
          key: string,
          signal: AbortSignal,
        ) {
          if (signal.aborted) {
            throw new Error("Aborted");
          }
          if (request.tenantId !== workspaceId) {
            return { status: "rejected", reason: "tenant_mismatch" };
          }
          if (
            !isValidWorkflowApprovalId(key) ||
            !isValidWorkflowApprovalId(request.operationId) ||
            !isValidWorkflowApprovalId(request.approvalStepId) ||
            !isValidWorkflowApprovalId(request.policyId) ||
            !Number.isSafeInteger(request.occurrence) ||
            request.occurrence < 1 ||
            !Number.isSafeInteger(request.policyRevision) ||
            request.policyRevision < 1
          ) {
            return { status: "rejected", reason: "invalid_request" };
          }

          const fingerprint = canonicalApprovalCreateFingerprint(request);

          const rebalancedKeys = new Set<string>();
          let idempotencyRetries = 0;
          const maxAttempts = 5 + MAX_AGENT_CHANGE_SET_SIZE;
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            try {
              return await runMutatingTx<
                Awaited<ReturnType<WorkflowApprovalPort["create"]>>
              >(async (repos, notifyWorkspace) => {
                const byKey = await repos.workflowApprovals.findByCreateKey(
                  workspaceId,
                  key,
                );
                if (byKey) {
                  if (byKey.createFingerprint === fingerprint) {
                    return {
                      result: {
                        status: "existing" as const,
                        requestId: byKey.id,
                      },
                      mutated: false,
                    };
                  }
                  return {
                    result: {
                      status: "conflict" as const,
                      reason: "the key names another request",
                    },
                    mutated: false,
                  };
                }

                const byOp =
                  await repos.workflowApprovals.findByOperationStep(
                    workspaceId,
                    request.operationId,
                    request.approvalStepId,
                    request.occurrence,
                  );
                if (byOp) {
                  return {
                    result: {
                      status: "conflict" as const,
                      reason: "the request exists under another key",
                    },
                    mutated: false,
                  };
                }

                const operation =
                  await repos.approvalOperations.findByWorkspaceAndIdForUpdate(
                    workspaceId,
                    request.operationId,
                  );
                if (!operation) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "unknown_operation",
                    },
                    mutated: false,
                  };
                }
                if (operation.state !== "open") {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "operation_closed",
                    },
                    mutated: false,
                  };
                }
                if (
                  !allowedSteps.has(request.approvalStepId) ||
                  request.occurrence !== 1
                ) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "unknown_step",
                    },
                    mutated: false,
                  };
                }

                const policy =
                  await repos.approvalPolicies.findByWorkspaceAndId(
                    workspaceId,
                    request.policyId,
                  );
                if (!policy || policy.revision !== request.policyRevision) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "unknown_policy",
                    },
                    mutated: false,
                  };
                }

                const assignees = normalizeApprovalAssignees(policy.approvers);
                if (assignees.length === 0) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "no_approver",
                    },
                    mutated: false,
                  };
                }
                if (
                  assignees.length > 1 &&
                  (policy.mode === "single" || !allowMultiApproval)
                ) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "multiple_approvers",
                    },
                    mutated: false,
                  };
                }
                if (
                  assignees.includes(operation.requesterUserId) ||
                  (operation.agentId &&
                    (assignees as readonly string[]).includes(operation.agentId))
                ) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "self_approval",
                    },
                    mutated: false,
                  };
                }

                for (const assigneeId of assignees) {
                  const valid = await isUserActiveForOperation(
                    repos,
                    workspaceId,
                    assigneeId,
                    operation,
                    operation.taskId,
                  );
                  if (!valid) {
                    return {
                      result: {
                        status: "rejected" as const,
                        reason: "no_valid_approver",
                      },
                      mutated: false,
                    };
                  }
                }

                const nowMs = deps.clock.now().getTime();
                const nowIso = new Date(nowMs).toISOString();
                const approvalId: TaskApprovalId = deps.idGenerator.next("apr");
                const isChangeSet =
                  operation.operationType === WORKFLOW_OPERATION_TYPES.changeSet;
                const { projectId, taskTitle } = await resolveTaskProjectId(
                  repos,
                  workspaceId,
                  operation.taskId,
                );
                const changeSetRows = isChangeSet
                  ? await repos.approvalOperations.listChangesByOperation(
                      workspaceId,
                      operation.id,
                    )
                  : [];
                const immutableSnapshotRef =
                  operation.immutableSnapshotRef ?? null;

                await repos.workflowApprovals.create({
                  id: approvalId,
                  workspaceId,
                  taskId: operation.taskId,
                  requestedBy: operation.requesterUserId,
                  requestNote: operation.reason,
                  operationId: operation.id,
                  approvalStepId: request.approvalStepId,
                  occurrence: request.occurrence,
                  policyId: policy.policyId,
                  policyRevision: policy.revision,
                  approvalMode: policy.mode,
                  purpose: operation.purpose,
                  subjectContentVersion: operation.subjectContentVersion,
                  dueAtMs: nowMs + policy.approvalMs,
                  createIdempotencyKey: key,
                  createFingerprint: fingerprint,
                  immutableSnapshotRef,
                  assignees,
                  createdAt: nowIso,
                });

                if (immutableSnapshotRef) {
                  await repos.workflowApprovals.linkSnapshotToApproval({
                    workspaceId,
                    snapshotId: immutableSnapshotRef,
                    approvalId,
                  });
                }

                // D1 unified inbox + realtime events in the same transaction.
                await appendRealtimeInTx(repos, notifyWorkspace, {
                  workspaceId,
                  projectId,
                  eventType: "task.approval.requested",
                  targetType: "approval",
                  targetId: approvalId,
                  payload: {
                    taskId: isChangeSet ? null : operation.taskId,
                    approvalId,
                    status: "pending",
                    approvalVersion: 1,
                  },
                  occurredAt: nowIso,
                });
                const inboxTaskId = isChangeSet ? null : operation.taskId;
                const inboxTitle = isChangeSet
                  ? `Approval requested: Agent change set (${changeSetRows.length} tasks)`
                  : `Approval requested: ${taskTitle}`;
                const inboxPreview =
                  operation.reason ||
                  (isChangeSet
                    ? operation.agentId
                      ? `Agent: ${operation.agentId}`
                      : "Agent change set"
                    : taskTitle);
                for (const assigneeId of assignees) {
                  if (inboxTaskId) {
                    await autoFollowInTx(repos, {
                      taskId: inboxTaskId,
                      workspaceId,
                      userId: assigneeId,
                      source: "approval",
                      addedByUserId: operation.requesterUserId,
                      nowIso,
                    });
                  }
                  const inboxItemId = deps.idGenerator.next("ibx");
                  const approvalReqInAppEnabled =
                    await isRecipientInAppKindEnabledInTx(
                      repos,
                      workspaceId,
                      assigneeId,
                      "approval_requested",
                    );
                  if (approvalReqInAppEnabled) {
                    await repos.inboxItems.create({
                      id: inboxItemId,
                      workspaceId,
                      recipientUserId: assigneeId,
                      kind: "approval_requested",
                      actorUserId: operation.requesterUserId,
                      projectId,
                      taskId: inboxTaskId,
                      commentId: null,
                      approvalId,
                      title: inboxTitle,
                      bodyPreview: inboxPreview,
                      createdAt: nowIso,
                    });
                  }
                  await enqueueEmailNotificationInTx(repos, deps, {
                    workspaceId,
                    projectId,
                    recipientUserId: assigneeId,
                    kind: "approval_requested",
                    sourceEventId: `wf_approval:${approvalId}`,
                    taskId: inboxTaskId,
                    approvalId,
                  });
                  if (approvalReqInAppEnabled) {
                    await appendRealtimeInTx(repos, notifyWorkspace, {
                      workspaceId,
                      projectId,
                      eventType: "inbox.created",
                      targetType: "inbox_item",
                      targetId: inboxItemId,
                      payload: {
                        recipientUserId: assigneeId,
                        kind: "approval_requested",
                        taskId: inboxTaskId,
                        approvalId,
                      },
                      occurredAt: nowIso,
                    });
                  }
                }

                return {
                  result: {
                    status: "created" as const,
                    requestId: approvalId,
                  },
                  mutated: true,
                };
              }, signal);
            } catch (error) {
              signal.throwIfAborted();
              if (error instanceof RebalanceRequiredRetryError) {
                const key = `${error.projectId}:${error.parentTaskId ?? "root"}`;
                if (
                  !rebalancedKeys.has(key) &&
                  rebalancedKeys.size < MAX_AGENT_CHANGE_SET_SIZE
                ) {
                  rebalancedKeys.add(key);
                  await workRuntime.rebalanceSiblingsInOwnTx(
                    error.projectId,
                    error.parentTaskId,
                  );
                  continue;
                }
              }
              if (isUniqueViolationError(error) && idempotencyRetries < 2) {
                idempotencyRetries += 1;
                continue;
              }
              throw error;
            }
          }

          throw new Error("Approval create idempotency retry budget exceeded");
        },

        async query(requestId: string, signal: AbortSignal) {
          if (signal.aborted) {
            throw new Error("Aborted");
          }
          return runRead(async (repos) => {
            const approval =
              await repos.workflowApprovals.findByWorkspaceAndId(
                workspaceId,
                requestId,
              );
            if (!approval) {
              return { status: "unknown" as const };
            }
            if (approval.status === "pending") {
              return { status: "pending" as const };
            }
            const receipt =
              await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                workspaceId,
                approval.id,
              );
            if (!receipt) {
              throw new Error(
                `Terminal approval ${approval.id} is missing its committed receipt`,
              );
            }
            return {
              status: "terminal" as const,
              decision: toDecisionFromReceipt(receipt),
            };
          });
        },

        async cancel(requestId: string, key: string, signal: AbortSignal) {
          if (signal.aborted) {
            throw new Error("Aborted");
          }
          return runMutatingTx<
            Awaited<ReturnType<WorkflowApprovalPort["cancel"]>>
          >(async (repos, notifyWorkspace) => {
            const approval =
              await repos.workflowApprovals.lockByWorkspaceAndId(
                workspaceId,
                requestId,
              );
            if (!approval) {
              throw new Error("Unknown approval request");
            }
            const nowMs = deps.clock.now().getTime();
            const nowIso = new Date(nowMs).toISOString();
            const closeLinkedOpenOperation = async (
              closeReason: "rejected" | "expired" | "canceled",
            ): Promise<boolean> => {
              if (!approval.operationId) {
                return false;
              }
              const operation =
                await repos.approvalOperations.findByWorkspaceAndIdForUpdate(
                  workspaceId,
                  approval.operationId,
                );
              if (!operation || operation.state !== "open") {
                return false;
              }
              await repos.approvalOperations.updateState({
                workspaceId,
                operationId: operation.id,
                state: "canceled",
                updatedAt: nowIso,
              });
              const task = await repos.tasks.findById(operation.taskId);
              const { projectId } = await resolveTaskProjectId(
                repos,
                workspaceId,
                operation.taskId,
              );
              await repos.outbox.append({
                id: deps.idGenerator.next("out"),
                eventId: deps.idGenerator.next("evt"),
                schemaVersion: 1,
                workspaceId,
                projectId,
                eventType: OPERATION_CANCELED_EVENT_TYPE,
                action: "operation.port.cancel",
                outcome: "succeeded",
                actorUserId: null,
                actorType: "system",
                channel: "system",
                targetType: "operation",
                targetId: operation.id,
                reasonCode: closeReason,
                payload: {
                  eventSchemaVersion: 1,
                  resourceType: operation.resourceType ?? "task",
                  resourceId: operation.resourceId ?? operation.taskId,
                  recordVersion: task?.version ?? 1,
                  operationId: operation.id,
                  causationId: `approval-cancel:${key}`,
                  correlationId: operation.id,
                  occurredAtMs: nowMs,
                  reason: closeReason,
                },
                occurredAt: nowIso,
              });
              return true;
            };

            if (approval.status === "pending") {
              await commitTerminalInTx(
                repos,
                notifyWorkspace,
                approval,
                "canceled",
                null,
                nowMs,
                {
                  cancelIdempotencyKey: key,
                  action: "approval.port.cancel",
                },
              );
              await closeLinkedOpenOperation("canceled");
              return {
                result: { status: "canceled" as const },
                mutated: true,
              };
            }
            if (
              approval.status === "cancelled" &&
              approval.cancelIdempotencyKey === key
            ) {
              const closed = await closeLinkedOpenOperation("canceled");
              return {
                result: { status: "canceled" as const },
                mutated: closed,
              };
            }
            const receipt =
              await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                workspaceId,
                approval.id,
              );
            if (!receipt) {
              throw new Error(
                `Terminal approval ${approval.id} is missing its committed receipt`,
              );
            }
            const closeReason: "rejected" | "expired" | "canceled" =
              receipt.result === "rejected" || receipt.result === "expired"
                ? receipt.result
                : "canceled";
            const closed = await closeLinkedOpenOperation(closeReason);
            return {
              result: {
                status: "alreadyTerminal" as const,
                decision: toDecisionFromReceipt(receipt),
              },
              mutated: closed,
            };
          }, signal);
        },
      };
    },

    async answerApproval(
      input: WorkflowAnswerInput,
    ): Promise<WorkflowAnswerOutcome> {
      if (
        !isValidWorkflowApprovalAnswer(input.answer) ||
        !isValidWorkflowApprovalId(input.requestKey) ||
        (input.onBehalfOfUserId !== undefined &&
          !isValidWorkflowApprovalId(input.onBehalfOfUserId))
      ) {
        return { status: "denied", reason: "invalid_request" };
      }

      const requestedOnBehalfOf = input.onBehalfOfUserId ?? null;
      await deps.auditBackpressure?.enforceOrThrow("approval.answer");

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<WorkflowAnswerOutcome>(
            async (repos, notifyWorkspace) => {
              const approval =
                await repos.workflowApprovals.lockByWorkspaceAndId(
                  input.workspaceId,
                  input.requestId,
                );
              if (!approval) {
                return {
                  result: { status: "denied" as const, reason: "not_found" },
                  mutated: false,
                };
              }

              const linkedOperation = approval.operationId
                ? await repos.approvalOperations.findByWorkspaceAndId(
                    input.workspaceId,
                    approval.operationId,
                  )
                : null;
              const active = await isUserActiveForOperation(
                repos,
                input.workspaceId,
                input.actorUserId,
                linkedOperation,
                approval.taskId,
              );
              if (!active) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "forbidden", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                return {
                  result: { status: "denied" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              const existingByKey =
                await repos.workflowApprovals.findAnswerByKey(
                  input.workspaceId,
                  input.requestKey,
                );
              if (existingByKey) {
                if (
                  existingByKey.approvalId !== approval.id ||
                  existingByKey.actorUserId !== input.actorUserId ||
                  existingByKey.onBehalfOfUserId !== requestedOnBehalfOf ||
                  existingByKey.answer !== input.answer
                ) {
                  return {
                    result: { status: "conflict" as const },
                    mutated: false,
                  };
                }
                if (existingByKey.decidedResult) {
                  return {
                    result: {
                      status: "accepted" as const,
                      result: existingByKey.decidedResult,
                      replayed: true,
                    },
                    mutated: false,
                  };
                }
                return {
                  result: { status: "recorded" as const, replayed: true },
                  mutated: false,
                };
              }

              if (
                isApprovalOriginator(approval, linkedOperation, input.actorUserId) ||
                (requestedOnBehalfOf !== null && isApprovalOriginator(approval, linkedOperation, requestedOnBehalfOf))
              ) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "self_approval", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                return {
                  result: { status: "denied" as const, reason: "self_approval" },
                  mutated: false,
                };
              }

              const assignees = await repos.workflowApprovals.listAssignees(
                approval.id,
              );
              const nowMs = deps.clock.now().getTime();
              let slotUserId: UserId;
              if (input.onBehalfOfUserId !== undefined) {
                if (input.onBehalfOfUserId === input.actorUserId) {
                  await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "invalid_delegation", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                  return {
                    result: {
                      status: "denied" as const,
                      reason: "invalid_delegation",
                    },
                    mutated: false,
                  };
                }
                if (assignees.includes(input.actorUserId)) {
                  await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "co_assignee_delegate", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                  return {
                    result: {
                      status: "denied" as const,
                      reason: "co_assignee_delegate",
                    },
                    mutated: false,
                  };
                }
                if (!assignees.includes(input.onBehalfOfUserId)) {
                  await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "not_assigned", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                  return {
                    result: {
                      status: "denied" as const,
                      reason: "not_assigned",
                    },
                    mutated: false,
                  };
                }
                const [hasDelegation, delegatorActive] = await Promise.all([
                  repos.workflowApprovals.hasActiveDelegation({
                    workspaceId: input.workspaceId,
                    fromUserId: input.onBehalfOfUserId,
                    toUserId: input.actorUserId,
                    nowMs,
                  }),
                  isUserActiveForOperation(
                    repos,
                    input.workspaceId,
                    input.onBehalfOfUserId,
                    linkedOperation,
                    approval.taskId,
                  ),
                ]);
                if (!hasDelegation || !delegatorActive) {
                  await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "no_active_delegation", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                  return {
                    result: {
                      status: "denied" as const,
                      reason: "no_active_delegation",
                    },
                    mutated: false,
                  };
                }
                slotUserId = input.onBehalfOfUserId;
              } else {
                if (!assignees.includes(input.actorUserId)) {
                  await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer", "not_assigned", { requestId: input.requestId, onBehalfOfUserId: input.onBehalfOfUserId });
                  return {
                    result: {
                      status: "denied" as const,
                      reason: "not_assigned",
                    },
                    mutated: false,
                  };
                }
                slotUserId = input.actorUserId;
              }

              let expiredNow = false;
              if (
                approval.status === "pending" &&
                approval.dueAtMs !== null &&
                approval.dueAtMs !== undefined &&
                nowMs >= approval.dueAtMs
              ) {
                await commitTerminalInTx(
                  repos,
                  notifyWorkspace,
                  approval,
                  "expired",
                  null,
                  nowMs,
                  {
                    action: "approval.expire",
                  },
                );
                expiredNow = true;
              }

              const priorForSlot =
                await repos.workflowApprovals.findAnswerByApprovalAndSlot(
                  approval.id,
                  slotUserId,
                );
              if (priorForSlot) {
                return {
                  result: { status: "conflict" as const },
                  mutated: expiredNow,
                };
              }

              if (expiredNow) {
                return {
                  result: {
                    status: "closed" as const,
                    result: "expired" as const,
                  },
                  mutated: true,
                };
              }

              if (approval.status !== "pending") {
                const terminalResult = toWorkflowApprovalResult(
                  approval.status,
                )!;
                return {
                  result: { status: "closed" as const, result: terminalResult },
                  mutated: false,
                };
              }

              const existingAnswers = await repos.workflowApprovals.listAnswers(
                approval.id,
              );
              // The approval lock serializes different slots. Same-key retries returned above.
              if (hasAnsweredAllModeRequest(approval, existingAnswers, input.actorUserId)) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer",
                  "duplicate_approver", { requestId: approval.id, onBehalfOfUserId: requestedOnBehalfOf });
                return {
                  result: { status: "denied" as const, reason: "duplicate_approver" },
                  mutated: false,
                };
              }
              if (hasInvalidPriorAnswers(approval, linkedOperation, existingAnswers)) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.answer",
                  "invalid_prior_answers", { requestId: approval.id, onBehalfOfUserId: requestedOnBehalfOf });
                return {
                  result: { status: "denied" as const, reason: "invalid_prior_answers" },
                  mutated: false,
                };
              }
              const nextAnswers = [
                ...existingAnswers.map((entry) => ({ answer: entry.answer })),
                { answer: input.answer },
              ];
              const settled = aggregateApprovalAnswers(
                approval.approvalMode ?? "single",
                assignees.length,
                nextAnswers,
              );
              const decisionReason = settled
                ? resolveApprovalDecisionReason(settled, nextAnswers)
                : undefined;

              const nowIso = new Date(nowMs).toISOString();
              await repos.workflowApprovals.createAnswer({
                id: deps.idGenerator.next("aan"),
                approvalId: approval.id,
                workspaceId: approval.workspaceId,
                actorUserId: input.actorUserId,
                onBehalfOfUserId: requestedOnBehalfOf,
                slotUserId,
                answer: input.answer,
                requestKey: input.requestKey,
                seq: existingAnswers.length + 1,
                decidedResult: settled ?? null,
                createdAt: nowIso,
              });

              if (settled) {
                await commitTerminalInTx(
                  repos,
                  notifyWorkspace,
                  approval,
                  settled,
                  input.actorUserId,
                  nowMs,
                  {
                    action: "approval.decide",
                    ...(decisionReason ? { reason: decisionReason } : {}),
                  },
                );
                return {
                  result: {
                    status: "accepted" as const,
                    result: settled,
                    replayed: false,
                  },
                  mutated: true,
                };
              }

              return {
                result: { status: "recorded" as const, replayed: false },
                mutated: true,
              };
            },
          );
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Approval answer idempotency retry budget exceeded");
    },

    async reassignApproval(
      input: WorkflowReassignInput,
    ): Promise<WorkflowReassignOutcome> {
      if (!isValidWorkflowApprovalId(input.requestKey)) {
        return { status: "refused", reason: "invalid_input" };
      }
      await deps.auditBackpressure?.enforceOrThrow("approval.reassign");

      const checkExistingReassignmentKey = async (
        repos: TransactionRepositories,
      ): Promise<WorkflowReassignOutcome | null> => {
        const existingByKey =
          await repos.workflowApprovals.findReassignmentByKey(
            input.workspaceId,
            input.requestKey,
          );
        if (!existingByKey) {
          return null;
        }
        if (
          existingByKey.approvalId === input.requestId &&
          existingByKey.actorUserId === input.actorUserId &&
          existingByKey.fromUserId === input.fromUserId &&
          existingByKey.toUserId === input.toUserId &&
          existingByKey.reason === input.reason
        ) {
          return { status: "moved" as const, replayed: true };
        }
        return { status: "conflict" as const };
      };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<WorkflowReassignOutcome>(
            async (repos, notifyWorkspace) => {
              const actorMembership = await findActiveWorkspaceMembership(
                repos,
                input.workspaceId,
                input.actorUserId,
              );
              if (!actorMembership || actorMembership.role !== "admin") {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign", "forbidden", { requestId: input.requestId, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return {
                  result: { status: "refused" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              const preLockReplay = await checkExistingReassignmentKey(repos);
              if (preLockReplay) {
                return { result: preLockReplay, mutated: false };
              }

              const approval =
                await repos.workflowApprovals.lockByWorkspaceAndId(
                  input.workspaceId,
                  input.requestId,
                );
              if (!approval) {
                return {
                  result: { status: "refused" as const, reason: "not_found" },
                  mutated: false,
                };
              }

              // Recheck idempotency after acquiring the approval row lock so
              // concurrent identical-key requests under PG READ COMMITTED
              // observe a committed move as a replay instead of `not_assigned`/`closed`.
              const postLockReplay = await checkExistingReassignmentKey(repos);
              if (postLockReplay) {
                return { result: postLockReplay, mutated: false };
              }

              const nowMs = deps.clock.now().getTime();
              if (
                approval.status !== "pending" ||
                (approval.dueAtMs !== null &&
                  approval.dueAtMs !== undefined &&
                  nowMs >= approval.dueAtMs)
              ) {
                return {
                  result: { status: "refused" as const, reason: "closed" },
                  mutated: false,
                };
              }

              if (
                typeof input.reason !== "string" ||
                input.reason.trim().length === 0
              ) {
                return {
                  result: {
                    status: "refused" as const,
                    reason: "invalid_input",
                  },
                  mutated: false,
                };
              }

              const assignees = await repos.workflowApprovals.listAssignees(
                approval.id,
              );
              if (!assignees.includes(input.fromUserId)) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign", "not_assigned", { requestId: input.requestId, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return {
                  result: {
                    status: "refused" as const,
                    reason: "not_assigned",
                  },
                  mutated: false,
                };
              }

              const priorAnswer =
                await repos.workflowApprovals.findAnswerByApprovalAndSlot(
                  approval.id,
                  input.fromUserId,
                );
              if (priorAnswer) {
                return {
                  result: { status: "refused" as const, reason: "answered" },
                  mutated: false,
                };
              }

              const linkedOperation = approval.operationId
                ? await repos.approvalOperations.findByWorkspaceAndId(
                    input.workspaceId,
                    approval.operationId,
                  )
                : null;
              if (isApprovalOriginator(approval, linkedOperation, input.toUserId)) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign", "self_approval", { requestId: input.requestId, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return {
                  result: {
                    status: "refused" as const,
                    reason: "self_approval",
                  },
                  mutated: false,
                };
              }

              if (assignees.includes(input.toUserId)) {
                return {
                  result: {
                    status: "refused" as const,
                    reason: "already_assigned",
                  },
                  mutated: false,
                };
              }

              if (approval.approvalMode === "all" &&
                  await repos.workflowApprovals.findAnswerByApprovalAndActor(approval.id, input.toUserId)) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign",
                  "duplicate_approver", { requestId: approval.id, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return { result: { status: "refused" as const, reason: "answered" }, mutated: false };
              }
              const targetActive = await isUserActiveForOperation(
                repos,
                input.workspaceId,
                input.toUserId,
                linkedOperation,
                approval.taskId,
              );
              if (!targetActive) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign", "invalid_target", { requestId: input.requestId, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return {
                  result: {
                    status: "refused" as const,
                    reason: "invalid_target",
                  },
                  mutated: false,
                };
              }

              const nowIso = new Date(nowMs).toISOString();
              const replaced =
                await repos.workflowApprovals.replaceAssigneeInPlace({
                  approvalId: approval.id,
                  fromUserId: input.fromUserId,
                  toUserId: input.toUserId,
                  updatedAt: nowIso,
                });
              if (!replaced) {
                await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.reassign", "not_assigned", { requestId: input.requestId, fromUserId: input.fromUserId, toUserId: input.toUserId });
                return {
                  result: {
                    status: "refused" as const,
                    reason: "not_assigned",
                  },
                  mutated: false,
                };
              }

              const reassignmentId = deps.idGenerator.next("ara");
              await repos.workflowApprovals.createReassignment({
                id: reassignmentId,
                approvalId: approval.id,
                workspaceId: approval.workspaceId,
                fromUserId: input.fromUserId,
                toUserId: input.toUserId,
                actorUserId: input.actorUserId,
                reason: input.reason,
                reassignedAtMs: nowMs,
                requestKey: input.requestKey,
                createdAt: nowIso,
              });

              const { projectId, taskTitle } = await resolveTaskProjectId(
                repos,
                approval.workspaceId,
                approval.taskId,
              );
              const outboxEventId = deps.idGenerator.next("evt");
              await repos.outbox.append({
                id: deps.idGenerator.next("out"),
                eventId: outboxEventId,
                schemaVersion: 1,
                workspaceId: approval.workspaceId,
                projectId,
                eventType: APPROVAL_REASSIGNED_EVENT_TYPE,
                action: "approval.reassign",
                outcome: "succeeded",
                actorUserId: input.actorUserId,
                actorType: "user",
                channel: "web",
                targetType: "approval",
                targetId: approval.id,
                reasonCode: null,
                payload: {
                  reassignmentId,
                  requestId: approval.id,
                  from: input.fromUserId,
                  to: input.toUserId,
                  actor: input.actorUserId,
                  reason: input.reason,
                  at: nowMs,
                },
                occurredAt: nowIso,
              });

              const isChangeSet =
                linkedOperation?.operationType ===
                WORKFLOW_OPERATION_TYPES.changeSet;
              const changeSetCount =
                isChangeSet && linkedOperation
                  ? (
                      await repos.approvalOperations.listChangesByOperation(
                        approval.workspaceId,
                        linkedOperation.id,
                      )
                    ).length
                  : 0;
              const inboxTaskId = isChangeSet ? null : approval.taskId;
              const inboxTitle = isChangeSet
                ? `Approval requested: Agent change set (${changeSetCount} tasks)`
                : `Approval requested: ${taskTitle}`;
              const inboxPreview =
                linkedOperation?.reason ||
                approval.requestNote ||
                (isChangeSet
                  ? linkedOperation?.agentId
                    ? `Agent: ${linkedOperation.agentId}`
                    : "Agent change set"
                  : taskTitle);
              if (inboxTaskId !== null) {
                await autoFollowInTx(repos, {
                  taskId: inboxTaskId,
                  workspaceId: approval.workspaceId,
                  userId: input.toUserId,
                  source: "approval",
                  addedByUserId: input.actorUserId,
                  nowIso,
                });
              }
              const inboxItemId = deps.idGenerator.next("ibx");
              const reassignInAppEnabled =
                await isRecipientInAppKindEnabledInTx(
                  repos,
                  approval.workspaceId,
                  input.toUserId,
                  "approval_requested",
                );
              if (reassignInAppEnabled) {
                await repos.inboxItems.create({
                  id: inboxItemId,
                  workspaceId: approval.workspaceId,
                  recipientUserId: input.toUserId,
                  kind: "approval_requested",
                  actorUserId: input.actorUserId,
                  projectId,
                  taskId: inboxTaskId,
                  commentId: null,
                  approvalId: approval.id,
                  title: inboxTitle,
                  bodyPreview: inboxPreview,
                  createdAt: nowIso,
                });
              }
              await enqueueEmailNotificationInTx(repos, deps, {
                workspaceId: approval.workspaceId,
                projectId,
                recipientUserId: input.toUserId,
                kind: "approval_requested",
                sourceEventId: outboxEventId,
                taskId: inboxTaskId,
                approvalId: approval.id,
              });
              if (reassignInAppEnabled) {
                await appendRealtimeInTx(repos, notifyWorkspace, {
                  workspaceId: approval.workspaceId,
                  projectId,
                  eventType: "inbox.created",
                  targetType: "inbox_item",
                  targetId: inboxItemId,
                  payload: {
                    recipientUserId: input.toUserId,
                    kind: "approval_requested",
                    taskId: inboxTaskId,
                    approvalId: approval.id,
                  },
                  occurredAt: nowIso,
                });
              }

              return {
                result: { status: "moved" as const, replayed: false },
                mutated: true,
              };
            },
          );
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new Error(
        "Approval reassignment idempotency retry budget exceeded",
      );
    },

    async delegateApproval(
      input: WorkflowDelegateInput,
    ): Promise<WorkflowDelegateOutcome> {
      if (!isValidWorkflowApprovalId(input.requestKey)) {
        return { status: "refused", reason: "invalid_period" };
      }
      await deps.auditBackpressure?.enforceOrThrow("approval.delegate");

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<WorkflowDelegateOutcome>(async (repos) => {
            const fromMembership = await findActiveWorkspaceMembership(
              repos,
              input.workspaceId,
              input.fromUserId,
            );
            if (!fromMembership) {
              await auditDenial(repos, input.workspaceId, input.fromUserId, "approval.delegate", "forbidden", { toUserId: input.toUserId });
              return {
                result: { status: "refused" as const, reason: "forbidden" },
                mutated: false,
              };
            }

            const existingByKey =
              await repos.workflowApprovals.findDelegationByKey(
                input.workspaceId,
                input.requestKey,
              );
            if (existingByKey) {
              if (
                existingByKey.fromUserId === input.fromUserId &&
                existingByKey.toUserId === input.toUserId &&
                existingByKey.startsAtMs === input.startsAtMs &&
                existingByKey.endsAtMs === input.endsAtMs
              ) {
                return {
                  result: {
                    status: "delegated" as const,
                    delegationId: existingByKey.id,
                    replayed: true,
                  },
                  mutated: false,
                };
              }
              return {
                result: { status: "conflict" as const },
                mutated: false,
              };
            }

            if (
              !Number.isSafeInteger(input.startsAtMs) ||
              !Number.isSafeInteger(input.endsAtMs) ||
              input.startsAtMs >= input.endsAtMs
            ) {
              return {
                result: {
                  status: "refused" as const,
                  reason: "invalid_period",
                },
                mutated: false,
              };
            }

            if (input.toUserId === input.fromUserId) {
              await auditDenial(repos, input.workspaceId, input.fromUserId, "approval.delegate", "invalid_target", { toUserId: input.toUserId });
              return {
                result: {
                  status: "refused" as const,
                  reason: "invalid_target",
                },
                mutated: false,
              };
            }

            const toMembership = await findActiveWorkspaceMembership(
              repos,
              input.workspaceId,
              input.toUserId,
            );
            if (!toMembership) {
              await auditDenial(repos, input.workspaceId, input.fromUserId, "approval.delegate", "invalid_target", { toUserId: input.toUserId });
              return {
                result: {
                  status: "refused" as const,
                  reason: "invalid_target",
                },
                mutated: false,
              };
            }

            const nowIso = deps.clock.now().toISOString();
            const delegationId = deps.idGenerator.next("adg");
            await repos.workflowApprovals.createDelegation({
              id: delegationId,
              workspaceId: input.workspaceId,
              fromUserId: input.fromUserId,
              toUserId: input.toUserId,
              startsAtMs: input.startsAtMs,
              endsAtMs: input.endsAtMs,
              requestKey: input.requestKey,
              createdAt: nowIso,
            });

            await repos.outbox.append({
              id: deps.idGenerator.next("out"),
              eventId: deps.idGenerator.next("evt"),
              schemaVersion: 1,
              workspaceId: input.workspaceId,
              projectId: null,
              eventType: APPROVAL_DELEGATION_CREATED_EVENT_TYPE,
              action: "approval.delegation.create",
              outcome: "succeeded",
              actorUserId: input.fromUserId,
              actorType: "user",
              channel: "web",
              targetType: "approval_delegation",
              targetId: delegationId,
              reasonCode: null,
              payload: {
                delegationId,
                from: input.fromUserId,
                to: input.toUserId,
                startsAt: input.startsAtMs,
                endsAt: input.endsAtMs,
              },
              occurredAt: nowIso,
            });

            return {
              result: {
                status: "delegated" as const,
                delegationId,
                replayed: false,
              },
              mutated: true,
            };
          });
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Approval delegation idempotency retry budget exceeded");
    },

    async revokeApprovalDelegation(
      input: WorkflowRevokeDelegationInput,
    ): Promise<WorkflowRevokeDelegationOutcome> {
      return runMutatingTx<WorkflowRevokeDelegationOutcome>(async (repos) => {
        const delegation =
          await repos.workflowApprovals.findDelegationByWorkspaceAndIdForUpdate(
            input.workspaceId,
            input.delegationId,
          );
        if (!delegation) {
          return {
            result: { status: "refused" as const, reason: "not_found" },
            mutated: false,
          };
        }

        const actorMembership = await findActiveWorkspaceMembership(
          repos,
          input.workspaceId,
          input.actorUserId,
        );
        if (!actorMembership || delegation.fromUserId !== input.actorUserId) {
          await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.revoke", "forbidden", { delegationId: input.delegationId });
          return {
            result: { status: "refused" as const, reason: "forbidden" },
            mutated: false,
          };
        }

        if (delegation.revokedAtMs !== null) {
          return {
            result: { status: "revoked" as const, replayed: true },
            mutated: false,
          };
        }

        const nowMs = deps.clock.now().getTime();
        const nowIso = new Date(nowMs).toISOString();
        await repos.workflowApprovals.revokeDelegation({
          workspaceId: input.workspaceId,
          delegationId: delegation.id,
          revokedAtMs: nowMs,
        });
        await repos.users.deleteOooDelegationLinksByDelegationIds?.([
          delegation.id,
        ]);

        await repos.outbox.append({
          id: deps.idGenerator.next("out"),
          eventId: deps.idGenerator.next("evt"),
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          projectId: null,
          eventType: APPROVAL_DELEGATION_REVOKED_EVENT_TYPE,
          action: "approval.delegation.revoke",
          outcome: "succeeded",
          actorUserId: input.actorUserId,
          actorType: "user",
          channel: "web",
          targetType: "approval_delegation",
          targetId: delegation.id,
          reasonCode: null,
          payload: {
            delegationId: delegation.id,
            from: delegation.fromUserId,
            to: delegation.toUserId,
            revokedAt: nowMs,
          },
          occurredAt: nowIso,
        });

        return {
          result: { status: "revoked" as const, replayed: false },
          mutated: true,
        };
      });
    },

    async cancelApprovalByActor(
      input: WorkflowCancelTaskInput,
    ): Promise<WorkflowCancelTaskOutcome> {
      return runMutatingTx<WorkflowCancelTaskOutcome>(
        async (repos, notifyWorkspace) => {
          const approval = await repos.workflowApprovals.lockByWorkspaceAndId(
            input.workspaceId,
            input.requestId,
          );
          if (!approval) {
            return {
              result: { status: "denied" as const, reason: "not_found" },
              mutated: false,
            };
          }

          const linkedOp = approval.operationId
            ? await repos.approvalOperations.findByWorkspaceAndId(
                input.workspaceId,
                approval.operationId,
              )
            : null;
          const active = await isUserActiveForOperation(
            repos,
            input.workspaceId,
            input.actorUserId,
            linkedOp,
            approval.taskId,
          );
          if (!active || input.actorUserId !== approval.requestedBy) {
            await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.cancel", "forbidden", { requestId: input.requestId });
            return {
              result: { status: "denied" as const, reason: "forbidden" },
              mutated: false,
            };
          }

          const nowMs = deps.clock.now().getTime();
          if (
            approval.status === "pending" &&
            approval.dueAtMs !== null &&
            approval.dueAtMs !== undefined &&
            nowMs >= approval.dueAtMs
          ) {
            await commitTerminalInTx(
              repos,
              notifyWorkspace,
              approval,
              "expired",
              null,
              nowMs,
              {
                action: "approval.expire",
              },
            );
            return {
              result: {
                status: "alreadyTerminal" as const,
                result: "expired" as const,
              },
              mutated: true,
            };
          }

          if (approval.status !== "pending") {
            const terminalResult = toWorkflowApprovalResult(approval.status)!;
            return {
              result: {
                status: "alreadyTerminal" as const,
                result: terminalResult,
              },
              mutated: false,
            };
          }

          await commitTerminalInTx(
            repos,
            notifyWorkspace,
            approval,
            "canceled",
            input.actorUserId,
            nowMs,
            { action: "approval.cancel" },
          );
          return {
            result: { status: "canceled" as const },
            mutated: true,
          };
        },
      );
    },

    /**
     * Expires all overdue workflow approvals in a single atomic transaction
     * (all-or-nothing per sweep). Invoked by Prood's shared worker scheduler.
     */
    async runExpirySweep(): Promise<number> {
      return runMutatingTx<number>(async (repos, notifyWorkspace) => {
        if (!repos.workflowApprovals) {
          return { result: 0, mutated: false };
        }
        const nowMs = deps.clock.now().getTime();
        const due = await repos.workflowApprovals.listPendingDueForUpdate(nowMs);
        if (due.length === 0) {
          return { result: 0, mutated: false };
        }
        for (const approval of due) {
          await commitTerminalInTx(
            repos,
            notifyWorkspace,
            approval,
            "expired",
            null,
            nowMs,
            {
              action: "approval.expire",
            },
          );
        }
        return { result: due.length, mutated: true };
      });
    },

    async getApprovalProgress(
      workspaceId: WorkspaceId,
      requestId: string,
    ): Promise<WorkflowApprovalProgress | null> {
      return runRead(async (repos) => {
        const snapshot = await repos.workflowApprovals.findProgressSnapshot(
          workspaceId,
          requestId,
        );
        if (!snapshot || !snapshot.approval.operationId) {
          return null;
        }
        return {
          requestId: snapshot.approval.id,
          operationId: snapshot.approval.operationId,
          taskId: snapshot.approval.taskId,
          status: snapshot.approval.status,
          mode: snapshot.approval.approvalMode ?? "single",
          dueAtMs: snapshot.approval.dueAtMs ?? null,
          assignees: snapshot.assignees,
          answers: snapshot.answers.map((entry) => ({
            actorUserId: entry.actorUserId,
            answer: entry.answer,
            seq: entry.seq,
            createdAt: entry.createdAt,
          })),
          receipt: snapshot.receipt
            ? toReceiptView(snapshot.receipt)
            : undefined,
        };
      });
    },

    async getReceipt(
      workspaceId: WorkspaceId,
      requestId: string,
    ): Promise<WorkflowApprovalReceipt | undefined> {
      return runRead(async (repos) => {
        const record =
          await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
            workspaceId,
            requestId,
          );
        return record ? toReceiptView(record) : undefined;
      });
    },

    async listDecisionEvents(
      workspaceId: WorkspaceId,
    ): Promise<WorkflowApprovalDecisionEvent[]> {
      return runRead(async (repos) => {
        const events =
          await repos.workflowApprovals.listDecisionOutboxEvents(workspaceId);
        const result: WorkflowApprovalDecisionEvent[] = [];
        for (const event of events) {
          const decision = parseDecisionEventFromPayload(event.payload);
          if (decision) {
            result.push({
              organization: workspaceId,
              eventId: event.eventId,
              decision,
            });
          }
        }
        return result;
      });
    },

    async executeOperation(
      command: WorkflowExecuteCommand,
    ): Promise<WorkflowExecuteOutcome> {
      if (
        !isValidWorkflowApprovalId(command.commandId) ||
        !isValidWorkflowApprovalId(command.operationId)
      ) {
        return { status: "rejected", reason: "not_found" };
      }

      const workspaceId = command.tenantId as WorkspaceId;
      const actorUserId = command.actor as UserId;
      const fingerprint = canonicalExecuteCommandFingerprint({
        operationId: command.operationId,
        expectedRecordVersion: command.expectedRecordVersion,
        receiptRef: command.receiptRef ?? null,
      });

      const replayOutcome = (rawJson: string): WorkflowExecuteOutcome => {
        const parsed = JSON.parse(rawJson) as WorkflowExecuteOutcome;
        return "replayed" in parsed
          ? { ...parsed, replayed: true }
          : { ...parsed };
      };
      await deps.auditBackpressure?.enforceOrThrow("approval.operation.execute");

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<WorkflowExecuteOutcome>(
            async (repos, notifyWorkspace) => {
              const membership =
                await repos.memberships.findByWorkspaceAndUser(
                  workspaceId,
                  actorUserId,
                );
              if (!membership) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.execute", "forbidden", { operationId: command.operationId, receiptRef: command.receiptRef });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              const stored = await repos.approvalOperations.findCommandResult(
                workspaceId,
                "execute",
                command.commandId,
              );
              if (stored) {
                if (stored.fingerprint !== fingerprint) {
                  return {
                    result: { status: "rejected" as const, reason: "conflict" },
                    mutated: false,
                  };
                }
                const storedOp =
                  await repos.approvalOperations.findByWorkspaceAndId(
                    workspaceId,
                    stored.operationId,
                  );
                if (storedOp) {
                  const canAccess = await isUserActiveForOperation(
                    repos,
                    workspaceId,
                    actorUserId,
                    storedOp,
                    storedOp.taskId,
                  );
                  if (!canAccess) {
                    await auditDenial(repos, workspaceId, actorUserId, "operation.execute", "forbidden", { operationId: command.operationId, taskId: storedOp.taskId, receiptRef: command.receiptRef });
                    return {
                      result: {
                        status: "rejected" as const,
                        reason: "forbidden",
                      },
                      mutated: false,
                    };
                  }
                }
                return {
                  result: replayOutcome(stored.outcomeJson),
                  mutated: false,
                };
              }

              const nowMs = deps.clock.now().getTime();
              const nowIso = new Date(nowMs).toISOString();

              const saveAndRefuse = async (
                reason: WorkflowRejectReason,
              ): Promise<{
                result: WorkflowExecuteOutcome;
                mutated: boolean;
              }> => {
                const outcome: WorkflowExecuteOutcome = {
                  status: "rejected",
                  reason,
                };
                await repos.approvalOperations.saveCommandResult({
                  workspaceId,
                  commandType: "execute",
                  commandId: command.commandId,
                  operationId: command.operationId,
                  fingerprint,
                  outcomeJson: JSON.stringify(outcome),
                  createdAt: nowIso,
                });
                return { result: outcome, mutated: true };
              };

              const operation =
                await repos.approvalOperations.findByWorkspaceAndIdForUpdate(
                  workspaceId,
                  command.operationId,
                );
              if (
                !operation ||
                operation.operationType === WORKFLOW_OPERATION_TYPES.changeSet
              ) {
                return saveAndRefuse("not_found");
              }

              const task = await repos.tasks.findById(operation.taskId, true);
              if (
                !task ||
                task.workspaceId !== workspaceId ||
                task.deletedAt !== null
              ) {
                return saveAndRefuse("not_found");
              }

              const resolved = await resolveTaskEffectiveProject(repos, task);
              if (!resolved || resolved.project.workspaceId !== workspaceId) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.execute", "forbidden", { operationId: command.operationId, taskId: task.id, receiptRef: command.receiptRef });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }
              const role = await resolveActorProjectRole(
                repos,
                actorUserId,
                resolved.project,
              );
              const writeAuthz = await workRuntime.evaluateProjectAuthz(
                repos,
                { userId: actorUserId, actorType: "user", channel: "api" },
                resolved.project,
                {
                  resourceType: "task",
                  resourceId: task.id,
                  resourceVersion: task.version,
                  action: "write",
                  legacyAllowed: canWriteProjectTasks(role),
                  entryPoint: "worker",
                },
              );
              if (!writeAuthz.allowed) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.execute", "forbidden", { operationId: command.operationId, taskId: task.id, receiptRef: command.receiptRef });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              if (operation.state === "committed") {
                return saveAndRefuse("already_committed");
              }
              if (operation.state === "canceled") {
                return saveAndRefuse("operation_canceled");
              }
              if (operation.state === "stale") {
                return saveAndRefuse("stale_subject");
              }

              try {
                deps.faultHooks?.receiptLookup?.();
              } catch {
                return {
                  result: { status: "retryable" as const },
                  mutated: false,
                };
              }

              const approval = await findPrimaryApprovalForOperation(
                repos,
                workspaceId,
                operation.id,
              );
              const receipt = approval
                ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                    workspaceId,
                    approval.id,
                  )
                : null;

              if (
                command.receiptRef !== undefined &&
                command.receiptRef !== receipt?.id
              ) {
                return saveAndRefuse("receipt_mismatch");
              }
              if (!approval) {
                return saveAndRefuse("missing_receipt");
              }
              if (approval.status !== "approved" || !receipt) {
                return saveAndRefuse("not_approved");
              }
              if (
                receipt.operationId !== operation.id ||
                receipt.purpose !== operation.purpose ||
                receipt.resourceId !== operation.taskId ||
                receipt.subjectContentVersion !== operation.subjectContentVersion
              ) {
                return saveAndRefuse("receipt_mismatch");
              }

              const currentSubjectVersion = task.subjectContentVersion ?? 1;
              if (
                currentSubjectVersion !== operation.subjectContentVersion ||
                task.dueOn !== operation.previousDueOn
              ) {
                await repos.approvalOperations.updateState({
                  workspaceId,
                  operationId: operation.id,
                  state: "stale",
                  updatedAt: nowIso,
                });
                return saveAndRefuse("stale_subject");
              }

              if (task.version !== command.expectedRecordVersion) {
                return saveAndRefuse("stale_version");
              }

              if (!isValidTaskDateRange(task.startOn, operation.requestedDueOn)) {
                return saveAndRefuse("conflict");
              }

              await deps.faultHooks?.beforeApplyWrite?.();

              const updatedTask = await repos.tasks.update(task.id, {
                dueOn: operation.requestedDueOn,
                bumpSubjectContentVersion: true,
                updatedAt: nowIso,
              });
              if (!updatedTask) {
                return saveAndRefuse("not_found");
              }

              await repos.approvalOperations.updateState({
                workspaceId,
                operationId: operation.id,
                state: "committed",
                updatedAt: nowIso,
              });

              const dueChangedEventId = deps.idGenerator.next("evt");
              await repos.outbox.append({
                id: deps.idGenerator.next("out"),
                eventId: dueChangedEventId,
                schemaVersion: 1,
                workspaceId,
                projectId: resolved.project.id,
                eventType: DUE_DATE_CHANGED_EVENT_TYPE,
                action: "operation.execute",
                outcome: "succeeded",
                actorUserId,
                actorType: "user",
                channel: "web",
                targetType: "task",
                targetId: task.id,
                reasonCode: null,
                payload: {
                  eventSchemaVersion: 1,
                  resourceType: "task",
                  resourceId: task.id,
                  recordVersion: updatedTask.version,
                  operationId: operation.id,
                  causationId: command.commandId,
                  correlationId: operation.id,
                  occurredAtMs: nowMs,
                  previousDueOn: operation.previousDueOn,
                  dueOn: operation.requestedDueOn,
                },
                occurredAt: nowIso,
              });

              await appendRealtimeInTx(repos, notifyWorkspace, {
                workspaceId,
                projectId: resolved.project.id,
                eventType: "task.updated",
                targetType: "task",
                targetId: task.id,
                payload: {
                  taskId: task.id,
                  taskVersion: updatedTask.version,
                },
                occurredAt: nowIso,
              });

              if (updatedTask.dueOn !== task.dueOn) {
                await notifyTaskFollowersInTx(repos, deps, {
                  workspaceId,
                  project: resolved.project,
                  task: {
                    id: updatedTask.id,
                    version: updatedTask.version,
                    title: updatedTask.title,
                    dueOn: updatedTask.dueOn,
                  },
                  actor: {
                    userId: actorUserId,
                    actorType: "user",
                    channel: "web",
                  },
                  kind: "due_changed",
                  emailKind: null,
                  title: `Due date changed: ${updatedTask.title}`,
                  bodyPreview: updatedTask.dueOn ?? "",
                  sourceEventId: dueChangedEventId,
                  entryPoint: "web",
                });
              }

              const outcome: WorkflowExecuteOutcome = {
                status: "committed",
                recordVersion: updatedTask.version,
                replayed: false,
              };
              await repos.approvalOperations.saveCommandResult({
                workspaceId,
                commandType: "execute",
                commandId: command.commandId,
                operationId: operation.id,
                fingerprint,
                outcomeJson: JSON.stringify(outcome),
                createdAt: nowIso,
              });

              return { result: outcome, mutated: true };
            },
          );
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Execute command idempotency retry budget exceeded");
    },

    async cancelOperation(
      command: WorkflowCancelOperationCommand,
    ): Promise<WorkflowCancelOperationOutcome> {
      if (
        !isValidWorkflowApprovalId(command.commandId) ||
        !isValidWorkflowApprovalId(command.operationId)
      ) {
        return { status: "rejected", reason: "not_found" };
      }

      const workspaceId = command.tenantId as WorkspaceId;
      const actorUserId = command.actor as UserId;
      const fingerprint = canonicalCancelOperationFingerprint({
        operationId: command.operationId,
        reason: command.reason,
      });

      const replayOutcome = (
        rawJson: string,
      ): WorkflowCancelOperationOutcome => {
        const parsed = JSON.parse(rawJson) as WorkflowCancelOperationOutcome;
        return "replayed" in parsed
          ? { ...parsed, replayed: true }
          : { ...parsed };
      };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<WorkflowCancelOperationOutcome>(
            async (repos, notifyWorkspace) => {
              const membership =
                await repos.memberships.findByWorkspaceAndUser(
                  workspaceId,
                  actorUserId,
                );
              if (!membership) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.cancel", "forbidden", { operationId: command.operationId });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              const stored = await repos.approvalOperations.findCommandResult(
                workspaceId,
                "cancel",
                command.commandId,
              );
              if (stored) {
                if (stored.fingerprint !== fingerprint) {
                  return {
                    result: { status: "rejected" as const, reason: "conflict" },
                    mutated: false,
                  };
                }
                const storedOp =
                  await repos.approvalOperations.findByWorkspaceAndId(
                    workspaceId,
                    stored.operationId,
                  );
                if (storedOp) {
                  const canAccess = await isUserActiveForOperation(
                    repos,
                    workspaceId,
                    actorUserId,
                    storedOp,
                    storedOp.taskId,
                  );
                  if (!canAccess) {
                    await auditDenial(repos, workspaceId, actorUserId, "operation.cancel", "forbidden", { operationId: command.operationId });
                    return {
                      result: {
                        status: "rejected" as const,
                        reason: "forbidden",
                      },
                      mutated: false,
                    };
                  }
                }
                return {
                  result: replayOutcome(stored.outcomeJson),
                  mutated: false,
                };
              }

              const operation =
                await repos.approvalOperations.findByWorkspaceAndIdForUpdate(
                  workspaceId,
                  command.operationId,
                );
              if (!operation) {
                return {
                  result: { status: "rejected" as const, reason: "not_found" },
                  mutated: false,
                };
              }

              const activeForOp = await isUserActiveForOperation(
                repos,
                workspaceId,
                actorUserId,
                operation,
                operation.taskId,
              );
              if (!activeForOp) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.cancel", "forbidden", { operationId: command.operationId });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              if (
                command.reason === "withdrawn" &&
                actorUserId !== operation.requesterUserId
              ) {
                await auditDenial(repos, workspaceId, actorUserId, "operation.cancel", "forbidden", { operationId: command.operationId });
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              const nowMs = deps.clock.now().getTime();
              const nowIso = new Date(nowMs).toISOString();

              const saveAndReturn = async (
                outcome: WorkflowCancelOperationOutcome,
              ): Promise<{
                result: WorkflowCancelOperationOutcome;
                mutated: boolean;
              }> => {
                await repos.approvalOperations.saveCommandResult({
                  workspaceId,
                  commandType: "cancel",
                  commandId: command.commandId,
                  operationId: operation.id,
                  fingerprint,
                  outcomeJson: JSON.stringify(outcome),
                  createdAt: nowIso,
                });
                return { result: outcome, mutated: true };
              };

              if (operation.state === "committed") {
                return saveAndReturn({ status: "alreadyCommitted" });
              }
              if (operation.state === "canceled") {
                return saveAndReturn({ status: "canceled", replayed: true });
              }

              const foundApproval = await findPrimaryApprovalForOperation(
                repos,
                workspaceId,
                operation.id,
              );
              const approval = foundApproval
                ? await repos.workflowApprovals.lockByWorkspaceAndId(
                    workspaceId,
                    foundApproval.id,
                  )
                : null;

              const overdue =
                approval !== null &&
                approval.status === "pending" &&
                approval.dueAtMs !== null &&
                approval.dueAtMs !== undefined &&
                nowMs >= approval.dueAtMs;

              if (command.reason !== "withdrawn") {
                const effectiveResult = overdue
                  ? "expired"
                  : approval
                    ? toWorkflowApprovalResult(approval.status)
                    : null;
                if (effectiveResult !== command.reason) {
                  if (overdue && approval) {
                    await commitTerminalInTx(
                      repos,
                      notifyWorkspace,
                      approval,
                      "expired",
                      null,
                      nowMs,
                      { action: "approval.expire" },
                    );
                  }
                  return saveAndReturn({
                    status: "rejected",
                    reason: "receipt_mismatch",
                  });
                }
              }

              if (overdue && approval) {
                await commitTerminalInTx(
                  repos,
                  notifyWorkspace,
                  approval,
                  "expired",
                  null,
                  nowMs,
                  { action: "approval.expire" },
                );
              } else if (approval && approval.status === "pending") {
                await commitTerminalInTx(
                  repos,
                  notifyWorkspace,
                  approval,
                  "canceled",
                  actorUserId,
                  nowMs,
                  { action: "approval.cancel" },
                );
              }

              await repos.approvalOperations.updateState({
                workspaceId,
                operationId: operation.id,
                state: "canceled",
                updatedAt: nowIso,
              });

              const task = await repos.tasks.findById(operation.taskId);
              const { projectId } = await resolveTaskProjectId(
                repos,
                workspaceId,
                operation.taskId,
              );

              await repos.outbox.append({
                id: deps.idGenerator.next("out"),
                eventId: deps.idGenerator.next("evt"),
                schemaVersion: 1,
                workspaceId,
                projectId,
                eventType: OPERATION_CANCELED_EVENT_TYPE,
                action: "operation.cancel",
                outcome: "succeeded",
                actorUserId,
                actorType: "user",
                channel: "web",
                targetType: "operation",
                targetId: operation.id,
                reasonCode: command.reason,
                payload: {
                  eventSchemaVersion: 1,
                  resourceType: operation.resourceType ?? "task",
                  resourceId: operation.resourceId ?? operation.taskId,
                  recordVersion: task?.version ?? 1,
                  operationId: operation.id,
                  causationId: command.commandId,
                  correlationId: operation.id,
                  occurredAtMs: nowMs,
                  reason: command.reason,
                },
                occurredAt: nowIso,
              });

              return saveAndReturn({ status: "canceled", replayed: false });
            },
          );
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Cancel operation idempotency retry budget exceeded");
    },

    async getCommandResult(input: {
      workspaceId: WorkspaceId;
      actorUserId: UserId;
      commandType: WorkflowCommandType;
      commandId: string;
    }): Promise<
      | WorkflowExecuteOutcome
      | WorkflowCancelOperationOutcome
      | { status: "rejected"; reason: "forbidden" | "not_found" }
    > {
      return deps.uow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          input.workspaceId,
          input.actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.command.read", "forbidden", {});
          return { status: "rejected" as const, reason: "forbidden" as const };
        }
        const stored = await repos.approvalOperations.findCommandResult(
          input.workspaceId,
          input.commandType,
          input.commandId,
        );
        if (!stored) {
          return { status: "rejected" as const, reason: "not_found" as const };
        }
        const storedOp = await repos.approvalOperations.findByWorkspaceAndId(
          input.workspaceId,
          stored.operationId,
        );
        if (storedOp) {
          const canAccess = await isUserActiveForTask(
            repos,
            input.workspaceId,
            input.actorUserId,
            storedOp.taskId,
          );
          if (!canAccess) {
            await auditDenial(repos, input.workspaceId, input.actorUserId, "approval.command.read", "forbidden",
              { operationId: stored.operationId, taskId: storedOp.taskId });
            return {
              status: "rejected" as const,
              reason: "forbidden" as const,
            };
          }
        }
        const parsed = JSON.parse(stored.outcomeJson) as
          | WorkflowExecuteOutcome
          | WorkflowCancelOperationOutcome;
        return "replayed" in parsed
          ? { ...parsed, replayed: true }
          : { ...parsed };
      });
    },

    async listBusinessEvents(
      workspaceId: WorkspaceId,
    ): Promise<WorkflowBusinessEvent[]> {
      return runRead(async (repos) => {
        const events =
          await repos.approvalOperations.listBusinessOutboxEvents(workspaceId);
        const result: WorkflowBusinessEvent[] = [];
        for (const event of events) {
          const p = event.payload;
          if (
            typeof p.resourceType === "string" &&
            typeof p.resourceId === "string" &&
            typeof p.recordVersion === "number" &&
            typeof p.operationId === "string" &&
            typeof p.causationId === "string" &&
            typeof p.correlationId === "string"
          ) {
            result.push({
              tenantId: workspaceId,
              eventId: event.eventId,
              eventType: event.eventType,
              eventSchemaVersion:
                typeof p.eventSchemaVersion === "number"
                  ? p.eventSchemaVersion
                  : event.schemaVersion,
              resourceType: p.resourceType,
              resourceId: p.resourceId,
              recordVersion: p.recordVersion,
              operationId: p.operationId,
              causationId: p.causationId,
              correlationId: p.correlationId,
              occurredAt:
                typeof p.occurredAtMs === "number"
                  ? p.occurredAtMs
                  : Date.parse(event.occurredAt),
            });
          }
        }
        return result;
      });
    },

    /** Trusted in-process host only. Authorize current access in a read
     * transaction, then compare archived facts outside that transaction. */
    async verifyDraflowDecision(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      host: DraflowDecisionReader,
      runId: string,
      revision?: number,
    ): Promise<DraflowDecisionComparison> {
      const missing = { status: "unavailable", reason: "missing" } as const;
      const userId = actor.userId;
      if (
        actor.actorType !== "user" || !userId || actor.channel === "mcp" ||
        host.organization !== workspaceId || !runId ||
        (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1))
      ) return missing;

      const original = await runRead(async (repos) => {
        const membership = await findActiveWorkspaceMembership(repos, workspaceId, userId);
        if (membership?.role !== "admin") return;
        const evaluator = deps.authzEvaluator;
        if (evaluator && evaluator.getMode() !== "off" &&
            !evaluateWorkspaceAdminAudit(evaluator, actor, workspaceId, "read").allowed) return;
        const receipt = host.receipt(runId);
        if (!receipt?.eventKey) return;
        const json = await repos.workflowDeliveries.findConfirmedRunPayload(
          workspaceId, receipt.eventKey, runId,
        );
        if (!json) return;
        let payload: WorkflowOperationRequestedPayload;
        try {
          payload = normalizeWorkflowOperationRequestedPayload(JSON.parse(json));
        } catch {
          return;
        }
        if (payload.tenantId !== workspaceId || typeof payload.operationId !== "string") return;
        const operation = await repos.approvalOperations.findByWorkspaceAndId(
          workspaceId, payload.operationId,
        );
        if (!operation || operation.operationType !== payload.operationType) return;
        if (await isUserActiveForOperation(repos, workspaceId, userId, operation, operation.taskId)) {
          return receipt.revision;
        }
      });
      if (original === undefined) return missing;

      const result = await host.replayDecision(runId, revision);
      if (result.status === "unavailable") {
        return { status: result.status, reason: result.reason };
      }
      if (result.revision !== original || result.comparedRevision !== (revision ?? original)) {
        return { status: "unavailable", reason: "integrity" };
      }
      return {
        status: result.status,
        revision: result.revision,
        comparedRevision: result.comparedRevision,
        differences: result.differences.map(({ nodeId, runIndex, field }) => ({
          nodeId, runIndex, field,
        })),
      };
    },

    async claimWorkflowDelivery(input: {
      workspaceId: WorkspaceId;
      leaseToken: string;
      leaseMs: number;
    }): Promise<WorkflowDeliveryItem | undefined> {
      if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw new RangeError("Invalid delivery lease");
      }
      if (!input.leaseToken || input.leaseToken.trim() === "") {
        throw new RangeError("Invalid lease token");
      }
      const nowMs = deps.clock.now().getTime();
      const claimed = await deps.uow.run((repos) =>
        repos.workflowDeliveries.claimNext({
          workspaceId: input.workspaceId,
          leaseToken: input.leaseToken,
          nowMs,
          leaseExpiresAtMs: nowMs + input.leaseMs,
        }),
      );
      if (!claimed) {
        return undefined;
      }
      if (claimed.eventType === OPERATION_REQUESTED_DELIVERY_EVENT_TYPE) {
        return {
          deliveryId: claimed.id,
          eventId: claimed.eventId,
          attempt: claimed.attempt,
          eventType: OPERATION_REQUESTED_DELIVERY_EVENT_TYPE,
          payload: normalizeWorkflowOperationRequestedPayload(
            JSON.parse(claimed.payloadJson) as Record<string, unknown>,
          ),
        };
      }
      return {
        deliveryId: claimed.id,
        eventId: claimed.eventId,
        attempt: claimed.attempt,
        eventType: APPROVAL_DECISION_EVENT_TYPE,
        payload: JSON.parse(
          claimed.payloadJson,
        ) as WorkflowApprovalDecisionEvent,
      };
    },

    async confirmWorkflowDelivery(input: {
      workspaceId: WorkspaceId;
      deliveryId: string;
      leaseToken: string;
      receipt: string;
    }): Promise<boolean> {
      const confirmedAt = deps.clock.now().toISOString();
      return deps.uow.run((repos) =>
        repos.workflowDeliveries.confirm({
          workspaceId: input.workspaceId,
          deliveryId: input.deliveryId,
          leaseToken: input.leaseToken,
          receipt: input.receipt,
          confirmedAt,
        }),
      );
    },

    createHostCommandPort(workspaceId: WorkspaceId): DraflowHostCommandPort {
      const replayPortOutcome = (rawJson: string): DraflowHostCommandOutcome => {
        const parsed = JSON.parse(rawJson) as DraflowHostCommandOutcome;
        return parsed.status === "succeeded"
          ? { ...parsed, replayed: true }
          : { ...parsed };
      };

      return {
        async execute(
          command: DraflowHostCommand,
          signal: AbortSignal,
        ): Promise<DraflowHostCommandOutcome> {
          if (signal.aborted) {
            throw new Error("Aborted");
          }
          if (!HOST_PORT_COMMANDS.has(command.type as HostPortCommandType)) {
            return { status: "refused", reason: "unknown_command" };
          }
          const commandType = command.type as HostPortCommandType;
          if (!isValidWorkflowApprovalId(command.commandId)) {
            return { status: "refused", reason: "invalid_input" };
          }
          const fingerprint = JSON.stringify([
            command.operationId,
            canonicalizeJson(command.input),
          ]);

          const rebalancedKeys = new Set<string>();
          let idempotencyRetries = 0;
          const maxAttempts = 5 + MAX_AGENT_CHANGE_SET_SIZE;
          for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
            try {
              return await runMutatingTx<DraflowHostCommandOutcome>(
                async (repos, notifyWorkspace) => {
                  const workspace =
                    await repos.workspaces.findById(workspaceId);
                  if (!workspace) {
                    return {
                      result: { status: "refused" as const, reason: "not_found" },
                      mutated: false,
                    };
                  }

                  const stored = await repos.workflowCommands.findResult(
                    workspaceId,
                    commandType,
                    command.commandId,
                  );
                  if (stored) {
                    if (stored.fingerprint !== fingerprint) {
                      return {
                        result: {
                          status: "refused" as const,
                          reason: "conflict",
                        },
                        mutated: false,
                      };
                    }
                    return {
                      result: replayPortOutcome(stored.outcomeJson),
                      mutated: false,
                    };
                  }

                  const nowMs = deps.clock.now().getTime();
                  const nowIso = new Date(nowMs).toISOString();

                  const saveOutcome = async (
                    outcome: DraflowHostCommandOutcome,
                  ): Promise<{
                    result: DraflowHostCommandOutcome;
                    mutated: boolean;
                  }> => {
                    await repos.workflowCommands.saveResult({
                      workspaceId,
                      commandType,
                      commandId: command.commandId,
                      operationId: command.operationId,
                      fingerprint,
                      outcomeJson: JSON.stringify(outcome),
                      createdAt: nowIso,
                    });
                    return { result: outcome, mutated: true };
                  };

                  const operation =
                    await repos.approvalOperations.findByWorkspaceAndIdForUpdate(
                      workspaceId,
                      command.operationId,
                    );
                  if (!operation) {
                    return saveOutcome({
                      status: "refused",
                      reason: "not_found",
                    });
                  }

                  if (commandType === "apply") {
                    if (
                      !isPlainRecord(command.input) ||
                      Object.keys(command.input).length > 0
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "invalid_input",
                      });
                    }
                    const actorUserId = operation.requesterUserId;
                    const membership =
                      await repos.memberships.findByWorkspaceAndUser(
                        workspaceId,
                        actorUserId,
                      );
                    if (!membership) {
                      await auditDenial(repos, workspaceId, actorUserId, "approval.operation.execute", "forbidden",
                        { operationId: command.operationId, taskId: operation.taskId }, "system");
                      return saveOutcome({
                        status: "refused",
                        reason: "forbidden",
                      });
                    }
                    if (deps.auditBackpressure) {
                      const blocked = await deps.auditBackpressure.assertAllowed(
                        "approval.operation.execute",
                        { outbox: repos.outbox },
                      );
                      if (blocked) {
                        return {
                          result: { status: "retryable" as const },
                          mutated: false,
                        };
                      }
                    }

                    if (
                      operation.operationType ===
                      WORKFLOW_OPERATION_TYPES.changeSet
                    ) {
                      const changeRows =
                        await repos.approvalOperations.listChangesByOperation(
                          workspaceId,
                          operation.id,
                        );
                      const snapshotRecord = operation.immutableSnapshotRef
                        ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
                            workspaceId,
                            operation.immutableSnapshotRef,
                          )
                        : null;
                      const snapshot = snapshotRecord
                        ? parseSnapshotRecord(snapshotRecord)
                        : null;
                      const expectedTaskIds = snapshot
                        ? snapshot.payload.changes.map((c) => c.taskId)
                        : null;
                      if (
                        changeRows.length === 0 ||
                        !expectedTaskIds ||
                        expectedTaskIds.length !== changeRows.length
                      ) {
                        return saveOutcome({
                          status: "refused",
                          reason: "not_found",
                        });
                      }
                      const presentTaskIds = new Set(
                        changeRows.map((c) => c.taskId),
                      );
                      for (const expectedTaskId of expectedTaskIds) {
                        if (!presentTaskIds.has(expectedTaskId)) {
                          return saveOutcome({
                            status: "refused",
                            reason: "not_found",
                          });
                        }
                      }
                      const taskIdsSorted = changeRows
                        .map((c) => c.taskId)
                        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
                      const taskMap = new Map<
                        TaskPublicId,
                        NonNullable<
                          Awaited<ReturnType<typeof repos.tasks.findById>>
                        >
                      >();
                      const projectMap = new Map<TaskPublicId, ProjectId>();
                      const effectiveProjectMap = new Map<
                        TaskPublicId,
                        NonNullable<
                          Awaited<ReturnType<typeof resolveTaskEffectiveProject>>
                        >["project"]
                      >();
                      for (const tid of taskIdsSorted) {
                        const targetTask = await repos.tasks.findById(tid, true);
                        if (
                          !targetTask ||
                          targetTask.workspaceId !== workspaceId ||
                          targetTask.deletedAt !== null
                        ) {
                          return saveOutcome({
                            status: "refused",
                            reason: "not_found",
                          });
                        }
                        const resolved = await resolveTaskEffectiveProject(
                          repos,
                          targetTask,
                        );
                        if (
                          !resolved ||
                          resolved.project.workspaceId !== workspaceId
                        ) {
                          return saveOutcome({
                            status: "refused",
                            reason: "not_found",
                          });
                        }
                        const role = await resolveActorProjectRole(
                          repos,
                          actorUserId,
                          resolved.project,
                        );
                        const writeAuthz = await workRuntime.evaluateProjectAuthz(
                          repos,
                          { userId: actorUserId, actorType: "user", channel: "system" },
                          resolved.project,
                          {
                            resourceType: "task",
                            resourceId: targetTask.id,
                            resourceVersion: targetTask.version,
                            action: "write",
                            legacyAllowed: canWriteProjectTasks(role),
                            entryPoint: "worker",
                          },
                        );
                        if (!writeAuthz.allowed) {
                          await auditDenial(repos, workspaceId, actorUserId, "approval.operation.execute", "forbidden",
                            { operationId: command.operationId, taskId: targetTask.id, taskIds: taskIdsSorted }, "system");
                          return saveOutcome({
                            status: "refused",
                            reason: "forbidden",
                          });
                        }
                        taskMap.set(tid, targetTask);
                        projectMap.set(tid, resolved.project.id);
                        effectiveProjectMap.set(tid, resolved.project);
                      }

                      if (operation.state === "committed") {
                        return saveOutcome({
                          status: "refused",
                          reason: "already_committed",
                        });
                      }
                      if (operation.state === "canceled") {
                        return saveOutcome({
                          status: "refused",
                          reason: "operation_canceled",
                        });
                      }
                      if (operation.state === "stale") {
                        return saveOutcome({
                          status: "refused",
                          reason: "stale_subject",
                        });
                      }

                      try {
                        deps.faultHooks?.receiptLookup?.();
                      } catch {
                        return {
                          result: { status: "retryable" as const },
                          mutated: false,
                        };
                      }

                      const approval = await findPrimaryApprovalForOperation(
                        repos,
                        workspaceId,
                        operation.id,
                      );
                      const receipt = approval
                        ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                            workspaceId,
                            approval.id,
                          )
                        : null;
                      if (!approval) {
                        return saveOutcome({
                          status: "refused",
                          reason: "missing_receipt",
                        });
                      }
                      if (approval.status !== "approved" || !receipt) {
                        return saveOutcome({
                          status: "refused",
                          reason: "not_approved",
                        });
                      }
                      if (
                        receipt.operationId !== operation.id ||
                        receipt.purpose !== operation.purpose ||
                        receipt.resourceId !==
                          (operation.resourceId ?? operation.id) ||
                        receipt.subjectContentVersion !==
                          operation.subjectContentVersion
                      ) {
                        return saveOutcome({
                          status: "refused",
                          reason: "receipt_mismatch",
                        });
                      }

                      for (const change of changeRows) {
                        const targetTask = taskMap.get(change.taskId)!;
                        const currentVer = targetTask.subjectContentVersion ?? 1;
                        if (
                          currentVer !== change.subjectContentVersion ||
                          (change.hasStatusChange &&
                            targetTask.statusId !== change.previousStatusId) ||
                          (change.hasAssigneeChange &&
                            targetTask.assigneeId !== change.previousAssigneeId) ||
                          (change.hasDueOnChange &&
                            targetTask.dueOn !== change.previousDueOn)
                        ) {
                          await repos.approvalOperations.updateState({
                            workspaceId,
                            operationId: operation.id,
                            state: "stale",
                            updatedAt: nowIso,
                          });
                          return saveOutcome({
                            status: "refused",
                            reason: "stale_subject",
                          });
                        }
                      }

                      for (const change of changeRows) {
                        const targetTask = taskMap.get(change.taskId)!;
                        const effProjectId = projectMap.get(change.taskId)!;
                        if (
                          change.hasStatusChange &&
                          change.requestedStatusId !== null
                        ) {
                          const st = await repos.statuses.findById(
                            change.requestedStatusId,
                          );
                          if (!st || st.projectId !== effProjectId) {
                            return saveOutcome({
                              status: "refused",
                              reason: "conflict",
                            });
                          }
                        }
                        if (
                          change.hasAssigneeChange &&
                          change.requestedAssigneeId !== null
                        ) {
                          const m =
                            await repos.memberships.findByWorkspaceAndUser(
                              workspaceId,
                              change.requestedAssigneeId,
                            );
                          if (!m) {
                            return saveOutcome({
                              status: "refused",
                              reason: "conflict",
                            });
                          }
                        }
                        if (
                          change.hasDueOnChange &&
                          !isValidTaskDateRange(
                            targetTask.startOn,
                            change.requestedDueOn ?? null,
                          )
                        ) {
                          return saveOutcome({
                            status: "refused",
                            reason: "conflict",
                          });
                        }
                      }

                      await deps.faultHooks?.beforeApplyWrite?.();

                      const recordVersions: Record<string, number> = {};
                      for (const change of changeRows) {
                        const beforeTask = taskMap.get(change.taskId)!;
                        const effProjectId = projectMap.get(change.taskId)!;
                        const updatedTask = await repos.tasks.update(
                          change.taskId,
                          {
                            ...(change.hasStatusChange
                              ? { statusId: change.requestedStatusId }
                              : {}),
                            ...(change.hasAssigneeChange
                              ? { assigneeId: change.requestedAssigneeId }
                              : {}),
                            ...(change.hasDueOnChange
                              ? { dueOn: change.requestedDueOn }
                              : {}),
                            bumpSubjectContentVersion: true,
                            updatedAt: nowIso,
                          },
                        );
                        if (!updatedTask) {
                          return saveOutcome({
                            status: "refused",
                            reason: "not_found",
                          });
                        }
                        recordVersions[updatedTask.id] = updatedTask.version;
                        if (change.hasStatusChange || change.hasAssigneeChange) {
                          const taskUpdatedEvent = await repos.outbox.append({
                            id: deps.idGenerator.next("out"),
                            eventId: deps.idGenerator.next("evt"),
                            schemaVersion: 1,
                            workspaceId,
                            projectId: effProjectId,
                            eventType: "task.updated",
                            action: "task.update",
                            outcome: "succeeded",
                            actorUserId,
                            actorType: "user",
                            channel: "system",
                            targetType: "task",
                            targetId: updatedTask.id,
                            reasonCode: null,
                            payload: {
                              schemaVersion: 1,
                              workspaceId,
                              projectId: effProjectId,
                              actorUserId,
                              taskId: updatedTask.id,
                              taskVersion: updatedTask.version,
                              before: {
                                statusId: beforeTask.statusId,
                                assigneeId: beforeTask.assigneeId,
                              },
                              after: {
                                statusId: updatedTask.statusId,
                                assigneeId: updatedTask.assigneeId,
                              },
                              changes: {
                                ...(change.hasStatusChange
                                  ? { statusId: updatedTask.statusId }
                                  : {}),
                                ...(change.hasAssigneeChange
                                  ? { assigneeId: updatedTask.assigneeId }
                                  : {}),
                                ...(change.hasDueOnChange
                                  ? { dueOn: updatedTask.dueOn }
                                  : {}),
                              },
                              operationId: operation.id,
                              agentId: operation.agentId ?? null,
                            },
                            occurredAt: nowIso,
                          });
                          await routeTaskEvent(repos, taskUpdatedEvent);
                        }
                        const effProj = effectiveProjectMap.get(change.taskId)!;
                        const changeSetAppliedEventId =
                          deps.idGenerator.next("evt");
                        await repos.outbox.append({
                          id: deps.idGenerator.next("out"),
                          eventId: changeSetAppliedEventId,
                          schemaVersion: 1,
                          workspaceId,
                          projectId: effProjectId,
                          eventType: CHANGE_SET_APPLIED_EVENT_TYPE,
                          action: "operation.execute",
                          outcome: "succeeded",
                          actorUserId,
                          actorType: "user",
                          channel: "system",
                          targetType: "task",
                          targetId: updatedTask.id,
                          reasonCode: null,
                          payload: {
                            eventSchemaVersion: 1,
                            resourceType: "task",
                            resourceId: updatedTask.id,
                            recordVersion: updatedTask.version,
                            operationId: operation.id,
                            causationId: command.commandId,
                            correlationId: operation.id,
                            occurredAtMs: nowMs,
                            agentId: operation.agentId ?? null,
                          },
                          occurredAt: nowIso,
                        });
                        await appendRealtimeInTx(repos, notifyWorkspace, {
                          workspaceId,
                          projectId: effProjectId,
                          eventType: "task.updated",
                          targetType: "task",
                          targetId: updatedTask.id,
                          payload: {
                            taskId: updatedTask.id,
                            taskVersion: updatedTask.version,
                          },
                          occurredAt: nowIso,
                        });
                        if (
                          change.hasAssigneeChange &&
                          updatedTask.assigneeId !== null &&
                          updatedTask.assigneeId !== beforeTask.assigneeId
                        ) {
                          await autoFollowInTx(repos, {
                            taskId: updatedTask.id,
                            workspaceId,
                            userId: updatedTask.assigneeId,
                            source: "assignee",
                            addedByUserId: actorUserId,
                            nowIso,
                          });
                          if (updatedTask.assigneeId !== actorUserId) {
                            await notifyTaskRecipientsInTx(repos, deps, {
                              workspaceId,
                              project: effProj,
                              task: {
                                id: updatedTask.id,
                                version: updatedTask.version,
                                title: updatedTask.title,
                                dueOn: updatedTask.dueOn,
                              },
                              actor: {
                                userId: actorUserId,
                                actorType: "user",
                                channel: "system",
                              },
                              kind: "task_assigned",
                              emailKind: "task_assigned",
                              recipientUserIds: [updatedTask.assigneeId],
                              title: `Assigned: ${updatedTask.title}`,
                              bodyPreview: updatedTask.title,
                              sourceEventId: changeSetAppliedEventId,
                              entryPoint: "system",
                            });
                          }
                        }
                        if (
                          change.hasDueOnChange &&
                          updatedTask.dueOn !== beforeTask.dueOn
                        ) {
                          await notifyTaskFollowersInTx(repos, deps, {
                            workspaceId,
                            project: effProj,
                            task: {
                              id: updatedTask.id,
                              version: updatedTask.version,
                              title: updatedTask.title,
                              dueOn: updatedTask.dueOn,
                            },
                            actor: {
                              userId: actorUserId,
                              actorType: "user",
                              channel: "system",
                            },
                            kind: "due_changed",
                            emailKind: null,
                            title: `Due date changed: ${updatedTask.title}`,
                            bodyPreview: updatedTask.dueOn ?? "",
                            sourceEventId: changeSetAppliedEventId,
                            entryPoint: "system",
                          });
                        }
                        if (
                          change.hasStatusChange &&
                          updatedTask.statusId !== beforeTask.statusId
                        ) {
                          const changeSetNextStatus = updatedTask.statusId !== null
                            ? await repos.statuses.findById(updatedTask.statusId)
                            : null;
                          await notifyTaskFollowersInTx(repos, deps, {
                            workspaceId,
                            project: effProj,
                            task: {
                              id: updatedTask.id,
                              version: updatedTask.version,
                              title: updatedTask.title,
                            },
                            actor: {
                              userId: actorUserId,
                              actorType: "user",
                              channel: "system",
                            },
                            kind: "status_changed",
                            emailKind: null,
                            title: `Status changed: ${updatedTask.title}`,
                            bodyPreview: changeSetNextStatus?.name ?? "",
                            sourceEventId: changeSetAppliedEventId,
                            entryPoint: "system",
                          });
                        }
                      }

                      await repos.approvalOperations.updateState({
                        workspaceId,
                        operationId: operation.id,
                        state: "committed",
                        updatedAt: nowIso,
                      });

                      return saveOutcome({
                        status: "succeeded",
                        data: {
                          appliedCount: changeRows.length,
                          recordVersions,
                        },
                        replayed: false,
                      });
                    }

                    const task = await repos.tasks.findById(
                      operation.taskId,
                      true,
                    );
                    if (
                      !task ||
                      task.workspaceId !== workspaceId ||
                      task.deletedAt !== null
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "not_found",
                      });
                    }
                    const resolved = await resolveTaskEffectiveProject(
                      repos,
                      task,
                    );
                    if (
                      !resolved ||
                      resolved.project.workspaceId !== workspaceId
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "not_found",
                      });
                    }
                    const role = await resolveActorProjectRole(
                      repos,
                      actorUserId,
                      resolved.project,
                    );
                    const writeAuthz = await workRuntime.evaluateProjectAuthz(
                      repos,
                      { userId: actorUserId, actorType: "user", channel: "system" },
                      resolved.project,
                      {
                        resourceType: "task",
                        resourceId: task.id,
                        resourceVersion: task.version,
                        action: "write",
                        legacyAllowed: canWriteProjectTasks(role),
                        entryPoint: "worker",
                      },
                    );
                    if (!writeAuthz.allowed) {
                      await auditDenial(repos, workspaceId, actorUserId, "approval.operation.execute", "forbidden",
                        { operationId: command.operationId, taskId: task.id }, "system");
                      return saveOutcome({
                        status: "refused",
                        reason: "forbidden",
                      });
                    }

                    if (operation.state === "committed") {
                      return saveOutcome({
                        status: "refused",
                        reason: "already_committed",
                      });
                    }
                    if (operation.state === "canceled") {
                      return saveOutcome({
                        status: "refused",
                        reason: "operation_canceled",
                      });
                    }
                    if (operation.state === "stale") {
                      return saveOutcome({
                        status: "refused",
                        reason: "stale_subject",
                      });
                    }

                    try {
                      deps.faultHooks?.receiptLookup?.();
                    } catch {
                      return {
                        result: { status: "retryable" as const },
                        mutated: false,
                      };
                    }

                    const approval = await findPrimaryApprovalForOperation(
                      repos,
                      workspaceId,
                      operation.id,
                    );
                    const receipt = approval
                      ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                          workspaceId,
                          approval.id,
                        )
                      : null;

                    if (!approval) {
                      return saveOutcome({
                        status: "refused",
                        reason: "missing_receipt",
                      });
                    }
                    if (approval.status !== "approved" || !receipt) {
                      return saveOutcome({
                        status: "refused",
                        reason: "not_approved",
                      });
                    }
                    if (
                      receipt.operationId !== operation.id ||
                      receipt.purpose !== operation.purpose ||
                      receipt.resourceId !== operation.taskId ||
                      receipt.subjectContentVersion !==
                        operation.subjectContentVersion
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "receipt_mismatch",
                      });
                    }

                    const currentSubjectVersion =
                      task.subjectContentVersion ?? 1;
                    if (
                      currentSubjectVersion !==
                        operation.subjectContentVersion ||
                      task.dueOn !== operation.previousDueOn
                    ) {
                      await repos.approvalOperations.updateState({
                        workspaceId,
                        operationId: operation.id,
                        state: "stale",
                        updatedAt: nowIso,
                      });
                      return saveOutcome({
                        status: "refused",
                        reason: "stale_subject",
                      });
                    }

                    if (
                      !isValidTaskDateRange(
                        task.startOn,
                        operation.requestedDueOn,
                      )
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "conflict",
                      });
                    }

                    await deps.faultHooks?.beforeApplyWrite?.();

                    const updatedTask = await repos.tasks.update(task.id, {
                      dueOn: operation.requestedDueOn,
                      bumpSubjectContentVersion: true,
                      updatedAt: nowIso,
                    });
                    if (!updatedTask) {
                      return saveOutcome({
                        status: "refused",
                        reason: "not_found",
                      });
                    }

                    await repos.approvalOperations.updateState({
                      workspaceId,
                      operationId: operation.id,
                      state: "committed",
                      updatedAt: nowIso,
                    });

                    const dueChangedEventId = deps.idGenerator.next("evt");
                    await repos.outbox.append({
                      id: deps.idGenerator.next("out"),
                      eventId: dueChangedEventId,
                      schemaVersion: 1,
                      workspaceId,
                      projectId: resolved.project.id,
                      eventType: DUE_DATE_CHANGED_EVENT_TYPE,
                      action: "operation.execute",
                      outcome: "succeeded",
                      actorUserId,
                      actorType: "user",
                      channel: "system",
                      targetType: "task",
                      targetId: task.id,
                      reasonCode: null,
                      payload: {
                        eventSchemaVersion: 1,
                        resourceType: "task",
                        resourceId: task.id,
                        recordVersion: updatedTask.version,
                        operationId: operation.id,
                        causationId: command.commandId,
                        correlationId: operation.id,
                        occurredAtMs: nowMs,
                        previousDueOn: operation.previousDueOn,
                        dueOn: operation.requestedDueOn,
                      },
                      occurredAt: nowIso,
                    });

                    await appendRealtimeInTx(repos, notifyWorkspace, {
                      workspaceId,
                      projectId: resolved.project.id,
                      eventType: "task.updated",
                      targetType: "task",
                      targetId: task.id,
                      payload: {
                        taskId: task.id,
                        taskVersion: updatedTask.version,
                      },
                      occurredAt: nowIso,
                    });

                    if (updatedTask.dueOn !== task.dueOn) {
                      await notifyTaskFollowersInTx(repos, deps, {
                        workspaceId,
                        project: resolved.project,
                        task: {
                          id: updatedTask.id,
                          version: updatedTask.version,
                          title: updatedTask.title,
                          dueOn: updatedTask.dueOn,
                        },
                        actor: {
                          userId: actorUserId,
                          actorType: "user",
                          channel: "system",
                        },
                        kind: "due_changed",
                        emailKind: null,
                        title: `Due date changed: ${updatedTask.title}`,
                        bodyPreview: updatedTask.dueOn ?? "",
                        sourceEventId: dueChangedEventId,
                        entryPoint: "system",
                      });
                    }

                    return saveOutcome({
                      status: "succeeded",
                      data: { recordVersion: updatedTask.version },
                      replayed: false,
                    });
                  }

                  if (commandType === "close") {
                    const inputKeys = isPlainRecord(command.input)
                      ? Object.keys(command.input)
                      : [];
                    const rawReason = isPlainRecord(command.input)
                      ? command.input.reason
                      : undefined;
                    if (
                      !isPlainRecord(command.input) ||
                      inputKeys.length !== 1 ||
                      typeof rawReason !== "string" ||
                      !HOST_CLOSE_REASONS.has(
                        rawReason as "rejected" | "expired" | "canceled",
                      )
                    ) {
                      return saveOutcome({
                        status: "refused",
                        reason: "invalid_input",
                      });
                    }
                    const reason = rawReason as
                      | "rejected"
                      | "expired"
                      | "canceled";

                    if (operation.state === "committed") {
                      return saveOutcome({
                        status: "refused",
                        reason: "already_committed",
                      });
                    }
                    if (operation.state === "canceled") {
                      return saveOutcome({
                        status: "succeeded",
                        data: {},
                        replayed: false,
                      });
                    }

                    const foundApproval = await findPrimaryApprovalForOperation(
                      repos,
                      workspaceId,
                      operation.id,
                    );
                    const approval = foundApproval
                      ? await repos.workflowApprovals.lockByWorkspaceAndId(
                          workspaceId,
                          foundApproval.id,
                        )
                      : null;

                    const overdue =
                      approval !== null &&
                      approval.status === "pending" &&
                      approval.dueAtMs !== null &&
                      approval.dueAtMs !== undefined &&
                      nowMs >= approval.dueAtMs;

                    const effectiveResult = overdue
                      ? "expired"
                      : approval
                        ? toWorkflowApprovalResult(approval.status)
                        : null;
                    if (effectiveResult !== reason) {
                      if (overdue && approval) {
                        await commitTerminalInTx(
                          repos,
                          notifyWorkspace,
                          approval,
                          "expired",
                          null,
                          nowMs,
                          { action: "approval.expire" },
                        );
                      }
                      return saveOutcome({
                        status: "refused",
                        reason: "receipt_mismatch",
                      });
                    }

                    if (overdue && approval) {
                      await commitTerminalInTx(
                        repos,
                        notifyWorkspace,
                        approval,
                        "expired",
                        null,
                        nowMs,
                        { action: "approval.expire" },
                      );
                    }

                    await repos.approvalOperations.updateState({
                      workspaceId,
                      operationId: operation.id,
                      state: "canceled",
                      updatedAt: nowIso,
                    });

                    const task = await repos.tasks.findById(operation.taskId);
                    const { projectId } = await resolveTaskProjectId(
                      repos,
                      workspaceId,
                      operation.taskId,
                    );

                    await repos.outbox.append({
                      id: deps.idGenerator.next("out"),
                      eventId: deps.idGenerator.next("evt"),
                      schemaVersion: 1,
                      workspaceId,
                      projectId,
                      eventType: OPERATION_CANCELED_EVENT_TYPE,
                      action: "operation.close",
                      outcome: "succeeded",
                      actorUserId: operation.requesterUserId,
                      actorType: "user",
                      channel: "system",
                      targetType: "operation",
                      targetId: operation.id,
                      reasonCode: reason,
                      payload: {
                        eventSchemaVersion: 1,
                        resourceType: operation.resourceType ?? "task",
                        resourceId: operation.resourceId ?? operation.taskId,
                        recordVersion: task?.version ?? 1,
                        operationId: operation.id,
                        causationId: command.commandId,
                        correlationId: operation.id,
                        occurredAtMs: nowMs,
                        reason,
                      },
                      occurredAt: nowIso,
                    });

                    return saveOutcome({
                      status: "succeeded",
                      data: {},
                      replayed: false,
                    });
                  }

                  // commandType === "record"
                  const recordKeys = isPlainRecord(command.input)
                    ? Object.keys(command.input)
                    : [];
                  const target = isPlainRecord(command.input)
                    ? command.input.target
                    : undefined;
                  const status = isPlainRecord(command.input)
                    ? command.input.status
                    : undefined;
                  const reference = isPlainRecord(command.input)
                    ? command.input.reference
                    : undefined;
                  if (
                    !isPlainRecord(command.input) ||
                    recordKeys.some(
                      (k) =>
                        k !== "target" && k !== "status" && k !== "reference",
                    ) ||
                    typeof target !== "string" ||
                    target === "" ||
                    (status !== "reflected" && status !== "failed") ||
                    (reference !== undefined && typeof reference !== "string")
                  ) {
                    return saveOutcome({
                      status: "refused",
                      reason: "invalid_input",
                    });
                  }
                  if (operation.state !== "committed") {
                    return saveOutcome({
                      status: "refused",
                      reason: "not_committed",
                    });
                  }

                  await repos.workflowCommands.createReflection({
                    workspaceId,
                    operationId: operation.id,
                    commandId: command.commandId,
                    target,
                    status,
                    reference: reference ?? null,
                    recordedAtMs: nowMs,
                    createdAt: nowIso,
                  });

                  return saveOutcome({
                    status: "succeeded",
                    data: {},
                    replayed: false,
                  });
                },
                signal,
              );
            } catch (error) {
              signal.throwIfAborted();
              if (error instanceof RebalanceRequiredRetryError) {
                const key = `${error.projectId}:${error.parentTaskId ?? "root"}`;
                if (
                  !rebalancedKeys.has(key) &&
                  rebalancedKeys.size < MAX_AGENT_CHANGE_SET_SIZE
                ) {
                  rebalancedKeys.add(key);
                  await workRuntime.rebalanceSiblingsInOwnTx(
                    error.projectId,
                    error.parentTaskId,
                  );
                  continue;
                }
              }
              if (isUniqueViolationError(error) && idempotencyRetries < 2) {
                idempotencyRetries += 1;
                continue;
              }
              throw error;
            }
          }

          throw new Error("Host command idempotency retry budget exceeded");
        },

        async result(
          ref: { type: string; commandId: string },
          signal: AbortSignal,
        ): Promise<DraflowHostCommandOutcome | { status: "unknown" }> {
          if (signal.aborted) {
            throw new Error("Aborted");
          }
          if (!HOST_PORT_COMMANDS.has(ref.type as HostPortCommandType)) {
            return { status: "unknown" };
          }
          return runRead(async (repos) => {
            const stored = await repos.workflowCommands.findResult(
              workspaceId,
              ref.type as HostPortCommandType,
              ref.commandId,
            );
            return stored
              ? replayPortOutcome(stored.outcomeJson)
              : { status: "unknown" as const };
          });
        },
      };
    },

    async listOperationReflections(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<WorkflowOperationReflection[]> {
      return runRead(async (repos) => {
        const rows = await repos.workflowCommands.listReflections(
          workspaceId,
          operationId,
        );
        return rows.map((row) => ({
          commandId: row.commandId,
          target: row.target,
          status: row.status,
          ...(row.reference !== null ? { reference: row.reference } : {}),
          recordedAt: row.recordedAtMs,
        }));
      });
    },

    // U-01 HTTP-facing due-change request & approval endpoints ----------------

    async requestDueChange(
      actor: AuditActorContext,
      taskRef: string,
      input: CreateDueChangeRequestBody,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<DueChangeRequestResponse>> {
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.requestedDueOn !== "string" ||
        parseIsoCalendarDateUtcMs(input.requestedDueOn) === null
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.reason !== undefined && typeof input.reason !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      if (reason.length > 2000) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }

      const buildDto = (
        repos: TransactionRepositories,
        operation: ApprovalOperationRecord,
        nowMs: number,
      ): Promise<DueChangeRequestDto> =>
        buildDueChangeRequestDto(repos, operation, nowMs, {
          actorUserId,
        });

      const resolveTaskForActor = async (
        repos: TransactionRepositories,
      ): Promise<
        | {
            ok: true;
            workspaceId: WorkspaceId;
            projectId: ProjectId;
            task: NonNullable<Awaited<ReturnType<typeof repos.tasks.findById>>>;
            canWrite: boolean;
          }
        | { ok: false; result: WorkUseCaseResult<never> }
      > => {
        const trimmedRef = taskRef.trim();
        let taskId: TaskPublicId | null = null;
        if (isValidEntityId("tsk", trimmedRef)) {
          taskId = trimmedRef as TaskPublicId;
        } else if (options?.workspaceId) {
          const parsedKey = parseIssueKey(trimmedRef);
          if (parsedKey) {
            const byKey = await repos.issueKeys.findTaskIdByWorkspaceKey(
              options.workspaceId,
              parsedKey.prefix,
              parsedKey.number,
            );
            taskId = byKey ?? null;
          }
        }
        if (!taskId) {
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        // Serialize legacy submissions before checking for an open operation.
        const [task] = await repos.tasks.lockByIdsForUpdate([taskId]);
        if (!task || task.deletedAt !== null) {
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        if (options?.workspaceId && task.workspaceId !== options.workspaceId) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.request", "forbidden", { taskId: task.id });
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        const membership = await repos.memberships.findByWorkspaceAndUser(
          task.workspaceId,
          actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.request", "forbidden", { taskId: task.id });
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        const resolved = await resolveTaskEffectiveProject(repos, task);
        if (!resolved || resolved.project.workspaceId !== task.workspaceId) {
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        const role = await resolveActorProjectRole(
          repos,
          actorUserId,
          resolved.project,
        );
        const actorCtx: AuditActorContext = {
          userId: actorUserId,
          actorType: "user",
          channel: "api",
        };
        const readAuthz = await workRuntime.evaluateProjectAuthz(
          repos,
          actorCtx,
          resolved.project,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role),
            entryPoint: "api",
          },
        );
        if (!readAuthz.allowed) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.request", "forbidden", { taskId: task.id });
          return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
        }
        const writeAuthz = await workRuntime.evaluateProjectAuthz(
          repos,
          actorCtx,
          resolved.project,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
            entryPoint: "api",
          },
        );
        return {
          ok: true,
          workspaceId: task.workspaceId,
          projectId: resolved.project.id,
          task,
          canWrite: writeAuthz.allowed,
        };
      };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<
            WorkUseCaseResult<DueChangeRequestResponse>
          >(async (repos) => {
            const loaded = await resolveTaskForActor(repos);
            if (!loaded.ok) {
              return { result: loaded.result, mutated: false };
            }
            if (!loaded.canWrite) {
              await auditDenial(repos, loaded.workspaceId, actorUserId, "dueChange.request", "forbidden", { taskId: loaded.task.id });
              return {
                result: fail(403, "FORBIDDEN", "error.forbidden"),
                mutated: false,
              };
            }
            const { workspaceId, projectId, task } = loaded;
            const nowDate = deps.clock.now();
            const nowMs = nowDate.getTime();
            const nowIso = nowDate.toISOString();

            const idempotencyOp = `due-change.request:${workspaceId}`;
            const fingerprint = JSON.stringify({
              taskId: task.id,
              requestedDueOn: input.requestedDueOn,
              reason,
            });

            if (idempotencyKey) {
              const existing = await repos.idempotency.findByKey(
                actorUserId,
                idempotencyOp,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return {
                    result: fail(
                      409,
                      "IDEMPOTENCY_CONFLICT",
                      "error.conflict",
                    ),
                    mutated: false,
                  };
                }
                const saved = JSON.parse(existing.responseJson) as {
                  operationId: ApprovalOperationId;
                };
                const existingOp =
                  await repos.approvalOperations.findByWorkspaceAndId(
                    workspaceId,
                    saved.operationId,
                  );
                if (!existingOp) {
                  return {
                    result: fail(404, "NOT_FOUND", "error.notFound"),
                    mutated: false,
                  };
                }
                const dto = await buildDto(repos, existingOp, nowMs);
                return {
                  result: {
                    ok: true,
                    data: {
                      contractVersion: CONTRACT_VERSION,
                      request: dto,
                      idempotentReplay: true,
                    },
                  },
                  mutated: false,
                };
              }
            }

            if (!idempotencyKey) {
              const operations = await repos.approvalOperations.listByTask(workspaceId, task.id);
              for (const operation of operations.reverse()) {
                if (operation.state !== "open" || operation.requesterUserId !== actorUserId ||
                    operation.requestedDueOn !== input.requestedDueOn || operation.reason !== reason ||
                    operation.subjectContentVersion !== (task.subjectContentVersion ?? 1)) continue;
                const request = await buildDto(repos, operation, nowMs);
                if (request.status !== "pending" && request.status !== "approved") continue;
                return {
                  result: { ok: true, data: { contractVersion: CONTRACT_VERSION, request, idempotentReplay: true } },
                  mutated: false,
                };
              }
            }

            if (!isValidTaskDateRange(task.startOn, input.requestedDueOn)) {
              return {
                result: fail(400, "VALIDATION_ERROR", "error.validation"),
                mutated: false,
              };
            }

            const wsSettings =
              await repos.workspaceSettings.findByWorkspaceId(workspaceId);
            const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
            const delayDays = computeDelayDays(
              task.dueOn,
              input.requestedDueOn,
              nowDate,
              timeZone,
            );
            const operationId: ApprovalOperationId =
              deps.idGenerator.next("opr");
            const operation = await repos.approvalOperations.create({
              id: operationId,
              workspaceId,
              taskId: task.id,
              operationType: WORKFLOW_OPERATION_TYPES.dueChange,
              resourceType: "task",
              resourceId: task.id,
              purpose: "change-due-date",
              requesterUserId: actorUserId,
              previousDueOn: task.dueOn,
              requestedDueOn: input.requestedDueOn,
              reason,
              subjectContentVersion: task.subjectContentVersion ?? 1,
              createdAt: nowIso,
            });
            const eventId = deps.idGenerator.next("evt");
            await repos.outbox.append({
              id: deps.idGenerator.next("out"),
              eventId,
              schemaVersion: 1,
              workspaceId,
              projectId,
              eventType: DUE_CHANGE_REQUESTED_EVENT_TYPE,
              action: "operation.open",
              outcome: "succeeded",
              actorUserId,
              actorType: actor.actorType,
              channel: actor.channel,
              targetType: "operation",
              targetId: operation.id,
              reasonCode: null,
              payload: {
                operationId: operation.id,
                taskId: task.id,
                previousDueOn: task.dueOn,
                requestedDueOn: input.requestedDueOn,
                subjectContentVersion: operation.subjectContentVersion,
                delayDays,
              },
              occurredAt: nowIso,
            });
            const deliveryPayload: WorkflowOperationRequestedPayload = {
              tenantId: workspaceId,
              operationId: operation.id,
              operationType: WORKFLOW_OPERATION_TYPES.dueChange,
              resourceType: "task",
              resourceId: task.id,
              subject: {
                previousDueOn: task.dueOn ?? "",
                requestedDueOn: input.requestedDueOn,
              },
              subjectContentVersion: operation.subjectContentVersion,
              facts: { delayDays },
            };
            await repos.workflowDeliveries.enqueue({
              id: deps.idGenerator.next("wfd"),
              workspaceId,
              eventId,
              eventType: OPERATION_REQUESTED_DELIVERY_EVENT_TYPE,
              payloadJson: JSON.stringify(deliveryPayload),
              createdAt: nowIso,
            });

            if (idempotencyKey) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId,
                operation: idempotencyOp,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId,
                projectId,
                targetType: "operation",
                targetId: operation.id,
                responseJson: JSON.stringify({ operationId: operation.id }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw Object.assign(new Error("Idempotency race"), {
                  code: "UNIQUE_VIOLATION",
                });
              }
            }

            const dto = await buildDto(repos, operation, nowMs);
            return {
              result: {
                ok: true,
                data: {
                  contractVersion: CONTRACT_VERSION,
                  request: dto,
                  idempotentReplay: false,
                },
              },
              mutated: true,
            };
          });
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      return fail(409, "CONFLICT", "error.conflict");
    },

    async listTaskDueChangeRequests(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<ListDueChangeRequestsResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      return deps.uow.run(async (repos) => {
        const trimmedRef = taskRef.trim();
        let taskId: TaskPublicId | null = null;
        if (isValidEntityId("tsk", trimmedRef)) {
          taskId = trimmedRef as TaskPublicId;
        } else if (options?.workspaceId) {
          const parsedKey = parseIssueKey(trimmedRef);
          if (parsedKey) {
            const byKey = await repos.issueKeys.findTaskIdByWorkspaceKey(
              options.workspaceId,
              parsedKey.prefix,
              parsedKey.number,
            );
            taskId = byKey ?? null;
          }
        }
        if (!taskId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const task = await repos.tasks.findById(taskId);
        if (!task || task.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (options?.workspaceId && task.workspaceId !== options.workspaceId) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.read", "forbidden", { taskId: task.id });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const membership = await repos.memberships.findByWorkspaceAndUser(
          task.workspaceId,
          actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.read", "forbidden", { taskId: task.id });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const resolved = await resolveTaskEffectiveProject(repos, task);
        if (!resolved || resolved.project.workspaceId !== task.workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(
          repos,
          actorUserId,
          resolved.project,
        );
        const taskReadAuthz = await workRuntime.evaluateProjectAuthz(
          repos,
          { userId: actorUserId, actorType: "user", channel: "api" },
          resolved.project,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role),
            entryPoint: "api",
          },
        );
        if (!taskReadAuthz.allowed) {
          await auditDenial(repos, task.workspaceId, actorUserId, "dueChange.read", "forbidden", { taskId: task.id });
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowMs = deps.clock.now().getTime();
        const ops = await repos.approvalOperations.listByTask(
          task.workspaceId,
          task.id,
        );
        // Newest first per U-01 §3.
        const newestFirst = [...ops].reverse();
        const items: DueChangeRequestDto[] = [];
        for (const operation of newestFirst) {
          items.push(
            await buildDueChangeRequestDto(repos, operation, nowMs, {
              actorUserId,
              task,
              actorActive: taskReadAuthz.allowed,
            }),
          );
        }

        const changeSetEntries = repos.approvalOperations.listChangeSetOperationsByTask
          ? await repos.approvalOperations.listChangeSetOperationsByTask(
              task.workspaceId,
              task.id,
            )
          : [];
        const changeSets: TaskChangeSetApprovalDto[] = [];
        for (const entry of [...changeSetEntries].reverse()) {
          changeSets.push(
            await buildTaskChangeSetApprovalDto(
              repos,
              entry.operation,
              entry.taskSubjectContentVersion,
              nowMs,
              actorUserId,
            ),
          );
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items,
            changeSets,
          },
        };
      });
    },

    async withdrawDueChangeRequest(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      operationId: string,
      input: WithdrawDueChangeRequestBody,
    ): Promise<WorkUseCaseResult<DueChangeRequestResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let commandId: string;
      if (input.idempotencyKey !== undefined) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const normalized = normalizeIdempotencyKey(input.idempotencyKey);
        if (!normalized) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        commandId = normalized;
      } else {
        commandId = `withdraw:${operationId}`;
      }

      const precheck = await deps.uow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, workspaceId, actorUserId, "dueChange.withdraw", "forbidden", { operationId });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const op = await repos.approvalOperations.findByWorkspaceAndId(
          workspaceId,
          operationId,
        );
        if (!op || op.operationType === WORKFLOW_OPERATION_TYPES.changeSet) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (op.requesterUserId !== actorUserId) {
          await auditDenial(repos, workspaceId, actorUserId, "dueChange.withdraw", "forbidden", { operationId });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const approvals = await repos.workflowApprovals.listByOperation(
          workspaceId,
          operationId,
        );
        const nowMs = deps.clock.now().getTime();
        if (
          op.state === "stale" ||
          approvals.some(
            (a) =>
              a.status === "rejected" ||
              a.status === "expired" ||
              (a.status === "pending" &&
                a.dueAtMs !== null &&
                a.dueAtMs !== undefined &&
                nowMs >= a.dueAtMs),
          )
        ) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        return { ok: true as const, data: op };
      });
      if (!precheck.ok) {
        return precheck;
      }

      const outcome = await this.cancelOperation({
        tenantId: workspaceId,
        actor: actorUserId,
        commandId,
        operationId,
        reason: "withdrawn",
      });
      if (outcome.status === "alreadyCommitted") {
        return fail(409, "CONFLICT", "error.conflict");
      }
      if (outcome.status === "rejected") {
        if (outcome.reason === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (outcome.reason === "forbidden") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        return fail(409, "CONFLICT", "error.conflict");
      }

      const listed = await this.listTaskDueChangeRequests(
        actor,
        precheck.data.taskId,
        { workspaceId },
      );
      if (!listed.ok) {
        return listed;
      }
      const found = listed.data.items.find(
        (item) => item.operationId === operationId,
      );
      if (!found) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          request: found,
        },
      };
    },

    async requestAgentTaskChangeSet(
      actor: AuditActorContext,
      input: RequestAgentTaskChangeSetBody,
    ): Promise<WorkUseCaseResult<ChangeSetRequestResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.workspaceId !== "string" ||
        !isValidEntityId("wks", input.workspaceId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const workspaceId = input.workspaceId as WorkspaceId;
      if (typeof input.agentId !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const agentId = input.agentId.trim();
      if (agentId.length === 0 || agentId.length > 256) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.reason !== undefined && typeof input.reason !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const reason = typeof input.reason === "string" ? input.reason.trim() : "";
      if (reason.length > 2000) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      if (
        !Array.isArray(input.changes) ||
        input.changes.length === 0 ||
        input.changes.length > MAX_AGENT_CHANGE_SET_SIZE
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      for (const rawItem of input.changes) {
        if (!isPlainRecord(rawItem) || Object.keys(rawItem).some(
          key => !["taskRef", "statusId", "assigneeId", "dueOn"].includes(key),
        )) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (
          typeof rawItem.taskRef !== "string" ||
          rawItem.taskRef.trim() === ""
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const hasStatus = rawItem.statusId !== undefined;
        const hasAssignee = rawItem.assigneeId !== undefined;
        const hasDueOn = rawItem.dueOn !== undefined;
        if (!hasStatus && !hasAssignee && !hasDueOn) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (
          hasStatus &&
          rawItem.statusId !== null &&
          (typeof rawItem.statusId !== "string" ||
            !isValidEntityId("sts", rawItem.statusId))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (
          hasAssignee &&
          rawItem.assigneeId !== null &&
          (typeof rawItem.assigneeId !== "string" ||
            !isValidEntityId("usr", rawItem.assigneeId))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (
          hasDueOn &&
          rawItem.dueOn !== null &&
          (typeof rawItem.dueOn !== "string" ||
            parseIsoCalendarDateUtcMs(rawItem.dueOn) === null)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const deriveStatus = (
        operation: ApprovalOperationRecord,
        approvals: readonly TaskApprovalRecord[],
        cmdResults: ReadonlyArray<{ commandType: string; outcomeJson: string }>,
        nowMs: number,
      ): ChangeSetRequestStatus => {
        const approval =
          approvals.length > 0 ? approvals[approvals.length - 1]! : null;
        const applyRefused = cmdResults.some((r) => {
          if (r.commandType !== "apply") return false;
          try {
            const parsed = JSON.parse(r.outcomeJson) as { status?: string };
            return parsed.status === "refused";
          } catch {
            return false;
          }
        });
        const hasRejected = approvals.some((a) => a.status === "rejected");
        const hasExpired = approvals.some(
          (a) =>
            a.status === "expired" ||
            (a.status === "pending" &&
              a.dueAtMs !== null &&
              a.dueAtMs !== undefined &&
              nowMs >= a.dueAtMs),
        );
        const hasCancelled = approvals.some((a) => a.status === "cancelled");
        const latestApproved = approval?.status === "approved";
        if (hasRejected) return "rejected";
        if (hasExpired) return "expired";
        if (operation.state === "canceled" || hasCancelled) return "canceled";
        if (
          operation.state === "stale" ||
          (latestApproved && operation.state !== "committed" && applyRefused)
        ) {
          return "notApplied";
        }
        if (operation.state === "committed") return "applied";
        if (latestApproved) return "approved";
        return "pending";
      };

      const loadChangeSetDto = async (
        repos: TransactionRepositories,
        operation: ApprovalOperationRecord,
        nowMs: number,
      ): Promise<ChangeSetRequestDto> => {
        const approvals = await repos.workflowApprovals.listByOperation(
          operation.workspaceId,
          operation.id,
        );
        const approval =
          approvals.length > 0 ? approvals[approvals.length - 1]! : null;
        const receipt = approval
          ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
              operation.workspaceId,
              approval.id,
            )
          : null;
        const cmdResults = await repos.workflowCommands.listResultsByOperation(
          operation.workspaceId,
          operation.id,
        );
        const snapshotRecord = operation.immutableSnapshotRef
          ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
              operation.workspaceId,
              operation.immutableSnapshotRef,
            )
          : null;
        const snapshot = snapshotRecord
          ? parseSnapshotRecord(snapshotRecord)
          : null;
        const requesterUser = await repos.users.findById(
          operation.requesterUserId,
        );
        const requesterName =
          requesterUser?.displayName ||
          requesterUser?.email ||
          operation.requesterUserId;
        const updatedAt =
          approval && approval.updatedAt > operation.updatedAt
            ? approval.updatedAt
            : operation.updatedAt;
        return {
          operationId: operation.id,
          operationType: WORKFLOW_OPERATION_TYPES.changeSet,
          status: deriveStatus(operation, approvals, cmdResults, nowMs),
          agent: operation.agentId ?? "",
          requesterUserId: operation.requesterUserId,
          requesterName,
          reason: operation.reason,
          targetCount: snapshot?.payload.targetCount ?? 0,
          approvalRequestId: approval ? approval.id : null,
          receiptId: receipt ? receipt.id : null,
          immutableSnapshotRef: operation.immutableSnapshotRef ?? null,
          snapshotDigest: snapshot?.contentDigest ?? null,
          changes: snapshot?.payload.changes ?? [],
          createdAt: operation.createdAt,
          updatedAt,
        };
      };

      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runMutatingTx<
            WorkUseCaseResult<ChangeSetRequestResponse>
          >(async (repos) => {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actorUserId,
            );
            const deniedTargets = { taskIds: input.changes.map(item => item.taskRef.trim()) };
            if (!membership) {
              await auditDenial(repos, workspaceId, actorUserId, "changeSet.request", "forbidden", deniedTargets);
              return {
                result: fail(404, "NOT_FOUND", "error.notFound"),
                mutated: false,
              };
            }

            const seenTaskIds = new Set<TaskPublicId>();
            const resolvedItems: Array<{
              task: NonNullable<Awaited<ReturnType<typeof repos.tasks.findById>>>;
              projectId: ProjectId;
              hasStatusChange: boolean;
              requestedStatusId: StatusId | null;
              hasAssigneeChange: boolean;
              requestedAssigneeId: UserId | null;
              hasDueOnChange: boolean;
              requestedDueOn: string | null;
            }> = [];

            const statusCache = new Map<StatusId, string>();
            const userCache = new Map<UserId, string>();

            const resolveStatusName = async (
              statusId: StatusId | null,
            ): Promise<string | null> => {
              if (!statusId) return null;
              const cached = statusCache.get(statusId);
              if (cached !== undefined) return cached;
              const st = await repos.statuses.findById(statusId);
              const label = st?.name ?? statusId;
              statusCache.set(statusId, label);
              return label;
            };

            const resolveUserName = async (
              userId: UserId | null,
            ): Promise<string | null> => {
              if (!userId) return null;
              const cached = userCache.get(userId);
              if (cached !== undefined) return cached;
              const u = await repos.users.findById(userId);
              const label = u?.displayName || u?.email || userId;
              userCache.set(userId, label);
              return label;
            };

            for (const item of input.changes) {
              const trimmedRef = item.taskRef.trim();
              let taskId: TaskPublicId | null = null;
              if (isValidEntityId("tsk", trimmedRef)) {
                taskId = trimmedRef as TaskPublicId;
              } else {
                const parsedKey = parseIssueKey(trimmedRef);
                if (parsedKey) {
                  taskId =
                    (await repos.issueKeys.findTaskIdByWorkspaceKey(
                      workspaceId,
                      parsedKey.prefix,
                      parsedKey.number,
                    )) ?? null;
                }
              }
              if (!taskId) {
                return {
                  result: fail(404, "NOT_FOUND", "error.notFound"),
                  mutated: false,
                };
              }
              const task = await repos.tasks.findById(taskId);
              if (task && task.workspaceId !== workspaceId) {
                await auditDenial(repos, workspaceId, actorUserId, "changeSet.request", "forbidden", deniedTargets);
              }
              if (
                !task ||
                task.workspaceId !== workspaceId ||
                task.deletedAt !== null
              ) {
                return {
                  result: fail(404, "NOT_FOUND", "error.notFound"),
                  mutated: false,
                };
              }
              if (seenTaskIds.has(task.id)) {
                return {
                  result: fail(400, "VALIDATION_ERROR", "error.validation"),
                  mutated: false,
                };
              }
              seenTaskIds.add(task.id);

              const resolved = await resolveTaskEffectiveProject(repos, task);
              if (!resolved || resolved.project.workspaceId !== workspaceId) {
                return {
                  result: fail(404, "NOT_FOUND", "error.notFound"),
                  mutated: false,
                };
              }
              const role = await resolveActorProjectRole(
                repos,
                actorUserId,
                resolved.project,
              );
              const dueReadAuthz = await workRuntime.evaluateProjectAuthz(
                repos,
                actor,
                resolved.project,
                {
                  resourceType: "task",
                  resourceId: task.id,
                  resourceVersion: task.version,
                  action: "read",
                  legacyAllowed: canReadProject(role),
                  entryPoint: "api",
                },
              );
              if (!dueReadAuthz.allowed) {
                await auditDenial(repos, workspaceId, actorUserId, "changeSet.request", "forbidden", { ...deniedTargets, taskId: task.id });
                return {
                  result: fail(404, "NOT_FOUND", "error.notFound"),
                  mutated: false,
                };
              }
              const dueWriteAuthz = await workRuntime.evaluateProjectAuthz(
                repos,
                actor,
                resolved.project,
                {
                  resourceType: "task",
                  resourceId: task.id,
                  resourceVersion: task.version,
                  action: "write",
                  legacyAllowed: canWriteProjectTasks(role),
                  entryPoint: "api",
                },
              );
              if (!dueWriteAuthz.allowed) {
                await auditDenial(repos, workspaceId, actorUserId, "changeSet.request", "forbidden", { ...deniedTargets, taskId: task.id });
                return {
                  result: fail(403, "FORBIDDEN", "error.forbidden"),
                  mutated: false,
                };
              }

              const hasStatusChange = item.statusId !== undefined;
              const hasAssigneeChange = item.assigneeId !== undefined;
              const hasDueOnChange = item.dueOn !== undefined;
              const requestedStatusId = (item.statusId ?? null) as StatusId | null;
              const requestedAssigneeId = (item.assigneeId ?? null) as UserId | null;
              const requestedDueOn = item.dueOn ?? null;

              resolvedItems.push({
                task,
                projectId: resolved.project.id,
                hasStatusChange,
                requestedStatusId,
                hasAssigneeChange,
                requestedAssigneeId,
                hasDueOnChange,
                requestedDueOn,
              });
            }

            const nowDate = deps.clock.now();
            const nowMs = nowDate.getTime();
            const nowIso = nowDate.toISOString();

            const idempotencyOp = `change-set.request:${workspaceId}`;
            const fingerprint = JSON.stringify({
              workspaceId,
              agentId,
              reason,
              changes: resolvedItems.map((entry) => ({
                taskId: entry.task.id,
                ...(entry.hasStatusChange
                  ? { statusId: entry.requestedStatusId }
                  : {}),
                ...(entry.hasAssigneeChange
                  ? { assigneeId: entry.requestedAssigneeId }
                  : {}),
                ...(entry.hasDueOnChange
                  ? { dueOn: entry.requestedDueOn }
                  : {}),
              })),
            });

            if (idempotencyKey) {
              const existing = await repos.idempotency.findByKey(
                actorUserId,
                idempotencyOp,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return {
                    result: fail(
                      409,
                      "IDEMPOTENCY_CONFLICT",
                      "error.conflict",
                    ),
                    mutated: false,
                  };
                }
                const saved = JSON.parse(existing.responseJson) as {
                  operationId: ApprovalOperationId;
                };
                const existingOp =
                  await repos.approvalOperations.findByWorkspaceAndId(
                    workspaceId,
                    saved.operationId,
                  );
                if (!existingOp) {
                  return {
                    result: fail(404, "NOT_FOUND", "error.notFound"),
                    mutated: false,
                  };
                }
                const dto = await loadChangeSetDto(repos, existingOp, nowMs);
                return {
                  result: {
                    ok: true,
                    data: {
                      contractVersion: CONTRACT_VERSION,
                      request: dto,
                      idempotentReplay: true,
                    },
                  },
                  mutated: false,
                };
              }
            }

            for (const entry of resolvedItems) {
              if (
                entry.hasStatusChange &&
                entry.requestedStatusId !== null
              ) {
                const st = await repos.statuses.findById(entry.requestedStatusId);
                if (!st || st.projectId !== entry.projectId) {
                  return {
                    result: fail(400, "VALIDATION_ERROR", "error.validation"),
                    mutated: false,
                  };
                }
                statusCache.set(entry.requestedStatusId, st.name);
              }
              if (
                entry.hasAssigneeChange &&
                entry.requestedAssigneeId !== null
              ) {
                const m = await repos.memberships.findByWorkspaceAndUser(
                  workspaceId,
                  entry.requestedAssigneeId,
                );
                if (!m) {
                  return {
                    result: fail(400, "VALIDATION_ERROR", "error.validation"),
                    mutated: false,
                  };
                }
              }
              if (
                entry.hasDueOnChange &&
                !isValidTaskDateRange(entry.task.startOn, entry.requestedDueOn)
              ) {
                return {
                  result: fail(400, "VALIDATION_ERROR", "error.validation"),
                  mutated: false,
                };
              }
            }

            const issueKeyViews = await repos.issueKeys.findByTaskIds(
              resolvedItems.map((entry) => entry.task.id),
            );
            const issueKeyMap = new Map<TaskPublicId, string>();
            for (const [taskId, view] of issueKeyViews.entries()) {
              issueKeyMap.set(
                taskId,
                `${view.currentPrefix}-${view.issueNumber}`,
              );
            }

            const snapshotChanges: ChangeSetTaskDiffDto[] = [];
            const deliveryChanges: Array<{
              resourceId: string;
              previous: unknown;
              requested: unknown;
            }> = [];

            for (const entry of resolvedItems) {
              const { task } = entry;
              const fields: ChangeSetFieldDiffDto[] = [];
              let prevStatusName: string | null = null;
              let reqStatusName: string | null = null;
              let prevAssigneeName: string | null = null;
              let reqAssigneeName: string | null = null;

              if (entry.hasStatusChange) {
                prevStatusName = await resolveStatusName(task.statusId);
                reqStatusName = await resolveStatusName(entry.requestedStatusId);
                fields.push({
                  field: "status",
                  before: prevStatusName,
                  after: reqStatusName,
                  beforeId: task.statusId,
                  afterId: entry.requestedStatusId,
                });
              }
              if (entry.hasAssigneeChange) {
                prevAssigneeName = await resolveUserName(task.assigneeId);
                reqAssigneeName = await resolveUserName(
                  entry.requestedAssigneeId,
                );
                fields.push({
                  field: "assignee",
                  before: prevAssigneeName,
                  after: reqAssigneeName,
                  beforeId: task.assigneeId,
                  afterId: entry.requestedAssigneeId,
                });
              }
              if (entry.hasDueOnChange) {
                fields.push({
                  field: "dueOn",
                  before: task.dueOn,
                  after: entry.requestedDueOn,
                });
              }

              snapshotChanges.push({
                taskId: task.id,
                issueKey: issueKeyMap.get(task.id) ?? null,
                taskTitle: task.title,
                subjectContentVersion: task.subjectContentVersion ?? 1,
                fields,
              });

              if (fields.length === 1) {
                const only = fields[0]!;
                if (only.field === "status") {
                  deliveryChanges.push({
                    resourceId: task.id,
                    previous: prevStatusName ?? "",
                    requested: reqStatusName ?? "",
                  });
                } else if (only.field === "dueOn") {
                  deliveryChanges.push({
                    resourceId: task.id,
                    previous: task.dueOn ?? "",
                    requested: entry.requestedDueOn ?? "",
                  });
                } else {
                  deliveryChanges.push({
                    resourceId: task.id,
                    previous: task.assigneeId ?? "",
                    requested: entry.requestedAssigneeId ?? "",
                  });
                }
              } else {
                const previousObj: Record<string, unknown> = {};
                const requestedObj: Record<string, unknown> = {};
                if (entry.hasStatusChange) {
                  previousObj.statusId = task.statusId;
                  previousObj.statusName = prevStatusName;
                  requestedObj.statusId = entry.requestedStatusId;
                  requestedObj.statusName = reqStatusName;
                }
                if (entry.hasAssigneeChange) {
                  previousObj.assigneeId = task.assigneeId;
                  previousObj.assigneeName = prevAssigneeName;
                  requestedObj.assigneeId = entry.requestedAssigneeId;
                  requestedObj.assigneeName = reqAssigneeName;
                }
                if (entry.hasDueOnChange) {
                  previousObj.dueOn = task.dueOn;
                  requestedObj.dueOn = entry.requestedDueOn;
                }
                deliveryChanges.push({
                  resourceId: task.id,
                  previous: previousObj,
                  requested: requestedObj,
                });
              }
            }

            const requesterUser = await repos.users.findById(actorUserId);
            const requesterName =
              requesterUser?.displayName ||
              requesterUser?.email ||
              actorUserId;

            const operationId: ApprovalOperationId =
              deps.idGenerator.next("opr");
            const snapshotId: ApprovalSnapshotId =
              deps.idGenerator.next("asn");
            const snapshotPayload: ApprovalSnapshotPayloadDto = {
              agent: agentId,
              requesterUserId: actorUserId,
              requesterName,
              reason,
              targetCount: resolvedItems.length,
              changes: snapshotChanges,
            };
            const snapshotDigest =
              await computeSnapshotContentDigest(snapshotPayload);

            const operation = await repos.approvalOperations.create({
              id: operationId,
              workspaceId,
              taskId: resolvedItems[0]!.task.id,
              operationType: WORKFLOW_OPERATION_TYPES.changeSet,
              resourceType: "changeSet",
              resourceId: operationId,
              agentId,
              immutableSnapshotRef: snapshotId,
              purpose: "agent-task-change-set",
              requesterUserId: actorUserId,
              previousDueOn: null,
              requestedDueOn: "",
              reason,
              subjectContentVersion: 1,
              createdAt: nowIso,
            });

            await repos.approvalOperations.createChanges(
              resolvedItems.map((entry, position) => ({
                operationId: operation.id,
                position,
                workspaceId,
                taskId: entry.task.id,
                subjectContentVersion: entry.task.subjectContentVersion ?? 1,
                hasStatusChange: entry.hasStatusChange,
                previousStatusId: entry.hasStatusChange
                  ? entry.task.statusId
                  : null,
                requestedStatusId: entry.hasStatusChange
                  ? entry.requestedStatusId
                  : null,
                hasAssigneeChange: entry.hasAssigneeChange,
                previousAssigneeId: entry.hasAssigneeChange
                  ? entry.task.assigneeId
                  : null,
                requestedAssigneeId: entry.hasAssigneeChange
                  ? entry.requestedAssigneeId
                  : null,
                hasDueOnChange: entry.hasDueOnChange,
                previousDueOn: entry.hasDueOnChange ? entry.task.dueOn : null,
                requestedDueOn: entry.hasDueOnChange
                  ? entry.requestedDueOn
                  : null,
                createdAt: nowIso,
              })),
            );

            await repos.workflowApprovals.createSnapshot({
              id: snapshotId,
              workspaceId,
              operationId: operation.id,
              approvalId: null,
              operationType: WORKFLOW_OPERATION_TYPES.changeSet,
              contentDigest: snapshotDigest,
              snapshotJson: JSON.stringify(snapshotPayload),
              createdAt: nowIso,
            });

            const eventId = deps.idGenerator.next("evt");
            await repos.outbox.append({
              id: deps.idGenerator.next("out"),
              eventId,
              schemaVersion: 1,
              workspaceId,
              projectId: resolvedItems[0]!.projectId,
              eventType: CHANGE_SET_REQUESTED_EVENT_TYPE,
              action: "operation.open",
              outcome: "succeeded",
              actorUserId,
              actorType: actor.actorType,
              channel: actor.channel,
              targetType: "operation",
              targetId: operation.id,
              reasonCode: null,
              payload: {
                operationId: operation.id,
                operationType: WORKFLOW_OPERATION_TYPES.changeSet,
                agentId,
                targetCount: resolvedItems.length,
                immutableSnapshotRef: snapshotId,
                snapshotDigest,
              },
              occurredAt: nowIso,
            });

            const deliveryPayload: WorkflowOperationRequestedPayload = {
              tenantId: workspaceId,
              operationId: operation.id,
              operationType: WORKFLOW_OPERATION_TYPES.changeSet,
              resourceType: "changeSet",
              resourceId: operation.id,
              subject: {
                agent: agentId,
                changes: deliveryChanges,
              },
              subjectContentVersion: 1,
              facts: { targetCount: resolvedItems.length },
            };
            await repos.workflowDeliveries.enqueue({
              id: deps.idGenerator.next("wfd"),
              workspaceId,
              eventId,
              eventType: OPERATION_REQUESTED_DELIVERY_EVENT_TYPE,
              payloadJson: JSON.stringify(deliveryPayload),
              createdAt: nowIso,
            });

            if (idempotencyKey) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId,
                operation: idempotencyOp,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId,
                projectId: resolvedItems[0]!.projectId,
                targetType: "operation",
                targetId: operation.id,
                responseJson: JSON.stringify({ operationId: operation.id }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw Object.assign(new Error("Idempotency race"), {
                  code: "UNIQUE_VIOLATION",
                });
              }
            }

            const dto = await loadChangeSetDto(repos, operation, nowMs);
            return {
              result: {
                ok: true,
                data: {
                  contractVersion: CONTRACT_VERSION,
                  request: dto,
                  idempotentReplay: false,
                },
              },
              mutated: true,
            };
          });
        } catch (error) {
          if (isUniqueViolationError(error) && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      return fail(409, "CONFLICT", "error.conflict");
    },

    async openChangeSetOperation(
      input: OpenChangeSetOperationInput,
    ): Promise<ApprovalOperationRecord> {
      const res = await this.requestAgentTaskChangeSet(
        {
          userId: input.requesterUserId,
          actorType: "agent",
          channel: "mcp",
          clientId: input.agentId,
        },
        {
          workspaceId: input.workspaceId,
          agentId: input.agentId,
          changes: input.changes,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
      );
      if (!res.ok) {
        throw new Error(`Failed to open change set operation: ${res.code}`);
      }
      const op = await runRead((repos) =>
        repos.approvalOperations.findByWorkspaceAndId(
          input.workspaceId,
          res.data.request.operationId,
        ),
      );
      if (!op) {
        throw new Error("Created change set operation missing");
      }
      return op;
    },

    async listPendingApprovalRequests(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: { scope?: "mine" | "workspace" },
    ): Promise<WorkUseCaseResult<ListApprovalRequestsResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const scope = options?.scope ?? "mine";
      const result = await runRead<WorkUseCaseResult<ListApprovalRequestsResponse>>(async (repos) => {
        const membership = await findActiveWorkspaceMembership(
          repos,
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (scope === "workspace" && membership.role !== "admin") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const nowDate = deps.clock.now();
        const nowMs = nowDate.getTime();
        const wsSettings =
          await repos.workspaceSettings.findByWorkspaceId(workspaceId);
        const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;

        const entries: Array<{
          approval: TaskApprovalRecord;
          onBehalfOfUserId?: UserId;
        }> = [];
        if (scope === "workspace") {
          const allPending =
            await repos.workflowApprovals.listPendingForWorkspace(
              workspaceId,
              nowMs,
            );
          for (const approval of allPending) {
            entries.push({ approval });
          }
        } else {
          const direct = repos.workflowApprovals.listInboxAssignedForUser
            ? await repos.workflowApprovals.listInboxAssignedForUser(
                workspaceId,
                actorUserId,
              )
            : await repos.workflowApprovals.listPendingAssignedForUser(
                workspaceId,
                actorUserId,
                nowMs,
              );
          for (const approval of direct) {
            entries.push({ approval });
          }
          const delegated = repos.workflowApprovals.listInboxDelegatedForUser
            ? await repos.workflowApprovals.listInboxDelegatedForUser(
                workspaceId,
                actorUserId,
                nowMs,
              )
            : await repos.workflowApprovals.listPendingDelegatedForUser(
                workspaceId,
                actorUserId,
                nowMs,
              );
          for (const entry of delegated) {
            entries.push(entry);
          }
        }

        const items: PendingApprovalRequestDto[] = [];
        for (const entry of entries) {
          const { approval, onBehalfOfUserId } = entry;
          if (!approval.operationId) continue;
          const operation =
            await repos.approvalOperations.findByWorkspaceAndId(
              workspaceId,
              approval.operationId,
            );
          if (!operation || operation.state === "committed" || operation.state === "canceled") continue;

          let activeForOperation = true;
          if (scope === "mine") {
            const active = await isUserActiveForOperation(
              repos,
              workspaceId,
              actorUserId,
              operation,
              operation.taskId,
            );
            if (!active) continue;
          } else {
            const access = await evaluateOperationTaskReadAccess(
              repos,
              workspaceId,
              actorUserId,
              operation,
              operation.taskId,
            );
            if (deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off" && access.deniedByDual) {
              continue;
            }
            activeForOperation = access.active;
          }

          const assigneeIds = await repos.workflowApprovals.listAssignees(
            approval.id,
          );
          const answers = await repos.workflowApprovals.listAnswers(
            approval.id,
          );
          const answeredSlots = new Set(answers.map((a) => a.slotUserId));
          const reassignments = await repos.workflowApprovals.listReassignments(
            approval.id,
          );
          const userIdsToLoad = new Set<UserId>([
            operation.requesterUserId,
            ...assigneeIds,
          ]);
          if (onBehalfOfUserId) {
            userIdsToLoad.add(onBehalfOfUserId);
          }
          const usersById = await repos.users.findByIds([...userIdsToLoad]);
          const requester = formatUserDisplayName(
            usersById.get(operation.requesterUserId),
            operation.requesterUserId,
          );
          const onBehalfOfName = onBehalfOfUserId
            ? formatUserDisplayName(
                usersById.get(onBehalfOfUserId),
                onBehalfOfUserId,
              )
            : undefined;
          const assignees: ApprovalAssigneeSummaryDto[] = assigneeIds.map(
            (userId) => ({
              userId,
              displayName: formatUserDisplayName(usersById.get(userId), userId),
              answered: answeredSlots.has(userId),
            }),
          );
          const dueAt =
            approval.dueAtMs !== null && approval.dueAtMs !== undefined
              ? new Date(approval.dueAtMs).toISOString()
              : null;

          if (operation.operationType === WORKFLOW_OPERATION_TYPES.changeSet) {
            const snapshotRecord = operation.immutableSnapshotRef
              ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
                  workspaceId,
                  operation.immutableSnapshotRef,
                )
              : null;
            const snapshot = snapshotRecord
              ? parseSnapshotRecord(snapshotRecord)
              : null;
            const targetCount = snapshot?.payload.targetCount ?? 0;
            const isSubjectStale = await computeOperationSubjectStale(
              repos,
              workspaceId,
              operation,
            );
            const answerability = await computeAnswerabilityForActor(repos, {
              workspaceId,
              actorUserId,
              operation,
              approval,
              assignees: assigneeIds,
              answers,
              isSubjectStale,
              activeForOperation,
              nowMs,
              preferredOnBehalfOfUserId: onBehalfOfUserId,
            });
            items.push({
              requestId: approval.id,
              operationId: operation.id,
              operationType: WORKFLOW_OPERATION_TYPES.changeSet,
              purpose: operation.purpose,
              mode: approval.approvalMode ?? "single",
              taskRef: operation.taskId,
              taskTitle: `Agent change set (${targetCount} tasks)`,
              requestedDueOn: "",
              currentDueOn: null,
              subjectContentVersion: operation.subjectContentVersion,
              delayDays: 0,
              requester,
              requesterUserId: operation.requesterUserId,
              dueAt,
              agent: operation.agentId ?? null,
              reason: operation.reason,
              targetCount,
              immutableSnapshotRef: operation.immutableSnapshotRef ?? null,
              snapshotDigest: snapshot?.contentDigest ?? null,
              changes: snapshot?.payload.changes ?? [],
              canAnswer: answerability.canAnswer,
              unanswerableReason: answerability.unanswerableReason,
              ...(onBehalfOfUserId
                ? { onBehalfOfUserId, onBehalfOfName }
                : {}),
              assignees,
              reassignmentCount: reassignments.length,
            });
            continue;
          }

          const task = await repos.tasks.findById(operation.taskId);
          if (
            !task ||
            task.workspaceId !== workspaceId ||
            task.deletedAt !== null
          ) {
            continue;
          }
          const isSubjectStale = await computeOperationSubjectStale(
            repos,
            workspaceId,
            operation,
            task,
          );
          const answerability = await computeAnswerabilityForActor(repos, {
            workspaceId,
            actorUserId,
            operation,
            approval,
            assignees: assigneeIds,
            answers,
            isSubjectStale,
            activeForOperation,
            nowMs,
            preferredOnBehalfOfUserId: onBehalfOfUserId,
          });
          const delayDays = computeDelayDays(
            operation.previousDueOn,
            operation.requestedDueOn,
            nowDate,
            timeZone,
          );
          items.push({
            requestId: approval.id,
            operationId: operation.id,
            operationType: WORKFLOW_OPERATION_TYPES.dueChange,
            purpose: operation.purpose,
            mode: approval.approvalMode ?? "single",
            taskRef: task.id,
            taskTitle: task.title,
            requestedDueOn: operation.requestedDueOn,
            currentDueOn: task.dueOn,
            subjectContentVersion: operation.subjectContentVersion,
            delayDays,
            requester,
            requesterUserId: operation.requesterUserId,
            dueAt,
            canAnswer: answerability.canAnswer,
            unanswerableReason: answerability.unanswerableReason,
            ...(onBehalfOfUserId
              ? { onBehalfOfUserId, onBehalfOfName }
              : {}),
            assignees,
            reassignmentCount: reassignments.length,
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items,
          },
        };
      });
      // Read-only transactions cannot append to the audit outbox. Persist only access refusals.
      if (!result.ok && (result.status === 403 || result.status === 404)) {
        await deps.uow.run(repos =>
          auditDenial(repos, workspaceId, actorUserId, "approval.list", "forbidden", { workspaceId }));
      }
      return result;
    },

    async getApprovalRequestDetail(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      requestId: string,
    ): Promise<WorkUseCaseResult<ApprovalRequestDetailResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      return deps.uow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.read", "forbidden", { requestId });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const progressSnapshot =
          await repos.workflowApprovals.findProgressSnapshot(
            workspaceId,
            requestId,
          );
        if (!progressSnapshot || !progressSnapshot.approval.operationId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const { approval, assignees, receipt } = progressSnapshot;
        const operation = await repos.approvalOperations.findByWorkspaceAndId(
          workspaceId,
          approval.operationId!,
        );
        if (!operation) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowDate = deps.clock.now();
        const isAssignee = assignees.includes(actorUserId);
        const isRequester = approval.requestedBy === actorUserId;
        const isWorkspaceAdmin = membership.role === "admin";
        const isAuthorizedDelegate =
          !isAssignee &&
          !isRequester &&
          !isWorkspaceAdmin &&
          (await isActiveDelegateForAnyAssignee(
            repos,
            workspaceId,
            actorUserId,
            assignees,
            nowDate.getTime(),
          ));
        if (
          !isAssignee &&
          !isRequester &&
          !isWorkspaceAdmin &&
          !isAuthorizedDelegate
        ) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.read", "forbidden", { requestId });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const opAccess = await evaluateOperationTaskReadAccess(
          repos,
          workspaceId,
          actorUserId,
          operation,
          operation.taskId,
        );
        if (opAccess.deniedByDual || (!opAccess.active && !isWorkspaceAdmin)) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.read", "forbidden", { requestId });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const wsSettings =
          await repos.workspaceSettings.findByWorkspaceId(workspaceId);
        const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const requesterUser = await repos.users.findById(
          operation.requesterUserId,
        );
        const requester =
          requesterUser?.displayName ||
          requesterUser?.email ||
          operation.requesterUserId;
        const task = await repos.tasks.findById(operation.taskId);

        const isChangeSet =
          operation.operationType === WORKFLOW_OPERATION_TYPES.changeSet;
        const snapshotRef =
          receipt?.immutableSnapshotRef ??
          approval.immutableSnapshotRef ??
          operation.immutableSnapshotRef ??
          null;
        const snapshotRecord = snapshotRef
          ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
              workspaceId,
              snapshotRef,
            )
          : null;
        const snapshot = snapshotRecord
          ? parseSnapshotRecord(snapshotRecord)
          : null;

        const targetCount = isChangeSet
          ? (snapshot?.payload.targetCount ?? 0)
          : 1;
        const delayDays = isChangeSet
          ? 0
          : computeDelayDays(
              operation.previousDueOn,
              operation.requestedDueOn,
              nowDate,
              timeZone,
            );

        const assigneeUsers = await repos.users.findByIds(assignees);
        const answeredSlots = new Set(
          progressSnapshot.answers.map((entry) => entry.slotUserId),
        );
        const assigneeSummaries: ApprovalAssigneeSummaryDto[] = assignees.map(
          (userId) => ({
            userId,
            displayName: formatUserDisplayName(assigneeUsers.get(userId), userId),
            answered: answeredSlots.has(userId),
          }),
        );
        const reassignments = (
          await repos.workflowApprovals.listReassignments(approval.id)
        ).map((entry) => ({
          from: entry.fromUserId,
          to: entry.toUserId,
          actor: entry.actorUserId,
          reason: entry.reason,
          at: entry.reassignedAtMs,
        }));

        const isSubjectStale = await computeOperationSubjectStale(
          repos,
          workspaceId,
          operation,
          isChangeSet ? undefined : task,
        );
        const detailAnswerability = await computeAnswerabilityForActor(repos, {
          workspaceId,
          actorUserId,
          operation,
          approval,
          assignees,
          answers: progressSnapshot.answers,
          isSubjectStale,
          activeForOperation: opAccess.active,
          nowMs: nowDate.getTime(),
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            approval: {
              requestId: approval.id,
              operationId: operation.id,
              operationType: isChangeSet
                ? WORKFLOW_OPERATION_TYPES.changeSet
                : WORKFLOW_OPERATION_TYPES.dueChange,
              purpose: operation.purpose,
              mode: approval.approvalMode ?? "single",
              status: approval.status,
              ...(receipt?.reason === "returned"
                ? { decisionReason: "returned" as const }
                : {}),
              requester,
              agent: operation.agentId ?? null,
              reason: operation.reason,
              taskRef: operation.taskId,
              taskTitle: isChangeSet
                ? `Agent change set (${targetCount} tasks)`
                : (task?.title ?? operation.taskId),
              requestedDueOn: operation.requestedDueOn,
              currentDueOn: task?.dueOn ?? operation.previousDueOn,
              subjectContentVersion: operation.subjectContentVersion,
              delayDays,
              targetCount,
              dueAt:
                approval.dueAtMs !== null && approval.dueAtMs !== undefined
                  ? new Date(approval.dueAtMs).toISOString()
                  : null,
              decidedAt: approval.decidedAt ?? null,
              result: toWorkflowApprovalResult(approval.status),
              immutableSnapshotRef: snapshotRef,
              snapshot,
              receipt: receipt ? toReceiptView(receipt) : null,
              canAnswer: detailAnswerability.canAnswer,
              unanswerableReason: detailAnswerability.unanswerableReason,
              assignees: assigneeSummaries,
              reassignments,
            },
          },
        };
      });
    },

    async getApprovalSnapshot(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      snapshotId: string,
    ): Promise<WorkUseCaseResult<ApprovalSnapshotResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      return deps.uow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.snapshot.read", "forbidden", { snapshotId });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const record =
          await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
            workspaceId,
            snapshotId,
          );
        if (!record) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const parsed = parseSnapshotRecord(record);
        if (!parsed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const operation = await repos.approvalOperations.findByWorkspaceAndId(
          workspaceId,
          record.operationId,
        );
        const approvals = await repos.workflowApprovals.listByOperation(
          workspaceId,
          record.operationId,
        );
        const assigneeLists = await Promise.all(
          approvals.map((a) => repos.workflowApprovals.listAssignees(a.id)),
        );
        const allAssignees = Array.from(new Set(assigneeLists.flat()));
        const isAssignee = allAssignees.includes(actorUserId);
        const isRequester = parsed.payload.requesterUserId === actorUserId;
        const isWorkspaceAdmin = membership.role === "admin";
        const isAuthorizedDelegate =
          !isAssignee &&
          !isRequester &&
          !isWorkspaceAdmin &&
          (await isActiveDelegateForAnyAssignee(
            repos,
            workspaceId,
            actorUserId,
            allAssignees,
            deps.clock.now().getTime(),
          ));
        if (
          !isAssignee &&
          !isRequester &&
          !isWorkspaceAdmin &&
          !isAuthorizedDelegate
        ) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.snapshot.read", "forbidden", { snapshotId });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const active = operation
          ? await isUserActiveForOperation(
              repos,
              workspaceId,
              actorUserId,
              operation,
              operation.taskId,
            )
          : true;
        if (!active && !isWorkspaceAdmin) {
          await auditDenial(repos, workspaceId, actorUserId, "approval.snapshot.read", "forbidden", { snapshotId });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            snapshot: parsed,
          },
        };
      });
    },

    async listChangeSetRequests(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      requestedOperationId?: string,
    ): Promise<WorkUseCaseResult<ListChangeSetRequestsResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const result = await runRead<WorkUseCaseResult<ListChangeSetRequestsResponse>>(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const nowMs = deps.clock.now().getTime();
        let ops: ApprovalOperationRecord[];
        if (requestedOperationId === undefined) {
          ops = await repos.approvalOperations.listByWorkspaceAndType(
            workspaceId,
            WORKFLOW_OPERATION_TYPES.changeSet,
          );
        } else {
          const operation = await repos.approvalOperations.findByWorkspaceAndId(
            workspaceId,
            requestedOperationId,
          );
          // Missing or unrelated operations are not permission refusals.
          ops = operation?.operationType === WORKFLOW_OPERATION_TYPES.changeSet ? [operation] : [];
        }
        const items: ChangeSetRequestDto[] = [];
        for (const operation of ops) {
          const opAccess = await evaluateOperationTaskReadAccess(
            repos,
            workspaceId,
            actorUserId,
            operation,
            operation.taskId,
          );
          if (opAccess.deniedByDual || (!opAccess.active && membership.role !== "admin")) {
            if (requestedOperationId !== undefined) return fail(404, "NOT_FOUND", "error.notFound");
            continue;
          }

          const approvals = await repos.workflowApprovals.listByOperation(
            operation.workspaceId,
            operation.id,
          );
          const approval =
            approvals.length > 0 ? approvals[approvals.length - 1]! : null;
          const receipt = approval
            ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                operation.workspaceId,
                approval.id,
              )
            : null;
          const cmdResults = await repos.workflowCommands.listResultsByOperation(
            operation.workspaceId,
            operation.id,
          );
          const snapshotRecord = operation.immutableSnapshotRef
            ? await repos.workflowApprovals.findSnapshotByWorkspaceAndId(
                operation.workspaceId,
                operation.immutableSnapshotRef,
              )
            : null;
          const snapshot = snapshotRecord
            ? parseSnapshotRecord(snapshotRecord)
            : null;
          const requesterUser = await repos.users.findById(
            operation.requesterUserId,
          );
          const applyRefused = cmdResults.some((r) => {
            if (r.commandType !== "apply") return false;
            try {
              const parsed = JSON.parse(r.outcomeJson) as { status?: string };
              return parsed.status === "refused";
            } catch {
              return false;
            }
          });
          const hasRejected = approvals.some((a) => a.status === "rejected");
          const hasExpired = approvals.some(
            (a) =>
              a.status === "expired" ||
              (a.status === "pending" &&
                a.dueAtMs !== null &&
                a.dueAtMs !== undefined &&
                nowMs >= a.dueAtMs),
          );
          const hasCancelled = approvals.some((a) => a.status === "cancelled");
          const latestApproved = approval?.status === "approved";
          let status: ChangeSetRequestStatus;
          if (hasRejected) status = "rejected";
          else if (hasExpired) status = "expired";
          else if (operation.state === "canceled" || hasCancelled)
            status = "canceled";
          else if (
            operation.state === "stale" ||
            (latestApproved && operation.state !== "committed" && applyRefused)
          ) {
            status = "notApplied";
          } else if (operation.state === "committed") status = "applied";
          else if (latestApproved) status = "approved";
          else status = "pending";

          items.push({
            operationId: operation.id,
            operationType: WORKFLOW_OPERATION_TYPES.changeSet,
            status,
            agent: operation.agentId ?? "",
            requesterUserId: operation.requesterUserId,
            requesterName:
              requesterUser?.displayName ||
              requesterUser?.email ||
              operation.requesterUserId,
            reason: operation.reason,
            targetCount: snapshot?.payload.targetCount ?? 0,
            approvalRequestId: approval ? approval.id : null,
            receiptId: receipt ? receipt.id : null,
            immutableSnapshotRef: operation.immutableSnapshotRef ?? null,
            snapshotDigest: snapshot?.contentDigest ?? null,
            changes: snapshot?.payload.changes ?? [],
            createdAt: operation.createdAt,
            updatedAt:
              approval && approval.updatedAt > operation.updatedAt
                ? approval.updatedAt
                : operation.updatedAt,
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items,
          },
        };
      });
      if (!result.ok && (result.status === 403 || result.status === 404)) {
        await deps.uow.run(repos => requestedOperationId === undefined
          ? auditDenial(repos, workspaceId, actorUserId, "changeSet.list", "forbidden", { workspaceId })
          : auditDenial(repos, workspaceId, actorUserId, "changeSet.read", "forbidden", { operationId: requestedOperationId }));
      }
      return result;
    },

    async getChangeSetRequest(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<WorkUseCaseResult<ChangeSetRequestResponse>> {
      const listed = await this.listChangeSetRequests(actor, workspaceId, operationId);
      if (!listed.ok) {
        return listed;
      }
      const found = listed.data.items.find(
        (item) => item.operationId === operationId,
      );
      if (!found) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          request: found,
        },
      };
    },

    async answerPendingApprovalRequest(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      requestId: string,
      input: AnswerApprovalRequestBody,
    ): Promise<WorkUseCaseResult<AnswerApprovalRequestResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!isValidWorkflowApprovalAnswer(input.answer)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let onBehalfOfUserId: UserId | undefined;
      if (input.onBehalfOfUserId !== undefined) {
        if (
          typeof input.onBehalfOfUserId !== "string" ||
          !isValidWorkflowApprovalId(input.onBehalfOfUserId)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        onBehalfOfUserId = input.onBehalfOfUserId;
      }
      let requestKey: string;
      if (input.requestKey !== undefined) {
        if (typeof input.requestKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const normalized = normalizeIdempotencyKey(input.requestKey);
        if (!normalized) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        requestKey = normalized;
      } else {
        requestKey = deps.idGenerator.next("evt");
      }

      const staleRejection = await runRead(async (repos) => {
        const approval = await repos.workflowApprovals.findByWorkspaceAndId(
          workspaceId,
          requestId,
        );
        if (!approval || !approval.operationId || approval.status !== "pending") {
          return false;
        }
        const nowMs = deps.clock.now().getTime();
        if (
          approval.dueAtMs !== null &&
          approval.dueAtMs !== undefined &&
          nowMs >= approval.dueAtMs
        ) {
          return false;
        }
        const existingByKey = await repos.workflowApprovals.findAnswerByKey(
          workspaceId,
          requestKey,
        );
        if (existingByKey) {
          return false;
        }
        const operation = await repos.approvalOperations.findByWorkspaceAndId(
          workspaceId,
          approval.operationId,
        );
        if (!operation) {
          return false;
        }
        const [assignees, answers, isSubjectStale, activeForOperation] =
          await Promise.all([
            repos.workflowApprovals.listAssignees(approval.id),
            repos.workflowApprovals.listAnswers(approval.id),
            computeOperationSubjectStale(repos, workspaceId, operation),
            isUserActiveForOperation(
              repos,
              workspaceId,
              actorUserId,
              operation,
              approval.taskId,
            ),
          ]);
        if (!isSubjectStale || !activeForOperation) {
          return false;
        }
        const evalRes = await computeAnswerabilityForActor(repos, {
          workspaceId,
          actorUserId,
          operation,
          approval,
          assignees,
          answers,
          isSubjectStale,
          activeForOperation,
          nowMs,
          preferredOnBehalfOfUserId: onBehalfOfUserId,
        });
        return evalRes.unanswerableReason === "stale_subject";
      });
      if (staleRejection) {
        return fail(409, "VERSION_CONFLICT", "error.approvalStaleSubject");
      }

      const outcome = await this.answerApproval({
        workspaceId,
        actorUserId,
        requestId,
        answer: input.answer,
        requestKey,
        ...(onBehalfOfUserId !== undefined ? { onBehalfOfUserId } : {}),
      });

      if (outcome.status === "denied") {
        if (outcome.reason === "invalid_request") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (outcome.reason === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (outcome.status === "conflict") {
        return fail(409, "CONFLICT", "error.conflict");
      }
      let receiptId: string | undefined;
      let immutableSnapshotRef: ApprovalSnapshotId | null | undefined;
      let reason: WorkflowApprovalReason | undefined;
      if ("result" in outcome) {
        const refMeta = await runRead(async (repos) => {
          const approval = await repos.workflowApprovals.findByWorkspaceAndId(
            workspaceId,
            requestId,
          );
          const receipt = approval
            ? await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
                workspaceId,
                approval.id,
              )
            : null;
          return {
            receiptId: receipt?.id,
            reason: receipt?.reason === "returned" ? ("returned" as const) : undefined,
            immutableSnapshotRef:
              receipt?.immutableSnapshotRef ??
              approval?.immutableSnapshotRef ??
              null,
          };
        });
        receiptId = refMeta.receiptId;
        immutableSnapshotRef = refMeta.immutableSnapshotRef;
        reason = refMeta.reason;
      }
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          status: outcome.status,
          ...("result" in outcome ? { result: outcome.result } : {}),
          ...(reason ? { reason } : {}),
          ...("replayed" in outcome ? { replayed: outcome.replayed } : {}),
          ...(receiptId ? { receiptId } : {}),
          ...(immutableSnapshotRef ? { immutableSnapshotRef } : {}),
        },
      };
    },

    async reassignPendingApprovalRequest(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      requestId: string,
      input: ReassignApprovalRequestBody,
    ): Promise<WorkUseCaseResult<ReassignApprovalRequestResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.fromUserId !== "string" ||
        !isValidEntityId("usr", input.fromUserId) ||
        typeof input.toUserId !== "string" ||
        !isValidEntityId("usr", input.toUserId) ||
        typeof input.reason !== "string"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const trimmedReason = input.reason.trim();
      if (
        trimmedReason.length === 0 ||
        trimmedReason.length > MAX_REASSIGN_REASON_LENGTH
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let requestKey: string;
      if (input.requestKey !== undefined) {
        if (typeof input.requestKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const normalized = normalizeIdempotencyKey(input.requestKey);
        if (!normalized) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        requestKey = normalized;
      } else {
        requestKey = deps.idGenerator.next("evt");
      }

      const outcome = await this.reassignApproval({
        workspaceId,
        actorUserId,
        requestId,
        fromUserId: input.fromUserId as UserId,
        toUserId: input.toUserId as UserId,
        reason: trimmedReason,
        requestKey,
      });

      if (outcome.status === "conflict") {
        return fail(409, "CONFLICT", "error.conflict");
      }
      if (outcome.status === "refused") {
        switch (outcome.reason) {
          case "forbidden":
            return fail(403, "FORBIDDEN", "error.forbidden");
          case "not_found":
            return fail(404, "NOT_FOUND", "error.notFound");
          case "closed":
            return fail(409, "CONFLICT", "workbench.inbox.reassignError.closed");
          case "answered":
            return fail(409, "CONFLICT", "workbench.inbox.reassignError.answered");
          case "self_approval":
            return fail(
              400,
              "VALIDATION_ERROR",
              "workbench.inbox.reassignError.selfApproval",
            );
          case "already_assigned":
            return fail(
              400,
              "VALIDATION_ERROR",
              "workbench.inbox.reassignError.alreadyAssigned",
            );
          case "not_assigned":
            return fail(
              400,
              "VALIDATION_ERROR",
              "workbench.inbox.reassignError.notAssigned",
            );
          case "invalid_target":
            return fail(
              400,
              "VALIDATION_ERROR",
              "workbench.inbox.reassignError.invalidTarget",
            );
          default:
            return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          status: "moved",
          replayed: outcome.replayed,
          requestId: requestId as TaskApprovalId,
          fromUserId: input.fromUserId as UserId,
          toUserId: input.toUserId as UserId,
        },
      };
    },

    async listUserApprovalDelegations(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<ListApprovalDelegationsResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const result = await runRead<WorkUseCaseResult<ListApprovalDelegationsResponse>>(async (repos) => {
        const membership = await findActiveWorkspaceMembership(
          repos,
          workspaceId,
          actorUserId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const rows = await repos.workflowApprovals.listDelegationsForUser(
          workspaceId,
          actorUserId,
        );
        const userIds = new Set<UserId>();
        for (const row of rows) {
          userIds.add(row.fromUserId);
          userIds.add(row.toUserId);
        }
        const usersById = await repos.users.findByIds([...userIds]);
        const nowMs = deps.clock.now().getTime();
        const toDto = (row: ApprovalDelegationRecord): ApprovalDelegationDto => ({
          id: row.id,
          workspaceId: row.workspaceId,
          fromUserId: row.fromUserId,
          fromDisplayName: formatUserDisplayName(
            usersById.get(row.fromUserId),
            row.fromUserId,
          ),
          toUserId: row.toUserId,
          toDisplayName: formatUserDisplayName(
            usersById.get(row.toUserId),
            row.toUserId,
          ),
          startsAt: new Date(row.startsAtMs).toISOString(),
          endsAt: new Date(row.endsAtMs).toISOString(),
          revokedAt:
            row.revokedAtMs !== null
              ? new Date(row.revokedAtMs).toISOString()
              : null,
          status: deriveDelegationStatus(row, nowMs),
          createdAt: row.createdAt,
        });
        const granted: ApprovalDelegationDto[] = [];
        const received: ApprovalDelegationDto[] = [];
        for (const row of rows) {
          const dto = toDto(row);
          if (row.fromUserId === actorUserId) {
            granted.push(dto);
          }
          if (row.toUserId === actorUserId) {
            received.push(dto);
          }
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            granted,
            received,
          },
        };
      });
      if (!result.ok && (result.status === 403 || result.status === 404)) {
        await deps.uow.run(repos =>
          auditDenial(repos, workspaceId, actorUserId, "approval.delegation.list", "forbidden", { workspaceId }));
      }
      return result;
    },

    async createUserApprovalDelegation(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateApprovalDelegationBody,
    ): Promise<WorkUseCaseResult<CreateApprovalDelegationResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainRecord(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.toUserId !== "string" ||
        !isValidEntityId("usr", input.toUserId)
      ) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "settings.delegations.error.invalidTarget",
        );
      }
      const startsAtMs = parseDelegationTimestampMs(input.startsAt);
      const endsAtMs = parseDelegationTimestampMs(input.endsAt);
      if (
        startsAtMs === null ||
        endsAtMs === null ||
        startsAtMs >= endsAtMs ||
        endsAtMs - startsAtMs > MAX_HTTP_DELEGATION_MS
      ) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "settings.delegations.error.invalidPeriod",
        );
      }
      let requestKey: string;
      if (input.requestKey !== undefined) {
        if (typeof input.requestKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const normalized = normalizeIdempotencyKey(input.requestKey);
        if (!normalized) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        requestKey = normalized;
      } else {
        requestKey = deps.idGenerator.next("evt");
      }

      const outcome = await this.delegateApproval({
        workspaceId,
        fromUserId: actorUserId,
        toUserId: input.toUserId as UserId,
        startsAtMs,
        endsAtMs,
        requestKey,
      });

      if (outcome.status === "conflict") {
        return fail(409, "CONFLICT", "error.conflict");
      }
      if (outcome.status === "refused") {
        if (outcome.reason === "forbidden") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (outcome.reason === "invalid_target") {
          return fail(
            400,
            "VALIDATION_ERROR",
            "settings.delegations.error.invalidTarget",
          );
        }
        return fail(
          400,
          "VALIDATION_ERROR",
          "settings.delegations.error.invalidPeriod",
        );
      }

      const delegation = await runRead(async (repos) => {
        const record =
          await repos.workflowApprovals.findDelegationByWorkspaceAndId(
            workspaceId,
            outcome.delegationId,
          );
        if (!record) {
          return null;
        }
        const usersById = await repos.users.findByIds([
          record.fromUserId,
          record.toUserId,
        ]);
        const nowMs = deps.clock.now().getTime();
        const dto: ApprovalDelegationDto = {
          id: record.id,
          workspaceId: record.workspaceId,
          fromUserId: record.fromUserId,
          fromDisplayName: formatUserDisplayName(
            usersById.get(record.fromUserId),
            record.fromUserId,
          ),
          toUserId: record.toUserId,
          toDisplayName: formatUserDisplayName(
            usersById.get(record.toUserId),
            record.toUserId,
          ),
          startsAt: new Date(record.startsAtMs).toISOString(),
          endsAt: new Date(record.endsAtMs).toISOString(),
          revokedAt:
            record.revokedAtMs !== null
              ? new Date(record.revokedAtMs).toISOString()
              : null,
          status: deriveDelegationStatus(record, nowMs),
          createdAt: record.createdAt,
        };
        return dto;
      });
      if (!delegation) {
        return fail(503, "INTERNAL_ERROR", "error.generic");
      }
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          delegation,
          replayed: outcome.replayed,
        },
      };
    },

    async revokeUserApprovalDelegation(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      delegationId: string,
    ): Promise<WorkUseCaseResult<RevokeApprovalDelegationResponse>> {
      const actorUserId = actor.userId;
      if (!actorUserId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("adg", delegationId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const outcome = await this.revokeApprovalDelegation({
        workspaceId,
        actorUserId,
        delegationId,
      });
      if (outcome.status === "refused") {
        if (outcome.reason === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          delegationId: delegationId as ApprovalDelegationId,
          status: "revoked",
          replayed: outcome.replayed,
        },
      };
    },
  };
}

export type WorkflowApprovalUseCases = ReturnType<
  typeof createWorkflowApprovalUseCases
>;
