import type { ApprovalCreateRequest, ApprovalDecision, ApprovalPort, ApprovalResult } from './human-task-approval.js';
import type {
  AnswerInput,
  AnswerOutcome,
  ApprovalMode,
  BusinessEvent,
  CancelOperationCommand,
  CancelOperationOutcome,
  CancelTaskOutcome,
  CommandOutcome,
  ConformanceHost,
  DecisionEvent,
  Delivery,
  EditInput,
  ExecuteCommand,
  FaultBoundary,
  PolicyRef,
  PortCommand,
  PortOutcome,
  Receipt,
  Reflection,
  RejectReason,
  ResourceState,
  Scene,
} from './contract.js';

const RESOURCE_TYPE = 'task';
const PURPOSE = 'change-due-date';
const APPROVAL_STEP = 'manager';
/** How long an approval request stays open, from the host's policy. */
export const TEST_HOST_APPROVAL_MS = 3 * 86_400_000;

interface Task {
  requestId: string;
  tenantId: string;
  key: string;
  fingerprint: string;
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  policy: PolicyRef;
  mode: ApprovalMode;
  /** Fixed at creation, normalized. Never re-resolved. */
  assignees: string[];
  /** Answers accepted so far, one per assignee, in order. */
  answers: Receipt['decisions'];
  dueAt: number;
  subjectContentVersion: number;
  state: 'pending' | ApprovalResult;
  receipt?: Receipt;
  /** The cancel key that ended it, when Draflow canceled it. */
  cancelKey?: string;
}

interface Operation {
  operationId: string;
  requester: string;
  value: string;
  /** The subject when the request was made. */
  previous: string;
  /** The subject version the request was made against. Fixed for the operation's life. */
  subjectContentVersion: number;
  state: 'open' | 'committed' | 'canceled';
}

interface Policy {
  revision: number;
  mode: ApprovalMode;
  /** The approver source as it stands now, before normalization. */
  approvers: string[];
}

/** The task's result once its answers settle it under its mode, or undefined while pending. */
function aggregate(task: Task): ApprovalResult | undefined {
  const approvals = task.answers.filter((entry) => entry.answer === 'approve').length;
  const rejections = task.answers.length - approvals;
  const everyone = task.assignees.length;
  if (task.mode === 'any') {
    if (approvals > 0) return 'approved';
    return rejections === everyone ? 'rejected' : undefined;
  }
  if (rejections > 0) return 'rejected';
  return approvals === everyone ? 'approved' : undefined;
}

interface Tenant {
  id: string;
  users: Map<string, { active: boolean }>;
  policies: Map<string, Policy>;
  resource: ResourceState;
  operations: Map<string, Operation>;
  tasks: Map<string, Task>;
  keys: Map<string, string>;
  /** By request key. `result` is the task's result when the answer decided it. */
  answers: Map<string, { requestId: string; actor: string; answer: string; result?: ApprovalResult }>;
  commands: Map<string, { fingerprint: string; outcome: CommandOutcome | CancelOperationOutcome | PortOutcome }>;
  decisionEvents: DecisionEvent[];
  businessEvents: BusinessEvent[];
  /** The workflow delivery queue, in commit order. */
  deliveries: QueuedDelivery[];
  reflections: Map<string, Reflection[]>;
}

type QueuedDelivery = Omit<Delivery, 'attempt'> & {
  attempt: number;
  lease?: { token: string; until: number };
  confirmed?: { token: string; receipt: string };
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Days between two `YYYY-MM-DD` dates. The test host keeps every resource in UTC. */
const days = (from: string, to: string) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86_400_000);
const isDate = (value: string) => DATE.test(value) && new Date(value + 'T00:00:00Z').toISOString().startsWith(value);

/**
 * The minimal host the conformance kit runs against: synthetic tenants held in memory.
 * It is not a reference implementation for business use. Every call checks first and
 * then changes state in one synchronous step, so each call is atomic, as one database
 * transaction would be in a real host. `idPrefix` keeps IDs apart when several test hosts
 * share one Draflow ledger. `multiApproval: false` makes it an H1a-level host, which
 * refuses policies that resolve to two or more approvers.
 */
