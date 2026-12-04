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
  /**
   * Present on a host that delivers business requests and approval decisions to Draflow
   * through a queue of its own (I1a plan D-I1). Cases that need it are skipped without it.
   */
  readonly workflowDelivery?: WorkflowDelivery;
  /**
   * Present on a host that runs Draflow's business commands (ADR 0004 §2, I1a plan D-I3 to
   * D-I5). Cases that need it are skipped without it.
   */
  readonly commands?: HostCommands;
  /** Releases what the host holds. Called once per case. */
  close?(): Promise<void>;
}

/**
 * The host's queue of events for Draflow, as in Phase 8: an event is queued in the same
 * commit as what it reports, claimed under a lease, and confirmed with Draflow's durable
 * receipt. A claim whose lease runs out is delivered again under the same `eventId`.
 */
export interface WorkflowDelivery {
  /**
   * Leases the tenant's oldest delivery that is not confirmed and not under an unexpired
   * lease, in commit order, to `leaseToken` for `leaseMs`. Undefined when none is due.
   */
  claim(input: { tenantId: string; leaseToken: string; leaseMs: number }): Promise<Delivery | undefined>;
  /**
   * Records Draflow's receipt (the run it started, or the decision it took). True when
   * `leaseToken` holds the delivery's latest lease, also once that lease has run out if
   * nobody claimed it since, and for a resend of the same confirmation. False otherwise:
   * a stale lease cannot confirm what another claimant now holds.
   */
  confirm(input: { tenantId: string; deliveryId: string; leaseToken: string; receipt: string }): Promise<boolean>;
}

/** One claim of a queued event. */
export type Delivery = {
  deliveryId: string;
  /** The event's own ID. The same on every delivery of the event. */
  eventId: string;
  /** 1 on the first claim, one more on each claim after a lease ran out. */
  attempt: number;
} & (
  | { eventType: 'operation.requested'; payload: OperationRequested }
  | { eventType: 'approval.decision.committed'; payload: DecisionEvent }
);

/**
 * A business request as Draflow starts a workflow from it (in Prood, `dueChange.requested`).
 * Values are the resource's subject: in the reference flow, due dates as `YYYY-MM-DD`.
 */
export interface OperationRequested {
  tenantId: string;
  operationId: string;
  resourceType: string;
  resourceId: string;
  previousSubject: string;
  requestedSubject: string;
  /** The subject version the request was made against. */
  subjectContentVersion: number;
  /**
   * Whole days from the previous to the requested date, as the host counts them in the
   * resource's time zone (proposal 6.3). Negative when the date moves earlier.
   */
  delayDays: number;
}

/**
 * Business commands Draflow runs, for one tenant: the shape of `HostCommandPort` in
 * `@draflow/host-command`, repeated here so the kit depends on no other package for it.
 * Draflow never names an actor: the host runs each command as the principal it fixed for
 * the operation (the requester, I1a plan D-I4).
 *
 * - `apply` (input `{}`) applies an approved operation. It checks the approval record, the
 *   subject version and the operation, but no record version: an edit of another field
 *   does not stop it (I1a plan 6.4). `succeeded` carries `{ recordVersion }`.
 * - `close` (input `{ reason }`, the request's terminal result: `rejected`, `expired` or
 *   `canceled`) closes an open operation. An operation already closed also succeeds; one
 *   already applied is refused with `already_committed`.
 * - `record` (input `{ target, status, reference? }`) records what happened to an applied
 *   operation outside the host, such as a calendar entry (I1a plan D-I5). It never changes
 *   the resource. `status` is `reflected` or `failed`.
 *
 * Each outcome is stored under the command's type and ID. The same command again returns
 * it with `replayed: true`; the same ID with another operation or input is refused with
 * `conflict`.
 */
export interface HostCommands {
  port(tenantId: string): CommandPort;
  /** What `record` saved for an operation, in commit order. */
  reflections(tenantId: string, operationId: string): Promise<Reflection[]>;
}

export interface CommandPort {
  execute(command: PortCommand, signal: AbortSignal): Promise<PortOutcome>;
  result(ref: { type: string; commandId: string }, signal: AbortSignal): Promise<PortOutcome | { status: 'unknown' }>;
}

export interface PortCommand {
  type: string;
  commandId: string;
  operationId: string;
  input: { [key: string]: unknown };
}

export type PortOutcome =
  | { status: 'succeeded'; data: { [key: string]: unknown }; replayed: boolean }
  | { status: 'refused'; reason: string }
  | { status: 'retryable' };

export interface Reflection {
  commandId: string;
  target: string;
  status: 'reflected' | 'failed';
  reference?: string;
  recordedAt: number;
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
