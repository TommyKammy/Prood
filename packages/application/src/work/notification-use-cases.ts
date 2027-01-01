import { isTimestamp, nextTimestamp } from "./display-version.js";
import {
  CONTRACT_VERSION,
  type EmailNotificationDeliveryDto,
  type EmailNotificationDeliveryListResponse,
  type NotificationPreferencesDto,
  type NotificationPreferencesResponse,
  type RecordEmailBounceRequest,
  type UpdateNotificationPreferencesRequest,
} from "@prood/contracts";
import {
  buildEmailDedupeKey,
  canReadProject,
  computeNextDigestAt,
  DEFAULT_EMAIL_CONTENT_POLICY,
  DEFAULT_EMAIL_DELIVERY_MODE,
  DEFAULT_EMAIL_DIGEST_HOUR,
  DEFAULT_EMAIL_NOTIFICATION_KINDS,
  DEFAULT_IN_APP_NOTIFICATION_KINDS,
  DEFAULT_MAX_SOFT_BOUNCES,
  DEFAULT_WORKSPACE_TIMEZONE,
  EMAIL_NOTIFICATION_KINDS,
  INBOX_ITEM_KINDS,
  formatIssueKey,
  getZonedDateTimeParts,
  isValidDigestHour,
  isValidEmailContentPolicy,
  isValidEmailDeliveryMode,
  isValidEntityId,
  renderDigestEmail,
  renderNotificationEmail,
  type AuditActorContext,
  type DigestEmailItem,
  type EmailContentPolicy,
  type EmailNotificationKind,
  type EmailSuppressionReason,
  type ProjectId,
  type TaskApprovalId,
  type TaskCommentId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { IdGenerator } from "../id.js";
import type { Clock } from "../index.js";
import type {
  EmailNotificationRecord,
  TransactionRepositories,
  UserNotificationPreferencesRecord,
} from "../persistence.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

export interface OutboundEmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface EmailSendResult {
  readonly messageId: string;
}

export interface EmailTransportPort {
  sendMail(message: OutboundEmailMessage): Promise<EmailSendResult>;
  verify?(): Promise<boolean>;
  close?(): Promise<void>;
}

export interface ProcessEmailNotificationsInput {
  readonly workerId: string;
  readonly transport: EmailTransportPort;
  readonly appBaseUrl?: string | null;
  readonly batchSize?: number;
  readonly leaseMs?: number;
  readonly maxAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly maxRetryDelayMs?: number;
}

export interface ProcessEmailNotificationsResult {
  readonly claimed: number;
  readonly sent: number;
  readonly suppressed: number;
  readonly failed: number;
  readonly bounced: number;
}

const AUTH_SUPPRESSION_REASONS = new Set<EmailSuppressionReason>([
  "unauthorized",
  "project_hidden",
  "user_disabled",
  "member_removed",
  "missing_recipient",
]);

function defaultPreferences(
  workspaceId: WorkspaceId,
  userId: UserId,
  updatedAt: string | null,
): NotificationPreferencesDto {
  return {
    workspaceId,
    userId,
    deliveryMode: DEFAULT_EMAIL_DELIVERY_MODE,
    digestHour: DEFAULT_EMAIL_DIGEST_HOUR,
    contentPolicy: DEFAULT_EMAIL_CONTENT_POLICY,
    enabledKinds: { ...DEFAULT_EMAIL_NOTIFICATION_KINDS },
    inAppKinds: { ...DEFAULT_IN_APP_NOTIFICATION_KINDS },
    bouncedAt: null,
    bounceReason: null,
    bounceCount: 0,
    deliveryStopped: false,
    updatedAt,
  };
}

function toPreferencesDto(
  record: UserNotificationPreferencesRecord,
): NotificationPreferencesDto {
  return {
    workspaceId: record.workspaceId,
    userId: record.userId,
    deliveryMode: record.deliveryMode,
    digestHour: record.digestHour,
    contentPolicy: record.contentPolicy,
    enabledKinds: { ...record.enabledKinds },
    inAppKinds: { ...record.inAppKinds },
    bouncedAt: record.bouncedAt,
    bounceReason: record.bounceReason,
    bounceCount: record.bounceCount,
    deliveryStopped: record.deliveryStopped,
    updatedAt: record.updatedAt,
  };
}

function toDeliveryDto(
  record: EmailNotificationRecord,
  options?: { readonly redactError?: boolean },
): EmailNotificationDeliveryDto {
  const safeLastError =
    record.lastError === null
      ? null
      : options?.redactError
        ? record.deliveryStatus === "bounced"
          ? "DELIVERY_BOUNCED"
          : "DELIVERY_FAILED"
        : record.lastError;
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    recipientUserId: record.recipientUserId,
    kind: record.kind,
    sourceEventId: record.sourceEventId,
    dedupeKey: record.dedupeKey,
    taskId: record.taskId,
    deliveryStatus: record.deliveryStatus,
    suppressionReason: record.suppressionReason,
    attempts: record.attempts,
    sentAt: record.sentAt,
    messageId: record.messageId,
    lastError: safeLastError,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

const SMTP_AUTH_FAILURE_CODES = new Set([530, 534, 535]);
const SMTP_RECIPIENT_BOUNCE_CODES = new Set([551, 553]);
const SMTP_RECIPIENT_BOUNCE_MESSAGE_PATTERN =
  /\b5\.1\.[1236]\b|user unknown|no such user|mailbox (?:unavailable|not found|does not exist)|recipient.*(?:rejected|unknown|invalid|not found)|does not exist/i;

function classifySendError(error: unknown): {
  permanent: boolean;
  recipientBounce: boolean;
  message: string;
} {
  const message =
    error instanceof Error
      ? error.message
      : error &&
          typeof error === "object" &&
          typeof (error as { message?: unknown }).message === "string"
        ? (error as { message: string }).message
        : String(error ?? "Unknown error");
  if (error && typeof error === "object") {
    const rec = error as {
      permanent?: unknown;
      recipientBounce?: unknown;
      responseCode?: unknown;
      code?: unknown;
      command?: unknown;
      rejected?: unknown;
      rejectedErrors?: unknown;
    };
    const isAuthFailure =
      rec.code === "EAUTH" ||
      rec.command === "AUTH" ||
      (typeof rec.responseCode === "number" &&
        SMTP_AUTH_FAILURE_CODES.has(rec.responseCode));
    if (isAuthFailure) {
      return { permanent: false, recipientBounce: false, message };
    }
    if (typeof rec.recipientBounce === "boolean") {
      return {
        permanent: rec.permanent === true || rec.recipientBounce === true,
        recipientBounce: rec.recipientBounce,
        message,
      };
    }
    if (Array.isArray(rec.rejectedErrors) && rec.rejectedErrors.length > 0) {
      const first = rec.rejectedErrors[0] as { responseCode?: unknown };
      if (typeof first?.responseCode === "number") {
        const is5xx = first.responseCode >= 500 && first.responseCode < 600;
        return { permanent: is5xx, recipientBounce: is5xx, message };
      }
    }
    if (
      typeof rec.responseCode === "number" &&
      rec.responseCode >= 500 &&
      rec.responseCode < 600
    ) {
      const hasRejectedRecipients =
        Array.isArray(rec.rejected) && rec.rejected.length > 0;
      const isRecipientBounce =
        hasRejectedRecipients ||
        SMTP_RECIPIENT_BOUNCE_CODES.has(rec.responseCode) ||
        (rec.responseCode === 550 &&
          SMTP_RECIPIENT_BOUNCE_MESSAGE_PATTERN.test(message));
      return { permanent: true, recipientBounce: isRecipientBounce, message };
    }
    if (rec.permanent === true) {
      return { permanent: true, recipientBounce: false, message };
    }
  }
  return { permanent: false, recipientBounce: false, message };
}

function parsePayloadObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Atomically enqueues a deduplicated email notification inside an ongoing DB
 * transaction. Never performs network I/O and never embeds raw descriptions or
 * secrets in the stored queue payload.
 */
export async function enqueueEmailNotificationInTx(
  repos: TransactionRepositories,
  deps: { idGenerator: IdGenerator; clock: Clock },
  input: {
    workspaceId: WorkspaceId;
    projectId: ProjectId | null;
    recipientUserId: UserId;
    kind: EmailNotificationKind;
    sourceEventId: string;
    taskId?: TaskPublicId | null;
    taskVersion?: number | null;
    commentId?: string | null;
    approvalId?: string | null;
    slotKey?: string | null;
    triggerKind?: string | null;
    dueOn?: string | null;
    approvalDecision?: string | null;
    dedupeKeyOverride?: string | null;
  },
): Promise<EmailNotificationRecord | null> {
  if (!repos.notifications) {
    return null;
  }
  const now = deps.clock.now();
  const nowIso = now.toISOString();
  const prefs = await repos.notifications.findPreferences(
    input.workspaceId,
    input.recipientUserId,
  );
  const deliveryMode = prefs?.deliveryMode ?? DEFAULT_EMAIL_DELIVERY_MODE;
  const enabledKinds = prefs?.enabledKinds ?? DEFAULT_EMAIL_NOTIFICATION_KINDS;
  if (
    prefs?.deliveryStopped ||
    deliveryMode === "off" ||
    !enabledKinds[input.kind]
  ) {
    return null;
  }

  let deliveryStatus: "pending" | "digest_pending" = "pending";
  let nextAttemptAt = nowIso;
  if (deliveryMode === "digest") {
    const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
      input.workspaceId,
    );
    const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
    deliveryStatus = "digest_pending";
    nextAttemptAt = computeNextDigestAt(
      now,
      prefs?.digestHour ?? DEFAULT_EMAIL_DIGEST_HOUR,
      timeZone,
    ).toISOString();
  }

  const dedupeKey =
    input.dedupeKeyOverride ??
    buildEmailDedupeKey({
      kind: input.kind,
      recipientUserId: input.recipientUserId,
      sourceEventId: input.sourceEventId,
      taskId: input.taskId ?? null,
      taskVersion: input.taskVersion ?? null,
      commentId: input.commentId ?? null,
      approvalId: input.approvalId ?? null,
      slotKey: input.slotKey ?? null,
    });

  const payload: Record<string, unknown> = {
    ...(input.taskId ? { taskRef: input.taskId } : {}),
    ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
    ...(input.dueOn ? { dueOn: input.dueOn } : {}),
    ...(input.approvalDecision
      ? { approvalDecision: input.approvalDecision }
      : {}),
    ...(input.slotKey ? { slotKey: input.slotKey } : {}),
  };

  return repos.notifications.enqueueIfAbsent({
    id: deps.idGenerator.next("eml"),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    recipientUserId: input.recipientUserId,
    kind: input.kind,
    sourceEventId: input.sourceEventId,
    dedupeKey,
    taskId: input.taskId ?? null,
    commentId: input.commentId ?? null,
    approvalId: input.approvalId ?? null,
    payloadJson: JSON.stringify(payload),
    deliveryStatus,
    nextAttemptAt,
    createdAt: nowIso,
  });
}

export function createNotificationUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, appendOutbox, evaluateProjectAuthz } = runtime;

  const systemActor: AuditActorContext = {
    userId: null,
    actorType: "system",
    channel: "system",
  };

  async function evaluatePreSendAuthInTx(
    repos: TransactionRepositories,
    item: EmailNotificationRecord,
  ): Promise<
    | {
        ok: true;
        toEmail: string;
        workspaceName: string;
        timeZone: string;
        preferences: NotificationPreferencesDto;
        taskTitle: string | null;
        issueKey: string | null;
      }
    | { ok: false; reason: EmailSuppressionReason }
  > {
    const user = await repos.users.findById(item.recipientUserId);
    if (!user || !user.email || !user.email.includes("@")) {
      return { ok: false, reason: "missing_recipient" };
    }
    if (user.disabledAt !== null) {
      return { ok: false, reason: "user_disabled" };
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      item.workspaceId,
      item.recipientUserId,
    );
    if (!membership) {
      return { ok: false, reason: "member_removed" };
    }

    let taskTitle: string | null = null;
    let issueKey: string | null = null;
    const payloadObj = parsePayloadObject(item.payloadJson);

    if (item.taskId === null && typeof payloadObj.taskRef === "string") {
      return { ok: false, reason: "task_deleted" };
    }

    if (item.taskId) {
      const task = await repos.tasks.findById(item.taskId, true);
      if (!task || task.deletedAt !== null || task.workspaceId !== item.workspaceId) {
        return { ok: false, reason: "task_deleted" };
      }
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (!resolved || resolved.project.workspaceId !== item.workspaceId) {
        return { ok: false, reason: "project_hidden" };
      }
      const role = await resolveActorProjectRole(
        repos,
        item.recipientUserId,
        resolved.project,
      );
      const taskReadAuthz = await evaluateProjectAuthz(
        repos,
        {
          userId: item.recipientUserId,
          actorType: "user",
          channel: "system",
        },
        resolved.project,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "worker",
        },
      );
      if (!taskReadAuthz.allowed) {
        return { ok: false, reason: "project_hidden" };
      }
      // Verify due_reminder freshness (suppress if task completed or dueOn moved)
      if (item.kind === "due_reminder") {
        if (task.completedAt !== null) {
          return { ok: false, reason: "task_deleted" };
        }
        if (
          typeof payloadObj.dueOn === "string" &&
          task.dueOn !== payloadObj.dueOn
        ) {
          return { ok: false, reason: "task_deleted" };
        }
      }
      taskTitle = task.title;
      const keyRow = await repos.issueKeys.findByTaskId(task.id);
      if (keyRow) {
        issueKey = formatIssueKey(keyRow.currentPrefix, keyRow.issueNumber);
      }
    } else if (item.projectId) {
      const project = await repos.projects.findById(item.projectId);
      if (!project || project.workspaceId !== item.workspaceId) {
        return { ok: false, reason: "project_hidden" };
      }
      const role = await resolveActorProjectRole(
        repos,
        item.recipientUserId,
        project,
      );
      const projectReadAuthz = await evaluateProjectAuthz(
        repos,
        {
          userId: item.recipientUserId,
          actorType: "user",
          channel: "system",
        },
        project,
        {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "worker",
        },
      );
      if (!projectReadAuthz.allowed) {
        return { ok: false, reason: "project_hidden" };
      }
    }

    // Verify comment/approval freshness before sending delayed or digest emails
    if (
      (item.kind === "comment" || item.kind === "mention") &&
      item.commentId &&
      isValidEntityId("cmt", item.commentId)
    ) {
      const comment = await repos.taskComments.findById(
        item.commentId as TaskCommentId,
      );
      if (!comment || comment.deletedAt !== null) {
        return { ok: false, reason: "task_deleted" };
      }
    }
    if (
      item.kind === "approval_requested" &&
      item.approvalId &&
      isValidEntityId("apr", item.approvalId)
    ) {
      const approval = await repos.taskApprovals.findById(
        item.approvalId as TaskApprovalId,
      );
      if (!approval || approval.status !== "pending") {
        return { ok: false, reason: "task_deleted" };
      }
    }

    const nowIso = deps.clock.now().toISOString();
    const prefRecord = await repos.notifications.findPreferences(
      item.workspaceId,
      item.recipientUserId,
    );
    const prefs = prefRecord
      ? toPreferencesDto(prefRecord)
      : defaultPreferences(item.workspaceId, item.recipientUserId, nowIso);

    if (prefs.deliveryStopped) {
      return {
        ok: false,
        reason: prefs.bouncedAt ? "bounced" : "stopped",
      };
    }
    if (prefs.deliveryMode === "off" || !prefs.enabledKinds[item.kind]) {
      return { ok: false, reason: "preference_off" };
    }

    const [workspace, wsSettings] = await Promise.all([
      repos.workspaces.findById(item.workspaceId),
      repos.workspaceSettings.findByWorkspaceId(item.workspaceId),
    ]);

    return {
      ok: true,
      toEmail: user.email,
      workspaceName: workspace?.name ?? "Prood",
      timeZone: wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
      preferences: prefs,
      taskTitle,
      issueKey,
    };
  }

  return {
    async getNotificationPreferences(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<NotificationPreferencesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const userId = actor.userId;
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          userId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = await repos.notifications.findPreferences(
          workspaceId,
          userId,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: existing
              ? toPreferencesDto(existing)
              : defaultPreferences(workspaceId, userId, null),
          },
        };
      });
    },

    async updateNotificationPreferences(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: UpdateNotificationPreferencesRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<NotificationPreferencesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const allowedKeys = new Set([
        "expectedUpdatedAt",
        "deliveryMode",
        "digestHour",
        "contentPolicy",
        "enabledKinds",
        "inAppKinds",
        "deliveryStopped",
      ]);
      if (Object.keys(input).some((k) => !allowedKeys.has(k))) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.deliveryMode !== undefined &&
        !isValidEmailDeliveryMode(input.deliveryMode)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.digestHour !== undefined &&
        !isValidDigestHour(input.digestHour)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.contentPolicy !== undefined &&
        !isValidEmailContentPolicy(input.contentPolicy)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.deliveryStopped !== undefined &&
        typeof input.deliveryStopped !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.enabledKinds !== undefined) {
        if (!isPlainObject(input.enabledKinds)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const validKindSet = new Set<string>(EMAIL_NOTIFICATION_KINDS);
        for (const [k, v] of Object.entries(input.enabledKinds)) {
          if (!validKindSet.has(k) || typeof v !== "boolean") {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
      }
      if (input.inAppKinds !== undefined) {
        if (!isPlainObject(input.inAppKinds)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const validInAppKindSet = new Set<string>(INBOX_ITEM_KINDS);
        for (const [k, v] of Object.entries(input.inAppKinds)) {
          if (!validInAppKindSet.has(k) || typeof v !== "boolean") {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
      }

      const userId = actor.userId;
      return trackedUow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          userId, true,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = repos.notifications.findPreferencesForUpdate
          ? await repos.notifications.findPreferencesForUpdate(
              workspaceId,
              userId,
            )
          : await repos.notifications.findPreferences(workspaceId, userId);
        const expected = existing ? input.expectedUpdatedAt : input.expectedUpdatedAt ?? null;
        if (expected !== null && !isTimestamp(expected)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (expected !== (existing?.updatedAt ?? null)) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const nowIso = deps.clock.now().toISOString();
        const base = existing
          ? toPreferencesDto(existing)
          : defaultPreferences(workspaceId, userId, nowIso);

        const mergedKinds = {
          ...base.enabledKinds,
          ...(input.enabledKinds ?? {}),
        };
        const mergedInAppKinds = {
          ...base.inAppKinds,
          ...(input.inAppKinds ?? {}),
        };
        const nextDeliveryStopped =
          input.deliveryStopped !== undefined
            ? input.deliveryStopped
            : base.deliveryStopped;
        if (
          input.deliveryStopped === false &&
          base.deliveryStopped &&
          base.bouncedAt !== null &&
          membership.role !== "admin"
        ) {
          return fail(
            403,
            "FORBIDDEN",
            "error.notification.bounceResetAdminOnly",
          );
        }
        const clearingBounce =
          input.deliveryStopped === false &&
          base.deliveryStopped &&
          (base.bouncedAt === null || membership.role === "admin");

        const saved = await repos.notifications.upsertPreferences({
          workspaceId,
          userId,
          deliveryMode: input.deliveryMode ?? base.deliveryMode,
          digestHour: input.digestHour ?? base.digestHour,
          contentPolicy: input.contentPolicy ?? base.contentPolicy,
          enabledKinds: mergedKinds,
          inAppKinds: mergedInAppKinds,
          ...(clearingBounce
            ? { bouncedAt: null, bounceReason: null, bounceCount: 0 }
            : {}),
          deliveryStopped: nextDeliveryStopped,
          updatedAt: nextTimestamp(nowIso, existing?.updatedAt),
        });

        // Reconcile unleased/expired-lease queued notifications regardless of
        // intermediate transitions (e.g. digest -> off -> immediate/digest).
        if (saved.deliveryMode === "digest") {
          const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
            workspaceId,
          );
          const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
          const nextDigestIso = computeNextDigestAt(
            deps.clock.now(),
            saved.digestHour,
            timeZone,
          ).toISOString();
          await repos.notifications.reschedulePendingForUser({
            workspaceId,
            userId,
            fromStatus: "pending",
            toStatus: "digest_pending",
            nextAttemptAt: nextDigestIso,
            updatedAt: nowIso,
          });
          if (
            saved.digestHour !== base.digestHour ||
            base.deliveryMode !== "digest"
          ) {
            await repos.notifications.reschedulePendingForUser({
              workspaceId,
              userId,
              fromStatus: "digest_pending",
              toStatus: "digest_pending",
              nextAttemptAt: nextDigestIso,
              updatedAt: nowIso,
            });
          }
        } else if (saved.deliveryMode === "immediate") {
          await repos.notifications.reschedulePendingForUser({
            workspaceId,
            userId,
            fromStatus: "digest_pending",
            toStatus: "pending",
            nextAttemptAt: nowIso,
            updatedAt: nowIso,
          });
        }

        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "notification.preferences.updated",
          action: "notification.preferences.update",
          outcome: "succeeded",
          actor,
          targetType: "notification_preferences",
          targetId: userId,
          reasonCode: null,
          payload: {
            userId,
            deliveryMode: saved.deliveryMode,
            digestHour: saved.digestHour,
            contentPolicy: saved.contentPolicy,
            deliveryStopped: saved.deliveryStopped,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: toPreferencesDto(saved),
          },
        };
      });
    },

    async listMyEmailDeliveries(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      limit = 50,
    ): Promise<WorkUseCaseResult<EmailNotificationDeliveryListResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const userId = actor.userId;
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          userId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const requestedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
        const rows = await repos.notifications.listByRecipient(
          workspaceId,
          userId,
          Math.min(200, requestedLimit * 2),
        );
        const projectReadableCache = new Map<ProjectId, boolean>();
        const isProjectReadable = async (pid: ProjectId): Promise<boolean> => {
          const cached = projectReadableCache.get(pid);
          if (cached !== undefined) return cached;
          const project = await repos.projects.findById(pid);
          if (!project || project.workspaceId !== workspaceId) {
            projectReadableCache.set(pid, false);
            return false;
          }
          const role = await resolveActorProjectRole(repos, userId, project);
          const readable = canReadProject(role);
          projectReadableCache.set(pid, readable);
          return readable;
        };

        const redactError = membership.role !== "admin";
        const visible: EmailNotificationDeliveryDto[] = [];
        for (const row of rows) {
          if (row.suppressionReason === "project_hidden") {
            continue;
          }
          if (row.projectId !== null) {
            if (!(await isProjectReadable(row.projectId))) {
              continue;
            }
          }
          if (row.taskId !== null) {
            const task = await repos.tasks.findById(row.taskId);
            if (task && task.deletedAt === null) {
              const effProject = await resolveTaskEffectiveProject(repos, task);
              if (
                !effProject ||
                effProject.project.workspaceId !== workspaceId ||
                !(await isProjectReadable(effProject.project.id))
              ) {
                continue;
              }
            }
          }
          visible.push(toDeliveryDto(row, { redactError }));
          if (visible.length >= requestedLimit) {
            break;
          }
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deliveries: visible,
          },
        };
      });
    },

    async recordEmailBounce(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: RecordEmailBounceRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<NotificationPreferencesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.userId !== "string" ||
        !isValidEntityId("usr", input.userId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const MAX_BOUNCE_REASON_LENGTH = 500;
      const isReset = input.reset === true;
      const reason =
        typeof input.reason === "string" ? input.reason.trim() : "";
      if (!isReset && (reason.length === 0 || reason.length > MAX_BOUNCE_REASON_LENGTH)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const targetUserId = input.userId as UserId;
      const actorUserId = actor.userId;

      return trackedUow.run(async (repos) => {
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUserId,
        );
        if (!actorMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (actorMembership.role !== "admin") {
          await appendOutbox(repos, {
            workspaceId: workspaceId, projectId: null, actor,
            eventType: "notification.bounce.record.denied", action: "notification.bounce.record", outcome: "denied",
            targetType: "workspace", targetId: workspaceId,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const targetMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          targetUserId,
        );
        if (!targetMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowIso = deps.clock.now().toISOString();
        const saved = isReset
          ? await repos.notifications.resetBounce({
              workspaceId,
              userId: targetUserId,
              updatedAt: nowIso,
            })
          : await repos.notifications.recordBounce({
              workspaceId,
              userId: targetUserId,
              reason,
              bouncedAt: nowIso,
              permanent: input.permanent !== false,
              maxSoftBounces: DEFAULT_MAX_SOFT_BOUNCES,
            });

        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: isReset
            ? "notification.email.bounce.reset"
            : "notification.email.bounced",
          action: isReset
            ? "notification.email.bounce_reset"
            : "notification.email.bounce",
          outcome: isReset ? "succeeded" : "denied",
          actor,
          targetType: "notification_preferences",
          targetId: targetUserId,
          reasonCode: isReset ? null : input.permanent !== false ? "HARD_BOUNCE" : "SOFT_BOUNCE",
          payload: {
            userId: targetUserId,
            bounceCount: saved.bounceCount,
            deliveryStopped: saved.deliveryStopped,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: toPreferencesDto(saved),
          },
        };
      });
    },

    /**
     * Claims due immediate and digest email notifications, re-verifies recipient
     * visibility and preferences immediately before sending, performs SMTP I/O
     * strictly outside any DB transaction, and records final sent/suppressed/
     * bounced/retry state atomically.
     */
    async processEmailNotificationsOnce(
      input: ProcessEmailNotificationsInput,
    ): Promise<ProcessEmailNotificationsResult> {
      const batchSize = Math.max(1, Math.min(100, input.batchSize ?? 20));
      const leaseMs = input.leaseMs ?? 30_000;
      const maxAttempts = input.maxAttempts ?? 10;
      const retryBaseDelayMs = input.retryBaseDelayMs ?? 1_000;
      const maxRetryDelayMs = input.maxRetryDelayMs ?? 300_000;

      const result = {
        claimed: 0,
        sent: 0,
        suppressed: 0,
        failed: 0,
        bounced: 0,
      };

      const computeRetryAt = (attempts: number): string => {
        const exp = Math.max(0, Math.min(20, attempts - 1));
        const delayMs = Math.min(maxRetryDelayMs, retryBaseDelayMs * 2 ** exp);
        return new Date(deps.clock.now().getTime() + delayMs).toISOString();
      };

      // ── 1. Immediate notifications ──
      const immediateLeaseToken = deps.idGenerator.next("out");
      const claimNow = deps.clock.now();
      const claimNowIso = claimNow.toISOString();
      const leaseExpiresAt = new Date(
        claimNow.getTime() + leaseMs,
      ).toISOString();

      const immediateBatch = await trackedUow.run((repos) =>
        repos.notifications.claimNextImmediateBatch({
          workerId: input.workerId,
          leaseToken: immediateLeaseToken,
          nowIso: claimNowIso,
          leaseExpiresAt,
          limit: batchSize,
        }),
      );
      result.claimed += immediateBatch.length;

      for (const item of immediateBatch) {
        // TX 2: Revalidate/renew lease, re-authorize recipient, and render safely (never sends inside TX)
        const prepared = await trackedUow.run(async (repos) => {
          const preSendNow = deps.clock.now();
          const preSendNowIso = preSendNow.toISOString();
          const renewedIds = await repos.notifications.renewLease({
            ids: [item.id],
            leaseToken: immediateLeaseToken,
            leaseExpiresAt: new Date(
              preSendNow.getTime() + leaseMs,
            ).toISOString(),
            updatedAt: preSendNowIso,
          });
          if (renewedIds.length === 0) {
            return { status: "lease_lost" as const };
          }

          const auth = await evaluatePreSendAuthInTx(repos, item);
          if (!auth.ok) {
            const nowIso = deps.clock.now().toISOString();
            const marked = await repos.notifications.markSuppressed({
              ids: [item.id],
              leaseToken: immediateLeaseToken,
              reason: auth.reason,
              updatedAt: nowIso,
            });
            if (marked > 0) {
              await appendOutbox(repos, {
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                eventType: "notification.email.suppressed",
                action: "notification.email.suppress",
                outcome: AUTH_SUPPRESSION_REASONS.has(auth.reason)
                  ? "denied"
                  : "succeeded",
                actor: systemActor,
                targetType: "email_notification",
                targetId: item.id,
                reasonCode: auth.reason,
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                  reason: auth.reason,
                  taskId: item.taskId,
                  sourceEventId: item.sourceEventId,
                },
              });
            }
            return { status: "suppressed" as const, marked };
          }

          if (auth.preferences.deliveryMode === "digest") {
            const deferNow = deps.clock.now();
            const nextDigestIso = computeNextDigestAt(
              deferNow,
              auth.preferences.digestHour,
              auth.timeZone,
            ).toISOString();
            await repos.notifications.deferLeasedToDigest({
              ids: [item.id],
              leaseToken: immediateLeaseToken,
              nextAttemptAt: nextDigestIso,
              updatedAt: deferNow.toISOString(),
            });
            return { status: "deferred" as const };
          }

          const payloadObj = parsePayloadObject(item.payloadJson);
          const rendered = renderNotificationEmail({
            kind: item.kind,
            contentPolicy: auth.preferences.contentPolicy,
            workspaceName: auth.workspaceName,
            workspaceId: item.workspaceId,
            taskId: item.taskId,
            taskTitle: auth.taskTitle,
            issueKey: auth.issueKey,
            dueOn:
              typeof payloadObj.dueOn === "string" ? payloadObj.dueOn : null,
            triggerKind:
              typeof payloadObj.triggerKind === "string"
                ? payloadObj.triggerKind
                : null,
            approvalDecision:
              typeof payloadObj.approvalDecision === "string"
                ? payloadObj.approvalDecision
                : null,
            appBaseUrl: input.appBaseUrl ?? null,
            dedupeKey: item.dedupeKey,
          });
          return {
            status: "send" as const,
            toEmail: auth.toEmail,
            contentPolicy: auth.preferences.contentPolicy,
            rendered,
          };
        });

        if (prepared.status === "lease_lost" || prepared.status === "deferred") {
          continue;
        }
        if (prepared.status === "suppressed") {
          result.suppressed += prepared.marked;
          continue;
        }

        // OUTSIDE DB TRANSACTION: SMTP delivery
        try {
          const sendRes = await input.transport.sendMail({
            to: prepared.toEmail,
            subject: prepared.rendered.subject,
            text: prepared.rendered.text,
            html: prepared.rendered.html,
            headers: prepared.rendered.headers,
          });

          // TX 3: Confirm sent
          const confirmed = await trackedUow.run(async (repos) => {
            const sentIso = deps.clock.now().toISOString();
            const count = await repos.notifications.markSent({
              ids: [item.id],
              leaseToken: immediateLeaseToken,
              sentAt: sentIso,
              messageId: sendRes.messageId || null,
              updatedAt: sentIso,
            });
            if (count > 0) {
              await appendOutbox(repos, {
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                eventType: "notification.email.sent",
                action: "notification.email.send",
                outcome: "succeeded",
                actor: systemActor,
                targetType: "email_notification",
                targetId: item.id,
                reasonCode: null,
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                  dedupeKey: item.dedupeKey,
                  contentPolicy: prepared.contentPolicy,
                  messageId: sendRes.messageId,
                },
              });
            }
            return count;
          });
          result.sent += confirmed;
        } catch (error) {
          const classified = classifySendError(error);
          const terminal = classified.permanent || item.attempts >= maxAttempts;
          const isRecipientBounce = classified.recipientBounce;
          const updatedCount = await trackedUow.run(async (repos) => {
            const errIso = deps.clock.now().toISOString();
            const count = await repos.notifications.markRetryOrFailed({
              ids: [item.id],
              leaseToken: immediateLeaseToken,
              nextAttemptAt: terminal ? errIso : computeRetryAt(item.attempts),
              lastError: classified.message,
              terminal,
              bounced: isRecipientBounce,
              digestMode: false,
              updatedAt: errIso,
            });
            if (count === 0) {
              return 0;
            }
            if (isRecipientBounce) {
              await repos.notifications.recordBounce({
                workspaceId: item.workspaceId,
                userId: item.recipientUserId,
                reason: classified.message,
                bouncedAt: errIso,
                permanent: true,
                maxSoftBounces: DEFAULT_MAX_SOFT_BOUNCES,
              });
              await appendOutbox(repos, {
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                eventType: "notification.email.bounced",
                action: "notification.email.bounce",
                outcome: "denied",
                actor: systemActor,
                targetType: "email_notification",
                targetId: item.id,
                reasonCode: "HARD_BOUNCE",
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                },
              });
            } else if (terminal) {
              await appendOutbox(repos, {
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                eventType: "notification.email.failed",
                action: "notification.email.send",
                outcome: "denied",
                actor: systemActor,
                targetType: "email_notification",
                targetId: item.id,
                reasonCode: classified.permanent
                  ? "SMTP_PERMANENT_ERROR"
                  : "DELIVERY_EXHAUSTED",
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                  attempts: item.attempts,
                },
              });
            }
            return count;
          });
          if (updatedCount > 0) {
            if (isRecipientBounce) {
              result.bounced += updatedCount;
            } else {
              result.failed += updatedCount;
            }
          }
        }
      }

      // ── 2. Due Digest Group (one recipient group per tick) ──
      const digestLeaseToken = deps.idGenerator.next("out");
      const digestNow = deps.clock.now();
      const digestNowIso = digestNow.toISOString();
      const digestLeaseExpiresAt = new Date(
        digestNow.getTime() + leaseMs,
      ).toISOString();

      const digestGroup = await trackedUow.run((repos) =>
        repos.notifications.claimNextDueDigestGroup({
          workerId: input.workerId,
          leaseToken: digestLeaseToken,
          nowIso: digestNowIso,
          leaseExpiresAt: digestLeaseExpiresAt,
          limit: 50,
        }),
      );
      if (digestGroup.length === 0) {
        return result;
      }
      result.claimed += digestGroup.length;

      const digestPrepared = await trackedUow.run(async (repos) => {
        const preDigestNow = deps.clock.now();
        const renewedSet = new Set(
          await repos.notifications.renewLease({
            ids: digestGroup.map((r) => r.id),
            leaseToken: digestLeaseToken,
            leaseExpiresAt: new Date(
              preDigestNow.getTime() + leaseMs,
            ).toISOString(),
            updatedAt: preDigestNow.toISOString(),
          }),
        );
        const ownedDigestGroup = digestGroup.filter((item) =>
          renewedSet.has(item.id),
        );
        if (ownedDigestGroup.length === 0) {
          return { sendable: false as const, suppressedCount: 0 };
        }

        const authorizedIds: EmailNotificationRecord[] = [];
        const digestItems: DigestEmailItem[] = [];
        let toEmail = "";
        let workspaceName = "Prood";
        let timeZone: string = DEFAULT_WORKSPACE_TIMEZONE;
        let contentPolicy: EmailContentPolicy = DEFAULT_EMAIL_CONTENT_POLICY;
        let suppressedCount = 0;

        for (const item of ownedDigestGroup) {
          const auth = await evaluatePreSendAuthInTx(repos, item);
          if (!auth.ok) {
            const nowIso = deps.clock.now().toISOString();
            const marked = await repos.notifications.markSuppressed({
              ids: [item.id],
              leaseToken: digestLeaseToken,
              reason: auth.reason,
              updatedAt: nowIso,
            });
            if (marked > 0) {
              suppressedCount += marked;
              await appendOutbox(repos, {
                workspaceId: item.workspaceId,
                projectId: item.projectId,
                eventType: "notification.email.suppressed",
                action: "notification.email.suppress",
                outcome: AUTH_SUPPRESSION_REASONS.has(auth.reason)
                  ? "denied"
                  : "succeeded",
                actor: systemActor,
                targetType: "email_notification",
                targetId: item.id,
                reasonCode: auth.reason,
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                  reason: auth.reason,
                  taskId: item.taskId,
                  digest: true,
                },
              });
            }
            continue;
          }
          toEmail = auth.toEmail;
          workspaceName = auth.workspaceName;
          timeZone = auth.timeZone;
          contentPolicy = auth.preferences.contentPolicy;
          authorizedIds.push(item);
          const payloadObj = parsePayloadObject(item.payloadJson);
          digestItems.push({
            kind: item.kind,
            taskId: item.taskId,
            issueKey: auth.issueKey,
            taskTitle: auth.taskTitle,
            dueOn:
              typeof payloadObj.dueOn === "string" ? payloadObj.dueOn : null,
          });
        }

        if (authorizedIds.length === 0) {
          return { sendable: false as const, suppressedCount };
        }
        const first = authorizedIds[0]!;
        const dateIso = getZonedDateTimeParts(deps.clock.now(), timeZone).isoDate;
        const dedupeKey = `digest:${first.workspaceId}:${first.recipientUserId}:${dateIso}:${first.id}`;
        const rendered = renderDigestEmail({
          workspaceName,
          workspaceId: first.workspaceId,
          dateIso,
          contentPolicy,
          items: digestItems,
          appBaseUrl: input.appBaseUrl ?? null,
          dedupeKey,
        });
        return {
          sendable: true as const,
          suppressedCount,
          toEmail,
          contentPolicy,
          workspaceId: first.workspaceId,
          recipientUserId: first.recipientUserId,
          authorized: authorizedIds,
          dedupeKey,
          rendered,
        };
      });

      result.suppressed += digestPrepared.suppressedCount;
      if (!digestPrepared.sendable) {
        return result;
      }

      // OUTSIDE DB TRANSACTION: send combined digest email
      try {
        const sendRes = await input.transport.sendMail({
          to: digestPrepared.toEmail,
          subject: digestPrepared.rendered.subject,
          text: digestPrepared.rendered.text,
          html: digestPrepared.rendered.html,
          headers: digestPrepared.rendered.headers,
        });

        const ids = digestPrepared.authorized.map((r) => r.id);
        const confirmed = await trackedUow.run(async (repos) => {
          const sentIso = deps.clock.now().toISOString();
          const count = await repos.notifications.markSent({
            ids,
            leaseToken: digestLeaseToken,
            sentAt: sentIso,
            messageId: sendRes.messageId || null,
            updatedAt: sentIso,
          });
          if (count > 0) {
            await appendOutbox(repos, {
              workspaceId: digestPrepared.workspaceId,
              projectId: null,
              eventType: "notification.email.sent",
              action: "notification.email.send",
              outcome: "succeeded",
              actor: systemActor,
              targetType: "email_notification",
              targetId: ids[0]!,
              reasonCode: null,
              payload: {
                digest: true,
                itemCount: count,
                recipientUserId: digestPrepared.recipientUserId,
                dedupeKey: digestPrepared.dedupeKey,
                contentPolicy: digestPrepared.contentPolicy,
                messageId: sendRes.messageId,
              },
            });
          }
          return count;
        });
        result.sent += confirmed;
      } catch (error) {
        const classified = classifySendError(error);
        const isRecipientBounce = classified.recipientBounce;
        const authorized = digestPrepared.authorized;
        const updatedDigestCount = await trackedUow.run(async (repos) => {
          const errIso = deps.clock.now().toISOString();
          if (classified.permanent) {
            const ids = authorized.map((r) => r.id);
            const count = await repos.notifications.markRetryOrFailed({
              ids,
              leaseToken: digestLeaseToken,
              nextAttemptAt: errIso,
              lastError: classified.message,
              terminal: true,
              bounced: isRecipientBounce,
              digestMode: true,
              updatedAt: errIso,
            });
            if (count === 0) {
              return 0;
            }
            if (isRecipientBounce) {
              await repos.notifications.recordBounce({
                workspaceId: digestPrepared.workspaceId,
                userId: digestPrepared.recipientUserId,
                reason: classified.message,
                bouncedAt: errIso,
                permanent: true,
                maxSoftBounces: DEFAULT_MAX_SOFT_BOUNCES,
              });
              await appendOutbox(repos, {
                workspaceId: digestPrepared.workspaceId,
                projectId: null,
                eventType: "notification.email.bounced",
                action: "notification.email.bounce",
                outcome: "denied",
                actor: systemActor,
                targetType: "email_notification",
                targetId: ids[0]!,
                reasonCode: "HARD_BOUNCE",
                payload: {
                  digest: true,
                  recipientUserId: digestPrepared.recipientUserId,
                  itemCount: count,
                },
              });
            } else {
              await appendOutbox(repos, {
                workspaceId: digestPrepared.workspaceId,
                projectId: null,
                eventType: "notification.email.failed",
                action: "notification.email.send",
                outcome: "denied",
                actor: systemActor,
                targetType: "email_notification",
                targetId: ids[0]!,
                reasonCode: "SMTP_PERMANENT_ERROR",
                payload: {
                  digest: true,
                  recipientUserId: digestPrepared.recipientUserId,
                  itemCount: count,
                },
              });
            }
            return count;
          }

          // Transient failure: partition rows by each row's individual retry budget
          // so newly queued items are not prematurely failed by older exhausted rows.
          const exhausted = authorized.filter((r) => r.attempts >= maxAttempts);
          const retryable = authorized.filter((r) => r.attempts < maxAttempts);
          let totalUpdated = 0;

          if (exhausted.length > 0) {
            const exhaustedIds = exhausted.map((r) => r.id);
            const exhaustedCount = await repos.notifications.markRetryOrFailed({
              ids: exhaustedIds,
              leaseToken: digestLeaseToken,
              nextAttemptAt: errIso,
              lastError: classified.message,
              terminal: true,
              bounced: false,
              digestMode: true,
              updatedAt: errIso,
            });
            totalUpdated += exhaustedCount;
            if (exhaustedCount > 0) {
              await appendOutbox(repos, {
                workspaceId: digestPrepared.workspaceId,
                projectId: null,
                eventType: "notification.email.failed",
                action: "notification.email.send",
                outcome: "denied",
                actor: systemActor,
                targetType: "email_notification",
                targetId: exhaustedIds[0]!,
                reasonCode: "DELIVERY_EXHAUSTED",
                payload: {
                  digest: true,
                  recipientUserId: digestPrepared.recipientUserId,
                  itemCount: exhaustedCount,
                },
              });
            }
          }

          const retryByAttempts = new Map<number, EmailNotificationRecord[]>();
          for (const row of retryable) {
            const bucket = retryByAttempts.get(row.attempts) ?? [];
            bucket.push(row);
            retryByAttempts.set(row.attempts, bucket);
          }
          for (const [attemptCount, rows] of retryByAttempts) {
            totalUpdated += await repos.notifications.markRetryOrFailed({
              ids: rows.map((r) => r.id),
              leaseToken: digestLeaseToken,
              nextAttemptAt: computeRetryAt(attemptCount),
              lastError: classified.message,
              terminal: false,
              bounced: false,
              digestMode: true,
              updatedAt: errIso,
            });
          }
          return totalUpdated;
        });
        if (updatedDigestCount > 0) {
          if (isRecipientBounce) {
            result.bounced += updatedDigestCount;
          } else {
            result.failed += updatedDigestCount;
          }
        }
      }

      return result;
    },
  };
}