export function createTestHost(
  options: { start?: number; idPrefix?: string; multiApproval?: boolean } = {},
): ConformanceHost {
  const multi = options.multiApproval ?? true;
  let now = options.start ?? Date.UTC(2027, 0, 4, 9);
  let sequence = 0;
  const next = (prefix: string) => `${options.idPrefix ?? ''}${prefix}-${++sequence}`;
  const tenants = new Map<string, Tenant>();
  let fault: FaultBoundary | undefined;

  const tenant = (id: string) => tenants.get(id);
  const active = (t: Tenant | undefined, user: string) => t?.users.get(user)?.active === true;
  /** Saves `apply`'s changes, stopping at an armed fault boundary. */
  const commit = <T>(apply: () => T): T => {
    const boundary = fault === 'beforeCommit' || fault === 'afterCommit' ? fault : undefined;
    if (boundary) fault = undefined;
    if (boundary === 'beforeCommit') throw new Error('Injected fault before commit');
    const result = apply();
    if (boundary === 'afterCommit') throw new Error('Injected fault after commit: the response was lost');
    return result;
  };

  const decision = (task: Task): ApprovalDecision => ({
    requestId: task.requestId,
    operationId: task.operationId,
    approvalStepId: task.approvalStepId,
    occurrence: task.occurrence,
    result: task.state as ApprovalResult,
    decidedAt: task.receipt!.decidedAt,
    recordRef: task.receipt!.receiptId,
  });
  /** Ends a task: the result, its receipt and its decision event, together. */
  const decide = (t: Tenant, task: Task, result: ApprovalResult) => {
    task.state = result;
    task.receipt = {
      receiptId: next('receipt'),
      requestId: task.requestId,
      tenantId: t.id,
      resourceType: RESOURCE_TYPE,
      resourceId: t.resource.resourceId,
      purpose: PURPOSE,
      operationId: task.operationId,
      approvalStepId: task.approvalStepId,
      occurrence: task.occurrence,
      subjectContentVersion: task.subjectContentVersion,
      definitionId: task.policy.id,
      definitionRevision: task.policy.revision,
      result,
      decidedAt: now,
      mode: task.mode,
      assignees: [...task.assignees],
      decisions: task.answers.map((entry) => ({ ...entry })),
    };
    const event: DecisionEvent = { organization: t.id, eventId: next('decision'), decision: decision(task) };
    t.decisionEvents.push(event);
    t.deliveries.push({
      deliveryId: next('delivery'),
      eventId: event.eventId,
      attempt: 0,
      eventType: 'approval.decision.committed',
      payload: structuredClone(event),
    });
  };
  const businessEvent = (t: Tenant, eventType: string, operationId: string, causationId: string) => {
    t.businessEvents.push({
      tenantId: t.id,
      eventId: next('event'),
      eventType,
      eventSchemaVersion: 1,
      resourceType: RESOURCE_TYPE,
      resourceId: t.resource.resourceId,
      recordVersion: t.resource.recordVersion,
      operationId,
      causationId,
      correlationId: operationId,
      occurredAt: now,
    });
  };
  const taskFor = (t: Tenant, operationId: string) =>
    [...t.tasks.values()].find((task) => task.operationId === operationId && task.approvalStepId === APPROVAL_STEP);
  /** Expires an overdue task. Only for a call whose sole write this is. */
  const expireIfDue = (t: Tenant, task: Task) => {
    if (task.state === 'pending' && now >= task.dueAt) commit(() => decide(t, task, 'expired'));
  };

  const port = (tenantId: string): ApprovalPort => ({
    async create(request: ApprovalCreateRequest, key: string) {
      const t = tenant(tenantId);
      if (!t || request.tenantId !== tenantId) return { status: 'rejected', reason: 'tenant_mismatch' };
      const fingerprint = JSON.stringify([
        request.operationId,
        request.approvalStepId,
        request.occurrence,
        request.policyId,
        request.policyRevision,
      ]);
      const known = t.keys.get(key);
      if (known !== undefined) {
        const task = t.tasks.get(known)!;
        return task.fingerprint === fingerprint
          ? { status: 'existing', requestId: task.requestId }
          : { status: 'conflict', reason: 'the key names another request' };
      }
      const same = [...t.tasks.values()].find(
        (task) =>
          task.operationId === request.operationId &&
          task.approvalStepId === request.approvalStepId &&
          task.occurrence === request.occurrence,
      );
      if (same) return { status: 'conflict', reason: 'the request exists under another key' };
      const operation = t.operations.get(request.operationId);
      if (!operation) return { status: 'rejected', reason: 'unknown_operation' };
      if (operation.state !== 'open') return { status: 'rejected', reason: 'operation_closed' };
      if (request.approvalStepId !== APPROVAL_STEP || request.occurrence !== 1)
        return { status: 'rejected', reason: 'unknown_step' };
      const policy = t.policies.get(request.policyId);
      if (!policy || policy.revision !== request.policyRevision) return { status: 'rejected', reason: 'unknown_policy' };
      // Resolved once, here: the request keeps this set however the source changes later.
      const assignees = [...new Set(policy.approvers)];
      if (assignees.length === 0) return { status: 'rejected', reason: 'no_approver' };
      if (assignees.length > 1 && (policy.mode === 'single' || !multi))
        return { status: 'rejected', reason: 'multiple_approvers' };
      if (assignees.includes(operation.requester)) return { status: 'rejected', reason: 'self_approval' };
      if (!assignees.every((user) => active(t, user))) return { status: 'rejected', reason: 'no_valid_approver' };
      return commit(() => {
        const requestId = next('request');
        t.tasks.set(requestId, {
          requestId,
          tenantId,
          key,
          fingerprint,
          operationId: request.operationId,
          approvalStepId: request.approvalStepId,
          occurrence: request.occurrence,
          policy: { id: request.policyId, revision: request.policyRevision },
          mode: policy.mode,
          assignees,
          answers: [],
          dueAt: now + TEST_HOST_APPROVAL_MS,
          subjectContentVersion: operation.subjectContentVersion,
          state: 'pending',
        });
        t.keys.set(key, requestId);
        return { status: 'created' as const, requestId };
      });
    },
    async query(requestId: string) {
      const task = tenant(tenantId)?.tasks.get(requestId);
      if (!task) return { status: 'unknown' };
      return task.state === 'pending' ? { status: 'pending' } : { status: 'terminal', decision: decision(task) };
    },
    // Draflow cancels a request when it cancels the run (ADR 0004 §4). The open operation
    // closes in the same commit, also after a decision, which the cancel never changes.
    async cancel(requestId: string, key: string) {
      const t = tenant(tenantId);
      const task = t?.tasks.get(requestId);
      if (!t || !task) throw new Error('Unknown approval request');
      const operation = t.operations.get(task.operationId);
      const close = () => {
        if (operation?.state !== 'open') return;
        operation.state = 'canceled';
        businessEvent(t, 'operation.canceled', operation.operationId, 'approval-cancel:' + key);
      };
      if (task.state === 'pending') {
        return commit(() => {
          decide(t, task, 'canceled');
          task.cancelKey = key;
          close();
          return { status: 'canceled' as const };
        });
      }
      if (task.state === 'canceled' && task.cancelKey === key) return { status: 'canceled' };
      const terminal = { status: 'alreadyTerminal' as const, decision: decision(task) };
      // Applied first, or already closed: nothing changes.
      if (operation?.state !== 'open') return terminal;
      return commit(() => {
        close();
        return terminal;
      });
    },
  });

  type Stored = CommandOutcome | CancelOperationOutcome | PortOutcome;
  const remember = <T extends Stored>(t: Tenant, key: string, fingerprint: string, outcome: T): T => {
    t.commands.set(key, { fingerprint, outcome });
    return outcome;
  };
  const replay = (stored: Stored) => ('replayed' in stored ? { ...stored, replayed: true } : { ...stored });

  /**
   * The checks of applying an operation, shared by `execute` and the `apply` command. The
   * record version is checked only when the caller names one (`execute`); `apply` does not.
   * Returns how the call ends, or the change to commit.
   */
  const checkApply = (
    t: Tenant,
    operationId: string,
    causation: string,
    expected: number | undefined,
    receiptRef: string | undefined,
  ): { refuse: RejectReason } | { retryable: true } | { apply: () => number } => {
    const operation = t.operations.get(operationId);
    if (!operation) return { refuse: 'not_found' };
    if (operation.state === 'committed') return { refuse: 'already_committed' };
    if (operation.state === 'canceled') return { refuse: 'operation_canceled' };
    if (fault === 'receiptLookup') {
      fault = undefined;
      return { retryable: true };
    }
    const task = taskFor(t, operation.operationId);
    if (receiptRef !== undefined && receiptRef !== task?.receipt?.receiptId) return { refuse: 'receipt_mismatch' };
    if (!task) return { refuse: 'missing_receipt' };
    if (task.state !== 'approved') return { refuse: 'not_approved' };
    const receipt = task.receipt!;
    if (
      receipt.operationId !== operation.operationId ||
      receipt.purpose !== PURPOSE ||
      receipt.resourceId !== t.resource.resourceId ||
      receipt.subjectContentVersion !== operation.subjectContentVersion
    )
      return { refuse: 'receipt_mismatch' };
    if (t.resource.subjectContentVersion !== operation.subjectContentVersion) return { refuse: 'stale_subject' };
    if (expected !== undefined && t.resource.recordVersion !== expected) return { refuse: 'stale_version' };
    return {
      apply: () => {
        t.resource.subject = operation.value;
        t.resource.subjectContentVersion += 1;
        t.resource.recordVersion += 1;
        operation.state = 'committed';
        businessEvent(t, 'task.dueDateChanged', operation.operationId, causation);
        return t.resource.recordVersion;
      },
    };
  };

  /**
   * Closes an operation for `reason`, shared by `cancelOperation` and the `close` command.
   * Called inside a commit: every outcome is saved.
   */
  const closeOperation = (
    t: Tenant,
    operation: Operation,
    reason: CancelOperationCommand['reason'],
    causation: string,
  ): CancelOperationOutcome => {
    if (operation.state === 'committed') return { status: 'alreadyCommitted' };
    if (operation.state === 'canceled') return { status: 'canceled', replayed: true };
    const task = taskFor(t, operation.operationId);
    // An overdue request expires in the same commit as whatever this command saves.
    if (task?.state === 'pending' && now >= task.dueAt) decide(t, task, 'expired');
    if (reason !== 'withdrawn' && task?.state !== reason) return { status: 'rejected', reason: 'receipt_mismatch' };
    operation.state = 'canceled';
    // Withdrawing ends the pending request too; its decision event tells Draflow.
    if (task?.state === 'pending') decide(t, task, 'canceled');
    businessEvent(t, 'operation.canceled', operation.operationId, causation);
    return { status: 'canceled', replayed: false };
  };

  const PORT_COMMANDS = new Set(['apply', 'close', 'record']);
  const CLOSE_REASONS = new Set(['rejected', 'expired', 'canceled']);
  const plainInput = (input: unknown): input is Record<string, unknown> =>
    typeof input === 'object' && input !== null && !Array.isArray(input);

  /** Runs one command for Draflow, as the operation's requester (I1a plan D-I4). */
  const runCommand = (t: Tenant, command: PortCommand): PortOutcome => {
    const refused = (reason: string): PortOutcome => ({ status: 'refused', reason });
    const operation = t.operations.get(command.operationId);
    const input = command.input;
    if (!operation) return refused('not_found');
    if (command.type === 'apply') {
      if (!plainInput(input) || Object.keys(input).length > 0) return refused('invalid_input');
      if (!active(t, operation.requester)) return refused('forbidden');
      const checked = checkApply(t, operation.operationId, command.commandId, undefined, undefined);
      if ('retryable' in checked) return { status: 'retryable' };
      if ('refuse' in checked) return refused(checked.refuse);
      return { status: 'succeeded', data: { recordVersion: checked.apply() }, replayed: false };
    }
    if (command.type === 'close') {
      const reason = plainInput(input) ? input['reason'] : undefined;
      if (!plainInput(input) || Object.keys(input).length !== 1 || typeof reason !== 'string' || !CLOSE_REASONS.has(reason))
        return refused('invalid_input');
      const closed = closeOperation(t, operation, reason as CancelOperationCommand['reason'], command.commandId);
      if (closed.status === 'canceled') return { status: 'succeeded', data: {}, replayed: false };
      return refused(closed.status === 'alreadyCommitted' ? 'already_committed' : closed.reason);
    }
    const keys = plainInput(input) ? Object.keys(input) : [];
    const { target, status, reference } = plainInput(input) ? input : {};
    if (
      !plainInput(input) ||
      keys.some((key) => !['target', 'status', 'reference'].includes(key)) ||
      typeof target !== 'string' ||
      target === '' ||
      (status !== 'reflected' && status !== 'failed') ||
      (reference !== undefined && typeof reference !== 'string')
    )
      return refused('invalid_input');
    if (operation.state !== 'committed') return refused('not_committed');
    const saved: Reflection = { commandId: command.commandId, target, status, recordedAt: now };
    if (reference !== undefined) saved.reference = reference;
    t.reflections.set(operation.operationId, [...(t.reflections.get(operation.operationId) ?? []), saved]);
    return { status: 'succeeded', data: {}, replayed: false };
  };

  const commandPort = (tenantId: string) => ({
    async execute(command: PortCommand): Promise<PortOutcome> {
      const t = tenant(tenantId);
      if (!t) return { status: 'refused', reason: 'not_found' };
      if (!PORT_COMMANDS.has(command.type)) return { status: 'refused', reason: 'unknown_command' };
      const key = `${command.type}:${command.commandId}`;
      const fingerprint = JSON.stringify([command.operationId, command.input]);
      const stored = t.commands.get(key);
      if (stored)
        return stored.fingerprint === fingerprint
          ? (replay(stored.outcome) as PortOutcome)
          : { status: 'refused', reason: 'conflict' };
      // A temporary failure saves nothing; every other outcome is final and stored with what it did.
      return commit(() => {
        const outcome = runCommand(t, command);
        return outcome.status === 'retryable' ? outcome : remember(t, key, fingerprint, outcome);
      });
    },
    async result(ref: { type: string; commandId: string }): Promise<PortOutcome | { status: 'unknown' }> {
      const stored = PORT_COMMANDS.has(ref.type) ? tenant(tenantId)?.commands.get(`${ref.type}:${ref.commandId}`) : undefined;
      return stored ? (replay(stored.outcome) as PortOutcome) : { status: 'unknown' };
    },
  });
  return {
    approvals: port,
    clock: {
      now: () => now,
      advance(ms: number) {
        now += ms;
      },
    },
    async setup(): Promise<Scene> {
      const id = next('tenant');
      const foreignId = id + '-foreign';
      const [requester, approver, member, second] = ['requester', 'approver', 'member', 'second'].map(
        (role) => `${id}-${role}`,
      ) as [string, string, string, string];
      const policies = new Map<string, Policy>([
        ['single', { revision: 3, mode: 'single', approvers: [approver, approver] }],
        ['empty', { revision: 1, mode: 'single', approvers: [] }],
        ['self', { revision: 1, mode: 'single', approvers: [requester] }],
        ['all', { revision: 1, mode: 'all', approvers: [approver, second] }],
        ['any', { revision: 1, mode: 'any', approvers: [approver, second] }],
        ['duplicate', { revision: 1, mode: 'all', approvers: [approver, second, approver] }],
        ['group-self', { revision: 1, mode: 'any', approvers: [approver, requester] }],
      ]);
      const blank = (tenantId: string, users: string[]): Tenant => ({
        id: tenantId,
        users: new Map(users.map((user) => [user, { active: true }])),
        policies: new Map(),
        resource: {
          resourceType: RESOURCE_TYPE,
          resourceId: tenantId + '-task',
          subject: '2027-01-31',
          note: '',
          recordVersion: 1,
          subjectContentVersion: 1,
        },
        operations: new Map(),
        tasks: new Map(),
        keys: new Map(),
        answers: new Map(),
        commands: new Map(),
        decisionEvents: [],
        businessEvents: [],
        deliveries: [],
        reflections: new Map(),
      });
      tenants.set(id, { ...blank(id, [requester, approver, member, second]), policies });
      tenants.set(foreignId, blank(foreignId, [foreignId + '-user']));
      const ref = (policy: string) => ({ id: policy, revision: policies.get(policy)!.revision });
      return {
        tenantId: id,
        requester,
        approver,
        secondApprover: second,
        member,
        foreign: { tenantId: foreignId, user: foreignId + '-user' },
        approvalStepId: APPROVAL_STEP,
        approvalMs: TEST_HOST_APPROVAL_MS,
        policy: ref('single'),
        emptyPolicy: ref('empty'),
        selfPolicy: ref('self'),
        allPolicy: ref('all'),
        anyPolicy: ref('any'),
        duplicatePolicy: ref('duplicate'),
        groupSelfPolicy: ref('group-self'),
      };
    },

    async answer(input: AnswerInput): Promise<AnswerOutcome> {
      const t = tenant(input.tenantId);
      const task = t?.tasks.get(input.requestId);
      if (!t || !task) return { status: 'denied', reason: 'not_found' };
      if (!active(t, input.actor)) return { status: 'denied', reason: 'forbidden' };
      const previous = t.answers.get(input.requestKey);
      if (previous) {
        if (previous.requestId !== input.requestId || previous.actor !== input.actor || previous.answer !== input.answer)
          return { status: 'conflict' };
        return previous.result
          ? { status: 'accepted', result: previous.result, replayed: true }
          : { status: 'recorded', replayed: true };
      }
      if (!task.assignees.includes(input.actor)) return { status: 'denied', reason: 'not_assigned' };
      expireIfDue(t, task);
      const answered = task.answers.some((entry) => entry.actor === input.actor);
      if (answered) return { status: 'conflict' };
      if (task.state !== 'pending') return { status: 'closed', result: task.state };
      // The answer, the aggregation and the end of the task are one commit.
      return commit(() => {
        task.answers.push({ actor: input.actor, answer: input.answer });
        const result = aggregate(task);
        if (result) decide(t, task, result);
        t.answers.set(input.requestKey, {
          requestId: task.requestId,
          actor: input.actor,
          answer: input.answer,
          ...(result && { result }),
        });
        return result
          ? { status: 'accepted' as const, result, replayed: false }
          : { status: 'recorded' as const, replayed: false };
      });
    },
    async cancelTask(input): Promise<CancelTaskOutcome> {
      const t = tenant(input.tenantId);
      const task = t?.tasks.get(input.requestId);
      if (!t || !task) return { status: 'denied', reason: 'not_found' };
      const operation = t.operations.get(task.operationId)!;
      if (!active(t, input.actor) || input.actor !== operation.requester) return { status: 'denied', reason: 'forbidden' };
      expireIfDue(t, task);
      if (task.state !== 'pending') return { status: 'alreadyTerminal', result: task.state };
      return commit(() => {
        decide(t, task, 'canceled');
        return { status: 'canceled' as const };
      });
    },
    async runExpiry() {
      const due = [...tenants.values()].flatMap((t) =>
        [...t.tasks.values()].filter((task) => task.state === 'pending' && now >= task.dueAt).map((task) => ({ t, task })),
      );
      if (due.length === 0) return;
      // One sweep is one transaction: a stop saves all of it or none of it.
      commit(() => {
        for (const { t, task } of due) decide(t, task, 'expired');
      });
    },
    async receipt(tenantId: string, requestId: string) {
      const receipt = tenant(tenantId)?.tasks.get(requestId)?.receipt;
      return receipt && structuredClone(receipt);
    },
    async decisionEvents(tenantId: string) {
      return structuredClone(tenant(tenantId)?.decisionEvents ?? []);
    },
    async revoke(tenantId: string, userId: string) {
      const user = tenant(tenantId)?.users.get(userId);
      if (user) user.active = false;
    },

    async openOperation(input) {
      const t = tenant(input.tenantId);
      if (!t || !active(t, input.actor)) throw new Error('Forbidden');
      if (!isDate(input.value)) throw new Error('The requested value is not a YYYY-MM-DD date');
      return commit(() => {
        const operationId = next('operation');
        const previous = t.resource.subject;
        t.operations.set(operationId, {
          operationId,
          requester: input.actor,
          value: input.value,
          previous,
          subjectContentVersion: t.resource.subjectContentVersion,
          state: 'open',
        });
        // The request and its delivery to Draflow are one commit (I1a plan D-I1).
        t.deliveries.push({
          deliveryId: next('delivery'),
          eventId: next('requested'),
          attempt: 0,
          eventType: 'operation.requested',
          payload: {
            tenantId: t.id,
            operationId,
            resourceType: t.resource.resourceType,
            resourceId: t.resource.resourceId,
            previousSubject: previous,
            requestedSubject: input.value,
            subjectContentVersion: t.resource.subjectContentVersion,
            delayDays: days(previous, input.value),
          },
        });
        return { operationId };
      });
    },
    async execute(command: ExecuteCommand): Promise<CommandOutcome> {
      const t = tenant(command.tenantId);
      if (!t || !active(t, command.actor)) return { status: 'rejected', reason: 'forbidden' };
      const key = 'execute:' + command.commandId;
      const fingerprint = JSON.stringify([command.operationId, command.expectedRecordVersion, command.receiptRef ?? null]);
      const stored = t.commands.get(key);
      if (stored)
        return stored.fingerprint === fingerprint
          ? (replay(stored.outcome) as CommandOutcome)
          : { status: 'rejected', reason: 'conflict' };
      const checked = checkApply(t, command.operationId, command.commandId, command.expectedRecordVersion, command.receiptRef);
      if ('retryable' in checked) return { status: 'retryable' };
      if ('refuse' in checked)
        return commit(() => remember(t, key, fingerprint, { status: 'rejected' as const, reason: checked.refuse }));
      return commit(() => {
        const recordVersion = checked.apply();
        return remember(t, key, fingerprint, { status: 'committed' as const, recordVersion, replayed: false });
      });
    },
    async cancelOperation(command: CancelOperationCommand): Promise<CancelOperationOutcome> {
      const t = tenant(command.tenantId);
      if (!t || !active(t, command.actor)) return { status: 'rejected', reason: 'forbidden' };
      const key = 'cancel:' + command.commandId;
      const fingerprint = JSON.stringify([command.operationId, command.reason]);
      const stored = t.commands.get(key);
      if (stored)
        return stored.fingerprint === fingerprint
          ? (replay(stored.outcome) as CancelOperationOutcome)
          : { status: 'rejected', reason: 'conflict' };
      const operation = t.operations.get(command.operationId);
      if (!operation) return { status: 'rejected', reason: 'not_found' };
      if (command.reason === 'withdrawn' && command.actor !== operation.requester)
        return { status: 'rejected', reason: 'forbidden' };
      return commit(() => remember(t, key, fingerprint, closeOperation(t, operation, command.reason, command.commandId)));
    },
    async edit(input: EditInput) {
      const t = tenant(input.tenantId);
      if (!t || !active(t, input.actor)) return { status: 'rejected', reason: 'forbidden' };
      if (t.resource.recordVersion !== input.expectedRecordVersion) return { status: 'rejected', reason: 'stale_version' };
      return commit(() => {
        t.resource[input.field] = input.value;
        t.resource.recordVersion += 1;
        if (input.field === 'subject') t.resource.subjectContentVersion += 1;
        const edit = next('edit');
        businessEvent(t, 'task.edited', edit, edit);
        return { status: 'saved' as const, recordVersion: t.resource.recordVersion };
      });
    },
    async record(tenantId: string) {
      const t = tenant(tenantId);
      if (!t) throw new Error('Unknown tenant');
      return { ...t.resource };
    },
    async commandResult(input) {
      const t = tenant(input.tenantId);
      if (!t || !active(t, input.actor)) return { status: 'rejected', reason: 'forbidden' };
      const stored = t.commands.get(`${input.commandType}:${input.commandId}`);
      return stored ? (replay(stored.outcome) as CommandOutcome | CancelOperationOutcome) : { status: 'rejected', reason: 'not_found' };
    },
    async businessEvents(tenantId: string) {
      return structuredClone(tenant(tenantId)?.businessEvents ?? []);
    },
    workflowDelivery: {
      async claim(input) {
        if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs <= 0) throw new Error('Invalid delivery lease');
        const due = tenant(input.tenantId)?.deliveries.find(
          (delivery) => !delivery.confirmed && (!delivery.lease || now >= delivery.lease.until),
        );
        if (!due) return undefined;
        due.lease = { token: input.leaseToken, until: now + input.leaseMs };
        due.attempt += 1;
        const { lease: _lease, confirmed: _confirmed, ...delivery } = due;
        return structuredClone(delivery) as Delivery;
      },
      async confirm(input) {
        const delivery = tenant(input.tenantId)?.deliveries.find((entry) => entry.deliveryId === input.deliveryId);
        if (!delivery) return false;
        if (delivery.confirmed)
          return delivery.confirmed.token === input.leaseToken && delivery.confirmed.receipt === input.receipt;
        if (delivery.lease?.token !== input.leaseToken) return false;
        delivery.confirmed = { token: input.leaseToken, receipt: input.receipt };
        return true;
      },
    },
    commands: {
      port: commandPort,
      async reflections(tenantId: string, operationId: string) {
        return structuredClone(tenant(tenantId)?.reflections.get(operationId) ?? []);
      },
    },
    faults: {
      arm(boundary: FaultBoundary) {
        fault = boundary;
      },
    },
    ...(multi && {
      multiApproval: {
        async setApprovers(tenantId: string, policyId: string, users: readonly string[]) {
          const policy = tenant(tenantId)?.policies.get(policyId);
          if (!policy) throw new Error('Unknown policy');
          policy.approvers = [...users];
        },
      },
    }),
  };
}
