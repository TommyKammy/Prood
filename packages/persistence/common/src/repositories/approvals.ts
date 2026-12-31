import { businessEvents } from "../business-events.js";
import { type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, isMissingRelationError, runQuery, toOutboxEventRecord } from "./shared.js";
import { sql } from "kysely";
import type {
  ApprovalCommandResultRecord,
  ApprovalDelegationRecord,
  ApprovalOperationChangeRecord,
  ApprovalOperationRecord,
  ApprovalOperationRepository,
  ApprovalPolicyRecord,
  ApprovalPolicyRepository,
  ApprovalSnapshotRecord,
  CancelTaskApprovalResult,
  CreateApprovalCommandResultInput,
  CreateApprovalDelegationInput,
  CreateApprovalOperationChangeInput,
  CreateApprovalOperationInput,
  CreateApprovalSnapshotInput,
  CreateTaskApprovalAnswerInput,
  CreateTaskApprovalInput,
  CreateTaskApprovalReassignmentInput,
  CreateWorkflowApprovalInput,
  DecideTaskApprovalResult,
  OutboxEventRecord,
  TaskApprovalAnswerRecord,
  TaskApprovalListQuery,
  TaskApprovalReassignmentRecord,
  TaskApprovalReceiptDecisionRecord,
  TaskApprovalReceiptRecord,
  TaskApprovalRecord,
  TaskApprovalRepository,
  UpsertApprovalPolicyInput,
  WorkflowApprovalProgressSnapshot,
  WorkflowApprovalRepository,
} from "@prood/application";
import type {
  ApprovalDelegationId,
  ApprovalOperationId,
  ApprovalOperationState,
  ApprovalSnapshotId,
  StatusId,
  TaskApprovalAnswerId,
  TaskApprovalId,
  TaskApprovalReassignmentId,
  TaskApprovalReceiptId,
  TaskApprovalStatus,
  TaskPublicId,
  UserId,
  WorkflowApprovalAnswerValue,
  WorkflowApprovalMode,
  WorkflowApprovalReason,
  WorkflowApprovalReassignmentRecord,
  WorkflowApprovalResult,
  WorkflowApprovalSource,
  WorkflowCommandType,
  WorkflowOperationType,
  WorkspaceId,
} from "@prood/domain";
import type {
  ApprovalCommandResultTable,
  ApprovalDelegationTable,
  ApprovalOperationChangeTable,
  ApprovalOperationTable,
  ApprovalPolicyTable,
  ApprovalSnapshotTable,
  TaskApprovalAnswerTable,
  TaskApprovalReassignmentTable,
  TaskApprovalReceiptTable,
  TaskApprovalTable,
} from "../schema.js";

function toTaskApprovalRecord(
  row: import("kysely").Selectable<TaskApprovalTable>,
): TaskApprovalRecord {
  const ext = row as {
    source?: string;
    operation_id?: string | null;
    approval_step_id?: string | null;
    occurrence?: number | null;
    policy_id?: string | null;
    policy_revision?: number | null;
    approval_mode?: string;
    purpose?: string | null;
    subject_content_version?: number | null;
    due_at_ms?: number | string | null;
    decided_at_ms?: number | string | null;
    create_idempotency_key?: string | null;
    create_fingerprint?: string | null;
    cancel_idempotency_key?: string | null;
    immutable_snapshot_ref?: string | null;
  };
  return {
    id: row.id as TaskApprovalId,
    workspaceId: row.workspace_id as WorkspaceId,
    taskId: row.task_id as TaskPublicId,
    requestedBy: row.requested_by as UserId,
    approverUserId: (row.approver_user_id as UserId | null) ?? null,
    status: row.status as TaskApprovalStatus,
    requestNote: row.request_note,
    decisionNote: row.decision_note,
    decidedBy: (row.decided_by as UserId | null) ?? null,
    decidedAt: row.decided_at ?? null,
    version: Number(row.version),
    source: (ext.source as WorkflowApprovalSource | undefined) ?? "manual",
    operationId: ext.operation_id ?? null,
    approvalStepId: ext.approval_step_id ?? null,
    occurrence:
      ext.occurrence !== undefined && ext.occurrence !== null
        ? Number(ext.occurrence)
        : null,
    policyId: ext.policy_id ?? null,
    policyRevision:
      ext.policy_revision !== undefined && ext.policy_revision !== null
        ? Number(ext.policy_revision)
        : null,
    approvalMode:
      (ext.approval_mode as WorkflowApprovalMode | undefined) ?? "single",
    purpose: ext.purpose ?? null,
    subjectContentVersion:
      ext.subject_content_version !== undefined &&
      ext.subject_content_version !== null
        ? Number(ext.subject_content_version)
        : null,
    dueAtMs:
      ext.due_at_ms !== undefined && ext.due_at_ms !== null
        ? Number(ext.due_at_ms)
        : null,
    decidedAtMs:
      ext.decided_at_ms !== undefined && ext.decided_at_ms !== null
        ? Number(ext.decided_at_ms)
        : null,
    createIdempotencyKey: ext.create_idempotency_key ?? null,
    createFingerprint: ext.create_fingerprint ?? null,
    cancelIdempotencyKey: ext.cancel_idempotency_key ?? null,
    immutableSnapshotRef:
      (ext.immutable_snapshot_ref as ApprovalSnapshotId | null | undefined) ??
      null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseUserIdArrayJson(raw: string): UserId[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is UserId => typeof entry === "string");
  } catch {
    return [];
  }
}

