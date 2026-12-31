import type {
  ActorType,
  BootstrapTokenId,
  AvatarColor,
  BulkTaskAction,
  CsvExportId,
  CustomFieldValue,
  CustomFieldId,
  CustomFieldOptionId,
  CustomFieldOptionColor,
  CycleId,
  EventChannel,
  EventId,
  EventOutcome,
  InvitationId,
  LocaleCode,
  MembershipId,
  NamespaceId,
  NoteId,
  OutboxId,
  PasswordResetTokenId,
  ProjectColor,
  ProjectHealthStatus,
  ProjectId,
  ProjectKind,
  ProjectRole,
  ProjectTemplateId,
  ProjectTemplatePayload,
  ProjectTemplateVersionDiff,
  ProjectTemplateVersionId,
  ProjectTemplateVisibility,
  ProjectVisibility,
  RecurrenceEndMode,
  RecurrenceFrequency,
  SectionId,
  SignupMode,
  StatusCategory,
  StatusId,
  TaskCompletionFilter,
  TaskDependencyId,
  TaskDueFilter,
  TaskKind,
  TaskApprovalStatus,
  TaskPublicId,
  TaskRecurrenceId,
  TaskTemplateId,
  TaskTemplatePayload,
  TaskTriageState,
  UserFavoriteTargetType,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import type { UserUiPreferencesDto } from "./workbench-ui.js";
import type { UserOutOfOfficeDto } from "./profile.js";

export const CONTRACT_VERSION = 1 as const;

export type ApiErrorCode =
  | "REPLAY_EXPIRED"
  | "REPLAY_INVALIDATED"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "CONFLICT"
  | "VERSION_CONFLICT"
  | "IDEMPOTENCY_CONFLICT"
  | "CURSOR_EXPIRED"
  | "CONTRACT_INVALID"
  | "UNAUTHORIZED"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "PAYLOAD_TOO_LARGE"
  | "INVALID_MEDIA_REFERENCE"
  | "INVALID_NOTE_MEDIA_REFERENCE"
  | "HTTP_GRANT_DRIFT"
  | "BUDGET_EXCEEDED"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "SERVICE_UNAVAILABLE"
  | "AUDIT_UNAVAILABLE"
  | "AUDIT_BACKPRESSURE";

export * from "./ai.js";
export * from "./attachments.js";
export * from "./audit.js";
export * from "./collaboration.js";
export * from "./dashboard.js";
export * from "./dev-flow.js";
export * from "./messages.js";
export * from "./notifications.js";
export * from "./rules.js";
export * from "./schedules.js";
export * from "./notes.js";
export * from "./portfolio-insights.js";
export * from "./investment-workflow.js";
export * from "./portfolios.js";
export * from "./project-overview.js";
export * from "./profile.js";
export * from "./search.js";
export * from "./timeline.js";
export * from "./workbench-ui.js";

export type {
  AvatarColor,
  BulkTaskAction,
  OutOfOfficeStatus,
  ProjectColor,
  ProjectHealthStatus,
  TaskCompletionFilter,
  TaskDueBucket,
  TaskDueFilter,
  UserFavoriteTargetType,
} from "@prood/domain";

export type DbDriverKind = "postgres" | "sqlite";

export interface HealthResponse {
  contractVersion: typeof CONTRACT_VERSION;
  status: "ok";
  dbDriver: DbDriverKind;
  locale: LocaleCode;
  timestamp: string;
}

export interface AuthUserSummary {
  id: UserId;
  email: string;
  displayName: string;
  isInstanceAdmin?: boolean;
  disabledAt?: string | null;
  title?: string | null;
  department?: string | null;
  timezone?: string | null;
  avatarColor?: AvatarColor | null;
  outOfOffice?: UserOutOfOfficeDto;
}

export interface WorkspaceMembershipSummary {
  membershipId: MembershipId;
  workspaceId: WorkspaceId;
  workspaceSlug: string;
  workspaceName: string;
  role: WorkspaceRole;
}

export interface MeResponse {
  replayPolicy?: { format: "p1"; generation: string; serverTimeMs: number; legacyCutoverMs: number | null; integrationCutoverMs?: number | null; workerCutoverMs?: number | null };
  contractVersion: typeof CONTRACT_VERSION;
  user: AuthUserSummary;
  memberships: WorkspaceMembershipSummary[];
  preferences?: UserUiPreferencesDto;
}

export interface WorkspaceMembershipResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspace: {
    id: WorkspaceId;
    slug: string;
    name: string;
  };
  membership: {
    id: MembershipId;
    role: WorkspaceRole;
  };
}

export interface InstanceSignupPolicyDto {
  signupMode: SignupMode;
  allowedDomains: string[];
  updatedAt: string;
}

export interface InstanceSignupPolicyResponse {
  contractVersion: typeof CONTRACT_VERSION;
  policy: InstanceSignupPolicyDto;
}

export interface UpdateInstanceSignupPolicyRequest {
  expectedUpdatedAt?: string;
  signupMode: SignupMode;
  allowedDomains?: string[];
}

