import type { RetentionWindows } from "./retention.js";

const DAY_MS = 86_400_000;

export const RECOMMENDED_ARCHIVE_RETENTION_YEARS = 5;
export const RECOMMENDED_AUDIT_RETENTION_YEARS = 5;
export const MIN_AI_EXECUTION_LOGS_RETENTION_DAYS = 32;
export const FIXED_REPLAY_RETENTION_DAYS = 30;
export const DEFAULT_ATTACHMENT_DELETED_RETENTION_SECONDS = 30 * 86_400;
export const MAX_RETENTION_YEARS = 100;
export const MAX_RETENTION_DAYS = 36_500;

export type RetentionEnv = Record<string, string | undefined>;

export const RESERVED_RETENTION_POLICY_FIELDS = Object.freeze([] as const);

export interface RetentionPolicyConfig {
  archiveYears: number;
  auditYears: number;
  trashDays: number;
  inboxReadDays: number;
  inboxUnreadDays: number;
  recentItemsDays: number;
  outboxDeliveredDays: number;
  automationDays: number;
  realtimeEventsDays: number;
  emailNotificationsDays: number;
  scheduledJobRunsDays: number;
  aiExecutionLogsDays: number;
  aiProposalsDays: number;
  /** Independent collection age (days) for unreferenced `business_event_data` snapshots. */
  businessSnapshotsDays: number;
  /** Periodic collection age (days) for expired auth tokens, sessions, and invitations. */
  expiredAuthDays: number;
  disabledUserReviewDays: number;
}

export const DEFAULT_RETENTION_POLICY: Readonly<RetentionPolicyConfig> = Object.freeze({
  archiveYears: RECOMMENDED_ARCHIVE_RETENTION_YEARS,
  auditYears: RECOMMENDED_AUDIT_RETENTION_YEARS,
  trashDays: 30,
  inboxReadDays: 30,
  inboxUnreadDays: 90,
  recentItemsDays: 30,
  outboxDeliveredDays: 30,
  automationDays: 30,
  realtimeEventsDays: 7,
  emailNotificationsDays: 30,
  scheduledJobRunsDays: 30,
  aiExecutionLogsDays: 45,
  aiProposalsDays: 30,
  businessSnapshotsDays: 30,
  expiredAuthDays: 30,
  disabledUserReviewDays: 30,
});

export interface RetentionPolicyValidationOptions {
  attachmentDeletedRetentionMs?: number;
  attachmentUploadGraceMs?: number;
}

export interface ReplayBacklogSnapshot {
  count: number;
  oldest: string | null;
}

export interface AttachmentGcBacklogCutoffs {
  deletingBefore: string;
  deletedReadyBefore: string;
  uploadingBefore: string;
}

export interface AttachmentGcBacklogSnapshot {
  overdueDeleting: number;
  overdueExpiredDeleted: number;
  overdueExpiredUploading: number;
  oldestOverdueAt: string | null;
}

function parseBoundedIntEnv(
  raw: string | undefined,
  label: string,
  minValue: number,
  maxValue: number,
  fallback: number,
): number {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return fallback;
  }
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw new RangeError(
      `Expected an integer (${minValue}..${maxValue}) for ${label}: ${raw}`,
    );
  }
  return parsed;
}

function assertBoundedInt(
  value: number,
  label: string,
  minValue: number,
  maxValue: number,
): number {
  if (!Number.isSafeInteger(value) || value < minValue || value > maxValue) {
    throw new RangeError(
      `Expected an integer (${minValue}..${maxValue}) for ${label}: ${value}`,
    );
  }
  return value;
}

export function validateAttachmentRetentionDurationMs(
  valueMs: number,
  label: string,
  minMs: number,
): number {
  const maxMs = MAX_RETENTION_DAYS * DAY_MS;
  if (!Number.isSafeInteger(valueMs) || valueMs < minMs || valueMs > maxMs) {
    throw new RangeError(
      `Expected a safe integer millisecond duration (${minMs}..${maxMs}) for ${label}: ${valueMs}`,
    );
  }
  return valueMs;
}

