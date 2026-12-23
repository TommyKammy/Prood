import type {
  ApprovalDecision,
  ApprovalDelegationId,
  ApprovalOperationId,
  ApprovalSnapshotId,
  EventId,
  InboxCategoryFilter,
  InboxItemId,
  InboxItemKind,
  InboxNotificationCategory,
  NoteId,
  ProjectId,
  ProjectMessageId,
  ProjectMessageReplyId,
  ReactionEmoji,
  TaskApprovalId,
  TaskCommentId,
  TaskFollowerSource,
  TaskPublicId,
  TrashItemType,
  UserId,
  WorkflowApprovalMode,
  WorkflowApprovalReassignmentRecord,
  WorkflowApprovalReceipt,
  WorkflowApprovalResult,
  WorkspaceId,
} from "@prood/domain";
import type {
  Audience,
  SubmissionStatus,
  TimelinePage,
} from "@timelinekit/core";
import type { CONTRACT_VERSION } from "./index.js";
import type { ProjectDto, TaskDto } from "./index.js";

export type { ApprovalDecision, TaskApprovalStatus } from "@prood/domain";
import type { TaskApprovalStatus } from "@prood/domain";

export interface TaskCommentDto {
  id: TaskCommentId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  authorUserId: UserId;
  authorDisplayName?: string | null;
  body: string;
  mentionedUserIds: UserId[];
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface CreateTaskCommentRequest {
  body: string;
  idempotencyKey?: string;
}

export interface UpdateTaskCommentRequest {
  body: string;
  expectedVersion: number;
}

export interface TaskCommentResponse {
  contractVersion: typeof CONTRACT_VERSION;
  comment: TaskCommentDto;
  idempotentReplay?: boolean;
}

export interface TaskCommentListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  comments: TaskCommentDto[];
}

/**
 * Normal task approval (not portfolio/investment/budget approval).
 */
export interface TaskApprovalDto {
  id: TaskApprovalId;
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  requestedBy: UserId;
  requestedByDisplayName?: string | null;
  approverUserId: UserId | null;
  approverDisplayName?: string | null;
  status: TaskApprovalStatus;
  requestNote: string;
  decisionNote: string;
  decidedBy: UserId | null;
  decidedByDisplayName?: string | null;
  decidedAt: string | null;
  dueAt?: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface RequestTaskApprovalRequest {
  approverUserId?: UserId | null;
  note?: string;
  idempotencyKey?: string;
}

export interface DecideTaskApprovalRequest {
  decision: ApprovalDecision;
  note?: string;
  expectedVersion?: number;
}

export interface TaskApprovalResponse {
  contractVersion: typeof CONTRACT_VERSION;
  approval: TaskApprovalDto;
  idempotentReplay?: boolean;
}

export interface TaskApprovalListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  approvals: TaskApprovalDto[];
}

export interface TaskActivityItemDto {
  id: EventId;
  eventId: EventId;
  eventType: string;
  action: string;
  actorUserId: UserId | null;
  actorDisplayName?: string | null;
  targetType: string;
  targetId: string | null;
  details: Record<string, unknown>;
  occurredAt: string;
}

export interface TaskActivityResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  items: TaskActivityItemDto[];
}

export interface TaskTimelineSummaryResponse {
  contractVersion: typeof CONTRACT_VERSION;
  summary: import("@timelinekit/core/controller/history").ActivitySummary;
}

export interface TaskBookmarkChange {
  accessVersion: string;
  operationId: string;
  expectedRevision: number;
  target: { entryId: string; projectionVersion: number } | null;
}

export interface TaskTimelineListResponse {
  /** Present only on the negotiated newer endpoint. */
  hasNewer?: boolean;
  contractVersion: typeof CONTRACT_VERSION;
  page: TimelinePage;
}

export interface SubmitTaskTimelineCommentRequest {
  submissionId: string;
  audience: Audience;
  body: {
    format: "plain";
    text: string;
  };
}

export interface TaskTimelineSubmissionResponse {
  contractVersion: typeof CONTRACT_VERSION;
  submission: SubmissionStatus;
}

export interface InboxItemDto {
  id: InboxItemId;
  workspaceId: WorkspaceId;
  recipientUserId: UserId;
  kind: InboxItemKind;
  category: InboxNotificationCategory;
  actorUserId: UserId | null;
  actorDisplayName?: string | null;
  projectId: ProjectId | null;
  taskId: TaskPublicId | null;
  commentId: TaskCommentId | null;
  approvalId: TaskApprovalId | null;
  messageId?: ProjectMessageId | null;
  replyId?: ProjectMessageReplyId | null;
  title: string;
  bodyPreview: string;
  readAt: string | null;
  archivedAt?: string | null;
  createdAt: string;
}