export interface BootstrapStatusResponse {
  contractVersion: typeof CONTRACT_VERSION;
  initialized: boolean;
}

export interface BootstrapAdminRequest {
  token: string;
  email: string;
  displayName: string;
  password: string;
}

export interface BootstrapAdminResponse {
  contractVersion: typeof CONTRACT_VERSION;
  user: AuthUserSummary;
}

export interface IssueBootstrapTokenRequest {
  ttlMinutes?: number;
}

export interface IssueBootstrapTokenResponse {
  contractVersion: typeof CONTRACT_VERSION;
  bootstrapTokenId: BootstrapTokenId;
  expiresAt: string;
  token: string;
}

export interface CreateWorkspaceRequest {
  name: string;
  slug?: string;
  defaultLocale?: LocaleCode;
  timezone?: string;
}

export interface CreateWorkspaceResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspace: {
    id: WorkspaceId;
    slug: string;
    name: string;
  };
  membership: {
    id: MembershipId;
    role: WorkspaceRole;
  };
  settings: WorkspaceSettingsDto;
}

export interface WorkspaceMemberDto {
  membershipVersion?: string;
  userId: UserId;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  disabledAt: string | null;
  title?: string | null;
  department?: string | null;
  timezone?: string | null;
  avatarColor?: AvatarColor | null;
  outOfOffice?: UserOutOfOfficeDto;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceMemberListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  members: WorkspaceMemberDto[];
}

export interface AddWorkspaceMemberRequest {
  userId?: UserId;
  email?: string;
  role?: WorkspaceRole;
}

export interface UpdateWorkspaceMemberRoleRequest {
  expectedMembershipVersion: string;
  role: WorkspaceRole;
}

export interface WorkspaceMemberResponse {
  contractVersion: typeof CONTRACT_VERSION;
  member: WorkspaceMemberDto;
}

export interface RemoveWorkspaceMemberResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  removedUserId: UserId;
}

export interface WorkspaceInvitationDto {
  id: InvitationId;
  workspaceId: WorkspaceId;
  email: string;
  role: WorkspaceRole;
  invitedBy: UserId | null;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByUserId: UserId | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface WorkspaceInvitationListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  invitations: WorkspaceInvitationDto[];
}

export interface CreateWorkspaceInvitationRequest {
  email: string;
  role?: WorkspaceRole;
  ttlHours?: number;
}

export interface CreateWorkspaceInvitationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  invitation: WorkspaceInvitationDto;
  token: string;
}

export interface RevokeWorkspaceInvitationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  invitationId: InvitationId;
  revoked: true;
}

export interface AcceptInvitationRequest {
  token: string;
  displayName?: string;
  password?: string;
}

export interface AcceptInvitationResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspace: {
    id: WorkspaceId;
    slug: string;
    name: string;
  };
  membership: {
    id: MembershipId;
    role: WorkspaceRole;
  };
  user: AuthUserSummary;
}

export interface ProjectMemberDto {
  membershipVersion?: string;
  userId: UserId;
  email: string;
  displayName: string;
  avatarColor?: AvatarColor | null;
  workspaceRole: WorkspaceRole | null;
  projectRole: ProjectRole | null;
  effectiveRole: ProjectRole | null;
  assignable: boolean;
  outOfOffice?: UserOutOfOfficeDto;
}

export interface ProjectMemberListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  visibility: ProjectVisibility;
  members: ProjectMemberDto[];
  leadId?: UserId | null;
  leadRevision?: number;
}

export interface UpdateProjectLeadRequest {
  leadId: UserId | null;
  expectedRevision?: number;
}

export interface UpdateProjectLeadResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  leadId: UserId | null;
  leadRevision: number;
}

export interface UpsertProjectMemberRequest {
  userId: UserId;
  role: ProjectRole;
}

export interface UpdateProjectMemberRoleRequest {
  expectedMembershipVersion: string;
  role: ProjectRole;
}

export interface ProjectMemberResponse {
  contractVersion: typeof CONTRACT_VERSION;
  member: ProjectMemberDto;
}

export interface RemoveProjectMemberResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  removedUserId: UserId;
}

export interface CreateProjectStatusRequest {
  expectedFieldId?: CustomFieldId | null;
  color?: CustomFieldOptionColor;
  name: string;
  category: StatusCategory;
  position?: number;
}

export interface CreateProjectStatusResponse {
  statuses: ProjectStatusDto[];
  contractVersion: typeof CONTRACT_VERSION;
  status: ProjectStatusDto;
}

export interface IssuePasswordResetTokenRequest {
  ttlMinutes?: number;
}

export interface IssuePasswordResetTokenResponse {
  contractVersion: typeof CONTRACT_VERSION;
  resetTokenId: PasswordResetTokenId;
  userId: UserId;
  expiresAt: string;
  token: string;
}

export interface CompletePasswordResetRequest {
  token: string;
  newPassword: string;
}

export interface CompletePasswordResetResponse {
  contractVersion: typeof CONTRACT_VERSION;
  reset: true;
}

