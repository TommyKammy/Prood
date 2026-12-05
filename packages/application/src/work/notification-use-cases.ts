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
  DEFAULT_MAX_SOFT_BOUNCES,
  DEFAULT_WORKSPACE_TIMEZONE,
  EMAIL_NOTIFICATION_KINDS,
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
  updatedAt: string,
): NotificationPreferencesDto {
  return {
    workspaceId,
    userId,
    deliveryMode: DEFAULT_EMAIL_DELIVERY_MODE,
    digestHour: DEFAULT_EMAIL_DIGEST_HOUR,
    contentPolicy: DEFAULT_EMAIL_CONTENT_POLICY,
    enabledKinds: { ...DEFAULT_EMAIL_NOTIFICATION_KINDS },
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
    bouncedAt: record.bouncedAt,
    bounceReason: record.bounceReason,
    bounceCount: record.bounceCount,
    deliveryStopped: record.deliveryStopped,
    updatedAt: record.updatedAt,
  };
}

function toDeliveryDto(
  record: EmailNotificationRecord,
): EmailNotificationDeliveryDto {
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
    lastError: record.lastError,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function classifySendError(error: unknown): {
  permanent: boolean;
  message: string;
} {
  const message =
    error instanceof Error ? error.message : String(error ?? "Unknown error");
  if (error && typeof error === "object") {
    const rec = error as {
      permanent?: unknown;
      responseCode?: unknown;
      code?: unknown;
    };
    if (rec.permanent === true) {
      return { permanent: true, message };
    }
    if (
      typeof rec.responseCode === "number" &&
      rec.responseCode >= 500 &&
      rec.responseCode < 600
    ) {
      return { permanent: true, message };
    }
  }
  return { permanent: false, message };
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

  const dedupeKey = buildEmailDedupeKey({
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
  const { deps, trackedUow, appendOutbox } = runtime;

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
      if (!canReadProject(role)) {
        return { ok: false, reason: "project_hidden" };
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
      if (!canReadProject(role)) {
        return { ok: false, reason: "project_hidden" };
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
      return trackedUow.run(async (repos) => {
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
        const nowIso = deps.clock.now().toISOString();
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: existing
              ? toPreferencesDto(existing)
              : defaultPreferences(workspaceId, userId, nowIso),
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
        "deliveryMode",
        "digestHour",
        "contentPolicy",
        "enabledKinds",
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

      const userId = actor.userId;
      return trackedUow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          userId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const nowIso = deps.clock.now().toISOString();
        const existing = await repos.notifications.findPreferences(
          workspaceId,
          userId,
        );
        const base = existing
          ? toPreferencesDto(existing)
          : defaultPreferences(workspaceId, userId, nowIso);

        const mergedKinds = {
          ...base.enabledKinds,
          ...(input.enabledKinds ?? {}),
        };
        const nextDeliveryStopped =
          input.deliveryStopped !== undefined
            ? input.deliveryStopped
            : base.deliveryStopped;
        const clearingBounce =
          input.deliveryStopped === false && base.deliveryStopped;

        const saved = await repos.notifications.upsertPreferences({
          workspaceId,
          userId,
          deliveryMode: input.deliveryMode ?? base.deliveryMode,
          digestHour: input.digestHour ?? base.digestHour,
          contentPolicy: input.contentPolicy ?? base.contentPolicy,
          enabledKinds: mergedKinds,
          ...(clearingBounce
            ? { bouncedAt: null, bounceReason: null, bounceCount: 0 }
            : {}),
          deliveryStopped: nextDeliveryStopped,
          updatedAt: nowIso,
        });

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
      return trackedUow.run(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          userId,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const rows = await repos.notifications.listByRecipient(
          workspaceId,
          userId,
          limit,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deliveries: rows.map(toDeliveryDto),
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
      const isReset = input.reset === true;
      const reason =
        typeof input.reason === "string" ? input.reason.trim() : "";
      if (!isReset && reason.length === 0) {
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
        // TX 2: Pre-send re-authorization & safe rendering (never sends inside TX)
        const prepared = await trackedUow.run(async (repos) => {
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
            return { suppressed: true as const, marked };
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
            suppressed: false as const,
            toEmail: auth.toEmail,
            contentPolicy: auth.preferences.contentPolicy,
            rendered,
          };
        });

        if (prepared.suppressed) {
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
          await trackedUow.run(async (repos) => {
            const errIso = deps.clock.now().toISOString();
            await repos.notifications.markRetryOrFailed({
              ids: [item.id],
              leaseToken: immediateLeaseToken,
              nextAttemptAt: terminal ? errIso : computeRetryAt(item.attempts),
              lastError: classified.message,
              terminal,
              bounced: classified.permanent,
              digestMode: false,
              updatedAt: errIso,
            });
            if (classified.permanent) {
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
                reasonCode: "DELIVERY_EXHAUSTED",
                payload: {
                  emailNotificationId: item.id,
                  recipientUserId: item.recipientUserId,
                  kind: item.kind,
                  attempts: item.attempts,
                },
              });
            }
          });
          if (classified.permanent) {
            result.bounced += 1;
          } else {
            result.failed += 1;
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
        const authorizedIds: EmailNotificationRecord[] = [];
        const digestItems: DigestEmailItem[] = [];
        let toEmail = "";
        let workspaceName = "Prood";
        let timeZone: string = DEFAULT_WORKSPACE_TIMEZONE;
        let contentPolicy: EmailContentPolicy = DEFAULT_EMAIL_CONTENT_POLICY;
        let suppressedCount = 0;

        for (const item of digestGroup) {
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
        const ids = digestPrepared.authorized.map((r) => r.id);
        const maxSeenAttempts = Math.max(
          ...digestPrepared.authorized.map((r) => r.attempts),
        );
        const terminal = classified.permanent || maxSeenAttempts >= maxAttempts;
        await trackedUow.run(async (repos) => {
          const errIso = deps.clock.now().toISOString();
          await repos.notifications.markRetryOrFailed({
            ids,
            leaseToken: digestLeaseToken,
            nextAttemptAt: terminal ? errIso : computeRetryAt(maxSeenAttempts),
            lastError: classified.message,
            terminal,
            bounced: classified.permanent,
            digestMode: true,
            updatedAt: errIso,
          });
          if (classified.permanent) {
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
                itemCount: ids.length,
              },
            });
          }
        });
        if (classified.permanent) {
          result.bounced += ids.length;
        } else {
          result.failed += ids.length;
        }
      }

      return result;
    },
  };
}