export function validateRetentionPolicy(
  policy: RetentionPolicyConfig,
  options?: RetentionPolicyValidationOptions,
): RetentionPolicyConfig {
  const validated: RetentionPolicyConfig = {
    archiveYears: assertBoundedInt(
      policy.archiveYears,
      "PROOD_RETENTION_ARCHIVE_YEARS",
      1,
      MAX_RETENTION_YEARS,
    ),
    auditYears: assertBoundedInt(
      policy.auditYears,
      "PROOD_RETENTION_AUDIT_YEARS",
      1,
      MAX_RETENTION_YEARS,
    ),
    trashDays: assertBoundedInt(
      policy.trashDays,
      "PROOD_RETENTION_TRASH_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    inboxReadDays: assertBoundedInt(
      policy.inboxReadDays,
      "PROOD_RETENTION_INBOX_READ_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    inboxUnreadDays: assertBoundedInt(
      policy.inboxUnreadDays,
      "PROOD_RETENTION_INBOX_UNREAD_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    recentItemsDays: assertBoundedInt(
      policy.recentItemsDays,
      "PROOD_RETENTION_RECENT_ITEMS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    outboxDeliveredDays: assertBoundedInt(
      policy.outboxDeliveredDays,
      "PROOD_RETENTION_OUTBOX_DELIVERED_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    automationDays: assertBoundedInt(
      policy.automationDays,
      "PROOD_RETENTION_AUTOMATION_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    realtimeEventsDays: assertBoundedInt(
      policy.realtimeEventsDays,
      "PROOD_RETENTION_REALTIME_EVENTS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    emailNotificationsDays: assertBoundedInt(
      policy.emailNotificationsDays,
      "PROOD_RETENTION_EMAIL_NOTIFICATIONS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    scheduledJobRunsDays: assertBoundedInt(
      policy.scheduledJobRunsDays,
      "PROOD_RETENTION_SCHEDULED_JOB_RUNS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    aiExecutionLogsDays: assertBoundedInt(
      policy.aiExecutionLogsDays,
      "PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS",
      MIN_AI_EXECUTION_LOGS_RETENTION_DAYS,
      MAX_RETENTION_DAYS,
    ),
    aiProposalsDays: assertBoundedInt(
      policy.aiProposalsDays,
      "PROOD_RETENTION_AI_PROPOSALS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    businessSnapshotsDays: assertBoundedInt(
      policy.businessSnapshotsDays,
      "PROOD_RETENTION_BUSINESS_SNAPSHOTS_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    expiredAuthDays: assertBoundedInt(
      policy.expiredAuthDays,
      "PROOD_RETENTION_EXPIRED_AUTH_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
    disabledUserReviewDays: assertBoundedInt(
      policy.disabledUserReviewDays,
      "PROOD_RETENTION_DISABLED_USER_REVIEW_DAYS",
      1,
      MAX_RETENTION_DAYS,
    ),
  };

  if (validated.inboxReadDays > validated.inboxUnreadDays) {
    throw new RangeError(
      `PROOD_RETENTION_INBOX_READ_DAYS (${validated.inboxReadDays}) must be <= PROOD_RETENTION_INBOX_UNREAD_DAYS (${validated.inboxUnreadDays})`,
    );
  }

  const effectiveAttachmentDeletedMs =
    options?.attachmentDeletedRetentionMs ??
    DEFAULT_ATTACHMENT_DELETED_RETENTION_SECONDS * 1000;
  validateAttachmentRetentionDurationMs(
    effectiveAttachmentDeletedMs,
    "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS",
    1,
  );
  const minAttachmentDeletedMs = validated.trashDays * DAY_MS;
  if (effectiveAttachmentDeletedMs < minAttachmentDeletedMs) {
    throw new RangeError(
      `PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS (${Math.floor(effectiveAttachmentDeletedMs / 1000)}s) must be >= PROOD_RETENTION_TRASH_DAYS (${validated.trashDays} days = ${Math.floor(minAttachmentDeletedMs / 1000)}s) so attachments are not purged while parent trash items remain restorable`,
    );
  }
  if (options?.attachmentUploadGraceMs !== undefined) {
    validateAttachmentRetentionDurationMs(
      options.attachmentUploadGraceMs,
      "PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS",
      1,
    );
  }

  return validated;
}

export function resolveRetentionPolicyFromEnv(
  env: RetentionEnv = {},
  options?: RetentionPolicyValidationOptions,
): RetentionPolicyConfig {
  const policy: RetentionPolicyConfig = {
    archiveYears: parseBoundedIntEnv(
      env.PROOD_RETENTION_ARCHIVE_YEARS,
      "PROOD_RETENTION_ARCHIVE_YEARS",
      1,
      MAX_RETENTION_YEARS,
      DEFAULT_RETENTION_POLICY.archiveYears,
    ),
    auditYears: parseBoundedIntEnv(
      env.PROOD_RETENTION_AUDIT_YEARS,
      "PROOD_RETENTION_AUDIT_YEARS",
      1,
      MAX_RETENTION_YEARS,
      DEFAULT_RETENTION_POLICY.auditYears,
    ),
    trashDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_TRASH_DAYS,
      "PROOD_RETENTION_TRASH_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.trashDays,
    ),
    inboxReadDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_INBOX_READ_DAYS,
      "PROOD_RETENTION_INBOX_READ_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.inboxReadDays,
    ),
    inboxUnreadDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_INBOX_UNREAD_DAYS,
      "PROOD_RETENTION_INBOX_UNREAD_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.inboxUnreadDays,
    ),
    recentItemsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_RECENT_ITEMS_DAYS,
      "PROOD_RETENTION_RECENT_ITEMS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.recentItemsDays,
    ),
    outboxDeliveredDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_OUTBOX_DELIVERED_DAYS,
      "PROOD_RETENTION_OUTBOX_DELIVERED_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.outboxDeliveredDays,
    ),
    automationDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_AUTOMATION_DAYS,
      "PROOD_RETENTION_AUTOMATION_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.automationDays,
    ),
    realtimeEventsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_REALTIME_EVENTS_DAYS,
      "PROOD_RETENTION_REALTIME_EVENTS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.realtimeEventsDays,
    ),
    emailNotificationsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_EMAIL_NOTIFICATIONS_DAYS,
      "PROOD_RETENTION_EMAIL_NOTIFICATIONS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.emailNotificationsDays,
    ),
    scheduledJobRunsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_SCHEDULED_JOB_RUNS_DAYS,
      "PROOD_RETENTION_SCHEDULED_JOB_RUNS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.scheduledJobRunsDays,
    ),
    aiExecutionLogsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS,
      "PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS",
      MIN_AI_EXECUTION_LOGS_RETENTION_DAYS,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.aiExecutionLogsDays,
    ),
    aiProposalsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_AI_PROPOSALS_DAYS,
      "PROOD_RETENTION_AI_PROPOSALS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.aiProposalsDays,
    ),
    businessSnapshotsDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_BUSINESS_SNAPSHOTS_DAYS,
      "PROOD_RETENTION_BUSINESS_SNAPSHOTS_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.businessSnapshotsDays,
    ),
    expiredAuthDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_EXPIRED_AUTH_DAYS,
      "PROOD_RETENTION_EXPIRED_AUTH_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.expiredAuthDays,
    ),
    disabledUserReviewDays: parseBoundedIntEnv(
      env.PROOD_RETENTION_DISABLED_USER_REVIEW_DAYS,
      "PROOD_RETENTION_DISABLED_USER_REVIEW_DAYS",
      1,
      MAX_RETENTION_DAYS,
      DEFAULT_RETENTION_POLICY.disabledUserReviewDays,
    ),
  };
  return validateRetentionPolicy(policy, options);
}