export interface UpdateUserDisabledResponse {
  contractVersion: typeof CONTRACT_VERSION;
  userId: UserId;
  disabledAt: string | null;
}

export interface ApiErrorResponse {
  contractVersion: typeof CONTRACT_VERSION;
  error: {
    code: ApiErrorCode;
    messageKey: string;
    currentVersion?: number;
    details?: Record<string, unknown>;
  };
}

export const MCP_READ_SCOPE = "prood:read" as const;
export const MCP_WRITE_SCOPE = "prood:write" as const;
export const MCP_REQUIRED_WHOAMI_SCOPE = MCP_READ_SCOPE;

export interface McpToolErrorPayload {
  contractVersion: typeof CONTRACT_VERSION;
  error: {
    code: ApiErrorCode;
    status: number;
    messageKey: string;
    currentVersion?: number;
    details?: Record<string, unknown>;
  };
}

export interface McpWhoamiResponse {
  contractVersion: typeof CONTRACT_VERSION;
  userId: UserId;
  email: string;
  displayName: string;
  clientId: string;
  scopes: string[];
  resource: string;
  workspaces: WorkspaceMembershipSummary[];
}

export interface ProjectStatusDto {
  color?: CustomFieldOptionColor;
  fieldVersion?: number;
  fieldId?: CustomFieldId;
  optionId?: CustomFieldOptionId;
  id: StatusId;
  projectId: ProjectId;
  name: string;
  category: StatusCategory;
  position: number;
}

export interface DevProjectSettingsDto {
  namespaceId: NamespaceId;
  projectId: ProjectId;
  prefix: string;
  branchPrefix: string;
  startStatusId: StatusId | null;
  oldPrefixes: string[];
  enabledAt: string;
  updatedAt: string;
}

export interface ProjectDto {
  statusFieldId?: CustomFieldId | null;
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
  statuses: ProjectStatusDto[];
  devSettings: DevProjectSettingsDto | null;
  myRole?: ProjectRole;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSettingsDto {
  workspaceId: WorkspaceId;
  defaultLocale: LocaleCode;
  devProjectsEnabled: boolean;
  timezone: string;
  updatedAt: string;
}

export interface WorkspaceSettingsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  settings: WorkspaceSettingsDto;
}

export interface UpdateWorkspaceSettingsRequest {
  expectedUpdatedAt?: string;
  devProjectsEnabled?: boolean;
  defaultLocale?: LocaleCode;
  timezone?: string;
}

export interface ProjectDevSettingsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  allowed: boolean;
  canManage?: boolean;
  dev: DevProjectSettingsDto | null;
  statuses: ProjectStatusDto[];
}

export interface EnableDevProjectRequest {
  prefix: string;
  startStatusId?: StatusId | null;
}

export interface EnableDevProjectResponse {
  contractVersion: typeof CONTRACT_VERSION;
  allowed: boolean;
  dev: DevProjectSettingsDto;
  keyedCount: number;
}

export interface UpdateDevProjectSettingsRequest {
  expectedUpdatedAt?: string;
  prefix?: string;
  startStatusId?: StatusId | null;
}

export interface ProjectResponse {
  contractVersion: typeof CONTRACT_VERSION;
  project: ProjectDto;
  summary?: ProjectInstantiationSummaryDto;
}

export interface ProjectListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projects: ProjectDto[];
  /** Personal sidebar order, if configured. The canonical projects array is unchanged. */
  sidebarProjectIds?: ProjectId[];
}

export interface MoveSidebarProjectRequest {
  expectedOrder?: string[];
  projectId: ProjectId;
  targetId: ProjectId;
  placement: "before" | "after";
  scope?: "projects" | "favorites";
}

export interface SidebarProjectOrderResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectIds: ProjectId[];
}

export interface CreateProjectRequest {
  name: string;
  description?: string;
  kind?: ProjectKind;
  visibility?: ProjectVisibility;
  color?: ProjectColor | null;
  icon?: string | null;
  projectStatus?: ProjectHealthStatus | null;
  locale?: LocaleCode;
}

export interface UpdateProjectRequest {
  name?: string;
  description?: string;
  visibility?: ProjectVisibility;
  color?: ProjectColor | null;
  icon?: string | null;
  projectStatus?: ProjectHealthStatus | null;
  expectedVersion: number;
}

export interface ProjectLifecycleRequest {
  expectedVersion?: number;
}

export interface CloneProjectRequest {
  name?: string;
  description?: string;
  visibility?: ProjectVisibility;
  includeSections?: boolean;
  includeTasks?: boolean;
  includeViewTabs?: boolean;
  includeCustomFields?: boolean;
  includeDependencies?: boolean;
  includeAutomations?: boolean;
  baseDate?: string;
}

export interface ProjectReuseWarningDto {
  code: string;
  target?: string;
  message?: string;
}

