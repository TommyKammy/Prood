import type { ApprovalDecision, ApprovalPort, ApprovalResult } from './human-task-approval.js';

/**
 * What a host exposes to the conformance kit. A host implements it over its own
 * application layer (for Prood, its use cases and repositories); the kit then checks
 * the approval record contract (proposal v0.3, chapter 7) and the business update
 * contract (chapter 9) through it, with synthetic data only.
 *
 * The kit never reaches into the host's storage. Everything it observes goes through
 * these calls, so a host is free in how it stores records, locks rows or numbers IDs.
 */
export interface ConformanceHost {
  /**
   * The approval port Draflow holds for one organization. The host maps the
   * organization to its tenant: a port must not see or change another tenant's requests.
   */
  approvals(tenantId: string): ApprovalPort;
  /** The host's authoritative clock, which the kit moves forward. */
  readonly clock: { now(): number; advance(ms: number): void | Promise<void> };
  /** Creates a fresh tenant with synthetic records. Each call is independent. */
  setup(): Promise<Scene>;

  // Approval records (chapter 7).
  /** An approver's answer, as the host's own answer screen would submit it. */
  answer(input: AnswerInput): Promise<AnswerOutcome>;
  /** Cancels a pending task by an authorized user (not a run cancel). */
  cancelTask(input: { tenantId: string; actor: string; requestId: string }): Promise<CancelTaskOutcome>;
  /** Runs the host's due-date sweep once, as its shared scheduler would. */
  runExpiry(): Promise<void>;
  /** The committed approval record of a request, or undefined if there is none (yet). */
  receipt(tenantId: string, requestId: string): Promise<Receipt | undefined>;
  /** Every decision event the host's outbox holds for a tenant, in commit order. */
  decisionEvents(tenantId: string): Promise<DecisionEvent[]>;
  /** Ends a user's access in the tenant (account disabled or membership removed). */
  revoke(tenantId: string, userId: string): Promise<void>;

  // Business updates (chapter 9).
  /** Registers a business request (an open operation) to change the resource's subject. */
  openOperation(input: { tenantId: string; actor: string; value: string }): Promise<{ operationId: string }>;
  /** The final command that applies an approved operation. */
  execute(command: ExecuteCommand): Promise<CommandOutcome>;
  /** Cancels an open operation: withdrawn by its requester, or closed by a decision. */
  cancelOperation(command: CancelOperationCommand): Promise<CancelOperationOutcome>;
  /** A person edits the resource directly, outside any operation. */
  edit(input: EditInput): Promise<{ status: 'saved'; recordVersion: number } | { status: 'rejected'; reason: string }>;
  /** The resource as the host holds it now. */
  record(tenantId: string): Promise<ResourceState>;
  /** Fetches a stored command result again, as its caller would after losing the response. */
  commandResult(input: {
    tenantId: string;
    actor: string;
    commandType: 'execute' | 'cancel';
    commandId: string;
  }): Promise<CommandOutcome | CancelOperationOutcome | { status: 'rejected'; reason: 'forbidden' | 'not_found' }>;
  /**
   * The business events the final commands (`execute` and `cancelOperation`) put in a
   * tenant's outbox, in commit order. Events of the business request itself (what
   * `openOperation` records, such as `dueChange.requested`) are left out.
   */
  businessEvents(tenantId: string): Promise<BusinessEvent[]>;

  /**
   * Optional fault injection. Cases that need it are skipped without it. `arm` makes
   * the next state-changing call stop at the boundary: `beforeCommit` throws with
   * nothing saved, `afterCommit` saves everything and then throws, as if the response
   * were lost, and `receiptLookup` fails the next approval record lookup temporarily.
   */
  readonly faults?: { arm(boundary: FaultBoundary): void };
  /**
   * Present on a host that aggregates several approvers in one request under ALL or ANY
   * (H1b, proposal 7.4). Cases that need it are skipped without it. A host without it is
   * checked at the H1a level, where a policy that resolves to two or more approvers is
   * refused.
   */
  readonly multiApproval?: {
    /**
     * Changes whom a policy's approver source (a role or group) holds now, as an
     * administrator would, without a new policy revision. Requests already created keep
     * the assignees they were created with.
     */
    setApprovers(tenantId: string, policyId: string, users: readonly string[]): Promise<void>;
  };
  /** Releases what the host holds. Called once per case. */
  close?(): Promise<void>;
}

export type FaultBoundary = 'beforeCommit' | 'afterCommit' | 'receiptLookup';

/**
 * One tenant with synthetic records: a requester, the approvers the policies resolve to,
 * a member with no assignment, and a resource whose subject an operation asks to change
 * (in the reference flow, a task's due date).
 */
