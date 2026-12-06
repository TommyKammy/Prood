import { sql, type Kysely, type Transaction } from "kysely";
import type {
  AiExecutionLogRecord,
  AiExecutionStats,
  AiProposalRecord,
  AiRepository,
  AiTargetType,
  AiUsageTotals,
  AppendOutboxEventInput,
  AppendRealtimeEventInput,
  ApprovalCommandResultRecord,
  ApprovalDelegationRecord,
  ApprovalOperationChangeRecord,
  ApprovalOperationRecord,
  ApprovalOperationReflectionRecord,
  ApprovalOperationRepository,
  ApprovalPolicyRecord,
  ApprovalPolicyRepository,
  ApprovalSnapshotRecord,
  AttachmentRecord,
  AttachmentRepository,
  AuthIdentityRecord,
  AutomationDeliveryStats,
  AutomationReceiptPurgeResult,
  BootstrapTokenRecord,
  BootstrapTokenRepository,
  CancelTaskApprovalResult,
  ClaimOutboxInput,
  CreateAiExecutionLogInput,
  CreateAiProposalInput,
  CreateApprovalCommandResultInput,
  CreateApprovalDelegationInput,
  CreateApprovalOperationChangeInput,
  CreateApprovalOperationInput,
  CreateApprovalSnapshotInput,
  CreateBootstrapTokenInput,
  CreateIdempotencyRecordInput,
  CreateInboxItemInput,
  CreateIssueKeyNamespaceInput,
  CreateMembershipInput,
  CreateNoteRecordInput,
  CreateNoteRevisionInput,
  CreatePasswordResetTokenInput,
  CreateProjectInput,
  CreateProjectStatusInput,
  CreateProjectViewTabInput,
  CreatePublishedRuleRevisionInput,
  CreateScheduledJobRecordInput,
  CreateScheduledJobRunInput,
  CreateTaskApprovalAnswerInput,
  CreateTaskApprovalInput,
  CreateTaskApprovalReassignmentInput,
  CreateTaskCommentInput,
  CreateTaskDependencyInput,
  CreateTaskInput,
  CreateTaskIssueKeyInput,
  CreateUploadingAttachmentInput,
  CreateUserInput,
  CreateWorkflowApprovalInput,
  CreateWorkspaceInput,
  CreateWorkspaceInvitationInput,
  DashboardLayoutRecord,
  DashboardRepository,
  DashboardTaskAggregateRecord,
  DecideTaskApprovalResult,
  DeleteProjectViewTabResult,
  EmailNotificationRecord,
  EmailNotificationStats,
  EnqueueEmailNotificationInput,
  EnqueueWorkflowDeliveryInput,
  FinalizeAiExecutionLogInput,
  HostPortCommandType,
  IdempotencyRecord,
  IdempotencyRepository,
  InboxItemRecord,
  InboxItemRepository,
  InstanceSettingsRecord,
  InstanceSettingsRepository,
  IssueKeyNamespaceRecord,
  IssueKeyPrefixRecord,
  IssueKeyRepository,
  LinkAuthIdentityInput,
  MarkOutboxDeliveredInput,
  MarkOutboxRetryInput,
  NoteRecord,
  NoteRepository,
  NoteRevisionRecord,
  NotificationRepository,
  OutboxEventRecord,
  OutboxQueueStats,
  OutboxRepository,
  PasswordResetTokenRecord,
  PasswordResetTokenRepository,
  PatchWorkspaceSettingsInput,
  PostgresTxidHealth,
  ProjectMembershipRecord,
  ProjectRecord,
  ProjectRepository,
  ProjectStatusRecord,
  ProjectStatusRepository,
  ProjectViewTabRecord,
  ProjectViewTabRepository,
  PublishedRuleRepository,
  PublishedRuleRevisionRecord,
  PublishedRuleSchemaKind,
  RealtimeEventRecord,
  RealtimeEventsRepository,
  RealtimeHeadState,
  RealtimeSnapshotState,
  RenewOutboxLeaseInput,
  ScheduledJobRecord,
  ScheduledJobRepository,
  ScheduledJobRunRecord,
  ScheduledJobStats,
  SoftDeleteAttachmentResult,
  SoftDeleteNoteResult,
  TaskApprovalAnswerRecord,
  TaskApprovalListQuery,
  TaskApprovalReassignmentRecord,
  TaskApprovalReceiptDecisionRecord,
  TaskApprovalReceiptRecord,
  TaskApprovalRecord,
  TaskApprovalRepository,
  TaskCommentRecord,
  TaskCommentRepository,
  TaskTimelineRepository,
  TimelineCommentSubmissionRecord,
  TimelineCursorRecord,
  TaskDependencyRecord,
  TaskDependencyRepository,
  TaskIssueKeyView,
  TaskRecord,
  TaskRepository,
  TransactionRepositories,
  UpdateInstanceSettingsInput,
  UpdateIssueKeyNamespaceInput,
  UpdateNoteRecordInput,
  UpdateNoteRecordResult,
  UpdateProjectStatusInput,
  UpdateProjectViewTabInput,
  UpdateProjectViewTabResult,
  UpdateScheduledJobRecordInput,
  UpdateScheduledJobRecordResult,
  UpdateTaskInput,
  UpdateTaskCommentResult,
  UpsertApprovalPolicyInput,
  UpsertDashboardLayoutInput,
  UpsertNotificationPreferencesInput,
  UpsertProjectMembershipInput,
  UpsertUserUiPreferencesInput,
  UpsertWorkspaceAiSettingsInput,
  UpsertWorkspaceSettingsInput,
  UserNotificationPreferencesRecord,
  UserRecord,
  UserRepository,
  UserUiPreferencesRecord,
  UserUiPreferencesRepository,
  WorkflowApprovalProgressSnapshot,
  WorkflowApprovalRepository,
  WorkflowCommandRepository,
  WorkflowCommandResultRecord,
  WorkflowDeliveryRecord,
  WorkflowDeliveryRepository,
  WorkspaceAiSettingsRecord,
  WorkspaceInvitationRecord,
  WorkspaceInvitationRepository,
  WorkspaceMembershipRecord,
  WorkspaceMembershipRepository,
  WorkspaceRecord,
  WorkspaceRepository,
  WorkspaceSettingsRecord,
  WorkspaceSettingsRepository,
} from "@prood/application";
import type {
  DbDriverKind,
  ProjectViewTabFilterDto,
  WorkspaceMembershipSummary,
} from "@prood/contracts";
import {
  compareSortOrder,
  DEFAULT_EMAIL_CONTENT_POLICY,
  DEFAULT_EMAIL_DELIVERY_MODE,
  DEFAULT_EMAIL_DIGEST_HOUR,
  DEFAULT_EMAIL_NOTIFICATION_KINDS,
  DEFAULT_LOCALE,
  DEFAULT_WORKSPACE_TIMEZONE,
  isProjectViewKind,
  isSupportedUiLocale,
  isUiTheme,
  normalizeEmail,
  normalizeEmailNotificationKinds,
  normalizeSearchText,
  TASK_COMPLETION_FILTERS,
  TASK_DUE_BUCKETS,
  type ActorType,
  type AiExecutionId,
  type AiExecutionOutcome,
  type AiModelsConfig,
  type AiProposalId,
  type AiProposalStatus,
  type AiProviderKind,
  type AiPurpose,
  type ApprovalDelegationId,
  type ApprovalOperationId,
  type ApprovalOperationState,
  type ApprovalSnapshotId,
  type AttachmentId,
  type AttachmentOwnerType,
  type AttachmentUploadStatus,
  type BootstrapTokenId,
  type EmailContentPolicy,
  type EmailDeliveryMode,
  type EmailDeliveryStatus,
  type EmailNotificationId,
  type EmailNotificationKind,
  type EmailSuppressionReason,
  type EventChannel,
  type EventId,
  type EventOutcome,
  type InboxItemId,
  type InboxItemKind,
  type InvitationId,
  type LocaleCode,
  type MembershipId,
  type NamespaceId,
  type NoteId,
  type NoteRevisionId,
  type OutboxId,
  type PasswordResetTokenId,
  type ProjectId,
  type ProjectKind,
  type ProjectRole,
  type ProjectViewTabId,
  type ProjectVisibility,
  type PublishedRuleRevisionId,
  type ResolvedTaskFilter,
  type ScheduledJobId,
  type ScheduledJobKind,
  type ScheduledJobRunId,
  type ScheduledJobRunStatus,
  type ScheduleMisfirePolicy,
  type SignupMode,
  type StatusCategory,
  type StatusId,
  type TaskApprovalAnswerId,
  type TaskApprovalId,
  type TaskApprovalReassignmentId,
  type TaskApprovalReceiptId,
  type TaskApprovalStatus,
  type TaskCommentId,
  type TaskCompletionFilter,
  type TaskDependencyId,
  type TaskDueBucket,
  type TaskPublicId,
  type UserId,
  type WorkflowApprovalAnswerValue,
  type WorkflowApprovalMode,
  type WorkflowApprovalReason,
  type WorkflowApprovalReassignmentRecord,
  type WorkflowApprovalResult,
  type WorkflowApprovalSource,
  type WorkflowCommandType,
  type WorkflowDeliveryId,
  type WorkflowOperationType,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type {
  AiExecutionLogTable,
  AiProposalTable,
  ApprovalCommandResultTable,
  ApprovalDelegationTable,
  ApprovalOperationChangeTable,
  ApprovalOperationTable,
  ApprovalPolicyTable,
  ApprovalSnapshotTable,
  AuthIdentityTable,
  BootstrapTokenTable,
  DashboardLayoutTable,
  IdempotencyRecordTable,
  InboxItemTable,
  InstanceSettingsTable,
  IssueKeyNamespaceTable,
  IssueKeyPrefixTable,
  NoteRevisionTable,
  NoteTable,
  OutboxEventTable,
  PasswordResetTokenTable,
  ProodDatabase,
  ProjectMembershipTable,
  ProjectStatusTable,
  ProjectTable,
  ProjectViewTabTable,
  RealtimeEventTable,
  TaskApprovalAnswerTable,
  TaskApprovalReassignmentTable,
  TaskApprovalReceiptTable,
  TaskApprovalTable,
  TaskCommentTable,
  TaskDependencyTable,
  TaskTable,
  UserTable,
  UserUiPreferencesTable,
  WorkspaceAiSettingsTable,
  WorkspaceInvitationTable,
  WorkspaceMembershipTable,
  WorkspaceSettingsTable,
  WorkspaceTable,
} from "./schema.js";
import {
  buildProjectTaskScopeCondition,
  buildTaskCompletionCaseSql,
  buildTaskDueBucketCaseSql,
  buildTaskFilterCondition,
  TASK_FILTER_TASK_ALIAS,
} from "./task-filter.js";

type DbExecutor = Kysely<ProodDatabase> | Transaction<ProodDatabase>;

function escapeSqlLikePattern(normalizedValue: string): string {
  return `%${normalizedValue.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function escapeSqlPrefixPattern(normalizedValue: string): string {
  return `${normalizedValue.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function computeTextMatchRank(titleNorm: string, queryNorm: string): number {
  if (titleNorm === queryNorm) return 0;
  if (titleNorm.startsWith(queryNorm)) return 1;
  if (titleNorm.includes(queryNorm)) return 2;
  return 3;
}

function buildSqliteFtsMatch(
  normalizedQuery: string,
  titleOnly: boolean,
): string {
  const phrase = `"${normalizedQuery.replaceAll('"', '""')}"`;
  return titleOnly ? `search_title_norm : ${phrase}` : phrase;
}

function toWorkspaceRecord(row: WorkspaceTable): WorkspaceRecord {
  return {
    id: row.id as WorkspaceId,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorkspaceSettingsRecord(
  row: import("kysely").Selectable<WorkspaceSettingsTable>,
): WorkspaceSettingsRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    defaultLocale: row.default_locale as LocaleCode,
    devProjectsEnabled: Number(row.dev_projects_enabled) === 1,
    timezone:
      (row as { timezone?: string }).timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
    updatedAt: row.updated_at,
  };
}

function toUserRecord(row: import("kysely").Selectable<UserTable>): UserRecord {
  return {
    id: row.id as UserId,
    email: row.email,
    displayName: row.display_name,
    disabledAt: row.disabled_at ?? null,
    isInstanceAdmin: Number(row.is_instance_admin) === 1,
    tokensValidAfter: row.tokens_valid_after ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAuthIdentityRecord(row: AuthIdentityTable): AuthIdentityRecord {
  return {
    authProvider: row.auth_provider,
    authSubject: row.auth_subject,
    userId: row.user_id as UserId,
    createdAt: row.created_at,
  };
}

function toUserUiPreferencesRecord(
  row: UserUiPreferencesTable,
): UserUiPreferencesRecord {
  return {
    userId: row.user_id as UserId,
    theme: isUiTheme(row.theme) ? row.theme : "light",
    sidebarWidth: Number(row.sidebar_width),
    sidebarCollapsed: Number(row.sidebar_collapsed) === 1,
    locale: isSupportedUiLocale(row.locale) ? row.locale : null,
    updatedAt: row.updated_at,
  };
}

function toWorkspaceMembershipRecord(
  row: WorkspaceMembershipTable,
): WorkspaceMembershipRecord {
  return {
    id: row.id as MembershipId,
    workspaceId: row.workspace_id as WorkspaceId,
    userId: row.user_id as UserId,
    role: row.role as WorkspaceRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectRecord(row: ProjectTable): ProjectRecord {
  return {
    id: row.id as ProjectId,
    workspaceId: row.workspace_id as WorkspaceId,
    kind: row.kind as ProjectKind,
    visibility: row.visibility as ProjectVisibility,
    name: row.name,
    description: row.description,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectMembershipRecord(
  row: ProjectMembershipTable,
): ProjectMembershipRecord {
  return {
    id: row.id as MembershipId,
    projectId: row.project_id as ProjectId,
    userId: row.user_id as UserId,
    role: row.role as ProjectRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectStatusRecord(row: ProjectStatusTable): ProjectStatusRecord {
  return {
    id: row.id as StatusId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    category: row.category as StatusCategory,
    position: Number(row.position),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseStoredStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.filter(
    (entry): entry is string => typeof entry === "string",
  );
  return entries.length > 0 ? entries : undefined;
}

function parseProjectViewTabFilters(raw: string): ProjectViewTabFilterDto {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const source = parsed as Record<string, unknown>;
  const filters: ProjectViewTabFilterDto = {};
  const status = parseStoredStringArray(source.status);
  if (status) {
    filters.status = status;
  }
  const assignee = parseStoredStringArray(source.assignee);
  if (assignee) {
    filters.assignee = assignee;
  }
  if (Array.isArray(source.dueBucket)) {
    const buckets = source.dueBucket.filter(
      (entry): entry is TaskDueBucket =>
        typeof entry === "string" &&
        (TASK_DUE_BUCKETS as readonly string[]).includes(entry),
    );
    if (buckets.length > 0) {
      filters.dueBucket = buckets;
    }
  }
  if (
    typeof source.completion === "string" &&
    (TASK_COMPLETION_FILTERS as readonly string[]).includes(source.completion)
  ) {
    filters.completion = source.completion as TaskCompletionFilter;
  }
  if (typeof source.includeSubtasks === "boolean") {
    filters.includeSubtasks = source.includeSubtasks;
  }
  return filters;
}

function toProjectViewTabRecord(
  row: ProjectViewTabTable,
): ProjectViewTabRecord {
  return {
    id: row.id as ProjectViewTabId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    viewKind: isProjectViewKind(row.view_kind) ? row.view_kind : "list",
    filters: parseProjectViewTabFilters(row.filter_json),
    position: Number(row.position),
    isDefault: Number(row.is_default) === 1,
    version: Number(row.version),
    createdBy: (row.created_by as UserId | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTaskRecord(row: import("kysely").Selectable<TaskTable>): TaskRecord {
  const ext = row as {
    version?: number;
    subject_content_version?: number;
    start_on?: string | null;
    sort_order?: string;
    deleted_at?: string | null;
    deleted_batch_id?: string | null;
  };
  return {
    version: Number(ext.version ?? 1),
    subjectContentVersion: Number(ext.subject_content_version ?? 1),
    id: row.id as TaskPublicId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId | null,
    parentTaskId: row.parent_task_id as TaskPublicId | null,
    statusId: row.status_id as StatusId | null,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id as UserId | null,
    createdBy: row.created_by as UserId | null,
    startOn: ext.start_on ?? null,
    dueOn: row.due_on,
    completedAt: row.completed_at,
    position: Number(row.position),
    sortOrder: ext.sort_order ?? "",
    deletedAt: ext.deleted_at ?? null,
    deletedBatchId: ext.deleted_batch_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTaskDependencyRecord(
  row: import("kysely").Selectable<TaskDependencyTable>,
): TaskDependencyRecord {
  return {
    id: row.id as TaskDependencyId,
    workspaceId: row.workspace_id as WorkspaceId,
    blockerTaskId: row.blocker_task_id as TaskPublicId,
    blockedTaskId: row.blocked_task_id as TaskPublicId,
    createdBy: row.created_by as UserId | null,
    createdAt: row.created_at,
  };
}

function parseMentionedUserIds(raw: string): UserId[] {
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

function toTaskCommentRecord(
  row: import("kysely").Selectable<TaskCommentTable>,
): TaskCommentRecord {
  return {
    id: row.id as TaskCommentId,
    workspaceId: row.workspace_id as WorkspaceId,
    taskId: row.task_id as TaskPublicId,
    authorUserId: row.author_user_id as UserId,
    body: row.body,
    mentionedUserIds: parseMentionedUserIds(row.mentioned_user_ids_json),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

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

function toInboxItemRecord(
  row: import("kysely").Selectable<InboxItemTable>,
): InboxItemRecord {
  return {
    id: row.id as InboxItemId,
    workspaceId: row.workspace_id as WorkspaceId,
    recipientUserId: row.recipient_user_id as UserId,
    kind: row.kind as InboxItemKind,
    actorUserId: (row.actor_user_id as UserId | null) ?? null,
    projectId: (row.project_id as ProjectId | null) ?? null,
    taskId: (row.task_id as TaskPublicId | null) ?? null,
    commentId: (row.comment_id as TaskCommentId | null) ?? null,
    approvalId: (row.approval_id as TaskApprovalId | null) ?? null,
    title: row.title,
    bodyPreview: row.body_preview,
    readAt: row.read_at ?? null,
    createdAt: row.created_at,
  };
}

/**
 * Detects a missing collaboration table so read paths can stay compatible with
 * pre-v18 schemas (migration tests intentionally exercise older versions).
 */
function isMissingRelationError(error: unknown, table: string): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const lower = message.toLowerCase();
  return (
    lower.includes(table.toLowerCase()) &&
    (lower.includes("no such table") ||
      lower.includes("does not exist") ||
      lower.includes("undefined table"))
  );
}

function toOutboxEventRecord(row: OutboxEventTable): OutboxEventRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: row.id as OutboxId,
    eventId: row.event_id as EventId,
    schemaVersion: Number(row.schema_version),
    workspaceId: row.workspace_id as WorkspaceId | null,
    projectId: row.project_id as ProjectId | null,
    eventType: row.event_type,
    action: row.action,
    outcome: row.outcome as EventOutcome,
    actorUserId: row.actor_user_id as UserId | null,
    actorType: row.actor_type as ActorType,
    channel: row.channel as EventChannel,
    targetType: row.target_type,
    targetId: row.target_id,
    reasonCode: row.reason_code,
    payload,
    occurredAt: row.occurred_at,
    deliveryStatus: row.delivery_status as OutboxEventRecord["deliveryStatus"],
    attempts: Number(row.attempts),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    nextAttemptAt: row.next_attempt_at,
    deliveredAt: row.delivered_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function toIdempotencyRecord(row: IdempotencyRecordTable): IdempotencyRecord {
  return {
    actorUserId: row.actor_user_id as UserId,
    operation: row.operation,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    workspaceId: row.workspace_id as WorkspaceId | null,
    projectId: row.project_id as ProjectId | null,
    targetType: row.target_type,
    targetId: row.target_id,
    responseJson: row.response_json,
    createdAt: row.created_at,
  };
}

function toIssueKeyNamespaceRecord(
  row: IssueKeyNamespaceTable,
): IssueKeyNamespaceRecord {
  return {
    id: row.id as NamespaceId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId | null,
    currentPrefix: row.current_prefix,
    branchPrefix: row.branch_prefix,
    startStatusId: row.start_status_id as StatusId | null,
    enabledBy: row.enabled_by as UserId | null,
    enabledAt: row.enabled_at,
    updatedAt: row.updated_at,
  };
}

function toIssueKeyPrefixRecord(
  row: IssueKeyPrefixTable,
): IssueKeyPrefixRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    prefix: row.prefix,
    namespaceId: row.namespace_id as NamespaceId,
    createdAt: row.created_at,
  };
}

const DEFAULT_INSTANCE_SETTINGS_UPDATED_AT = "1970-01-01T00:00:00.000Z";

function parseAllowedDomains(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function toInstanceSettingsRecord(
  row: InstanceSettingsTable,
): InstanceSettingsRecord {
  return {
    signupMode: row.signup_mode as SignupMode,
    allowedDomains: parseAllowedDomains(row.allowed_domains_json),
    updatedAt: row.updated_at,
  };
}

function toBootstrapTokenRecord(row: BootstrapTokenTable): BootstrapTokenRecord {
  return {
    id: row.id as BootstrapTokenId,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByUserId: row.used_by_user_id as UserId | null,
    createdAt: row.created_at,
  };
}

function toWorkspaceInvitationRecord(
  row: WorkspaceInvitationTable,
): WorkspaceInvitationRecord {
  return {
    id: row.id as InvitationId,
    workspaceId: row.workspace_id as WorkspaceId,
    email: row.email,
    role: row.role as WorkspaceRole,
    tokenHash: row.token_hash,
    invitedBy: row.invited_by as UserId | null,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedByUserId: row.accepted_by_user_id as UserId | null,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function toDashboardLayoutRecord(
  row: DashboardLayoutTable,
): DashboardLayoutRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    userId: row.user_id as UserId,
    layoutJson: row.layout_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toPasswordResetTokenRecord(
  row: PasswordResetTokenTable,
): PasswordResetTokenRecord {
  return {
    id: row.id as PasswordResetTokenId,
    userId: row.user_id as UserId,
    workspaceId: row.workspace_id as WorkspaceId | null,
    tokenHash: row.token_hash,
    issuedBy: row.issued_by as UserId | null,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

const IN_CLAUSE_BATCH_SIZE = 200;

async function runQuery<T>(
  fn: () => Promise<T>,
  mapError: (error: unknown) => never,
  assertActive?: () => void,
): Promise<T> {
  assertActive?.();
  try {
    return await fn();
  } catch (error) {
    return mapError(error);
  }
}

/**
 * Builds Kysely-backed repositories bound to a single transaction or executor.
 */
export function createKyselyRepositories(
  executor: DbExecutor,
  mapError: (error: unknown) => never,
  assertActive?: () => void,
  driver: DbDriverKind = "sqlite",
): TransactionRepositories {
  const workspaces: WorkspaceRepository = {
    async create(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
      const slug = normalizeSlug(input.slug);
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspaces")
            .values({
              id: input.id,
              slug,
              name: input.name,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceRecord(row);
    },

    async findById(id: WorkspaceId): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspaces")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async findByIdForUpdate(id: WorkspaceId): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("workspaces")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async findBySlug(slug: string): Promise<WorkspaceRecord | null> {
      const normalized = normalizeSlug(slug);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspaces")
            .selectAll()
            .where((eb) => eb(eb.fn<string>("lower", ["slug"]), "=", normalized))
            .orderBy("id", "asc")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async updateName(
      id: WorkspaceId,
      name: string,
      updatedAt: string,
    ): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspaces")
            .set({ name, updated_at: updatedAt })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },
  };

  const workspaceSettings: WorkspaceSettingsRepository = {
    async upsert(
      input: UpsertWorkspaceSettingsInput,
    ): Promise<WorkspaceSettingsRecord> {
      const enabledInt = input.devProjectsEnabled ? 1 : 0;
      const insertValues: {
        workspace_id: string;
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        workspace_id: input.workspaceId,
        default_locale: input.defaultLocale,
        dev_projects_enabled: enabledInt,
        updated_at: input.updatedAt,
      };
      const updateValues: {
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        default_locale: input.defaultLocale,
        dev_projects_enabled: enabledInt,
        updated_at: input.updatedAt,
      };
      if (input.timezone !== undefined) {
        insertValues.timezone = input.timezone;
        updateValues.timezone = input.timezone;
      }
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_settings")
            .values(insertValues)
            .onConflict((oc) =>
              oc.column("workspace_id").doUpdateSet(updateValues),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceSettingsRecord(row);
    },

    async patch(
      input: PatchWorkspaceSettingsInput,
    ): Promise<WorkspaceSettingsRecord> {
      const updatePatch: {
        updated_at: string;
        default_locale?: string;
        dev_projects_enabled?: number;
        timezone?: string;
      } = {
        updated_at: input.updatedAt,
      };
      if (input.defaultLocale !== undefined) {
        updatePatch.default_locale = input.defaultLocale;
      }
      if (input.devProjectsEnabled !== undefined) {
        updatePatch.dev_projects_enabled = input.devProjectsEnabled ? 1 : 0;
      }
      if (input.timezone !== undefined) {
        updatePatch.timezone = input.timezone;
      }

      const insertValues: {
        workspace_id: string;
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        workspace_id: input.workspaceId,
        default_locale: input.defaultLocale ?? DEFAULT_LOCALE,
        dev_projects_enabled: input.devProjectsEnabled ? 1 : 0,
        updated_at: input.updatedAt,
      };
      if (input.timezone !== undefined) {
        insertValues.timezone = input.timezone;
      }

      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_settings")
            .values(insertValues)
            .onConflict((oc) =>
              oc.column("workspace_id").doUpdateSet(updatePatch),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceSettingsRecord(row);
    },

    async findByWorkspaceId(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceSettingsRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_settings")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceSettingsRecord(row) : null;
    },
  };

  const users: UserRepository = {
    async findById(id: UserId): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByIdForUpdate(id: UserId): Promise<UserRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("users")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByIds(ids: readonly UserId[]): Promise<Map<UserId, UserRecord>> {
      const uniqueIds = Array.from(new Set(ids));
      const result = new Map<UserId, UserRecord>();
      if (uniqueIds.length === 0) {
        return result;
      }
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .selectAll()
            .where("id", "in", uniqueIds)
            .execute(),
        mapError,
        assertActive,
      );
      for (const row of rows) {
        const record = toUserRecord(row);
        result.set(record.id, record);
      }
      return result;
    },

    async findByEmail(email: string): Promise<UserRecord | null> {
      const normalized = normalizeEmail(email);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .selectAll()
            .where((eb) => eb(eb.fn<string>("lower", ["email"]), "=", normalized))
            .orderBy("id", "asc")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByAuthIdentity(
      authProvider: string,
      authSubject: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("auth_identities")
            .innerJoin("users", "users.id", "auth_identities.user_id")
            .select([
              "users.id",
              "users.email",
              "users.display_name",
              "users.disabled_at",
              "users.is_instance_admin",
              "users.tokens_valid_after",
              "users.created_at",
              "users.updated_at",
            ])
            .where("auth_identities.auth_provider", "=", authProvider)
            .where("auth_identities.auth_subject", "=", authSubject)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async create(input: CreateUserInput): Promise<UserRecord> {
      const email = normalizeEmail(input.email);
      const row = await runQuery(
        () =>
          executor
            .insertInto("users")
            .values({
              id: input.id,
              email,
              display_name: input.displayName,
              disabled_at: null,
              is_instance_admin: input.isInstanceAdmin ? 1 : 0,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserRecord(row);
    },

    async linkAuthIdentity(
      input: LinkAuthIdentityInput,
    ): Promise<AuthIdentityRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("auth_identities")
            .values({
              auth_provider: input.authProvider,
              auth_subject: input.authSubject,
              user_id: input.userId,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toAuthIdentityRecord(row);
    },

    async listAuthIdentitiesForUser(
      userId: UserId,
    ): Promise<AuthIdentityRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("auth_identities")
            .selectAll()
            .where("user_id", "=", userId)
            .orderBy("auth_provider", "asc")
            .orderBy("auth_subject", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAuthIdentityRecord);
    },

    async setDisabled(
      id: UserId,
      disabledAt: string | null,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({ disabled_at: disabledAt, updated_at: updatedAt })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async setTokensValidAfter(
      id: UserId,
      tokensValidAfter: string | null,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              tokens_valid_after: tokensValidAfter,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async setInstanceAdmin(
      id: UserId,
      isInstanceAdmin: boolean,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              is_instance_admin: isInstanceAdmin ? 1 : 0,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async countActiveInstanceAdmins(): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("is_instance_admin", "=", 1)
            .where("disabled_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },
  };

  const userUiPreferences: UserUiPreferencesRepository = {
    async findByUserId(
      userId: UserId,
    ): Promise<UserUiPreferencesRecord | null> {
      // Probe relation existence first. On PostgreSQL a failed statement aborts
      // the surrounding transaction, so a caught missing-relation error cannot
      // safely fall back to defaults.
      const tableProbe = await runQuery(
        async () => {
          if (driver === "postgres") {
            const res = await sql<{ present: string | null }>`
              SELECT to_regclass('user_ui_preferences')::text AS present
            `.execute(executor);
            return res.rows[0]?.present ?? null;
          }
          const res = await sql<{ name: string | null }>`
            SELECT name
            FROM sqlite_master
            WHERE type = 'table' AND name = 'user_ui_preferences'
          `.execute(executor);
          return res.rows[0]?.name ?? null;
        },
        mapError,
        assertActive,
      );
      if (!tableProbe) {
        return null;
      }
      try {
        const row = await runQuery(
          () =>
            executor
              .selectFrom("user_ui_preferences")
              .selectAll()
              .where("user_id", "=", userId)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        return row ? toUserUiPreferencesRecord(row) : null;
      } catch (error) {
        // Migration tests intentionally exercise pre-v19 schemas. A missing
        // relation means "no stored preferences" so GET /api/v1/me stays safe.
        if (isMissingRelationError(error, "user_ui_preferences")) {
          return null;
        }
        throw error;
      }
    },

    async upsert(
      input: UpsertUserUiPreferencesInput,
    ): Promise<UserUiPreferencesRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_ui_preferences")
            .values({
              user_id: input.userId,
              theme: input.theme,
              sidebar_width: input.sidebarWidth,
              sidebar_collapsed: input.sidebarCollapsed ? 1 : 0,
              locale: input.locale,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.column("user_id").doUpdateSet({
                theme: input.theme,
                sidebar_width: input.sidebarWidth,
                sidebar_collapsed: input.sidebarCollapsed ? 1 : 0,
                locale: input.locale,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserUiPreferencesRecord(row);
    },
  };

  const memberships: WorkspaceMembershipRepository = {
    async create(
      input: CreateMembershipInput,
    ): Promise<WorkspaceMembershipRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_memberships")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              role: input.role,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceMembershipRecord(row);
    },

    async findByWorkspaceAndUser(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<WorkspaceMembershipRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceMembershipRecord(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceMembershipRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toWorkspaceMembershipRecord);
    },

    async updateRole(
      workspaceId: WorkspaceId,
      userId: UserId,
      role: WorkspaceRole,
      updatedAt: string,
    ): Promise<WorkspaceMembershipRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_memberships")
            .set({ role, updated_at: updatedAt })
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceMembershipRecord(row) : null;
    },

    async countActiveAdmins(workspaceId: WorkspaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .innerJoin("users", "users.id", "workspace_memberships.user_id")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("workspace_memberships.workspace_id", "=", workspaceId)
            .where("workspace_memberships.role", "=", "admin")
            .where("users.disabled_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },

    async deleteByWorkspaceAndUser(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("workspace_memberships")
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async listSummariesForUser(
      userId: UserId,
    ): Promise<WorkspaceMembershipSummary[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .innerJoin(
              "workspaces",
              "workspaces.id",
              "workspace_memberships.workspace_id",
            )
            .select([
              "workspace_memberships.id as membership_id",
              "workspaces.id as workspace_id",
              "workspaces.slug as workspace_slug",
              "workspaces.name as workspace_name",
              "workspace_memberships.role as role",
            ])
            .where("workspace_memberships.user_id", "=", userId)
            .orderBy("workspaces.created_at", "asc")
            .orderBy("workspaces.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );

      return rows.map((row) => ({
        membershipId: row.membership_id as MembershipId,
        workspaceId: row.workspace_id as WorkspaceId,
        workspaceSlug: row.workspace_slug,
        workspaceName: row.workspace_name,
        role: row.role as WorkspaceRole,
      }));
    },
  };

  const projects: ProjectRepository = {
    async create(input: CreateProjectInput): Promise<ProjectRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("projects")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              kind: input.kind,
              visibility: input.visibility,
              name: input.name,
              description: input.description,
              archived_at: null,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectRecord(row);
    },

    async findById(id: ProjectId): Promise<ProjectRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async findByIdForUpdate(id: ProjectId): Promise<ProjectRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async lockForTaskWrite(id: ProjectId): Promise<boolean> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .select("id")
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (driver === "postgres") {
            query = query.forKeyShare();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async updateKind(
      id: ProjectId,
      kind: ProjectKind,
      updatedAt: string,
    ): Promise<ProjectRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("projects")
            .set({ kind, updated_at: updatedAt })
            .where("id", "=", id)
            .where("archived_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async listByWorkspace(workspaceId: WorkspaceId): Promise<ProjectRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("projects")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("archived_at", "is", null)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectRecord);
    },

    async upsertMembership(
      input: UpsertProjectMembershipInput,
    ): Promise<ProjectMembershipRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_memberships")
            .values({
              id: input.id,
              project_id: input.projectId,
              user_id: input.userId,
              role: input.role,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["project_id", "user_id"]).doUpdateSet({
                role: input.role,
                updated_at: input.createdAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectMembershipRecord(row);
    },

    async findMembership(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<ProjectMembershipRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_memberships")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectMembershipRecord(row) : null;
    },

    async listMemberships(
      projectId: ProjectId,
    ): Promise<ProjectMembershipRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_memberships")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectMembershipRecord);
    },

    async deleteMembershipsForUserInWorkspace(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<number> {
      const rows = await runQuery(
        () =>
          executor
            .deleteFrom("project_memberships")
            .where("user_id", "=", userId)
            .where("project_id", "in", (eb) =>
              eb
                .selectFrom("projects")
                .select("id")
                .where("workspace_id", "=", workspaceId),
            )
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async deleteMembership(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("project_memberships")
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const statuses: ProjectStatusRepository = {
    async create(input: CreateProjectStatusInput): Promise<ProjectStatusRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_statuses")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              category: input.category,
              position: input.position,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectStatusRecord(row);
    },

    async findById(id: StatusId): Promise<ProjectStatusRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_statuses")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectStatusRecord(row) : null;
    },

    async listByProject(projectId: ProjectId): Promise<ProjectStatusRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_statuses")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("position", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectStatusRecord);
    },

    async update(
      id: StatusId,
      input: UpdateProjectStatusInput,
    ): Promise<ProjectStatusRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) {
        patch.name = input.name;
      }
      if (input.position !== undefined) {
        patch.position = input.position;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("project_statuses")
            .set(patch)
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectStatusRecord(row) : null;
    },

    async deleteById(id: StatusId): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("project_statuses")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const projectViewTabs: ProjectViewTabRepository = {
    async listByProject(projectId: ProjectId): Promise<ProjectViewTabRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("position", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectViewTabRecord);
    },

    async findById(id: ProjectViewTabId): Promise<ProjectViewTabRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectViewTabRecord(row) : null;
    },

    async create(
      input: CreateProjectViewTabInput,
    ): Promise<ProjectViewTabRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_view_tabs")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              view_kind: input.viewKind,
              filter_json: JSON.stringify(input.filters),
              position: input.position,
              is_default: input.isDefault ? 1 : 0,
              version: 1,
              created_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectViewTabRecord(row);
    },

    async updateWithVersion(
      input: UpdateProjectViewTabInput,
    ): Promise<UpdateProjectViewTabResult> {
      const patch: Record<string, unknown> = {
        version: sql<number>`version + 1`,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) {
        patch.name = input.name;
      }
      if (input.viewKind !== undefined) {
        patch.view_kind = input.viewKind;
      }
      if (input.filters !== undefined) {
        patch.filter_json = JSON.stringify(input.filters);
      }
      if (input.isDefault !== undefined) {
        patch.is_default = input.isDefault ? 1 : 0;
      }
      const updated = await runQuery(
        () =>
          executor
            .updateTable("project_view_tabs")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toProjectViewTabRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async clearDefaultForProject(
      projectId: ProjectId,
      updatedAt: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("project_view_tabs")
            .set({
              is_default: 0,
              version: sql<number>`version + 1`,
              updated_at: updatedAt,
            })
            .where("project_id", "=", projectId)
            .where("is_default", "=", 1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows);
    },

    async reorderPositions(
      projectId: ProjectId,
      entries: ReadonlyArray<{ id: ProjectViewTabId; position: number }>,
      updatedAt: string,
    ): Promise<void> {
      for (const entry of entries) {
        await runQuery(
          () =>
            executor
              .updateTable("project_view_tabs")
              .set({ position: entry.position, updated_at: updatedAt })
              .where("id", "=", entry.id)
              .where("project_id", "=", projectId)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
      }
    },

    async deleteWithVersion(input: {
      id: ProjectViewTabId;
      expectedVersion?: number;
    }): Promise<DeleteProjectViewTabResult> {
      let qb = executor
        .deleteFrom("project_view_tabs")
        .where("id", "=", input.id);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const deleted = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (deleted) {
        return { ok: true, record: toProjectViewTabRecord(deleted) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },
  };

  const tasks: TaskRepository = {
    async create(input: CreateTaskInput): Promise<TaskRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("tasks")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              parent_task_id: input.parentTaskId,
              status_id: input.statusId,
              title: input.title,
              description: input.description,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.description),
              assignee_id: input.assigneeId,
              created_by: input.createdBy,
              ...(input.startOn !== undefined ? { start_on: input.startOn } : {}),
              due_on: input.dueOn,
              completed_at: null,
              position: input.position,
              ...(input.sortOrder !== undefined
                ? { sort_order: input.sortOrder }
                : {}),
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskRecord(row);
    },

    async findById(id: TaskPublicId, forUpdate = false): Promise<TaskRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .$if(driver === "postgres" && forUpdate, (q) => q.forUpdate())
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async findByIdIncludingDeleted(id: TaskPublicId): Promise<TaskRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async lockByIdsForUpdate(
      ids: readonly TaskPublicId[],
      options?: { includeDeleted?: boolean },
    ): Promise<TaskRecord[]> {
      // Sort ascending to acquire row locks in a canonical order and prevent deadlocks.
      const sortedUniqueIds = Array.from(new Set(ids)).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      if (sortedUniqueIds.length === 0) {
        return [];
      }

      const results: TaskRecord[] = [];
      for (let i = 0; i < sortedUniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = sortedUniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () => {
            let query = executor
              .selectFrom("tasks")
              .selectAll()
              .where("id", "in", chunk);
            if (!options?.includeDeleted) {
              query = query.where("deleted_at", "is", null);
            }
            query = query.orderBy("id", "asc");
            if (driver === "postgres") {
              query = query.forUpdate();
            }
            return query.execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toTaskRecord(row));
        }
      }
      return results;
    },

    async listByProject(projectId: ProjectId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listTopLevelByProject(projectId: ProjectId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("parent_task_id", "is", null)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listFilteredByProject(
      projectId: ProjectId,
      filter: ResolvedTaskFilter,
    ): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .leftJoin(
              "project_statuses",
              "project_statuses.id",
              "tasks.status_id",
            )
            .selectAll("tasks")
            .where(buildTaskFilterCondition(filter))
            .where(
              buildProjectTaskScopeCondition(
                projectId,
                filter.includeSubtasks,
                driver,
              ),
            )
            .orderBy("tasks.sort_order", "asc")
            .orderBy("tasks.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listSubtasks(parentTaskId: TaskPublicId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("parent_task_id", "=", parentTaskId)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listSubtasksByParentIds(
      parentTaskIds: readonly TaskPublicId[],
    ): Promise<TaskRecord[]> {
      const uniqueIds = Array.from(new Set(parentTaskIds));
      if (uniqueIds.length === 0) {
        return [];
      }

      // Keep each IN clause comfortably below SQLite's bind-parameter limit (999).
      const SUBTASK_PARENT_BATCH_SIZE = 200;
      const results: TaskRecord[] = [];
      let chunkCount = 0;

      for (let i = 0; i < uniqueIds.length; i += SUBTASK_PARENT_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + SUBTASK_PARENT_BATCH_SIZE);
        chunkCount += 1;
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .selectAll()
              .where("parent_task_id", "in", chunk)
              .where("deleted_at", "is", null)
              .orderBy("sort_order", "asc")
              .orderBy("id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toTaskRecord(row));
        }
      }

      if (chunkCount > 1) {
        results.sort((a, b) => {
          const ord = compareSortOrder(a.sortOrder, b.sortOrder);
          if (ord !== 0) {
            return ord;
          }
          if (a.id !== b.id) {
            return a.id < b.id ? -1 : 1;
          }
          return 0;
        });
      }

      return results;
    },

    async searchInWorkspace(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      query: string;
      limit: number;
      titleOnly?: boolean;
      orderByMatchRank?: boolean;
      before?: { updatedAt: string; id: TaskPublicId; matchRank?: number };
    }): Promise<TaskRecord[]> {
      const uniqueProjectIds = Array.from(new Set(input.allowedProjectIds));
      const limit = Number.isFinite(input.limit) ? Math.trunc(input.limit) : 0;
      if (uniqueProjectIds.length === 0 || limit <= 0) {
        return [];
      }

      const fetchPage = async (
        beforeCursor:
          | { updatedAt: string; id: TaskPublicId; matchRank?: number }
          | undefined,
        pageLimit: number,
        search: {
          normQuery: string;
          prefixPattern: string;
          likePattern: string;
          ftsMatch: string | null;
        } | null,
      ): Promise<TaskRecord[]> => {
        const byId = new Map<TaskPublicId, TaskRecord>();
        let chunkCount = 0;
        const rankByMatch = input.orderByMatchRank === true && search !== null;

        for (let i = 0; i < uniqueProjectIds.length; i += IN_CLAUSE_BATCH_SIZE) {
          const chunk = uniqueProjectIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
          const includeInheritedNulls = i === 0;
          chunkCount += 1;
          const rows = await runQuery(
            () => {
              let queryBuilder = executor
                .selectFrom("tasks")
                .selectAll()
                .where("workspace_id", "=", input.workspaceId)
                .where("deleted_at", "is", null)
                .where((eb) =>
                  includeInheritedNulls
                    ? eb.or([
                        eb("project_id", "in", chunk),
                        eb("project_id", "is", null),
                      ])
                    : eb("project_id", "in", chunk),
                );
              if (search !== null) {
                if (search.ftsMatch !== null) {
                  queryBuilder = queryBuilder.where(
                    sql<boolean>`tasks.rowid IN (SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ${search.ftsMatch})`,
                  );
                }
                const pattern = search.likePattern;
                queryBuilder = input.titleOnly
                  ? queryBuilder.where(
                      sql<boolean>`${sql.ref("search_title_norm")} LIKE ${pattern} ESCAPE '\\'`,
                    )
                  : queryBuilder.where((eb) =>
                      eb.or([
                        sql<boolean>`${sql.ref("search_title_norm")} LIKE ${pattern} ESCAPE '\\'`,
                        sql<boolean>`${sql.ref("search_body_norm")} LIKE ${pattern} ESCAPE '\\'`,
                      ]),
                    );
              }
              const rankExpr =
                rankByMatch && search !== null
                  ? sql<number>`CASE
                      WHEN ${sql.ref("search_title_norm")} = ${search.normQuery} THEN 0
                      WHEN ${sql.ref("search_title_norm")} LIKE ${search.prefixPattern} ESCAPE '\\' THEN 1
                      WHEN ${sql.ref("search_title_norm")} LIKE ${search.likePattern} ESCAPE '\\' THEN 2
                      ELSE 3
                    END`
                  : null;
              if (beforeCursor) {
                const { updatedAt, id, matchRank } = beforeCursor;
                if (rankExpr !== null && matchRank !== undefined) {
                  queryBuilder = queryBuilder.where((eb) =>
                    eb.or([
                      sql<boolean>`(${rankExpr}) > ${matchRank}`,
                      eb.and([
                        sql<boolean>`(${rankExpr}) = ${matchRank}`,
                        eb("updated_at", "<", updatedAt),
                      ]),
                      eb.and([
                        sql<boolean>`(${rankExpr}) = ${matchRank}`,
                        eb("updated_at", "=", updatedAt),
                        eb("id", "<", id),
                      ]),
                    ]),
                  );
                } else {
                  queryBuilder = queryBuilder.where((eb) =>
                    eb.or([
                      eb("updated_at", "<", updatedAt),
                      eb.and([
                        eb("updated_at", "=", updatedAt),
                        eb("id", "<", id),
                      ]),
                    ]),
                  );
                }
              }
              if (rankExpr !== null) {
                queryBuilder = queryBuilder.orderBy(rankExpr, "asc");
              }
              return queryBuilder
                .orderBy("updated_at", "desc")
                .orderBy("id", "desc")
                .limit(pageLimit)
                .execute();
            },
            mapError,
            assertActive,
          );
          for (const row of rows) {
            const rec = toTaskRecord(row);
            if (!byId.has(rec.id)) {
              byId.set(rec.id, rec);
            }
          }
        }

        const results = Array.from(byId.values());
        if (chunkCount > 1) {
          results.sort((a, b) => {
            if (rankByMatch && search !== null) {
              const rankDiff =
                computeTextMatchRank(normalizeSearchText(a.title), search.normQuery) -
                computeTextMatchRank(normalizeSearchText(b.title), search.normQuery);
              if (rankDiff !== 0) return rankDiff;
            }
            if (a.updatedAt !== b.updatedAt) {
              return a.updatedAt > b.updatedAt ? -1 : 1;
            }
            if (a.id !== b.id) {
              return a.id > b.id ? -1 : 1;
            }
            return 0;
          });
        }
        return results.slice(0, pageLimit);
      };

      const trimmedQuery = input.query.trim();
      if (trimmedQuery.length === 0) {
        return fetchPage(input.before, limit, null);
      }
      const normQuery = normalizeSearchText(trimmedQuery);
      const prefixPattern = escapeSqlPrefixPattern(normQuery);
      const likePattern = escapeSqlLikePattern(normQuery);
      const useFts =
        driver === "sqlite" && Array.from(normQuery).length >= 3;
      const ftsMatch = useFts
        ? buildSqliteFtsMatch(normQuery, input.titleOnly === true)
        : null;
      return fetchPage(input.before, limit, {
        normQuery,
        prefixPattern,
        likePattern,
        ftsMatch,
      });
    },

    async update(
      id: TaskPublicId,
      input: UpdateTaskInput,
    ): Promise<TaskRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.title !== undefined) {
        patch.title = input.title;
        patch.search_title_norm = normalizeSearchText(input.title);
      }
      if (input.description !== undefined) {
        patch.description = input.description;
        patch.search_body_norm = normalizeSearchText(input.description);
      }
      if (input.projectId !== undefined) {
        patch.project_id = input.projectId;
      }
      if (input.parentTaskId !== undefined) {
        patch.parent_task_id = input.parentTaskId;
      }
      if (input.statusId !== undefined) {
        patch.status_id = input.statusId;
      }
      if (input.assigneeId !== undefined) {
        patch.assignee_id = input.assigneeId;
      }
      if (input.startOn !== undefined) {
        patch.start_on = input.startOn;
      }
      if (input.dueOn !== undefined) {
        patch.due_on = input.dueOn;
      }
      if (input.bumpSubjectContentVersion === true) {
        patch.subject_content_version = sql<number>`subject_content_version + 1`;
      } else {
        const subjectDiffConditions = [];
        if (input.statusId !== undefined) {
          subjectDiffConditions.push(
            input.statusId === null
              ? sql<boolean>`status_id IS NOT NULL`
              : sql<boolean>`(status_id IS NULL OR status_id <> ${input.statusId})`,
          );
        }
        if (input.assigneeId !== undefined) {
          subjectDiffConditions.push(
            input.assigneeId === null
              ? sql<boolean>`assignee_id IS NOT NULL`
              : sql<boolean>`(assignee_id IS NULL OR assignee_id <> ${input.assigneeId})`,
          );
        }
        if (input.dueOn !== undefined) {
          subjectDiffConditions.push(
            input.dueOn === null
              ? sql<boolean>`due_on IS NOT NULL`
              : sql<boolean>`(due_on IS NULL OR due_on <> ${input.dueOn})`,
          );
        }
        if (subjectDiffConditions.length > 0) {
          const combined = sql.join(subjectDiffConditions, sql` OR `);
          patch.subject_content_version = sql<number>`CASE WHEN (${combined}) THEN subject_content_version + 1 ELSE subject_content_version END`;
        }
      }
      if (input.completedAt !== undefined) {
        patch.completed_at = input.completedAt;
      }
      if (input.sortOrder !== undefined) {
        patch.sort_order = input.sortOrder;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({ ...patch, version: sql<number>`version + 1` })
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async updateSortOrder(
      id: TaskPublicId,
      sortOrder: string,
      updatedAt: string,
    ): Promise<TaskRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({ sort_order: sortOrder, updated_at: updatedAt })
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async bulkUpdateSortOrders(
      entries: ReadonlyArray<{ id: TaskPublicId; sortOrder: string }>,
      updatedAt: string,
    ): Promise<void> {
      for (const entry of entries) {
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({ sort_order: entry.sortOrder, updated_at: updatedAt })
              .where("id", "=", entry.id)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async clearParentTaskIds(
      taskIds: readonly TaskPublicId[],
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                parent_task_id: null,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async updateStatusForTaskIds(
      taskIds: readonly TaskPublicId[],
      statusId: StatusId | null,
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                status_id: statusId,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async replaceStatusInProject(
      _projectId: ProjectId,
      fromStatusId: StatusId,
      toStatusId: StatusId | null,
      updatedAt: string,
    ): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              status_id: toStatusId,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("status_id", "=", fromStatusId)
            .where("deleted_at", "is", null)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async softDeleteSubtree(
      ids: readonly TaskPublicId[],
      deletedAt: string,
      deletedBatchId: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                deleted_at: deletedAt,
                deleted_batch_id: deletedBatchId,
                updated_at: deletedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      return total;
    },

    async listDeletedByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("deleted_at", "is not", null)
            .orderBy("deleted_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async restoreByIds(
      ids: readonly TaskPublicId[],
      restoredAt: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        // Restore computes normalized columns from the authoritative title /
        // description so rows written by pre-v20 servers become searchable
        // immediately after Trash restore.
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .select(["id", "title", "description"])
              .where("id", "in", chunk)
              .where("deleted_at", "is not", null)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const restored = await runQuery(
            () =>
              executor
                .updateTable("tasks")
                .set({
                  deleted_at: null,
                  deleted_batch_id: null,
                  updated_at: restoredAt,
                  version: sql<number>`version + 1`,
                  search_title_norm: normalizeSearchText(row.title),
                  search_body_norm: normalizeSearchText(row.description),
                })
                .where("id", "=", row.id)
                .returning("id")
                .executeTakeFirst(),
            mapError,
            assertActive,
          );
          if (restored) {
            total += 1;
          }
        }
      }
      return total;
    },

    async listSubtreeIdsIncludingDeleted(
      rootTaskId: TaskPublicId,
    ): Promise<TaskPublicId[]> {
      const visited = new Set<TaskPublicId>([rootTaskId]);
      let frontier: TaskPublicId[] = [rootTaskId];
      while (frontier.length > 0) {
        const next: TaskPublicId[] = [];
        for (let i = 0; i < frontier.length; i += IN_CLAUSE_BATCH_SIZE) {
          const chunk = frontier.slice(i, i + IN_CLAUSE_BATCH_SIZE);
          const rows = await runQuery(
            () =>
              executor
                .selectFrom("tasks")
                .select("id")
                .where("parent_task_id", "in", chunk)
                .execute(),
            mapError,
            assertActive,
          );
          for (const row of rows) {
            const childId = row.id as TaskPublicId;
            if (!visited.has(childId)) {
              visited.add(childId);
              next.push(childId);
            }
          }
        }
        frontier = next;
      }
      return Array.from(visited);
    },

    async purgeByIds(ids: readonly TaskPublicId[]): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .deleteFrom("tasks")
              .where("id", "in", chunk)
              .where("deleted_at", "is not", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      return total;
    },

    async deleteById(id: TaskPublicId): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("tasks")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const issueKeys: IssueKeyRepository = {
    async createNamespace(
      input: CreateIssueKeyNamespaceInput,
    ): Promise<IssueKeyNamespaceRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("issue_key_namespaces")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              current_prefix: input.currentPrefix,
              branch_prefix: input.branchPrefix,
              start_status_id: input.startStatusId,
              enabled_by: input.enabledBy,
              enabled_at: input.enabledAt,
              updated_at: input.enabledAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toIssueKeyNamespaceRecord(row);
    },

    async findNamespaceByProjectId(
      projectId: ProjectId,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_namespaces")
            .selectAll()
            .where("project_id", "=", projectId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async findNamespaceByProjectIdForUpdate(
      projectId: ProjectId,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("issue_key_namespaces")
            .selectAll()
            .where("project_id", "=", projectId);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async findNamespacesByProjectIds(
      projectIds: readonly ProjectId[],
    ): Promise<IssueKeyNamespaceRecord[]> {
      const uniqueIds = Array.from(new Set(projectIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: IssueKeyNamespaceRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_namespaces")
              .selectAll()
              .where("project_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toIssueKeyNamespaceRecord(row));
        }
      }
      return results;
    },

    async updateNamespace(
      id: NamespaceId,
      input: UpdateIssueKeyNamespaceInput,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.currentPrefix !== undefined) {
        patch.current_prefix = input.currentPrefix;
      }
      if (input.startStatusId !== undefined) {
        patch.start_status_id = input.startStatusId;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("issue_key_namespaces")
            .set(patch)
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async listPrefixesByNamespace(
      namespaceId: NamespaceId,
    ): Promise<IssueKeyPrefixRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .selectAll()
            .where("namespace_id", "=", namespaceId)
            .orderBy("created_at", "asc")
            .orderBy("prefix", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toIssueKeyPrefixRecord);
    },

    async listPrefixesByNamespaceIds(
      namespaceIds: readonly NamespaceId[],
    ): Promise<IssueKeyPrefixRecord[]> {
      const uniqueIds = Array.from(new Set(namespaceIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: IssueKeyPrefixRecord[] = [];
      let chunkCount = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        chunkCount += 1;
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_prefixes")
              .selectAll()
              .where("namespace_id", "in", chunk)
              .orderBy("created_at", "asc")
              .orderBy("prefix", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toIssueKeyPrefixRecord(row));
        }
      }
      if (chunkCount > 1) {
        results.sort((a, b) => {
          if (a.createdAt !== b.createdAt) {
            return a.createdAt < b.createdAt ? -1 : 1;
          }
          if (a.prefix !== b.prefix) {
            return a.prefix < b.prefix ? -1 : 1;
          }
          return 0;
        });
      }
      return results;
    },

    async findPrefixOwner(
      workspaceId: WorkspaceId,
      prefix: string,
    ): Promise<IssueKeyPrefixRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("prefix", "=", prefix)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyPrefixRecord(row) : null;
    },

    async findProjectIdByWorkspacePrefix(
      workspaceId: WorkspaceId,
      prefix: string,
    ): Promise<ProjectId | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .innerJoin(
              "issue_key_namespaces",
              "issue_key_namespaces.id",
              "issue_key_prefixes.namespace_id",
            )
            .innerJoin(
              "projects",
              "projects.id",
              "issue_key_namespaces.project_id",
            )
            .select("issue_key_namespaces.project_id")
            .where("issue_key_prefixes.workspace_id", "=", workspaceId)
            .where("issue_key_prefixes.prefix", "=", prefix)
            .where("projects.archived_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.project_id ? (row.project_id as ProjectId) : null;
    },

    async findProjectIdsByWorkspacesAndPrefix(
      workspaceIds: readonly WorkspaceId[],
      prefix: string,
    ): Promise<Array<{ workspaceId: WorkspaceId; projectId: ProjectId }>> {
      const uniqueWorkspaceIds = Array.from(new Set(workspaceIds));
      if (uniqueWorkspaceIds.length === 0) {
        return [];
      }
      const results: Array<{ workspaceId: WorkspaceId; projectId: ProjectId }> =
        [];
      for (let i = 0; i < uniqueWorkspaceIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueWorkspaceIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_prefixes")
              .innerJoin(
                "issue_key_namespaces",
                "issue_key_namespaces.id",
                "issue_key_prefixes.namespace_id",
              )
              .innerJoin(
                "projects",
                "projects.id",
                "issue_key_namespaces.project_id",
              )
              .select([
                "issue_key_prefixes.workspace_id",
                "issue_key_namespaces.project_id",
              ])
              .where("issue_key_prefixes.workspace_id", "in", chunk)
              .where("issue_key_prefixes.prefix", "=", prefix)
              .where("projects.archived_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          if (row.project_id) {
            results.push({
              workspaceId: row.workspace_id as WorkspaceId,
              projectId: row.project_id as ProjectId,
            });
          }
        }
      }
      return results;
    },

    async findTaskIdByWorkspaceKey(
      workspaceId: WorkspaceId,
      prefix: string,
      issueNumber: number,
    ): Promise<TaskPublicId | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .innerJoin(
              "task_issue_keys",
              "task_issue_keys.namespace_id",
              "issue_key_prefixes.namespace_id",
            )
            .select("task_issue_keys.task_id")
            .where("issue_key_prefixes.workspace_id", "=", workspaceId)
            .where("issue_key_prefixes.prefix", "=", prefix)
            .where("task_issue_keys.issue_number", "=", issueNumber)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? (row.task_id as TaskPublicId) : null;
    },

    async findTaskIdsByWorkspacesAndKey(
      workspaceIds: readonly WorkspaceId[],
      prefix: string,
      issueNumber: number,
    ): Promise<Array<{ workspaceId: WorkspaceId; taskId: TaskPublicId }>> {
      const uniqueWorkspaceIds = Array.from(new Set(workspaceIds));
      if (uniqueWorkspaceIds.length === 0) {
        return [];
      }
      const results: Array<{ workspaceId: WorkspaceId; taskId: TaskPublicId }> = [];
      for (let i = 0; i < uniqueWorkspaceIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueWorkspaceIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_prefixes")
              .innerJoin(
                "task_issue_keys",
                "task_issue_keys.namespace_id",
                "issue_key_prefixes.namespace_id",
              )
              .select([
                "issue_key_prefixes.workspace_id",
                "task_issue_keys.task_id",
              ])
              .where("issue_key_prefixes.workspace_id", "in", chunk)
              .where("issue_key_prefixes.prefix", "=", prefix)
              .where("task_issue_keys.issue_number", "=", issueNumber)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push({
            workspaceId: row.workspace_id as WorkspaceId,
            taskId: row.task_id as TaskPublicId,
          });
        }
      }
      return results;
    },

    async reservePrefix(
      input: IssueKeyPrefixRecord,
    ): Promise<IssueKeyPrefixRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("issue_key_prefixes")
            .values({
              workspace_id: input.workspaceId,
              prefix: input.prefix,
              namespace_id: input.namespaceId,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "prefix"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyPrefixRecord(row) : null;
    },

    async initCounter(
      namespaceId: NamespaceId,
      nextNumber: number,
    ): Promise<void> {
      await runQuery(
        () =>
          executor
            .insertInto("issue_key_counters")
            .values({
              namespace_id: namespaceId,
              next_number: nextNumber,
            })
            .execute(),
        mapError,
        assertActive,
      );
    },

    async allocateNextNumber(namespaceId: NamespaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("issue_key_counters")
            .set((eb) => ({
              next_number: eb("next_number", "+", 1),
            }))
            .where("namespace_id", "=", namespaceId)
            .returning("next_number")
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return Number(row.next_number) - 1;
    },

    async createTaskKeys(
      entries: readonly CreateTaskIssueKeyInput[],
    ): Promise<void> {
      if (entries.length === 0) {
        return;
      }
      const INSERT_BATCH_SIZE = 150;
      for (let i = 0; i < entries.length; i += INSERT_BATCH_SIZE) {
        const chunk = entries.slice(i, i + INSERT_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .insertInto("task_issue_keys")
              .values(
                chunk.map((entry) => ({
                  task_id: entry.taskId,
                  namespace_id: entry.namespaceId,
                  issue_number: entry.issueNumber,
                  created_at: entry.createdAt,
                })),
              )
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async findByTaskId(
      taskId: TaskPublicId,
    ): Promise<TaskIssueKeyView | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_issue_keys")
            .innerJoin(
              "issue_key_namespaces",
              "issue_key_namespaces.id",
              "task_issue_keys.namespace_id",
            )
            .select([
              "task_issue_keys.task_id",
              "task_issue_keys.namespace_id",
              "task_issue_keys.issue_number",
              "issue_key_namespaces.current_prefix",
              "issue_key_namespaces.branch_prefix",
              "task_issue_keys.created_at",
            ])
            .where("task_issue_keys.task_id", "=", taskId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row
        ? {
            taskId: row.task_id as TaskPublicId,
            namespaceId: row.namespace_id as NamespaceId,
            issueNumber: Number(row.issue_number),
            currentPrefix: row.current_prefix,
            branchPrefix: row.branch_prefix,
            createdAt: row.created_at,
          }
        : null;
    },

    async findByTaskIds(
      taskIds: readonly TaskPublicId[],
    ): Promise<Map<TaskPublicId, TaskIssueKeyView>> {
      const result = new Map<TaskPublicId, TaskIssueKeyView>();
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return result;
      }
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("task_issue_keys")
              .innerJoin(
                "issue_key_namespaces",
                "issue_key_namespaces.id",
                "task_issue_keys.namespace_id",
              )
              .select([
                "task_issue_keys.task_id",
                "task_issue_keys.namespace_id",
                "task_issue_keys.issue_number",
                "issue_key_namespaces.current_prefix",
                "issue_key_namespaces.branch_prefix",
                "task_issue_keys.created_at",
              ])
              .where("task_issue_keys.task_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const taskId = row.task_id as TaskPublicId;
          result.set(taskId, {
            taskId,
            namespaceId: row.namespace_id as NamespaceId,
            issueNumber: Number(row.issue_number),
            currentPrefix: row.current_prefix,
            branchPrefix: row.branch_prefix,
            createdAt: row.created_at,
          });
        }
      }
      return result;
    },
  };

  const outbox: OutboxRepository = {
    async append(input: AppendOutboxEventInput): Promise<OutboxEventRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("outbox_events")
            .values({
              id: input.id,
              event_id: input.eventId,
              schema_version: input.schemaVersion,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              event_type: input.eventType,
              action: input.action,
              outcome: input.outcome,
              actor_user_id: input.actorUserId,
              actor_type: input.actorType,
              channel: input.channel,
              target_type: input.targetType,
              target_id: input.targetId,
              reason_code: input.reasonCode,
              payload_json: JSON.stringify(input.payload),
              occurred_at: input.occurredAt,
              delivery_status: "pending",
              attempts: 0,
              lease_owner: null,
              lease_expires_at: null,
              next_attempt_at: input.occurredAt,
              delivered_at: null,
              last_error: null,
              created_at: input.occurredAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toOutboxEventRecord(row);
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("outbox_events")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("occurred_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },

    async listAll(): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("outbox_events")
            .selectAll()
            .orderBy("occurred_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },

    async claimNext(input: ClaimOutboxInput): Promise<OutboxEventRecord[]> {
      const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 1)));
      const nowIso = input.nowIso;
      const candidates = await runQuery(
        () => {
          let query = executor
            .selectFrom("outbox_events")
            .selectAll()
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("delivery_status", "=", "pending"),
                  eb("next_attempt_at", "<=", nowIso),
                ]),
                eb.and([
                  eb("delivery_status", "=", "leased"),
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", nowIso),
                ]),
              ]),
            )
            .orderBy("next_attempt_at", "asc")
            .orderBy("id", "asc")
            .limit(limit);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      if (candidates.length === 0) {
        return [];
      }

      const ids = candidates.map((row) => row.id);
      const updated = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "leased",
              lease_owner: input.leaseOwner,
              lease_expires_at: input.leaseExpiresAt,
              attempts: sql<number>`attempts + 1`,
            })
            .where("id", "in", ids)
            .returningAll()
            .execute(),
        mapError,
        assertActive,
      );
      const order = new Map(ids.map((id, index) => [id, index]));
      return updated
        .map(toOutboxEventRecord)
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    },

    async renewLease(input: RenewOutboxLeaseInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              lease_expires_at: input.leaseExpiresAt,
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async markDelivered(input: MarkOutboxDeliveredInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "delivered",
              delivered_at: input.deliveredAt,
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async markRetry(input: MarkOutboxRetryInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: input.terminal ? "failed" : "pending",
              lease_owner: null,
              lease_expires_at: null,
              next_attempt_at: input.nextAttemptAt,
              last_error: input.error,
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async getQueueStats(nowIso: string): Promise<OutboxQueueStats> {
      const res = await runQuery(
        () =>
          sql<{
            pending: number | string;
            leased: number | string;
            expired_leases: number | string;
            failed: number | string;
            delivered: number | string;
          }>`
            SELECT
              COALESCE(SUM(CASE WHEN delivery_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN delivery_status = 'leased' THEN 1 ELSE 0 END), 0) AS leased,
              COALESCE(SUM(CASE WHEN delivery_status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso} THEN 1 ELSE 0 END), 0) AS expired_leases,
              COALESCE(SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN delivery_status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered
            FROM outbox_events
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0];
      return {
        pending: Number(row?.pending ?? 0),
        leased: Number(row?.leased ?? 0),
        expiredLeases: Number(row?.expired_leases ?? 0),
        failed: Number(row?.failed ?? 0),
        delivered: Number(row?.delivered ?? 0),
      };
    },

    async purgeDeliveredBefore(
      beforeIso: string,
      limit?: number,
    ): Promise<number> {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      const limitClause =
        bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const res = await runQuery(
        () =>
          sql<{ id: string }>`
            DELETE FROM outbox_events
            WHERE id IN (
              SELECT id
              FROM outbox_events
              WHERE delivery_status = 'delivered'
                AND delivered_at IS NOT NULL
                AND delivered_at < ${beforeIso}
              ORDER BY delivered_at ASC, id ASC
              ${limitClause}
            )
            RETURNING id
          `.execute(executor),
        mapError,
        assertActive,
      );
      return res.rows.length;
    },
  };

  // Keep well below SQLite's historical 999 bound-variable limit even though
  // each (event, rule) pair contributes two placeholders.
  const RETENTION_PAIR_CHUNK_SIZE = 200;
  function chunkPairs<T>(rows: readonly T[]): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < rows.length; index += RETENTION_PAIR_CHUNK_SIZE) {
      chunks.push(rows.slice(index, index + RETENTION_PAIR_CHUNK_SIZE));
    }
    return chunks;
  }

  const automation: TransactionRepositories["automation"] = {
    async rules(project) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("automation_rules")
            .selectAll()
            .where("project_id", "=", project)
            .orderBy("rule_id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({
        workspaceId: r.workspace_id as WorkspaceId,
        project,
        rule: r.rule_id,
        revision: r.revision,
        delegation: r.delegation_revision,
        actor: r.actor_user_id as UserId,
        enabled: !!r.enabled,
        definition: JSON.parse(r.definition_json),
        draflowWorkflowId: r.draflow_workflow_id,
        draflowRevision: r.draflow_revision,
        draflowReviewDigest: r.draflow_review_digest,
        httpGrantCheckedAt: r.http_grant_checked_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    },
    async save(rule, expected) {
      const nowIso = rule.updatedAt ?? new Date().toISOString();
      const baseValues = {
        revision: rule.revision,
        delegation_revision: rule.delegation,
        actor_user_id: rule.actor,
        enabled: Number(rule.enabled),
        definition_json: JSON.stringify(rule.definition),
        draflow_workflow_id: rule.draflowWorkflowId ?? null,
        draflow_revision: rule.draflowRevision ?? null,
        draflow_review_digest: rule.draflowReviewDigest ?? null,
        http_grant_checked_at: rule.httpGrantCheckedAt ?? null,
        updated_at: nowIso,
      };
      if (!expected) {
        let workspaceId = rule.workspaceId;
        if (!workspaceId) {
          const projectRow = await runQuery(
            () =>
              executor
                .selectFrom("projects")
                .select("workspace_id")
                .where("id", "=", rule.project)
                .executeTakeFirst(),
            mapError,
            assertActive,
          );
          if (!projectRow) {
            return false;
          }
          workspaceId = projectRow.workspace_id as WorkspaceId;
        }
        const row = await runQuery(
          () =>
            executor
              .insertInto("automation_rules")
              .values({
                ...baseValues,
                workspace_id: workspaceId,
                project_id: rule.project,
                rule_id: rule.rule,
                created_at: rule.createdAt ?? nowIso,
              })
              .onConflict((c) => c.columns(["project_id", "rule_id"]).doNothing())
              .returning("rule_id")
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        return !!row;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_rules")
            .set(baseValues)
            .where("project_id", "=", rule.project)
            .where("rule_id", "=", rule.rule)
            .where("revision", "=", expected)
            .returning("rule_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async enqueue(d, reason, createdAt = new Date().toISOString()) {
      const values = {
        workspace_id: d.organization,
        project_id: d.project,
        rule_id: d.rule,
        event_id: d.event,
        envelope_json: JSON.stringify(d),
        reason,
        run_id: null,
        lease_token: null,
        lease_expires_at: null,
        created_at: createdAt,
      };
      await runQuery(
        () =>
          executor
            .insertInto("automation_deliveries")
            .values(values)
            .execute(),
        mapError,
        assertActive,
      );
    },
    async claim(workspace, token, now, expires) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .selectAll()
            .where("workspace_id", "=", workspace)
            .where("run_id", "is", null)
            .where("reason", "is", null)
            .where((eb) =>
              eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now)]),
            )
            .orderBy("event_id")
            .orderBy("rule_id")
            .limit(1)
            .$if(driver === "postgres", (q) => q.forUpdate().skipLocked())
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ lease_token: token, lease_expires_at: expires })
            .where("event_id", "=", row.event_id)
            .where("rule_id", "=", row.rule_id)
            .execute(),
        mapError,
        assertActive,
      );
      return JSON.parse(row.envelope_json);
    },
    async confirm(d, token, run, now) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ run_id: run, lease_token: null, lease_expires_at: null })
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("lease_token", "=", token)
            .where("lease_expires_at", ">", now)
            .returning("run_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async routed(project, task, rule) {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("automation_deliveries as d")
            .leftJoin("automation_receipts as a", (j) =>
              j.onRef("a.event_id", "=", "d.event_id").onRef("a.rule_id", "=", "d.rule_id"),
            )
            .select(["d.envelope_json", "d.reason", "d.run_id"])
            .where("d.project_id", "=", project)
            .where("a.run_id", "is", null);
          if (rule) query = query.where("d.rule_id", "=", rule);
          if (task)
            query = query.where(
              driver === "postgres"
                ? sql<string>`d.envelope_json::jsonb #>> '{proposal,task}'`
                : sql<string>`json_extract(d.envelope_json,'$.proposal.task')`,
              "=",
              task,
            );
          return query
            .leftJoin("outbox_events as e", "e.event_id", "d.event_id")
            .select("e.occurred_at as at")
            .orderBy("d.event_id", "desc")
            .limit(100)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map((r) => {
        const delivery = JSON.parse(r.envelope_json) as Record<string, unknown>;
        return {
          delivery: delivery as never,
          run: r.run_id,
          reason: r.reason,
          at:
            r.at ??
            (typeof delivery.at === "string" ? delivery.at : ""),
        };
      });
    },
    async members(workspace) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships as m")
            .innerJoin("users as u", "u.id", "m.user_id")
            .select(["u.id", "u.display_name as name"])
            .where("m.workspace_id", "=", workspace)
            .orderBy("u.display_name")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({ ...r, id: r.id as UserId }));
    },
    async events(project, task, rule, sampleType) {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("outbox_events")
            .selectAll()
            .where("project_id", "=", project)
            .where("event_type", "in", [
              "task.created",
              "task.updated",
              "task.started",
              "task.manual",
              "automation.applied",
              "automation.denied",
              "automation.skipped",
              "automation.http.succeeded",
              "automation.http.failed",
              "automation.keep",
              "automation.undo",
              "automation.prepared",
              "automation.review",
              "automation.rule.publish",
              "automation.rule.publish.denied",
              "automation.rule.stop",
            ]);
          if (sampleType) {
            query =
              sampleType === "task.updated"
                ? query.where("event_type", "in", ["task.updated", "task.started"])
                : query.where("event_type", "=", sampleType);
            query = query.where("target_type", "=", "task").where("outcome", "=", "succeeded");
          }
          if (task) query = query.where("target_id", "=", task);
          if (rule)
            query = query.where((eb) =>
              eb.or([
                eb("target_id", "=", rule),
                eb(
                  driver === "postgres"
                    ? sql<string>`payload_json::jsonb ->> 'rule'`
                    : sql<string>`json_extract(payload_json,'$.rule')`,
                  "=",
                  rule,
                ),
              ]),
            );
          return query
            .orderBy("occurred_at", "desc")
            .orderBy("id", "desc")
            .limit(sampleType ? 1 : 100)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },
    async lockOperation(workspace, run) {
      // SQLite already owns the immediate transaction. PG also serializes requests that reuse
      // one operation key with different target tasks, which would otherwise lock different rows.
      if (driver === "postgres") {
        await runQuery(
          () =>
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([workspace, run])},0))`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      } else {
        assertActive?.();
      }
    },
    async operationRun(event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select("run_id")
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.run_id ?? null;
    },
    async confirmed(workspace, event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("run_id")
            .where("workspace_id", "=", workspace)
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.run_id ?? null;
    },
    async receipt(workspace, run) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select(["result_json", "decision"])
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? { ...JSON.parse(row.result_json), decision: row.decision } : null;
    },
    async record(effect, createdAt = new Date().toISOString()) {
      const values = {
        workspace_id: effect.workspace,
        run_id: effect.run,
        event_id: effect.event,
        rule_id: effect.rule,
        result_json: JSON.stringify(effect),
        decision: null,
        created_at: createdAt,
      };
      await runQuery(
        () =>
          executor
            .insertInto("automation_receipts")
            .values(values)
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
    },
    async updateEffects(workspace, run, effects) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select(["result_json"])
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return;
      const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
      parsed.effects = effects;
      await runQuery(
        () =>
          executor
            .updateTable("automation_receipts")
            .set({ result_json: JSON.stringify(parsed) })
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },
    async decide(workspace, run, decision) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_receipts")
            .set({ decision })
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .where("decision", "is", null)
            .returning("run_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async firstCheck(d, run, status) {
      return !!(await runQuery(
        () =>
          executor
            .insertInto("automation_checks")
            .values({ event_id: d.event, rule_id: d.rule, run_id: run, status })
            .onConflict((c) =>
              c.columns(["event_id", "rule_id", "run_id", "status"]).doNothing(),
            )
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      ));
    },
    async intent(workspace, event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("envelope_json")
            .where("workspace_id", "=", workspace)
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .where("reason", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? JSON.parse(row.envelope_json) : null;
    },
    async lookup(workspace, run) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("envelope_json")
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? JSON.parse(row.envelope_json) : null;
    },
    async claimAny(token, now, expires) {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("automation_deliveries")
            .selectAll()
            .where("run_id", "is", null)
            .where("reason", "is", null)
            .where((eb) =>
              eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now)]),
            )
            // Prefer untouched deliveries (lease_expires_at IS NULL) and earlier retry
            // deadlines so a deferred failing delivery cannot starve newer work.
            .orderBy(sql`COALESCE(lease_expires_at, '')`, "asc")
            .orderBy("event_id")
            .orderBy("rule_id")
            .limit(1);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!row) return null;
      await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ lease_token: token, lease_expires_at: expires })
            .where("event_id", "=", row.event_id)
            .where("rule_id", "=", row.rule_id)
            .where((eb) =>
              eb.or([eb("lease_token", "is", null), eb("lease_expires_at", "<=", now)]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      return JSON.parse(row.envelope_json);
    },
    async releaseLease(d, token, nextAttemptAt = null) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ lease_token: null, lease_expires_at: nextAttemptAt })
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("run_id", "is", null)
            .where("lease_token", "=", token)
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
    async failLease(d, token, reason) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ lease_token: null, lease_expires_at: null, reason })
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("run_id", "is", null)
            .where("lease_token", "=", token)
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
    async getDeliveryStats(nowIso): Promise<AutomationDeliveryStats> {
      const res = await runQuery(
        () =>
          sql<{
            pending: number | string;
            leased: number | string;
            expired_leases: number | string;
            confirmed: number | string;
            failed: number | string;
          }>`
            SELECT
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NULL THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NOT NULL THEN 1 ELSE 0 END), 0) AS leased,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso} THEN 1 ELSE 0 END), 0) AS expired_leases,
              COALESCE(SUM(CASE WHEN run_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS confirmed,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NOT NULL AND reason LIKE 'dispatch_failed:%' THEN 1 ELSE 0 END), 0) AS failed
            FROM automation_deliveries
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0];
      return {
        pending: Number(row?.pending ?? 0),
        leased: Number(row?.leased ?? 0),
        expiredLeases: Number(row?.expired_leases ?? 0),
        confirmed: Number(row?.confirmed ?? 0),
        failed: Number(row?.failed ?? 0),
      };
    },
    async purgeUnconfirmedBefore(beforeIso, limit, nowIso) {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      const effectiveNow = nowIso ?? new Date().toISOString();
      const limitClause = bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const lockClause =
        driver === "postgres" ? sql`FOR UPDATE OF d SKIP LOCKED` : sql``;
      const candidateRes = await runQuery(
        () =>
          sql<{ event_id: string; rule_id: string }>`
            SELECT d.event_id, d.rule_id
            FROM automation_deliveries d
            WHERE d.run_id IS NULL
              AND d.created_at < ${beforeIso}
              AND (d.lease_token IS NULL OR d.lease_expires_at IS NULL OR d.lease_expires_at <= ${effectiveNow})
              AND NOT EXISTS (
                SELECT 1
                FROM automation_receipts r
                WHERE r.event_id = d.event_id AND r.rule_id = d.rule_id
              )
            ORDER BY d.created_at ASC, d.event_id ASC, d.rule_id ASC
            ${limitClause}
            ${lockClause}
          `.execute(executor),
        mapError,
        assertActive,
      );
      if (candidateRes.rows.length === 0) {
        return 0;
      }
      let deletedCount = 0;
      for (const chunk of chunkPairs(candidateRes.rows)) {
        const pairs = sql.join(
          chunk.map((row) => sql`(${row.event_id}, ${row.rule_id})`),
          sql`, `,
        );
        await runQuery(
          () =>
            sql`
              DELETE FROM automation_checks
              WHERE (event_id, rule_id) IN (${pairs})
            `.execute(executor),
          mapError,
          assertActive,
        );
        const deleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_deliveries
              WHERE (event_id, rule_id) IN (${pairs})
                AND run_id IS NULL
                AND created_at < ${beforeIso}
                AND (lease_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${effectiveNow})
                AND NOT EXISTS (
                  SELECT 1
                  FROM automation_receipts r
                  WHERE r.event_id = automation_deliveries.event_id
                    AND r.rule_id = automation_deliveries.rule_id
                )
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        deletedCount += deleted.rows.length;
      }
      return deletedCount;
    },
    async purgeReceiptsBefore(
      beforeIso,
      limit,
    ): Promise<AutomationReceiptPurgeResult> {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return { deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 };
      }
      const limitClause = bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const candidateRes = await runQuery(
        () =>
          sql<{ event_id: string; rule_id: string; run_id: string }>`
            SELECT event_id, rule_id, run_id
            FROM automation_receipts
            WHERE created_at < ${beforeIso}
            ORDER BY created_at ASC, event_id ASC, rule_id ASC
            ${limitClause}
          `.execute(executor),
        mapError,
        assertActive,
      );
      if (candidateRes.rows.length === 0) {
        return { deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 };
      }
      let deletedReceipts = 0;
      let deletedChecks = 0;
      let deletedDeliveries = 0;
      // Safe order per chunk: receipts -> checks -> completed deliveries.
      for (const chunk of chunkPairs(candidateRes.rows)) {
        const pairs = sql.join(
          chunk.map((row) => sql`(${row.event_id}, ${row.rule_id})`),
          sql`, `,
        );
        const receiptsDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_receipts
              WHERE (event_id, rule_id) IN (${pairs})
                AND created_at < ${beforeIso}
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        const checksDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_checks
              WHERE (event_id, rule_id) IN (${pairs})
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        const deliveriesDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_deliveries
              WHERE (event_id, rule_id) IN (${pairs})
                AND run_id IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1
                  FROM automation_receipts r
                  WHERE r.event_id = automation_deliveries.event_id
                    AND r.rule_id = automation_deliveries.rule_id
                )
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        deletedReceipts += receiptsDeleted.rows.length;
        deletedChecks += checksDeleted.rows.length;
        deletedDeliveries += deliveriesDeleted.rows.length;
      }
      return {
        deletedReceipts,
        deletedChecks,
        deletedDeliveries,
      };
    },
  };

  const idempotency: IdempotencyRepository = {
    async findByKey(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
    ): Promise<IdempotencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("idempotency_records")
            .selectAll()
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", idempotencyKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIdempotencyRecord(row) : null;
    },

    async createIfAbsent(
      input: CreateIdempotencyRecordInput,
    ): Promise<IdempotencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("idempotency_records")
            .values({
              actor_user_id: input.actorUserId,
              operation: input.operation,
              idempotency_key: input.idempotencyKey,
              request_fingerprint: input.requestFingerprint,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              target_type: input.targetType,
              target_id: input.targetId,
              response_json: input.responseJson,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["actor_user_id", "operation", "idempotency_key"])
                .doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIdempotencyRecord(row) : null;
    },

    async deleteByKey(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("idempotency_records")
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", idempotencyKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },

    async updateResponse(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
      responseJson: string,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("idempotency_records")
            .set({ response_json: responseJson })
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", idempotencyKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows) > 0;
    },
  };
  function toRealtimeEventRecord(row: {
    seq: number | string;
    txid: string;
    workspace_id: string;
    project_id: string | null;
    event_id: string;
    event_type: string;
    target_type: string;
    target_id: string | null;
    payload_json: string;
    occurred_at: string;
    created_at: string;
  }): RealtimeEventRecord {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    return {
      seq: Number(row.seq),
      txid: String(row.txid),
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id as ProjectId | null,
      eventId: row.event_id as EventId,
      eventType: row.event_type,
      targetType: row.target_type,
      targetId: row.target_id,
      payload,
      occurredAt: row.occurred_at,
      createdAt: row.created_at,
    };
  }

  function compareRealtimePosition(
    aTxid: bigint,
    aSeq: number,
    bTxid: bigint,
    bSeq: number,
  ): number {
    if (aTxid !== bTxid) {
      return aTxid < bTxid ? -1 : 1;
    }
    return aSeq - bSeq;
  }

  const realtimeEvents: RealtimeEventsRepository = {
    async append(input: AppendRealtimeEventInput): Promise<RealtimeEventRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("realtime_events")
            .values({
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              event_id: input.eventId,
              event_type: input.eventType,
              target_type: input.targetType,
              target_id: input.targetId,
              payload_json: JSON.stringify(input.payload),
              occurred_at: input.occurredAt,
              created_at: input.createdAt,
            })
            .returning([
              "seq",
              sql<string>`CAST(txid AS TEXT)`.as("txid"),
              "workspace_id",
              "project_id",
              "event_id",
              "event_type",
              "target_type",
              "target_id",
              "payload_json",
              "occurred_at",
              "created_at",
            ])
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (driver === "postgres") {
        // Issued in the same transaction as the insert so PG delivers the
        // notification only after commit. The payload is the workspace id.
        await runQuery(
          () =>
            sql`SELECT pg_notify('prood_realtime', ${input.workspaceId})`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      }
      return toRealtimeEventRecord(row);
    },

    async readHeadState(_workspaceId: WorkspaceId): Promise<RealtimeHeadState> {
      if (driver !== "postgres") {
        const retention = await runQuery(
          async () => {
            const row = await executor
              .selectFrom("realtime_retention_state")
              .select(["pruned_through_txid", "pruned_through_seq", "epoch"])
              .where("id", "=", 1)
              .executeTakeFirst();
            const maxSeqRes = await sql<{ max_seq: number | string }>`
              SELECT COALESCE(MAX(seq), 0) AS max_seq FROM realtime_events
            `.execute(executor);
            return {
              prunedThroughTxid: String(row?.pruned_through_txid ?? "0"),
              prunedThroughSeq: Number(row?.pruned_through_seq ?? 0),
              epoch: String(row?.epoch ?? ""),
              rawMaxSeq: Number(maxSeqRes.rows[0]?.max_seq ?? 0),
            };
          },
          mapError,
          assertActive,
        );
        const retentionState = {
          prunedThroughTxid: retention.prunedThroughTxid,
          prunedThroughSeq: retention.prunedThroughSeq,
          epoch: retention.epoch,
        };
        return {
          driver,
          maxSeq: Math.max(retention.rawMaxSeq, retentionState.prunedThroughSeq),
          retention: retentionState,
        };
      }

      const res = await runQuery(
        () =>
          sql<{
            max_seq: number | string;
            max_txid: string;
            xmax: string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            )
            SELECT
              COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
              COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
              pg_snapshot_xmax(s)::text AS xmax,
              COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
              COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
              COALESCE((SELECT epoch FROM ret), '') AS epoch
            FROM snap
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0]!;
      const retention = {
        prunedThroughTxid: String(row.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(row.pruned_through_seq ?? 0),
        epoch: String(row.epoch ?? ""),
      };
      return {
        driver,
        maxSeq: Math.max(Number(row.max_seq ?? 0), retention.prunedThroughSeq),
        retention,
        pgMaxTxid: String(row.max_txid ?? "0"),
        pgXmax: String(row.xmax),
      };
    },

    async checkPostgresTxidHealth(): Promise<PostgresTxidHealth> {
      if (driver !== "postgres") {
        return { ok: true, driver, maxTxid: "0", xmax: "0" };
      }
      const res = await runQuery(
        () =>
          sql<{ max_txid: string; xmax: string }>`
            SELECT
              COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
              pg_snapshot_xmax(pg_current_snapshot())::text AS xmax
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0]!;
      const maxTxid = String(row.max_txid ?? "0");
      const xmax = String(row.xmax);
      if (maxTxid === "0") {
        return { ok: true, driver, maxTxid, xmax };
      }
      return {
        ok: BigInt(maxTxid) < BigInt(xmax),
        driver,
        maxTxid,
        xmax,
      };
    },

    async readSnapshotState(_workspaceId: WorkspaceId): Promise<RealtimeSnapshotState> {
      if (driver !== "postgres") {
        const retentionRow = await runQuery(
          () =>
            executor
              .selectFrom("realtime_retention_state")
              .select(["pruned_through_txid", "pruned_through_seq", "epoch"])
              .where("id", "=", 1)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        const retention = {
          prunedThroughTxid: String(retentionRow?.pruned_through_txid ?? "0"),
          prunedThroughSeq: Number(retentionRow?.pruned_through_seq ?? 0),
          epoch: String(retentionRow?.epoch ?? ""),
        };

        const maxSeqRes = await runQuery(
          () =>
            sql<{ max_seq: number | string }>`
              SELECT COALESCE(MAX(seq), 0) AS max_seq FROM realtime_events
            `.execute(executor),
          mapError,
          assertActive,
        );
        const maxSeq = Math.max(
          Number(maxSeqRes.rows[0]?.max_seq ?? 0),
          retention.prunedThroughSeq,
        );

        return {
          driver,
          xmin: "0",
          xmax: "0",
          maxSeq,
          activeXips: [],
          retention,
        };
      }

      // Single-statement CTE reads pg_current_snapshot(), MAX(seq), and
      // realtime_retention_state under one PostgreSQL MVCC snapshot so a
      // concurrent prune cannot race ahead of the snapshot bounds.
      const snapRes = await runQuery(
        () =>
          sql<{
            xmin: string;
            xmax: string;
            active_xips: string[] | null;
            max_seq: number | string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            )
            SELECT
              pg_snapshot_xmin(s)::text AS xmin,
              pg_snapshot_xmax(s)::text AS xmax,
              COALESCE(
                (SELECT array_agg(x::text ORDER BY x) FROM pg_snapshot_xip(s) AS x),
                ARRAY[]::text[]
              ) AS active_xips,
              COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
              COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
              COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
              COALESCE((SELECT epoch FROM ret), '') AS epoch
            FROM snap
          `.execute(executor),
        mapError,
        assertActive,
      );
      const first = snapRes.rows[0]!;
      const rawXips = first.active_xips;
      const retention = {
        prunedThroughTxid: String(first.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(first.pruned_through_seq ?? 0),
        epoch: String(first.epoch ?? ""),
      };

      return {
        driver,
        xmin: String(first.xmin),
        xmax: String(first.xmax),
        maxSeq: Math.max(Number(first.max_seq ?? 0), retention.prunedThroughSeq),
        activeXips: Array.isArray(rawXips) ? rawXips.map(String) : [],
        retention,
      };
    },

    async listAfterPosition(input): Promise<{
      snapshot: RealtimeSnapshotState;
      events: RealtimeEventRecord[];
    }> {
      const limit = Math.max(1, Math.min(500, Math.trunc(input.limit)));

      if (driver !== "postgres") {
        const snapshot = await realtimeEvents.readSnapshotState(input.workspaceId);
        const res = await runQuery(
          () =>
            executor
              .selectFrom("realtime_events")
              .select([
                "seq",
                sql<string>`CAST(txid AS TEXT)`.as("txid"),
                "workspace_id",
                "project_id",
                "event_id",
                "event_type",
                "target_type",
                "target_id",
                "payload_json",
                "occurred_at",
                "created_at",
              ])
              .where("workspace_id", "=", input.workspaceId)
              .where("seq", ">", input.watermarkSeq)
              .orderBy("seq", "asc")
              .limit(limit)
              .execute(),
          mapError,
          assertActive,
        );
        return { snapshot, events: res.map(toRealtimeEventRecord) };
      }

      const pendingClauses = input.pendingTxids.map(
        (entry) =>
          sql`(e.txid = CAST(${entry.txid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(entry.afterSeq))})`,
      );
      const positionFilter =
        pendingClauses.length > 0
          ? sql`(
              e.txid > CAST(${input.watermarkTxid} AS xid8)
              OR (e.txid = CAST(${input.watermarkTxid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(input.watermarkSeq))})
              OR ${sql.join(pendingClauses, sql` OR `)}
            )`
          : sql`(
              e.txid > CAST(${input.watermarkTxid} AS xid8)
              OR (e.txid = CAST(${input.watermarkTxid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(input.watermarkSeq))})
            )`;

      // Single-statement CTE guarantees `pg_current_snapshot()` (xmin, xmax, active_xips),
      // `realtime_retention_state`, and `realtime_events` visibility share one MVCC snapshot.
      const res = await runQuery(
        () =>
          sql<{
            xmin: string;
            xmax: string;
            active_xips: string[] | null;
            max_seq: number | string;
            max_txid: string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
            seq: number | string | null;
            txid: string | null;
            workspace_id: string | null;
            project_id: string | null;
            event_id: string | null;
            event_type: string | null;
            target_type: string | null;
            target_id: string | null;
            payload_json: string | null;
            occurred_at: string | null;
            created_at: string | null;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            ),
            meta AS (
              SELECT
                pg_snapshot_xmin(s)::text AS xmin,
                pg_snapshot_xmax(s)::text AS xmax,
                COALESCE(
                  (SELECT array_agg(x::text ORDER BY x) FROM pg_snapshot_xip(s) AS x),
                  ARRAY[]::text[]
                ) AS active_xips,
                COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
                COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
                COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
                COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
                COALESCE((SELECT epoch FROM ret), '') AS epoch
              FROM snap
            ),
            matched AS (
              SELECT
                e.seq,
                e.txid::text AS txid,
                e.workspace_id,
                e.project_id,
                e.event_id,
                e.event_type,
                e.target_type,
                e.target_id,
                e.payload_json,
                e.occurred_at,
                e.created_at
              FROM realtime_events e
              WHERE e.workspace_id = ${input.workspaceId}
                AND ${positionFilter}
              ORDER BY e.txid ASC, e.seq ASC
              LIMIT ${limit}
            )
            SELECT
              meta.xmin,
              meta.xmax,
              meta.active_xips,
              meta.max_seq,
              meta.max_txid,
              meta.pruned_through_txid,
              meta.pruned_through_seq,
              meta.epoch,
              matched.seq,
              matched.txid,
              matched.workspace_id,
              matched.project_id,
              matched.event_id,
              matched.event_type,
              matched.target_type,
              matched.target_id,
              matched.payload_json,
              matched.occurred_at,
              matched.created_at
            FROM meta
            LEFT JOIN matched ON TRUE
            ORDER BY CAST(matched.txid AS xid8) ASC NULLS LAST, matched.seq ASC NULLS LAST
          `.execute(executor),
        mapError,
        assertActive,
      );

      const first = res.rows[0]!;
      const rawXips = first.active_xips;
      const retention = {
        prunedThroughTxid: String(first.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(first.pruned_through_seq ?? 0),
        epoch: String(first.epoch ?? ""),
      };
      const snapshot: RealtimeSnapshotState = {
        driver,
        xmin: String(first.xmin),
        xmax: String(first.xmax),
        maxSeq: Math.max(Number(first.max_seq ?? 0), retention.prunedThroughSeq),
        activeXips: Array.isArray(rawXips) ? rawXips.map(String) : [],
        retention,
        pgMaxTxid: String(first.max_txid ?? "0"),
      };
      const events = res.rows
        .filter(
          (row): row is typeof row & {
            seq: number | string;
            txid: string;
            workspace_id: string;
            event_id: string;
            event_type: string;
            target_type: string;
            payload_json: string;
            occurred_at: string;
            created_at: string;
          } => row.seq !== null,
        )
        .map(toRealtimeEventRecord);
      return { snapshot, events };
    },

    async prune(input): Promise<{
      deletedCount: number;
      prunedThroughTxid: string;
      prunedThroughSeq: number;
    }> {
      const stateQuery =
        driver === "postgres"
          ? sql<{ pruned_through_txid: string; pruned_through_seq: number | string }>`
              SELECT pruned_through_txid, pruned_through_seq
              FROM realtime_retention_state
              WHERE id = 1
              FOR UPDATE
            `
          : sql<{ pruned_through_txid: string; pruned_through_seq: number | string }>`
              SELECT pruned_through_txid, pruned_through_seq
              FROM realtime_retention_state
              WHERE id = 1
            `;
      const currentStateRes = await runQuery(
        () => stateQuery.execute(executor),
        mapError,
        assertActive,
      );
      let bestTxid = BigInt(currentStateRes.rows[0]?.pruned_through_txid ?? "0");
      let bestSeq = Number(currentStateRes.rows[0]?.pruned_through_seq ?? 0);
      let deletedCount = 0;

      const considerDeleted = (rows: Array<{ txid: string; seq: number | string }>) => {
        deletedCount += rows.length;
        for (const row of rows) {
          const rTxid = BigInt(row.txid);
          const rSeq = Number(row.seq);
          if (compareRealtimePosition(rTxid, rSeq, bestTxid, bestSeq) > 0) {
            bestTxid = rTxid;
            bestSeq = rSeq;
          }
        }
      };

      if (input.beforeCreatedAt !== undefined) {
        const res = await runQuery(
          () =>
            driver === "postgres"
              ? sql<{ seq: number | string; txid: string }>`
                  DELETE FROM realtime_events
                  WHERE created_at < ${input.beforeCreatedAt}
                    AND txid < pg_snapshot_xmin(pg_current_snapshot())
                  RETURNING seq, txid::text AS txid
                `.execute(executor)
              : sql<{ seq: number | string; txid: string }>`
                  DELETE FROM realtime_events
                  WHERE created_at < ${input.beforeCreatedAt}
                  RETURNING seq, CAST(txid AS TEXT) AS txid
                `.execute(executor),
          mapError,
          assertActive,
        );
        considerDeleted(res.rows);
      }

      if (input.keepLast !== undefined) {
        const keep = Math.max(0, Math.trunc(input.keepLast));
        const res = await runQuery(
          () =>
            driver === "postgres"
              ? sql<{ seq: number | string; txid: string }>`
                  WITH preserved AS (
                    SELECT seq
                    FROM realtime_events
                    ORDER BY txid DESC, seq DESC
                    LIMIT ${keep}
                  )
                  DELETE FROM realtime_events
                  WHERE txid < pg_snapshot_xmin(pg_current_snapshot())
                    AND seq NOT IN (SELECT seq FROM preserved)
                  RETURNING seq, txid::text AS txid
                `.execute(executor)
              : sql<{ seq: number | string; txid: string }>`
                  WITH preserved AS (
                    SELECT seq
                    FROM realtime_events
                    ORDER BY seq DESC
                    LIMIT ${keep}
                  )
                  DELETE FROM realtime_events
                  WHERE seq NOT IN (SELECT seq FROM preserved)
                  RETURNING seq, CAST(txid AS TEXT) AS txid
                `.execute(executor),
          mapError,
          assertActive,
        );
        considerDeleted(res.rows);
      }

      if (deletedCount > 0) {
        await runQuery(
          () =>
            executor
              .updateTable("realtime_retention_state")
              .set({
                pruned_through_txid: bestTxid.toString(),
                pruned_through_seq: bestSeq,
                updated_at: input.nowIso,
              })
              .where("id", "=", 1)
              .execute(),
          mapError,
          assertActive,
        );
      }

      return {
        deletedCount,
        prunedThroughTxid: bestTxid.toString(),
        prunedThroughSeq: bestSeq,
      };
    },

    async rotateEpoch(epoch: string, nowIso: string): Promise<void> {
      await runQuery(
        () => executor.deleteFrom("realtime_events").execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("realtime_retention_state")
            .set({
              pruned_through_txid: "0",
              pruned_through_seq: 0,
              epoch,
              updated_at: nowIso,
            })
            .where("id", "=", 1)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async finalizeRestore(epoch: string, nowIso: string): Promise<void> {
      // 1. Drop all realtime history, reset the retention cursor, and publish a
      //    fresh epoch so every SSE cursor is forced to resync.
      await realtimeEvents.rotateEpoch(epoch, nowIso);

      // 2. Release stale worker leases captured in live backups across all
      //    leased queues and finalize interrupted AI in-flight reservations so
      //    restored instances resume immediately without waiting for lease expiry.
      await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "pending",
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("delivery_status", "=", "leased")
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({
              lease_token: null,
              lease_expires_at: null,
            })
            .where("run_id", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              lease_token: null,
              lease_expires_at_ms: null,
            })
            .where("confirmed_at", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_token", "is not", null),
                eb("lease_expires_at_ms", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set({
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
            })
            .where((eb) =>
              eb.or([
                eb("lease_owner", "is not", null),
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "pending",
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: nowIso,
            })
            .where("delivery_status", "=", "leased")
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: nowIso,
            })
            .where("delivery_status", "=", "digest_pending")
            .where((eb) =>
              eb.or([
                eb("lease_owner", "is not", null),
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("ai_execution_logs")
            .set({
              outcome: "failed",
              error_code: "RESTORE_INTERRUPTED",
              lease_expires_at: null,
            })
            .where("outcome", "=", "in_progress")
            .execute(),
        mapError,
        assertActive,
      );
    },
  };

  const instanceSettings: InstanceSettingsRepository = {
    async lockForUpdate(): Promise<void> {
      if (driver !== "postgres") {
        return;
      }
      await runQuery(
        () =>
          executor
            .selectFrom("instance_settings")
            .select("id")
            .where("id", "=", 1)
            .forUpdate()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },

    async get(): Promise<InstanceSettingsRecord> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("instance_settings")
            .selectAll()
            .where("id", "=", 1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) {
        return {
          signupMode: "invite_only",
          allowedDomains: [],
          updatedAt: DEFAULT_INSTANCE_SETTINGS_UPDATED_AT,
        };
      }
      return toInstanceSettingsRecord(row);
    },

    async update(
      input: UpdateInstanceSettingsInput,
    ): Promise<InstanceSettingsRecord> {
      const values = {
        signup_mode: input.signupMode,
        allowed_domains_json: JSON.stringify(Array.from(input.allowedDomains)),
        updated_at: input.updatedAt,
      };
      const row = await runQuery(
        () =>
          executor
            .insertInto("instance_settings")
            .values({ id: 1, ...values })
            .onConflict((oc) => oc.column("id").doUpdateSet(values))
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toInstanceSettingsRecord(row);
    },
  };

  const bootstrapTokens: BootstrapTokenRepository = {
    async create(
      input: CreateBootstrapTokenInput,
    ): Promise<BootstrapTokenRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("bootstrap_tokens")
            .values({
              id: input.id,
              token_hash: input.tokenHash,
              expires_at: input.expiresAt,
              used_at: null,
              used_by_user_id: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toBootstrapTokenRecord(row);
    },

    async findByHash(tokenHash: string): Promise<BootstrapTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("bootstrap_tokens")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toBootstrapTokenRecord(row) : null;
    },

    async consumeByHash(
      tokenHash: string,
      usedAt: string,
      usedByUserId: UserId,
    ): Promise<BootstrapTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("bootstrap_tokens")
            .set({ used_at: usedAt, used_by_user_id: usedByUserId })
            .where("token_hash", "=", tokenHash)
            .where("used_at", "is", null)
            .where("expires_at", ">", usedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toBootstrapTokenRecord(row) : null;
    },
  };

  const workspaceInvitations: WorkspaceInvitationRepository = {
    async create(
      input: CreateWorkspaceInvitationInput,
    ): Promise<WorkspaceInvitationRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_invitations")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              email: normalizeEmail(input.email),
              role: input.role,
              token_hash: input.tokenHash,
              invited_by: input.invitedBy,
              expires_at: input.expiresAt,
              accepted_at: null,
              accepted_by_user_id: null,
              revoked_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceInvitationRecord(row);
    },

    async findById(
      id: InvitationId,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async findByHash(
      tokenHash: string,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceInvitationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toWorkspaceInvitationRecord);
    },

    async revokeById(
      id: InvitationId,
      revokedAt: string,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_invitations")
            .set({ revoked_at: revokedAt })
            .where("id", "=", id)
            .where("accepted_at", "is", null)
            .where("revoked_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async consumeById(
      id: InvitationId,
      acceptedAt: string,
      acceptedByUserId: UserId,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_invitations")
            .set({
              accepted_at: acceptedAt,
              accepted_by_user_id: acceptedByUserId,
            })
            .where("id", "=", id)
            .where("accepted_at", "is", null)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", acceptedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },
  };

  const passwordResetTokens: PasswordResetTokenRepository = {
    async create(
      input: CreatePasswordResetTokenInput,
    ): Promise<PasswordResetTokenRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("password_reset_tokens")
            .values({
              id: input.id,
              user_id: input.userId,
              workspace_id: input.workspaceId,
              token_hash: input.tokenHash,
              issued_by: input.issuedBy,
              expires_at: input.expiresAt,
              used_at: null,
              revoked_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toPasswordResetTokenRecord(row);
    },

    async findByHash(
      tokenHash: string,
    ): Promise<PasswordResetTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("password_reset_tokens")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toPasswordResetTokenRecord(row) : null;
    },

    async revokeUnusedForUser(
      userId: UserId,
      revokedAt: string,
    ): Promise<number> {
      const rows = await runQuery(
        () =>
          executor
            .updateTable("password_reset_tokens")
            .set({ revoked_at: revokedAt })
            .where("user_id", "=", userId)
            .where("used_at", "is", null)
            .where("revoked_at", "is", null)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async consumeById(
      id: PasswordResetTokenId,
      usedAt: string,
    ): Promise<PasswordResetTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("password_reset_tokens")
            .set({ used_at: usedAt })
            .where("id", "=", id)
            .where("used_at", "is", null)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", usedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toPasswordResetTokenRecord(row) : null;
    },
  };

  const dashboard: DashboardRepository = {
    async aggregateProjectTasks(
      projectId: ProjectId,
      filter: ResolvedTaskFilter,
    ): Promise<DashboardTaskAggregateRecord> {
      const baseFilter: ResolvedTaskFilter = {
        ...filter,
        status: null,
        assignee: null,
        dueBuckets: [],
        completion: "all",
      };
      const scope = buildProjectTaskScopeCondition(
        projectId,
        filter.includeSubtasks,
        driver,
      );
      const baseCondition = buildTaskFilterCondition(baseFilter);
      const completionExpr = buildTaskCompletionCaseSql();
      const dueBucketExpr = buildTaskDueBucketCaseSql(filter.asOfDate);

      // Compute every dashboard breakdown from one SQL statement so all counts
      // reflect a single database snapshot even under PostgreSQL READ COMMITTED.
      const rows = await runQuery(
        async () => {
          const result = await sql<{
            status_id: string | null;
            assignee_id: string | null;
            is_completed: number | string;
            due_bucket: TaskDueBucket;
            count: number | string;
          }>`
            SELECT
              scoped.status_id,
              scoped.assignee_id,
              scoped.is_completed,
              scoped.due_bucket,
              COUNT(*) AS count
            FROM (
              SELECT
                ${sql.ref(`${TASK_FILTER_TASK_ALIAS}.status_id`)} AS status_id,
                ${sql.ref(`${TASK_FILTER_TASK_ALIAS}.assignee_id`)} AS assignee_id,
                ${completionExpr} AS is_completed,
                ${dueBucketExpr} AS due_bucket
              FROM tasks
              LEFT JOIN project_statuses ON project_statuses.id = tasks.status_id
              WHERE ${baseCondition} AND ${scope}
            ) AS scoped
            GROUP BY
              scoped.status_id,
              scoped.assignee_id,
              scoped.is_completed,
              scoped.due_bucket
          `.execute(executor);
          return result.rows;
        },
        mapError,
        assertActive,
      );

      let totalTasks = 0;
      let openTasks = 0;
      let completedTasks = 0;
      const statusTotals = new Map<StatusId | null, number>();
      const assigneeTotals = new Map<UserId | null, number>();
      const dueBucketCounts: Record<TaskDueBucket, number> = {
        overdue: 0,
        today: 0,
        next_7_days: 0,
        later: 0,
        none: 0,
      };

      for (const row of rows) {
        const count = Number(row.count);
        totalTasks += count;
        if (Number(row.is_completed) === 1) {
          completedTasks += count;
        } else {
          openTasks += count;
        }
        const statusId = row.status_id as StatusId | null;
        statusTotals.set(statusId, (statusTotals.get(statusId) ?? 0) + count);
        const assigneeId = row.assignee_id as UserId | null;
        assigneeTotals.set(
          assigneeId,
          (assigneeTotals.get(assigneeId) ?? 0) + count,
        );
        dueBucketCounts[row.due_bucket] += count;
      }

      return {
        totalTasks,
        openTasks,
        completedTasks,
        statusCounts: Array.from(statusTotals.entries()).map(
          ([statusId, count]) => ({ statusId, count }),
        ),
        dueBucketCounts,
        assigneeCounts: Array.from(assigneeTotals.entries()).map(
          ([assigneeId, count]) => ({ assigneeId, count }),
        ),
      };
    },

    async findLayout(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<DashboardLayoutRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("dashboard_layouts")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toDashboardLayoutRecord(row) : null;
    },

    async upsertLayout(
      input: UpsertDashboardLayoutInput,
    ): Promise<DashboardLayoutRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("dashboard_layouts")
            .values({
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              user_id: input.userId,
              layout_json: input.layoutJson,
              created_at: input.createdAt,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.columns(["project_id", "user_id"]).doUpdateSet({
                workspace_id: input.workspaceId,
                layout_json: input.layoutJson,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toDashboardLayoutRecord(row);
    },

    async deleteLayout(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("dashboard_layouts")
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },
  };

  function toAttachmentRecord(row: {
    id: string;
    workspace_id: string;
    project_id: string | null;
    owner_type: string;
    owner_id: string;
    storage_key: string;
    filename: string;
    declared_mime: string | null;
    verified_mime: string;
    is_inline_image: number;
    size_bytes: number | string;
    sha256: string;
    upload_status: string;
    version: number;
    uploaded_by: string | null;
    idempotency_actor_id: string | null;
    idempotency_key: string | null;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
  }): AttachmentRecord {
    return {
      id: row.id as AttachmentId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id as ProjectId | null,
      ownerType: row.owner_type as AttachmentOwnerType,
      ownerId: row.owner_id,
      storageKey: row.storage_key,
      filename: row.filename,
      declaredMime: row.declared_mime,
      verifiedMime: row.verified_mime,
      isInlineImage: Number(row.is_inline_image) === 1,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      uploadStatus: row.upload_status as AttachmentUploadStatus,
      version: Number(row.version),
      uploadedBy: row.uploaded_by as UserId | null,
      idempotencyActorId: row.idempotency_actor_id as UserId | null,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }

  const attachments: AttachmentRepository = {
    async createUploading(
      input: CreateUploadingAttachmentInput,
    ): Promise<AttachmentRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("attachments")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              owner_type: input.ownerType,
              owner_id: input.ownerId,
              storage_key: input.storageKey,
              filename: input.filename,
              declared_mime: input.declaredMime,
              verified_mime: input.verifiedMime,
              is_inline_image: input.isInlineImage ? 1 : 0,
              size_bytes: input.sizeBytes,
              sha256: input.sha256,
              upload_status: "uploading",
              version: 1,
              uploaded_by: input.uploadedBy,
              idempotency_actor_id: input.idempotencyActorId,
              idempotency_key: input.idempotencyKey,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toAttachmentRecord(row);
    },

    async findById(id: AttachmentId): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async findByStorageKey(storageKey: string): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("storage_key", "=", storageKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async listReadyByOwner(
      ownerType: AttachmentOwnerType,
      ownerId: string,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("owner_type", "=", ownerType)
            .where("owner_id", "=", ownerId)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is", null)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async markReadyFromUploading(
      id: AttachmentId,
      updatedAt: string,
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("attachments")
            .set({
              upload_status: "ready",
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "uploading")
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async markDeletingFromUploading(
      id: AttachmentId,
      updatedAt: string,
      options?: { createdBeforeIso?: string },
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("attachments")
            .set({
              upload_status: "deleting",
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "uploading");
          if (options?.createdBeforeIso !== undefined) {
            query = query.where("created_at", "<", options.createdBeforeIso);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async markDeletingFromDeletedReady(
      id: AttachmentId,
      deletedBeforeIso: string,
      updatedAt: string,
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("attachments")
            .set({
              upload_status: "deleting",
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is not", null)
            .where("deleted_at", "<", deletedBeforeIso)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async softDelete(input: {
      id: AttachmentId;
      expectedVersion?: number;
      deletedAt: string;
    }): Promise<SoftDeleteAttachmentResult> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("attachments")
            .set({
              deleted_at: input.deletedAt,
              updated_at: input.deletedAt,
              version: sql`version + 1`,
            })
            .where("id", "=", input.id)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is", null);
          if (input.expectedVersion !== undefined) {
            query = query.where("version", "=", input.expectedVersion);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (row) {
        return { ok: true, record: toAttachmentRecord(row) };
      }
      if (input.expectedVersion !== undefined) {
        const current = await runQuery(
          () =>
            executor
              .selectFrom("attachments")
              .select(["version", "upload_status", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (
          current &&
          current.upload_status === "ready" &&
          current.deleted_at === null
        ) {
          return {
            ok: false,
            reason: "VERSION_CONFLICT",
            currentVersion: Number(current.version),
          };
        }
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async markDeletingByOwners(
      ownerType: AttachmentOwnerType,
      ownerIds: readonly string[],
      deletedAt: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ownerIds));
      if (uniqueIds.length === 0) {
        return 0;
      }
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("attachments")
              .set({
                upload_status: "deleting",
                deleted_at: sql<string>`COALESCE(deleted_at, ${deletedAt})`,
                updated_at: deletedAt,
              })
              .where("owner_type", "=", ownerType)
              .where("owner_id", "in", chunk)
              .where("upload_status", "!=", "deleting")
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      return total;
    },

    async listExpiredUploading(
      createdBeforeIso: string,
      limit = 100,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "uploading")
            .where("created_at", "<", createdBeforeIso)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async listExpiredDeletedReady(
      deletedBeforeIso: string,
      limit = 100,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is not", null)
            .where("deleted_at", "<", deletedBeforeIso)
            .orderBy("deleted_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async listDeleting(limit = 100): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "deleting")
            .orderBy("updated_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async deleteDeletingRow(id: AttachmentId): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("attachments")
            .where("id", "=", id)
            .where("upload_status", "=", "deleting")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },
  };

  function toNoteRecord(
    row: import("kysely").Selectable<NoteTable>,
  ): NoteRecord {
    return {
      id: row.id as NoteId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id ? (row.project_id as ProjectId) : null,
      title: row.title,
      icon: row.icon ?? null,
      docJson: row.doc_json,
      searchText: row.search_text,
      version: Number(row.version),
      createdBy: row.created_by ? (row.created_by as UserId) : null,
      updatedBy: row.updated_by ? (row.updated_by as UserId) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null,
    };
  }

  function toNoteRevisionRecord(row: NoteRevisionTable): NoteRevisionRecord {
    return {
      id: row.id as NoteRevisionId,
      noteId: row.note_id as NoteId,
      workspaceId: row.workspace_id as WorkspaceId,
      version: Number(row.version),
      title: row.title,
      docJson: row.doc_json,
      createdBy: row.created_by ? (row.created_by as UserId) : null,
      createdAt: row.created_at,
    };
  }

  const notes: NoteRepository = {
    async create(input: CreateNoteRecordInput): Promise<NoteRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("notes")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              title: input.title,
              icon: input.icon,
              doc_json: input.docJson,
              search_text: input.searchText,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.searchText),
              version: 1,
              created_by: input.createdBy,
              updated_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toNoteRecord(row);
    },

    async findById(id: NoteId): Promise<NoteRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRecord(row) : null;
    },

    async findByIds(ids: readonly NoteId[]): Promise<NoteRecord[]> {
      const uniqueIds = Array.from(new Set(ids));
      if (uniqueIds.length === 0) return [];
      const results: NoteRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("notes")
              .selectAll()
              .where("id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        results.push(...rows.map(toNoteRecord));
      }
      return results;
    },

    async listVisible(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      projectId?: ProjectId | null;
      includeDeleted?: boolean;
      limit?: number;
    }): Promise<NoteRecord[]> {
      const limit = input.limit ?? 200;
      if (limit <= 0) return [];
      const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));

      if (input.projectId !== undefined && input.projectId !== null) {
        if (!uniqueAllowed.includes(input.projectId)) {
          return [];
        }
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("project_id", "=", input.projectId!);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      }

      if (input.projectId === null) {
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("project_id", "is", null);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      }

      const byId = new Map<NoteId, NoteRecord>();
      const chunks: Array<ProjectId[]> = [];
      for (let i = 0; i < uniqueAllowed.length; i += IN_CLAUSE_BATCH_SIZE) {
        chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
      }
      if (chunks.length === 0) {
        chunks.push([]);
      }
      for (let c = 0; c < chunks.length; c += 1) {
        const chunk = chunks[c]!;
        const includeWorkspaceRoot = c === 0;
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            if (chunk.length > 0 && includeWorkspaceRoot) {
              qb = qb.where((eb) =>
                eb.or([
                  eb("project_id", "in", chunk),
                  eb("project_id", "is", null),
                ]),
              );
            } else if (chunk.length > 0) {
              qb = qb.where("project_id", "in", chunk);
            } else {
              qb = qb.where("project_id", "is", null);
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const rec = toNoteRecord(row);
          byId.set(rec.id, rec);
        }
      }
      return Array.from(byId.values())
        .sort((a, b) =>
          b.updatedAt !== a.updatedAt
            ? b.updatedAt.localeCompare(a.updatedAt)
            : b.id.localeCompare(a.id),
        )
        .slice(0, limit);
    },

    async searchVisible(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      projectId?: ProjectId | null;
      query: string;
      limit?: number;
      orderByMatchRank?: boolean;
    }): Promise<NoteRecord[]> {
      const rawLimit = input.limit ?? 50;
      const limit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 0;
      const trimmed = input.query.trim();
      if (limit <= 0 || !trimmed) return [];
      const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));
      const normQuery = normalizeSearchText(trimmed);
      const prefixPattern = escapeSqlPrefixPattern(normQuery);
      const likePattern = escapeSqlLikePattern(normQuery);
      const ftsMatch =
        driver === "sqlite" && Array.from(normQuery).length >= 3
          ? buildSqliteFtsMatch(normQuery, false)
          : null;
      const rankByMatch = input.orderByMatchRank === true;

      const queryWithScope = async (
        projectChunk: ProjectId[] | null,
        includeWorkspaceRoot: boolean,
      ): Promise<NoteRecord[]> => {
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("deleted_at", "is", null);
            if (projectChunk && projectChunk.length > 0 && includeWorkspaceRoot) {
              qb = qb.where((eb) =>
                eb.or([
                  eb("project_id", "in", projectChunk),
                  eb("project_id", "is", null),
                ]),
              );
            } else if (projectChunk && projectChunk.length > 0) {
              qb = qb.where("project_id", "in", projectChunk);
            } else {
              qb = qb.where("project_id", "is", null);
            }
            if (ftsMatch !== null) {
              qb = qb.where(
                sql<boolean>`notes.rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ${ftsMatch})`,
              );
            }
            qb = qb.where((eb) =>
              eb.or([
                sql<boolean>`${eb.ref("search_title_norm")} LIKE ${likePattern} ESCAPE '\\'`,
                sql<boolean>`${eb.ref("search_body_norm")} LIKE ${likePattern} ESCAPE '\\'`,
              ]),
            );
            if (rankByMatch) {
              const rankExpr = sql<number>`CASE
                WHEN ${sql.ref("search_title_norm")} = ${normQuery} THEN 0
                WHEN ${sql.ref("search_title_norm")} LIKE ${prefixPattern} ESCAPE '\\' THEN 1
                WHEN ${sql.ref("search_title_norm")} LIKE ${likePattern} ESCAPE '\\' THEN 2
                ELSE 3
              END`;
              qb = qb.orderBy(rankExpr, "asc");
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      };

      if (input.projectId !== undefined && input.projectId !== null) {
        if (!uniqueAllowed.includes(input.projectId)) return [];
        return (await queryWithScope([input.projectId], false)).slice(0, limit);
      }
      if (input.projectId === null) {
        return (await queryWithScope(null, true)).slice(0, limit);
      }

      const byId = new Map<NoteId, NoteRecord>();
      const chunks: Array<ProjectId[]> = [];
      for (let i = 0; i < uniqueAllowed.length; i += IN_CLAUSE_BATCH_SIZE) {
        chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
      }
      if (chunks.length === 0) chunks.push([]);
      for (let c = 0; c < chunks.length; c += 1) {
        const hits = await queryWithScope(chunks[c]!, c === 0);
        for (const hit of hits) {
          byId.set(hit.id, hit);
        }
      }
      return Array.from(byId.values())
        .sort((a, b) => {
          if (rankByMatch) {
            const rankDiff =
              computeTextMatchRank(normalizeSearchText(a.title), normQuery) -
              computeTextMatchRank(normalizeSearchText(b.title), normQuery);
            if (rankDiff !== 0) return rankDiff;
          }
          return b.updatedAt !== a.updatedAt
            ? b.updatedAt.localeCompare(a.updatedAt)
            : b.id.localeCompare(a.id);
        })
        .slice(0, limit);
    },

    async updateWithVersion(
      input: UpdateNoteRecordInput,
    ): Promise<UpdateNoteRecordResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("notes")
            .set({
              title: input.title,
              icon: input.icon,
              doc_json: input.docJson,
              search_text: input.searchText,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.searchText),
              version: sql<number>`version + 1`,
              updated_by: input.updatedBy,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toNoteRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async softDelete(input: {
      id: NoteId;
      expectedVersion?: number;
      updatedBy: UserId | null;
      deletedAt: string;
    }): Promise<SoftDeleteNoteResult> {
      let qb = executor
        .updateTable("notes")
        .set({
          deleted_at: input.deletedAt,
          updated_by: input.updatedBy,
          updated_at: input.deletedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("deleted_at", "is", null);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toNoteRecord(updated) };
      }
      if (input.expectedVersion !== undefined) {
        const current = await runQuery(
          () =>
            executor
              .selectFrom("notes")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (current && current.deleted_at === null) {
          return {
            ok: false,
            reason: "VERSION_CONFLICT",
            currentVersion: Number(current.version),
          };
        }
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async createRevision(
      input: CreateNoteRevisionInput,
    ): Promise<NoteRevisionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("note_revisions")
            .values({
              id: input.id,
              note_id: input.noteId,
              workspace_id: input.workspaceId,
              version: input.version,
              title: input.title,
              doc_json: input.docJson,
              created_by: input.createdBy,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toNoteRevisionRecord(row);
    },

    async listRevisions(
      noteId: NoteId,
      limit = 50,
    ): Promise<NoteRevisionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("note_revisions")
            .selectAll()
            .where("note_id", "=", noteId)
            .orderBy("version", "desc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toNoteRevisionRecord);
    },

    async findRevisionById(
      noteId: NoteId,
      revisionId: NoteRevisionId,
    ): Promise<NoteRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("note_revisions")
            .selectAll()
            .where("note_id", "=", noteId)
            .where("id", "=", revisionId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRevisionRecord(row) : null;
    },

    async listDeletedByWorkspace(workspaceId: WorkspaceId): Promise<NoteRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("deleted_at", "is not", null)
            .orderBy("deleted_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toNoteRecord);
    },

    async restoreById(id: NoteId, restoredAt: string): Promise<NoteRecord | null> {
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .select(["title", "search_text"])
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return null;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("notes")
            .set({
              deleted_at: null,
              updated_at: restoredAt,
              version: sql<number>`version + 1`,
              search_title_norm: normalizeSearchText(existing.title),
              search_body_norm: normalizeSearchText(existing.search_text),
            })
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRecord(row) : null;
    },

    async purgeById(id: NoteId): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("notes")
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const taskComments: TaskCommentRepository = {
    async create(input: CreateTaskCommentInput): Promise<TaskCommentRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_comments")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              author_user_id: input.authorUserId,
              body: input.body,
              mentioned_user_ids_json: JSON.stringify(input.mentionedUserIds),
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskCommentRecord(row);
    },

    async findById(id: TaskCommentId): Promise<TaskCommentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskCommentRecord(row) : null;
    },

    async listByTask(
      taskId: TaskPublicId,
      options?: { includeDeleted?: boolean; limit?: number },
    ): Promise<TaskCommentRecord[]> {
      const explicitLimit =
        options?.limit !== undefined
          ? Math.max(1, Math.min(options.limit, 500))
          : null;
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("task_comments")
            .selectAll()
            .where("task_id", "=", taskId);
          if (!options?.includeDeleted) {
            qb = qb.where("deleted_at", "is", null);
          }
          if (explicitLimit !== null) {
            return qb
              .orderBy("created_at", "desc")
              .orderBy("id", "desc")
              .limit(explicitLimit)
              .execute();
          }
          return qb
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute();
        },
        mapError,
        assertActive,
      );
      const records = rows.map(toTaskCommentRecord);
      return explicitLimit !== null ? records.reverse() : records;
    },

    async updateWithVersion(input: {
      id: TaskCommentId;
      body: string;
      mentionedUserIds: readonly UserId[];
      expectedVersion: number;
      updatedAt: string;
    }): Promise<UpdateTaskCommentResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_comments")
            .set({
              body: input.body,
              mentioned_user_ids_json: JSON.stringify(input.mentionedUserIds),
              version: sql<number>`version + 1`,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskCommentRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async softDelete(input: {
      id: TaskCommentId;
      expectedVersion?: number;
      deletedAt: string;
    }): Promise<UpdateTaskCommentResult> {
      let qb = executor
        .updateTable("task_comments")
        .set({
          deleted_at: input.deletedAt,
          updated_at: input.deletedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("deleted_at", "is", null);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskCommentRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },
  };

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

  const inboxItems: InboxItemRepository = {
    async create(input: CreateInboxItemInput): Promise<InboxItemRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("inbox_items")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              recipient_user_id: input.recipientUserId,
              kind: input.kind,
              actor_user_id: input.actorUserId,
              project_id: input.projectId,
              task_id: input.taskId,
              comment_id: input.commentId,
              approval_id: input.approvalId,
              title: input.title,
              body_preview: input.bodyPreview,
              read_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toInboxItemRecord(row);
    },

    async findById(id: InboxItemId): Promise<InboxItemRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toInboxItemRecord(row) : null;
    },

    async listByRecipient(input: {
      workspaceId: WorkspaceId;
      recipientUserId: UserId;
      cursor?: {
        createdAt: string;
        id: InboxItemId;
      };
      limit?: number;
    }): Promise<InboxItemRecord[]> {
      const limit = Math.max(1, Math.min(input.limit ?? 200, 500));
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId);
          if (input.cursor !== undefined) {
            const cursorCreatedAt = input.cursor.createdAt;
            const cursorId = input.cursor.id;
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
      return rows.map(toInboxItemRecord);
    },

    async countUnread(
      workspaceId: WorkspaceId,
      recipientUserId: UserId,
    ): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .select((eb) => eb.fn.countAll<number | string>().as("count"))
            .where("workspace_id", "=", workspaceId)
            .where("recipient_user_id", "=", recipientUserId)
            .where("read_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },

    async markRead(input: {
      id: InboxItemId;
      recipientUserId: UserId;
      readAt: string;
    }): Promise<InboxItemRecord | null> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ read_at: input.readAt })
            .where("id", "=", input.id)
            .where("recipient_user_id", "=", input.recipientUserId)
            .where("read_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return toInboxItemRecord(updated);
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("id", "=", input.id)
            .where("recipient_user_id", "=", input.recipientUserId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return existing ? toInboxItemRecord(existing) : null;
    },

    async markAllRead(input: {
      workspaceId: WorkspaceId;
      recipientUserId: UserId;
      readAt: string;
    }): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ read_at: input.readAt })
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId)
            .where("read_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async markReadByIds(input: {
      workspaceId: WorkspaceId;
      recipientUserId: UserId;
      ids: readonly InboxItemId[];
      readAt: string;
    }): Promise<number> {
      const uniqueIds = Array.from(new Set(input.ids));
      if (uniqueIds.length === 0) {
        return 0;
      }
      let totalUpdated = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const result = await runQuery(
          () =>
            executor
              .updateTable("inbox_items")
              .set({ read_at: input.readAt })
              .where("workspace_id", "=", input.workspaceId)
              .where("recipient_user_id", "=", input.recipientUserId)
              .where("id", "in", chunk)
              .where("read_at", "is", null)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        totalUpdated += Number(result.numUpdatedRows ?? 0);
      }
      return totalUpdated;
    },
  };

  const taskDependencies: TaskDependencyRepository = {
    async create(input: CreateTaskDependencyInput): Promise<TaskDependencyRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_dependencies")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              blocker_task_id: input.blockerTaskId,
              blocked_task_id: input.blockedTaskId,
              created_by: input.createdBy,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskDependencyRecord(row);
    },

    async findById(id: TaskDependencyId): Promise<TaskDependencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskDependencyRecord(row) : null;
    },

    async findByPair(
      blockerTaskId: TaskPublicId,
      blockedTaskId: TaskPublicId,
    ): Promise<TaskDependencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies")
            .selectAll()
            .where("blocker_task_id", "=", blockerTaskId)
            .where("blocked_task_id", "=", blockedTaskId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskDependencyRecord(row) : null;
    },

    async listActiveByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<TaskDependencyRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies as d")
            .innerJoin("tasks as blocker", "blocker.id", "d.blocker_task_id")
            .innerJoin("tasks as blocked", "blocked.id", "d.blocked_task_id")
            .select([
              "d.id",
              "d.workspace_id",
              "d.blocker_task_id",
              "d.blocked_task_id",
              "d.created_by",
              "d.created_at",
            ])
            .where("d.workspace_id", "=", workspaceId)
            .where("blocker.deleted_at", "is", null)
            .where("blocked.deleted_at", "is", null)
            .orderBy("d.created_at", "asc")
            .orderBy("d.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskDependencyRecord);
    },

    async listByTaskIds(
      workspaceId: WorkspaceId,
      taskIds: readonly TaskPublicId[],
    ): Promise<TaskDependencyRecord[]> {
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const byId = new Map<TaskDependencyId, TaskDependencyRecord>();
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("task_dependencies as d")
              .innerJoin("tasks as blocker", "blocker.id", "d.blocker_task_id")
              .innerJoin("tasks as blocked", "blocked.id", "d.blocked_task_id")
              .select([
                "d.id",
                "d.workspace_id",
                "d.blocker_task_id",
                "d.blocked_task_id",
                "d.created_by",
                "d.created_at",
              ])
              .where("d.workspace_id", "=", workspaceId)
              .where("blocker.deleted_at", "is", null)
              .where("blocked.deleted_at", "is", null)
              .where((eb) =>
                eb.or([
                  eb("d.blocker_task_id", "in", chunk),
                  eb("d.blocked_task_id", "in", chunk),
                ]),
              )
              .orderBy("d.created_at", "asc")
              .orderBy("d.id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const rec = toTaskDependencyRecord(row);
          if (!byId.has(rec.id)) {
            byId.set(rec.id, rec);
          }
        }
      }
      return Array.from(byId.values()).sort((a, b) =>
        a.createdAt !== b.createdAt
          ? a.createdAt < b.createdAt
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      );
    },

    async delete(id: TaskDependencyId): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("task_dependencies")
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },

    async lockWorkspaceGraph(workspaceId: WorkspaceId): Promise<void> {
      if (driver !== "postgres") return;
      await runQuery(
        () =>
          sql`SELECT pg_advisory_xact_lock(hashtext('prood_dep_graph:' || current_schema() || ':' || ${workspaceId})::bigint)`.execute(
            executor,
          ),
        mapError,
        assertActive,
      );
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
            .selectFrom("outbox_events")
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
      const row = await runQuery(
        () =>
          executor
            .selectFrom("approval_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("request_key", "=", requestKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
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

    async createDelegation(
      input: CreateApprovalDelegationInput,
    ): Promise<ApprovalDelegationRecord> {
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
              request_key: input.requestKey,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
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
            .selectFrom("outbox_events")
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

  const taskTimeline: TaskTimelineRepository = {
    async createCursor(
      input: TimelineCursorRecord,
    ): Promise<TimelineCursorRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("timeline_cursors")
            .values({
              token: input.token,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              viewer_user_id: input.viewerUserId,
              view_id: input.viewId,
              access_version: input.accessVersion,
              filter_json: input.filterJson,
              upper_sort_key: input.upperSortKey,
              last_sort_key: input.lastSortKey,
              expires_at: input.expiresAt,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return {
        token: row.token,
        workspaceId: row.workspace_id as WorkspaceId,
        taskId: row.task_id as TaskPublicId,
        viewerUserId: row.viewer_user_id as UserId,
        viewId: row.view_id,
        accessVersion: row.access_version,
        filterJson: row.filter_json,
        upperSortKey: row.upper_sort_key,
        lastSortKey: row.last_sort_key,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      };
    },

    async findCursorByToken(
      token: string,
    ): Promise<TimelineCursorRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("timeline_cursors")
            .selectAll()
            .where("token", "=", token)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        token: row.token,
        workspaceId: row.workspace_id as WorkspaceId,
        taskId: row.task_id as TaskPublicId,
        viewerUserId: row.viewer_user_id as UserId,
        viewId: row.view_id,
        accessVersion: row.access_version,
        filterJson: row.filter_json,
        upperSortKey: row.upper_sort_key,
        lastSortKey: row.last_sort_key,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      };
    },

    async deleteExpiredCursors(nowIso: string): Promise<number> {
      const res = await runQuery(
        () =>
          executor
            .deleteFrom("timeline_cursors")
            .where("expires_at", "<=", nowIso)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(res.numDeletedRows ?? 0);
    },

    async findSubmission(
      workspaceId: WorkspaceId,
      actorUserId: UserId,
      submissionId: string,
    ): Promise<TimelineCommentSubmissionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("timeline_comment_submissions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("actor_user_id", "=", actorUserId)
            .where("submission_id", "=", submissionId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        actorUserId: row.actor_user_id as UserId,
        submissionId: row.submission_id,
        taskId: row.task_id as TaskPublicId,
        audience: row.audience,
        bodyFormat: row.body_format,
        requestFingerprint: row.request_fingerprint,
        status: row.status,
        commentId: row.comment_id as TaskCommentId | null,
        committedAt: row.committed_at,
        rejectedCode: row.rejected_code,
        rejectedMessage: row.rejected_message,
        createdAt: row.created_at,
      };
    },

    async createSubmissionIfAbsent(
      input: TimelineCommentSubmissionRecord,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("timeline_comment_submissions")
            .values({
              workspace_id: input.workspaceId,
              actor_user_id: input.actorUserId,
              submission_id: input.submissionId,
              task_id: input.taskId,
              audience: input.audience,
              body_format: input.bodyFormat,
              request_fingerprint: input.requestFingerprint,
              status: input.status,
              comment_id: input.commentId,
              committed_at: input.committedAt,
              rejected_code: input.rejectedCode,
              rejected_message: input.rejectedMessage,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["workspace_id", "actor_user_id", "submission_id"])
                .doNothing(),
            )
            .returning(["submission_id"])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const toWorkflowDeliveryRecord = (row: {
    seq: number | string;
    id: string;
    workspace_id: string;
    event_id: string;
    event_type: "operation.requested" | "approval.decision.committed";
    payload_json: string;
    attempt: number;
    lease_token: string | null;
    lease_expires_at_ms: number | string | null;
    confirmed_lease_token: string | null;
    confirmed_receipt: string | null;
    confirmed_at: string | null;
    created_at: string;
  }): WorkflowDeliveryRecord => ({
    seq: Number(row.seq),
    id: row.id as WorkflowDeliveryId,
    workspaceId: row.workspace_id as WorkspaceId,
    eventId: row.event_id,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    attempt: Number(row.attempt),
    leaseToken: row.lease_token,
    leaseExpiresAtMs:
      row.lease_expires_at_ms === null ? null : Number(row.lease_expires_at_ms),
    confirmedLeaseToken: row.confirmed_lease_token,
    confirmedReceipt: row.confirmed_receipt,
    confirmedAt: row.confirmed_at,
    createdAt: row.created_at,
  });

  const workflowDeliveries: WorkflowDeliveryRepository = {
    async enqueue(
      input: EnqueueWorkflowDeliveryInput,
    ): Promise<WorkflowDeliveryRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workflow_deliveries")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              event_id: input.eventId,
              event_type: input.eventType,
              payload_json: input.payloadJson,
              attempt: 0,
              lease_token: null,
              lease_expires_at_ms: null,
              confirmed_lease_token: null,
              confirmed_receipt: null,
              confirmed_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkflowDeliveryRecord(row);
    },

    async claimNext(input: {
      workspaceId: WorkspaceId;
      leaseToken: string;
      nowMs: number;
      leaseExpiresAtMs: number;
    }): Promise<WorkflowDeliveryRecord | null> {
      const candidate = await runQuery(
        () => {
          const base = executor
            .selectFrom("workflow_deliveries")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("confirmed_at", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at_ms", "is", null),
                eb("lease_expires_at_ms", "<=", input.nowMs),
              ]),
            )
            .orderBy("seq", "asc")
            .limit(1);
          return (
            driver === "postgres" ? base.forUpdate().skipLocked() : base
          ).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!candidate) return null;
      const updated = await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              attempt: Number(candidate.attempt) + 1,
              lease_token: input.leaseToken,
              lease_expires_at_ms: input.leaseExpiresAtMs,
            })
            .where("id", "=", candidate.id)
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkflowDeliveryRecord(updated);
    },

    async confirm(input: {
      workspaceId: WorkspaceId;
      deliveryId: string;
      leaseToken: string;
      receipt: string;
      confirmedAt: string;
    }): Promise<boolean> {
      const existing = await runQuery(
        () => {
          const base = executor
            .selectFrom("workflow_deliveries")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.deliveryId);
          return (
            driver === "postgres" ? base.forUpdate() : base
          ).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!existing) return false;
      if (existing.confirmed_at !== null) {
        return (
          existing.confirmed_lease_token === input.leaseToken &&
          existing.confirmed_receipt === input.receipt
        );
      }
      if (existing.lease_token !== input.leaseToken) {
        return false;
      }
      await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              confirmed_lease_token: input.leaseToken,
              confirmed_receipt: input.receipt,
              confirmed_at: input.confirmedAt,
            })
            .where("id", "=", existing.id)
            .execute(),
        mapError,
        assertActive,
      );
      return true;
    },
  };

  const workflowCommands: WorkflowCommandRepository = {
    async findResult(
      workspaceId: WorkspaceId,
      commandType: HostPortCommandType,
      commandId: string,
    ): Promise<WorkflowCommandResultRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workflow_command_results")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("command_type", "=", commandType)
            .where("command_id", "=", commandId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      };
    },

    async saveResult(
      input: WorkflowCommandResultRecord,
    ): Promise<WorkflowCommandResultRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workflow_command_results")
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
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      };
    },

    async listResultsByOperation(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<WorkflowCommandResultRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workflow_command_results")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .orderBy("created_at", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      }));
    },

    async createReflection(input: {
      workspaceId: WorkspaceId;
      operationId: string;
      commandId: string;
      target: string;
      status: "reflected" | "failed";
      reference: string | null;
      recordedAtMs: number;
      createdAt: string;
    }): Promise<ApprovalOperationReflectionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_operation_reflections")
            .values({
              workspace_id: input.workspaceId,
              operation_id: input.operationId,
              command_id: input.commandId,
              target: input.target,
              status: input.status,
              reference: input.reference,
              recorded_at_ms: input.recordedAtMs,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return {
        seq: Number(row.seq),
        workspaceId: row.workspace_id as WorkspaceId,
        operationId: row.operation_id,
        commandId: row.command_id,
        target: row.target,
        status: row.status,
        reference: row.reference,
        recordedAtMs: Number(row.recorded_at_ms),
        createdAt: row.created_at,
      };
    },

    async listReflections(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<ApprovalOperationReflectionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operation_reflections")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .orderBy("seq", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        seq: Number(row.seq),
        workspaceId: row.workspace_id as WorkspaceId,
        operationId: row.operation_id,
        commandId: row.command_id,
        target: row.target,
        status: row.status,
        reference: row.reference,
        recordedAtMs: Number(row.recorded_at_ms),
        createdAt: row.created_at,
      }));
    },
  };

  const mapScheduledJobRow = (
    row: ProodDatabase["scheduled_jobs"],
  ): ScheduledJobRecord => ({
    id: row.id as ScheduledJobId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    kind: row.kind as ScheduledJobKind,
    enabled: Number(row.enabled) === 1,
    cronExpr: row.cron_expr,
    misfirePolicy: row.misfire_policy as ScheduleMisfirePolicy,
    configJson: row.config_json,
    actorUserId: row.actor_user_id as UserId,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const mapScheduledJobRunRow = (
    row: ProodDatabase["scheduled_job_runs"],
  ): ScheduledJobRunRecord => ({
    id: row.id as ScheduledJobRunId,
    jobId: row.job_id as ScheduledJobId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    slotKey: row.slot_key,
    scheduledFor: row.scheduled_for,
    status: row.status as ScheduledJobRunStatus,
    workerId: row.worker_id,
    resultJson: row.result_json,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  });

  const schedules: ScheduledJobRepository = {
    async create(input: CreateScheduledJobRecordInput): Promise<ScheduledJobRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("scheduled_jobs")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              kind: input.kind,
              enabled: input.enabled ? 1 : 0,
              cron_expr: input.cronExpr,
              misfire_policy: input.misfirePolicy,
              config_json: input.configJson,
              actor_user_id: input.actorUserId,
              next_run_at: input.nextRunAt,
              last_run_at: null,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapScheduledJobRow(row);
    },

    async findById(id: ScheduledJobId): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async findByIdForUpdate(id: ScheduledJobId): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("id", "=", id);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async findByProjectAndName(
      projectId: ProjectId,
      name: string,
    ): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("name", "=", name)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async listByProject(projectId: ProjectId): Promise<ScheduledJobRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRow);
    },

    async listEnabledByWorkspaceForUpdate(
      workspaceId: WorkspaceId,
    ): Promise<ScheduledJobRecord[]> {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("enabled", "=", 1)
            .orderBy("id", "asc");
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRow);
    },

    async updateWithVersion(
      input: UpdateScheduledJobRecordInput,
    ): Promise<UpdateScheduledJobRecordResult> {
      const patch: Partial<ProodDatabase["scheduled_jobs"]> = {
        version: input.expectedVersion + 1,
        lease_owner: null,
        lease_token: null,
        lease_expires_at: null,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.enabled !== undefined) patch.enabled = input.enabled ? 1 : 0;
      if (input.cronExpr !== undefined) patch.cron_expr = input.cronExpr;
      if (input.misfirePolicy !== undefined) patch.misfire_policy = input.misfirePolicy;
      if (input.configJson !== undefined) patch.config_json = input.configJson;
      if (input.actorUserId !== undefined) patch.actor_user_id = input.actorUserId;
      if (input.nextRunAt !== undefined) patch.next_run_at = input.nextRunAt;

      const updated = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: mapScheduledJobRow(updated) };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: Number(existing.version),
      };
    },

    async deleteById(id: ScheduledJobId): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("scheduled_jobs")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(deleted);
    },

    async claimNextDueJob(input): Promise<ScheduledJobRecord | null> {
      const candidate = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .select(["id"])
            .where("enabled", "=", 1)
            .where("next_run_at", "is not", null)
            .where("next_run_at", "<=", input.nowIso)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .orderBy("next_run_at", "asc")
            .orderBy("id", "asc")
            .limit(1);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!candidate) {
        return null;
      }
      const claimed = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set({
              lease_owner: input.workerId,
              lease_token: input.leaseToken,
              lease_expires_at: input.leaseExpiresAt,
            })
            .where("id", "=", candidate.id)
            .where("enabled", "=", 1)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return claimed ? mapScheduledJobRow(claimed) : null;
    },

    async finishJobLease(input): Promise<boolean> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("scheduled_jobs")
            .set({
              next_run_at: input.nextRunAt,
              last_run_at: input.lastRunAt,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("lease_token", "=", input.leaseToken);
          if (input.expectedVersion !== undefined) {
            query = query.where("version", "=", input.expectedVersion);
          }
          return query.returning("id").executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return Boolean(row);
    },

    async releaseJobLease(input): Promise<boolean> {
      const patch: Partial<ProodDatabase["scheduled_jobs"]> = {
        lease_owner: null,
        lease_token: null,
        lease_expires_at: input.deferUntilIso ?? null,
        updated_at: input.updatedAt,
      };
      if (input.nextRunAt !== undefined) {
        patch.next_run_at = input.nextRunAt;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set(patch)
            .where("id", "=", input.id)
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(row);
    },

    async insertRunSlotIfAbsent(
      input: CreateScheduledJobRunInput,
    ): Promise<ScheduledJobRunRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("scheduled_job_runs")
            .values({
              id: input.id,
              job_id: input.jobId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              slot_key: input.slotKey,
              scheduled_for: input.scheduledFor,
              status: input.status,
              worker_id: input.workerId,
              result_json: input.resultJson,
              started_at: input.startedAt,
              finished_at: input.finishedAt,
            })
            .onConflict((oc) => oc.columns(["job_id", "slot_key"]).doNothing())
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRunRow(row) : null;
    },

    async updateRunResult(input): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("scheduled_job_runs")
            .set({
              status: input.status,
              result_json: input.resultJson,
              finished_at: input.finishedAt,
            })
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },

    async listRunsByJob(
      jobId: ScheduledJobId,
      limit = 50,
    ): Promise<ScheduledJobRunRecord[]> {
      const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_job_runs")
            .selectAll()
            .where("job_id", "=", jobId)
            .orderBy("started_at", "desc")
            .orderBy("id", "desc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRunRow);
    },

    async getStats(nowIso: string): Promise<ScheduledJobStats> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .select([
              sql<number>`COUNT(*)`.as("total"),
              sql<number>`COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0)`.as(
                "enabled",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso} THEN 1 ELSE 0 END), 0)`.as(
                "leased",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ${nowIso} AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso}) THEN 1 ELSE 0 END), 0)`.as(
                "due",
              ),
            ])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return {
        total: Number(row?.total ?? 0),
        enabled: Number(row?.enabled ?? 0),
        due: Number(row?.due ?? 0),
        leased: Number(row?.leased ?? 0),
      };
    },

    async purgeRunsBefore(beforeIso: string, limit = 1000): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const ids = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_job_runs")
            .select("id")
            .where("started_at", "<", beforeIso)
            // Preserve `due_overdue:<taskId>:<dueOn>` deduplication markers
            // while the referenced task remains open and eligible for
            // `due_overdue`, so purging run history never re-fires overdue alerts.
            .where(
              sql<boolean>`NOT (
                scheduled_job_runs.slot_key LIKE 'due_overdue:%'
                AND EXISTS (
                  SELECT 1
                  FROM tasks t
                  LEFT JOIN project_statuses s ON s.id = t.status_id
                  WHERE t.deleted_at IS NULL
                    AND t.completed_at IS NULL
                    AND t.due_on IS NOT NULL
                    AND (s.category IS NULL OR s.category <> 'done')
                    AND scheduled_job_runs.slot_key = ('due_overdue:' || t.id || ':' || t.due_on)
                )
              )`,
            )
            .orderBy("started_at", "asc")
            .orderBy("id", "asc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE).map((r) => r.id);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("scheduled_job_runs")
              .where("id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows ?? 0);
      }
      return deleted;
    },
  };

  const mapPublishedRuleRevisionRow = (
    row: ProodDatabase["published_rule_revisions"],
  ): PublishedRuleRevisionRecord => ({
    id: row.id as PublishedRuleRevisionId,
    workspaceId: row.workspace_id as WorkspaceId,
    ruleId: row.rule_id,
    revision: Number(row.revision),
    schemaKind: row.schema_kind as PublishedRuleSchemaKind,
    definitionJson: row.definition_json,
    contentDigest: row.content_digest,
    testsJson: row.tests_json,
    publishedBy: row.published_by as UserId,
    publishedAt: row.published_at,
  });

  const publishedRules: PublishedRuleRepository = {
    async lockForPublish(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<void> {
      if (driver === "postgres") {
        await runQuery(
          () =>
            sql`SELECT pg_advisory_xact_lock(hashtext(${workspaceId}), hashtext(${ruleId}))`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      }
    },

    async insertIfAbsent(
      input: CreatePublishedRuleRevisionInput,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("published_rule_revisions")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              rule_id: input.ruleId,
              revision: input.revision,
              schema_kind: input.schemaKind,
              definition_json: input.definitionJson,
              content_digest: input.contentDigest,
              tests_json: input.testsJson,
              published_by: input.publishedBy,
              published_at: input.publishedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "rule_id", "revision"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async findByWorkspaceAndKey(
      workspaceId: WorkspaceId,
      ruleId: string,
      revision: number,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .where("revision", "=", revision)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async findLatestByWorkspaceAndRuleId(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .orderBy("revision", "desc")
            .limit(1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async listByWorkspaceAndRuleId(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<PublishedRuleRevisionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .orderBy("revision", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapPublishedRuleRevisionRow);
    },
  };

  const mapNotificationPreferencesRow = (
    row: ProodDatabase["user_notification_preferences"],
  ): UserNotificationPreferencesRecord => {
    let parsedKinds: unknown = null;
    try {
      parsedKinds = JSON.parse(row.kinds_json);
    } catch {
      parsedKinds = null;
    }
    return {
      workspaceId: row.workspace_id as WorkspaceId,
      userId: row.user_id as UserId,
      deliveryMode: row.delivery_mode as EmailDeliveryMode,
      digestHour: Number(row.digest_hour),
      contentPolicy: row.content_policy as EmailContentPolicy,
      enabledKinds: normalizeEmailNotificationKinds(parsedKinds),
      bouncedAt: row.bounced_at,
      bounceReason: row.bounce_reason,
      bounceCount: Number(row.bounce_count),
      deliveryStopped: Number(row.delivery_stopped) === 1,
      updatedAt: row.updated_at,
    };
  };

  const mapEmailNotificationRow = (
    row: ProodDatabase["email_notifications"],
  ): EmailNotificationRecord => ({
    id: row.id as EmailNotificationId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: (row.project_id as ProjectId | null) ?? null,
    recipientUserId: row.recipient_user_id as UserId,
    kind: row.kind as EmailNotificationKind,
    sourceEventId: row.source_event_id,
    dedupeKey: row.dedupe_key,
    taskId: (row.task_id as TaskPublicId | null) ?? null,
    commentId: row.comment_id,
    approvalId: row.approval_id,
    payloadJson: row.payload_json,
    deliveryStatus: row.delivery_status as EmailDeliveryStatus,
    suppressionReason:
      (row.suppression_reason as EmailSuppressionReason | null) ?? null,
    attempts: Number(row.attempts),
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at,
    nextAttemptAt: row.next_attempt_at,
    sentAt: row.sent_at,
    messageId: row.message_id,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const notifications: NotificationRepository = {
    async findPreferences(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<UserNotificationPreferencesRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("user_notification_preferences")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapNotificationPreferencesRow(row) : null;
    },

    async findPreferencesForUpdate(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<UserNotificationPreferencesRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("user_notification_preferences")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapNotificationPreferencesRow(row) : null;
    },

    async upsertPreferences(
      input: UpsertNotificationPreferencesInput,
    ): Promise<UserNotificationPreferencesRecord> {
      const kindsJson = JSON.stringify(input.enabledKinds);
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_notification_preferences")
            .values({
              workspace_id: input.workspaceId,
              user_id: input.userId,
              delivery_mode: input.deliveryMode,
              digest_hour: input.digestHour,
              content_policy: input.contentPolicy,
              kinds_json: kindsJson,
              bounced_at: input.bouncedAt ?? null,
              bounce_reason: input.bounceReason ?? null,
              bounce_count: input.bounceCount ?? 0,
              delivery_stopped: input.deliveryStopped ? 1 : 0,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "user_id"]).doUpdateSet({
                delivery_mode: input.deliveryMode,
                digest_hour: input.digestHour,
                content_policy: input.contentPolicy,
                kinds_json: kindsJson,
                ...(input.bouncedAt !== undefined
                  ? { bounced_at: input.bouncedAt }
                  : {}),
                ...(input.bounceReason !== undefined
                  ? { bounce_reason: input.bounceReason }
                  : {}),
                ...(input.bounceCount !== undefined
                  ? { bounce_count: input.bounceCount }
                  : {}),
                delivery_stopped: input.deliveryStopped ? 1 : 0,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapNotificationPreferencesRow(row);
    },

    async recordBounce(input): Promise<UserNotificationPreferencesRecord> {
      const safeReason = input.reason.slice(0, 500);
      const initialStopped =
        input.permanent || 1 >= input.maxSoftBounces ? 1 : 0;
      const permanentFlag = input.permanent ? 1 : 0;
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_notification_preferences")
            .values({
              workspace_id: input.workspaceId,
              user_id: input.userId,
              delivery_mode: DEFAULT_EMAIL_DELIVERY_MODE,
              digest_hour: DEFAULT_EMAIL_DIGEST_HOUR,
              content_policy: DEFAULT_EMAIL_CONTENT_POLICY,
              kinds_json: JSON.stringify(DEFAULT_EMAIL_NOTIFICATION_KINDS),
              bounced_at: input.bouncedAt,
              bounce_reason: safeReason,
              bounce_count: 1,
              delivery_stopped: initialStopped,
              updated_at: input.bouncedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "user_id"]).doUpdateSet({
                bounced_at: input.bouncedAt,
                bounce_reason: safeReason,
                bounce_count: sql<number>`user_notification_preferences.bounce_count + 1`,
                delivery_stopped: sql<number>`CASE WHEN ${permanentFlag} = 1 OR user_notification_preferences.bounce_count + 1 >= ${input.maxSoftBounces} OR user_notification_preferences.delivery_stopped = 1 THEN 1 ELSE 0 END`,
                updated_at: input.bouncedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapNotificationPreferencesRow(row);
    },

    async resetBounce(input): Promise<UserNotificationPreferencesRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_notification_preferences")
            .values({
              workspace_id: input.workspaceId,
              user_id: input.userId,
              delivery_mode: DEFAULT_EMAIL_DELIVERY_MODE,
              digest_hour: DEFAULT_EMAIL_DIGEST_HOUR,
              content_policy: DEFAULT_EMAIL_CONTENT_POLICY,
              kinds_json: JSON.stringify(DEFAULT_EMAIL_NOTIFICATION_KINDS),
              bounced_at: null,
              bounce_reason: null,
              bounce_count: 0,
              delivery_stopped: 0,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "user_id"]).doUpdateSet({
                bounced_at: null,
                bounce_reason: null,
                bounce_count: 0,
                delivery_stopped: 0,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapNotificationPreferencesRow(row);
    },

    async enqueueIfAbsent(
      input: EnqueueEmailNotificationInput,
    ): Promise<EmailNotificationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("email_notifications")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              recipient_user_id: input.recipientUserId,
              kind: input.kind,
              source_event_id: input.sourceEventId,
              dedupe_key: input.dedupeKey,
              task_id: input.taskId,
              comment_id: input.commentId,
              approval_id: input.approvalId,
              payload_json: input.payloadJson,
              delivery_status: input.deliveryStatus,
              suppression_reason: null,
              attempts: 0,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              next_attempt_at: input.nextAttemptAt,
              sent_at: null,
              message_id: null,
              last_error: null,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "dedupe_key"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapEmailNotificationRow(row) : null;
    },

    async claimNextImmediateBatch(input): Promise<EmailNotificationRecord[]> {
      const limit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
      const candidates = await runQuery(
        () => {
          let query = executor
            .selectFrom("email_notifications")
            .select(["id"])
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("delivery_status", "=", "pending"),
                  eb("next_attempt_at", "<=", input.nowIso),
                ]),
                eb.and([
                  eb("delivery_status", "=", "leased"),
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", input.nowIso),
                ]),
              ]),
            )
            .orderBy("next_attempt_at", "asc")
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      if (candidates.length === 0) {
        return [];
      }
      const ids = candidates.map((c) => c.id);
      const updated = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "leased",
              lease_owner: input.workerId,
              lease_token: input.leaseToken,
              lease_expires_at: input.leaseExpiresAt,
              attempts: sql<number>`attempts + 1`,
              updated_at: input.nowIso,
            })
            .where("id", "in", ids)
            .where((eb) =>
              eb.or([
                eb("delivery_status", "=", "pending"),
                eb.and([
                  eb("delivery_status", "=", "leased"),
                  eb("lease_expires_at", "<=", input.nowIso),
                ]),
              ]),
            )
            .returningAll()
            .execute(),
        mapError,
        assertActive,
      );
      return updated
        .map(mapEmailNotificationRow)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },

    async claimNextDueDigestGroup(input): Promise<EmailNotificationRecord[]> {
      const limit = Math.max(1, Math.min(100, Math.trunc(input.limit)));
      let seed: { workspace_id: string; recipient_user_id: string } | undefined;

      if (driver === "postgres") {
        // Serialize digest claiming per (workspace_id, recipient_user_id) via
        // non-blocking transaction advisory lock so concurrent PostgreSQL
        // workers never split a single user's digest into multiple emails.
        const candidates = await runQuery(
          () =>
            executor
              .selectFrom("email_notifications")
              .select(["workspace_id", "recipient_user_id"])
              .where("delivery_status", "=", "digest_pending")
              .where("next_attempt_at", "<=", input.nowIso)
              .where((eb) =>
                eb.or([
                  eb("lease_expires_at", "is", null),
                  eb("lease_expires_at", "<=", input.nowIso),
                ]),
              )
              .groupBy(["workspace_id", "recipient_user_id"])
              .orderBy(sql`MIN(next_attempt_at)`, "asc")
              .orderBy("workspace_id", "asc")
              .orderBy("recipient_user_id", "asc")
              .limit(20)
              .execute(),
          mapError,
          assertActive,
        );
        for (const candidate of candidates) {
          const lockKey = `digest:${candidate.workspace_id}:${candidate.recipient_user_id}`;
          const lockRow = await runQuery(
            () =>
              sql<{ locked: boolean }>`SELECT pg_try_advisory_xact_lock(hashtext(${lockKey}), hashtext(${candidate.recipient_user_id})) AS locked`.execute(
                executor,
              ),
            mapError,
            assertActive,
          );
          if (lockRow.rows[0]?.locked) {
            seed = candidate;
            break;
          }
        }
      } else {
        seed = await runQuery(
          () =>
            executor
              .selectFrom("email_notifications")
              .select(["workspace_id", "recipient_user_id"])
              .where("delivery_status", "=", "digest_pending")
              .where("next_attempt_at", "<=", input.nowIso)
              .where((eb) =>
                eb.or([
                  eb("lease_expires_at", "is", null),
                  eb("lease_expires_at", "<=", input.nowIso),
                ]),
              )
              .orderBy("next_attempt_at", "asc")
              .orderBy("created_at", "asc")
              .orderBy("id", "asc")
              .limit(1)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
      }

      if (!seed) {
        return [];
      }
      const groupRows = await runQuery(
        () => {
          let query = executor
            .selectFrom("email_notifications")
            .select(["id"])
            .where("workspace_id", "=", seed.workspace_id)
            .where("recipient_user_id", "=", seed.recipient_user_id)
            .where("delivery_status", "=", "digest_pending")
            .where("next_attempt_at", "<=", input.nowIso)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      if (groupRows.length === 0) {
        return [];
      }
      const ids = groupRows.map((r) => r.id);
      const updated = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              lease_owner: input.workerId,
              lease_token: input.leaseToken,
              lease_expires_at: input.leaseExpiresAt,
              attempts: sql<number>`attempts + 1`,
              updated_at: input.nowIso,
            })
            .where("id", "in", ids)
            .where("delivery_status", "=", "digest_pending")
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .returningAll()
            .execute(),
        mapError,
        assertActive,
      );
      return updated
        .map(mapEmailNotificationRow)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    },

    async renewLease(input): Promise<EmailNotificationId[]> {
      if (input.ids.length === 0) {
        return [];
      }
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              lease_expires_at: input.leaseExpiresAt,
              updated_at: input.updatedAt,
            })
            .where("id", "in", [...input.ids])
            .where("lease_token", "=", input.leaseToken)
            .where("delivery_status", "in", ["leased", "digest_pending"])
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => r.id as EmailNotificationId);
    },

    async suppressByTaskIds(input): Promise<EmailNotificationRecord[]> {
      const uniqueIds = Array.from(new Set(input.taskIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const allUpdated: EmailNotificationRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("email_notifications")
              .set({
                delivery_status: "suppressed",
                suppression_reason: input.reason,
                lease_owner: null,
                lease_token: null,
                lease_expires_at: null,
                updated_at: input.updatedAt,
              })
              .where("workspace_id", "=", input.workspaceId)
              .where("task_id", "in", chunk)
              .where("delivery_status", "in", [
                "pending",
                "digest_pending",
                "leased",
              ])
              .returningAll()
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          allUpdated.push(mapEmailNotificationRow(row));
        }
      }
      return allUpdated;
    },

    async reschedulePendingForUser(input): Promise<number> {
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: input.toStatus,
              next_attempt_at: input.nextAttemptAt,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: input.updatedAt,
            })
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.userId)
            .where("delivery_status", "=", input.fromStatus)
            .where((eb) =>
              eb.or([
                eb("lease_token", "is", null),
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.updatedAt),
              ]),
            )
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async listDigestPendingUsersByWorkspace(
      workspaceId: WorkspaceId,
      nowIso: string,
    ): Promise<UserId[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("email_notifications")
            .select("recipient_user_id")
            .distinct()
            .where("workspace_id", "=", workspaceId)
            .where("delivery_status", "=", "digest_pending")
            .where((eb) =>
              eb.or([
                eb("lease_token", "is", null),
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", nowIso),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => r.recipient_user_id as UserId);
    },

    async deferLeasedToDigest(input): Promise<number> {
      if (input.ids.length === 0) {
        return 0;
      }
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "digest_pending",
              next_attempt_at: input.nextAttemptAt,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              attempts: sql<number>`CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END`,
              updated_at: input.updatedAt,
            })
            .where("id", "in", [...input.ids])
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async markSent(input): Promise<number> {
      if (input.ids.length === 0) {
        return 0;
      }
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "sent",
              sent_at: input.sentAt,
              message_id: input.messageId,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              last_error: null,
              updated_at: input.updatedAt,
            })
            .where("id", "in", [...input.ids])
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async markSuppressed(input): Promise<number> {
      if (input.ids.length === 0) {
        return 0;
      }
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "suppressed",
              suppression_reason: input.reason,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: input.updatedAt,
            })
            .where("id", "in", [...input.ids])
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async markRetryOrFailed(input): Promise<number> {
      if (input.ids.length === 0) {
        return 0;
      }
      const nextStatus: EmailDeliveryStatus = input.bounced
        ? "bounced"
        : input.terminal
          ? "failed"
          : input.digestMode
            ? "digest_pending"
            : "pending";
      const rows = await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: nextStatus,
              next_attempt_at: input.nextAttemptAt,
              last_error: input.lastError.slice(0, 500),
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: input.updatedAt,
            })
            .where("id", "in", [...input.ids])
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async listByRecipient(
      workspaceId: WorkspaceId,
      userId: UserId,
      limit = 50,
    ): Promise<EmailNotificationRecord[]> {
      const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("email_notifications")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("recipient_user_id", "=", userId)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapEmailNotificationRow);
    },

    async getQueueStats(nowIso: string): Promise<EmailNotificationStats> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("email_notifications")
            .select([
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'pending' OR (delivery_status = 'leased' AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})) THEN 1 ELSE 0 END), 0)`.as(
                "pending",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'digest_pending' AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso}) THEN 1 ELSE 0 END), 0)`.as(
                "digest_pending",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN (delivery_status = 'leased' OR delivery_status = 'digest_pending') AND lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso} THEN 1 ELSE 0 END), 0)`.as(
                "leased",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'sent' THEN 1 ELSE 0 END), 0)`.as(
                "sent",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'suppressed' THEN 1 ELSE 0 END), 0)`.as(
                "suppressed",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END), 0)`.as(
                "failed",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN delivery_status = 'bounced' THEN 1 ELSE 0 END), 0)`.as(
                "bounced",
              ),
            ])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return {
        pending: Number(row?.pending ?? 0),
        digestPending: Number(row?.digest_pending ?? 0),
        leased: Number(row?.leased ?? 0),
        sent: Number(row?.sent ?? 0),
        suppressed: Number(row?.suppressed ?? 0),
        failed: Number(row?.failed ?? 0),
        bounced: Number(row?.bounced ?? 0),
      };
    },

    async purgeTerminalBefore(
      beforeIso: string,
      limit = 1000,
    ): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const ids = await runQuery(
        () =>
          executor
            .selectFrom("email_notifications")
            .select("id")
            .where("delivery_status", "in", [
              "sent",
              "suppressed",
              "failed",
              "bounced",
            ])
            .where("updated_at", "<", beforeIso)
            .orderBy("updated_at", "asc")
            .orderBy("id", "asc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE).map((r) => r.id);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("email_notifications")
              .where("id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows ?? 0);
      }
      return deleted;
    },
  };

  function parseAiModelsJson(raw: string): AiModelsConfig {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    const out: Partial<Record<AiPurpose, string>> = {};
    for (const key of [
      "task_summary",
      "note_draft",
      "search_assist",
      "automation_rule_draft",
    ] as const) {
      const value = obj[key];
      if (typeof value === "string" && value.trim().length > 0) {
        out[key] = value.trim();
      }
    }
    return out;
  }

  function toNullableNumber(value: number | string | null | undefined): number | null {
    if (value === null || value === undefined) {
      return null;
    }
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  function mapWorkspaceAiSettingsRow(
    row: WorkspaceAiSettingsTable,
  ): WorkspaceAiSettingsRecord {
    return {
      workspaceId: row.workspace_id as WorkspaceId,
      enabled: Number(row.enabled) === 1,
      providerKind: row.provider_kind as AiProviderKind,
      baseUrl: row.base_url,
      apiKeyEncrypted: row.api_key_encrypted,
      apiKeyLast4: row.api_key_last4,
      models: parseAiModelsJson(row.models_json),
      monthlyBudgetMicros: toNullableNumber(row.monthly_budget_micros),
      monthlyTokenLimit: toNullableNumber(row.monthly_token_limit),
      timeoutMs: Number(row.timeout_ms),
      updatedBy: (row.updated_by as UserId | null) ?? null,
      updatedAt: row.updated_at,
    };
  }

  function mapAiProposalRow(row: AiProposalTable): AiProposalRecord {
    return {
      id: row.id as AiProposalId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: (row.project_id as ProjectId | null) ?? null,
      actorUserId: row.actor_user_id as UserId,
      purpose: row.purpose as AiPurpose,
      sourceType: row.source_type as AiTargetType,
      sourceId: row.source_id,
      title: row.title,
      contentJson: row.content_json,
      status: row.status as AiProposalStatus,
      savedNoteId: (row.saved_note_id as NoteId | null) ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapAiExecutionLogRow(row: AiExecutionLogTable): AiExecutionLogRecord {
    return {
      id: row.id as AiExecutionId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: (row.project_id as ProjectId | null) ?? null,
      actorUserId: row.actor_user_id as UserId,
      purpose: row.purpose as AiPurpose,
      model: row.model,
      targetType: row.target_type as AiTargetType,
      targetId: row.target_id,
      outcome: row.outcome as AiExecutionOutcome,
      promptTokens: Number(row.prompt_tokens),
      completionTokens: Number(row.completion_tokens),
      totalTokens: Number(row.total_tokens),
      estimatedCostMicros: Number(row.estimated_cost_micros),
      resultNoteId: (row.result_note_id as NoteId | null) ?? null,
      resultProposalId: (row.result_proposal_id as AiProposalId | null) ?? null,
      errorCode: row.error_code,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
    };
  }

  const ai: AiRepository = {
    async findSettings(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceAiSettingsRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_ai_settings")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapWorkspaceAiSettingsRow(row) : null;
    },

    async findSettingsForUpdate(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceAiSettingsRecord | null> {
      if (driver === "postgres") {
        // Lock the parent workspace row first so concurrent settings upserts
        // and budget reservations serialize even before a settings row exists.
        await runQuery(
          () =>
            executor
              .selectFrom("workspaces")
              .select("id")
              .where("id", "=", workspaceId)
              .forUpdate()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
      }
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("workspace_ai_settings")
            .selectAll()
            .where("workspace_id", "=", workspaceId);
          return (
            driver === "postgres" ? base.forUpdate() : base
          ).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapWorkspaceAiSettingsRow(row) : null;
    },

    async upsertSettings(
      input: UpsertWorkspaceAiSettingsInput,
    ): Promise<WorkspaceAiSettingsRecord> {
      const normalizedModels: Partial<Record<AiPurpose, string>> = {};
      for (const key of [
        "task_summary",
        "note_draft",
        "search_assist",
        "automation_rule_draft",
      ] as const) {
        const value = input.models[key];
        if (typeof value === "string" && value.trim().length > 0) {
          normalizedModels[key] = value.trim();
        }
      }
      const modelsJson = JSON.stringify(normalizedModels);
      await runQuery(
        () =>
          executor
            .insertInto("workspace_ai_settings")
            .values({
              workspace_id: input.workspaceId,
              enabled: input.enabled ? 1 : 0,
              provider_kind: input.providerKind,
              base_url: input.baseUrl,
              api_key_encrypted: input.apiKeyEncrypted,
              api_key_last4: input.apiKeyLast4,
              models_json: modelsJson,
              monthly_budget_micros: input.monthlyBudgetMicros,
              monthly_token_limit: input.monthlyTokenLimit,
              timeout_ms: input.timeoutMs,
              updated_by: input.updatedBy,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.column("workspace_id").doUpdateSet({
                enabled: input.enabled ? 1 : 0,
                provider_kind: input.providerKind,
                base_url: input.baseUrl,
                api_key_encrypted: input.apiKeyEncrypted,
                api_key_last4: input.apiKeyLast4,
                models_json: modelsJson,
                monthly_budget_micros: input.monthlyBudgetMicros,
                monthly_token_limit: input.monthlyTokenLimit,
                timeout_ms: input.timeoutMs,
                updated_by: input.updatedBy,
                updated_at: input.updatedAt,
              }),
            )
            .execute(),
        mapError,
        assertActive,
      );
      return {
        workspaceId: input.workspaceId,
        enabled: input.enabled,
        providerKind: input.providerKind,
        baseUrl: input.baseUrl,
        apiKeyEncrypted: input.apiKeyEncrypted,
        apiKeyLast4: input.apiKeyLast4,
        models: normalizedModels,
        monthlyBudgetMicros: input.monthlyBudgetMicros,
        monthlyTokenLimit: input.monthlyTokenLimit,
        timeoutMs: input.timeoutMs,
        updatedBy: input.updatedBy,
        updatedAt: input.updatedAt,
      };
    },

    async createProposal(
      input: CreateAiProposalInput,
    ): Promise<AiProposalRecord> {
      const row: AiProposalTable = {
        id: input.id,
        workspace_id: input.workspaceId,
        project_id: input.projectId,
        actor_user_id: input.actorUserId,
        purpose: input.purpose,
        source_type: input.sourceType,
        source_id: input.sourceId,
        title: input.title,
        content_json: input.contentJson,
        status: input.status,
        saved_note_id: input.savedNoteId,
        created_at: input.createdAt,
        updated_at: input.createdAt,
      };
      await runQuery(
        () => executor.insertInto("ai_proposals").values(row).execute(),
        mapError,
        assertActive,
      );
      return mapAiProposalRow(row);
    },

    async listProposals(input: {
      workspaceId: WorkspaceId;
      actorUserId?: UserId;
      allowedProjectIds?: readonly ProjectId[];
      before?: { readonly createdAt: string; readonly id: AiProposalId };
      limit?: number;
    }): Promise<AiProposalRecord[]> {
      const capped = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("ai_proposals")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId);
          if (input.actorUserId !== undefined) {
            query = query.where("actor_user_id", "=", input.actorUserId);
          }
          if (input.before !== undefined) {
            const { createdAt, id } = input.before;
            query = query.where((eb) =>
              eb.or([
                eb("created_at", "<", createdAt),
                eb.and([eb("created_at", "=", createdAt), eb("id", "<", id)]),
              ]),
            );
          }
          if (input.allowedProjectIds !== undefined) {
            const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));
            if (uniqueAllowed.length === 0) {
              query = query.where("project_id", "is", null);
            } else {
              const chunks: ProjectId[][] = [];
              for (
                let i = 0;
                i < uniqueAllowed.length;
                i += IN_CLAUSE_BATCH_SIZE
              ) {
                chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
              }
              query = query.where((eb) =>
                eb.or([
                  eb("project_id", "is", null),
                  ...chunks.map((chunk) => eb("project_id", "in", chunk)),
                ]),
              );
            }
          }
          return query
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(capped)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapAiProposalRow);
    },

    async createExecutionLog(
      input: CreateAiExecutionLogInput,
    ): Promise<AiExecutionLogRecord> {
      const row: AiExecutionLogTable = {
        id: input.id,
        workspace_id: input.workspaceId,
        project_id: input.projectId,
        actor_user_id: input.actorUserId,
        purpose: input.purpose,
        model: input.model,
        target_type: input.targetType,
        target_id: input.targetId,
        outcome: input.outcome,
        prompt_tokens: input.promptTokens,
        completion_tokens: input.completionTokens,
        total_tokens: input.totalTokens,
        estimated_cost_micros: input.estimatedCostMicros,
        result_note_id: input.resultNoteId,
        result_proposal_id: input.resultProposalId,
        error_code: input.errorCode,
        lease_expires_at: input.leaseExpiresAt ?? null,
        created_at: input.createdAt,
      };
      await runQuery(
        () => executor.insertInto("ai_execution_logs").values(row).execute(),
        mapError,
        assertActive,
      );
      return mapAiExecutionLogRow(row);
    },

    async finalizeExecutionLog(
      input: FinalizeAiExecutionLogInput,
    ): Promise<AiExecutionLogRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("ai_execution_logs")
            .set({
              model: input.model,
              outcome: input.outcome,
              prompt_tokens: input.promptTokens,
              completion_tokens: input.completionTokens,
              total_tokens: input.totalTokens,
              estimated_cost_micros: input.estimatedCostMicros,
              result_note_id: input.resultNoteId,
              result_proposal_id: input.resultProposalId,
              error_code: input.errorCode,
              lease_expires_at: null,
            })
            .where("id", "=", input.id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapAiExecutionLogRow(row) : null;
    },

    async countActiveInFlight(
      workspaceId: WorkspaceId,
      nowIso: string,
    ): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select([sql<number>`COUNT(*)`.as("cnt")])
            .where("workspace_id", "=", workspaceId)
            .where("outcome", "=", "in_progress")
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", ">", nowIso),
              ]),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },

    async listExecutionLogs(input: {
      workspaceId: WorkspaceId;
      actorUserId?: UserId;
      allowedProjectIds?: readonly ProjectId[];
      limit?: number;
    }): Promise<AiExecutionLogRecord[]> {
      const capped = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("ai_execution_logs")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId);
          if (input.actorUserId !== undefined) {
            query = query.where("actor_user_id", "=", input.actorUserId);
          }
          if (input.allowedProjectIds !== undefined) {
            const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));
            if (uniqueAllowed.length === 0) {
              query = query.where("project_id", "is", null);
            } else {
              const chunks: ProjectId[][] = [];
              for (
                let i = 0;
                i < uniqueAllowed.length;
                i += IN_CLAUSE_BATCH_SIZE
              ) {
                chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
              }
              query = query.where((eb) =>
                eb.or([
                  eb("project_id", "is", null),
                  ...chunks.map((chunk) => eb("project_id", "in", chunk)),
                ]),
              );
            }
          }
          return query
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(capped)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapAiExecutionLogRow);
    },

    async getUsageTotalsSince(
      workspaceId: WorkspaceId,
      sinceIso: string,
    ): Promise<AiUsageTotals> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select([
              sql<number>`COALESCE(SUM(total_tokens), 0)`.as("total_tokens"),
              sql<number>`COALESCE(SUM(estimated_cost_micros), 0)`.as(
                "estimated_cost_micros",
              ),
              sql<number>`COUNT(*)`.as("execution_count"),
            ])
            .where("workspace_id", "=", workspaceId)
            .where("created_at", ">=", sinceIso)
            .where((eb) =>
              eb.or([
                eb("outcome", "=", "succeeded"),
                eb("total_tokens", ">", 0),
                eb("estimated_cost_micros", ">", 0),
              ]),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return {
        totalTokens: Number(row?.total_tokens ?? 0),
        estimatedCostMicros: Number(row?.estimated_cost_micros ?? 0),
        executionCount: Number(row?.execution_count ?? 0),
      };
    },

    async getExecutionStats(nowIso: string): Promise<AiExecutionStats> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select([
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'in_progress' AND (lease_expires_at IS NULL OR lease_expires_at > ${nowIso}) THEN 1 ELSE 0 END), 0)`.as(
                "in_flight",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso} THEN 1 ELSE 0 END), 0)`.as(
                "expired_in_flight",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'succeeded' THEN 1 ELSE 0 END), 0)`.as(
                "succeeded",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END), 0)`.as(
                "failed",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'denied' THEN 1 ELSE 0 END), 0)`.as(
                "denied",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'budget_exceeded' THEN 1 ELSE 0 END), 0)`.as(
                "budget_exceeded",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END), 0)`.as(
                "timeout",
              ),
              sql<number>`COALESCE(SUM(total_tokens), 0)`.as("total_tokens"),
              sql<number>`COALESCE(SUM(estimated_cost_micros), 0)`.as(
                "estimated_cost_micros",
              ),
            ])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return {
        inFlight: Number(row?.in_flight ?? 0),
        expiredInFlight: Number(row?.expired_in_flight ?? 0),
        succeeded: Number(row?.succeeded ?? 0),
        failed: Number(row?.failed ?? 0),
        denied: Number(row?.denied ?? 0),
        budgetExceeded: Number(row?.budget_exceeded ?? 0),
        timeout: Number(row?.timeout ?? 0),
        totalTokens: Number(row?.total_tokens ?? 0),
        estimatedCostMicros: Number(row?.estimated_cost_micros ?? 0),
      };
    },

    async purgeExecutionLogsBefore(
      beforeIso: string,
      limit = 1000,
    ): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const ids = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select("id")
            .where("outcome", "!=", "in_progress")
            .where("created_at", "<", beforeIso)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE).map((r) => r.id);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("ai_execution_logs")
              .where("id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows ?? 0);
      }
      return deleted;
    },

    async purgeProposalsBefore(
      beforeIso: string,
      limit = 1000,
    ): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const ids = await runQuery(
        () =>
          executor
            .selectFrom("ai_proposals")
            .select("id")
            .where("updated_at", "<", beforeIso)
            .orderBy("updated_at", "asc")
            .orderBy("id", "asc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE).map((r) => r.id);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("ai_proposals")
              .where("id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows ?? 0);
      }
      return deleted;
    },
  };

  return {
    automation,
    schedules,
    publishedRules,
    notifications,
    ai,
    driver,
    workspaces,
    workspaceSettings,
    users,
    userUiPreferences,
    memberships,
    projects,
    statuses,
    projectViewTabs,
    tasks,
    taskDependencies,
    taskComments,
    taskTimeline,
    taskApprovals,
    approvalPolicies,
    approvalOperations,
    workflowApprovals,
    workflowDeliveries,
    workflowCommands,
    inboxItems,
    dashboard,
    issueKeys,
    outbox,
    idempotency,
    realtimeEvents,
    instanceSettings,
    bootstrapTokens,
    workspaceInvitations,
    passwordResetTokens,
    attachments,
    notes,
  };
}
