export interface SchemaMigrationTable {
  version: number;
  name: string;
  applied_at: string;
}

export interface WorkspaceTable {
  id: string;
  slug: string;
  name: string;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceSettingsTable {
  workspace_id: string;
  default_locale: string;
  dev_projects_enabled: number;
  timezone: import("kysely").Generated<string>;
  updated_at: string;
}

export interface UserTable {
  id: string;
  email: string;
  display_name: string;
  disabled_at: string | null;
  is_instance_admin: import("kysely").Generated<number>;
  tokens_valid_after: string | null;
  title?: string | null;
  department?: string | null;
  bio?: string | null;
  timezone?: string | null;
  avatar_color?: string | null;
  ooo_enabled?: import("kysely").Generated<number>;
  ooo_starts_at?: string | null;
  ooo_ends_at?: string | null;
  ooo_message?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AuthIdentityTable {
  auth_provider: string;
  auth_subject: string;
  user_id: string;
  created_at: string;
}

export interface UserUiPreferencesTable {
  user_id: string;
  theme: string;
  sidebar_width: number;
  sidebar_collapsed: number;
  locale: string | null;
  updated_at: string;
}

export interface WorkspaceMembershipTable {
  id: string;
  workspace_id: string;
  user_id: string;
  role: string;
  created_at: string;
  updated_at: string;
}

export interface AuthUserTable {
  id: string;
  name: string;
  email: string;
  emailVerified: number | boolean;
  image: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface AuthSessionTable {
  id: string;
  expiresAt: string | Date;
  token: string;
  createdAt: string | Date;
  updatedAt: string | Date;
  ipAddress: string | null;
  userAgent: string | null;
  userId: string;
}

export interface AuthAccountTable {
  id: string;
  accountId: string;
  providerId: string;
  userId: string;
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
  accessTokenExpiresAt: string | Date | null;
  refreshTokenExpiresAt: string | Date | null;
  scope: string | null;
  password: string | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface AuthVerificationTable {
  id: string;
  identifier: string;
  value: string;
  expiresAt: string | Date;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface OAuthRefreshTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: string | null;
  userId: string;
  referenceId: string | null;
  authorizationCodeId: string | null;
  resources: string | null;
  requestedUserInfoClaims: string | null;
  expiresAt: string | Date;
  createdAt: string | Date;
  revoked: string | Date | null;
  rotatedAt: string | Date | null;
  rotationReplayResponse: string | null;
  rotationReplayExpiresAt: string | Date | null;
  authTime: string | Date | null;
  confirmation: string | null;
  scopes: string;
}

export interface OAuthAccessTokenTable {
  id: string;
  token: string;
  clientId: string;
  sessionId: string | null;
  userId: string | null;
  referenceId: string | null;
  authorizationCodeId: string | null;
  resources: string | null;
  requestedUserInfoClaims: string | null;
  refreshId: string | null;
  expiresAt: string | Date;
  createdAt: string | Date;
  revoked: string | Date | null;
  confirmation: string | null;
  scopes: string;
}

export interface OAuthConsentTable {
  id: string;
  clientId: string;
  userId: string | null;
  referenceId: string | null;
  resources: string | null;
  requestedUserInfoClaims: string | null;
  scopes: string;
  createdAt: string | Date;
  updatedAt: string | Date;
}

export interface JwksTable {
  id: string;
  publicKey: string;
  privateKey: string;
  createdAt: string | Date;
  expiresAt: string | Date | null;
  alg: string | null;
  crv: string | null;
}

export interface OAuthClientTable {
  id: string;
  clientId: string;
  disabled: number | boolean | null;
  userId: string | null;
  createdAt: string | Date | null;
  name: string | null;
}

export interface ProjectTable {
  id: string;
  workspace_id: string;
  kind: string;
  visibility: string;
  name: string;
  description: string;
  color: import("kysely").Generated<string | null>;
  icon: import("kysely").Generated<string | null>;
  project_status: import("kysely").Generated<string | null>;
  source_template_id: import("kysely").Generated<string | null>;
  source_template_version: import("kysely").Generated<number | null>;
  archived_at: string | null;
  deleted_at: import("kysely").Generated<string | null>;
  version: import("kysely").Generated<number>;
  created_at: string;
  updated_at: string;
}

export interface UserFavoriteTable {
  user_id: string;
  workspace_id: string;
  target_type: string;
  target_id: string;
  position: number;
  created_at: string;
}

export interface TaskTemplateTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  name: string;
  description: string;
  payload_json: string;
  version: number;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectTemplateTable {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  visibility: import("kysely").Generated<string>;
  payload_json: string;
  version: number;
  latest_version: import("kysely").Generated<number>;
  created_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectTemplateVersionTable {
  id: string;
  template_id: string;
  workspace_id: string;
  version: number;
  name: string;
  description: string;
  visibility: string;
  payload_json: string;
  change_note: string;
  created_by_user_id: string | null;
  created_at: string;
}

export interface UserRecentItemTable {
  user_id: string;
  workspace_id: string;
  target_type: string;
  target_id: string;
  last_opened_at: string;
}

export interface ProjectMembershipTable {
  id: string;
  project_id: string;
  user_id: string;
  role: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectStatusTable {
  field_id: import("kysely").Generated<string | null>;
  option_id: import("kysely").Generated<string | null>;
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  category: string;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectViewTabTable {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  view_kind: string;
  filter_json: string;
  icon: import("kysely").Generated<string | null>;
  layout_json: import("kysely").Generated<string>;
  position: number;
  is_default: number;
  version: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectSectionTable {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  sort_order: string;
  version: import("kysely").Generated<number>;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: import("kysely").Generated<string | null>;
}

export interface TaskTable {
  version: import("kysely").Generated<number>;
  subject_content_version: import("kysely").Generated<number>;
  id: string;
  workspace_id: string;
  project_id: string | null;
  parent_task_id: string | null;
  status_id: string | null;
  section_id: import("kysely").Generated<string | null>;
  title: string;
  description: string;
  assignee_id: string | null;
  created_by: string | null;
  work_logs_json: import("kysely").Generated<string | null>;
  actual_hours: import("kysely").Generated<number | null>;
  estimate_hours: import("kysely").Generated<number | null>;
  start_on: import("kysely").Generated<string | null>;
  due_on: string | null;
  completed_at: string | null;
  position: number;
  sort_order: import("kysely").Generated<string>;
  task_kind: import("kysely").Generated<import("@prood/domain").TaskKind>;
  progress: import("kysely").Generated<number>;
  cycle_id: import("kysely").Generated<string | null>;
  triage_state: import("kysely").Generated<import("@prood/domain").TaskTriageState>;
  triage_snoozed_until: import("kysely").Generated<string | null>;
  triage_merged_into_task_id: import("kysely").Generated<string | null>;
  triage_decided_by: import("kysely").Generated<string | null>;
  triage_decided_at: import("kysely").Generated<string | null>;
  search_title_norm: import("kysely").Generated<string>;
  search_body_norm: import("kysely").Generated<string>;
  deleted_at: import("kysely").Generated<string | null>;
  deleted_batch_id: import("kysely").Generated<string | null>;
  created_at: string;
  updated_at: string;
}

export interface TaskDependencyTable {
  id: string;
  workspace_id: string;
  blocker_task_id: string;
  blocked_task_id: string;
  created_by: string | null;
  created_at: string;
}

export interface DashboardLayoutTable {
  workspace_id: string;
  project_id: string;
  user_id: string;
  layout_json: string;
  created_at: string;
  updated_at: string;
}

export interface TaskIssueKeyTable {
  task_id: string;
  namespace_id: string;
  issue_number: number;
  created_at: string;
}

export interface IssueKeyNamespaceTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  current_prefix: string;
  branch_prefix: string;
  start_status_id: string | null;
  enabled_by: string | null;
  enabled_at: string;
  updated_at: string;
}

export interface IssueKeyCounterTable {
  namespace_id: string;
  next_number: number;
}

export interface IssueKeyPrefixTable {
  workspace_id: string;
  prefix: string;
  namespace_id: string;
  created_at: string;
}

export interface OutboxEventTable {
  id: string;
  event_id: string;
  schema_version: number;
  workspace_id: string | null;
  project_id: string | null;
  event_type: string;
  action: string;
  outcome: string;
  actor_user_id: string | null;
  actor_type: string;
  channel: string;
  target_type: string;
  target_id: string | null;
  reason_code: string | null;
  payload_json: string;
  occurred_at: string;
  delivery_status: string;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  next_attempt_at: string;
  delivered_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface IdempotencyRecordTable {
  replay_expires_at: import("kysely").Generated<string | null>;
  replay_retain_until: import("kysely").Generated<string | null>;
  actor_user_id: string;
  operation: string;
  idempotency_key: string;
  request_fingerprint: string;
  workspace_id: string | null;
  project_id: string | null;
  target_type: string;
  target_id: string;
  response_json: string;
  created_at: string;
}

export interface RealtimeEventTable {
  seq: import("kysely").Generated<number | string>;
  txid: import("kysely").Generated<string>;
  workspace_id: string;
  project_id: string | null;
  event_id: string;
  event_type: string;
  target_type: string;
  target_id: string | null;
  payload_json: string;
  occurred_at: string;
  created_at: string;
}

export interface RealtimeRetentionStateTable {
  id: number;
  pruned_through_txid: string;
  pruned_through_seq: number | string;
  epoch: import("kysely").Generated<string>;
  updated_at: string;
}

export interface InstanceSettingsTable {
  mcp_enabled: import("kysely").Generated<number>;
  mcp_clients: import("kysely").Generated<string>;
  id: number;
  signup_mode: string;
  allowed_domains_json: string;
  updated_at: string;
}

export interface BootstrapTokenTable {
  id: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  used_by_user_id: string | null;
  created_at: string;
}

export interface WorkspaceInvitationTable {
  id: string;
  workspace_id: string;
  email: string;
  role: string;
  token_hash: string;
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  accepted_by_user_id: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface PasswordResetTokenTable {
  id: string;
  user_id: string;
  workspace_id: string | null;
  token_hash: string;
  issued_by: string | null;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface AttachmentTable {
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
}

export interface NoteTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  title: string;
  icon: string | null;
  doc_json: string;
  search_text: string;
  search_title_norm: import("kysely").Generated<string>;
  search_body_norm: import("kysely").Generated<string>;
  version: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface NoteRevisionTable {
  id: string;
  note_id: string;
  workspace_id: string;
  version: number;
  title: string;
  doc_json: string;
  created_by: string | null;
  created_at: string;
}

export interface TaskCommentTable {
  id: string;
  workspace_id: string;
  task_id: string;
  author_user_id: string;
  body: string;
  mentioned_user_ids_json: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface TaskApprovalTable {
  id: string;
  workspace_id: string;
  task_id: string;
  requested_by: string;
  approver_user_id: string | null;
  status: string;
  request_note: string;
  decision_note: string;
  decided_by: string | null;
  decided_at: string | null;
  version: number;
  source: import("kysely").Generated<string>;
  operation_id: import("kysely").Generated<string | null>;
  approval_step_id: import("kysely").Generated<string | null>;
  occurrence: import("kysely").Generated<number | null>;
  policy_id: import("kysely").Generated<string | null>;
  policy_revision: import("kysely").Generated<number | null>;
  approval_mode: import("kysely").Generated<string>;
  purpose: import("kysely").Generated<string | null>;
  subject_content_version: import("kysely").Generated<number | null>;
  due_at_ms: import("kysely").Generated<number | string | null>;
  decided_at_ms: import("kysely").Generated<number | string | null>;
  create_idempotency_key: import("kysely").Generated<string | null>;
  create_fingerprint: import("kysely").Generated<string | null>;
  cancel_idempotency_key: import("kysely").Generated<string | null>;
  immutable_snapshot_ref: import("kysely").Generated<string | null>;
  created_at: string;
  updated_at: string;
}

export interface ApprovalPolicyTable {
  workspace_id: string;
  policy_id: string;
  revision: number;
  mode: string;
  approval_ms: number | string;
  approvers_json: string;
  created_at: string;
  updated_at: string;
}

export interface ApprovalOperationTable {
  id: string;
  workspace_id: string;
  task_id: string;
  operation_type: import("kysely").Generated<string>;
  resource_type: import("kysely").Generated<string>;
  resource_id: import("kysely").Generated<string | null>;
  agent_id: import("kysely").Generated<string | null>;
  immutable_snapshot_ref: import("kysely").Generated<string | null>;
  purpose: string;
  requester_user_id: string;
  previous_due_on: string | null;
  requested_due_on: string;
  reason: string;
  subject_content_version: number;
  state: string;
  created_at: string;
  updated_at: string;
}

export interface ApprovalOperationChangeTable {
  operation_id: string;
  position: number;
  workspace_id: string;
  task_id: string;
  subject_content_version: number;
  has_status_change: number;
  previous_status_id: string | null;
  requested_status_id: string | null;
  has_assignee_change: number;
  previous_assignee_id: string | null;
  requested_assignee_id: string | null;
  has_due_on_change: number;
  previous_due_on: string | null;
  requested_due_on: string | null;
  created_at: string;
}

export interface ApprovalSnapshotTable {
  id: string;
  workspace_id: string;
  operation_id: string;
  approval_id: string | null;
  operation_type: string;
  content_digest: string;
  snapshot_json: string;
  created_at: string;
}

export interface TaskApprovalAssigneeTable {
  approval_id: string;
  workspace_id: string;
  user_id: string;
  position: number;
}

export interface TaskApprovalAnswerTable {
  id: string;
  approval_id: string;
  workspace_id: string;
  actor_user_id: string;
  on_behalf_of_user_id: string | null;
  slot_user_id: string;
  answer: string;
  request_key: string;
  seq: number;
  decided_result: string | null;
  created_at: string;
}

export interface TaskApprovalReceiptTable {
  id: string;
  approval_id: string;
  workspace_id: string;
  resource_type: string;
  resource_id: string;
  purpose: string;
  operation_id: string;
  approval_step_id: string;
  occurrence: number;
  subject_content_version: number;
  definition_id: string;
  definition_revision: number;
  result: string;
  reason: import("kysely").Generated<string | null>;
  decided_at_ms: number | string;
  mode: string;
  assignees_json: string;
  decisions_json: string;
  reassignments_json: import("kysely").Generated<string | null>;
  immutable_snapshot_ref: import("kysely").Generated<string | null>;
  created_at: string;
}

export interface TaskApprovalReassignmentTable {
  id: string;
  approval_id: string;
  workspace_id: string;
  from_user_id: string;
  to_user_id: string;
  actor_user_id: string;
  reason: string;
  reassigned_at_ms: number | string;
  request_key: string;
  created_at: string;
}

export interface ApprovalDelegationTable {
  id: string;
  workspace_id: string;
  from_user_id: string;
  to_user_id: string;
  starts_at_ms: number | string;
  ends_at_ms: number | string;
  revoked_at_ms: number | string | null;
  request_key: string;
  created_at: string;
}

export interface ApprovalCommandResultTable {
  workspace_id: string;
  command_type: string;
  command_id: string;
  operation_id: string;
  fingerprint: string;
  outcome_json: string;
  created_at: string;
}

export interface WorkflowDeliveryTable {
  seq: import("kysely").Generated<number | string>;
  id: string;
  workspace_id: string;
  event_id: string;
  event_type: "operation.requested" | "approval.decision.committed";
  payload_json: string;
  attempt: import("kysely").Generated<number>;
  lease_token: string | null;
  lease_expires_at_ms: number | string | null;
  confirmed_lease_token: string | null;
  confirmed_receipt: string | null;
  confirmed_at: string | null;
  created_at: string;
}

export interface WorkflowCommandResultTable {
  workspace_id: string;
  command_type: "apply" | "close" | "record";
  command_id: string;
  operation_id: string;
  fingerprint: string;
  outcome_json: string;
  created_at: string;
}

export interface ApprovalOperationReflectionTable {
  seq: import("kysely").Generated<number | string>;
  workspace_id: string;
  operation_id: string;
  command_id: string;
  target: string;
  status: "reflected" | "failed";
  reference: string | null;
  recorded_at_ms: number | string;
  created_at: string;
}

import type {
  InboxItemKind,
  TaskFollowerSource,
  TaskFollowerState,
} from "@prood/domain";

export interface InboxItemTable {
  id: string;
  workspace_id: string;
  recipient_user_id: string;
  kind: InboxItemKind;
  actor_user_id: string | null;
  project_id: string | null;
  task_id: string | null;
  comment_id: string | null;
  approval_id: string | null;
  message_id: string | null;
  reply_id: string | null;
  title: string;
  body_preview: string;
  read_at: string | null;
  archived_at: string | null;
  dedupe_key: string | null;
  created_at: string;
}

export interface TaskFollowerTable {
  task_id: string;
  workspace_id: string;
  user_id: string;
  state: TaskFollowerState;
  source: TaskFollowerSource;
  added_by_user_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskReactionTable {
  task_id: string;
  workspace_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface ProjectMessageTable {
  id: string;
  workspace_id: string;
  project_id: string;
  author_user_id: string;
  title: string;
  body: string;
  pinned_at: string | null;
  pinned_by_user_id: string | null;
  converted_task_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ProjectMessageReplyTable {
  id: string;
  message_id: string;
  workspace_id: string;
  project_id: string;
  author_user_id: string;
  body: string;
  converted_task_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface ProjectMessageReactionTable {
  message_id: string;
  workspace_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface ProjectMessageReplyReactionTable {
  reply_id: string;
  message_id: string;
  workspace_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface TaskCommentReactionTable {
  comment_id: string;
  task_id: string;
  workspace_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface UserTaskPriorityTable {
  workspace_id: string;
  user_id: string;
  task_id: string;
  priority: "high" | "medium" | "low";
}

export interface TimelineCursorTable {
  token: string;
  workspace_id: string;
  task_id: string;
  viewer_user_id: string;
  view_id: string;
  access_version: string;
  filter_json: string;
  upper_sort_key: string;
  last_sort_key: string;
  expires_at: string;
  created_at: string;
}

export interface TimelineCommentSubmissionTable {
  workspace_id: string;
  actor_user_id: string;
  submission_id: string;
  task_id: string;
  audience: "participants" | "internal";
  body_format: "plain";
  request_fingerprint: string;
  status: "committed" | "rejected";
  comment_id: string | null;
  committed_at: string | null;
  rejected_code: string | null;
  rejected_message: string | null;
  created_at: string;
}

export interface ScheduledJobTable {
  id: string;
  workspace_id: string;
  project_id: string;
  name: string;
  kind: "cron_rule" | "due_reminder" | "stalled_task" | "recurring_task";
  enabled: number;
  cron_expr: string;
  misfire_policy: "fire_once" | "skip";
  config_json: string;
  actor_user_id: string;
  next_run_at: string | null;
  last_run_at: string | null;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface ScheduledJobRunTable {
  id: string;
  job_id: string;
  workspace_id: string;
  project_id: string;
  slot_key: string;
  scheduled_for: string;
  status: "succeeded" | "skipped" | "denied" | "failed";
  worker_id: string;
  result_json: string;
  started_at: string;
  finished_at: string;
}

export interface PublishedRuleRevisionTable {
  id: string;
  workspace_id: string;
  rule_id: string;
  revision: number;
  schema_kind: "draflow.rule" | "draflow.decisionTable";
  definition_json: string;
  content_digest: string;
  tests_json: string | null;
  published_by: string;
  published_at: string;
}

export interface UserNotificationPreferencesTable {
  workspace_id: string;
  user_id: string;
  delivery_mode: "immediate" | "digest" | "off";
  digest_hour: number;
  content_policy: "minimal" | "standard";
  kinds_json: string;
  in_app_kinds_json: string | null;
  bounced_at: string | null;
  bounce_reason: string | null;
  bounce_count: number;
  delivery_stopped: number;
  updated_at: string;
}

export interface EmailNotificationTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  recipient_user_id: string;
  kind:
    | "task_assigned"
    | "mention"
    | "comment"
    | "due_reminder"
    | "approval_requested"
    | "approval_decided";
  source_event_id: string;
  dedupe_key: string;
  task_id: string | null;
  comment_id: string | null;
  approval_id: string | null;
  payload_json: string;
  delivery_status:
    | "pending"
    | "leased"
    | "digest_pending"
    | "sent"
    | "suppressed"
    | "failed"
    | "bounced";
  suppression_reason: string | null;
  attempts: number;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  next_attempt_at: string;
  sent_at: string | null;
  message_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceAiSettingsTable {
  workspace_id: string;
  enabled: number;
  provider_kind: "litellm" | "openai_compatible";
  base_url: string | null;
  api_key_encrypted: string | null;
  api_key_last4: string | null;
  models_json: string;
  monthly_budget_micros: number | string | null;
  monthly_token_limit: number | string | null;
  timeout_ms: number;
  updated_by: string | null;
  updated_at: string;
}

export interface AiProposalTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  actor_user_id: string;
  purpose: "task_summary" | "note_draft" | "search_assist" | "automation_rule_draft";
  source_type: "task" | "note" | "project" | "workspace";
  source_id: string;
  title: string;
  content_json: string;
  status: "pending" | "saved_as_note" | "dismissed";
  saved_note_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AiExecutionLogTable {
  id: string;
  workspace_id: string;
  project_id: string | null;
  actor_user_id: string;
  purpose: "task_summary" | "note_draft" | "search_assist" | "automation_rule_draft";
  model: string;
  target_type: "task" | "note" | "project" | "workspace";
  target_id: string;
  outcome: "in_progress" | "succeeded" | "denied" | "failed" | "budget_exceeded" | "timeout";
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_micros: number | string;
  result_note_id: string | null;
  result_proposal_id: string | null;
  error_code: string | null;
  lease_expires_at: string | null;
  created_at: string;
}

export interface ProodDatabase {
  task_deliveries: {
    id: string; app_id: string; app_version: number; task_id: string; task_version: number;
    occurred_at: string; status: "pending" | "leased" | "failed" | "sent" | "cancelled";
    attempts: number; available_at: string; lease: string | null;
  };
  task_source_aliases: {
    app_id: string;
    original_task_id: string;
    task_id: string;
  };
  task_source_links: {
    source_version: number;
    task_id: string; app_id: string; record_type: string; record_id: string; purpose: string;
    record_label: string | null; url: string; source_state: import("@prood/domain").TaskSource["sourceState"];
  };
  business_app_requests: {
    replay_format: import("kysely").Generated<string>;
    accepted_at: import("kysely").Generated<string | null>;
    app_id: string; operation: string; key_digest: string; fingerprint: string; requester_digest: string | null;
    task_id: string | null; result: string; task_version: number; state: string;
    expires_at: string;
  };
  ai_workers: {
    id: string;
    workspace_id: string;
    display_name: string;
    owner_id: string;
    backup_owner_id: string | null;
    status: "active" | "suspended";
    expires_at: string;
    generation: number;
    version: number;
  };
  worker_duties: { id: string; worker_id: string; name: string; origins_json: string };
  worker_grants: { duty_id: string; project_id: string; operation: string };
  worker_credentials: { digest: string; duty_id: string; valid_until: string | null };
  worker_tokens: { digest: string; credential_digest: string; audience: string; expires_at: string };
  worker_limits: { bucket: string; period: string; attempts: number };
  worker_results: {
    assignment_id: string; claim_id: string; base_version: number; input_hash: string;
    submitted_at: string; summary: string; links_json: string; artifacts_json: string;
    hidden: import("kysely").Generated<number>;
    returned_by: string | null; returned_at: string | null; return_reason: string | null;
  };
  worker_operations: {
    replay_format: import("kysely").Generated<string>;
    accepted_at: import("kysely").Generated<string | null>;
    duty_id: string; key_digest: string; assignment_id: string; operation: string; fingerprint: string;
    claim_id: string | null; task_version: number; state: string; lease_until: string | null;
    input_hash: string; expires_at: string;
  };
  worker_assignments: {
    inbox_hidden: import("kysely").Generated<number>;
    revision_reason: string | null;
    release_note: string | null; requested_by: string | null; review_at: string | null; answer: string | null;
    base_version: number | null; input_hash: string | null;
    id: string;
    task_id: string;
    project_id: string;
    duty_id: string;
    state: "pending" | "working" | "waiting" | "review" | "returned" | "closed";
    claim_id: string | null;
    expires_at: string | null;
    reason: string | null;
    version: number;
  };
  worker_audit: {
    workspace_id: string | null;
    last_at: string;
    attempts: number;
    id: string;
    occurred_at: string;
    worker_id: string | null;
    duty_id: string | null;
    owner_id: string | null;
    run_id: string | null;
    traceparent: string | null;
    operation: string;
    details_json: string;
  };
  business_app_token_limits: { bucket: string; minute: string; attempts: number };
  business_app_credentials: { digest: string; app_id: string; valid_until: string | null };
  business_app_tokens: { digest: string; credential_digest: string; audience: string; expires_at: string };
  business_apps: {
    id: string;
    workspace_id: string;
    display_name: string;
    origin: string;
    owner_id: string;
    status: "active" | "suspended" | "deleted";
    operations_json: string;
    project_ids_json: string;
    version: number;
  };
  legacy_replay_guards: {
    service: string; principal: string; operation: string; key_digest: string; retire_at: string;
  };
  replay_policy: {
    integration_cutover: import("kysely").Generated<string | null>;
    worker_cutover: import("kysely").Generated<string | null>;
    singleton: number;
    generation: string;
    started_at: string;
    legacy_cutover: string | null;
    enforce_legacy: number;
    collected_through: string;
    last_collection: string | null;
  };
  recovery_origin: { singleton: number; origin: string; generation: number };
  recovery_permit: { singleton: number };
  automation_receipts: {
    workspace_id: string;
    run_id: string;
    event_id: string;
    rule_id: string;
    result_json: string;
    decision: "undo" | "keep" | null;
    created_at: string;
  };
  automation_checks: {
    event_id: string;
    rule_id: string;
    run_id: string;
    status: string;
  };
  automation_rules: {
    workspace_id: string;
    project_id: string;
    rule_id: string;
    revision: number;
    delegation_revision: number;
    actor_user_id: string;
    enabled: number;
    definition_json: string;
    draflow_workflow_id: string | null;
    draflow_revision: number | null;
    draflow_review_digest: string | null;
    http_grant_checked_at: string | null;
    created_at: string;
    updated_at: string;
  };
  automation_deliveries: {
    dispatch_attempts: import("kysely").Generated<number>;
    dispatch_uncertain: import("kysely").Generated<number>;
    workspace_id: string;
    project_id: string;
    event_id: string;
    rule_id: string;
    envelope_json: string;
    lease_token: string | null;
    lease_expires_at: string | null;
    run_id: string | null;
    reason: string | null;
    created_at: string;
  };
  prood_schema_migrations: SchemaMigrationTable;
  workspaces: WorkspaceTable;
  workspace_settings: WorkspaceSettingsTable;
  users: UserTable;
  auth_identities: AuthIdentityTable;
  portfolio_briefings: { portfolio_id: string; week_start: string; author_id: string; revision: number; content_json: string };
  investment_workflows: { change_decider: string | null; portfolio_id: string; quarter: string; proposal_revision: number; queue_user_id: string | null; queue_owner_id: string | null; version: number; content_json: string };
  investment_comparisons: { portfolio_id: string; quarter: string; revision: number; content_json: string };
  project_planning: { project_id: string; kind: string; revision: number; content_json: string };
  personal_lists: {
    workspace_id: string;
    user_id: string;
    kind: string;
    revision: number;
    items_json: string;
  };
  user_ui_preferences: UserUiPreferencesTable;
  user_favorites: UserFavoriteTable;
  task_project_placements: {
    task_id: string;
    source_project_id: string;
    project_id: string;
    section_id: string | null;
    created_at: string;
  };
  user_task_priorities: UserTaskPriorityTable;
  user_sidebar_project_order: {
    workspace_id: string;
    user_id: string;
    project_id: string;
    position: number;
  };
  user_recent_items: UserRecentItemTable;
  workspace_memberships: WorkspaceMembershipTable;
  auth_user: AuthUserTable;
  auth_session: AuthSessionTable;
  auth_account: AuthAccountTable;
  auth_verification: AuthVerificationTable;
  jwks: JwksTable;
  oauthClient: OAuthClientTable;
  oauthRefreshToken: OAuthRefreshTokenTable;
  oauthAccessToken: OAuthAccessTokenTable;
  oauthClientAssertion: { id: string; expiresAt: string | Date };
  oauthConsent: OAuthConsentTable;
  retention_progress: {
    singleton: number;
    last_success: string;
    last_preview: string;
    counts_json: string;
    transient_introduced_at: string | null;
  };
  projects: ProjectTable;
  project_memberships: ProjectMembershipTable;
  project_overviews: {
    project_id: string;
    revision: number;
    content_json: string;
    updated_at: string;
  };
  project_statuses: ProjectStatusTable;
  project_tab_settings: {
    project_id: string;
    scope_key: string;
    user_id: string | null;
    layout_json: string | null;
    revision: number;
  };
  project_view_tabs: ProjectViewTabTable;
  project_sections: ProjectSectionTable;
  task_templates: TaskTemplateTable;
  project_templates: ProjectTemplateTable;
  project_template_versions: ProjectTemplateVersionTable;
  tasks: TaskTable;
  task_dependencies: TaskDependencyTable;
  task_comments: TaskCommentTable;
  timeline_cursors: TimelineCursorTable;
  timeline_comment_submissions: TimelineCommentSubmissionTable;
  task_approvals: TaskApprovalTable;
  approval_policies: ApprovalPolicyTable;
  approval_operations: ApprovalOperationTable;
  approval_operation_changes: ApprovalOperationChangeTable;
  approval_snapshots: ApprovalSnapshotTable;
  task_approval_assignees: TaskApprovalAssigneeTable;
  task_approval_answers: TaskApprovalAnswerTable;
  task_approval_receipts: TaskApprovalReceiptTable;
  task_approval_reassignments: TaskApprovalReassignmentTable;
  approval_delegations: ApprovalDelegationTable;
  approval_command_results: ApprovalCommandResultTable;
  workflow_deliveries: WorkflowDeliveryTable;
  workflow_command_results: WorkflowCommandResultTable;
  approval_operation_reflections: ApprovalOperationReflectionTable;
  inbox_items: InboxItemTable;
  task_followers: TaskFollowerTable;
  task_reactions: TaskReactionTable;
  task_comment_reactions: TaskCommentReactionTable;
  project_messages: ProjectMessageTable;
  project_message_replies: ProjectMessageReplyTable;
  project_message_reactions: ProjectMessageReactionTable;
  project_message_reply_reactions: ProjectMessageReplyReactionTable;
  dashboard_layouts: DashboardLayoutTable;
  issue_key_namespaces: IssueKeyNamespaceTable;
  issue_key_counters: IssueKeyCounterTable;
  issue_key_prefixes: IssueKeyPrefixTable;
  task_issue_keys: TaskIssueKeyTable;
  outbox_events: OutboxEventTable;
  task_activity_events: Pick<OutboxEventTable, "id" | "event_id" | "event_type" | "action" |
    "actor_user_id" | "target_type" | "target_id" | "occurred_at" | "payload_json"> & { workspace_id: string; task_id: string | null };
  business_event_data: { event_id: string; subject_id: string | null; snapshot_json: string };
  task_timeline_bookmarks: {
    workspace_id: string;
    task_id: string;
    user_id: string;
    comment_id: string | null;
    projection_version: number | null;
    revision: number;
    operation_id: string;
  };
  timeline_task_events: {
    workspace_id: string;
    task_id: string;
    event_id: string;
    occurred_at: string;
    event_type: string;
  };
  idempotency_records: IdempotencyRecordTable;
  attachments: AttachmentTable;
  notes: NoteTable;
  note_revisions: NoteRevisionTable;
  realtime_events: RealtimeEventTable;
  realtime_retention_state: RealtimeRetentionStateTable;
  instance_settings: InstanceSettingsTable;
  bootstrap_tokens: BootstrapTokenTable;
  workspace_invitations: WorkspaceInvitationTable;
  password_reset_tokens: PasswordResetTokenTable;
  scheduled_jobs: ScheduledJobTable;
  scheduled_job_runs: ScheduledJobRunTable;
  published_rule_revisions: PublishedRuleRevisionTable;
  user_notification_preferences: UserNotificationPreferencesTable;
  email_notifications: EmailNotificationTable;
  workspace_ai_settings: WorkspaceAiSettingsTable;
  ai_proposals: AiProposalTable;
  ai_execution_logs: AiExecutionLogTable;
  task_recurrences: TaskRecurrenceTable;
  task_recurrence_runs: TaskRecurrenceRunTable;
  csv_export_jobs: CsvExportJobTable;
  workspace_custom_fields: WorkspaceCustomFieldTable;
  custom_field_definitions: CustomFieldDefinitionTable;
  task_custom_field_values: TaskCustomFieldValueTable;
  task_custom_field_multi_options: TaskCustomFieldMultiOptionTable;
  portfolios: PortfolioTable;
  portfolio_projects: PortfolioProjectTable;
  user_capacities: UserCapacityTable;
  project_cycles: ProjectCycleTable;
  project_github_webhooks: ProjectGithubWebhookTable;
  github_webhook_deliveries: GithubWebhookDeliveryTable;
  task_github_links: TaskGithubLinkTable;
  user_workspace_ooo_delegations: UserWorkspaceOooDelegationTable;
}

export interface TaskRecurrenceTable {
  id: string;
  task_id: string;
  workspace_id: string;
  project_id: string;
  frequency: string;
  interval: number;
  days_of_week_json: string;
  day_of_month: number | null;
  end_mode: string;
  end_date: string | null;
  max_occurrences: number | null;
  occurrences_created: number;
  enabled: number;
  last_triggered_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface TaskRecurrenceRunTable {
  id: string;
  recurrence_id: string;
  workspace_id: string;
  project_id: string;
  slot_key: string;
  source_task_id: string;
  spawned_task_id: string | null;
  created_at: string;
}

export interface CsvExportJobTable {
  id: string;
  workspace_id: string;
  project_id: string;
  requested_by_user_id: string | null;
  token_hash: string;
  status: string;
  format: string;
  row_count: number;
  byte_count: number;
  csv_payload: string | null;
  expires_at: string;
  generated_at: string | null;
  downloaded_at: string | null;
  created_at: string;
}

export interface WorkspaceCustomFieldTable {
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  field_type: string;
  unit: string | null;
  required: number;
  options_json: string;
  version: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CustomFieldDefinitionTable {
  status_role: import("kysely").Generated<number>;
  id: string;
  workspace_id: string;
  project_id: string;
  library_field_id: string | null;
  name: string;
  description: string;
  field_type: string;
  unit: string | null;
  required: number;
  options_json: string;
  position: number;
  version: number;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskCustomFieldValueTable {
  updated_by: string | null;
  task_id: string;
  field_id: string;
  workspace_id: string;
  project_id: string;
  text_value: string | null;
  number_value: number | null;
  date_value: string | null;
  user_value: string | null;
  bool_value: number | null;
  option_id: string | null;
  multi_option_ids_json: string | null;
  updated_at: string;
}

export interface TaskCustomFieldMultiOptionTable {
  task_id: string;
  field_id: string;
  option_id: string;
}

export interface PortfolioTable {
  archived_at: string | null;
  id: string;
  workspace_id: string;
  name: string;
  description: string;
  color: string;
  owner_user_id: string | null;
  version: number;
  deleted_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PortfolioProjectTable {
  portfolio_id: string;
  project_id: string;
  workspace_id: string;
  position: number;
  added_at: string;
}

export interface UserCapacityTable {
  workspace_id: string;
  user_id: string;
  weekly_capacity_tasks: number;
  weekly_capacity_hours: number;
  default_task_hours: number;
  version: number;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectCycleTable {
  id: string;
  workspace_id: string;
  project_id: string;
  number: number;
  name: string;
  description: string;
  starts_on: string;
  ends_on: string;
  status: string;
  completed_at: string | null;
  version: number;
  deleted_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProjectGithubWebhookTable {
  id: string;
  workspace_id: string;
  project_id: string;
  repository_full_name: string;
  secret_encrypted: string;
  secret_hint: string;
  enabled: number;
  pr_opened_status_id: string | null;
  pr_merged_status_id: string | null;
  issue_closed_status_id: string | null;
  triage_new_issues: number;
  version: number;
  created_by: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface GithubWebhookDeliveryTable {
  id: string;
  webhook_id: string;
  workspace_id: string;
  project_id: string;
  delivery_id: string;
  event_name: string;
  action: string | null;
  repository_full_name: string | null;
  payload_sha256: string;
  outcome: string;
  matched_task_ids_json: string;
  transitioned_task_ids_json: string;
  created_task_id: string | null;
  summary: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface TaskGithubLinkTable {
  id: string;
  workspace_id: string;
  project_id: string;
  task_id: string;
  kind: string;
  repository_full_name: string;
  number: number;
  title: string;
  state: string;
  url: string | null;
  branch_name: string | null;
  last_event_at: string;
  created_at: string;
  updated_at: string;
}

export interface UserWorkspaceOooDelegationTable {
  workspace_id: string;
  user_id: string;
  delegation_id: string;
  updated_at: string;
}