export interface TaskFollowerDto {
  taskId: TaskPublicId;
  userId: UserId;
  displayName: string;
  email: string;
  source: TaskFollowerSource;
  createdAt: string;
}

export interface TaskFollowerListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  isFollowing: boolean;
  followers: TaskFollowerDto[];
}

export interface AddTaskFollowerRequest {
  userId: UserId;
}

export interface SetMyTaskFollowRequest {
  following: boolean;
}

export interface TaskFollowerMutationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  isFollowing: boolean;
  followers: TaskFollowerDto[];
}

export interface InboxUnreadCountResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  /** Unread, non-archived items the recipient can currently access. */
  unreadCount: number;
}

export interface InboxListResponse extends InboxUnreadCountResponse {
  items: InboxItemDto[];
  nextCursor?: string | null;
  hasMore?: boolean;
}

export interface MarkAllInboxReadRequest {
  category?: InboxCategoryFilter;
}

export interface InboxItemResponse {
  contractVersion: typeof CONTRACT_VERSION;
  item: InboxItemDto;
}

export interface MarkInboxReadResponse {
  contractVersion: typeof CONTRACT_VERSION;
  item: InboxItemDto;
  unreadCount: number;
}

export interface MarkAllInboxReadResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  updatedCount: number;
  unreadCount: number;
}

export type PersonalTaskPriority = "high" | "medium" | "low";

export interface SetPersonalTaskPriorityRequest {
  priority: PersonalTaskPriority | null;
  expectedPriority: PersonalTaskPriority | null;
}

export interface PersonalTaskPriorityResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  priority: PersonalTaskPriority | null;
}

export interface MyTasksResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  timezone: string;
  asOfDate: string;
  tasks: TaskDto[];
  /** Only the requesting assignee's preferences. Never part of a shared TaskDto. */
  priorities?: Record<string, PersonalTaskPriority>;
}

export type HomeAgendaItemKind = "task_start" | "task_due" | "approval_due";

export interface HomeAgendaItemDto {
  kind: HomeAgendaItemKind;
  id: string;
  taskId: TaskPublicId;
  projectId: ProjectId;
  title: string;
  date: string;
  dueAt?: string | null;
  approvalId?: TaskApprovalId;
}

export interface HomeProjectProgressDto {
  projectId: ProjectId;
  totalTasks: number;
  completedTasks: number;
  overdueTasks: number;
  completionPercent: number;
}

/**
 * Workspace home summary for the collaboration workbench. This contract is
 * deliberately scoped to tasks/approvals/inbox only; it contains no portfolio,
 * budget, or investment data.
 */
export interface HomeSummaryResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  timezone: string;
  asOfDate: string;
  myCompletedThisWeek?: number;
  myTasksDueSoon: TaskDto[];
  myOverdueTasks: TaskDto[];
  todayAgenda?: HomeAgendaItemDto[];
  myDelegatedTasks?: TaskDto[];
  myDelegatedCount?: number;
  projectProgress?: HomeProjectProgressDto[];
  pendingApprovalsForMe: TaskApprovalDto[];
  myRequestedApprovals: TaskApprovalDto[];
  unreadInboxCount: number;
  recentProjects: ProjectDto[];
}

export interface TrashItemDto {
  itemType: TrashItemType;
  id: TaskPublicId | NoteId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  projectName: string;
  title: string;
  issueKey?: string | null;
  deletedAt: string;
  canRestore: boolean;
  canPurge: boolean;
}

export interface TrashListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  items: TrashItemDto[];
}

export interface RestoreTrashResponse {
  contractVersion: typeof CONTRACT_VERSION;
  itemType: TrashItemType;
  id: TaskPublicId | NoteId;
  restored: true;
}

export interface PurgeTrashResponse {
  contractVersion: typeof CONTRACT_VERSION;
  itemType: TrashItemType;
  id: TaskPublicId | NoteId;
  purged: true;
}

export type DueChangeRequestStatus =
  | "pending"
  | "approved"
  | "applied"
  | "notApplied"
  | "rejected"
  | "expired"
  | "canceled";

export type ApprovalUnanswerableReason =
  | "expired"
  | "already_answered"
  | "stale_subject"
  | "not_assigned_or_forbidden";

export type ApprovalCancellationSource = "withdrawn" | "workflow_canceled";

export type DueChangeCalendarState =
  | { status: "pending" }
  | { status: "reflected"; reference?: string };