function parseReceiptDecisionsJson(
  raw: string,
): TaskApprovalReceiptDecisionRecord[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: TaskApprovalReceiptDecisionRecord[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as { actor?: unknown }).actor === "string" &&
        ((entry as { answer?: unknown }).answer === "approve" ||
          (entry as { answer?: unknown }).answer === "reject" ||
          (entry as { answer?: unknown }).answer === "return")
      ) {
        const onBehalfOf = (entry as { onBehalfOf?: unknown }).onBehalfOf;
        out.push({
          actor: (entry as { actor: UserId }).actor,
          answer: (entry as { answer: WorkflowApprovalAnswerValue }).answer,
          ...(typeof onBehalfOf === "string"
            ? { onBehalfOf: onBehalfOf as UserId }
            : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function parseReceiptReassignmentsJson(
  raw: string | null | undefined,
): WorkflowApprovalReassignmentRecord[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const out: WorkflowApprovalReassignmentRecord[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as { from?: unknown }).from === "string" &&
        typeof (entry as { to?: unknown }).to === "string" &&
        typeof (entry as { actor?: unknown }).actor === "string" &&
        typeof (entry as { reason?: unknown }).reason === "string" &&
        typeof (entry as { at?: unknown }).at === "number"
      ) {
        out.push({
          from: (entry as { from: string }).from,
          to: (entry as { to: string }).to,
          actor: (entry as { actor: string }).actor,
          reason: (entry as { reason: string }).reason,
          at: (entry as { at: number }).at,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function toApprovalPolicyRecord(
  row: import("kysely").Selectable<ApprovalPolicyTable>,
): ApprovalPolicyRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    policyId: row.policy_id,
    revision: Number(row.revision),
    mode: row.mode as WorkflowApprovalMode,
    approvalMs: Number(row.approval_ms),
    approvers: parseUserIdArrayJson(row.approvers_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toApprovalOperationRecord(
  row: import("kysely").Selectable<ApprovalOperationTable>,
): ApprovalOperationRecord {
  const ext = row as {
    operation_type?: string;
    resource_type?: string;
    resource_id?: string | null;
    agent_id?: string | null;
    immutable_snapshot_ref?: string | null;
  };
  return {
    id: row.id as ApprovalOperationId,
    workspaceId: row.workspace_id as WorkspaceId,
    taskId: row.task_id as TaskPublicId,
    operationType:
      (ext.operation_type as WorkflowOperationType | undefined) ??
      "task.dueChange",
    resourceType: ext.resource_type ?? "task",
    resourceId: ext.resource_id ?? null,
    agentId: ext.agent_id ?? null,
    immutableSnapshotRef:
      (ext.immutable_snapshot_ref as ApprovalSnapshotId | null | undefined) ??
      null,
    purpose: row.purpose,
    requesterUserId: row.requester_user_id as UserId,
    previousDueOn: row.previous_due_on ?? null,
    requestedDueOn: row.requested_due_on,
    reason: row.reason,
    subjectContentVersion: Number(row.subject_content_version),
    state: row.state as ApprovalOperationState,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toApprovalOperationChangeRecord(
  row: import("kysely").Selectable<ApprovalOperationChangeTable>,
): ApprovalOperationChangeRecord {
  return {
    operationId: row.operation_id as ApprovalOperationId,
    position: Number(row.position),
    workspaceId: row.workspace_id as WorkspaceId,
    taskId: row.task_id as TaskPublicId,
    subjectContentVersion: Number(row.subject_content_version),
    hasStatusChange: Number(row.has_status_change) === 1,
    previousStatusId: (row.previous_status_id as StatusId | null) ?? null,
    requestedStatusId: (row.requested_status_id as StatusId | null) ?? null,
    hasAssigneeChange: Number(row.has_assignee_change) === 1,
    previousAssigneeId: (row.previous_assignee_id as UserId | null) ?? null,
    requestedAssigneeId: (row.requested_assignee_id as UserId | null) ?? null,
    hasDueOnChange: Number(row.has_due_on_change) === 1,
    previousDueOn: row.previous_due_on ?? null,
    requestedDueOn: row.requested_due_on ?? null,
    createdAt: row.created_at,
  };
}

function toApprovalSnapshotRecord(
  row: import("kysely").Selectable<ApprovalSnapshotTable>,
): ApprovalSnapshotRecord {
  return {
    id: row.id as ApprovalSnapshotId,
    workspaceId: row.workspace_id as WorkspaceId,
    operationId: row.operation_id as ApprovalOperationId,
    approvalId: (row.approval_id as TaskApprovalId | null) ?? null,
    operationType: row.operation_type,
    contentDigest: row.content_digest,
    snapshotJson: row.snapshot_json,
    createdAt: row.created_at,
  };
}

function toApprovalCommandResultRecord(
  row: import("kysely").Selectable<ApprovalCommandResultTable>,
): ApprovalCommandResultRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    commandType: row.command_type as WorkflowCommandType,
    commandId: row.command_id,
    operationId: row.operation_id,
    fingerprint: row.fingerprint,
    outcomeJson: row.outcome_json,
    createdAt: row.created_at,
  };
}

function toTaskApprovalAnswerRecord(
  row: import("kysely").Selectable<TaskApprovalAnswerTable>,
): TaskApprovalAnswerRecord {
  const onBehalfOfUserId =
    (row.on_behalf_of_user_id as UserId | null | undefined) ?? null;
  const actorUserId = row.actor_user_id as UserId;
  return {
    id: row.id as TaskApprovalAnswerId,
    approvalId: row.approval_id as TaskApprovalId,
    workspaceId: row.workspace_id as WorkspaceId,
    actorUserId,
    onBehalfOfUserId,
    slotUserId: ((row.slot_user_id as UserId | null | undefined) ??
      onBehalfOfUserId ??
      actorUserId) as UserId,
    answer: row.answer as WorkflowApprovalAnswerValue,
    requestKey: row.request_key,
    seq: Number(row.seq),
    decidedResult:
      (row.decided_result as WorkflowApprovalResult | null) ?? null,
    createdAt: row.created_at,
  };
}

function toTaskApprovalReassignmentRecord(
  row: import("kysely").Selectable<TaskApprovalReassignmentTable>,
): TaskApprovalReassignmentRecord {
  return {
    id: row.id as TaskApprovalReassignmentId,
    approvalId: row.approval_id as TaskApprovalId,
    workspaceId: row.workspace_id as WorkspaceId,
    fromUserId: row.from_user_id as UserId,
    toUserId: row.to_user_id as UserId,
    actorUserId: row.actor_user_id as UserId,
    reason: row.reason,
    reassignedAtMs: Number(row.reassigned_at_ms),
    requestKey: row.request_key,
    createdAt: row.created_at,
  };
}

function toApprovalDelegationRecord(
  row: import("kysely").Selectable<ApprovalDelegationTable>,
): ApprovalDelegationRecord {
  return {
    id: row.id as ApprovalDelegationId,
    workspaceId: row.workspace_id as WorkspaceId,
    fromUserId: row.from_user_id as UserId,
    toUserId: row.to_user_id as UserId,
    startsAtMs: Number(row.starts_at_ms),
    endsAtMs: Number(row.ends_at_ms),
    revokedAtMs:
      row.revoked_at_ms !== null && row.revoked_at_ms !== undefined
        ? Number(row.revoked_at_ms)
        : null,
    requestKey: row.request_key,
    createdAt: row.created_at,
  };
}

function toTaskApprovalReceiptRecord(
  row: import("kysely").Selectable<TaskApprovalReceiptTable>,
): TaskApprovalReceiptRecord {
  const rawReason = (row as { reason?: string | null }).reason;
  const reason: WorkflowApprovalReason | null =
    rawReason === "returned" ? "returned" : null;
  const reassignments = parseReceiptReassignmentsJson(
    (row as { reassignments_json?: string | null }).reassignments_json,
  );
  return {
    id: row.id as TaskApprovalReceiptId,
    approvalId: row.approval_id as TaskApprovalId,
    workspaceId: row.workspace_id as WorkspaceId,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    purpose: row.purpose,
    operationId: row.operation_id,
    approvalStepId: row.approval_step_id,
    occurrence: Number(row.occurrence),
    subjectContentVersion: Number(row.subject_content_version),
    definitionId: row.definition_id,
    definitionRevision: Number(row.definition_revision),
    result: row.result as WorkflowApprovalResult,
    ...(reason !== null ? { reason } : {}),
    decidedAtMs: Number(row.decided_at_ms),
    mode: row.mode as WorkflowApprovalMode,
    assignees: parseUserIdArrayJson(row.assignees_json),
    decisions: parseReceiptDecisionsJson(row.decisions_json),
    ...(reassignments.length > 0 ? { reassignments } : {}),
    immutableSnapshotRef:
      ((row as { immutable_snapshot_ref?: string | null }).immutable_snapshot_ref as
        | ApprovalSnapshotId
        | null
        | undefined) ?? null,
    createdAt: row.created_at,
  };
}

import { checkTime, prepareReplayKey, validateReplayTime } from "../replay-policy.js";

export function createApprovalRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const taskApprovals: TaskApprovalRepository = {
    async create(input: CreateTaskApprovalInput): Promise<TaskApprovalRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_approvals")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              requested_by: input.requestedBy,
              approver_user_id: input.approverUserId,
              status: "pending",
              request_note: input.requestNote,
              decision_note: "",
              decided_by: null,
              decided_at: null,
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskApprovalRecord(row);
    },

    async findById(id: TaskApprovalId): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async findByIdForUpdate(
      id: TaskApprovalId,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async lockApproval(
      id: TaskApprovalId,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async listByTask(taskId: TaskPublicId): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async listByWorkspace(
      query: TaskApprovalListQuery,
    ): Promise<TaskApprovalRecord[]> {
      const limit = Math.max(1, Math.min(query.limit ?? 200, 500));
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", query.workspaceId);
          if (query.status !== undefined) {
            qb = qb.where("status", "=", query.status);
          }
          if (query.approverUserId !== undefined) {
            const approverUserId = query.approverUserId;
            if (query.includeUnassignedApprover) {
              qb = qb.where((eb) =>
                eb.or([
                  eb("approver_user_id", "=", approverUserId),
                  eb("approver_user_id", "is", null),
                  eb.exists(
                    eb
                      .selectFrom("task_approval_assignees")
                      .select("task_approval_assignees.user_id")
                      .whereRef(
                        "task_approval_assignees.approval_id",
                        "=",
                        "task_approvals.id",
                      )
                      .where("task_approval_assignees.user_id", "=", approverUserId),
                  ),
                ]),
              );
            } else {
              qb = qb.where((eb) =>
                eb.or([
                  eb("approver_user_id", "=", approverUserId),
                  eb.exists(
                    eb
                      .selectFrom("task_approval_assignees")
                      .select("task_approval_assignees.user_id")
                      .whereRef(
                        "task_approval_assignees.approval_id",
                        "=",
                        "task_approvals.id",
                      )
                      .where("task_approval_assignees.user_id", "=", approverUserId),
                  ),
                ]),
              );
            }
          }
          if (query.requestedByUserId !== undefined) {
            qb = qb.where("requested_by", "=", query.requestedByUserId);
          }
          if (query.cursor !== undefined) {
            const cursorCreatedAt = query.cursor.createdAt;
            const cursorId = query.cursor.id;
            qb = qb.where((eb) =>
              eb.or([
                eb("created_at", "<", cursorCreatedAt),
                eb.and([
                  eb("created_at", "=", cursorCreatedAt),
                  eb("id", "<", cursorId),
                ]),
              ]),
            );
          }
          return qb
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(limit)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async latestStatusByTaskIds(
      workspaceId: WorkspaceId,
      taskIds: readonly TaskPublicId[],
    ): Promise<Map<TaskPublicId, TaskApprovalStatus>> {
      const uniqueIds = Array.from(new Set(taskIds));
      const result = new Map<TaskPublicId, TaskApprovalStatus>();
      if (uniqueIds.length === 0) {
        return result;
      }
      try {
        for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
          const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
          const rows = await executor
            .selectFrom("task_approvals")
            .select(["task_id", "status"])
            .where("workspace_id", "=", workspaceId)
            .where("task_id", "in", chunk)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute();
          for (const row of rows) {
            const taskId = row.task_id as TaskPublicId;
            if (!result.has(taskId)) {
              result.set(taskId, row.status as TaskApprovalStatus);
            }
          }
        }
      } catch (error) {
        // Pre-v18 migration compatibility: task lists must remain readable even
        // when the collaboration tables have not been created yet.
        if (isMissingRelationError(error, "task_approvals")) {
          return new Map();
        }
        return mapError(error);
      }
      return result;
    },

    async decideWithVersion(input: {
      id: TaskApprovalId;
      decision: "approved" | "rejected";
      decisionNote: string;
      decidedBy: UserId;
      expectedVersion?: number;
      decidedAt: string;
    }): Promise<DecideTaskApprovalResult> {
      let qb = executor
        .updateTable("task_approvals")
        .set({
          status: input.decision,
          decision_note: input.decisionNote,
          decided_by: input.decidedBy,
          decided_at: input.decidedAt,
          updated_at: input.decidedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("status", "=", "pending");
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskApprovalRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!current) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      const record = toTaskApprovalRecord(current);
      if (record.status !== "pending") {
        return { ok: false, reason: "NOT_PENDING", record };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: record.version,
      };
    },

    async cancelWithVersion(input: {
      id: TaskApprovalId;
      expectedVersion?: number;
      updatedAt: string;
    }): Promise<CancelTaskApprovalResult> {
      let qb = executor
        .updateTable("task_approvals")
        .set({
          status: "cancelled",
          updated_at: input.updatedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("status", "=", "pending");
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskApprovalRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!current) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      const record = toTaskApprovalRecord(current);
      if (record.status !== "pending") {
        return { ok: false, reason: "NOT_PENDING", record };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: record.version,
      };
    },
  };

  const approvalPolicies: ApprovalPolicyRepository = {
    async upsert(input: UpsertApprovalPolicyInput): Promise<ApprovalPolicyRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_policies")
            .values({
              workspace_id: input.workspaceId,
              policy_id: input.policyId,
              revision: input.revision,
              mode: input.mode,
              approval_ms: input.approvalMs,
              approvers_json: JSON.stringify(input.approvers),
              created_at: input.nowIso,
              updated_at: input.nowIso,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "policy_id"]).doUpdateSet({
                revision: input.revision,
                mode: input.mode,
                approval_ms: input.approvalMs,
                approvers_json: JSON.stringify(input.approvers),
                updated_at: input.nowIso,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toApprovalPolicyRecord(row);
    },

    async findByWorkspaceAndId(
      workspaceId: WorkspaceId,
      policyId: string,
    ): Promise<ApprovalPolicyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_policies")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("policy_id", "=", policyId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalPolicyRecord(row) : null;
    },

    async updateApprovers(input: {
      workspaceId: WorkspaceId;
      policyId: string;
      approvers: readonly UserId[];
      updatedAt: string;
    }): Promise<ApprovalPolicyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("approval_policies")
            .set({
              approvers_json: JSON.stringify(input.approvers),
              updated_at: input.updatedAt,
            })
            .where("workspace_id", "=", input.workspaceId)
            .where("policy_id", "=", input.policyId)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalPolicyRecord(row) : null;
    },
  };

  const approvalOperations: ApprovalOperationRepository = {
    async create(
      input: CreateApprovalOperationInput,
    ): Promise<ApprovalOperationRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_operations")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              operation_type: input.operationType ?? "task.dueChange",
              resource_type: input.resourceType ?? "task",
              resource_id: input.resourceId ?? null,
              agent_id: input.agentId ?? null,
              immutable_snapshot_ref: input.immutableSnapshotRef ?? null,
              purpose: input.purpose,
              requester_user_id: input.requesterUserId,
              previous_due_on: input.previousDueOn,
              requested_due_on: input.requestedDueOn,
              reason: input.reason,
              subject_content_version: input.subjectContentVersion,
              state: "open",
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toApprovalOperationRecord(row);
    },

    async findByWorkspaceAndId(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<ApprovalOperationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_operations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", operationId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalOperationRecord(row) : null;
    },

    async findByWorkspaceAndIdForUpdate(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<ApprovalOperationRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("approval_operations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", operationId);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toApprovalOperationRecord(row) : null;
    },

    async updateState(input: {
      workspaceId: WorkspaceId;
      operationId: string;
      state: ApprovalOperationState;
      updatedAt: string;
    }): Promise<ApprovalOperationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("approval_operations")
            .set({
              state: input.state,
              updated_at: input.updatedAt,
            })
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.operationId)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalOperationRecord(row) : null;
    },

    async listByTask(
      workspaceId: WorkspaceId,
      taskId: TaskPublicId,
    ): Promise<ApprovalOperationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("task_id", "=", taskId)
            .where("operation_type", "=", "task.dueChange")
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalOperationRecord);
    },

    async listChangeSetOperationsByTask(
      workspaceId: WorkspaceId,
      taskId: TaskPublicId,
    ): Promise<
      Array<{
        operation: ApprovalOperationRecord;
        taskSubjectContentVersion: number;
      }>
    > {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operation_changes")
            .innerJoin(
              "approval_operations",
              "approval_operations.id",
              "approval_operation_changes.operation_id",
            )
            .selectAll("approval_operations")
            .select(
              "approval_operation_changes.subject_content_version as change_subject_content_version",
            )
            .where("approval_operation_changes.workspace_id", "=", workspaceId)
            .where("approval_operation_changes.task_id", "=", taskId)
            .where("approval_operations.workspace_id", "=", workspaceId)
            .where("approval_operations.operation_type", "=", "agent.taskChangeSet")
            .orderBy("approval_operations.created_at", "asc")
            .orderBy("approval_operations.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        operation: toApprovalOperationRecord(row),
        taskSubjectContentVersion: Number(row.change_subject_content_version),
      }));
    },

    async listByWorkspaceAndType(
      workspaceId: WorkspaceId,
      operationType: WorkflowOperationType,
    ): Promise<ApprovalOperationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_type", "=", operationType)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalOperationRecord);
    },

    async setSnapshotRef(input: {
      workspaceId: WorkspaceId;
      operationId: string;
      immutableSnapshotRef: ApprovalSnapshotId;
    }): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("approval_operations")
            .set({ immutable_snapshot_ref: input.immutableSnapshotRef })
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.operationId)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async createChanges(
      inputs: readonly CreateApprovalOperationChangeInput[],
    ): Promise<ApprovalOperationChangeRecord[]> {
      if (inputs.length === 0) {
        return [];
      }
      const rows = await runQuery(
        () =>
          executor
            .insertInto("approval_operation_changes")
            .values(
              inputs.map((entry) => ({
                operation_id: entry.operationId,
                position: entry.position,
                workspace_id: entry.workspaceId,
                task_id: entry.taskId,
                subject_content_version: entry.subjectContentVersion,
                has_status_change: entry.hasStatusChange ? 1 : 0,
                previous_status_id: entry.previousStatusId,
                requested_status_id: entry.requestedStatusId,
                has_assignee_change: entry.hasAssigneeChange ? 1 : 0,
                previous_assignee_id: entry.previousAssigneeId,
                requested_assignee_id: entry.requestedAssigneeId,
                has_due_on_change: entry.hasDueOnChange ? 1 : 0,
                previous_due_on: entry.previousDueOn,
                requested_due_on: entry.requestedDueOn,
                created_at: entry.createdAt,
              })),
            )
            .returningAll()
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalOperationChangeRecord);
    },

    async listChangesByOperation(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<ApprovalOperationChangeRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operation_changes")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .orderBy("position", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalOperationChangeRecord);
    },

    async findCommandResult(
      workspaceId: WorkspaceId,
      commandType: WorkflowCommandType,
      commandId: string,
    ): Promise<ApprovalCommandResultRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_command_results")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("command_type", "=", commandType)
            .where("command_id", "=", commandId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalCommandResultRecord(row) : null;
    },

    async saveCommandResult(
      input: CreateApprovalCommandResultInput,
    ): Promise<ApprovalCommandResultRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_command_results")
            .values({
              workspace_id: input.workspaceId,
              command_type: input.commandType,
              command_id: input.commandId,
              operation_id: input.operationId,
              fingerprint: input.fingerprint,
              outcome_json: input.outcomeJson,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toApprovalCommandResultRecord(row);
    },

    async listBusinessOutboxEvents(
      workspaceId: WorkspaceId,
    ): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom(businessEvents(ctx).as("outbox_events"))
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("event_type", "in", [
              "task.dueDateChanged",
              "task.changeSetApplied",
              "operation.canceled",
            ])
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },
  };

  const workflowApprovals: WorkflowApprovalRepository = {
    async create(
      input: CreateWorkflowApprovalInput,
    ): Promise<TaskApprovalRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_approvals")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              requested_by: input.requestedBy,
              approver_user_id: input.assignees[0] ?? null,
              status: "pending",
              request_note: input.requestNote,
              decision_note: "",
              decided_by: null,
              decided_at: null,
              version: 1,
              source: "workflow",
              operation_id: input.operationId,
              approval_step_id: input.approvalStepId,
              occurrence: input.occurrence,
              policy_id: input.policyId,
              policy_revision: input.policyRevision,
              approval_mode: input.approvalMode,
              purpose: input.purpose,
              subject_content_version: input.subjectContentVersion,
              due_at_ms: input.dueAtMs,
              decided_at_ms: null,
              create_idempotency_key: input.createIdempotencyKey,
              create_fingerprint: input.createFingerprint,
              cancel_idempotency_key: null,
              immutable_snapshot_ref: input.immutableSnapshotRef ?? null,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (input.assignees.length > 0) {
        await runQuery(
          () =>
            executor
              .insertInto("task_approval_assignees")
              .values(
                input.assignees.map((userId, position) => ({
                  approval_id: input.id,
                  workspace_id: input.workspaceId,
                  user_id: userId,
                  position,
                })),
              )
              .execute(),
          mapError,
          assertActive,
        );
      }
      return toTaskApprovalRecord(row);
    },

    async findByWorkspaceAndId(
      workspaceId: WorkspaceId,
      approvalId: string,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", approvalId)
            .where("source", "=", "workflow")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async findProgressSnapshot(
      workspaceId: WorkspaceId,
      approvalId: string,
    ): Promise<WorkflowApprovalProgressSnapshot | null> {
      interface ProgressSnapshotRow {
        row_kind: "approval" | "assignee" | "answer";
        sort_order: number | string;
        a_id: string | null;
        a_workspace_id: string | null;
        a_task_id: string | null;
        a_requested_by: string | null;
        a_approver_user_id: string | null;
        a_status: string | null;
        a_request_note: string | null;
        a_decision_note: string | null;
        a_decided_by: string | null;
        a_decided_at: string | null;
        a_version: number | string | null;
        a_source: string | null;
        a_operation_id: string | null;
        a_approval_step_id: string | null;
        a_occurrence: number | string | null;
        a_policy_id: string | null;
        a_policy_revision: number | string | null;
        a_approval_mode: string | null;
        a_purpose: string | null;
        a_subject_content_version: number | string | null;
        a_due_at_ms: number | string | null;
        a_decided_at_ms: number | string | null;
        a_create_idempotency_key: string | null;
        a_create_fingerprint: string | null;
        a_cancel_idempotency_key: string | null;
        a_immutable_snapshot_ref: string | null;
        a_created_at: string | null;
        a_updated_at: string | null;
        assignee_user_id: string | null;
        ans_id: string | null;
        ans_approval_id: string | null;
        ans_workspace_id: string | null;
        ans_actor_user_id: string | null;
        ans_on_behalf_of_user_id: string | null;
        ans_slot_user_id: string | null;
        ans_answer: string | null;
        ans_request_key: string | null;
        ans_seq: number | string | null;
        ans_decided_result: string | null;
        ans_created_at: string | null;
        r_id: string | null;
        r_approval_id: string | null;
        r_workspace_id: string | null;
        r_resource_type: string | null;
        r_resource_id: string | null;
        r_purpose: string | null;
        r_operation_id: string | null;
        r_approval_step_id: string | null;
        r_occurrence: number | string | null;
        r_subject_content_version: number | string | null;
        r_definition_id: string | null;
        r_definition_revision: number | string | null;
        r_result: string | null;
        r_reason: string | null;
        r_decided_at_ms: number | string | null;
        r_mode: string | null;
        r_assignees_json: string | null;
        r_decisions_json: string | null;
        r_reassignments_json: string | null;
        r_immutable_snapshot_ref: string | null;
        r_created_at: string | null;
      }

      const result = await runQuery(
        () =>
          sql<ProgressSnapshotRow>`
            WITH target_approval AS (
              SELECT *
              FROM task_approvals
              WHERE workspace_id = ${workspaceId}
                AND id = ${approvalId}
                AND source = 'workflow'
            )
            SELECT
              'approval' AS row_kind,
              0 AS sort_order,
              a.id AS a_id,
              a.workspace_id AS a_workspace_id,
              a.task_id AS a_task_id,
              a.requested_by AS a_requested_by,
              a.approver_user_id AS a_approver_user_id,
              a.status AS a_status,
              a.request_note AS a_request_note,
              a.decision_note AS a_decision_note,
              a.decided_by AS a_decided_by,
              a.decided_at AS a_decided_at,
              a.version AS a_version,
              a.source AS a_source,
              a.operation_id AS a_operation_id,
              a.approval_step_id AS a_approval_step_id,
              a.occurrence AS a_occurrence,
              a.policy_id AS a_policy_id,
              a.policy_revision AS a_policy_revision,
              a.approval_mode AS a_approval_mode,
              a.purpose AS a_purpose,
              a.subject_content_version AS a_subject_content_version,
              a.due_at_ms AS a_due_at_ms,
              a.decided_at_ms AS a_decided_at_ms,
              a.create_idempotency_key AS a_create_idempotency_key,
              a.create_fingerprint AS a_create_fingerprint,
              a.cancel_idempotency_key AS a_cancel_idempotency_key,
              a.immutable_snapshot_ref AS a_immutable_snapshot_ref,
              a.created_at AS a_created_at,
              a.updated_at AS a_updated_at,
              NULL AS assignee_user_id,
              NULL AS ans_id,
              NULL AS ans_approval_id,
              NULL AS ans_workspace_id,
              NULL AS ans_actor_user_id,
              NULL AS ans_on_behalf_of_user_id,
              NULL AS ans_slot_user_id,
              NULL AS ans_answer,
              NULL AS ans_request_key,
              CAST(NULL AS INTEGER) AS ans_seq,
              NULL AS ans_decided_result,
              NULL AS ans_created_at,
              r.id AS r_id,
              r.approval_id AS r_approval_id,
              r.workspace_id AS r_workspace_id,
              r.resource_type AS r_resource_type,
              r.resource_id AS r_resource_id,
              r.purpose AS r_purpose,
              r.operation_id AS r_operation_id,
              r.approval_step_id AS r_approval_step_id,
              r.occurrence AS r_occurrence,
              r.subject_content_version AS r_subject_content_version,
              r.definition_id AS r_definition_id,
              r.definition_revision AS r_definition_revision,
              r.result AS r_result,
              r.reason AS r_reason,
              r.decided_at_ms AS r_decided_at_ms,
              r.mode AS r_mode,
              r.assignees_json AS r_assignees_json,
              r.decisions_json AS r_decisions_json,
              r.reassignments_json AS r_reassignments_json,
              r.immutable_snapshot_ref AS r_immutable_snapshot_ref,
              r.created_at AS r_created_at
            FROM target_approval a
            LEFT JOIN task_approval_receipts r
              ON r.approval_id = a.id
             AND r.workspace_id = a.workspace_id
            UNION ALL
            SELECT
              'assignee' AS row_kind,
              asg.position AS sort_order,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              asg.user_id AS assignee_user_id,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, CAST(NULL AS INTEGER), NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL
            FROM task_approval_assignees asg
            INNER JOIN target_approval a
              ON a.id = asg.approval_id
            UNION ALL
            SELECT
              'answer' AS row_kind,
              ans.seq AS sort_order,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL,
              ans.id AS ans_id,
              ans.approval_id AS ans_approval_id,
              ans.workspace_id AS ans_workspace_id,
              ans.actor_user_id AS ans_actor_user_id,
              ans.on_behalf_of_user_id AS ans_on_behalf_of_user_id,
              ans.slot_user_id AS ans_slot_user_id,
              ans.answer AS ans_answer,
              ans.request_key AS ans_request_key,
              ans.seq AS ans_seq,
              ans.decided_result AS ans_decided_result,
              ans.created_at AS ans_created_at,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
              NULL
            FROM task_approval_answers ans
            INNER JOIN target_approval a
              ON a.id = ans.approval_id
            ORDER BY row_kind ASC, sort_order ASC
          `.execute(executor),
        mapError,
        assertActive,
      );

      let approval: TaskApprovalRecord | null = null;
      let receipt: TaskApprovalReceiptRecord | null = null;
      const assignees: UserId[] = [];
      const answers: TaskApprovalAnswerRecord[] = [];

      for (const row of result.rows) {
        if (row.row_kind === "approval" && row.a_id !== null) {
          approval = toTaskApprovalRecord({
            id: row.a_id,
            workspace_id: row.a_workspace_id!,
            task_id: row.a_task_id!,
            requested_by: row.a_requested_by!,
            approver_user_id: row.a_approver_user_id,
            status: row.a_status!,
            request_note: row.a_request_note!,
            decision_note: row.a_decision_note!,
            decided_by: row.a_decided_by,
            decided_at: row.a_decided_at,
            version: Number(row.a_version),
            source: row.a_source!,
            operation_id: row.a_operation_id,
            approval_step_id: row.a_approval_step_id,
            occurrence:
              row.a_occurrence !== null ? Number(row.a_occurrence) : null,
            policy_id: row.a_policy_id,
            policy_revision:
              row.a_policy_revision !== null
                ? Number(row.a_policy_revision)
                : null,
            approval_mode: row.a_approval_mode!,
            purpose: row.a_purpose,
            subject_content_version:
              row.a_subject_content_version !== null
                ? Number(row.a_subject_content_version)
                : null,
            due_at_ms:
              row.a_due_at_ms !== null ? Number(row.a_due_at_ms) : null,
            decided_at_ms:
              row.a_decided_at_ms !== null ? Number(row.a_decided_at_ms) : null,
            create_idempotency_key: row.a_create_idempotency_key,
            create_fingerprint: row.a_create_fingerprint,
            cancel_idempotency_key: row.a_cancel_idempotency_key,
            immutable_snapshot_ref: row.a_immutable_snapshot_ref,
            created_at: row.a_created_at!,
            updated_at: row.a_updated_at!,
          });
          if (row.r_id !== null) {
            receipt = toTaskApprovalReceiptRecord({
              id: row.r_id,
              approval_id: row.r_approval_id!,
              workspace_id: row.r_workspace_id!,
              resource_type: row.r_resource_type!,
              resource_id: row.r_resource_id!,
              purpose: row.r_purpose!,
              operation_id: row.r_operation_id!,
              approval_step_id: row.r_approval_step_id!,
              occurrence: Number(row.r_occurrence),
              subject_content_version: Number(row.r_subject_content_version),
              definition_id: row.r_definition_id!,
              definition_revision: Number(row.r_definition_revision),
              result: row.r_result!,
              reason: row.r_reason,
              decided_at_ms: Number(row.r_decided_at_ms),
              mode: row.r_mode!,
              assignees_json: row.r_assignees_json!,
              decisions_json: row.r_decisions_json!,
              reassignments_json: row.r_reassignments_json,
              immutable_snapshot_ref: row.r_immutable_snapshot_ref,
              created_at: row.r_created_at!,
            });
          }
        } else if (row.row_kind === "assignee" && row.assignee_user_id !== null) {
          assignees.push(row.assignee_user_id as UserId);
        } else if (row.row_kind === "answer" && row.ans_id !== null) {
          answers.push(
            toTaskApprovalAnswerRecord({
              id: row.ans_id,
              approval_id: row.ans_approval_id!,
              workspace_id: row.ans_workspace_id!,
              actor_user_id: row.ans_actor_user_id!,
              on_behalf_of_user_id: row.ans_on_behalf_of_user_id,
              slot_user_id:
                row.ans_slot_user_id ??
                row.ans_on_behalf_of_user_id ??
                row.ans_actor_user_id!,
              answer: row.ans_answer!,
              request_key: row.ans_request_key!,
              seq: Number(row.ans_seq),
              decided_result: row.ans_decided_result,
              created_at: row.ans_created_at!,
            }),
          );
        }
      }

      if (!approval) {
        return null;
      }
      return { approval, assignees, answers, receipt };
    },

    async lockByWorkspaceAndId(
      workspaceId: WorkspaceId,
      approvalId: string,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", approvalId)
            .where("source", "=", "workflow");
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async findByCreateKey(
      workspaceId: WorkspaceId,
      createIdempotencyKey: string,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("create_idempotency_key", "=", createIdempotencyKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async findByOperationStep(
      workspaceId: WorkspaceId,
      operationId: string,
      approvalStepId: string,
      occurrence: number,
    ): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .where("approval_step_id", "=", approvalStepId)
            .where("occurrence", "=", occurrence)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async listAssignees(approvalId: TaskApprovalId): Promise<UserId[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_assignees")
            .select("user_id")
            .where("approval_id", "=", approvalId)
            .orderBy("position", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => row.user_id as UserId);
    },

    async replaceAssigneeInPlace(input: {
      approvalId: TaskApprovalId;
      fromUserId: UserId;
      toUserId: UserId;
      updatedAt: string;
    }): Promise<boolean> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_approval_assignees")
            .set({ user_id: input.toUserId })
            .where("approval_id", "=", input.approvalId)
            .where("user_id", "=", input.fromUserId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (Number(updated.numUpdatedRows) === 0) {
        return false;
      }
      await runQuery(
        () =>
          executor
            .updateTable("task_approvals")
            .set({
              approver_user_id: input.toUserId,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.approvalId)
            .where("approver_user_id", "=", input.fromUserId)
            .execute(),
        mapError,
        assertActive,
      );
      return true;
    },

    async findAnswerByKey(
      workspaceId: WorkspaceId,
      requestKey: string,
    ): Promise<TaskApprovalAnswerRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_answers")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("request_key", "=", requestKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalAnswerRecord(row) : null;
    },

    async findAnswerByApprovalAndActor(
      approvalId: TaskApprovalId,
      actorUserId: UserId,
    ): Promise<TaskApprovalAnswerRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_answers")
            .selectAll()
            .where("approval_id", "=", approvalId)
            .where("actor_user_id", "=", actorUserId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalAnswerRecord(row) : null;
    },

    async findAnswerByApprovalAndSlot(
      approvalId: TaskApprovalId,
      slotUserId: UserId,
    ): Promise<TaskApprovalAnswerRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_answers")
            .selectAll()
            .where("approval_id", "=", approvalId)
            .where("slot_user_id", "=", slotUserId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalAnswerRecord(row) : null;
    },

    async listAnswers(
      approvalId: TaskApprovalId,
    ): Promise<TaskApprovalAnswerRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_answers")
            .selectAll()
            .where("approval_id", "=", approvalId)
            .orderBy("seq", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalAnswerRecord);
    },

    async createAnswer(
      input: CreateTaskApprovalAnswerInput,
    ): Promise<TaskApprovalAnswerRecord> {
      const onBehalfOfUserId = input.onBehalfOfUserId ?? null;
      const slotUserId = input.slotUserId ?? onBehalfOfUserId ?? input.actorUserId;
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_approval_answers")
            .values({
              id: input.id,
              approval_id: input.approvalId,
              workspace_id: input.workspaceId,
              actor_user_id: input.actorUserId,
              on_behalf_of_user_id: onBehalfOfUserId,
              slot_user_id: slotUserId,
              answer: input.answer,
              request_key: input.requestKey,
              seq: input.seq,
              decided_result: input.decidedResult,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskApprovalAnswerRecord(row);
    },

    async findReassignmentByKey(
      workspaceId: WorkspaceId,
      requestKey: string,
    ): Promise<TaskApprovalReassignmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_reassignments")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("request_key", "=", requestKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalReassignmentRecord(row) : null;
    },

    async createReassignment(
      input: CreateTaskApprovalReassignmentInput,
    ): Promise<TaskApprovalReassignmentRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_approval_reassignments")
            .values({
              id: input.id,
              approval_id: input.approvalId,
              workspace_id: input.workspaceId,
              from_user_id: input.fromUserId,
              to_user_id: input.toUserId,
              actor_user_id: input.actorUserId,
              reason: input.reason,
              reassigned_at_ms: input.reassignedAtMs,
              request_key: input.requestKey,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskApprovalReassignmentRecord(row);
    },

    async listReassignments(
      approvalId: TaskApprovalId,
    ): Promise<TaskApprovalReassignmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_reassignments")
            .selectAll()
            .where("approval_id", "=", approvalId)
            .orderBy("reassigned_at_ms", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalReassignmentRecord);
    },

    async findDelegationByKey(
      workspaceId: WorkspaceId,
      requestKey: string,
    ): Promise<ApprovalDelegationRecord | null> {
      const prepared = await prepareReplayKey(executor, driver, "approval.delegate", requestKey, ctx.schemaCapabilities?.hasReplayCutover);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("request_key", "=", prepared.key)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (prepared.legacy) checkTime(prepared.legacy, requestKey, row?.created_at);
      return row ? toApprovalDelegationRecord(row) : null;
    },

    async findDelegationByWorkspaceAndId(
      workspaceId: WorkspaceId,
      delegationId: string,
    ): Promise<ApprovalDelegationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", delegationId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalDelegationRecord(row) : null;
    },

    async findDelegationByWorkspaceAndIdForUpdate(
      workspaceId: WorkspaceId,
      delegationId: string,
    ): Promise<ApprovalDelegationRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", delegationId);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toApprovalDelegationRecord(row) : null;
    },

    async listDelegationsForUser(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<ApprovalDelegationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where((eb) =>
              eb.or([
                eb("from_user_id", "=", userId),
                eb("to_user_id", "=", userId),
              ]),
            )
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalDelegationRecord);
    },

    async listActiveDelegationsForWorkspace(
      workspaceId: WorkspaceId,
      nowMs: number,
    ): Promise<ApprovalDelegationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("revoked_at_ms", "is", null)
            .where("starts_at_ms", "<=", nowMs)
            .where("ends_at_ms", ">", nowMs)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toApprovalDelegationRecord);
    },

    async createDelegation(
      input: CreateApprovalDelegationInput,
    ): Promise<ApprovalDelegationRecord> {
      const prepared = await prepareReplayKey(executor, driver, "approval.delegate", input.requestKey,
        !input.internalOoo && ctx.schemaCapabilities?.hasReplayCutover);
      if (prepared.legacy) checkTime(prepared.legacy, input.requestKey);
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_delegations")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              from_user_id: input.fromUserId,
              to_user_id: input.toUserId,
              starts_at_ms: input.startsAtMs,
              ends_at_ms: input.endsAtMs,
              revoked_at_ms: null,
              request_key: prepared.key,
              created_at: prepared.legacy ? new Date(prepared.legacy.dbNowMs).toISOString() : input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (prepared.window || prepared.legacy) await validateReplayTime(executor, driver, input.requestKey);
      return toApprovalDelegationRecord(row);
    },

    async revokeDelegation(input: {
      workspaceId: WorkspaceId;
      delegationId: ApprovalDelegationId;
      revokedAtMs: number;
    }): Promise<ApprovalDelegationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("approval_delegations")
            .set({ revoked_at_ms: input.revokedAtMs })
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.delegationId)
            .where("revoked_at_ms", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalDelegationRecord(row) : null;
    },

    async revokeAllActiveDelegationsForUser(input: {
      workspaceId?: WorkspaceId;
      userId: UserId;
      revokedAtMs: number;
    }): Promise<ApprovalDelegationRecord[]> {
      const activeRows = await runQuery(
        () => {
          let query = executor
            .selectFrom("approval_delegations")
            .select("id")
            .where("revoked_at_ms", "is", null)
            .where((eb) =>
              eb.or([
                eb("from_user_id", "=", input.userId),
                eb("to_user_id", "=", input.userId),
              ]),
            )
            .orderBy("id", "asc");
          if (input.workspaceId !== undefined) {
            query = query.where("workspace_id", "=", input.workspaceId);
          }
          return (driver === "postgres" ? query.forUpdate() : query).execute();
        },
        mapError,
        assertActive,
      );
      if (activeRows.length === 0) {
        return [];
      }
      const revoked: ApprovalDelegationRecord[] = [];
      const activeIds = activeRows.map((r) => r.id);
      for (let i = 0; i < activeIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = activeIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const updatedRows = await runQuery(
          () =>
            executor
              .updateTable("approval_delegations")
              .set({ revoked_at_ms: input.revokedAtMs })
              .where("id", "in", chunk)
              .where("revoked_at_ms", "is", null)
              .returningAll()
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of updatedRows) {
          revoked.push(toApprovalDelegationRecord(row));
        }
      }
      return revoked;
    },

    async hasActiveDelegation(input: {
      workspaceId: WorkspaceId;
      fromUserId: UserId;
      toUserId: UserId;
      nowMs: number;
    }): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .select("id")
            .where("workspace_id", "=", input.workspaceId)
            .where("from_user_id", "=", input.fromUserId)
            .where("to_user_id", "=", input.toUserId)
            .where("revoked_at_ms", "is", null)
            .where("starts_at_ms", "<=", input.nowMs)
            .where("ends_at_ms", ">", input.nowMs)
            .limit(1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async listPendingDueForUpdate(nowMs: number): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () => {
          const base = executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("source", "=", "workflow")
            .where("status", "=", "pending")
            .where("due_at_ms", "is not", null)
            .where("due_at_ms", "<=", nowMs)
            .orderBy("due_at_ms", "asc")
            .orderBy("id", "asc");
          return (driver === "postgres" ? base.forUpdate() : base).execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async markTerminal(input: {
      id: TaskApprovalId;
      status: Exclude<TaskApprovalStatus, "pending">;
      decidedBy: UserId | null;
      decidedAt: string;
      decidedAtMs: number;
      cancelIdempotencyKey?: string | null;
    }): Promise<TaskApprovalRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("task_approvals")
            .set({
              status: input.status,
              decided_by: input.decidedBy,
              decided_at: input.decidedAt,
              decided_at_ms: input.decidedAtMs,
              ...(input.cancelIdempotencyKey !== undefined
                ? { cancel_idempotency_key: input.cancelIdempotencyKey }
                : {}),
              version: sql`version + 1`,
              updated_at: input.decidedAt,
            })
            .where("id", "=", input.id)
            .where("status", "=", "pending")
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalRecord(row) : null;
    },

    async createReceipt(
      input: TaskApprovalReceiptRecord,
    ): Promise<TaskApprovalReceiptRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_approval_receipts")
            .values({
              id: input.id,
              approval_id: input.approvalId,
              workspace_id: input.workspaceId,
              resource_type: input.resourceType,
              resource_id: input.resourceId,
              purpose: input.purpose,
              operation_id: input.operationId,
              approval_step_id: input.approvalStepId,
              occurrence: input.occurrence,
              subject_content_version: input.subjectContentVersion,
              definition_id: input.definitionId,
              definition_revision: input.definitionRevision,
              result: input.result,
              reason: input.reason ?? null,
              decided_at_ms: input.decidedAtMs,
              mode: input.mode,
              assignees_json: JSON.stringify(input.assignees),
              decisions_json: JSON.stringify(input.decisions),
              reassignments_json:
                input.reassignments && input.reassignments.length > 0
                  ? JSON.stringify(input.reassignments)
                  : null,
              immutable_snapshot_ref: input.immutableSnapshotRef ?? null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskApprovalReceiptRecord(row);
    },

    async findReceiptByWorkspaceAndApproval(
      workspaceId: WorkspaceId,
      approvalId: string,
    ): Promise<TaskApprovalReceiptRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_receipts")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("approval_id", "=", approvalId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskApprovalReceiptRecord(row) : null;
    },

    async listDecisionOutboxEvents(
      workspaceId: WorkspaceId,
    ): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom(businessEvents(ctx).as("outbox_events"))
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("event_type", "=", "approval.decision.committed")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },

    async listPendingAssignedForUser(
      workspaceId: WorkspaceId,
      userId: UserId,
      nowMs: number,
    ): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("source", "=", "workflow")
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("due_at_ms", "is", null),
                eb("due_at_ms", ">", nowMs),
              ]),
            )
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("task_approval_assignees")
                  .select("approval_id")
                  .whereRef(
                    "task_approval_assignees.approval_id",
                    "=",
                    "task_approvals.id",
                  )
                  .where("task_approval_assignees.user_id", "=", userId),
              ),
            )
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("task_approval_answers")
                    .select("approval_id")
                    .whereRef(
                      "task_approval_answers.approval_id",
                      "=",
                      "task_approvals.id",
                    )
                    .where("task_approval_answers.slot_user_id", "=", userId),
                ),
              ),
            )
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async listInboxAssignedForUser(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("source", "=", "workflow")
            .where("status", "=", "pending")
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("task_approval_assignees")
                  .select("approval_id")
                  .whereRef(
                    "task_approval_assignees.approval_id",
                    "=",
                    "task_approvals.id",
                  )
                  .where("task_approval_assignees.user_id", "=", userId),
              ),
            )
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async listPendingDelegatedForUser(
      workspaceId: WorkspaceId,
      userId: UserId,
      nowMs: number,
    ): Promise<Array<{ approval: TaskApprovalRecord; onBehalfOfUserId: UserId }>> {
      const delegatorRows = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .select("from_user_id")
            .distinct()
            .where("workspace_id", "=", workspaceId)
            .where("to_user_id", "=", userId)
            .where("revoked_at_ms", "is", null)
            .where("starts_at_ms", "<=", nowMs)
            .where("ends_at_ms", ">", nowMs)
            .execute(),
        mapError,
        assertActive,
      );
      if (delegatorRows.length === 0) {
        return [];
      }
      const delegatorIds = delegatorRows.map((row) => row.from_user_id);
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_assignees")
            .innerJoin(
              "task_approvals",
              "task_approvals.id",
              "task_approval_assignees.approval_id",
            )
            .selectAll("task_approvals")
            .select("task_approval_assignees.user_id as delegated_slot_user_id")
            .where("task_approvals.workspace_id", "=", workspaceId)
            .where("task_approvals.source", "=", "workflow")
            .where("task_approvals.status", "=", "pending")
            .where("task_approvals.requested_by", "!=", userId)
            .where((eb) =>
              eb.or([
                eb("task_approvals.due_at_ms", "is", null),
                eb("task_approvals.due_at_ms", ">", nowMs),
              ]),
            )
            .where("task_approval_assignees.user_id", "in", delegatorIds)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("task_approval_assignees as co_assignee")
                    .select("co_assignee.approval_id")
                    .whereRef(
                      "co_assignee.approval_id",
                      "=",
                      "task_approvals.id",
                    )
                    .where("co_assignee.user_id", "=", userId),
                ),
              ),
            )
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("task_approval_answers")
                    .select("task_approval_answers.approval_id")
                    .whereRef(
                      "task_approval_answers.approval_id",
                      "=",
                      "task_approvals.id",
                    )
                    .whereRef(
                      "task_approval_answers.slot_user_id",
                      "=",
                      "task_approval_assignees.user_id",
                    ),
                ),
              ),
            )
            .orderBy("task_approvals.created_at", "desc")
            .orderBy("task_approvals.id", "desc")
            .orderBy("task_approval_assignees.position", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        approval: toTaskApprovalRecord(row),
        onBehalfOfUserId: row.delegated_slot_user_id as UserId,
      }));
    },

    async listInboxDelegatedForUser(
      workspaceId: WorkspaceId,
      userId: UserId,
      nowMs: number,
    ): Promise<Array<{ approval: TaskApprovalRecord; onBehalfOfUserId: UserId }>> {
      const delegatorRows = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .select("from_user_id")
            .distinct()
            .where("workspace_id", "=", workspaceId)
            .where("to_user_id", "=", userId)
            .where("revoked_at_ms", "is", null)
            .where("starts_at_ms", "<=", nowMs)
            .where("ends_at_ms", ">", nowMs)
            .execute(),
        mapError,
        assertActive,
      );
      if (delegatorRows.length === 0) {
        return [];
      }
      const delegatorIds = delegatorRows.map((row) => row.from_user_id);
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approval_assignees")
            .innerJoin(
              "task_approvals",
              "task_approvals.id",
              "task_approval_assignees.approval_id",
            )
            .selectAll("task_approvals")
            .select("task_approval_assignees.user_id as delegated_slot_user_id")
            .where("task_approvals.workspace_id", "=", workspaceId)
            .where("task_approvals.source", "=", "workflow")
            .where("task_approvals.status", "=", "pending")
            .where("task_approvals.requested_by", "!=", userId)
            .where("task_approval_assignees.user_id", "in", delegatorIds)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("task_approval_assignees as co_assignee")
                    .select("co_assignee.approval_id")
                    .whereRef(
                      "co_assignee.approval_id",
                      "=",
                      "task_approvals.id",
                    )
                    .where("co_assignee.user_id", "=", userId),
                ),
              ),
            )
            .orderBy("task_approvals.created_at", "desc")
            .orderBy("task_approvals.id", "desc")
            .orderBy("task_approval_assignees.position", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        approval: toTaskApprovalRecord(row),
        onBehalfOfUserId: row.delegated_slot_user_id as UserId,
      }));
    },

    async listPendingForWorkspace(
      workspaceId: WorkspaceId,
      nowMs: number,
    ): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("source", "=", "workflow")
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("due_at_ms", "is", null),
                eb("due_at_ms", ">", nowMs),
              ]),
            )
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async listByOperation(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<TaskApprovalRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_approvals")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("source", "=", "workflow")
            .where("operation_id", "=", operationId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskApprovalRecord);
    },

    async createSnapshot(
      input: CreateApprovalSnapshotInput,
    ): Promise<ApprovalSnapshotRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_snapshots")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              operation_id: input.operationId,
              approval_id: input.approvalId ?? null,
              operation_type: input.operationType,
              content_digest: input.contentDigest,
              snapshot_json: input.snapshotJson,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toApprovalSnapshotRecord(row);
    },

    async findSnapshotByWorkspaceAndId(
      workspaceId: WorkspaceId,
      snapshotId: string,
    ): Promise<ApprovalSnapshotRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_snapshots")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("id", "=", snapshotId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toApprovalSnapshotRecord(row) : null;
    },

    async linkSnapshotToApproval(input: {
      workspaceId: WorkspaceId;
      snapshotId: string;
      approvalId: TaskApprovalId;
    }): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("approval_snapshots")
            .set({ approval_id: input.approvalId })
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.snapshotId)
            .where("approval_id", "is", null)
            .execute(),
        mapError,
        assertActive,
      );
    },
  };

  return {
    taskApprovals,
    approvalPolicies,
    approvalOperations,
    workflowApprovals,
  };
}
