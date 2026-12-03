import {
  aggregateApprovalAnswers,
  canReadProject,
  canWriteProjectTasks,
  canonicalApprovalCreateFingerprint,
  canonicalCancelOperationFingerprint,
  canonicalExecuteCommandFingerprint,
  fromWorkflowApprovalResult,
  isValidTaskDateRange,
  isValidWorkflowApprovalAnswer,
  isValidWorkflowApprovalId,
  isValidWorkflowApprovalMode,
  normalizeApprovalAssignees,
  toWorkflowApprovalResult,
  type ApprovalOperationId,
  type ProjectId,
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
  type WorkflowApprovalReceipt,
  type WorkflowApprovalResult,
  type WorkflowBusinessEvent,
  type WorkflowCancelOperationCommand,
  type WorkflowCancelOperationOutcome,
  type WorkflowCommandType,
  type WorkflowExecuteCommand,
  type WorkflowExecuteOutcome,
  type WorkflowRejectReason,
  type WorkspaceId,
} from "@prood/domain";
import type { Clock } from "../index.js";
import type { IdGenerator } from "../id.js";
import type {
  ApprovalOperationRecord,
  ApprovalPolicyRecord,
  TaskApprovalReceiptRecord,
  TaskApprovalRecord,
  TransactionRepositories,
  UnitOfWork,
} from "../persistence.js";
import type { RealtimeHub } from "../realtime.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";

export const DEFAULT_APPROVAL_STEP_IDS = ["manager"] as const;
export const APPROVAL_DECISION_EVENT_TYPE = "approval.decision.committed";
export const DUE_CHANGE_REQUESTED_EVENT_TYPE = "dueChange.requested";
export const DUE_DATE_CHANGED_EVENT_TYPE = "task.dueDateChanged";
export const OPERATION_CANCELED_EVENT_TYPE = "operation.canceled";

export interface WorkflowApprovalFaultHooks {
  beforeCommit?(): void;
  afterCommit?(): void;
  receiptLookup?(): void;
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
}

export interface WorkflowAnswerInput {
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  requestId: string;
  answer: WorkflowApprovalAnswerValue;
  requestKey: string;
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
    decidedAt: record.decidedAtMs,
    mode: record.mode,
    assignees: [...record.assignees],
    decisions: record.decisions.map((entry) => ({
      actor: entry.actor,
      answer: entry.answer,
    })),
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
  };
}

/**
 * Application use cases implementing Proposal v0.3 Chapter 7 (workflow
 * approval records, policy resolution, Draflow `ApprovalPort`, idempotent
 * answers, atomic expiry sweeps, receipts, and decision outbox events)
 * integrated into Prood's unified `task_approvals` & `inbox_items` model (D1).
 */