export function getRetentionPolicyWarnings(
  policy: RetentionPolicyConfig,
): string[] {
  const warnings: string[] = [];
  if (policy.auditYears < RECOMMENDED_AUDIT_RETENTION_YEARS) {
    warnings.push(
      `PROOD_RETENTION_AUDIT_YEARS is set to ${policy.auditYears}, below the recommended ${RECOMMENDED_AUDIT_RETENTION_YEARS} years. Record organizational approval and rationale before operating with shortened audit retention.`,
    );
  }
  return warnings;
}

export function retentionPolicyToWindows(
  policy: RetentionPolicyConfig,
): Required<RetentionWindows> {
  return {
    outboxDeliveredMs: policy.outboxDeliveredDays * DAY_MS,
    automationUnconfirmedMs: policy.automationDays * DAY_MS,
    automationReceiptsMs: policy.automationDays * DAY_MS,
    realtimeEventsMs: policy.realtimeEventsDays * DAY_MS,
    emailNotificationsMs: policy.emailNotificationsDays * DAY_MS,
    scheduledJobRunsMs: policy.scheduledJobRunsDays * DAY_MS,
    aiExecutionLogsMs: policy.aiExecutionLogsDays * DAY_MS,
    aiProposalsMs: policy.aiProposalsDays * DAY_MS,
    businessSnapshotsMs: policy.businessSnapshotsDays * DAY_MS,
    expiredAuthMs: policy.expiredAuthDays * DAY_MS,
    workflowDeliveriesMs: policy.automationDays * DAY_MS,
    taskRecurrenceRunsMs: policy.scheduledJobRunsDays * DAY_MS,
    githubWebhookDeliveriesMs: policy.automationDays * DAY_MS,
  };
}