export interface DueChangeRequestDto {
  operationId: ApprovalOperationId;
  operationType?: "task.dueChange";
  purpose?: string;
  taskRef: TaskPublicId;
  requestedDueOn: string;
  previousDueOn: string | null;
  subjectContentVersion?: number;
  status: DueChangeRequestStatus;
  decisionReason?: "returned";
  cancellationSource?: ApprovalCancellationSource | null;
  calendar: DueChangeCalendarState;
  approvalRequestId: TaskApprovalId | null;
  requesterUserId: UserId;
  canAnswer?: boolean;
  unanswerableReason?: ApprovalUnanswerableReason | null;
  onBehalfOfUserId?: UserId;
  onBehalfOfName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TaskChangeSetApprovalDto {
  operationId: ApprovalOperationId;
  operationType: "agent.taskChangeSet";
  purpose: string;
  status: ChangeSetRequestStatus;
  decisionReason?: "returned";
  cancellationSource?: ApprovalCancellationSource | null;
  approvalRequestId: TaskApprovalId | null;
  immutableSnapshotRef: ApprovalSnapshotId | null;
  subjectContentVersion: number;
  targetCount: number;
  agent: string | null;
  requesterUserId: UserId;
  canAnswer?: boolean;
  unanswerableReason?: ApprovalUnanswerableReason | null;
  onBehalfOfUserId?: UserId;
  onBehalfOfName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDueChangeRequestBody {
  requestedDueOn: string;
  reason?: string;
  idempotencyKey?: string;
}

export interface DueChangeRequestResponse {
  contractVersion: typeof CONTRACT_VERSION;
  request: DueChangeRequestDto;
  idempotentReplay?: boolean;
}

export interface ListDueChangeRequestsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: DueChangeRequestDto[];
  changeSets?: TaskChangeSetApprovalDto[];
}

export interface WithdrawDueChangeRequestBody {
  idempotencyKey?: string;
}

export type ChangeSetFieldName = "status" | "assignee" | "dueOn";

export interface ChangeSetFieldDiffDto {
  field: ChangeSetFieldName;
  before: string | null;
  after: string | null;
  beforeId?: string | null;
  afterId?: string | null;
}

export interface ChangeSetTaskDiffDto {
  taskId: TaskPublicId;
  issueKey?: string | null;
  taskTitle: string;
  subjectContentVersion: number;
  fields: ChangeSetFieldDiffDto[];
}

export interface ApprovalSnapshotPayloadDto {
  agent: string | null;
  requesterUserId: UserId;
  requesterName: string;
  reason: string;
  targetCount: number;
  changes: ChangeSetTaskDiffDto[];
}

export interface ApprovalSnapshotDto {
  snapshotId: ApprovalSnapshotId;
  operationId: ApprovalOperationId;
  approvalId: TaskApprovalId | null;
  operationType: string;
  contentDigest: string;
  createdAt: string;
  payload: ApprovalSnapshotPayloadDto;
}

export interface ApprovalSnapshotResponse {
  contractVersion: typeof CONTRACT_VERSION;
  snapshot: ApprovalSnapshotDto;
}

export type ChangeSetRequestStatus = DueChangeRequestStatus;

export interface ChangeSetRequestDto {
  operationId: ApprovalOperationId;
  operationType: "agent.taskChangeSet";
  status: ChangeSetRequestStatus;
  agent: string;
  requesterUserId: UserId;
  requesterName: string;
  reason: string;
  targetCount: number;
  approvalRequestId: TaskApprovalId | null;
  receiptId: string | null;
  immutableSnapshotRef: ApprovalSnapshotId | null;
  snapshotDigest: string | null;
  changes: ChangeSetTaskDiffDto[];
  createdAt: string;
  updatedAt: string;
}

export interface ChangeSetRequestResponse {
  contractVersion: typeof CONTRACT_VERSION;
  request: ChangeSetRequestDto;
  idempotentReplay?: boolean;
}

export interface ListChangeSetRequestsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: ChangeSetRequestDto[];
}

export interface ApprovalAssigneeSummaryDto {
  userId: UserId;
  displayName: string;
  answered: boolean;
}

export interface PendingApprovalRequestDto {
  requestId: TaskApprovalId;
  operationId: ApprovalOperationId;
  operationType?: "task.dueChange" | "agent.taskChangeSet";
  purpose?: string;
  mode?: WorkflowApprovalMode;
  taskRef: TaskPublicId;
  taskTitle: string;
  requestedDueOn: string;
  currentDueOn: string | null;
  subjectContentVersion?: number;
  delayDays: number;
  requester: string;
  requesterUserId?: UserId;
  dueAt: string | null;
  agent?: string | null;
  reason?: string;
  targetCount?: number;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
  snapshotDigest?: string | null;
  changes?: ChangeSetTaskDiffDto[];
  canAnswer?: boolean;
  unanswerableReason?: ApprovalUnanswerableReason | null;
  onBehalfOfUserId?: UserId;
  onBehalfOfName?: string;
  assignees?: ApprovalAssigneeSummaryDto[];
  reassignmentCount?: number;
}