export function createWorkflowApprovalUseCases(
  deps: WorkflowApprovalUseCasesDeps,
) {
  const allowMultiApproval = deps.allowMultiApproval ?? true;
  const allowedSteps = new Set<string>(
    deps.allowedStepIds ?? DEFAULT_APPROVAL_STEP_IDS,
  );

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
  ): Promise<T> {
    const workspacesToNotify = new Set<WorkspaceId>();
    const outcome = await deps.uow.run(async (repos) => {
      workspacesToNotify.clear();
      const inner = await fn(repos, (wsId) => {
        workspacesToNotify.add(wsId);
      });
      if (inner.mutated) {
        deps.faultHooks?.beforeCommit?.();
      }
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

  async function isUserActiveForTask(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
    taskId: TaskPublicId,
  ): Promise<boolean> {
    const membership = await repos.memberships.findByWorkspaceAndUser(
      workspaceId,
      userId,
    );
    if (!membership) {
      return false;
    }
    const task = await repos.tasks.findById(taskId);
    if (!task || task.workspaceId !== workspaceId || task.deletedAt !== null) {
      return false;
    }
    const resolved = await resolveTaskEffectiveProject(repos, task);
    if (!resolved || resolved.project.workspaceId !== workspaceId) {
      return false;
    }
    const role = await resolveActorProjectRole(repos, userId, resolved.project);
    return canReadProject(role);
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
    const receiptId = deps.idGenerator.next("arc");
    const receipt = await repos.workflowApprovals.createReceipt({
      id: receiptId,
      approvalId: approval.id,
      workspaceId: approval.workspaceId,
      resourceType: "task",
      resourceId: approval.taskId,
      purpose: approval.purpose ?? "change-due-date",
      operationId: approval.operationId!,
      approvalStepId: approval.approvalStepId!,
      occurrence: approval.occurrence ?? 1,
      subjectContentVersion: approval.subjectContentVersion ?? 1,
      definitionId: approval.policyId!,
      definitionRevision: approval.policyRevision ?? 1,
      result,
      decidedAtMs,
      mode: approval.approvalMode ?? "single",
      assignees,
      decisions: answers.map((entry) => ({
        actor: entry.actorUserId,
        answer: entry.answer,
      })),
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
      },
      occurredAt: decidedAtIso,
    });

    // D1 unified inbox: notify the requester when a workflow approval finishes.
    const inboxItemId = deps.idGenerator.next("ibx");
    await repos.inboxItems.create({
      id: inboxItemId,
      workspaceId: approval.workspaceId,
      recipientUserId: approval.requestedBy,
      kind: "approval_decided",
      actorUserId: decidedBy,
      projectId,
      taskId: approval.taskId,
      commentId: null,
      approvalId: approval.id,
      title: `Approval ${result}: ${taskTitle}`,
      bodyPreview: approval.requestNote || taskTitle,
      createdAt: decidedAtIso,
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
    await appendRealtimeInTx(repos, notifyWorkspace, {
      workspaceId: approval.workspaceId,
      projectId,
      eventType: "inbox.created",
      targetType: "inbox_item",
      targetId: inboxItemId,
      payload: {
        recipientUserId: approval.requestedBy,
        kind: "approval_decided",
        taskId: approval.taskId,
        approvalId: approval.id,
      },
      occurredAt: decidedAtIso,
    });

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
      const nowIso = deps.clock.now().toISOString();
      const purpose = input.purpose?.trim() || "change-due-date";
      const reason = input.reason?.trim() || "";
      return deps.uow.run(async (repos) => {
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
        if (!task || task.workspaceId !== input.workspaceId || task.deletedAt !== null) {
          throw new Error("Task not found");
        }
        const { projectId } = await resolveTaskProjectId(
          repos,
          input.workspaceId,
          input.taskId,
        );
        const operationId: ApprovalOperationId = deps.idGenerator.next("opr");
        const operation = await repos.approvalOperations.create({
          id: operationId,
          workspaceId: input.workspaceId,
          taskId: input.taskId,
          purpose,
          requesterUserId: input.requesterUserId,
          previousDueOn: task.dueOn,
          requestedDueOn: input.requestedDueOn,
          reason,
          subjectContentVersion: task.subjectContentVersion ?? 1,
          createdAt: nowIso,
        });
        await repos.outbox.append({
          id: deps.idGenerator.next("out"),
          eventId: deps.idGenerator.next("evt"),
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
          },
          occurredAt: nowIso,
        });
        return operation;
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

          for (let attempt = 0; attempt < 3; attempt += 1) {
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
                if (assignees.includes(operation.requesterUserId)) {
                  return {
                    result: {
                      status: "rejected" as const,
                      reason: "self_approval",
                    },
                    mutated: false,
                  };
                }

                for (const assigneeId of assignees) {
                  const valid = await isUserActiveForTask(
                    repos,
                    workspaceId,
                    assigneeId,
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
                const { projectId, taskTitle } = await resolveTaskProjectId(
                  repos,
                  workspaceId,
                  operation.taskId,
                );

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
                  assignees,
                  createdAt: nowIso,
                });

                // D1 unified inbox + realtime events in the same transaction.
                await appendRealtimeInTx(repos, notifyWorkspace, {
                  workspaceId,
                  projectId,
                  eventType: "task.approval.requested",
                  targetType: "approval",
                  targetId: approvalId,
                  payload: {
                    taskId: operation.taskId,
                    approvalId,
                    status: "pending",
                    approvalVersion: 1,
                  },
                  occurredAt: nowIso,
                });
                for (const assigneeId of assignees) {
                  const inboxItemId = deps.idGenerator.next("ibx");
                  await repos.inboxItems.create({
                    id: inboxItemId,
                    workspaceId,
                    recipientUserId: assigneeId,
                    kind: "approval_requested",
                    actorUserId: operation.requesterUserId,
                    projectId,
                    taskId: operation.taskId,
                    commentId: null,
                    approvalId,
                    title: `Approval requested: ${taskTitle}`,
                    bodyPreview: operation.reason || taskTitle,
                    createdAt: nowIso,
                  });
                  await appendRealtimeInTx(repos, notifyWorkspace, {
                    workspaceId,
                    projectId,
                    eventType: "inbox.created",
                    targetType: "inbox_item",
                    targetId: inboxItemId,
                    payload: {
                      recipientUserId: assigneeId,
                      kind: "approval_requested",
                      taskId: operation.taskId,
                      approvalId,
                    },
                    occurredAt: nowIso,
                  });
                }

                return {
                  result: {
                    status: "created" as const,
                    requestId: approvalId,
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
            if (approval.status === "pending") {
              const nowMs = deps.clock.now().getTime();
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
              return {
                result: { status: "canceled" as const },
                mutated: true,
              };
            }
            if (
              approval.status === "cancelled" &&
              approval.cancelIdempotencyKey === key
            ) {
              return {
                result: { status: "canceled" as const },
                mutated: false,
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
            return {
              result: {
                status: "alreadyTerminal" as const,
                decision: toDecisionFromReceipt(receipt),
              },
              mutated: false,
            };
          });
        },
      };
    },

    async answerApproval(
      input: WorkflowAnswerInput,
    ): Promise<WorkflowAnswerOutcome> {
      if (
        !isValidWorkflowApprovalAnswer(input.answer) ||
        !isValidWorkflowApprovalId(input.requestKey)
      ) {
        return { status: "denied", reason: "invalid_request" };
      }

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

              const active = await isUserActiveForTask(
                repos,
                input.workspaceId,
                input.actorUserId,
                approval.taskId,
              );
              if (!active) {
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

              const assignees = await repos.workflowApprovals.listAssignees(
                approval.id,
              );
              if (!assignees.includes(input.actorUserId)) {
                return {
                  result: { status: "denied" as const, reason: "not_assigned" },
                  mutated: false,
                };
              }

              const nowMs = deps.clock.now().getTime();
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

              const priorByActor =
                await repos.workflowApprovals.findAnswerByApprovalAndActor(
                  approval.id,
                  input.actorUserId,
                );
              if (priorByActor) {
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
              const nextAnswers = [
                ...existingAnswers.map((entry) => ({ answer: entry.answer })),
                { answer: input.answer },
              ];
              const settled = aggregateApprovalAnswers(
                approval.approvalMode ?? "single",
                assignees.length,
                nextAnswers,
              );

              const nowIso = new Date(nowMs).toISOString();
              await repos.workflowApprovals.createAnswer({
                id: deps.idGenerator.next("aan"),
                approvalId: approval.id,
                workspaceId: approval.workspaceId,
                actorUserId: input.actorUserId,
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
                  { action: "approval.decide" },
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

          const active = await isUserActiveForTask(
            repos,
            input.workspaceId,
            input.actorUserId,
            approval.taskId,
          );
          if (!active || input.actorUserId !== approval.requestedBy) {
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
        const approval =
          await repos.workflowApprovals.findByWorkspaceAndId(
            workspaceId,
            requestId,
          );
        if (!approval || !approval.operationId) {
          return null;
        }
        const assignees = await repos.workflowApprovals.listAssignees(
          approval.id,
        );
        const answers = await repos.workflowApprovals.listAnswers(approval.id);
        const receiptRecord =
          await repos.workflowApprovals.findReceiptByWorkspaceAndApproval(
            workspaceId,
            approval.id,
          );
        return {
          requestId: approval.id,
          operationId: approval.operationId,
          taskId: approval.taskId,
          status: approval.status,
          mode: approval.approvalMode ?? "single",
          dueAtMs: approval.dueAtMs ?? null,
          assignees,
          answers: answers.map((entry) => ({
            actorUserId: entry.actorUserId,
            answer: entry.answer,
            seq: entry.seq,
            createdAt: entry.createdAt,
          })),
          receipt: receiptRecord ? toReceiptView(receiptRecord) : undefined,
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
      const primaryStepId =
        deps.allowedStepIds?.[0] ?? DEFAULT_APPROVAL_STEP_IDS[0];

      const replayOutcome = (rawJson: string): WorkflowExecuteOutcome => {
        const parsed = JSON.parse(rawJson) as WorkflowExecuteOutcome;
        return "replayed" in parsed
          ? { ...parsed, replayed: true }
          : { ...parsed };
      };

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
                  const canAccess = await isUserActiveForTask(
                    repos,
                    workspaceId,
                    actorUserId,
                    storedOp.taskId,
                  );
                  if (!canAccess) {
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
              if (!operation) {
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
              if (!canWriteProjectTasks(role)) {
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

              const approval =
                await repos.workflowApprovals.findByOperationStep(
                  workspaceId,
                  operation.id,
                  primaryStepId,
                  1,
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

              await repos.outbox.append({
                id: deps.idGenerator.next("out"),
                eventId: deps.idGenerator.next("evt"),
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
      const primaryStepId =
        deps.allowedStepIds?.[0] ?? DEFAULT_APPROVAL_STEP_IDS[0];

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
                  const canAccess = await isUserActiveForTask(
                    repos,
                    workspaceId,
                    actorUserId,
                    storedOp.taskId,
                  );
                  if (!canAccess) {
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

              const activeForTask = await isUserActiveForTask(
                repos,
                workspaceId,
                actorUserId,
                operation.taskId,
              );
              if (!activeForTask) {
                return {
                  result: { status: "rejected" as const, reason: "forbidden" },
                  mutated: false,
                };
              }

              if (
                command.reason === "withdrawn" &&
                actorUserId !== operation.requesterUserId
              ) {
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

              const foundApproval =
                await repos.workflowApprovals.findByOperationStep(
                  workspaceId,
                  operation.id,
                  primaryStepId,
                  1,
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
                  resourceType: "task",
                  resourceId: operation.taskId,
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
      return runRead(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          input.workspaceId,
          input.actorUserId,
        );
        if (!membership) {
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
  };
}

export type WorkflowApprovalUseCases = ReturnType<
  typeof createWorkflowApprovalUseCases
>;