export interface ProjectReuseCountsDto {
  statusesCount: number;
  sectionsCount: number;
  tasksCount: number;
  subtasksCount: number;
  dependenciesCount: number;
  viewTabsCount: number;
  hasSharedTabLayout: boolean;
  customFieldsCount: number;
  libraryLinkedFieldsCount: number;
  automationRulesCount: number;
  sensitiveAutomationCount: number;
}

export interface ProjectReusePreviewResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  projectName: string;
  counts: ProjectReuseCountsDto;
  excludedItems: string[];
  warnings: ProjectReuseWarningDto[];
}

export interface ProjectInstantiationSummaryDto {
  createdSectionCount: number;
  createdTaskCount: number;
  createdDependencyCount: number;
  skippedDependencyCount: number;
  createdViewTabCount: number;
  copiedSharedTabLayout: boolean;
  createdCustomFieldCount: number;
  linkedLibraryFieldCount: number;
  createdAutomationRuleCount: number;
  pausedAutomationRuleIds: string[];
  warnings: ProjectReuseWarningDto[];
}

export type CloneProjectResponse = ProjectResponse;

export interface DeleteProjectResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedProjectId: ProjectId;
  deletedAt: string;
}

export interface UserFavoriteItemDto {
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
  projectId: ProjectId;
  title: string;
  color: ProjectColor | null;
  icon: string | null;
  projectStatus: ProjectHealthStatus | null;
  issueKey: string | null;
  position: number;
  createdAt: string;
}

export interface UserFavoriteListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  favorites: UserFavoriteItemDto[];
}

export interface UpsertUserFavoriteRequest {
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
}

export interface UserFavoriteResponse {
  contractVersion: typeof CONTRACT_VERSION;
  favorite: UserFavoriteItemDto;
}

export interface DeleteUserFavoriteResponse {
  contractVersion: typeof CONTRACT_VERSION;
  removed: boolean;
}

export interface UserRecentItemDto {
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
  projectId: ProjectId;
  title: string;
  color: ProjectColor | null;
  icon: string | null;
  projectStatus: ProjectHealthStatus | null;
  issueKey: string | null;
  lastOpenedAt: string;
}

export interface UserRecentListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  recents: UserRecentItemDto[];
}

export interface RecordUserRecentRequest {
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
}

export interface UserRecentResponse {
  contractVersion: typeof CONTRACT_VERSION;
  recent: UserRecentItemDto;
}

export interface TaskDto {
  id: TaskPublicId;
  version: number;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  effectiveProjectId: ProjectId;
  parentTaskId: TaskPublicId | null;
  statusId: StatusId | null;
  sectionId: SectionId | null;
  cycleId: CycleId | null;
  triageState: TaskTriageState;
  triageSnoozedUntil: string | null;
  triageMergedIntoTaskId: TaskPublicId | null;
  issueKey: string | null;
  branchName: string | null;
  title: string;
  description: string;
  assigneeId: UserId | null;
  assigneeDisplayName?: string | null;
  createdBy: UserId | null;
  loggedHours?: number;
  actualHours?: number | null;
  estimateHours?: number | null;
  startOn: string | null;
  dueOn: string | null;
  completedAt: string | null;
  position: number;
  sortOrder: string;
  taskKind: TaskKind;
  progress: number;
  approvalStatus?: TaskApprovalStatus | null;
  customFields?: Record<string, CustomFieldValue>;
  createdAt: string;
  updatedAt: string;
}

export interface CopyTaskRequest {
  title?: string;
  projectId?: ProjectId;
  parentTaskId?: TaskPublicId | null;
  inheritParentProject?: boolean;
  sectionId?: SectionId | null;
}

export interface DeleteTaskResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedTaskId: TaskPublicId;
  deletedBatchId?: string;
}

export interface BulkTaskEditRequest {
  action: BulkTaskAction;
  taskIds: TaskPublicId[];
  /** Required for every explicit target except shiftSchedule, which nests the map. */
  expectedVersions?: Record<string, number>;
  scheduleShift?: { expectedVersions: Record<string, number> } & (
    { days: number; dueOn?: never } | { dueOn: string; days?: never }
  );
  sectionId?: SectionId | null;
  statusId?: StatusId | null;
  assigneeId?: UserId | null;
  idempotencyKey?: string;
}

export interface BulkTaskEditResponse {
  contractVersion: typeof CONTRACT_VERSION;
  operationId: string;
  projectId: ProjectId;
  action: BulkTaskAction;
  affectedCount: number;
  tasks?: TaskDto[];
  deletedTaskIds?: TaskPublicId[];
  deletedDescendantIds?: TaskPublicId[];
  deletedBatchId?: string;
  idempotentReplay?: boolean;
}

export interface MoveTaskRequest {
  /** Interactive moves use "check", then the versioned confirmation returned by the server. */
  customFieldGuard?: string;
  projectId: ProjectId;
  statusId?: StatusId | null;
  sectionId?: SectionId | null;
  expectedVersion?: number;
}

