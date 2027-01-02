import { dueAgeSeconds, type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, runQuery } from "./shared.js";
import { sql } from "kysely";
import type {
  AiExecutionLogRecord,
  AiExecutionStats,
  AiProposalRecord,
  AiRepository,
  AiTargetType,
  AiUsageTotals,
  CreateAiExecutionLogInput,
  CreateAiProposalInput,
  EmailNotificationRecord,
  EmailNotificationStats,
  EnqueueEmailNotificationInput,
  FinalizeAiExecutionLogInput,
  NotificationRepository,
  UpsertNotificationPreferencesInput,
  UpsertWorkspaceAiSettingsInput,
  UserNotificationPreferencesRecord,
  WorkspaceAiSettingsRecord,
} from "@prood/application";
import {
  DEFAULT_EMAIL_CONTENT_POLICY,
  DEFAULT_EMAIL_DELIVERY_MODE,
  DEFAULT_EMAIL_DIGEST_HOUR,
  DEFAULT_EMAIL_NOTIFICATION_KINDS,
  DEFAULT_IN_APP_NOTIFICATION_KINDS,
  normalizeEmailNotificationKinds,
  normalizeInAppNotificationKinds,
  type AiExecutionId,
  type AiExecutionOutcome,
  type AiModelsConfig,
  type AiProposalId,
  type AiProposalStatus,
  type AiProviderKind,
  type AiPurpose,
  type EmailContentPolicy,
  type EmailDeliveryMode,
  type EmailDeliveryStatus,
  type EmailNotificationId,
  type EmailNotificationKind,
  type EmailSuppressionReason,
  type NoteId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  AiExecutionLogTable,
  AiProposalTable,
  ProodDatabase,
  WorkspaceAiSettingsTable,
} from "../schema.js";

export function createNotificationAndAiRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const mapNotificationPreferencesRow = (
    row: ProodDatabase["user_notification_preferences"],
  ): UserNotificationPreferencesRecord => {
    let parsedKinds: unknown = null;
    try {
      parsedKinds = JSON.parse(row.kinds_json);
    } catch {
      parsedKinds = null;
    }
    let parsedInAppKinds: unknown = null;
    if (row.in_app_kinds_json) {
      try {
        parsedInAppKinds = JSON.parse(row.in_app_kinds_json);
      } catch {
        parsedInAppKinds = null;
      }
    }
    return {
      workspaceId: row.workspace_id as WorkspaceId,
      userId: row.user_id as UserId,
      deliveryMode: row.delivery_mode as EmailDeliveryMode,
      digestHour: Number(row.digest_hour),
      contentPolicy: row.content_policy as EmailContentPolicy,
      enabledKinds: normalizeEmailNotificationKinds(parsedKinds),
      inAppKinds: normalizeInAppNotificationKinds(parsedInAppKinds),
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
      const inAppKindsJson = JSON.stringify(input.inAppKinds);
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
              in_app_kinds_json: inAppKindsJson,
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
                in_app_kinds_json: inAppKindsJson,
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
              in_app_kinds_json: JSON.stringify(DEFAULT_IN_APP_NOTIFICATION_KINDS),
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
              in_app_kinds_json: JSON.stringify(DEFAULT_IN_APP_NOTIFICATION_KINDS),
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
              sql<string | null>`MIN(CASE
                WHEN delivery_status = 'pending' AND next_attempt_at <= ${nowIso} THEN next_attempt_at
                WHEN delivery_status = 'leased' AND lease_expires_at <= ${nowIso} THEN lease_expires_at
                WHEN delivery_status = 'digest_pending' AND next_attempt_at <= ${nowIso}
                  AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
                  THEN CASE WHEN lease_expires_at > next_attempt_at THEN lease_expires_at ELSE next_attempt_at END
              END)`.as("oldest_due_at"),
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
        oldestDueAgeSeconds: dueAgeSeconds(nowIso, row?.oldest_due_at),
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
      cloud: JSON.parse(row.models_json)?._cloud,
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
      const modelsJson = JSON.stringify({ ...normalizedModels, _cloud: input.cloud });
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
        cloud: input.cloud,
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
      const nowMs = Date.parse(nowIso);
      const staleNullLeaseBefore = Number.isFinite(nowMs)
        ? new Date(nowMs - 3_600_000).toISOString()
        : nowIso;
      const row = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select([sql<number>`COUNT(*)`.as("cnt")])
            .where("workspace_id", "=", workspaceId)
            .where("outcome", "=", "in_progress")
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", ">", nowIso),
                ]),
                eb.and([
                  eb("lease_expires_at", "is", null),
                  eb("created_at", ">", staleNullLeaseBefore),
                ]),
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
      const nowMs = Date.parse(nowIso);
      const staleNullLeaseBefore = Number.isFinite(nowMs)
        ? new Date(nowMs - 3_600_000).toISOString()
        : nowIso;
      const row = await runQuery(
        () =>
          executor
            .selectFrom("ai_execution_logs")
            .select([
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'in_progress' AND ((lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso}) OR (lease_expires_at IS NULL AND created_at > ${staleNullLeaseBefore})) THEN 1 ELSE 0 END), 0)`.as(
                "in_flight",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN outcome = 'in_progress' AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso}) OR (lease_expires_at IS NULL AND created_at <= ${staleNullLeaseBefore})) THEN 1 ELSE 0 END), 0)`.as(
                "expired_in_flight",
              ),
              sql<string | null>`MIN(CASE WHEN outcome = 'in_progress' AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso}) OR (lease_expires_at IS NULL AND created_at <= ${staleNullLeaseBefore})) THEN COALESCE(lease_expires_at, created_at) ELSE NULL END)`.as(
                "oldest_expired_in_flight_at",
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
        oldestExpiredInFlightAt: row?.oldest_expired_in_flight_at ?? null,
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
      nowIso?: string,
    ): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const effectiveNow = nowIso ?? new Date().toISOString();
    const effectiveNowMs = Date.parse(effectiveNow);
    const staleNullLeaseBefore = Number.isFinite(effectiveNowMs)
      ? new Date(effectiveNowMs - 3_600_000).toISOString()
      : effectiveNow;
    const ids = await runQuery(
      () =>
        executor
          .selectFrom("ai_execution_logs")
          .select("id")
          .where("created_at", "<", beforeIso)
          .where((eb) =>
            eb.or([
              eb("outcome", "!=", "in_progress"),
              eb.and([
                eb("lease_expires_at", "is not", null),
                eb("lease_expires_at", "<=", effectiveNow),
              ]),
              eb.and([
                eb("lease_expires_at", "is", null),
                eb("created_at", "<=", staleNullLeaseBefore),
              ]),
            ]),
          )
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
            .where("created_at", "<", beforeIso)
            .where((eb) =>
              eb.or([
                eb("outcome", "!=", "in_progress"),
                eb.and([
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", effectiveNow),
                ]),
                eb.and([
                  eb("lease_expires_at", "is", null),
                  eb("created_at", "<=", staleNullLeaseBefore),
                ]),
              ]),
            )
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
    notifications,
    ai,
  };
}