export interface ApprovalRequestDetailDto {
  requestId: TaskApprovalId;
  operationId: ApprovalOperationId;
  operationType: "task.dueChange" | "agent.taskChangeSet";
  purpose?: string;
  mode?: WorkflowApprovalMode;
  status: TaskApprovalStatus;
  decisionReason?: "returned";
  requester: string;
  agent: string | null;
  reason: string;
  taskRef: TaskPublicId;
  taskTitle: string;
  requestedDueOn: string;
  currentDueOn: string | null;
  subjectContentVersion?: number;
  delayDays: number;
  targetCount: number;
  dueAt: string | null;
  decidedAt: string | null;
  result: WorkflowApprovalResult | null;
  immutableSnapshotRef: ApprovalSnapshotId | null;
  snapshot: ApprovalSnapshotDto | null;
  receipt: WorkflowApprovalReceipt | null;
  canAnswer?: boolean;
  unanswerableReason?: ApprovalUnanswerableReason | null;
  assignees?: ApprovalAssigneeSummaryDto[];
  reassignments?: WorkflowApprovalReassignmentRecord[];
}

export interface ApprovalRequestDetailResponse {
  contractVersion: typeof CONTRACT_VERSION;
  approval: ApprovalRequestDetailDto;
}

export interface ListApprovalRequestsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: PendingApprovalRequestDto[];
}

export interface AnswerApprovalRequestBody {
  answer: "approve" | "reject" | "return";
  onBehalfOfUserId?: UserId;
  requestKey?: string;
}

export interface AnswerApprovalRequestResponse {
  contractVersion: typeof CONTRACT_VERSION;
  status: "accepted" | "recorded" | "closed";
  result?: WorkflowApprovalResult;
  reason?: "returned";
  replayed?: boolean;
  receiptId?: string;
  immutableSnapshotRef?: ApprovalSnapshotId | null;
}

export interface ReassignApprovalRequestBody {
  fromUserId: UserId;
  toUserId: UserId;
  reason: string;
  requestKey?: string;
}

export interface ReassignApprovalRequestResponse {
  contractVersion: typeof CONTRACT_VERSION;
  status: "moved";
  replayed: boolean;
  requestId: TaskApprovalId;
  fromUserId: UserId;
  toUserId: UserId;
}

export type ApprovalDelegationStatus =
  | "active"
  | "scheduled"
  | "expired"
  | "revoked";

export interface ApprovalDelegationDto {
  id: ApprovalDelegationId;
  workspaceId: WorkspaceId;
  fromUserId: UserId;
  fromDisplayName: string;
  toUserId: UserId;
  toDisplayName: string;
  startsAt: string;
  endsAt: string;
  revokedAt: string | null;
  status: ApprovalDelegationStatus;
  createdAt: string;
}

export interface ListApprovalDelegationsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  granted: ApprovalDelegationDto[];
  received: ApprovalDelegationDto[];
}

export interface CreateApprovalDelegationBody {
  toUserId: UserId;
  startsAt: string | number;
  endsAt: string | number;
  requestKey?: string;
}

export interface CreateApprovalDelegationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  delegation: ApprovalDelegationDto;
  replayed: boolean;
}

export interface RevokeApprovalDelegationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  delegationId: ApprovalDelegationId;
  status: "revoked";
  replayed: boolean;
}

// ---------------------------------------------------------------------------
// Task & comment reactions (UX-205)
// ---------------------------------------------------------------------------

export interface TaskReactionSampleUserDto {
  id: UserId;
  displayName: string;
}

export interface TaskReactionSummaryDto {
  emoji: ReactionEmoji;
  count: number;
  reactedByMe: boolean;
  sampleUsers: TaskReactionSampleUserDto[];
}

export interface TaskReactionsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  taskReactions: TaskReactionSummaryDto[];
  commentReactions: Record<string, TaskReactionSummaryDto[]>;
}

export interface ToggleReactionRequest {
  emoji: ReactionEmoji;
}

export interface TaskReactionMutationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  commentId?: TaskCommentId;
  emoji: ReactionEmoji;
  reacted: boolean;
  reactions: TaskReactionSummaryDto[];
}