export function validateRetentionWindows(
  windows: Required<RetentionWindows>,
): Required<RetentionWindows> {
  const maxMs = MAX_RETENTION_DAYS * DAY_MS;
  const minAiMs = MIN_AI_EXECUTION_LOGS_RETENTION_DAYS * DAY_MS;
  const check = (value: number, label: string, minMs: number) => {
    if (!Number.isSafeInteger(value) || value < minMs || value > maxMs) {
      throw new RangeError(
        `Expected a safe integer millisecond window (${minMs}..${maxMs}) for ${label}: ${value}`,
      );
    }
    return value;
  };
  return {
    outboxDeliveredMs: check(windows.outboxDeliveredMs, "outboxDeliveredMs", 0),
    automationUnconfirmedMs: check(
      windows.automationUnconfirmedMs,
      "automationUnconfirmedMs",
      0,
    ),
    automationReceiptsMs: check(
      windows.automationReceiptsMs,
      "automationReceiptsMs",
      0,
    ),
    realtimeEventsMs: check(windows.realtimeEventsMs, "realtimeEventsMs", 0),
    emailNotificationsMs: check(
      windows.emailNotificationsMs,
      "emailNotificationsMs",
      0,
    ),
    scheduledJobRunsMs: check(
      windows.scheduledJobRunsMs,
      "scheduledJobRunsMs",
      0,
    ),
    aiExecutionLogsMs: check(
      windows.aiExecutionLogsMs,
      "aiExecutionLogsMs",
      minAiMs,
    ),
    aiProposalsMs: check(windows.aiProposalsMs, "aiProposalsMs", 0),
    businessSnapshotsMs: check(
      windows.businessSnapshotsMs,
      "businessSnapshotsMs",
      0,
    ),
    expiredAuthMs: check(windows.expiredAuthMs, "expiredAuthMs", 0),
    workflowDeliveriesMs: check(
      windows.workflowDeliveriesMs,
      "workflowDeliveriesMs",
      0,
    ),
    taskRecurrenceRunsMs: check(
      windows.taskRecurrenceRunsMs,
      "taskRecurrenceRunsMs",
      0,
    ),
    githubWebhookDeliveriesMs: check(
      windows.githubWebhookDeliveriesMs,
      "githubWebhookDeliveriesMs",
      0,
    ),
  };
}

export function calendarYearsAgoCutoffs(now: Date, years: number) {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError(`Invalid retention timestamp: ${String(now)}`);
  }
  assertBoundedInt(years, "years", 1, MAX_RETENTION_YEARS);
  const earlier = new Date(now);
  earlier.setUTCFullYear(now.getUTCFullYear() - years);
  // A leap day in the current year has no counterpart in a non-leap year.
  if (earlier.getUTCMonth() !== now.getUTCMonth()) {
    earlier.setUTCHours(0, 0, 0, -1);
  }
  // Only fold Feb 29 origins onto Feb 28 when the current year lacks Feb 29.
  const currentYearHasLeapDay =
    new Date(Date.UTC(now.getUTCFullYear(), 1, 29)).getUTCMonth() === 1;
  const extra = new Date(earlier.getTime() + DAY_MS);
  const leap =
    !currentYearHasLeapDay &&
    extra.getUTCMonth() === 1 &&
    extra.getUTCDate() === 29;
  return {
    cutoff: earlier.toISOString(),
    leapStart: leap ? extra.toISOString().slice(0, 10) + "T00:00:00.000Z" : null,
    leapEnd: leap ? extra.toISOString() : null,
  };
}