export interface ReorderTaskRequest {
  expectedVersion?: number;
  expectedBefore?: import("@prood/domain").TaskOrderAnchor;
  expectedAfter?: import("@prood/domain").TaskOrderAnchor;
  /** updatedAt of the source row when its placement was chosen. */
  expectedUpdatedAt?: string;
  beforeTaskId?: TaskPublicId | null;
  afterTaskId?: TaskPublicId | null;
  sectionId?: SectionId | null;
}

export type TaskSearchMatchKind = "exact_id" | "exact_key" | "text";

export interface TaskSearchItemDto {
  task: TaskDto;
  matchKind: TaskSearchMatchKind;
}

export interface TaskSearchResponse {
  contractVersion: typeof CONTRACT_VERSION;
  query: string;
  items: TaskSearchItemDto[];
}

export interface PersonalList {
  kind: string;
  revision: number;
  items: unknown[];
}

export interface PersonalListsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  userId: UserId;
  workspaceId: WorkspaceId;
  lists?: PersonalList[];
  revision?: number;
}

export interface TaskMembershipDto {
  projectId: ProjectId;
  projectName: string;
  sectionId: SectionId | null;
  sectionName: string | null;
  createdAt: string;
  canEdit: boolean;
}

export interface TaskWorkEntry {
  id: string;
  person: UserId;
  date: string;
  /** Zero marks a cancellation. The previous value remains in the history. */
  hours: number;
  history?: { by: UserId; at: string; reason: string; before: { date:string; hours:number };
    after: { date:string; hours:number } | null }[];
}

export interface TaskDetailResponse extends TaskResponse {
  /** Authorized detail only. Exclude from shared task snapshots and search projections. */
  sourceLinks?: import("@prood/domain").TaskSourceLink[];
}

export interface TaskResponse {
  /** Actor-only preference. Never included in shared task snapshots or events. */
  personalPriority?: import("./collaboration.js").PersonalTaskPriority | null;
  workLogDetails?: { entries: TaskWorkEntry[]; names: Record<string,string> };
  memberships?: TaskMembershipDto[];
  contractVersion: typeof CONTRACT_VERSION;
  task: TaskDto;
  idempotentReplay?: boolean;
  nextRecurringTask?: TaskDto | null;
}

export interface TaskPlacementDto {
  taskKind: TaskKind;
  assigneeId: UserId | null;
  assigneeDisplayName: string | null;
  startOn: string | null;
  dueOn: string | null;
  taskId: TaskPublicId;
  title: string;
  completed: boolean;
  version: number;
  sourceProjectId: ProjectId;
  sourceProjectName: string;
  projectId: ProjectId;
  sectionId: SectionId | null;
  createdAt: string;
  canRemove: boolean;
}

export type ChangeTaskPlacementRequest = {
  projectId: ProjectId;
  expectedVersion: number;
} & (
  | { action: "add"; sectionId: SectionId | null }
  | { action: "section"; sectionId: SectionId | null; previousSectionId: SectionId | null; createdAt: string }
  | { action: "remove"; createdAt: string }
);

export interface TaskListResponse {
  placements?: TaskPlacementDto[];
  contractVersion: typeof CONTRACT_VERSION;
  tasks: TaskDto[];
  filter?: AppliedTaskFilterDto;
}

/**
 * Raw task-list filter query, matching the HTTP query parameters accepted by
 * `GET /api/v1/projects/:projectId/tasks`.
 */
export interface TaskFilterQuery {
  source?: string;
  status?: string | string[];
  section?: string | string[];
  assignee?: string | string[];
  createdBy?: string | string[];
  dueBucket?: string | string[];
  taskKind?: string | string[];
  cycle?: string | string[];
  triage?: string | string[];
  asOfDate?: string | string[];
  completion?: string | string[];
  includeSubtasks?: string | string[];
  cf?: string | string[];
}

/**
 * Normalized filter metadata echoed with a filtered task list. Empty
 * `status`/`assignee`/`dueBucket` arrays mean that dimension is unrestricted.
 */
export interface AppliedTaskFilterDto {
  asOfDate: string;
  timezone: string;
  status: string[];
  section?: string[];
  assignee: string[];
  source?: string;
  createdBy?: string[];
  dueBucket: TaskDueFilter[];
  taskKind?: TaskKind[];
  cycle?: string[];
  triage?: TaskTriageState[];
  completion: TaskCompletionFilter;
  includeSubtasks: boolean;
  customFields?: Array<{ fieldId: string; rawValue: string }>;
}

export interface CreateTaskRequest {
  /** When true, set completedAt to the server creation time. */
  completed?: boolean;
  insertBeforeTaskId?: TaskPublicId;
  title: string;
  description?: string;
  parentTaskId?: TaskPublicId | null;
  parentTaskRef?: string | null;
  inheritParentProject?: boolean;
  statusId?: StatusId | null;
  sectionId?: SectionId | null;
  cycleId?: CycleId | null;
  triageState?: "none" | "pending";
  assigneeId?: UserId | null;
  estimateHours?: number | null;
  startOn?: string | null;
  dueOn?: string | null;
  taskKind?: TaskKind;
  progress?: number;
  customFields?: Record<string, CustomFieldValue | null>;
  idempotencyKey?: string;
}

