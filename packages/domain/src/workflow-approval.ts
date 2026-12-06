/**
 * Workflow-originated approval primitives, Draflow ApprovalPort contract types,
 * and Proposal v0.3 §7.4 aggregation logic.
 *
 * Intentionally zero-dependency so `@prood/domain` stays portable to edge and
 * browser bundles.
 */

import type { TaskApprovalStatus } from "./collaboration.js";
import type { UserId } from "./id.js";

export const MAX_WORKFLOW_APPROVAL_ID_LENGTH = 256;
export const MAX_AGENT_CHANGE_SET_SIZE = 20;

export const WORKFLOW_OPERATION_TYPES = {
  dueChange: "task.dueChange",
  changeSet: "agent.taskChangeSet",
} as const;

export type WorkflowOperationType =
  (typeof WORKFLOW_OPERATION_TYPES)[keyof typeof WORKFLOW_OPERATION_TYPES];

export type WorkflowApprovalSource = "manual" | "workflow";

export type WorkflowApprovalMode = "single" | "all" | "any";

/**
 * Terminal decision values matching Draflow's `ApprovalResult` contract
 * (note US spelling `'canceled'` on the Draflow contract boundary).
 */
export type WorkflowApprovalResult =
  | "approved"
  | "rejected"
  | "expired"
  | "canceled";

/**
 * Why a decision ended as it did when `result` alone does not distinguish it.
 * `returned` marks a send-back (`D-H2-2`, ADR 0003 §10). Absent otherwise.
 */
export type WorkflowApprovalReason = "returned";

export type WorkflowApprovalAnswerValue = "approve" | "reject" | "return";

export type ApprovalOperationState =
  | "open"
  | "committed"
  | "canceled"
  | "stale";

export interface WorkflowApprovalWaitRequest {
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  policyId: string;
  policyRevision: number;
}

export interface WorkflowApprovalCreateRequest
  extends WorkflowApprovalWaitRequest {
  tenantId: string;
  runId: string;
  nodeId: string;
}

export interface WorkflowApprovalDecision {
  requestId: string;
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  result: WorkflowApprovalResult;
  decidedAt: number;
  recordRef: string;
  /** Present only on a send-back `rejected` decision (`'returned'`). Absent otherwise. */
  reason?: WorkflowApprovalReason;
}

export interface WorkflowApprovalPort {
  create(
    request: WorkflowApprovalCreateRequest,
    key: string,
    signal: AbortSignal,
  ): Promise<
    | { status: "created" | "existing"; requestId: string }
    | { status: "conflict" | "rejected"; reason: string }
  >;
  query(
    requestId: string,
    signal: AbortSignal,
  ): Promise<
    | { status: "pending" }
    | { status: "terminal"; decision: WorkflowApprovalDecision }
    | { status: "unknown" }
  >;
  cancel(
    requestId: string,
    key: string,
    signal: AbortSignal,
  ): Promise<
    | { status: "canceled" }
    | { status: "alreadyTerminal"; decision: WorkflowApprovalDecision }
  >;
}

export interface WorkflowApprovalReceiptDecision {
  actor: string;
  answer: WorkflowApprovalAnswerValue;
  /** The assignee a delegate answered for (`D-H2-5`). Absent when the assignee answered. */
  onBehalfOf?: string;
}

export interface WorkflowApprovalReassignmentRecord {
  from: string;
  to: string;
  actor: string;
  reason: string;
  at: number;
}

export interface WorkflowApprovalReceipt {
  receiptId: string;
  requestId: string;
  tenantId: string;
  resourceType: string;
  resourceId: string;
  purpose: string;
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  subjectContentVersion: number;
  definitionId: string;
  definitionRevision: number;
  result: WorkflowApprovalResult;
  decidedAt: number;
  mode: WorkflowApprovalMode;
  assignees: string[];
  decisions: WorkflowApprovalReceiptDecision[];
  /** Present only on a send-back `rejected` decision (`'returned'`). Absent otherwise. */
  reason?: WorkflowApprovalReason;
  /** Ordered reassignment history (`D-H2-4`). Absent when none occurred. */
  reassignments?: WorkflowApprovalReassignmentRecord[];
  immutableSnapshotRef?: string;
}

export type WorkflowReassignRefusal =
  | "forbidden"
  | "not_found"
  | "closed"
  | "not_assigned"
  | "answered"
  | "self_approval"
  | "already_assigned"
  | "invalid_target"
  | "invalid_input";

export type WorkflowReassignOutcome =
  | { status: "moved"; replayed: boolean }
  | { status: "conflict" }
  | { status: "refused"; reason: WorkflowReassignRefusal };

export type WorkflowDelegateRefusal =
  | "forbidden"
  | "invalid_target"
  | "invalid_period";

export type WorkflowDelegateOutcome =
  | { status: "delegated"; delegationId: string; replayed: boolean }
  | { status: "conflict" }
  | { status: "refused"; reason: WorkflowDelegateRefusal };

export type WorkflowRevokeDelegationOutcome =
  | { status: "revoked"; replayed: boolean }
  | { status: "refused"; reason: "forbidden" | "not_found" };

export interface WorkflowApprovalDecisionEvent {
  organization: string;
  eventId: string;
  decision: WorkflowApprovalDecision;
}

export type WorkflowCommandType = "execute" | "cancel";

export type WorkflowRejectReason =
  | "forbidden"
  | "not_found"
  | "conflict"
  | "already_committed"
  | "operation_canceled"
  | "missing_receipt"
  | "not_approved"
  | "receipt_mismatch"
  | "stale_subject"
  | "stale_version";

export interface WorkflowExecuteCommand {
  tenantId: string;
  actor: string;
  commandId: string;
  operationId: string;
  expectedRecordVersion: number;
  receiptRef?: string;
}