export interface Scene {
  tenantId: string;
  requester: string;
  approver: string;
  /** The other approver of the multi-approver policies. */
  secondApprover: string;
  /** A member of the tenant who is not assigned to approve. */
  member: string;
  /** A tenant and user that exist alongside, to check tenant boundaries. */
  foreign: { tenantId: string; user: string };
  /** The approval step the operation needs. */
  approvalStepId: string;
  /** How long after its creation a request is due, under the host's policy. */
  approvalMs: number;
  /** Resolves to `approver` alone. */
  policy: PolicyRef;
  /** Resolves to nobody. */
  emptyPolicy: PolicyRef;
  /** Resolves to the requester. */
  selfPolicy: PolicyRef;
  /** `approver` and `secondApprover` under ALL. Refused at the H1a level. */
  allPolicy: PolicyRef;
  /** `approver` and `secondApprover` under ANY. Refused at the H1a level. */
  anyPolicy: PolicyRef;
  /** Lists `approver` twice and `secondApprover` once, under ALL: two assignees once normalized. */
  duplicatePolicy: PolicyRef;
  /** `approver` and the requester under ANY. Refused: the set includes the requester. */
  groupSelfPolicy: PolicyRef;
}

export interface PolicyRef {
  id: string;
  revision: number;
}

export interface AnswerInput {
  tenantId: string;
  actor: string;
  requestId: string;
  answer: 'approve' | 'reject';
  /** Identifies this answer request. The same key with the same answer is a resend. */
  requestKey: string;
}

export type AnswerOutcome =
  /** The answer decided the task. `replayed` is true for a resend of the same request. */
  | { status: 'accepted'; result: ApprovalResult; replayed: boolean }
  /** The answer was saved, and the task waits for other assignees. */
  | { status: 'recorded'; replayed: boolean }
  /** The assignee had already answered, or a different answer under the same request key. */
  | { status: 'conflict' }
  /** The task had already ended without this assignee's answer, or its due time had come. */
  | { status: 'closed'; result: ApprovalResult }
  | { status: 'denied'; reason: string };

export type CancelTaskOutcome =
  | { status: 'canceled' }
  | { status: 'alreadyTerminal'; result: ApprovalResult }
  | { status: 'denied'; reason: string };

/** A host's approval record (proposal 7.5). */
export interface Receipt {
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
  result: ApprovalResult;
  decidedAt: number;
  /** How the answers were aggregated, fixed by the policy. */
  mode: ApprovalMode;
  /** The assignees fixed when the request was created, normalized (no duplicates). */
  assignees: string[];
  /**
   * Every answer accepted before the task ended, in order. An expiry or cancel keeps the
   * answers given until then.
   */
  decisions: { actor: string; answer: 'approve' | 'reject' }[];
}

/** `single` is one assignee (H1a). `all` and `any` follow the table in proposal 7.4. */
export type ApprovalMode = 'single' | 'all' | 'any';

/** A decision event as the host's outbox delivers it to Draflow. */
export interface DecisionEvent {
  organization: string;
  eventId: string;
  decision: ApprovalDecision;
}

export interface ExecuteCommand {
  tenantId: string;
  actor: string;
  commandId: string;
  operationId: string;
  expectedRecordVersion: number;
  /** A receipt the caller names. The host checks it; it is never proof by itself. */
  receiptRef?: string;
}

/** Why a command was refused. Each is final: a plain retry gets the same answer. */
export type RejectReason =
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'already_committed'
  | 'operation_canceled'
  | 'missing_receipt'
  | 'not_approved'
  | 'receipt_mismatch'
  | 'stale_subject'
  | 'stale_version';

export type CommandOutcome =
  | { status: 'committed'; recordVersion: number; replayed: boolean }
  | { status: 'rejected'; reason: RejectReason }
  /** A temporary failure (for example, the approval record lookup was unavailable). */
  | { status: 'retryable' };

export interface CancelOperationCommand {
  tenantId: string;
  actor: string;
  commandId: string;
  operationId: string;
  /** `withdrawn` by the requester, or the terminal result of the operation's request. */
  reason: 'withdrawn' | 'rejected' | 'expired' | 'canceled';
}

export type CancelOperationOutcome =
  | { status: 'canceled'; replayed: boolean }
  | { status: 'alreadyCommitted' }
  | { status: 'rejected'; reason: RejectReason };

export interface EditInput {
  tenantId: string;
  actor: string;
  /** `subject` is what operations ask to change; `note` is an unrelated field. */
  field: 'subject' | 'note';
  value: string;
  expectedRecordVersion: number;
}

export interface ResourceState {
  resourceType: string;
  resourceId: string;
  subject: string;
  note: string;
  /** Advances on every change; guards concurrent updates. */
  recordVersion: number;
  /** Advances only when the approved subject changes. */
  subjectContentVersion: number;
}

/** A business event (proposal 9.2). */
export interface BusinessEvent {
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
