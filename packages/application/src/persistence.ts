import type {
  CsvExportFormat,
  CsvExportJobStatus,
  DbDriverKind,
  PersonalTaskPriority,
  ProjectFileStatusFilter,
  ProjectFileTypeFilter,
  ProjectViewLayoutDto,
  ProjectViewTabFilterDto,
  WorkspaceMembershipSummary,
} from "@prood/contracts";
import type {
  ActorType,
  AiExecutionId,
  AiExecutionOutcome,
  AiModelsConfig,
  AiProposalId,
  AiProposalStatus,
  AiProviderKind,
  AiPurpose,
  ApprovalDelegationId,
  ApprovalOperationId,
  ApprovalOperationState,
  ApprovalSnapshotId,
  AttachmentId,
  AttachmentOwnerType,
  AttachmentUploadStatus,
  AvatarColor,
  BootstrapTokenId,
  CsvExportId,
  CustomFieldId,
  CustomFieldOptionDefinition,
  CustomFieldOptionId,
  CustomFieldOptionColor,
  CustomFieldType,
  CycleId,
  EmailContentPolicy,
  EmailDeliveryMode,
  EmailDeliveryStatus,
  EmailNotificationId,
  EmailNotificationKind,
  EmailNotificationKindsConfig,
  EmailSuppressionReason,
  EventChannel,
  EventId,
  EventOutcome,
  GithubLinkKind,
  GithubLinkState,
  GithubWebhookDeliveryId,
  GithubWebhookId,
  InboxItemId,
  InboxItemKind,
  TaskFollowerSource,
  TaskFollowerState,
  InAppNotificationKindsConfig,
  InvitationId,
  LocaleCode,
  MembershipId,
  NamespaceId,
  NoteId,
  NoteRevisionId,
  OutboxId,
  PasswordResetTokenId,
  PortfolioColor,
  PortfolioId,
  ProjectColor,
  ProjectCycleStatus,
  ProjectHealthStatus,
  ProjectId,
  ProjectKind,
  ProjectMessageId,
  ProjectMessageReplyId,
  ProjectRole,
  ProjectTemplateId,
  ProjectViewKind,
  ProjectViewTabId,
  ProjectTabLayout,
  ProjectVisibility,
  PublishedRuleRevisionId,
  RecurrenceEndMode,
  RecurrenceFrequency,
  ResolvedTaskFilter,
  ScheduledJobId,
  ScheduledJobKind,
  ScheduledJobRunId,
  ScheduledJobRunStatus,
  ScheduleMisfirePolicy,
  SectionId,
  SignupMode,
  StatusCategory,
  StatusId,
  SupportedUiLocale,
  TaskApprovalAnswerId,
  TaskApprovalId,
  TaskTemplateId,
  TaskApprovalReassignmentId,
  TaskApprovalReceiptId,
  TaskApprovalStatus,
  TaskCommentId,
  TaskDependencyId,
  TaskDueBucket,
  TaskGithubLinkId,
  TaskKind,
  TaskPublicId,
  TaskRecurrenceId,
  TaskTriageState,
  UiTheme,
  UserFavoriteTargetType,
  UserId,
  WorkflowApprovalAnswerValue,
  WorkflowApprovalMode,
  WorkflowApprovalReason,
  WorkflowApprovalReassignmentRecord,
  WorkflowApprovalResult,
  WorkflowApprovalSource,
  WorkflowCommandType,
  WorkflowDeliveryId,
  WorkflowOperationType,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";

export interface WorkspaceRecord {
  id: WorkspaceId;
  slug: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSettingsRecord {
  workspaceId: WorkspaceId;
  defaultLocale: LocaleCode;
  devProjectsEnabled: boolean;
  timezone: string;
  updatedAt: string;
}

export interface UserRecord {
  id: UserId;
  email: string;
  displayName: string;
  disabledAt: string | null;
  isInstanceAdmin: boolean;
  tokensValidAfter?: string | null;
  title?: string | null;
  department?: string | null;
  bio?: string | null;
  timezone?: string | null;
  avatarColor?: AvatarColor | null;
  oooEnabled?: boolean;
  oooStartsAt?: string | null;
  oooEndsAt?: string | null;
  oooMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateUserProfileInput {
  id: UserId;
  displayName?: string;
  title?: string | null;
  department?: string | null;
  bio?: string | null;
  timezone?: string | null;
  avatarColor?: AvatarColor | null;
  updatedAt: string;
}

export interface UpdateUserOutOfOfficeInput {
  id: UserId;
  oooEnabled: boolean;
  oooStartsAt: string | null;
  oooEndsAt: string | null;
  oooMessage: string | null;
  updatedAt: string;
}

export interface UserWorkspaceOooDelegationRecord {
  workspaceId: WorkspaceId;
  userId: UserId;
  delegationId: ApprovalDelegationId;
  updatedAt: string;
}

export interface AuthIdentityRecord {
  authProvider: string;
  authSubject: string;
  userId: UserId;
  createdAt: string;
}

export interface UserUiPreferencesRecord {
  userId: UserId;
  theme: UiTheme;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  locale: SupportedUiLocale | null;
  updatedAt: string;
}

export interface UpsertUserUiPreferencesInput {
  userId: UserId;
  theme: UiTheme;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  locale: SupportedUiLocale | null;
  updatedAt: string;
}

export interface WorkspaceMembershipRecord {
  id: MembershipId;
  workspaceId: WorkspaceId;
  userId: UserId;
  role: WorkspaceRole;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRecord {
  id: ProjectId;
  workspaceId: WorkspaceId;
  kind: ProjectKind;
  visibility: ProjectVisibility;
  name: string;
  description: string;
  color: ProjectColor | null;
  icon: string | null;
  projectStatus: ProjectHealthStatus | null;
  sourceTemplateId?: ProjectTemplateId | null;
  sourceTemplateVersion?: number | null;
  archivedAt: string | null;
  deletedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface UserFavoriteRecord {
  userId: UserId;
  workspaceId: WorkspaceId;
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
  position: number;
  createdAt: string;
}

export interface UserRecentItemRecord {
  userId: UserId;
  workspaceId: WorkspaceId;
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
  lastOpenedAt: string;
}

export interface ProjectMembershipRecord {
  id: MembershipId;
  projectId: ProjectId;
  userId: UserId;
  role: ProjectRole;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectStatusRecord {
  color?: CustomFieldOptionColor;
  fieldVersion?: number;
  fieldId?: CustomFieldId;
  optionId?: CustomFieldOptionId;
  id: StatusId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  category: StatusCategory;
  position: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectViewTabRecord {
  id: ProjectViewTabId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  viewKind: ProjectViewKind;
  filters: ProjectViewTabFilterDto;
  icon: string | null;
  layout: ProjectViewLayoutDto;
  position: number;
  isDefault: boolean;
  version: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectViewTabInput {
  id: ProjectViewTabId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  viewKind: ProjectViewKind;
  filters: ProjectViewTabFilterDto;
  icon?: string | null;
  layout?: ProjectViewLayoutDto;
  position: number;
  isDefault: boolean;
  createdBy: UserId | null;
  createdAt: string;
}

export interface UpdateProjectViewTabInput {
  id: ProjectViewTabId;
  name?: string;
  viewKind?: ProjectViewKind;
  filters?: ProjectViewTabFilterDto;
  icon?: string | null;
  layout?: ProjectViewLayoutDto;
  isDefault?: boolean;
  expectedVersion: number;
  updatedAt: string;
}

export type UpdateProjectViewTabResult =
  | { ok: true; record: ProjectViewTabRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export type DeleteProjectViewTabResult =
  | { ok: true; record: ProjectViewTabRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export interface ProjectSectionRecord {
  id: SectionId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  sortOrder: string;
  version: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreateProjectSectionInput {
  id: SectionId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  sortOrder: string;
  createdBy: UserId | null;
  createdAt: string;
}

export interface UpdateProjectSectionInput {
  name: string;
  expectedVersion: number;
  updatedAt: string;
}

export interface TaskRecord {
  version: number;
  subjectContentVersion?: number;
  id: TaskPublicId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  parentTaskId: TaskPublicId | null;
  statusId: StatusId | null;
  sectionId: SectionId | null;
  title: string;
  description: string;
  assigneeId: UserId | null;
  createdBy: UserId | null;
  workLogs?: import("@prood/contracts").TaskWorkEntry[];
  actualHours?: number | null;
  estimateHours?: number | null;
  startOn: string | null;
  dueOn: string | null;
  completedAt: string | null;
  position: number;
  sortOrder: string;
  taskKind: TaskKind;
  progress: number;
  cycleId: CycleId | null;
  triageState: TaskTriageState;
  triageSnoozedUntil: string | null;
  triageMergedIntoTaskId: TaskPublicId | null;
  triageDecidedBy: UserId | null;
  triageDecidedAt: string | null;
  deletedAt: string | null;
  deletedBatchId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDependencyRecord {
  id: TaskDependencyId;
  workspaceId: WorkspaceId;
  blockerTaskId: TaskPublicId;
  blockedTaskId: TaskPublicId;
  createdBy: UserId | null;
  createdAt: string;
}

export interface CreateTaskDependencyInput {
  id: TaskDependencyId;
  workspaceId: WorkspaceId;
  blockerTaskId: TaskPublicId;
  blockedTaskId: TaskPublicId;
  createdBy: UserId | null;
  createdAt: string;
}

export interface TaskCommentRecord {
  id: TaskCommentId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  authorUserId: UserId;
  body: string;
  mentionedUserIds: UserId[];
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreateTaskCommentInput {
  id: TaskCommentId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  authorUserId: UserId;
  body: string;
  mentionedUserIds: readonly UserId[];
  createdAt: string;
}

export type UpdateTaskCommentResult =
  | { ok: true; record: TaskCommentRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export interface TaskApprovalRecord {
  id: TaskApprovalId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  requestedBy: UserId;
  approverUserId: UserId | null;
  status: TaskApprovalStatus;
  requestNote: string;
  decisionNote: string;
  decidedBy: UserId | null;
  decidedAt: string | null;
  version: number;
  source?: WorkflowApprovalSource;
  operationId?: string | null;
  approvalStepId?: string | null;
  occurrence?: number | null;
  policyId?: string | null;
  policyRevision?: number | null;
  approvalMode?: WorkflowApprovalMode;
  purpose?: string | null;
  subjectContentVersion?: number | null;
  dueAtMs?: number | null;
  decidedAtMs?: number | null;
  createIdempotencyKey?: string | null;
  createFingerprint?: string | null;
  cancelIdempotencyKey?: string | null;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalPolicyRecord {
  workspaceId: WorkspaceId;
  policyId: string;
  revision: number;
  mode: WorkflowApprovalMode;
  approvalMs: number;
  approvers: UserId[];
  createdAt: string;
  updatedAt: string;
}

export interface UpsertApprovalPolicyInput {
  workspaceId: WorkspaceId;
  policyId: string;
  revision: number;
  mode: WorkflowApprovalMode;
  approvalMs: number;
  approvers: readonly UserId[];
  nowIso: string;
}

export interface ApprovalOperationRecord {
  id: ApprovalOperationId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  operationType?: WorkflowOperationType;
  resourceType?: string;
  resourceId?: string | null;
  agentId?: string | null;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  purpose: string;
  requesterUserId: UserId;
  previousDueOn: string | null;
  requestedDueOn: string;
  reason: string;
  subjectContentVersion: number;
  state: ApprovalOperationState;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalOperationChangeRecord {
  operationId: ApprovalOperationId;
  position: number;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  subjectContentVersion: number;
  hasStatusChange: boolean;
  previousStatusId: StatusId | null;
  requestedStatusId: StatusId | null;
  hasAssigneeChange: boolean;
  previousAssigneeId: UserId | null;
  requestedAssigneeId: UserId | null;
  hasDueOnChange: boolean;
  previousDueOn: string | null;
  requestedDueOn: string | null;
  createdAt: string;
}

export interface CreateApprovalOperationChangeInput {
  operationId: ApprovalOperationId;
  position: number;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  subjectContentVersion: number;
  hasStatusChange: boolean;
  previousStatusId: StatusId | null;
  requestedStatusId: StatusId | null;
  hasAssigneeChange: boolean;
  previousAssigneeId: UserId | null;
  requestedAssigneeId: UserId | null;
  hasDueOnChange: boolean;
  previousDueOn: string | null;
  requestedDueOn: string | null;
  createdAt: string;
}

export interface ApprovalSnapshotRecord {
  id: ApprovalSnapshotId;
  workspaceId: WorkspaceId;
  operationId: ApprovalOperationId;
  approvalId: TaskApprovalId | null;
  operationType: string;
  contentDigest: string;
  snapshotJson: string;
  createdAt: string;
}

export interface CreateApprovalSnapshotInput {
  id: ApprovalSnapshotId;
  workspaceId: WorkspaceId;
  operationId: ApprovalOperationId;
  approvalId?: TaskApprovalId | null;
  operationType: string;
  contentDigest: string;
  snapshotJson: string;
  createdAt: string;
}

export interface ApprovalCommandResultRecord {
  workspaceId: WorkspaceId;
  commandType: WorkflowCommandType;
  commandId: string;
  operationId: string;
  fingerprint: string;
  outcomeJson: string;
  createdAt: string;
}

export interface CreateApprovalCommandResultInput {
  workspaceId: WorkspaceId;
  commandType: WorkflowCommandType;
  commandId: string;
  operationId: string;
  fingerprint: string;
  outcomeJson: string;
  createdAt: string;
}

export interface CreateApprovalOperationInput {
  id: ApprovalOperationId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  operationType?: WorkflowOperationType;
  resourceType?: string;
  resourceId?: string | null;
  agentId?: string | null;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  purpose: string;
  requesterUserId: UserId;
  previousDueOn: string | null;
  requestedDueOn: string;
  reason: string;
  subjectContentVersion: number;
  createdAt: string;
}

export interface CreateWorkflowApprovalInput {
  id: TaskApprovalId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  requestedBy: UserId;
  requestNote: string;
  operationId: string;
  approvalStepId: string;
  occurrence: number;
  policyId: string;
  policyRevision: number;
  approvalMode: WorkflowApprovalMode;
  purpose: string;
  subjectContentVersion: number;
  dueAtMs: number;
  createIdempotencyKey: string;
  createFingerprint: string;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  assignees: readonly UserId[];
  createdAt: string;
}

export interface TaskApprovalAnswerRecord {
  id: TaskApprovalAnswerId;
  approvalId: TaskApprovalId;
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  onBehalfOfUserId: UserId | null;
  slotUserId: UserId;
  answer: WorkflowApprovalAnswerValue;
  requestKey: string;
  seq: number;
  decidedResult: WorkflowApprovalResult | null;
  createdAt: string;
}

export interface CreateTaskApprovalAnswerInput {
  id: TaskApprovalAnswerId;
  approvalId: TaskApprovalId;
  workspaceId: WorkspaceId;
  actorUserId: UserId;
  onBehalfOfUserId?: UserId | null;
  slotUserId?: UserId;
  answer: WorkflowApprovalAnswerValue;
  requestKey: string;
  seq: number;
  decidedResult: WorkflowApprovalResult | null;
  createdAt: string;
}

export interface TaskApprovalReceiptDecisionRecord {
  actor: UserId;
  answer: WorkflowApprovalAnswerValue;
  onBehalfOf?: UserId;
}

export interface TaskApprovalReceiptRecord {
  id: TaskApprovalReceiptId;
  approvalId: TaskApprovalId;
  workspaceId: WorkspaceId;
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
  reason?: WorkflowApprovalReason | null;
  decidedAtMs: number;
  mode: WorkflowApprovalMode;
  assignees: UserId[];
  decisions: TaskApprovalReceiptDecisionRecord[];
  reassignments?: WorkflowApprovalReassignmentRecord[];
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  createdAt: string;
}

export interface TaskApprovalReassignmentRecord {
  id: TaskApprovalReassignmentId;
  approvalId: TaskApprovalId;
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  toUserId: UserId;
  actorUserId: UserId;
  reason: string;
  reassignedAtMs: number;
  requestKey: string;
  createdAt: string;
}

export interface CreateTaskApprovalReassignmentInput {
  id: TaskApprovalReassignmentId;
  approvalId: TaskApprovalId;
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  toUserId: UserId;
  actorUserId: UserId;
  reason: string;
  reassignedAtMs: number;
  requestKey: string;
  createdAt: string;
}

export interface ApprovalDelegationRecord {
  id: ApprovalDelegationId;
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  toUserId: UserId;
  startsAtMs: number;
  endsAtMs: number;
  revokedAtMs: number | null;
  requestKey: string;
  createdAt: string;
}

export interface CreateApprovalDelegationInput {
  internalOoo?: boolean;
  id: ApprovalDelegationId;
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  toUserId: UserId;
  startsAtMs: number;
  endsAtMs: number;
  requestKey: string;
  createdAt: string;
}

export interface CreateTaskApprovalInput {
  id: TaskApprovalId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  requestedBy: UserId;
  approverUserId: UserId | null;
  requestNote: string;
  createdAt: string;
}

export interface TaskApprovalListQuery {
  workspaceId: WorkspaceId;
  status?: TaskApprovalStatus;
  approverUserId?: UserId;
  includeUnassignedApprover?: boolean;
  requestedByUserId?: UserId;
  cursor?: {
    createdAt: string;
    id: TaskApprovalId;
  };
  limit?: number;
}

export type DecideTaskApprovalResult =
  | { ok: true; record: TaskApprovalRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_PENDING"; record: TaskApprovalRecord }
  | { ok: false; reason: "NOT_FOUND" };

export type CancelTaskApprovalResult =
  | { ok: true; record: TaskApprovalRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_PENDING"; record: TaskApprovalRecord }
  | { ok: false; reason: "NOT_FOUND" };

export interface InboxItemRecord {
  id: InboxItemId;
  workspaceId: WorkspaceId;
  recipientUserId: UserId;
  kind: InboxItemKind;
  actorUserId: UserId | null;
  projectId: ProjectId | null;
  taskId: TaskPublicId | null;
  commentId: TaskCommentId | null;
  approvalId: TaskApprovalId | null;
  messageId?: ProjectMessageId | null;
  replyId?: ProjectMessageReplyId | null;
  title: string;
  bodyPreview: string;
  readAt: string | null;
  archivedAt: string | null;
  dedupeKey?: string | null;
  createdAt: string;
}

export interface CreateInboxItemInput {
  id: InboxItemId;
  workspaceId: WorkspaceId;
  recipientUserId: UserId;
  kind: InboxItemKind;
  actorUserId: UserId | null;
  projectId: ProjectId | null;
  taskId: TaskPublicId | null;
  commentId: TaskCommentId | null;
  approvalId: TaskApprovalId | null;
  messageId?: ProjectMessageId | null;
  replyId?: ProjectMessageReplyId | null;
  title: string;
  bodyPreview: string;
  dedupeKey?: string | null;
  createdAt: string;
}

export interface TaskFollowerRecord {
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  userId: UserId;
  state: TaskFollowerState;
  source: TaskFollowerSource;
  addedByUserId: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertTaskFollowerInput {
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  userId: UserId;
  source: TaskFollowerSource;
  addedByUserId: UserId | null;
  nowIso: string;
}

export interface DueSoonCandidateTaskRecord {
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  parentTaskId: TaskPublicId | null;
  title: string;
  dueOn: string;
  assigneeId: UserId | null;
  version: number;
}

export interface IssueKeyNamespaceRecord {
  id: NamespaceId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  currentPrefix: string;
  branchPrefix: string;
  startStatusId: StatusId | null;
  enabledBy: UserId | null;
  enabledAt: string;
  updatedAt: string;
}

export interface IssueKeyPrefixRecord {
  workspaceId: WorkspaceId;
  prefix: string;
  namespaceId: NamespaceId;
  createdAt: string;
}

export interface TaskIssueKeyView {
  taskId: TaskPublicId;
  namespaceId: NamespaceId;
  issueNumber: number;
  currentPrefix: string;
  branchPrefix: string;
  createdAt: string;
}

export interface OutboxEventRecord {
  id: OutboxId;
  eventId: EventId;
  schemaVersion: number;
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  eventType: string;
  action: string;
  outcome: EventOutcome;
  actorUserId: UserId | null;
  actorType: ActorType;
  channel: EventChannel;
  targetType: string;
  targetId: string | null;
  reasonCode: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  deliveryStatus: "pending" | "leased" | "delivered" | "failed";
  attempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string;
  deliveredAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface IdempotencyRecord {
  actorUserId: UserId;
  operation: string;
  idempotencyKey: string;
  requestFingerprint: string;
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  targetType: string;
  targetId: string;
  responseJson: string;
  createdAt: string;
}

export interface CreateIdempotencyRecordInput {
  /** Only finalized operations with an enforced replay window may opt in. */
  replayWindow?: { expiresAtMs: number; retainUntilMs: number };
  actorUserId: UserId;
  operation: string;
  idempotencyKey: string;
  requestFingerprint: string;
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  targetType: string;
  targetId: string;
  responseJson: string;
  createdAt: string;
}

export interface CreateWorkspaceInput {
  id: WorkspaceId;
  slug: string;
  name: string;
  createdAt: string;
}

export interface UpsertWorkspaceSettingsInput {
  workspaceId: WorkspaceId;
  defaultLocale: LocaleCode;
  devProjectsEnabled: boolean;
  timezone?: string;
  updatedAt: string;
}

export interface PatchWorkspaceSettingsInput {
  workspaceId: WorkspaceId;
  defaultLocale?: LocaleCode;
  devProjectsEnabled?: boolean;
  timezone?: string;
  updatedAt: string;
}

export interface CreateUserInput {
  id: UserId;
  email: string;
  displayName: string;
  isInstanceAdmin?: boolean;
  createdAt: string;
}

export interface LinkAuthIdentityInput {
  authProvider: string;
  authSubject: string;
  userId: UserId;
  createdAt: string;
}

export interface CreateMembershipInput {
  id: MembershipId;
  workspaceId: WorkspaceId;
  userId: UserId;
  role: WorkspaceRole;
  createdAt: string;
}

export interface CreateProjectInput {
  id: ProjectId;
  workspaceId: WorkspaceId;
  kind: ProjectKind;
  visibility: ProjectVisibility;
  name: string;
  description: string;
  color?: ProjectColor | null;
  icon?: string | null;
  projectStatus?: ProjectHealthStatus | null;
  sourceTemplateId?: ProjectTemplateId | null;
  sourceTemplateVersion?: number | null;
  createdAt: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  visibility?: ProjectVisibility;
  color?: ProjectColor | null;
  icon?: string | null;
  projectStatus?: ProjectHealthStatus | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
  updatedAt: string;
}

export interface UpsertProjectMembershipInput {
  id: MembershipId;
  projectId: ProjectId;
  userId: UserId;
  role: ProjectRole;
  createdAt: string;
}

export interface CreateProjectStatusInput {
  color?: CustomFieldOptionColor;
  id: StatusId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  category: StatusCategory;
  position: number;
  createdAt: string;
}

export interface CreateTaskInput {
  completed?: boolean;
  id: TaskPublicId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  parentTaskId: TaskPublicId | null;
  statusId: StatusId | null;
  sectionId?: SectionId | null;
  title: string;
  description: string;
  assigneeId: UserId | null;
  createdBy: UserId | null;
  estimateHours?: number | null;
  startOn?: string | null;
  dueOn: string | null;
  position: number;
  sortOrder?: string;
  taskKind?: TaskKind;
  progress?: number;
  cycleId?: CycleId | null;
  triageState?: TaskTriageState;
  createdAt: string;
}

export interface UpdateTaskInput {
  title?: string;
  description?: string;
  projectId?: ProjectId | null;
  parentTaskId?: TaskPublicId | null;
  statusId?: StatusId | null;
  sectionId?: SectionId | null;
  cycleId?: CycleId | null;
  triageState?: TaskTriageState;
  triageSnoozedUntil?: string | null;
  triageMergedIntoTaskId?: TaskPublicId | null;
  triageDecidedBy?: UserId | null;
  triageDecidedAt?: string | null;
  assigneeId?: UserId | null;
  workLogs?: TaskRecord["workLogs"];
  actualHours?: number | null;
  estimateHours?: number | null;
  startOn?: string | null;
  dueOn?: string | null;
  taskKind?: TaskKind;
  progress?: number;
  bumpSubjectContentVersion?: boolean;
  completedAt?: string | null;
  sortOrder?: string;
  updatedAt: string;
}

export interface UpdateProjectStatusInput {
  color?: CustomFieldOptionColor;
  orderedIds?: StatusId[];
  name?: string;
  position?: number;
  updatedAt: string;
}

export interface CreateIssueKeyNamespaceInput {
  id: NamespaceId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  currentPrefix: string;
  branchPrefix: string;
  startStatusId: StatusId | null;
  enabledBy: UserId | null;
  enabledAt: string;
}

export interface UpdateIssueKeyNamespaceInput {
  currentPrefix?: string;
  startStatusId?: StatusId | null;
  updatedAt: string;
}

export interface CreateTaskIssueKeyInput {
  taskId: TaskPublicId;
  namespaceId: NamespaceId;
  issueNumber: number;
  createdAt: string;
}

export interface AppendOutboxEventInput {
  id: OutboxId;
  eventId: EventId;
  schemaVersion: number;
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  eventType: string;
  action: string;
  outcome: EventOutcome;
  actorUserId: UserId | null;
  actorType: ActorType;
  channel: EventChannel;
  targetType: string;
  targetId: string | null;
  reasonCode: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
}

export interface InstanceSettingsRecord {
  signupMode: SignupMode;
  allowedDomains: string[];
  updatedAt: string;
}

export interface UpdateInstanceSettingsInput {
  signupMode: SignupMode;
  allowedDomains: readonly string[];
  updatedAt: string;
}

export interface BootstrapTokenRecord {
  id: BootstrapTokenId;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  usedByUserId: UserId | null;
  createdAt: string;
}

export interface CreateBootstrapTokenInput {
  id: BootstrapTokenId;
  tokenHash: string;
  expiresAt: string;
  createdAt: string;
}

export interface WorkspaceInvitationRecord {
  id: InvitationId;
  workspaceId: WorkspaceId;
  email: string;
  role: WorkspaceRole;
  tokenHash: string;
  invitedBy: UserId | null;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: UserId | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreateWorkspaceInvitationInput {
  id: InvitationId;
  workspaceId: WorkspaceId;
  email: string;
  role: WorkspaceRole;
  tokenHash: string;
  invitedBy: UserId | null;
  expiresAt: string;
  createdAt: string;
}

export interface PasswordResetTokenRecord {
  id: PasswordResetTokenId;
  userId: UserId;
  workspaceId: WorkspaceId | null;
  tokenHash: string;
  issuedBy: UserId | null;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreatePasswordResetTokenInput {
  id: PasswordResetTokenId;
  userId: UserId;
  workspaceId: WorkspaceId | null;
  tokenHash: string;
  issuedBy: UserId | null;
  expiresAt: string;
  createdAt: string;
}

export interface WorkspaceRepository {
  create(input: CreateWorkspaceInput): Promise<WorkspaceRecord>;
  findById(id: WorkspaceId): Promise<WorkspaceRecord | null>;
  findByIdForUpdate?(id: WorkspaceId): Promise<WorkspaceRecord | null>;
  findBySlug(slug: string): Promise<WorkspaceRecord | null>;
  updateName(
    id: WorkspaceId,
    name: string,
    updatedAt: string,
  ): Promise<WorkspaceRecord | null>;
}

export interface WorkspaceSettingsRepository {
  upsert(input: UpsertWorkspaceSettingsInput): Promise<WorkspaceSettingsRecord>;
  patch(input: PatchWorkspaceSettingsInput): Promise<WorkspaceSettingsRecord>;
  findByWorkspaceId(workspaceId: WorkspaceId): Promise<WorkspaceSettingsRecord | null>;
}

export interface UserRepository {
  findById(id: UserId): Promise<UserRecord | null>;
  findByIdForUpdate?(id: UserId): Promise<UserRecord | null>;
  findByIds(ids: readonly UserId[]): Promise<Map<UserId, UserRecord>>;
  findByEmail(email: string): Promise<UserRecord | null>;
  findByAuthIdentity(
    authProvider: string,
    authSubject: string,
  ): Promise<UserRecord | null>;
  create(input: CreateUserInput): Promise<UserRecord>;
  linkAuthIdentity(input: LinkAuthIdentityInput): Promise<AuthIdentityRecord>;
  listAuthIdentitiesForUser(userId: UserId): Promise<AuthIdentityRecord[]>;
  setDisabled(
    id: UserId,
    disabledAt: string | null,
    updatedAt: string,
  ): Promise<UserRecord | null>;
  setTokensValidAfter(
    id: UserId,
    tokensValidAfter: string | null,
    updatedAt: string,
  ): Promise<UserRecord | null>;
  advanceTokensValidAfter?(
    id: UserId,
    minTokensValidAfter: string,
    updatedAt: string,
  ): Promise<UserRecord | null>;
  setInstanceAdmin(
    id: UserId,
    isInstanceAdmin: boolean,
    updatedAt: string,
  ): Promise<UserRecord | null>;
  countActiveInstanceAdmins(): Promise<number>;
  updateProfile?(input: UpdateUserProfileInput): Promise<UserRecord | null>;
  updateOutOfOffice?(input: UpdateUserOutOfOfficeInput): Promise<UserRecord | null>;
  findOooDelegationLink?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<UserWorkspaceOooDelegationRecord | null>;
  listOooDelegationLinksByUser?(
    userId: UserId,
  ): Promise<UserWorkspaceOooDelegationRecord[]>;
  upsertOooDelegationLink?(
    input: UserWorkspaceOooDelegationRecord,
  ): Promise<UserWorkspaceOooDelegationRecord>;
  deleteOooDelegationLink?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<boolean>;
  deleteOooDelegationLinksByUser?(
    userId: UserId,
    workspaceId?: WorkspaceId,
  ): Promise<number>;
  deleteOooDelegationLinksByDelegationIds?(
    delegationIds: readonly ApprovalDelegationId[],
  ): Promise<number>;
}

export interface UserUiPreferencesRepository {
  personalLists(workspace: WorkspaceId, user: UserId): Promise<Array<{ kind: string; revision: number; items: unknown[] }>>;
  savePersonalList(workspace: WorkspaceId, user: UserId, kind: string, expected: number, items: unknown[]): Promise<boolean>;
  /**
   * Returns `null` both when no preferences exist and when the pre-v19 schema
   * has no `user_ui_preferences` relation yet, so `GET /api/v1/me` stays safe
   * during rolling upgrades and migration tests.
   */
  findByUserId(userId: UserId): Promise<UserUiPreferencesRecord | null>;
  upsert(input: UpsertUserUiPreferencesInput): Promise<UserUiPreferencesRecord>;
}

export interface WorkspaceMembershipRepository {
  create(input: CreateMembershipInput): Promise<WorkspaceMembershipRecord>;
  findByWorkspaceAndUser(
    workspaceId: WorkspaceId,
    userId: UserId,
    forUpdate?: boolean,
  ): Promise<WorkspaceMembershipRecord | null>;
  listByWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceMembershipRecord[]>;
  updateRole(
    workspaceId: WorkspaceId,
    userId: UserId,
    role: WorkspaceRole,
    updatedAt: string,
  ): Promise<WorkspaceMembershipRecord | null>;
  countActiveAdmins(workspaceId: WorkspaceId): Promise<number>;
  deleteByWorkspaceAndUser(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<boolean>;
  listSummariesForUser(userId: UserId): Promise<WorkspaceMembershipSummary[]>;
}

export interface ProjectOverviewGoalRecord {
  id: string;
  title: string;
  detail: string;
  achieved: boolean;
}

export interface ProjectOverviewCriterionRecord {
  id: string;
  text: string;
  target: string;
  met: boolean;
}

export interface ProjectOverviewResourceRecord {
  id: string;
  kind: "link" | "note";
  title: string;
  url?: string;
  noteId?: NoteId;
  description: string;
}

export interface ProjectOverviewContentRecord {
  startDate: string | null;
  dueDate: string | null;
  goals: ProjectOverviewGoalRecord[];
  successCriteria: ProjectOverviewCriterionRecord[];
  resources: ProjectOverviewResourceRecord[];
}

export interface ProjectOverviewRecord {
  projectId: ProjectId;
  revision: number;
  content: ProjectOverviewContentRecord;
  updatedAt: string;
}

export interface ProjectRepository {
  readOverview(projectId: ProjectId): Promise<ProjectOverviewRecord | null>;
  saveOverview(input: {
    projectId: ProjectId;
    expectedRevision: number;
    content: ProjectOverviewContentRecord;
    updatedAt: string;
  }): Promise<ProjectOverviewRecord | null>;
  listSidebarOrder(workspaceId: WorkspaceId, userId: UserId): Promise<ProjectId[]>;
  saveSidebarOrder(workspaceId: WorkspaceId, userId: UserId, ids: readonly ProjectId[]): Promise<void>;
  create(input: CreateProjectInput): Promise<ProjectRecord>;
  findById(id: ProjectId): Promise<ProjectRecord | null>;
  findByIdForUpdate(id: ProjectId): Promise<ProjectRecord | null>;
  findByIdIncludingLifecycle(
    id: ProjectId,
    forUpdate?: boolean,
  ): Promise<ProjectRecord | null>;
  lockForTaskWrite(id: ProjectId): Promise<boolean>;
  updateKind(
    id: ProjectId,
    kind: ProjectKind,
    updatedAt: string,
  ): Promise<ProjectRecord | null>;
  update(
    id: ProjectId,
    input: UpdateProjectInput,
  ): Promise<ProjectRecord | null>;
  listByWorkspace(
    workspaceId: WorkspaceId,
    options?: { includeArchived?: boolean; includeDeleted?: boolean },
  ): Promise<ProjectRecord[]>;
  upsertMembership(
    input: UpsertProjectMembershipInput,
  ): Promise<ProjectMembershipRecord>;
  findMembership(
    projectId: ProjectId,
    userId: UserId,
  ): Promise<ProjectMembershipRecord | null>;
  listMemberships(projectId: ProjectId): Promise<ProjectMembershipRecord[]>;
  listMembershipsForUserInWorkspace?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<Map<ProjectId, ProjectMembershipRecord>>;
  deleteMembership(projectId: ProjectId, userId: UserId): Promise<boolean>;
  deleteMembershipsForUserInWorkspace(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<number>;
}

export interface UserFavoriteRepository {
  setPositions(
    workspaceId: WorkspaceId,
    userId: UserId,
    positions: ReadonlyMap<ProjectId | TaskPublicId, number>,
  ): Promise<void>;
  listByUserAndWorkspace(
    userId: UserId,
    workspaceId: WorkspaceId,
  ): Promise<UserFavoriteRecord[]>;
  countByUserAndWorkspace(
    userId: UserId,
    workspaceId: WorkspaceId,
  ): Promise<number>;
  getMaxPosition?(userId: UserId, workspaceId: WorkspaceId): Promise<number>;
  find(
    userId: UserId,
    workspaceId: WorkspaceId,
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
  ): Promise<UserFavoriteRecord | null>;
  upsert(input: UserFavoriteRecord): Promise<UserFavoriteRecord>;
  delete(
    userId: UserId,
    workspaceId: WorkspaceId,
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
  ): Promise<boolean>;
}

export interface UserRecentItemRepository {
  listByUserAndWorkspace(
    userId: UserId,
    workspaceId: WorkspaceId,
    limit: number,
  ): Promise<UserRecentItemRecord[]>;
  upsert(input: UserRecentItemRecord): Promise<UserRecentItemRecord>;
  pruneOldest(
    userId: UserId,
    workspaceId: WorkspaceId,
    keepCount: number,
  ): Promise<number>;
}

export interface ProjectStatusRepository {
  isDetached?(projectId: ProjectId): Promise<boolean>;
  create(input: CreateProjectStatusInput): Promise<ProjectStatusRecord>;
  findById(id: StatusId): Promise<ProjectStatusRecord | null>;
  listByProject(projectId: ProjectId): Promise<ProjectStatusRecord[]>;
  update(
    id: StatusId,
    input: UpdateProjectStatusInput,
  ): Promise<ProjectStatusRecord | null>;
  deleteById(id: StatusId, updatedAt: string): Promise<boolean>;
}

export interface ProjectSectionRepository {
  listByProject(projectId: ProjectId, options?: { includeUnsectioned: boolean }): Promise<ProjectSectionRecord[]>;
  findById(id: SectionId): Promise<ProjectSectionRecord | null>;
  countActiveByProject(projectId: ProjectId): Promise<number>;
  create(input: CreateProjectSectionInput): Promise<ProjectSectionRecord>;
  update(
    id: SectionId,
    input: UpdateProjectSectionInput,
  ): Promise<ProjectSectionRecord | null>;
  updateSortOrder(
    id: SectionId,
    sortOrder: string,
    updatedAt: string,
    expectedVersion?: number,
  ): Promise<ProjectSectionRecord | null>;
  bulkUpdateSortOrders(
    entries: ReadonlyArray<{ id: SectionId; sortOrder: string }>,
    updatedAt: string,
  ): Promise<void>;
  softDelete(
    id: SectionId,
    updatedAt: string,
    expectedVersion?: number,
  ): Promise<boolean>;
}

export interface ProjectViewTabRepository {
  readLayouts(projectId: ProjectId, userId: UserId): Promise<{
    personal: ProjectTabLayout | null;
    shared: ProjectTabLayout | null;
    revision: string;
  }>;
  // Writes are serialized by the caller's project row lock, including resets.
  saveLayout(projectId: ProjectId, userId: UserId | null, layout: ProjectTabLayout | null): Promise<void>;
  listByProject(projectId: ProjectId): Promise<ProjectViewTabRecord[]>;
  findById(id: ProjectViewTabId): Promise<ProjectViewTabRecord | null>;
  create(input: CreateProjectViewTabInput): Promise<ProjectViewTabRecord>;
  updateWithVersion(
    input: UpdateProjectViewTabInput,
  ): Promise<UpdateProjectViewTabResult>;
  clearDefaultForProject(projectId: ProjectId, updatedAt: string): Promise<number>;
  reorderPositions(
    projectId: ProjectId,
    entries: ReadonlyArray<{ id: ProjectViewTabId; position: number }>,
    updatedAt: string,
  ): Promise<void>;
  deleteWithVersion(input: {
    id: ProjectViewTabId;
    expectedVersion?: number;
  }): Promise<DeleteProjectViewTabResult>;
}

export interface TaskPlacementRecord {
  taskId: TaskPublicId;
  sourceProjectId: ProjectId;
  projectId: ProjectId;
  sectionId: SectionId | null;
  createdAt: string;
}

export interface TaskRepository {
  listTaskMemberships(taskId: TaskPublicId): Promise<Array<TaskPlacementRecord & { sectionName: string | null }>>;
  changePlacementSection(taskId: TaskPublicId, projectId: ProjectId, createdAt: string,
    previous: SectionId | null, next: SectionId | null): Promise<boolean>;
  listPlacements(projectId: ProjectId, filter?: ResolvedTaskFilter): Promise<Array<TaskPlacementRecord & {
    taskKind: TaskKind;
    assigneeId: UserId | null;
    startOn: string | null;
    dueOn: string | null;
    title: string;
    completed: boolean;
    version: number;
  }>>;
  addPlacement(placement: TaskPlacementRecord): Promise<boolean>;
  removePlacement(taskId: TaskPublicId, projectId: ProjectId, createdAt: string): Promise<boolean>;
  listPersonalPriorities(
    workspaceId: WorkspaceId, userId: UserId, taskId?: TaskPublicId,
  ): Promise<Map<TaskPublicId, PersonalTaskPriority>>;
  setPersonalPriority(
    workspaceId: WorkspaceId, userId: UserId, taskId: TaskPublicId, priority: PersonalTaskPriority | null,
  ): Promise<void>;
  create(input: CreateTaskInput): Promise<TaskRecord>;
  findById(id: TaskPublicId, forUpdate?: boolean): Promise<TaskRecord | null>;
  findByIdIncludingDeleted(id: TaskPublicId): Promise<TaskRecord | null>;
  findByIds(ids: readonly TaskPublicId[]): Promise<TaskRecord[]>;
  lockByIdsForUpdate(
    ids: readonly TaskPublicId[],
    options?: { includeDeleted?: boolean },
  ): Promise<TaskRecord[]>;
  listByProject(projectId: ProjectId): Promise<TaskRecord[]>;
  listTopLevelByProject(projectId: ProjectId): Promise<TaskRecord[]>;
  findLastSortOrder?(
    scope:
      | { projectId: ProjectId; parentTaskId: null }
      | { parentTaskId: TaskPublicId },
  ): Promise<string | null>;
  findAdjacentSortOrder(
    scope:
      | { projectId: ProjectId; parentTaskId: null }
      | { parentTaskId: TaskPublicId },
    anchor: { sortOrder: string; id: TaskPublicId },
    excludeTaskId: TaskPublicId,
    direction: "prev" | "next",
  ): Promise<string | null>;
  listFilteredByProject(
    projectId: ProjectId,
    filter: ResolvedTaskFilter,
  ): Promise<TaskRecord[]>;
  listSubtasks(parentTaskId: TaskPublicId): Promise<TaskRecord[]>;
  listSubtasksByParentIds(
    parentTaskIds: readonly TaskPublicId[],
  ): Promise<TaskRecord[]>;
  searchDetailMatches(workspaceId: WorkspaceId, ids: TaskPublicId[], query: string): Promise<Array<{
    taskId: TaskPublicId; id: string; kind: "comment" | "attachment" | "field"; text: string; projectId: ProjectId | null;
  }>>;
  searchInWorkspace(input: {
    includeDetails?: boolean;
    placementScope?: ProjectId;
    workspaceId: WorkspaceId;
    allowedProjectIds: readonly ProjectId[];
    query: string;
    limit: number;
    titleOnly?: boolean;
    orderByMatchRank?: boolean;
    before?: { updatedAt: string; id: TaskPublicId; matchRank?: number };
  }): Promise<TaskRecord[]>;
  listSimilarTaskCandidates(input: {
    workspaceId: WorkspaceId;
    allowedProjectIds: readonly ProjectId[];
    limit: number;
    excludeTaskId?: TaskPublicId;
  }): Promise<TaskRecord[]>;
  update(id: TaskPublicId, input: UpdateTaskInput): Promise<TaskRecord | null>;
  updateSortOrder(
    id: TaskPublicId,
    sortOrder: string,
    updatedAt: string,
    sectionUpdate?: { sectionId: SectionId | null; bumpVersion: boolean },
  ): Promise<TaskRecord | null>;
  bulkUpdateSortOrders(
    entries: ReadonlyArray<{ id: TaskPublicId; sortOrder: string }>,
    updatedAt: string,
  ): Promise<void>;
  clearParentTaskIds(
    taskIds: readonly TaskPublicId[],
    updatedAt: string,
  ): Promise<void>;
  clearSectionIds(
    taskIds: readonly TaskPublicId[],
    updatedAt: string,
  ): Promise<void>;
  updateSectionForTaskIds(
    taskIds: readonly TaskPublicId[],
    sectionId: SectionId | null,
    updatedAt: string,
  ): Promise<void>;
  reassignSectionForProject(
    projectId: ProjectId,
    fromSectionId: SectionId,
    toSectionId: SectionId | null,
    updatedAt: string,
  ): Promise<number>;
  repointTriageMergedInto?(
    fromTargetId: TaskPublicId,
    toTargetId: TaskPublicId,
    updatedAt: string,
  ): Promise<Array<{ id: TaskPublicId; version: number; projectId: ProjectId | null }>>;
  clearIncomingTriageMerges?(
    targetTaskIds: readonly TaskPublicId[],
    updatedAt: string,
  ): Promise<Array<{ id: TaskPublicId; version: number; projectId: ProjectId | null }>>;
  updateStatusForTaskIds(
    taskIds: readonly TaskPublicId[],
    statusId: StatusId | null,
    updatedAt: string,
  ): Promise<void>;
  replaceStatusInProject(
    projectId: ProjectId,
    fromStatusId: StatusId,
    toStatusId: StatusId | null,
    updatedAt: string,
  ): Promise<void>;
  softDeleteSubtree(
    ids: readonly TaskPublicId[],
    deletedAt: string,
    deletedBatchId: string,
  ): Promise<number>;
  listDeletedByWorkspace(workspaceId: WorkspaceId): Promise<TaskRecord[]>;
  listSubtreeIdsIncludingDeleted(
    rootTaskId: TaskPublicId,
  ): Promise<TaskPublicId[]>;
  restoreByIds(ids: readonly TaskPublicId[], restoredAt: string,
    remapped?: ReadonlyMap<TaskPublicId, StatusId | null>): Promise<number>;
  /** Delete only the trashed roots; cascadeIds are for cleanup, never additional delete targets. */
  purgeByIds(
    ids: readonly TaskPublicId[], cascadeIds: readonly TaskPublicId[], effectiveProjectId: ProjectId,
  ): Promise<number>;
  deleteById(id: TaskPublicId): Promise<boolean>;
}

export interface DashboardStatusCountRecord {
  statusId: StatusId | null;
  count: number;
}

export interface DashboardAssigneeCountRecord {
  assigneeId: UserId | null;
  count: number;
}

export interface DashboardTaskAggregateRecord {
  totalTasks: number;
  openTasks: number;
  completedTasks: number;
  statusCounts: DashboardStatusCountRecord[];
  dueBucketCounts: Record<TaskDueBucket, number>;
  assigneeCounts: DashboardAssigneeCountRecord[];
}

export interface DashboardLayoutRecord {
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  userId: UserId;
  layoutJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertDashboardLayoutInput {
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  userId: UserId;
  layoutJson: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Dashboard read model. The aggregate MUST reuse the same predicate builder as
 * `TaskRepository.listFilteredByProject` so drill-down list counts never drift.
 */
export interface DashboardRepository {
  aggregateProjectTasks(
    projectId: ProjectId,
    filter: ResolvedTaskFilter,
  ): Promise<DashboardTaskAggregateRecord>;
  findLayout(
    projectId: ProjectId,
    userId: UserId,
  ): Promise<DashboardLayoutRecord | null>;
  upsertLayout(input: UpsertDashboardLayoutInput): Promise<DashboardLayoutRecord>;
  deleteLayout(projectId: ProjectId, userId: UserId): Promise<boolean>;
}

export interface IssueKeyRepository {
  createNamespace(
    input: CreateIssueKeyNamespaceInput,
  ): Promise<IssueKeyNamespaceRecord>;
  findNamespaceByProjectId(
    projectId: ProjectId,
  ): Promise<IssueKeyNamespaceRecord | null>;
  findNamespaceByProjectIdForUpdate(
    projectId: ProjectId,
  ): Promise<IssueKeyNamespaceRecord | null>;
  findNamespacesByProjectIds(
    projectIds: readonly ProjectId[],
  ): Promise<IssueKeyNamespaceRecord[]>;
  updateNamespace(
    id: NamespaceId,
    input: UpdateIssueKeyNamespaceInput,
  ): Promise<IssueKeyNamespaceRecord | null>;
  listPrefixesByNamespace(
    namespaceId: NamespaceId,
  ): Promise<IssueKeyPrefixRecord[]>;
  listPrefixesByNamespaceIds(
    namespaceIds: readonly NamespaceId[],
  ): Promise<IssueKeyPrefixRecord[]>;
  findPrefixOwner(
    workspaceId: WorkspaceId,
    prefix: string,
  ): Promise<IssueKeyPrefixRecord | null>;
  findProjectIdByWorkspacePrefix(
    workspaceId: WorkspaceId,
    prefix: string,
  ): Promise<ProjectId | null>;
  findProjectIdsByWorkspacesAndPrefix(
    workspaceIds: readonly WorkspaceId[],
    prefix: string,
    options?: { includeArchived?: boolean },
  ): Promise<Array<{ workspaceId: WorkspaceId; projectId: ProjectId }>>;
  findTaskIdByWorkspaceKey(
    workspaceId: WorkspaceId,
    prefix: string,
    issueNumber: number,
  ): Promise<TaskPublicId | null>;
  findTaskIdsByWorkspacesAndKey(
    workspaceIds: readonly WorkspaceId[],
    prefix: string,
    issueNumber: number,
  ): Promise<Array<{ workspaceId: WorkspaceId; taskId: TaskPublicId }>>;
  reservePrefix(
    input: IssueKeyPrefixRecord,
  ): Promise<IssueKeyPrefixRecord | null>;
  initCounter(namespaceId: NamespaceId, nextNumber: number): Promise<void>;
  allocateNextNumber(namespaceId: NamespaceId): Promise<number>;
  createTaskKeys(entries: readonly CreateTaskIssueKeyInput[]): Promise<void>;
  findByTaskId(taskId: TaskPublicId): Promise<TaskIssueKeyView | null>;
  findByTaskIds(
    taskIds: readonly TaskPublicId[],
  ): Promise<Map<TaskPublicId, TaskIssueKeyView>>;
}

export interface OutboxQueueStats {
  pending: number;
  leased: number;
  expiredLeases: number;
  failed: number;
  delivered: number;
  oldestUndeliveredOccurredAt?: string | null;
  oldestUndeliveredAgeSeconds?: number | null;
}

export interface OutboxBacklogStats {
  pending: number;
  leased: number;
  failed: number;
  undelivered: number;
  oldestUndeliveredOccurredAt: string | null;
  oldestUndeliveredAgeSeconds: number | null;
}

export interface ClaimOutboxInput {
  leaseOwner: string;
  nowIso: string;
  leaseExpiresAt: string;
  limit?: number;
}

export interface MarkOutboxDeliveredInput {
  id: OutboxId;
  leaseOwner: string;
  deliveredAt: string;
}

export interface RenewOutboxLeaseInput {
  id: OutboxId;
  leaseOwner: string;
  leaseExpiresAt: string;
}

export interface MarkOutboxRetryInput {
  id: OutboxId;
  leaseOwner: string;
  nextAttemptAt: string;
  error: string;
  terminal?: boolean;
}

/**
 * Outbox lease and retention contract. New lease/retention methods are optional
 * so third-party or in-memory UnitOfWork adapters built against the original
 * v12 interface remain source-compatible.
 */
export interface OutboxRepository {
  /** Returns the transactional business event for immediate routing, not an audit export. */
  append(input: AppendOutboxEventInput): Promise<OutboxEventRecord>;
  /** Business history may contain user content. Apply viewer authorization before display. */
  listByWorkspace(workspaceId: WorkspaceId): Promise<OutboxEventRecord[]>;
  /** Internal business snapshots, never for audit delivery. */
  listAll(): Promise<OutboxEventRecord[]>;
  /** Leases only the minimized audit projection. */
  claimNext?(input: ClaimOutboxInput): Promise<OutboxEventRecord[]>;
  renewLease?(input: RenewOutboxLeaseInput): Promise<boolean>;
  markDelivered?(input: MarkOutboxDeliveredInput): Promise<boolean>;
  markRetry?(input: MarkOutboxRetryInput): Promise<boolean>;
  getQueueStats?(nowIso: string): Promise<OutboxQueueStats>;
  getUndeliveredBacklogStats?(nowIso: string): Promise<OutboxBacklogStats>;
  purgeDeliveredBefore?(
    beforeIso: string,
    limit?: number,
    options?: { respectBusinessSnapshots?: boolean },
  ): Promise<number>;
  purgeBusinessSnapshotsBefore?(
    beforeIso: string,
    limit?: number,
  ): Promise<number>;
}

export interface IdempotencyRepository {
  replayWindow?(): Promise<import("@prood/domain").ReplayWindow | undefined>;
  findByKey(
    actorUserId: UserId,
    operation: string,
    idempotencyKey: string,
  ): Promise<IdempotencyRecord | null>;
  createIfAbsent(
    input: CreateIdempotencyRecordInput,
  ): Promise<IdempotencyRecord | null>;
  deleteByKey?(
    actorUserId: UserId,
    operation: string,
    idempotencyKey: string,
  ): Promise<boolean>;
  updateResponse?(
    actorUserId: UserId,
    operation: string,
    idempotencyKey: string,
    responseJson: string,
  ): Promise<boolean>;
}

export interface StoredObjectInfo {
  storageKey: string;
  sizeBytes: number;
  lastModified: Date;
}

export interface StorageReadResult {
  body: Uint8Array | ReadableStream<Uint8Array>;
  sizeBytes?: number;
}

/**
 * Pure Web-Standard object storage port for attachments. Concrete Node.js
 * adapters (local FS, S3-compatible) live in `@prood/integration-storage`.
 */
export interface AttachmentStoragePort {
  readonly backend: "local" | "s3" | "memory";
  put(
    key: string,
    body: Uint8Array,
    options?: { contentType?: string },
  ): Promise<void>;
  get(key: string): Promise<StorageReadResult | null>;
  delete(key: string): Promise<boolean>;
  list(prefix: string): AsyncIterable<StoredObjectInfo>;
  /**
   * Optional adapter-level cleanup for abandoned upload temporary files
   * (e.g., local FS `.prood-tmp-*` files left behind after a crash before rename)
   * whose modification time is strictly older than `olderThan`.
   */
  cleanupAbandonedTempFiles?(olderThan: Date): Promise<number>;
}

export interface AttachmentRecord {
  id: AttachmentId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  ownerType: AttachmentOwnerType;
  ownerId: string;
  storageKey: string;
  filename: string;
  declaredMime: string | null;
  verifiedMime: string;
  isInlineImage: boolean;
  sizeBytes: number;
  sha256: string;
  uploadStatus: AttachmentUploadStatus;
  version: number;
  uploadedBy: UserId | null;
  idempotencyActorId: UserId | null;
  idempotencyKey: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreateUploadingAttachmentInput {
  id: AttachmentId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  ownerType: AttachmentOwnerType;
  ownerId: string;
  storageKey: string;
  filename: string;
  declaredMime: string | null;
  verifiedMime: string;
  isInlineImage: boolean;
  sizeBytes: number;
  sha256: string;
  uploadedBy: UserId | null;
  idempotencyActorId: UserId | null;
  idempotencyKey: string | null;
  createdAt: string;
}

export type SoftDeleteAttachmentResult =
  | { ok: true; record: AttachmentRecord }
  | { ok: false; reason: "NOT_FOUND" }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number };

export type RestoreAttachmentResult =
  | { ok: true; record: AttachmentRecord }
  | { ok: false; reason: "NOT_FOUND" }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number };

export interface ProjectAttachmentRecord {
  record: AttachmentRecord;
  ownerTitle: string;
  ownerIssueKey: string | null;
  ownerVersion: number;
  uploadedByDisplayName: string | null;
}

export interface ListProjectAttachmentsInput {
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  type?: ProjectFileTypeFilter;
  status?: ProjectFileStatusFilter;
  q?: string;
  limit: number;
  cursor?: { createdAt: string; id: AttachmentId } | null;
}

export interface AttachmentRepository {
  createUploading(
    input: CreateUploadingAttachmentInput,
  ): Promise<AttachmentRecord>;
  findById(id: AttachmentId): Promise<AttachmentRecord | null>;
  findByStorageKey(storageKey: string): Promise<AttachmentRecord | null>;
  listReadyByOwner(
    ownerType: AttachmentOwnerType,
    ownerId: string,
  ): Promise<AttachmentRecord[]>;
  listByProject(
    input: ListProjectAttachmentsInput,
  ): Promise<ProjectAttachmentRecord[]>;
  /**
   * Atomically transitions `uploading -> ready`. Returns the updated record
   * only when strictly 1 row matched `id = ? AND upload_status = 'uploading'`.
   */
  markReadyFromUploading(
    id: AttachmentId,
    updatedAt: string,
  ): Promise<AttachmentRecord | null>;
  /**
   * Atomically transitions `uploading -> deleting` (optionally guarded by
   * `created_at < createdBeforeIso` for GC grace expiry). Returns the updated
   * record only when strictly 1 row was claimed.
   */
  markDeletingFromUploading(
    id: AttachmentId,
    updatedAt: string,
    options?: { createdBeforeIso?: string },
  ): Promise<AttachmentRecord | null>;
  /**
   * Atomically transitions a retention-expired soft-deleted attachment from
   * `ready` to `deleting`.
   */
  markDeletingFromDeletedReady(
    id: AttachmentId,
    deletedBeforeIso: string,
    updatedAt: string,
  ): Promise<AttachmentRecord | null>;
  softDelete(input: {
    id: AttachmentId;
    expectedVersion?: number;
    deletedAt: string;
  }): Promise<SoftDeleteAttachmentResult>;
  restore(input: {
    id: AttachmentId;
    expectedVersion?: number;
    restoredAt: string;
  }): Promise<RestoreAttachmentResult>;
  markDeletingByOwners(
    ownerType: AttachmentOwnerType,
    ownerIds: readonly string[],
    deletedAt: string,
  ): Promise<number>;
  listExpiredUploading(
    createdBeforeIso: string,
    limit?: number,
  ): Promise<AttachmentRecord[]>;
  listExpiredDeletedReady(
    deletedBeforeIso: string,
    limit?: number,
  ): Promise<AttachmentRecord[]>;
  listDeleting(limit?: number): Promise<AttachmentRecord[]>;
  deleteDeletingRow(id: AttachmentId): Promise<boolean>;
}

export interface NoteRecord {
  id: NoteId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  title: string;
  icon: string | null;
  docJson: string;
  searchText: string;
  version: number;
  createdBy: UserId | null;
  updatedBy: UserId | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface NoteRevisionRecord {
  id: NoteRevisionId;
  noteId: NoteId;
  workspaceId: WorkspaceId;
  version: number;
  title: string;
  docJson: string;
  createdBy: UserId | null;
  createdAt: string;
}

export interface CreateNoteRecordInput {
  id: NoteId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  title: string;
  icon: string | null;
  docJson: string;
  searchText: string;
  createdBy: UserId | null;
  createdAt: string;
}

export interface UpdateNoteRecordInput {
  id: NoteId;
  expectedVersion: number;
  title: string;
  icon: string | null;
  docJson: string;
  searchText: string;
  updatedBy: UserId | null;
  updatedAt: string;
}

export type UpdateNoteRecordResult =
  | { ok: true; record: NoteRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export type SoftDeleteNoteResult =
  | { ok: true; record: NoteRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export interface CreateNoteRevisionInput {
  id: NoteRevisionId;
  noteId: NoteId;
  workspaceId: WorkspaceId;
  version: number;
  title: string;
  docJson: string;
  createdBy: UserId | null;
  createdAt: string;
}

export interface NoteRepository {
  create(input: CreateNoteRecordInput): Promise<NoteRecord>;
  findById(id: NoteId, lock?: boolean): Promise<NoteRecord | null>;
  findByIds(ids: readonly NoteId[]): Promise<NoteRecord[]>;
  listVisible(input: {
    workspaceId: WorkspaceId;
    allowedProjectIds: readonly ProjectId[];
    projectId?: ProjectId | null;
    includeDeleted?: boolean;
    limit?: number;
    before?: { updatedAt: string; id: NoteId };
  }): Promise<NoteRecord[]>;
  searchVisible(input: {
    workspaceId: WorkspaceId;
    allowedProjectIds: readonly ProjectId[];
    projectId?: ProjectId | null;
    query: string;
    allowEmptyQuery?: boolean;
    limit?: number;
    orderByMatchRank?: boolean;
    before?: { updatedAt: string; id: NoteId; matchRank?: number };
  }): Promise<NoteRecord[]>;
  updateWithVersion(input: UpdateNoteRecordInput): Promise<UpdateNoteRecordResult>;
  softDelete(input: {
    id: NoteId;
    expectedVersion?: number;
    updatedBy: UserId | null;
    deletedAt: string;
  }): Promise<SoftDeleteNoteResult>;
  createRevision(input: CreateNoteRevisionInput): Promise<NoteRevisionRecord>;
  listRevisions(noteId: NoteId, limit?: number): Promise<NoteRevisionRecord[]>;
  findRevisionById(
    noteId: NoteId,
    revisionId: NoteRevisionId,
  ): Promise<NoteRevisionRecord | null>;
  listDeletedByWorkspace(workspaceId: WorkspaceId): Promise<NoteRecord[]>;
  restoreById(id: NoteId, restoredAt: string): Promise<NoteRecord | null>;
  purgeById(id: NoteId): Promise<boolean>;
}

export interface InstanceSettingsRepository {
  mcpPolicy(): Promise<{ enabled: boolean; clients: string[] }>;
  setMcpClients(clients: readonly string[]): Promise<void>;
  setMcpEnabled(enabled: boolean): Promise<void>;
  get(): Promise<InstanceSettingsRecord>;
  lockForUpdate?(): Promise<void>;
  update(input: UpdateInstanceSettingsInput): Promise<InstanceSettingsRecord>;
}

export interface BootstrapTokenRepository {
  create(input: CreateBootstrapTokenInput): Promise<BootstrapTokenRecord>;
  findByHash(tokenHash: string): Promise<BootstrapTokenRecord | null>;
  consumeByHash(
    tokenHash: string,
    usedAt: string,
    usedByUserId: UserId,
  ): Promise<BootstrapTokenRecord | null>;
}

export interface WorkspaceInvitationRepository {
  create(
    input: CreateWorkspaceInvitationInput,
  ): Promise<WorkspaceInvitationRecord>;
  findById(id: InvitationId): Promise<WorkspaceInvitationRecord | null>;
  findByHash(tokenHash: string): Promise<WorkspaceInvitationRecord | null>;
  listByWorkspace(workspaceId: WorkspaceId): Promise<WorkspaceInvitationRecord[]>;
  revokeById(
    id: InvitationId,
    revokedAt: string,
  ): Promise<WorkspaceInvitationRecord | null>;
  consumeById(
    id: InvitationId,
    acceptedAt: string,
    acceptedByUserId: UserId,
  ): Promise<WorkspaceInvitationRecord | null>;
}

export interface PasswordResetTokenRepository {
  create(
    input: CreatePasswordResetTokenInput,
  ): Promise<PasswordResetTokenRecord>;
  findByHash(tokenHash: string): Promise<PasswordResetTokenRecord | null>;
  revokeUnusedForUser(userId: UserId, revokedAt: string): Promise<number>;
  consumeById(
    id: PasswordResetTokenId,
    usedAt: string,
  ): Promise<PasswordResetTokenRecord | null>;
}

export interface RealtimeEventRecord {
  seq: number;
  txid: string;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  eventId: EventId;
  eventType: string;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
}

export interface AppendRealtimeEventInput {
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  eventId: EventId;
  eventType: string;
  targetType: string;
  targetId: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
}

export interface RealtimeRetentionState {
  prunedThroughTxid: string;
  prunedThroughSeq: number;
  epoch: string;
}

export interface RealtimeSnapshotState {
  driver: DbDriverKind;
  xmin: string;
  xmax: string;
  maxSeq: number;
  activeXips: string[];
  retention: RealtimeRetentionState;
  /**
   * PostgreSQL only: MAX(txid) observed in the same MVCC snapshot as `xmax`.
   * A value >= `xmax` indicates an unrestored txid horizon and forces resync.
   */
  pgMaxTxid?: string;
}

export interface RealtimeHeadState {
  driver: DbDriverKind;
  maxSeq: number;
  retention: RealtimeRetentionState;
  pgMaxTxid?: string;
  pgXmax?: string;
}

export interface PostgresTxidHealth {
  ok: boolean;
  driver: DbDriverKind;
  maxTxid: string;
  xmax: string;
}

export interface RealtimeEventsRepository {
  append(input: AppendRealtimeEventInput): Promise<RealtimeEventRecord>;
  readSnapshotState(workspaceId: WorkspaceId): Promise<RealtimeSnapshotState>;
  listAfterPosition(input: {
    workspaceId: WorkspaceId;
    watermarkTxid: string;
    watermarkSeq: number;
    pendingTxids: ReadonlyArray<{ txid: string; afterSeq: number }>;
    limit: number;
  }): Promise<{
    snapshot: RealtimeSnapshotState;
    events: RealtimeEventRecord[];
  }>;
  prune(input: {
    beforeCreatedAt?: string;
    keepLast?: number;
    nowIso: string;
  }): Promise<{
    deletedCount: number;
    prunedThroughTxid: string;
    prunedThroughSeq: number;
  }>;
  rotateEpoch(epoch: string, nowIso: string): Promise<void>;
  readHeadState?(workspaceId: WorkspaceId): Promise<RealtimeHeadState>;
  checkPostgresTxidHealth?(): Promise<PostgresTxidHealth>;
  finalizeRestore?(epoch: string, nowIso: string): Promise<void>;
}

export interface TaskDependencyRepository {
  create(input: CreateTaskDependencyInput): Promise<TaskDependencyRecord>;
  findById(id: TaskDependencyId): Promise<TaskDependencyRecord | null>;
  findByPair(
    blockerTaskId: TaskPublicId,
    blockedTaskId: TaskPublicId,
  ): Promise<TaskDependencyRecord | null>;
  listActiveByWorkspace(workspaceId: WorkspaceId): Promise<TaskDependencyRecord[]>;
  listByTaskIds(
    workspaceId: WorkspaceId,
    taskIds: readonly TaskPublicId[],
  ): Promise<TaskDependencyRecord[]>;
  delete(id: TaskDependencyId): Promise<boolean>;
  /**
   * Acquires a transaction-scoped graph lock for the workspace without locking
   * the `workspaces` row (avoiding FK `FOR KEY SHARE` deadlocks on PostgreSQL).
   */
  lockWorkspaceGraph?(workspaceId: WorkspaceId): Promise<void>;
}

export interface TaskCommentRepository {
  create(input: CreateTaskCommentInput): Promise<TaskCommentRecord>;
  findById(id: TaskCommentId): Promise<TaskCommentRecord | null>;
  listByTask(
    taskId: TaskPublicId,
    options?: { includeDeleted?: boolean; limit?: number },
  ): Promise<TaskCommentRecord[]>;
  updateWithVersion(input: {
    id: TaskCommentId;
    body: string;
    mentionedUserIds: readonly UserId[];
    expectedVersion: number;
    updatedAt: string;
  }): Promise<UpdateTaskCommentResult>;
  softDelete(input: {
    id: TaskCommentId;
    expectedVersion?: number;
    deletedAt: string;
  }): Promise<UpdateTaskCommentResult>;
}

export interface TaskApprovalRepository {
  create(input: CreateTaskApprovalInput): Promise<TaskApprovalRecord>;
  findById(id: TaskApprovalId): Promise<TaskApprovalRecord | null>;
  /**
   * PostgreSQL locks the approval row `FOR UPDATE`; SQLite relies on the
   * surrounding write transaction for serialization.
   */
  findByIdForUpdate(id: TaskApprovalId): Promise<TaskApprovalRecord | null>;
  lockApproval?(id: TaskApprovalId): Promise<TaskApprovalRecord | null>;
  listByTask(taskId: TaskPublicId): Promise<TaskApprovalRecord[]>;
  listByWorkspace(query: TaskApprovalListQuery): Promise<TaskApprovalRecord[]>;
  /**
   * Batch lookup of each task's most recent approval status to avoid N+1
   * queries in task lists/boards. Returns an empty map on pre-v18 schemas.
   */
  latestStatusByTaskIds(
    workspaceId: WorkspaceId,
    taskIds: readonly TaskPublicId[],
  ): Promise<Map<TaskPublicId, TaskApprovalStatus>>;
  decideWithVersion(input: {
    id: TaskApprovalId;
    decision: "approved" | "rejected";
    decisionNote: string;
    decidedBy: UserId;
    expectedVersion?: number;
    decidedAt: string;
  }): Promise<DecideTaskApprovalResult>;
  cancelWithVersion(input: {
    id: TaskApprovalId;
    expectedVersion?: number;
    updatedAt: string;
  }): Promise<CancelTaskApprovalResult>;
}

export interface InboxItemRepository {
  create(input: CreateInboxItemInput): Promise<InboxItemRecord>;
  createIfAbsent(input: CreateInboxItemInput): Promise<InboxItemRecord | null>;
  findById(id: InboxItemId): Promise<InboxItemRecord | null>;
  listByRecipient(input: {
    workspaceId: WorkspaceId;
    recipientUserId: UserId;
    filter?: "active" | "archived" | "unread";
    kinds?: readonly InboxItemKind[];
    cursor?: {
      createdAt: string;
      id: InboxItemId;
    };
    limit?: number;
  }): Promise<InboxItemRecord[]>;
  countUnread(
    workspaceId: WorkspaceId,
    recipientUserId: UserId,
  ): Promise<number>;
  updateState(input: {
    id: InboxItemId;
    workspaceId: WorkspaceId;
    recipientUserId: UserId;
    change: { readAt: string | null } | { archivedAt: string | null };
  }): Promise<{ record: InboxItemRecord; changed: boolean } | null>;
  markAllRead(input: {
    workspaceId: WorkspaceId;
    recipientUserId: UserId;
    readAt: string;
  }): Promise<number>;
  markReadByIds(input: {
    workspaceId: WorkspaceId;
    recipientUserId: UserId;
    ids: readonly InboxItemId[];
    readAt: string;
  }): Promise<number>;
  clearBodyPreviewByCommentId(commentId: TaskCommentId): Promise<number>;
  updateBodyPreviewByCommentId(
    commentId: TaskCommentId,
    bodyPreview: string,
  ): Promise<number>;
  clearBodyPreviewByMessageId(messageId: ProjectMessageId): Promise<number>;
  updateBodyPreviewByMessageId(
    messageId: ProjectMessageId,
    bodyPreview: string,
  ): Promise<number>;
  clearBodyPreviewByReplyId(replyId: ProjectMessageReplyId): Promise<number>;
  updateBodyPreviewByReplyId(
    replyId: ProjectMessageReplyId,
    bodyPreview: string,
  ): Promise<number>;
  updateTitleByMessageId(
    messageId: ProjectMessageId,
    title: string,
  ): Promise<number>;
}

export interface TaskFollowerRepository {
  listByTask(taskId: TaskPublicId): Promise<TaskFollowerRecord[]>;
  find(taskId: TaskPublicId, userId: UserId): Promise<TaskFollowerRecord | null>;
  autoFollowIfAbsent(input: UpsertTaskFollowerInput): Promise<boolean>;
  upsertFollow(input: UpsertTaskFollowerInput): Promise<TaskFollowerRecord>;
  setUnfollowed(input: {
    taskId: TaskPublicId;
    workspaceId: WorkspaceId;
    userId: UserId;
    addedByUserId: UserId | null;
    nowIso: string;
  }): Promise<void>;
  listFollowingUserIdsByTask(taskId: TaskPublicId): Promise<UserId[]>;
  listAllWorkspaceTimezones(): Promise<
    Array<{ workspaceId: WorkspaceId; timezone: string }>
  >;
  listDueSoonCandidateTasks(
    workspaceId: WorkspaceId,
    dueDates: readonly string[],
    options?: {
      limit?: number;
      after?: { dueOn: string; taskId: TaskPublicId };
    },
  ): Promise<DueSoonCandidateTaskRecord[]>;
}

export interface TaskReactionUserRow {
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  userId: UserId;
  displayName: string;
  emoji: import("@prood/domain").ReactionEmoji;
  createdAt: string;
}

export interface TaskCommentReactionUserRow {
  commentId: TaskCommentId;
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  userId: UserId;
  displayName: string;
  emoji: import("@prood/domain").ReactionEmoji;
  createdAt: string;
}

export interface TaskReactionRepository {
  listByTask(taskId: TaskPublicId): Promise<TaskReactionUserRow[]>;
  listCommentReactionsByTask(
    taskId: TaskPublicId,
  ): Promise<TaskCommentReactionUserRow[]>;
  listByComment(commentId: TaskCommentId): Promise<TaskCommentReactionUserRow[]>;
  addTaskReaction(input: {
    taskId: TaskPublicId;
    workspaceId: WorkspaceId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
    createdAt: string;
  }): Promise<boolean>;
  removeTaskReaction(input: {
    taskId: TaskPublicId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
  }): Promise<boolean>;
  addCommentReaction(input: {
    commentId: TaskCommentId;
    taskId: TaskPublicId;
    workspaceId: WorkspaceId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
    createdAt: string;
  }): Promise<boolean>;
  removeCommentReaction(input: {
    commentId: TaskCommentId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
  }): Promise<boolean>;
}

export interface ProjectMessageRecord {
  id: ProjectMessageId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  authorUserId: UserId;
  title: string;
  body: string;
  pinnedAt: string | null;
  pinnedByUserId: UserId | null;
  convertedTaskId: TaskPublicId | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ProjectMessageReplyRecord {
  id: ProjectMessageReplyId;
  messageId: ProjectMessageId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  authorUserId: UserId;
  body: string;
  convertedTaskId: TaskPublicId | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface ProjectMessageReactionUserRow {
  messageId: ProjectMessageId;
  workspaceId: WorkspaceId;
  userId: UserId;
  displayName: string;
  emoji: import("@prood/domain").ReactionEmoji;
  createdAt: string;
}

export interface ProjectMessageReplyReactionUserRow {
  replyId: ProjectMessageReplyId;
  messageId: ProjectMessageId;
  workspaceId: WorkspaceId;
  userId: UserId;
  displayName: string;
  emoji: import("@prood/domain").ReactionEmoji;
  createdAt: string;
}

export interface ProjectMessageListCursor {
  isPinned: boolean;
  pinnedAt: string | null;
  createdAt: string;
  id: ProjectMessageId;
}

export interface ProjectMessageReplyStatsRow {
  messageId: ProjectMessageId;
  replyCount: number;
  lastReplyAt: string | null;
}

export interface ProjectMessageRepository {
  create(input: {
    id: ProjectMessageId;
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    authorUserId: UserId;
    title: string;
    body: string;
    createdAt: string;
  }): Promise<ProjectMessageRecord>;
  findById(id: ProjectMessageId): Promise<ProjectMessageRecord | null>;
  listByProject(input: {
    projectId: ProjectId;
    pinnedOnly?: boolean;
    query?: string;
    cursor?: ProjectMessageListCursor;
    limit: number;
  }): Promise<ProjectMessageRecord[]>;
  update(input: {
    id: ProjectMessageId;
    expectedVersion: number;
    title?: string;
    body?: string;
    updatedAt: string;
  }): Promise<
    | { ok: true; record: ProjectMessageRecord }
    | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT"; currentVersion?: number }
  >;
  setPinned(input: {
    id: ProjectMessageId;
    expectedVersion: number;
    pinnedAt: string | null;
    pinnedByUserId: UserId | null;
    updatedAt: string;
  }): Promise<
    | { ok: true; record: ProjectMessageRecord }
    | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT"; currentVersion?: number }
  >;
  softDelete(input: {
    id: ProjectMessageId;
    expectedVersion: number;
    deletedAt: string;
  }): Promise<
    | { ok: true; record: ProjectMessageRecord }
    | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT"; currentVersion?: number }
  >;
  setConvertedTaskId(input: {
    id: ProjectMessageId;
    convertedTaskId: TaskPublicId;
    expectedConvertedTaskId: TaskPublicId | null;
    expectedVersion: number;
    updatedAt: string;
  }): Promise<ProjectMessageRecord | null>;

  createReply(input: {
    id: ProjectMessageReplyId;
    messageId: ProjectMessageId;
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    authorUserId: UserId;
    body: string;
    createdAt: string;
  }): Promise<ProjectMessageReplyRecord>;
  findReplyById(id: ProjectMessageReplyId): Promise<ProjectMessageReplyRecord | null>;
  listRepliesByMessage(messageId: ProjectMessageId): Promise<ProjectMessageReplyRecord[]>;
  listReplyStatsByMessageIds(
    messageIds: readonly ProjectMessageId[],
  ): Promise<ProjectMessageReplyStatsRow[]>;
  listParticipantUserIds(messageId: ProjectMessageId): Promise<UserId[]>;
  updateReply(input: {
    id: ProjectMessageReplyId;
    expectedVersion: number;
    body: string;
    updatedAt: string;
  }): Promise<
    | { ok: true; record: ProjectMessageReplyRecord }
    | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT"; currentVersion?: number }
  >;
  softDeleteReply(input: {
    id: ProjectMessageReplyId;
    expectedVersion: number;
    deletedAt: string;
  }): Promise<
    | { ok: true; record: ProjectMessageReplyRecord }
    | { ok: false; reason: "NOT_FOUND" | "VERSION_CONFLICT"; currentVersion?: number }
  >;
  setReplyConvertedTaskId(input: {
    id: ProjectMessageReplyId;
    convertedTaskId: TaskPublicId;
    expectedConvertedTaskId: TaskPublicId | null;
    expectedVersion: number;
    updatedAt: string;
  }): Promise<ProjectMessageReplyRecord | null>;

  addMessageReaction(input: {
    messageId: ProjectMessageId;
    workspaceId: WorkspaceId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
    createdAt: string;
  }): Promise<boolean>;
  removeMessageReaction(input: {
    messageId: ProjectMessageId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
  }): Promise<boolean>;
  listMessageReactionsByMessageIds(
    messageIds: readonly ProjectMessageId[],
  ): Promise<ProjectMessageReactionUserRow[]>;
  addReplyReaction(input: {
    replyId: ProjectMessageReplyId;
    messageId: ProjectMessageId;
    workspaceId: WorkspaceId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
    createdAt: string;
  }): Promise<boolean>;
  removeReplyReaction(input: {
    replyId: ProjectMessageReplyId;
    userId: UserId;
    emoji: import("@prood/domain").ReactionEmoji;
  }): Promise<boolean>;
  listReplyReactionsByMessageId(
    messageId: ProjectMessageId,
  ): Promise<ProjectMessageReplyReactionUserRow[]>;
}

export interface ApprovalPolicyRepository {
  upsert(input: UpsertApprovalPolicyInput): Promise<ApprovalPolicyRecord>;
  findByWorkspaceAndId(
    workspaceId: WorkspaceId,
    policyId: string,
  ): Promise<ApprovalPolicyRecord | null>;
  updateApprovers(input: {
    workspaceId: WorkspaceId;
    policyId: string;
    approvers: readonly UserId[];
    updatedAt: string;
  }): Promise<ApprovalPolicyRecord | null>;
}

export interface ApprovalOperationRepository {
  create(input: CreateApprovalOperationInput): Promise<ApprovalOperationRecord>;
  findByWorkspaceAndId(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<ApprovalOperationRecord | null>;
  findByWorkspaceAndIdForUpdate(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<ApprovalOperationRecord | null>;
  updateState(input: {
    workspaceId: WorkspaceId;
    operationId: string;
    state: ApprovalOperationState;
    updatedAt: string;
  }): Promise<ApprovalOperationRecord | null>;
  listByTask(
    workspaceId: WorkspaceId,
    taskId: TaskPublicId,
  ): Promise<ApprovalOperationRecord[]>;
  listChangeSetOperationsByTask?(
    workspaceId: WorkspaceId,
    taskId: TaskPublicId,
  ): Promise<
    Array<{ operation: ApprovalOperationRecord; taskSubjectContentVersion: number }>
  >;
  listByWorkspaceAndType(
    workspaceId: WorkspaceId,
    operationType: WorkflowOperationType,
  ): Promise<ApprovalOperationRecord[]>;
  setSnapshotRef(input: {
    workspaceId: WorkspaceId;
    operationId: string;
    immutableSnapshotRef: ApprovalSnapshotId;
  }): Promise<void>;
  createChanges(
    inputs: readonly CreateApprovalOperationChangeInput[],
  ): Promise<ApprovalOperationChangeRecord[]>;
  listChangesByOperation(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<ApprovalOperationChangeRecord[]>;
  findCommandResult(
    workspaceId: WorkspaceId,
    commandType: WorkflowCommandType,
    commandId: string,
  ): Promise<ApprovalCommandResultRecord | null>;
  saveCommandResult(
    input: CreateApprovalCommandResultInput,
  ): Promise<ApprovalCommandResultRecord>;
  listBusinessOutboxEvents(
    workspaceId: WorkspaceId,
  ): Promise<OutboxEventRecord[]>;
}

export interface WorkflowApprovalProgressSnapshot {
  approval: TaskApprovalRecord;
  assignees: UserId[];
  answers: TaskApprovalAnswerRecord[];
  receipt: TaskApprovalReceiptRecord | null;
}

export interface WorkflowApprovalRepository {
  create(input: CreateWorkflowApprovalInput): Promise<TaskApprovalRecord>;
  findByWorkspaceAndId(
    workspaceId: WorkspaceId,
    approvalId: string,
  ): Promise<TaskApprovalRecord | null>;
  findProgressSnapshot(
    workspaceId: WorkspaceId,
    approvalId: string,
  ): Promise<WorkflowApprovalProgressSnapshot | null>;
  lockByWorkspaceAndId(
    workspaceId: WorkspaceId,
    approvalId: string,
  ): Promise<TaskApprovalRecord | null>;
  findByCreateKey(
    workspaceId: WorkspaceId,
    createIdempotencyKey: string,
  ): Promise<TaskApprovalRecord | null>;
  findByOperationStep(
    workspaceId: WorkspaceId,
    operationId: string,
    approvalStepId: string,
    occurrence: number,
  ): Promise<TaskApprovalRecord | null>;
  listAssignees(approvalId: TaskApprovalId): Promise<UserId[]>;
  replaceAssigneeInPlace(input: {
    approvalId: TaskApprovalId;
    fromUserId: UserId;
    toUserId: UserId;
    updatedAt: string;
  }): Promise<boolean>;
  findAnswerByKey(
    workspaceId: WorkspaceId,
    requestKey: string,
  ): Promise<TaskApprovalAnswerRecord | null>;
  findAnswerByApprovalAndActor(
    approvalId: TaskApprovalId,
    actorUserId: UserId,
  ): Promise<TaskApprovalAnswerRecord | null>;
  findAnswerByApprovalAndSlot(
    approvalId: TaskApprovalId,
    slotUserId: UserId,
  ): Promise<TaskApprovalAnswerRecord | null>;
  listAnswers(approvalId: TaskApprovalId): Promise<TaskApprovalAnswerRecord[]>;
  createAnswer(
    input: CreateTaskApprovalAnswerInput,
  ): Promise<TaskApprovalAnswerRecord>;
  findReassignmentByKey(
    workspaceId: WorkspaceId,
    requestKey: string,
  ): Promise<TaskApprovalReassignmentRecord | null>;
  createReassignment(
    input: CreateTaskApprovalReassignmentInput,
  ): Promise<TaskApprovalReassignmentRecord>;
  listReassignments(
    approvalId: TaskApprovalId,
  ): Promise<TaskApprovalReassignmentRecord[]>;
  findDelegationByKey(
    workspaceId: WorkspaceId,
    requestKey: string,
  ): Promise<ApprovalDelegationRecord | null>;
  findDelegationByWorkspaceAndId(
    workspaceId: WorkspaceId,
    delegationId: string,
  ): Promise<ApprovalDelegationRecord | null>;
  findDelegationByWorkspaceAndIdForUpdate(
    workspaceId: WorkspaceId,
    delegationId: string,
  ): Promise<ApprovalDelegationRecord | null>;
  listDelegationsForUser(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<ApprovalDelegationRecord[]>;
  listActiveDelegationsForWorkspace?(
    workspaceId: WorkspaceId,
    nowMs: number,
  ): Promise<ApprovalDelegationRecord[]>;
  createDelegation(
    input: CreateApprovalDelegationInput,
  ): Promise<ApprovalDelegationRecord>;
  revokeDelegation(input: {
    workspaceId: WorkspaceId;
    delegationId: ApprovalDelegationId;
    revokedAtMs: number;
  }): Promise<ApprovalDelegationRecord | null>;
  revokeAllActiveDelegationsForUser?(input: {
    workspaceId?: WorkspaceId;
    userId: UserId;
    revokedAtMs: number;
  }): Promise<ApprovalDelegationRecord[]>;
  hasActiveDelegation(input: {
    workspaceId: WorkspaceId;
    fromUserId: UserId;
    toUserId: UserId;
    nowMs: number;
  }): Promise<boolean>;
  listPendingDueForUpdate(nowMs: number): Promise<TaskApprovalRecord[]>;
  markTerminal(input: {
    id: TaskApprovalId;
    status: Exclude<TaskApprovalStatus, "pending">;
    decidedBy: UserId | null;
    decidedAt: string;
    decidedAtMs: number;
    cancelIdempotencyKey?: string | null;
  }): Promise<TaskApprovalRecord | null>;
  createReceipt(
    input: TaskApprovalReceiptRecord,
  ): Promise<TaskApprovalReceiptRecord>;
  findReceiptByWorkspaceAndApproval(
    workspaceId: WorkspaceId,
    approvalId: string,
  ): Promise<TaskApprovalReceiptRecord | null>;
  listDecisionOutboxEvents(
    workspaceId: WorkspaceId,
  ): Promise<OutboxEventRecord[]>;
  listPendingAssignedForUser(
    workspaceId: WorkspaceId,
    userId: UserId,
    nowMs: number,
  ): Promise<TaskApprovalRecord[]>;
  listInboxAssignedForUser?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<TaskApprovalRecord[]>;
  listPendingDelegatedForUser(
    workspaceId: WorkspaceId,
    userId: UserId,
    nowMs: number,
  ): Promise<Array<{ approval: TaskApprovalRecord; onBehalfOfUserId: UserId }>>;
  listInboxDelegatedForUser?(
    workspaceId: WorkspaceId,
    userId: UserId,
    nowMs: number,
  ): Promise<Array<{ approval: TaskApprovalRecord; onBehalfOfUserId: UserId }>>;
  listPendingForWorkspace(
    workspaceId: WorkspaceId,
    nowMs: number,
  ): Promise<TaskApprovalRecord[]>;
  listByOperation(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<TaskApprovalRecord[]>;
  createSnapshot(
    input: CreateApprovalSnapshotInput,
  ): Promise<ApprovalSnapshotRecord>;
  findSnapshotByWorkspaceAndId(
    workspaceId: WorkspaceId,
    snapshotId: string,
  ): Promise<ApprovalSnapshotRecord | null>;
  linkSnapshotToApproval(input: {
    workspaceId: WorkspaceId;
    snapshotId: string;
    approvalId: TaskApprovalId;
  }): Promise<void>;
}

export type WorkflowDeliveryEventType =
  | "operation.requested"
  | "approval.decision.committed";

export interface WorkflowDeliveryRecord {
  readonly seq: number;
  readonly id: WorkflowDeliveryId;
  readonly workspaceId: WorkspaceId;
  readonly eventId: string;
  readonly eventType: WorkflowDeliveryEventType;
  readonly payloadJson: string;
  readonly attempt: number;
  readonly leaseToken: string | null;
  readonly leaseExpiresAtMs: number | null;
  readonly confirmedLeaseToken: string | null;
  readonly confirmedReceipt: string | null;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
}

export interface EnqueueWorkflowDeliveryInput {
  readonly id: WorkflowDeliveryId;
  readonly workspaceId: WorkspaceId;
  readonly eventId: string;
  readonly eventType: WorkflowDeliveryEventType;
  readonly payloadJson: string;
  readonly createdAt: string;
}

export interface WorkflowDeliveryRepository {
  findConfirmedRunPayload(
    workspaceId: WorkspaceId,
    eventId: string,
    runId: string,
  ): Promise<string | null>;
  enqueue(input: EnqueueWorkflowDeliveryInput): Promise<WorkflowDeliveryRecord>;
  claimNext(input: {
    workspaceId: WorkspaceId;
    leaseToken: string;
    nowMs: number;
    leaseExpiresAtMs: number;
  }): Promise<WorkflowDeliveryRecord | null>;
  confirm(input: {
    workspaceId: WorkspaceId;
    deliveryId: string;
    leaseToken: string;
    receipt: string;
    confirmedAt: string;
  }): Promise<boolean>;
  purgeConfirmedBefore?(beforeIso: string, limit?: number): Promise<number>;
}

export type HostPortCommandType = "apply" | "close" | "record";

export interface WorkflowCommandResultRecord {
  readonly workspaceId: WorkspaceId;
  readonly commandType: HostPortCommandType;
  readonly commandId: string;
  readonly operationId: string;
  readonly fingerprint: string;
  readonly outcomeJson: string;
  readonly createdAt: string;
}

export interface ApprovalOperationReflectionRecord {
  readonly seq: number;
  readonly workspaceId: WorkspaceId;
  readonly operationId: string;
  readonly commandId: string;
  readonly target: string;
  readonly status: "reflected" | "failed";
  readonly reference: string | null;
  readonly recordedAtMs: number;
  readonly createdAt: string;
}

export interface WorkflowCommandRepository {
  findResult(
    workspaceId: WorkspaceId,
    commandType: HostPortCommandType,
    commandId: string,
  ): Promise<WorkflowCommandResultRecord | null>;
  saveResult(
    input: WorkflowCommandResultRecord,
  ): Promise<WorkflowCommandResultRecord>;
  listResultsByOperation(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<WorkflowCommandResultRecord[]>;
  createReflection(input: {
    workspaceId: WorkspaceId;
    operationId: string;
    commandId: string;
    target: string;
    status: "reflected" | "failed";
    reference: string | null;
    recordedAtMs: number;
    createdAt: string;
  }): Promise<ApprovalOperationReflectionRecord>;
  listReflections(
    workspaceId: WorkspaceId,
    operationId: string,
  ): Promise<ApprovalOperationReflectionRecord[]>;
}

export interface TimelineCursorRecord {
  readonly token: string;
  readonly workspaceId: WorkspaceId;
  readonly taskId: TaskPublicId;
  readonly viewerUserId: UserId;
  readonly viewId: string;
  readonly accessVersion: string;
  readonly filterJson: string;
  readonly upperSortKey: string;
  readonly lastSortKey: string;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface TimelineCommentSubmissionRecord {
  readonly workspaceId: WorkspaceId;
  readonly actorUserId: UserId;
  readonly submissionId: string;
  readonly taskId: TaskPublicId;
  readonly audience: "participants" | "internal";
  readonly bodyFormat: "plain";
  readonly requestFingerprint: string;
  readonly status: "committed" | "rejected";
  readonly commentId: TaskCommentId | null;
  readonly committedAt: string | null;
  readonly rejectedCode: string | null;
  readonly rejectedMessage: string | null;
  readonly createdAt: string;
}

interface TaskBookmarkKey {
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  userId: UserId;
}
interface TaskBookmarkRecord {
  commentId: string | null;
  projectionVersion: number | null;
  revision: number;
  operationId: string;
}

export type TaskActivityRecord = Pick<OutboxEventRecord,
  "id" | "eventId" | "eventType" | "action" | "actorUserId" | "targetType" | "targetId" | "occurredAt" | "payload">;

export interface TaskTimelineRepository {
  listActivity(workspaceId: WorkspaceId, taskId: TaskPublicId): Promise<TaskActivityRecord[]>;
  bookmarkCommentVersion(key: TaskBookmarkKey, id: string, lock: boolean): Promise<number | null>;
  readBookmark(key: TaskBookmarkKey): Promise<TaskBookmarkRecord | null>;
  writeBookmark(key: TaskBookmarkKey, next: TaskBookmarkRecord): Promise<boolean>;
  deletedVersions(taskId: TaskPublicId): Promise<Pick<TaskCommentRecord, "id" | "version">[]>;
  summarize(input: {
    workspaceId: WorkspaceId;
    taskId: TaskPublicId;
    from: string;
    until: string;
  }): Promise<{ family: "comment" | "activity"; count: number; firstId: string | null }[]>;
  readWindow(input: {
    workspaceId: WorkspaceId;
    taskId: TaskPublicId;
    newer?: boolean;
    anchorId?: string;
    before?: string;
    eventTypes: readonly string[];
    limit: number;
  }): Promise<{ comments: TaskCommentRecord[]; events: TaskActivityRecord[]; hasOlder?: boolean }>;
  createCursor(input: TimelineCursorRecord): Promise<TimelineCursorRecord>;
  findCursorByToken(token: string): Promise<TimelineCursorRecord | null>;
  deleteExpiredCursors(nowIso: string): Promise<number>;
  findSubmission(
    workspaceId: WorkspaceId,
    actorUserId: UserId,
    submissionId: string,
  ): Promise<TimelineCommentSubmissionRecord | null>;
  createSubmissionIfAbsent(
    input: TimelineCommentSubmissionRecord,
  ): Promise<boolean>;
}

export interface ScheduledJobRecord {
  id: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  kind: ScheduledJobKind;
  enabled: boolean;
  cronExpr: string;
  misfirePolicy: ScheduleMisfirePolicy;
  configJson: string;
  actorUserId: UserId;
  nextRunAt: string | null;
  lastRunAt: string | null;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduledJobRecordInput {
  id: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  kind: ScheduledJobKind;
  enabled: boolean;
  cronExpr: string;
  misfirePolicy: ScheduleMisfirePolicy;
  configJson: string;
  actorUserId: UserId;
  nextRunAt: string | null;
  createdAt: string;
}

export interface UpdateScheduledJobRecordInput {
  id: ScheduledJobId;
  expectedVersion: number;
  name?: string;
  enabled?: boolean;
  cronExpr?: string;
  misfirePolicy?: ScheduleMisfirePolicy;
  configJson?: string;
  actorUserId?: UserId;
  nextRunAt?: string | null;
  updatedAt: string;
}

export type UpdateScheduledJobRecordResult =
  | { ok: true; record: ScheduledJobRecord }
  | { ok: false; reason: "VERSION_CONFLICT"; currentVersion: number }
  | { ok: false; reason: "NOT_FOUND" };

export interface ScheduledJobRunRecord {
  id: ScheduledJobRunId;
  jobId: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  slotKey: string;
  scheduledFor: string;
  status: ScheduledJobRunStatus;
  workerId: string;
  resultJson: string;
  startedAt: string;
  finishedAt: string;
}

export interface CreateScheduledJobRunInput {
  id: ScheduledJobRunId;
  jobId: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  slotKey: string;
  scheduledFor: string;
  status: ScheduledJobRunStatus;
  workerId: string;
  resultJson: string;
  startedAt: string;
  finishedAt: string;
}

export interface ScheduledJobStats {
  /** Seconds since the oldest currently claimable item became eligible; null if none. */
  oldestDueAgeSeconds: number | null;
  total: number;
  enabled: number;
  due: number;
  leased: number;
}

export interface ScheduledJobRepository {
  create(input: CreateScheduledJobRecordInput): Promise<ScheduledJobRecord>;
  findById(id: ScheduledJobId): Promise<ScheduledJobRecord | null>;
  findByIdForUpdate(id: ScheduledJobId): Promise<ScheduledJobRecord | null>;
  findByProjectAndName(
    projectId: ProjectId,
    name: string,
  ): Promise<ScheduledJobRecord | null>;
  listByProject(projectId: ProjectId): Promise<ScheduledJobRecord[]>;
  listEnabledByWorkspaceForUpdate(
    workspaceId: WorkspaceId,
  ): Promise<ScheduledJobRecord[]>;
  updateWithVersion(
    input: UpdateScheduledJobRecordInput,
  ): Promise<UpdateScheduledJobRecordResult>;
  deleteById(id: ScheduledJobId, expectedVersion: number): Promise<boolean>;
  claimNextDueJob(input: {
    workerId: string;
    leaseToken: string;
    nowIso: string;
    leaseExpiresAt: string;
  }): Promise<ScheduledJobRecord | null>;
  finishJobLease(input: {
    id: ScheduledJobId;
    leaseToken: string;
    expectedVersion?: number;
    nextRunAt: string | null;
    lastRunAt: string;
    updatedAt: string;
  }): Promise<boolean>;
  releaseJobLease(input: {
    id: ScheduledJobId;
    leaseToken: string;
    nextRunAt?: string | null;
    deferUntilIso?: string;
    updatedAt: string;
  }): Promise<boolean>;
  insertRunSlotIfAbsent(
    input: CreateScheduledJobRunInput,
  ): Promise<ScheduledJobRunRecord | null>;
  updateRunResult(input: {
    id: ScheduledJobRunId;
    status: ScheduledJobRunStatus;
    resultJson: string;
    finishedAt: string;
  }): Promise<void>;
  listRunsByJob(
    jobId: ScheduledJobId,
    limit?: number,
  ): Promise<ScheduledJobRunRecord[]>;
  getStats(nowIso: string): Promise<ScheduledJobStats>;
  purgeRunsBefore?(beforeIso: string, limit?: number): Promise<number>;
}

export type PublishedRuleSchemaKind = "draflow.rule" | "draflow.decisionTable";

export interface PublishedRuleRevisionRecord {
  id: PublishedRuleRevisionId;
  workspaceId: WorkspaceId;
  ruleId: string;
  revision: number;
  schemaKind: PublishedRuleSchemaKind;
  definitionJson: string;
  contentDigest: string;
  testsJson: string | null;
  publishedBy: UserId;
  publishedAt: string;
}

export interface CreatePublishedRuleRevisionInput {
  id: PublishedRuleRevisionId;
  workspaceId: WorkspaceId;
  ruleId: string;
  revision: number;
  schemaKind: PublishedRuleSchemaKind;
  definitionJson: string;
  contentDigest: string;
  testsJson: string | null;
  publishedBy: UserId;
  publishedAt: string;
}

export interface PublishedRuleRepository {
  lockForPublish(workspaceId: WorkspaceId, ruleId: string): Promise<void>;
  insertIfAbsent(
    input: CreatePublishedRuleRevisionInput,
  ): Promise<PublishedRuleRevisionRecord | null>;
  findByWorkspaceAndKey(
    workspaceId: WorkspaceId,
    ruleId: string,
    revision: number,
  ): Promise<PublishedRuleRevisionRecord | null>;
  findLatestByWorkspaceAndRuleId(
    workspaceId: WorkspaceId,
    ruleId: string,
  ): Promise<PublishedRuleRevisionRecord | null>;
  listByWorkspaceAndRuleId(
    workspaceId: WorkspaceId,
    ruleId: string,
  ): Promise<PublishedRuleRevisionRecord[]>;
}

export interface UserNotificationPreferencesRecord {
  workspaceId: WorkspaceId;
  userId: UserId;
  deliveryMode: EmailDeliveryMode;
  digestHour: number;
  contentPolicy: EmailContentPolicy;
  enabledKinds: EmailNotificationKindsConfig;
  inAppKinds: InAppNotificationKindsConfig;
  bouncedAt: string | null;
  bounceReason: string | null;
  bounceCount: number;
  deliveryStopped: boolean;
  updatedAt: string;
}

export interface UpsertNotificationPreferencesInput {
  workspaceId: WorkspaceId;
  userId: UserId;
  deliveryMode: EmailDeliveryMode;
  digestHour: number;
  contentPolicy: EmailContentPolicy;
  enabledKinds: EmailNotificationKindsConfig;
  inAppKinds: InAppNotificationKindsConfig;
  bouncedAt?: string | null;
  bounceReason?: string | null;
  bounceCount?: number;
  deliveryStopped: boolean;
  updatedAt: string;
}

export interface EmailNotificationRecord {
  id: EmailNotificationId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  recipientUserId: UserId;
  kind: EmailNotificationKind;
  sourceEventId: string;
  dedupeKey: string;
  taskId: TaskPublicId | null;
  commentId: string | null;
  approvalId: string | null;
  payloadJson: string;
  deliveryStatus: EmailDeliveryStatus;
  suppressionReason: EmailSuppressionReason | null;
  attempts: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string;
  sentAt: string | null;
  messageId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EnqueueEmailNotificationInput {
  id: EmailNotificationId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  recipientUserId: UserId;
  kind: EmailNotificationKind;
  sourceEventId: string;
  dedupeKey: string;
  taskId: TaskPublicId | null;
  commentId: string | null;
  approvalId: string | null;
  payloadJson: string;
  deliveryStatus: "pending" | "digest_pending";
  nextAttemptAt: string;
  createdAt: string;
}

export interface EmailNotificationStats {
  /** Seconds since the oldest currently claimable item became eligible; null if none. */
  oldestDueAgeSeconds: number | null;
  pending: number;
  digestPending: number;
  leased: number;
  sent: number;
  suppressed: number;
  failed: number;
  bounced: number;
}

export interface NotificationRepository {
  findPreferences(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<UserNotificationPreferencesRecord | null>;
  findPreferencesForUpdate?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<UserNotificationPreferencesRecord | null>;
  upsertPreferences(
    input: UpsertNotificationPreferencesInput,
  ): Promise<UserNotificationPreferencesRecord>;
  recordBounce(input: {
    workspaceId: WorkspaceId;
    userId: UserId;
    reason: string;
    bouncedAt: string;
    permanent: boolean;
    maxSoftBounces: number;
  }): Promise<UserNotificationPreferencesRecord>;
  resetBounce(input: {
    workspaceId: WorkspaceId;
    userId: UserId;
    updatedAt: string;
  }): Promise<UserNotificationPreferencesRecord>;
  enqueueIfAbsent(
    input: EnqueueEmailNotificationInput,
  ): Promise<EmailNotificationRecord | null>;
  claimNextImmediateBatch(input: {
    workerId: string;
    leaseToken: string;
    nowIso: string;
    leaseExpiresAt: string;
    limit: number;
  }): Promise<EmailNotificationRecord[]>;
  claimNextDueDigestGroup(input: {
    workerId: string;
    leaseToken: string;
    nowIso: string;
    leaseExpiresAt: string;
    limit: number;
  }): Promise<EmailNotificationRecord[]>;
  renewLease(input: {
    ids: readonly EmailNotificationId[];
    leaseToken: string;
    leaseExpiresAt: string;
    updatedAt: string;
  }): Promise<EmailNotificationId[]>;
  suppressByTaskIds(input: {
    workspaceId: WorkspaceId;
    taskIds: readonly TaskPublicId[];
    reason: EmailSuppressionReason;
    updatedAt: string;
  }): Promise<EmailNotificationRecord[]>;
  reschedulePendingForUser(input: {
    workspaceId: WorkspaceId;
    userId: UserId;
    fromStatus: "pending" | "digest_pending";
    toStatus: "pending" | "digest_pending";
    nextAttemptAt: string;
    updatedAt: string;
  }): Promise<number>;
  listDigestPendingUsersByWorkspace?(
    workspaceId: WorkspaceId,
    nowIso: string,
  ): Promise<UserId[]>;
  deferLeasedToDigest(input: {
    ids: readonly EmailNotificationId[];
    leaseToken: string;
    nextAttemptAt: string;
    updatedAt: string;
  }): Promise<number>;
  markSent(input: {
    ids: readonly EmailNotificationId[];
    leaseToken: string;
    sentAt: string;
    messageId: string | null;
    updatedAt: string;
  }): Promise<number>;
  markSuppressed(input: {
    ids: readonly EmailNotificationId[];
    leaseToken: string;
    reason: EmailSuppressionReason;
    updatedAt: string;
  }): Promise<number>;
  markRetryOrFailed(input: {
    ids: readonly EmailNotificationId[];
    leaseToken: string;
    nextAttemptAt: string;
    lastError: string;
    terminal: boolean;
    bounced?: boolean;
    digestMode?: boolean;
    updatedAt: string;
  }): Promise<number>;
  listByRecipient(
    workspaceId: WorkspaceId,
    userId: UserId,
    limit?: number,
  ): Promise<EmailNotificationRecord[]>;
  getQueueStats(nowIso: string): Promise<EmailNotificationStats>;
  purgeTerminalBefore?(beforeIso: string, limit?: number): Promise<number>;
}

export interface WorkspaceAiSettingsRecord {
  readonly workspaceId: WorkspaceId;
  readonly enabled: boolean;
  readonly providerKind: AiProviderKind;
  readonly baseUrl: string | null;
  readonly apiKeyEncrypted: string | null;
  readonly apiKeyLast4: string | null;
  readonly cloud?: import("@prood/domain").CloudSettings;
  readonly models: AiModelsConfig;
  readonly monthlyBudgetMicros: number | null;
  readonly monthlyTokenLimit: number | null;
  readonly timeoutMs: number;
  readonly updatedBy: UserId | null;
  readonly updatedAt: string;
}

export interface UpsertWorkspaceAiSettingsInput {
  readonly workspaceId: WorkspaceId;
  readonly enabled: boolean;
  readonly providerKind: AiProviderKind;
  readonly baseUrl: string | null;
  readonly apiKeyEncrypted: string | null;
  readonly apiKeyLast4: string | null;
  readonly cloud?: import("@prood/domain").CloudSettings;
  readonly models: AiModelsConfig;
  readonly monthlyBudgetMicros: number | null;
  readonly monthlyTokenLimit: number | null;
  readonly timeoutMs: number;
  readonly updatedBy: UserId;
  readonly updatedAt: string;
}

export type AiTargetType = "task" | "note" | "project" | "workspace";

export interface AiProposalRecord {
  readonly id: AiProposalId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly sourceType: AiTargetType;
  readonly sourceId: string;
  readonly title: string;
  readonly contentJson: string;
  readonly status: AiProposalStatus;
  readonly savedNoteId: NoteId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateAiProposalInput {
  readonly id: AiProposalId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly sourceType: AiTargetType;
  readonly sourceId: string;
  readonly title: string;
  readonly contentJson: string;
  readonly status: AiProposalStatus;
  readonly savedNoteId: NoteId | null;
  readonly createdAt: string;
}

export interface AiExecutionLogRecord {
  readonly id: AiExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly model: string;
  readonly targetType: AiTargetType;
  readonly targetId: string;
  readonly outcome: AiExecutionOutcome;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly resultNoteId: NoteId | null;
  readonly resultProposalId: AiProposalId | null;
  readonly errorCode: string | null;
  readonly leaseExpiresAt: string | null;
  readonly createdAt: string;
}

export interface CreateAiExecutionLogInput {
  readonly id: AiExecutionId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly actorUserId: UserId;
  readonly purpose: AiPurpose;
  readonly model: string;
  readonly targetType: AiTargetType;
  readonly targetId: string;
  readonly outcome: AiExecutionOutcome;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly resultNoteId: NoteId | null;
  readonly resultProposalId: AiProposalId | null;
  readonly errorCode: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly createdAt: string;
}

export interface FinalizeAiExecutionLogInput {
  readonly id: AiExecutionId;
  readonly model: string;
  readonly outcome: Exclude<AiExecutionOutcome, "in_progress">;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly resultNoteId: NoteId | null;
  readonly resultProposalId: AiProposalId | null;
  readonly errorCode: string | null;
}

export interface AiUsageTotals {
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
  readonly executionCount: number;
}

export interface AiExecutionStats {
  readonly inFlight: number;
  readonly expiredInFlight: number;
  readonly oldestExpiredInFlightAt?: string | null;
  readonly succeeded: number;
  readonly failed: number;
  readonly denied: number;
  readonly budgetExceeded: number;
  readonly timeout: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
}

export interface AiRepository {
  findSettings(
    workspaceId: WorkspaceId,
  ): Promise<WorkspaceAiSettingsRecord | null>;
  findSettingsForUpdate(
    workspaceId: WorkspaceId,
  ): Promise<WorkspaceAiSettingsRecord | null>;
  upsertSettings(
    input: UpsertWorkspaceAiSettingsInput,
  ): Promise<WorkspaceAiSettingsRecord>;
  createProposal(input: CreateAiProposalInput): Promise<AiProposalRecord>;
  listProposals(input: {
    workspaceId: WorkspaceId;
    actorUserId?: UserId;
    allowedProjectIds?: readonly ProjectId[];
    before?: { readonly createdAt: string; readonly id: AiProposalId };
    limit?: number;
  }): Promise<AiProposalRecord[]>;
  createExecutionLog(
    input: CreateAiExecutionLogInput,
  ): Promise<AiExecutionLogRecord>;
  finalizeExecutionLog(
    input: FinalizeAiExecutionLogInput,
  ): Promise<AiExecutionLogRecord | null>;
  countActiveInFlight(
    workspaceId: WorkspaceId,
    nowIso: string,
  ): Promise<number>;
  listExecutionLogs(input: {
    workspaceId: WorkspaceId;
    actorUserId?: UserId;
    allowedProjectIds?: readonly ProjectId[];
    limit?: number;
  }): Promise<AiExecutionLogRecord[]>;
  getUsageTotalsSince(
    workspaceId: WorkspaceId,
    sinceIso: string,
  ): Promise<AiUsageTotals>;
  getExecutionStats?(nowIso: string): Promise<AiExecutionStats>;
  purgeExecutionLogsBefore?(
    beforeIso: string,
    limit?: number,
    nowIso?: string,
  ): Promise<number>;
  purgeProposalsBefore?(beforeIso: string, limit?: number): Promise<number>;
}

export interface TaskTemplateRecord {
  readonly id: TaskTemplateId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly name: string;
  readonly description: string;
  readonly payloadJson: string;
  readonly version: number;
  readonly createdByUserId: UserId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectTemplateRecord {
  readonly id: ProjectTemplateId;
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  readonly description: string;
  readonly visibility: import("@prood/domain").ProjectTemplateVisibility;
  readonly payloadJson: string;
  readonly version: number;
  readonly latestVersion: number;
  readonly createdByUserId: UserId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectTemplateVersionRecord {
  readonly id: import("@prood/domain").ProjectTemplateVersionId;
  readonly templateId: ProjectTemplateId;
  readonly workspaceId: WorkspaceId;
  readonly version: number;
  readonly name: string;
  readonly description: string;
  readonly visibility: import("@prood/domain").ProjectTemplateVisibility;
  readonly payloadJson: string;
  readonly changeNote: string;
  readonly createdByUserId: UserId | null;
  readonly createdAt: string;
}

export type UpdateTemplateRecordResult<T> =
  | { readonly ok: true; readonly record: T }
  | { readonly ok: false; readonly reason: "VERSION_CONFLICT"; readonly currentVersion: number }
  | { readonly ok: false; readonly reason: "NOT_FOUND" };

export interface TaskTemplateRepository {
  create(input: {
    id: TaskTemplateId;
    workspaceId: WorkspaceId;
    projectId: ProjectId | null;
    name: string;
    description: string;
    payloadJson: string;
    createdByUserId: UserId | null;
    createdAt: string;
  }): Promise<TaskTemplateRecord>;
  findById(id: TaskTemplateId): Promise<TaskTemplateRecord | null>;
  findByIdForUpdate(id: TaskTemplateId): Promise<TaskTemplateRecord | null>;
  listWorkspaceScoped(workspaceId: WorkspaceId): Promise<TaskTemplateRecord[]>;
  listForProjectContext(
    workspaceId: WorkspaceId,
    projectId: ProjectId,
  ): Promise<TaskTemplateRecord[]>;
  countByScope(
    workspaceId: WorkspaceId,
    projectId: ProjectId | null,
  ): Promise<number>;
  updateWithVersion(input: {
    id: TaskTemplateId;
    expectedVersion: number;
    name?: string;
    description?: string;
    payloadJson?: string;
    updatedAt: string;
  }): Promise<UpdateTemplateRecordResult<TaskTemplateRecord>>;
  deleteById(id: TaskTemplateId): Promise<boolean>;
}

export interface ProjectTemplateRepository {
  create(input: {
    id: ProjectTemplateId;
    workspaceId: WorkspaceId;
    name: string;
    description: string;
    visibility?: import("@prood/domain").ProjectTemplateVisibility;
    payloadJson: string;
    createdByUserId: UserId | null;
    createdAt: string;
  }): Promise<ProjectTemplateRecord>;
  findById(id: ProjectTemplateId): Promise<ProjectTemplateRecord | null>;
  findByIdForUpdate(id: ProjectTemplateId): Promise<ProjectTemplateRecord | null>;
  listByWorkspace(workspaceId: WorkspaceId): Promise<ProjectTemplateRecord[]>;
  countByWorkspace(workspaceId: WorkspaceId): Promise<number>;
  updateWithVersion(input: {
    id: ProjectTemplateId;
    expectedVersion: number;
    name?: string;
    description?: string;
    visibility?: import("@prood/domain").ProjectTemplateVisibility;
    payloadJson?: string;
    updatedAt: string;
  }): Promise<UpdateTemplateRecordResult<ProjectTemplateRecord>>;
  deleteById(id: ProjectTemplateId): Promise<boolean>;
  createVersion?(input: {
    id: import("@prood/domain").ProjectTemplateVersionId;
    templateId: ProjectTemplateId;
    workspaceId: WorkspaceId;
    version: number;
    name: string;
    description: string;
    visibility: import("@prood/domain").ProjectTemplateVisibility;
    payloadJson: string;
    changeNote: string;
    createdByUserId: UserId | null;
    createdAt: string;
  }): Promise<ProjectTemplateVersionRecord>;
  listVersions?(templateId: ProjectTemplateId): Promise<ProjectTemplateVersionRecord[]>;
  findVersion?(
    templateId: ProjectTemplateId,
    version: number,
  ): Promise<ProjectTemplateVersionRecord | null>;
  listDerivedProjects?(
    workspaceId: WorkspaceId,
    templateId: ProjectTemplateId,
  ): Promise<Array<{ projectId: ProjectId; visibility: ProjectVisibility }>>;
}

export interface TaskRecurrenceRecord {
  id: TaskRecurrenceId;
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  frequency: RecurrenceFrequency;
  interval: number;
  daysOfWeekJson: string;
  dayOfMonth: number | null;
  endMode: RecurrenceEndMode;
  endDate: string | null;
  maxOccurrences: number | null;
  occurrencesCreated: number;
  enabled: boolean;
  lastTriggeredAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecurrenceRunRecord {
  id: string;
  recurrenceId: TaskRecurrenceId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  slotKey: string;
  sourceTaskId: TaskPublicId;
  spawnedTaskId: TaskPublicId | null;
  createdAt: string;
}

export interface CsvExportJobRecord {
  id: CsvExportId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  requestedByUserId: UserId | null;
  tokenHash: string;
  status: CsvExportJobStatus;
  format: CsvExportFormat;
  rowCount: number;
  byteCount: number;
  csvPayload: string | null;
  expiresAt: string;
  generatedAt: string | null;
  downloadedAt: string | null;
  createdAt: string;
}

export type UpdateTaskRecurrenceResult =
  | { ok: true; record: TaskRecurrenceRecord }
  | {
      ok: false;
      reason: "NOT_FOUND" | "VERSION_CONFLICT";
      currentVersion?: number;
    };

export interface TaskRecurrenceRepository {
  findByTaskId(taskId: TaskPublicId): Promise<TaskRecurrenceRecord | null>;
  findByTaskIdForUpdate(
    taskId: TaskPublicId,
  ): Promise<TaskRecurrenceRecord | null>;
  create(input: {
    id: TaskRecurrenceId;
    taskId: TaskPublicId;
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    frequency: RecurrenceFrequency;
    interval: number;
    daysOfWeekJson: string;
    dayOfMonth: number | null;
    endMode: RecurrenceEndMode;
    endDate: string | null;
    maxOccurrences: number | null;
    enabled: boolean;
    createdAt: string;
  }): Promise<TaskRecurrenceRecord>;
  updateWithVersion(input: {
    id: TaskRecurrenceId;
    expectedVersion: number;
    projectId?: ProjectId;
    frequency: RecurrenceFrequency;
    interval: number;
    daysOfWeekJson: string;
    dayOfMonth: number | null;
    endMode: RecurrenceEndMode;
    endDate: string | null;
    maxOccurrences: number | null;
    enabled: boolean;
    updatedAt: string;
  }): Promise<UpdateTaskRecurrenceResult>;
  transferToTask(input: {
    id: TaskRecurrenceId;
    expectedVersion: number;
    nextTaskId: TaskPublicId;
    projectId?: ProjectId;
    occurrencesCreated: number;
    lastTriggeredAt: string;
    updatedAt: string;
  }): Promise<TaskRecurrenceRecord | null>;
  updateProjectForTaskIds?(
    taskIds: readonly TaskPublicId[],
    projectId: ProjectId,
    updatedAt: string,
  ): Promise<void>;
  deleteByTaskId(taskId: TaskPublicId): Promise<boolean>;
  findRunBySlot(
    recurrenceId: TaskRecurrenceId,
    slotKey: string,
  ): Promise<TaskRecurrenceRunRecord | null>;
  recordRun(input: {
    id: string;
    recurrenceId: TaskRecurrenceId;
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    slotKey: string;
    sourceTaskId: TaskPublicId;
    spawnedTaskId: TaskPublicId | null;
    createdAt: string;
  }): Promise<TaskRecurrenceRunRecord | null>;
  purgeHistoricalRunsBefore?(
    beforeIso: string,
    limit?: number,
  ): Promise<number>;
}

export interface CsvExportJobRepository {
  create(input: {
    id: CsvExportId;
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    requestedByUserId: UserId | null;
    tokenHash: string;
    format: CsvExportFormat;
    expiresAt: string;
    createdAt: string;
  }): Promise<CsvExportJobRecord>;
  findById(id: CsvExportId): Promise<CsvExportJobRecord | null>;
  findByIdForUpdate(id: CsvExportId): Promise<CsvExportJobRecord | null>;
  markReady(input: {
    id: CsvExportId;
    rowCount: number;
    byteCount: number;
    csvPayload: string;
    generatedAt: string;
    nowIso: string;
  }): Promise<CsvExportJobRecord | null>;
  consumeForDelivery(input: {
    id: CsvExportId;
    downloadedAt: string;
    nowIso: string;
  }): Promise<CsvExportJobRecord | null>;
  purgeExpiredBefore?(
    beforeIso: string,
    limit: number,
    options?: { projectId?: ProjectId },
  ): Promise<number>;
}

export interface WorkspaceCustomFieldRecord {
  readonly id: import("@prood/domain").WorkspaceCustomFieldId;
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  readonly description: string;
  readonly fieldType: CustomFieldType;
  readonly unit: string | null;
  readonly required: boolean;
  readonly options: CustomFieldOptionDefinition[];
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export interface UpdateWorkspaceCustomFieldInput {
  readonly expectedVersion: number;
  readonly name?: string;
  readonly description?: string;
  readonly unit?: string | null;
  readonly required?: boolean;
  readonly options?: readonly CustomFieldOptionDefinition[];
  readonly updatedAt: string;
}

export type UpdateWorkspaceCustomFieldResult =
  | { readonly kind: "updated"; readonly field: WorkspaceCustomFieldRecord }
  | { readonly kind: "not_found" }
  | { readonly kind: "version_conflict" }
  | { readonly kind: "duplicate_name" };

export interface CustomFieldDefinitionRecord {
  readonly id: CustomFieldId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly libraryFieldId?: import("@prood/domain").WorkspaceCustomFieldId | null;
  readonly name: string;
  readonly description: string;
  readonly fieldType: CustomFieldType;
  readonly unit?: string | null;
  readonly required: boolean;
  readonly options: CustomFieldOptionDefinition[];
  readonly position: number;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export interface TaskCustomFieldValueRecord {
  readonly taskId: TaskPublicId;
  readonly fieldId: CustomFieldId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly textValue: string | null;
  readonly numberValue: number | null;
  readonly dateValue: string | null;
  readonly userValue: UserId | null;
  readonly boolValue: boolean | null;
  readonly optionId: CustomFieldOptionId | null;
  readonly multiOptionIds: CustomFieldOptionId[] | null;
  readonly updatedAt: string;
}

export interface UpsertTaskCustomFieldValueInput {
  readonly updatedBy: UserId | null;
  readonly taskId: TaskPublicId;
  readonly fieldId: CustomFieldId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly textValue: string | null;
  readonly numberValue: number | null;
  readonly dateValue: string | null;
  readonly userValue: UserId | null;
  readonly boolValue: boolean | null;
  readonly optionId: CustomFieldOptionId | null;
  readonly multiOptionIds: readonly CustomFieldOptionId[] | null;
  readonly updatedAt: string;
}

export interface UpdateCustomFieldDefinitionInput {
  readonly expectedVersion: number;
  readonly name?: string;
  readonly description?: string;
  readonly unit?: string | null;
  readonly required?: boolean;
  readonly options?: readonly CustomFieldOptionDefinition[];
  readonly updatedAt: string;
}

export type UpdateCustomFieldDefinitionResult =
  | { readonly kind: "updated"; readonly definition: CustomFieldDefinitionRecord }
  | { readonly kind: "not_found" }
  | { readonly kind: "version_conflict" }
  | { readonly kind: "duplicate_name" };

export interface CustomFieldRepository {
  listDefinitionsByProject(
    projectId: ProjectId,
    options?: {
      readonly includeDeleted?: boolean;
      readonly includeStatus?: boolean;
      readonly lockMode?: "none" | "forShare" | "forUpdate";
    },
  ): Promise<CustomFieldDefinitionRecord[]>;
  listDefinitionsByProjectIds?(
    projectIds: readonly ProjectId[],
    options?: { readonly includeDeleted?: boolean; readonly includeStatus?: boolean },
  ): Promise<CustomFieldDefinitionRecord[]>;
  findDefinitionById(
    fieldId: CustomFieldId,
    options?: { readonly forUpdate?: boolean; readonly includeDeleted?: boolean; readonly includeStatus?: boolean },
  ): Promise<CustomFieldDefinitionRecord | null>;
  countActiveDefinitionsByProject(projectId: ProjectId): Promise<number>;
  maxPositionByProject(projectId: ProjectId): Promise<number>;
  createDefinition(
    input: Omit<CustomFieldDefinitionRecord, "deletedAt">,
  ): Promise<CustomFieldDefinitionRecord | "duplicate_name">;
  updateDefinition(
    fieldId: CustomFieldId,
    input: UpdateCustomFieldDefinitionInput,
  ): Promise<UpdateCustomFieldDefinitionResult>;
  softDeleteDefinition(
    fieldId: CustomFieldId,
    expectedVersion: number,
    deletedAt: string,
  ): Promise<UpdateCustomFieldDefinitionResult>;
  restoreDefinition(
    fieldId: CustomFieldId,
    expectedVersion: number,
    position: number,
    updatedAt: string,
    librarySync?:
      | {
          readonly name: string;
          readonly description: string;
          readonly unit: string | null;
          readonly options: readonly CustomFieldOptionDefinition[];
        }
      | { readonly unlink: true },
  ): Promise<UpdateCustomFieldDefinitionResult>;
  reorderDefinitions(
    projectId: ProjectId,
    orderedIds: readonly CustomFieldId[],
    updatedAt: string,
  ): Promise<CustomFieldDefinitionRecord[]>;
  wasCreatedBy(fieldId: CustomFieldId, userId: UserId, since: string): Promise<boolean>;
  listFieldUsage(
    projectId: ProjectId, fieldId: CustomFieldId,
  ): Promise<Array<{ id: TaskPublicId; version: number; updatedBy: UserId | null }>>;
  listValuesByTaskIds(
    taskIds: readonly TaskPublicId[],
    includeStatus?: boolean,
  ): Promise<TaskCustomFieldValueRecord[]>;
  listWorkspaceLibrary(
    workspaceId: WorkspaceId,
    options?: { readonly includeDeleted?: boolean },
  ): Promise<WorkspaceCustomFieldRecord[]>;
  findWorkspaceLibraryById(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    options?: { readonly includeDeleted?: boolean; readonly forUpdate?: boolean },
  ): Promise<WorkspaceCustomFieldRecord | null>;
  createWorkspaceLibrary(
    input: Omit<WorkspaceCustomFieldRecord, "deletedAt">,
  ): Promise<WorkspaceCustomFieldRecord | "duplicate_name">;
  updateWorkspaceLibrary(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    input: UpdateWorkspaceCustomFieldInput,
  ): Promise<UpdateWorkspaceCustomFieldResult>;
  softDeleteWorkspaceLibrary(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    expectedVersion: number,
    deletedAt: string,
  ): Promise<UpdateWorkspaceCustomFieldResult>;
  listProjectLinksByLibraryFieldId(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    options?: { readonly forUpdate?: boolean },
  ): Promise<CustomFieldDefinitionRecord[]>;
  unlinkProjectDefinitionsByLibraryFieldId(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    updatedAt: string,
  ): Promise<number>;
  syncProjectDefinitionsFromLibrary(
    libraryFieldId: import("@prood/domain").WorkspaceCustomFieldId,
    patch: {
      readonly name: string;
      readonly description: string;
      readonly unit: string | null;
      readonly options: readonly CustomFieldOptionDefinition[];
    },
    updatedAt: string,
  ): Promise<number | "duplicate_name">;
  countValuesByFieldId(fieldId: CustomFieldId): Promise<number>;
  upsertTaskFieldValue(
    input: UpsertTaskCustomFieldValueInput,
  ): Promise<TaskCustomFieldValueRecord>;
  deleteTaskFieldValue(taskId: TaskPublicId, fieldId: CustomFieldId): Promise<void>;
  deleteAllValuesForTask(taskId: TaskPublicId): Promise<void>;
  deleteOptionValuesForRemovedOptions(
    fieldId: CustomFieldId,
    removedOptionIds: readonly CustomFieldOptionId[],
    updatedAt: string,
  ): Promise<void>;
}

export interface PortfolioRecord {
  readonly deletionProtected?: boolean;
  readonly archivedAt?: string | null;
  readonly id: PortfolioId;
  readonly workspaceId: WorkspaceId;
  readonly name: string;
  readonly description: string;
  readonly color: PortfolioColor;
  readonly ownerUserId: UserId | null;
  readonly version: number;
  readonly deletedAt: string | null;
  readonly createdBy: UserId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PortfolioProjectLinkRecord {
  readonly portfolioId: PortfolioId;
  readonly projectId: ProjectId;
  readonly workspaceId: WorkspaceId;
  readonly position: number;
  readonly addedAt: string;
}

export interface UserCapacityRecord {
  readonly workspaceId: WorkspaceId;
  readonly userId: UserId;
  readonly weeklyCapacityTasks: number;
  readonly weeklyCapacityHours: number;
  readonly defaultTaskHours: number;
  readonly version: number;
  readonly updatedBy: UserId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PortfolioTaskRollupRow {
  readonly effectiveProjectId: ProjectId;
  readonly assigneeId: UserId | null;
  readonly isCompleted: boolean;
  readonly dueBucket: TaskDueBucket;
  readonly taskCount: number;
  readonly progressSum: number;
}

export interface UpdatePortfolioInput {
  readonly archivedAt?: string | null;
  readonly expectedVersion: number;
  readonly name?: string;
  readonly description?: string;
  readonly color?: PortfolioColor;
  readonly ownerUserId?: UserId | null;
  readonly updatedAt: string;
}

export type UpdatePortfolioResult =
  | { readonly kind: "updated"; readonly portfolio: PortfolioRecord }
  | { readonly kind: "not_found" }
  | { readonly kind: "version_conflict" }
  | { readonly kind: "duplicate_name" };

export interface UpsertUserCapacityInput {
  readonly workspaceId: WorkspaceId;
  readonly userId: UserId;
  readonly weeklyCapacityTasks: number;
  readonly weeklyCapacityHours: number;
  readonly defaultTaskHours: number;
  readonly expectedVersion?: number;
  readonly updatedBy: UserId | null;
  readonly nowIso: string;
}

export type UpsertUserCapacityResult =
  | { readonly kind: "upserted"; readonly capacity: UserCapacityRecord }
  | { readonly kind: "version_conflict" };

export interface PlanningRecord {
  projectId: ProjectId;
  kind: "reports" | "form";
  revision: number;
  content: unknown;
}

export interface PortfolioRepository {
  investmentFlows(workspace: WorkspaceId, filter: { portfolio: PortfolioId; quarter?: string } | { recipient: UserId } | { pending: true }): Promise<unknown[]>;
  saveInvestmentFlow(portfolio: PortfolioId, quarter: string, proposal: number, version: number,
    content: unknown, recipient: UserId | null, owner: UserId | null, changeDecider?: UserId | null): Promise<boolean>;
  briefings(portfolio: PortfolioId, week?: string): Promise<unknown[]>;
  publishBriefing(portfolio: PortfolioId, week: string, author: UserId, revision: number, content: unknown): Promise<boolean>;
  investment(portfolio: PortfolioId, quarter: string, revision?: number): Promise<unknown | null>;
  recordInvestment(portfolio: PortfolioId, quarter: string, revision: number, snapshot: unknown): Promise<boolean>;
  planning(projectIds: readonly ProjectId[], kind: PlanningRecord["kind"], lock?: boolean): Promise<PlanningRecord[]>;
  savePlan(record: PlanningRecord): Promise<boolean>;
  listPortfoliosByWorkspace(
    workspaceId: WorkspaceId,
    options?: { readonly includeDeleted?: boolean },
  ): Promise<PortfolioRecord[]>;
  findPortfolioById(
    portfolioId: PortfolioId,
    options?: { readonly forUpdate?: boolean; readonly includeDeleted?: boolean },
  ): Promise<PortfolioRecord | null>;
  countActivePortfoliosByWorkspace(workspaceId: WorkspaceId): Promise<number>;
  createPortfolio(
    input: Omit<PortfolioRecord, "deletedAt">,
  ): Promise<PortfolioRecord | "duplicate_name">;
  updatePortfolio(
    portfolioId: PortfolioId,
    input: UpdatePortfolioInput,
  ): Promise<UpdatePortfolioResult>;
  softDeletePortfolio(
    portfolioId: PortfolioId,
    expectedVersion: number,
    deletedAt: string,
  ): Promise<UpdatePortfolioResult>;
  listPortfolioProjectLinks(
    portfolioIds: readonly PortfolioId[],
  ): Promise<PortfolioProjectLinkRecord[]>;
  replacePortfolioProjects(
    portfolioId: PortfolioId,
    workspaceId: WorkspaceId,
    orderedProjectIds: readonly ProjectId[],
    expectedVersion: number,
    updatedAt: string,
  ): Promise<UpdatePortfolioResult>;
  listUserCapacitiesByWorkspace(
    workspaceId: WorkspaceId,
  ): Promise<UserCapacityRecord[]>;
  findUserCapacity(
    workspaceId: WorkspaceId,
    userId: UserId,
    options?: { readonly forUpdate?: boolean },
  ): Promise<UserCapacityRecord | null>;
  upsertUserCapacity(
    input: UpsertUserCapacityInput,
  ): Promise<UpsertUserCapacityResult>;
  deleteUserCapacity?(
    workspaceId: WorkspaceId,
    userId: UserId,
  ): Promise<boolean>;
  reviewTasks(
    projectIds: readonly ProjectId[], filter: ResolvedTaskFilter,
    metric: "open" | "completed" | "overdue" | "milestone",
  ): Promise<Array<Pick<TaskRecord, "id" | "title" | "dueOn" | "version"> & { projectId: ProjectId }>>;
  aggregateProjectsTasks(
    projectIds: readonly ProjectId[],
    filter: ResolvedTaskFilter,
  ): Promise<PortfolioTaskRollupRow[]>;
  listEffort(projectIds: readonly ProjectId[], filter: ResolvedTaskFilter): Promise<Array<{
    assigneeId: UserId; startOn: string | null; dueOn: string | null; hours: number | null; count: number;
  }>>;
  listOpenWorkloadTasks(
    projectIds: readonly ProjectId[],
    filter: ResolvedTaskFilter,
    userId: UserId | null,
  ): Promise<Array<Pick<TaskRecord, "id" | "title" | "dueOn" | "version" | "assigneeId" | "startOn" | "estimateHours" | "actualHours"> & { projectId: ProjectId }>>;
}

export interface ProjectCycleRecord {
  id: CycleId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  number: number;
  name: string;
  description: string;
  startsOn: string;
  endsOn: string;
  status: ProjectCycleStatus;
  completedAt: string | null;
  version: number;
  deletedAt: string | null;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface CycleTaskStatsRow {
  cycleId: CycleId;
  totalTasks: number;
  completedTasks: number;
}

export type UpdateProjectCycleResult =
  | { readonly kind: "updated"; readonly cycle: ProjectCycleRecord }
  | { readonly kind: "not_found" }
  | { readonly kind: "version_conflict" }
  | { readonly kind: "active_cycle_conflict" };

export interface ProjectGithubWebhookRecord {
  id: GithubWebhookId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  repositoryFullName: string;
  secretEncrypted: string;
  secretHint: string;
  enabled: boolean;
  prOpenedStatusId: StatusId | null;
  prMergedStatusId: StatusId | null;
  issueClosedStatusId: StatusId | null;
  triageNewIssues: boolean;
  version: number;
  createdBy: UserId | null;
  updatedBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProjectGithubWebhookInput {
  id: GithubWebhookId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  repositoryFullName: string;
  secretEncrypted?: string;
  secretHint?: string;
  enabled: boolean;
  prOpenedStatusId: StatusId | null;
  prMergedStatusId: StatusId | null;
  issueClosedStatusId: StatusId | null;
  triageNewIssues: boolean;
  expectedVersion?: number;
  actorUserId: UserId;
  nowIso: string;
}

export type UpsertProjectGithubWebhookResult =
  | { readonly kind: "upserted"; readonly webhook: ProjectGithubWebhookRecord }
  | { readonly kind: "version_conflict" }
  | { readonly kind: "secret_required" };

export interface GithubWebhookDeliveryRecord {
  id: GithubWebhookDeliveryId;
  webhookId: GithubWebhookId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  deliveryId: string;
  eventName: string;
  action: string | null;
  repositoryFullName: string | null;
  payloadSha256: string;
  outcome: "received" | "processed" | "ignored" | "failed";
  matchedTaskIds: TaskPublicId[];
  transitionedTaskIds: TaskPublicId[];
  createdTaskId: TaskPublicId | null;
  summary: string | null;
  receivedAt: string;
  processedAt: string | null;
}

export interface TaskGithubLinkRecord {
  id: TaskGithubLinkId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  taskId: TaskPublicId;
  kind: GithubLinkKind;
  repositoryFullName: string;
  number: number;
  title: string;
  state: GithubLinkState;
  url: string | null;
  branchName: string | null;
  lastEventAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface DevFlowRepository {
  listCyclesByProject(projectId: ProjectId): Promise<ProjectCycleRecord[]>;
  findCycleById(
    cycleId: CycleId,
    options?: { readonly forUpdate?: boolean; readonly includeDeleted?: boolean },
  ): Promise<ProjectCycleRecord | null>;
  findActiveCycleByProject(projectId: ProjectId): Promise<ProjectCycleRecord | null>;
  countActiveCyclesByProject(projectId: ProjectId): Promise<number>;
  allocateNextCycleNumber(projectId: ProjectId): Promise<number>;
  createCycle(
    input: Omit<ProjectCycleRecord, "deletedAt">,
  ): Promise<ProjectCycleRecord | "active_cycle_conflict">;
  updateCycle(
    cycleId: CycleId,
    input: {
      expectedVersion: number;
      name?: string;
      description?: string;
      startsOn?: string;
      endsOn?: string;
      status?: ProjectCycleStatus;
      completedAt?: string | null;
      updatedAt: string;
    },
  ): Promise<UpdateProjectCycleResult>;
  softDeleteCycle(
    cycleId: CycleId,
    expectedVersion: number,
    deletedAt: string,
  ): Promise<UpdateProjectCycleResult>;
  countCycleTaskStats(
    projectId: ProjectId,
    cycleIds: readonly CycleId[],
  ): Promise<Map<CycleId, CycleTaskStatsRow>>;
  clearCycleOnTasks(cycleId: CycleId, updatedAt: string): Promise<number>;
  clearCycleOnTasksWithIds?(
    cycleId: CycleId,
    updatedAt: string,
  ): Promise<{ clearedCount: number; activeTaskIds: TaskPublicId[] }>;
  listIncompleteTasksInCycle(
    projectId: ProjectId,
    cycleId: CycleId,
  ): Promise<TaskRecord[]>;
  moveTasksToCycle(
    taskIds: readonly TaskPublicId[],
    toCycleId: CycleId,
    updatedAt: string,
  ): Promise<number>;
  moveTasksToCycleWithIds?(input: {
    taskIds: readonly TaskPublicId[];
    fromCycleId: CycleId;
    toCycleId: CycleId;
    updatedAt: string;
  }): Promise<TaskPublicId[]>;
  listTriageTasks(input: {
    projectId: ProjectId;
    state: "pending" | "snoozed" | "accepted" | "declined" | "merged" | "all";
    todayIso: string;
    before?: { createdAt: string; id: string };
    limit: number;
  }): Promise<TaskRecord[]>;
  countTriageQueue(
    projectId: ProjectId,
    todayIso: string,
  ): Promise<{ pending: number; snoozed: number; totalQueue: number }>;
  findWebhookById(
    webhookId: GithubWebhookId,
    options?: { readonly forUpdate?: boolean },
  ): Promise<ProjectGithubWebhookRecord | null>;
  findWebhookByProject(
    projectId: ProjectId,
    options?: { readonly forUpdate?: boolean },
  ): Promise<ProjectGithubWebhookRecord | null>;
  upsertWebhook(
    input: UpsertProjectGithubWebhookInput,
  ): Promise<UpsertProjectGithubWebhookResult>;
  deleteWebhook(
    projectId: ProjectId,
    expectedVersion: number,
  ): Promise<"deleted" | "not_found" | "version_conflict">;
  findDeliveryByWebhookAndDeliveryId(
    webhookId: GithubWebhookId,
    deliveryId: string,
  ): Promise<GithubWebhookDeliveryRecord | null>;
  tryInsertDelivery(
    input: GithubWebhookDeliveryRecord,
  ): Promise<GithubWebhookDeliveryRecord | null>;
  updateDeliveryOutcome(
    id: GithubWebhookDeliveryId,
    input: {
      outcome: "processed" | "ignored" | "failed";
      matchedTaskIds: readonly TaskPublicId[];
      transitionedTaskIds: readonly TaskPublicId[];
      createdTaskId: TaskPublicId | null;
      summary: string | null;
      processedAt: string;
    },
  ): Promise<void>;
  listDeliveriesByProject(
    projectId: ProjectId,
    limit: number,
  ): Promise<GithubWebhookDeliveryRecord[]>;
  purgeDeliveriesBefore?(beforeIso: string, limit?: number): Promise<number>;
  upsertTaskGithubLink(
    input: TaskGithubLinkRecord,
  ): Promise<TaskGithubLinkRecord>;
  listTaskGithubLinks(taskId: TaskPublicId): Promise<TaskGithubLinkRecord[]>;
  findLinkedTaskIdsByGithubRef(
    projectId: ProjectId,
    kind: GithubLinkKind,
    repositoryFullName: string,
    number: number,
  ): Promise<TaskPublicId[]>;
  updateTaskGithubLinksProject?(
    taskIds: readonly TaskPublicId[],
    projectId: ProjectId,
    updatedAt: string,
  ): Promise<void>;
}

export interface BusinessAppReceipt {
  format?: "legacy" | "p1";
  acceptedAt?: string;
  guardUntil?: string;
  appId: BusinessAppRecord["id"];
  operation: string;
  keyDigest: string;
  requesterDigest: string | null;
  fingerprint: string;
  taskId: TaskPublicId | null;
  result: string;
  version: number;
  state: string;
  expiresAt: string;
}

export type BusinessAppRecord = import("@prood/domain").BusinessApp & { readonly version: number };

export interface TaskDelivery {
  id: import("@prood/domain").EventId;
  appId: string; taskId: TaskPublicId; origin: string;
  version: number; occurredAt: string; lease: string; attempts: number;
}

export interface TransactionRepositories {
  businessApps: {
    retryNotices(appId: string, version: number, now: string): Promise<boolean>;
    readyApps(now: string, exclude: string[]): Promise<string[]>;
    claimDelivery(appId: string, now: string, until: string, lease: string): Promise<TaskDelivery | null>;
    canDeliver(id: string, lease: string, now: string): Promise<boolean>;
    settleDelivery(id: string, lease: string, status: "sent" | "failed" | "pending" | "cancelled", available: string): Promise<void>;
    list(workspaceId: WorkspaceId, id?: BusinessAppRecord["id"], failureSince?: string): Promise<BusinessAppRecord[]>;
    save(record: BusinessAppRecord): Promise<boolean>;
    countAppRequest(appId: BusinessAppRecord["id"] | null, minute: string, kind: "token" | "operation"): Promise<{
      appId: BusinessAppRecord["id"] | null; workspaceId: WorkspaceId | null; attempts: number;
    }>;
    sourceTags(workspaceId: WorkspaceId, ids: readonly TaskPublicId[]):
      Promise<Map<string, import("@prood/domain").SourceTag[]>>;
    listTaskSources(workspaceId: WorkspaceId, taskIds: TaskPublicId[], policy?: import("@prood/domain").SourceUrlPolicy):
      Promise<Record<string, import("@prood/domain").TaskSourceLink[]>>;
    migrateSourceOrigin(appId: BusinessAppRecord["id"], previous: string, next: string,
      policy?: import("@prood/domain").SourceUrlPolicy): Promise<boolean>;
    updateSourceState(key: import("@prood/domain").TaskSourceKey, taskId: TaskPublicId,
      version: number, state: "resolved" | "deleted"): Promise<"missing" | "changed" | "unchanged" | "conflict">;
    integrationRows(app: BusinessAppRecord, filter: { id: string } | { recordType: string; recordId: string; after: string } | { changedSince: string; after: string }):
      Promise<Array<Pick<TaskRecord, "id" | "title" | "version" | "completedAt" | "dueOn" | "triageState" | "deletedAt">
        & { projectId: ProjectId }>>;
    findOpenSource(key: import("@prood/domain").TaskSourceKey): Promise<TaskPublicId | null>;
    attachSource(taskId: TaskPublicId, source: import("@prood/domain").TaskSource): Promise<void>;
    hasLegacyGuard(appId: BusinessAppRecord["id"], operation: string, keyDigest: string): Promise<boolean>;
    findReceipt(appId: BusinessAppRecord["id"], operation: string, keyDigest: string, now?: string):
      Promise<BusinessAppReceipt | null>;
    recordReceipt(receipt: BusinessAppReceipt): Promise<void>;
    rotate(appId: BusinessAppRecord["id"], digest: string, previousUntil: string): Promise<void>;
    exchange(appId: BusinessAppRecord["id"], credential: string, token: string, audience: string,
      now: string, expiresAt: string): Promise<string | null>;
    resolveToken(digest: string, audience: string, now: string): Promise<BusinessAppRecord | null>;
  };
  readonly retention?: import("./retention-policy.js").RetentionRepository;
  /** Restore the attempt boundary when a retrying use case joins a larger transaction. */
  withSavepoint?<T>(attempt: () => Promise<T>): Promise<T>;
  readonly automation: import("./automation.js").AutomationRepository;
  readonly schedules: ScheduledJobRepository;
  readonly publishedRules: PublishedRuleRepository;
  readonly notifications: NotificationRepository;
  readonly ai: AiRepository;
  readonly taskTemplates: TaskTemplateRepository;
  readonly projectTemplates: ProjectTemplateRepository;
  readonly taskRecurrences: TaskRecurrenceRepository;
  readonly csvExportJobs: CsvExportJobRepository;
  readonly customFields: CustomFieldRepository;
  readonly portfolios: PortfolioRepository;
  readonly devFlow: DevFlowRepository;
  readonly driver?: DbDriverKind;
  readonly workspaces: WorkspaceRepository;
  readonly workspaceSettings: WorkspaceSettingsRepository;
  readonly users: UserRepository;
  readonly userUiPreferences: UserUiPreferencesRepository;
  readonly userFavorites: UserFavoriteRepository;
  readonly userRecentItems: UserRecentItemRepository;
  readonly memberships: WorkspaceMembershipRepository;
  readonly projects: ProjectRepository;
  readonly statuses: ProjectStatusRepository;
  readonly sections: ProjectSectionRepository;
  readonly projectViewTabs: ProjectViewTabRepository;
  readonly tasks: TaskRepository;
  readonly taskDependencies: TaskDependencyRepository;
  readonly taskComments: TaskCommentRepository;
  readonly taskTimeline: TaskTimelineRepository;
  readonly taskApprovals: TaskApprovalRepository;
  readonly approvalPolicies: ApprovalPolicyRepository;
  readonly approvalOperations: ApprovalOperationRepository;
  readonly workflowApprovals: WorkflowApprovalRepository;
  readonly workflowDeliveries: WorkflowDeliveryRepository;
  readonly workflowCommands: WorkflowCommandRepository;
  readonly inboxItems: InboxItemRepository;
  readonly taskFollowers: TaskFollowerRepository;
  readonly taskReactions: TaskReactionRepository;
  readonly projectMessages: ProjectMessageRepository;
  readonly dashboard: DashboardRepository;
  readonly issueKeys: IssueKeyRepository;
  readonly outbox: OutboxRepository;
  readonly idempotency: IdempotencyRepository;
  readonly realtimeEvents: RealtimeEventsRepository;
  readonly instanceSettings: InstanceSettingsRepository;
  readonly bootstrapTokens: BootstrapTokenRepository;
  readonly workspaceInvitations: WorkspaceInvitationRepository;
  readonly passwordResetTokens: PasswordResetTokenRepository;
  readonly attachments: AttachmentRepository;
  readonly notes: NoteRepository;
}

/**
 * Executes a callback inside a single atomic DB transaction bound to the
 * passed repositories. Implementations handle driver-specific locking and
 * bounded transient conflict retries.
 */
export interface UnitOfWork {
  run<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T>;
  /**
   * Executes a SELECT-only callback on a dedicated read-only connection or
   * READ ONLY transaction. Implementations must not take write locks.
   */
  runReadOnly?<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T>;
}