export type WorkflowExecuteOutcome =
  | { status: "committed"; recordVersion: number; replayed: boolean }
  | { status: "rejected"; reason: WorkflowRejectReason }
  | { status: "retryable" };

export type WorkflowCancelOperationReason =
  | "withdrawn"
  | "rejected"
  | "expired"
  | "canceled";

export interface WorkflowCancelOperationCommand {
  tenantId: string;
  actor: string;
  commandId: string;
  operationId: string;
  reason: WorkflowCancelOperationReason;
}

export type WorkflowCancelOperationOutcome =
  | { status: "canceled"; replayed: boolean }
  | { status: "alreadyCommitted" }
  | { status: "rejected"; reason: WorkflowRejectReason };

export interface WorkflowBusinessEvent {
  tenantId: string;
  eventId: string;
  eventType: string;
  eventSchemaVersion: number;
  resourceType: string;
  resourceId: string;
  recordVersion: number;
  operationId: string;
  causationId: string;
  correlationId: string;
  occurredAt: number;
}

const MODE_SET = /*#__PURE__*/ new Set<string>(["single", "all", "any"]);
const ANSWER_SET = /*#__PURE__*/ new Set<string>([
  "approve",
  "reject",
  "return",
]);

export function isValidWorkflowApprovalMode(
  value: unknown,
): value is WorkflowApprovalMode {
  return typeof value === "string" && MODE_SET.has(value);
}

export function isValidWorkflowApprovalAnswer(
  value: unknown,
): value is WorkflowApprovalAnswerValue {
  return typeof value === "string" && ANSWER_SET.has(value);
}

export function isValidWorkflowApprovalId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_WORKFLOW_APPROVAL_ID_LENGTH
  );
}

export function toWorkflowApprovalResult(
  status: TaskApprovalStatus,
): WorkflowApprovalResult | null {
  switch (status) {
    case "pending":
      return null;
    case "approved":
      return "approved";
    case "rejected":
      return "rejected";
    case "cancelled":
      return "canceled";
    case "expired":
      return "expired";
  }
}

export function fromWorkflowApprovalResult(
  result: WorkflowApprovalResult,
): Exclude<TaskApprovalStatus, "pending"> {
  return result === "canceled" ? "cancelled" : result;
}

/**
 * Normalizes a policy's resolved approver list by removing duplicate user IDs
 * while preserving first-seen order.
 */
export function normalizeApprovalAssignees(
  approvers: readonly UserId[],
): UserId[] {
  const seen = new Set<UserId>();
  const normalized: UserId[] = [];
  for (const userId of approvers) {
    if (!seen.has(userId)) {
      seen.add(userId);
      normalized.push(userId);
    }
  }
  return normalized;
}

/**
 * Aggregates recorded approver answers under Proposal v0.3 §7.4 and H2 (`D-H2-2`, `D-H2-3`).
 *
 * - Any `'return'` (send-back) immediately yields `'rejected'` in EVERY mode
 *   (`single`, `all`, and `any`).
 * - `single` / `all`: any rejection immediately yields `'rejected'`; all
 *   `assigneeCount` approvals yield `'approved'`; otherwise still pending.
 * - `any`: any approval immediately yields `'approved'`; all `assigneeCount`
 *   rejections yield `'rejected'`; otherwise still pending.
 *
 * Revoked/lapsed assignees are never removed from `assigneeCount`.
 */
export function aggregateApprovalAnswers(
  mode: WorkflowApprovalMode,
  assigneeCount: number,
  answers: ReadonlyArray<{ answer: WorkflowApprovalAnswerValue }>,
): "approved" | "rejected" | undefined {
  let approvals = 0;
  let rejections = 0;
  for (const entry of answers) {
    if (entry.answer === "return") {
      return "rejected";
    }
    if (entry.answer === "approve") {
      approvals += 1;
    } else {
      rejections += 1;
    }
  }
  if (mode === "any") {
    if (approvals > 0) {
      return "approved";
    }
    return rejections === assigneeCount ? "rejected" : undefined;
  }
  if (rejections > 0) {
    return "rejected";
  }
  return approvals === assigneeCount ? "approved" : undefined;
}

/**
 * Returns `'returned'` when a terminal `'rejected'` decision was caused by a
 * send-back answer, and `undefined` for all other outcomes (plain reject,
 * approve, expire, cancel).
 */
export function resolveApprovalDecisionReason(
  result: WorkflowApprovalResult,
  answers: ReadonlyArray<{ answer: WorkflowApprovalAnswerValue }>,
): WorkflowApprovalReason | undefined {
  if (
    result === "rejected" &&
    answers.some((entry) => entry.answer === "return")
  ) {
    return "returned";
  }
  return undefined;
}

/**
 * Produces a deterministic fingerprint for `ApprovalPort.create` idempotency
 * comparisons. `runId` and `nodeId` are intentionally excluded because they
 * are tracing metadata, not part of request identity.
 */
export function canonicalApprovalCreateFingerprint(input: {
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  policyId: string;
  policyRevision: number;
}): string {
  return JSON.stringify([
    input.operationId,
    input.approvalStepId,
    input.occurrence,
    input.policyId,
    input.policyRevision,
  ]);
}

export function canonicalExecuteCommandFingerprint(input: {
  operationId: string;
  expectedRecordVersion: number;
  receiptRef?: string | null;
}): string {
  return JSON.stringify([
    input.operationId,
    input.expectedRecordVersion,
    input.receiptRef ?? null,
  ]);
}

export function canonicalCancelOperationFingerprint(input: {
  operationId: string;
  reason: WorkflowCancelOperationReason;
}): string {
  return JSON.stringify([input.operationId, input.reason]);
}