export function retentionCutoffs(
  now: Date,
  policy: RetentionPolicyConfig = DEFAULT_RETENTION_POLICY,
) {
  if (!Number.isFinite(now.getTime())) {
    throw new RangeError(`Invalid retention timestamp: ${String(now)}`);
  }
  const at = now.toISOString();
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();
  const archive = calendarYearsAgoCutoffs(now, policy.archiveYears);
  const audit = calendarYearsAgoCutoffs(now, policy.auditYears);
  return {
    at,
    month: ago(policy.trashDays),
    overdueMonth: ago(policy.inboxReadDays + 1),
    unread: ago(policy.inboxUnreadDays),
    overdueUnread: ago(policy.inboxUnreadDays + 1),
    trash: ago(policy.trashDays),
    overdueTrash: ago(policy.trashDays + 1),
    inboxRead: ago(policy.inboxReadDays),
    overdueInboxRead: ago(policy.inboxReadDays + 1),
    inboxUnread: ago(policy.inboxUnreadDays),
    recent: ago(policy.recentItemsDays),
    overdueRecent: ago(policy.recentItemsDays + 1),
    businessSnapshots: ago(policy.businessSnapshotsDays),
    expiredAuth: ago(policy.expiredAuthDays),
    aiStuckLease: new Date(now.getTime() - 3_600_000).toISOString(),
    disabledUserReview: ago(policy.disabledUserReviewDays),
    replayResponse: ago(FIXED_REPLAY_RETENTION_DAYS),
    warn: ago(1),
    escalate: ago(7),
    fiveYears: archive.cutoff,
    leapStart: archive.leapStart,
    leapEnd: archive.leapEnd,
    archiveCutoff: archive.cutoff,
    archiveLeapStart: archive.leapStart,
    archiveLeapEnd: archive.leapEnd,
    auditCutoff: audit.cutoff,
    auditLeapStart: audit.leapStart,
    auditLeapEnd: audit.leapEnd,
  };
}

export type RetentionCutoffs = ReturnType<typeof retentionCutoffs>;
export type RetentionPreview = Record<
  "projects" | "tasks" | "notes" | "portfolios" | "trashTasks" | "trashNotes" |
  "inbox" | "recent" | "cursors" | "responses" | "disabledUsers" |
  "unknownDay" | "unknownWeek" | "overdueTransient" | "stuckAiExecutions", number>;

export interface RetentionProgress {
  lastSuccess: string;
  lastPreview: string;
  counts: RetentionPreview;
  transientIntroducedAt?: string | null;
}

export interface AuditArchivePurgeResult {
  retentionAuditArchivePurged: number;
  workerAuditPurged: number;
}

export interface TransientPurgeResult {
  inboxItemsPurged: number;
  userRecentItemsPurged: number;
}

export interface ExpiredAuthPurgeResult {
  authSessionsPurged: number;
  authVerificationsPurged: number;
  oauthAccessTokensPurged: number;
  oauthRefreshTokensPurged: number;
  oauthClientAssertionsPurged: number;
  passwordResetTokensPurged: number;
  bootstrapTokensPurged: number;
  workspaceInvitationsPurged: number;
  businessAppTokensPurged: number;
  workerTokensPurged: number;
}

export function emptyExpiredAuthPurgeResult(): ExpiredAuthPurgeResult {
  return {
    authSessionsPurged: 0,
    authVerificationsPurged: 0,
    oauthAccessTokensPurged: 0,
    oauthRefreshTokensPurged: 0,
    oauthClientAssertionsPurged: 0,
    passwordResetTokensPurged: 0,
    bootstrapTokensPurged: 0,
    workspaceInvitationsPurged: 0,
    businessAppTokensPurged: 0,
    workerTokensPurged: 0,
  };
}

export interface RetentionRepository {
  collectReplayReceipts(): Promise<void>;
  progress(): Promise<RetentionProgress | null>;
  checkpoint(c: RetentionCutoffs): Promise<void>;
  /** Collects grace-gated transient UI rows (`inbox_items`, `user_recent_items`). */
  collectTransient(c: RetentionCutoffs, introducedAt: string): Promise<TransientPurgeResult | void>;
  /** Collects expired ephemeral `timeline_cursors` immediately. */
  collectExpiredCursors?(c: RetentionCutoffs): Promise<number>;
  /** Collects local audit archive rows (`retention_audit_archive`, `worker_audit`) past `auditYears`. */
  collectAuditArchive?(c: RetentionCutoffs): Promise<AuditArchivePurgeResult>;
  /** Collects expired auth tokens, sessions, and invitations past `beforeIso`. */
  collectExpiredAuth?(
    beforeIso: string,
    limit?: number,
    nowIso?: string,
  ): Promise<ExpiredAuthPurgeResult>;
  preview(cutoffs: RetentionCutoffs): Promise<RetentionPreview>;
  replayBacklog?(): Promise<ReplayBacklogSnapshot>;
  attachmentGcBacklog?(
    cutoffs: AttachmentGcBacklogCutoffs,
  ): Promise<AttachmentGcBacklogSnapshot>;
}