export interface UpdateTaskRequest {
  parentTaskId?: TaskPublicId | null;
  title?: string;
  description?: string;
  projectId?: ProjectId;
  statusId?: StatusId | null;
  sectionId?: SectionId | null;
  cycleId?: CycleId | null;
  assigneeId?: UserId | null;
  workLog?: { id: string; date: string; hours: number; action?: never; reason?: never }
    | { id: string; action: "correct"; date: string; hours: number; reason: string }
    | { id: string; action: "cancel"; reason: string };
  actualHours?: number | null;
  estimateHours?: number | null;
  startOn?: string | null;
  dueOn?: string | null;
  completedAt?: string | null;
  taskKind?: TaskKind;
  progress?: number;
  customFields?: Record<string, CustomFieldValue | null>;
  expectedVersion?: number;
}

export interface StartTaskRequest {
  reopen?: boolean;
}

export interface StartTaskResponse {
  contractVersion: typeof CONTRACT_VERSION;
  task: TaskDto;
  branchName: string | null;
  changed: boolean;
}

export interface UpdateProjectStatusRequest {
  expectedFieldId?: CustomFieldId;
  color?: CustomFieldOptionColor;
  expectedFieldVersion?: number;
  moveToIndex?: number;
  name?: string;
  position?: number;
}

export interface ProjectStatusResponse {
  statuses: ProjectStatusDto[];
  contractVersion: typeof CONTRACT_VERSION;
  status: ProjectStatusDto;
}

export interface DeleteProjectStatusRequest {
  expectedFieldId?: CustomFieldId;
  expectedFieldVersion?: number;
  replacementStatusId?: StatusId | null;
}

export interface DeleteProjectStatusResponse {
  statuses: ProjectStatusDto[];
  contractVersion: typeof CONTRACT_VERSION;
  deletedStatusId: StatusId;
  fallbackStatusId: StatusId | null;
  startStatusId: StatusId | null;
}

export interface ProjectSectionDto {
  id: SectionId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  sortOrder: string;
  version: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSectionListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  sections: ProjectSectionDto[];
  /** Presentation metadata only. Never use this ID for task assignment. */
  unsectioned?: ProjectSectionDto;
}

export interface ProjectSectionResponse {
  contractVersion: typeof CONTRACT_VERSION;
  section: ProjectSectionDto;
  idempotentReplay?: boolean;
}

export interface CreateProjectSectionRequest {
  name: string;
  beforeSectionId?: SectionId | null;
  afterSectionId?: SectionId | null;
  idempotencyKey?: string;
}

export interface UpdateProjectSectionRequest {
  name: string;
  expectedVersion: number;
}

export interface ReorderProjectSectionRequest {
  expectedBeforeVersion?: number;
  expectedAfterVersion?: number;
  beforeSectionId?: SectionId | null;
  afterSectionId?: SectionId | null;
  expectedVersion?: number;
}

export interface DeleteProjectSectionRequest {
  fallbackSectionId?: SectionId | null;
  expectedVersion?: number;
}

export interface DeleteProjectSectionResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deletedSectionId: SectionId;
  fallbackSectionId: SectionId | null;
}

export interface OutboxEventDto {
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
}

export type RealtimeChangeKind =
  | "task.created"
  | "task.updated"
  | "task.started"
  | "task.moved"
  | "task.deleted"
  | "task.removed"
  | "project.created"
  | "project.updated"
  | "project.archived"
  | "project.restored"
  | "project.deleted"
  | "project.dev_enabled"
  | "project.dev_settings.updated"
  | "project.status.created"
  | "project.status.updated"
  | "project.status.deleted"
  | "project.placements.changed"
  | "project.section.created"
  | "project.section.updated"
  | "project.section.reordered"
  | "project.section.deleted"
  | "project.custom_field.created"
  | "project.custom_field.updated"
  | "project.custom_field.reordered"
  | "project.custom_field.deleted"
  | "project.custom_field.restored"
  | "task.custom_fields.updated"
  | "project.member.updated"
  | "project.view_tab.created"
  | "project.view_tab.updated"
  | "project.view_tab.reordered"
  | "project.view_tab.deleted"
  | "workspace.member.updated"
  | "workspace.settings.updated"
  | "ai.settings.updated"
  | "note.created"
  | "note.updated"
  | "note.deleted"
  | "task.dependency.created"
  | "task.dependency.deleted"
  | "task.comment.created"
  | "task.comment.updated"
  | "task.comment.deleted"
  | "task.approval.requested"
  | "task.approval.decided"
  | "task.approval.cancelled"
  | "task.followers.updated"
  | "task.reaction.updated"
  | "task.comment.reaction.updated"
  | "inbox.created"
  | "inbox.updated"
  | "task.restored"
  | "task.purged"
  | "note.restored"
  | "note.purged"
  | "task_recurrence.upserted"
  | "task_recurrence.deleted"
  | "task_recurrence.triggered"
  | "task.csv_imported"
  | "task_template.created"
  | "task_template.updated"
  | "task_template.deleted"
  | "project_template.created"
  | "project_template.updated"
  | "project_template.deleted"
  | "portfolio.created"
  | "portfolio.updated"
  | "portfolio.deleted"
  | "portfolio.projects.updated"
  | "user_capacity.updated"
  | "project.cycle.created"
  | "project.cycle.updated"
  | "project.cycle.completed"
  | "project.cycle.deleted"
  | "task.triage.decided"
  | "project.github_webhook.updated"
  | "project.github_webhook.deleted"
  | "github.webhook.processed"
  | "project.message.created"
  | "project.message.updated"
  | "project.message.deleted"
  | "project.message.reply.created"
  | "project.message.reply.updated"
  | "project.message.reply.deleted"
  | "project.message.reaction.added"
  | "project.message.reaction.removed";

export interface RealtimeReadyEventDto {
  contractVersion: typeof CONTRACT_VERSION;
  type: "ready";
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  cursor: string;
}

export interface RealtimeChangeEventDto {
  contractVersion: typeof CONTRACT_VERSION;
  type: "change";
  eventId: EventId;
  eventType: RealtimeChangeKind;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  fromProjectId?: ProjectId | null;
  taskId?: TaskPublicId;
  noteId?: NoteId;
  commentId?: import("@prood/domain").TaskCommentId;
  approvalId?: import("@prood/domain").TaskApprovalId;
  messageId?: import("@prood/domain").ProjectMessageId;
  replyId?: import("@prood/domain").ProjectMessageReplyId;
  inboxItemId?: import("@prood/domain").InboxItemId;
  recipientUserId?: UserId;
  dependencyId?: TaskDependencyId;
  version?: number;
  rebalanced?: boolean;
  task?: TaskDto;
  occurredAt: string;
  cursor: string;
}

export interface RealtimeResyncEventDto {
  contractVersion: typeof CONTRACT_VERSION;
  type: "resync";
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  reason: "cursor_expired" | "cursor_invalid";
  cursor: string;
}

export interface RealtimeRevokedEventDto {
  contractVersion: typeof CONTRACT_VERSION;
  type: "revoked";
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
}

export type RealtimeStreamEventDto =
  | RealtimeReadyEventDto
  | RealtimeChangeEventDto
  | RealtimeResyncEventDto
  | RealtimeRevokedEventDto;

export interface TaskTemplateDto {
  id: TaskTemplateId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  name: string;
  description: string;
  payload: TaskTemplatePayload;
  version: number;
  createdByUserId: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskTemplateRequest {
  projectId?: ProjectId | null;
  name: string;
  description?: string;
  payload: TaskTemplatePayload;
}

export interface UpdateTaskTemplateRequest {
  name?: string;
  description?: string;
  payload?: TaskTemplatePayload;
  expectedVersion?: number;
}

export interface ApplyTaskTemplateRequest {
  title?: string;
  sectionId?: SectionId | null;
  statusId?: StatusId | null;
  assigneeId?: UserId | null;
  parentTaskId?: TaskPublicId | null;
  baseDate?: string;
  idempotencyKey?: string;
}

export interface TaskTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  template: TaskTemplateDto;
}

export interface TaskTemplateListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  templates: TaskTemplateDto[];
}

export interface DeleteTaskTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deleted: boolean;
  templateId: TaskTemplateId;
}

export interface ApplyTaskTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  task: TaskDto;
  subtasks: TaskDto[];
  idempotentReplay?: boolean;
}

export interface ProjectTemplateDto {
  id: ProjectTemplateId;
  workspaceId: WorkspaceId;
  name: string;
  description: string;
  visibility: ProjectTemplateVisibility;
  payload: ProjectTemplatePayload;
  version: number;
  latestVersion: number;
  derivedProjectCount?: number;
  createdByUserId: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectTemplateRequest {
  name: string;
  description?: string;
  visibility?: ProjectTemplateVisibility;
  payload?: ProjectTemplatePayload;
  sourceProjectId?: ProjectId;
  includeTasks?: boolean;
  includeCustomFields?: boolean;
  includeViewTabs?: boolean;
  includeDependencies?: boolean;
  includeAutomations?: boolean;
  changeNote?: string;
}

export interface UpdateProjectTemplateRequest {
  name?: string;
  description?: string;
  visibility?: ProjectTemplateVisibility;
  payload?: ProjectTemplatePayload;
  sourceProjectId?: ProjectId;
  includeTasks?: boolean;
  includeCustomFields?: boolean;
  includeViewTabs?: boolean;
  includeDependencies?: boolean;
  includeAutomations?: boolean;
  changeNote?: string;
  expectedVersion?: number;
}

export interface ApplyProjectTemplateRequest {
  name: string;
  description?: string;
  visibility?: ProjectVisibility;
  color?: ProjectColor | null;
  icon?: string | null;
  projectStatus?: ProjectHealthStatus | null;
  baseDate?: string;
  templateVersion?: number;
  includeCustomFields?: boolean;
  includeViewTabs?: boolean;
  includeDependencies?: boolean;
  includeAutomations?: boolean;
}

export type ProjectTemplateVersionDiffDto = ProjectTemplateVersionDiff;

export interface ProjectTemplateVersionDto {
  id: ProjectTemplateVersionId;
  templateId: ProjectTemplateId;
  version: number;
  name: string;
  description: string;
  visibility: ProjectTemplateVisibility;
  payload: ProjectTemplatePayload;
  changeNote: string;
  diffFromPrevious: ProjectTemplateVersionDiffDto | null;
  createdByUserId: UserId | null;
  createdAt: string;
}

export interface ProjectTemplateVersionListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  template: ProjectTemplateDto;
  versions: ProjectTemplateVersionDto[];
  totalDerivedProjectCount: number;
  readableDerivedProjectCount: number;
}

export interface ProjectTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  template: ProjectTemplateDto;
}

export interface ProjectTemplateListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  templates: ProjectTemplateDto[];
}

export interface DeleteProjectTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deleted: boolean;
  templateId: ProjectTemplateId;
}

export interface ApplyProjectTemplateResponse {
  contractVersion: typeof CONTRACT_VERSION;
  project: ProjectDto;
  appliedTemplateVersion?: number;
  createdSectionCount: number;
  createdTaskCount: number;
  createdDependencyCount?: number;
  skippedDependencyCount?: number;
  createdViewTabCount?: number;
  createdCustomFieldCount?: number;
  createdAutomationRuleCount?: number;
  pausedAutomationRuleIds?: string[];
  warnings?: ProjectReuseWarningDto[];
}

export interface TaskRecurrenceDto {
  id: TaskRecurrenceId;
  taskId: TaskPublicId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  frequency: RecurrenceFrequency;
  interval: number;
  daysOfWeek: number[];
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

export interface UpsertTaskRecurrenceRequest {
  frequency: RecurrenceFrequency;
  interval?: number;
  daysOfWeek?: number[];
  dayOfMonth?: number | null;
  endMode?: RecurrenceEndMode;
  endDate?: string | null;
  maxOccurrences?: number | null;
  enabled?: boolean;
  expectedVersion?: number;
  expectedRecurrenceId?: TaskRecurrenceId;
}

export interface TaskRecurrenceResponse {
  contractVersion: typeof CONTRACT_VERSION;
  recurrence: TaskRecurrenceDto | null;
}

export interface DeleteTaskRecurrenceResponse {
  contractVersion: typeof CONTRACT_VERSION;
  deleted: boolean;
  taskId: TaskPublicId;
}

export type CsvExportFormat = "csv";
export type CsvExportJobStatus = "pending" | "ready" | "delivered";

export interface CsvExportJobDto {
  id: CsvExportId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  requestedByUserId: UserId | null;
  status: CsvExportJobStatus;
  format: CsvExportFormat;
  rowCount: number;
  byteCount: number;
  expiresAt: string;
  generatedAt: string | null;
  downloadedAt: string | null;
  createdAt: string;
}

export interface StartCsvExportRequest {
  format?: CsvExportFormat;
}

export interface StartCsvExportResponse {
  contractVersion: typeof CONTRACT_VERSION;
  exportJob: CsvExportJobDto;
  downloadToken: string;
  generatePath: string;
  downloadPath: string;
}

export interface GenerateCsvExportRequest {
  sourceColumns?: ("appName" | "recordLabel" | "url")[];
  downloadToken: string;
}

export interface GenerateCsvExportResponse {
  contractVersion: typeof CONTRACT_VERSION;
  exportJob: CsvExportJobDto;
}

export interface DownloadCsvExportRequest {
  downloadToken: string;
}

export interface CsvImportRowErrorDto {
  row: number;
  field: string;
  message: string;
}

export interface ImportTasksCsvResponse {
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  importedCount: number;
  tasks: TaskDto[];
}

export type AccessKitMode = "off" | "shadow" | "dual";

export interface AccessKitMismatchEntryDto {
  timestamp: string;
  entryPoint: string;
  action: string;
  resourceType: string;
  legacyAllowed: boolean;
  accessKitOutcome: "allow" | "deny" | "error";
  reasonCode: string;
  policyRevision: number | null;
}

export interface AccessKitEntryPointStatsDto {
  evaluated: number;
  matched: number;
  mismatches: number;
  errors: number;
}

export interface AccessKitStatusResponse {
  contractVersion: typeof CONTRACT_VERSION;
  mode: AccessKitMode;
  policyRef: {
    id: string;
    revision: number;
    digest: string;
    semanticsVersion: string;
  } | null;
  catalogRef: {
    id: string;
    revision: number;
    digest: string;
  } | null;
  providerVersion: string | null;
  stats: {
    evaluated: number;
    matched: number;
    mismatches: number;
    errors: number;
    byEntryPoint: Record<string, AccessKitEntryPointStatsDto>;
    recentMismatches: AccessKitMismatchEntryDto[];
  };
}

export * from "./custom-fields.js";
