import type { AutomationReceiptPurgeResult } from "./automation.js";
import type { Clock } from "./index.js";
import type { UnitOfWork } from "./persistence.js";
import {
  emptyExpiredAuthPurgeResult,
  type ExpiredAuthPurgeResult,
} from "./retention-policy.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Independent retention windows. The outbox, automation deliveries, automation
 * receipts, and realtime history may each be tuned without affecting the others.
 */
export interface RetentionWindows {
  outboxDeliveredMs?: number;
  automationUnconfirmedMs?: number;
  automationReceiptsMs?: number;
  realtimeEventsMs?: number;
  emailNotificationsMs?: number;
  scheduledJobRunsMs?: number;
  aiExecutionLogsMs?: number;
  aiProposalsMs?: number;
  businessSnapshotsMs?: number;
  expiredAuthMs?: number;
  workflowDeliveriesMs?: number;
  taskRecurrenceRunsMs?: number;
  githubWebhookDeliveriesMs?: number;
}

export interface RetentionPurgeDeps {
  uow: UnitOfWork;
  clock: Clock;
  windows?: RetentionWindows;
  limit?: number;
}

export interface RetentionPurgeInput {
  nowIso?: string;
  outboxDeliveredBefore?: string;
  automationUnconfirmedBefore?: string;
  automationReceiptsBefore?: string;
  realtimeEventsBefore?: string;
  emailNotificationsBefore?: string;
  scheduledJobRunsBefore?: string;
  aiExecutionLogsBefore?: string;
  aiProposalsBefore?: string;
  businessSnapshotsBefore?: string;
  expiredAuthBefore?: string;
  workflowDeliveriesBefore?: string;
  taskRecurrenceRunsBefore?: string;
  githubWebhookDeliveriesBefore?: string;
  limit?: number;
}

export interface RetentionPurgeResult {
  nowIso: string;
  outboxDeliveredPurged: number;
  businessSnapshotsPurged: number;
  automationDeliveriesPurged: number;
  automationReceipts: AutomationReceiptPurgeResult;
  workflowDeliveriesPurged: number;
  taskRecurrenceRunsPurged: number;
  githubWebhookDeliveriesPurged: number;
  realtimeEventsPurged: number;
  emailNotificationsPurged: number;
  scheduledJobRunsPurged: number;
  aiExecutionLogsPurged: number;
  aiProposalsPurged: number;
  csvExportJobsPurged: number;
  expiredAuth: ExpiredAuthPurgeResult;
  timelineCursorsPurged: number;
  inboxItemsPurged: number;
  userRecentItemsPurged: number;
  retentionAuditArchivePurged: number;
  workerAuditPurged: number;
}

const DEFAULT_WINDOWS: Required<RetentionWindows> = {
  outboxDeliveredMs: 30 * DAY_MS,
  automationUnconfirmedMs: 30 * DAY_MS,
  automationReceiptsMs: 30 * DAY_MS,
  realtimeEventsMs: 7 * DAY_MS,
  emailNotificationsMs: 30 * DAY_MS,
  scheduledJobRunsMs: 30 * DAY_MS,
  // 45 days guarantees current-month AI billing/budget usage totals across all
  // IANA timezones (max 31 days + UTC offset margin) are never truncated.
  aiExecutionLogsMs: 45 * DAY_MS,
  aiProposalsMs: 30 * DAY_MS,
  businessSnapshotsMs: 30 * DAY_MS,
  expiredAuthMs: 30 * DAY_MS,
  workflowDeliveriesMs: 30 * DAY_MS,
  taskRecurrenceRunsMs: 30 * DAY_MS,
  githubWebhookDeliveriesMs: 30 * DAY_MS,
};

function resolveBeforeIso(
  nowMs: number,
  explicit: string | undefined,
  windowMs: number | undefined,
): string | undefined {
  if (explicit !== undefined) {
    const parsed = Date.parse(explicit);
    if (!Number.isFinite(parsed)) {
      throw new RangeError(`Invalid retention cutoff: ${explicit}`);
    }
    return new Date(parsed).toISOString();
  }
  if (windowMs === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(windowMs) || windowMs < 0) {
    throw new RangeError(`Invalid retention window: ${windowMs}`);
  }
  return new Date(nowMs - windowMs).toISOString();
}

/**
 * Time-based, tenant-independent retention purge executed in the documented
 * order: delivered outbox + expired/unconfirmed automation deliveries, then the
 * independently-windowed automation receipts/checks/deliveries, then realtime
 * events, then Stage 4 operational tables (terminal email notifications,
 * scheduled job runs, historical AI execution logs & proposals).
 * Each step uses its own transaction so a long purge never holds locks across
 * unrelated queues.
 */
export function createRetentionPurgeUseCase(deps: RetentionPurgeDeps) {
  async function purge(
    input: RetentionPurgeInput = {},
  ): Promise<RetentionPurgeResult> {
    const now = input.nowIso ? new Date(input.nowIso) : deps.clock.now();
    if (!Number.isFinite(now.getTime())) {
      throw new RangeError(`Invalid retention now: ${input.nowIso}`);
    }
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const windows: Required<RetentionWindows> = { ...DEFAULT_WINDOWS };
    if (deps.windows) {
      for (const key of Object.keys(DEFAULT_WINDOWS) as (keyof RetentionWindows)[]) {
        const value = deps.windows[key];
        if (value !== undefined) {
          windows[key] = value;
        }
      }
    }
    const limit = input.limit ?? deps.limit;

    const outboxBefore = resolveBeforeIso(
      nowMs,
      input.outboxDeliveredBefore,
      windows.outboxDeliveredMs,
    );
    const automationBefore = resolveBeforeIso(
      nowMs,
      input.automationUnconfirmedBefore,
      windows.automationUnconfirmedMs,
    );
    const receiptsBefore = resolveBeforeIso(
      nowMs,
      input.automationReceiptsBefore,
      windows.automationReceiptsMs,
    );
    const realtimeBefore = resolveBeforeIso(
      nowMs,
      input.realtimeEventsBefore,
      windows.realtimeEventsMs,
    );
    const emailBefore = resolveBeforeIso(
      nowMs,
      input.emailNotificationsBefore,
      windows.emailNotificationsMs,
    );
    const scheduleRunsBefore = resolveBeforeIso(
      nowMs,
      input.scheduledJobRunsBefore,
      windows.scheduledJobRunsMs,
    );
    const aiLogsBefore = resolveBeforeIso(
      nowMs,
      input.aiExecutionLogsBefore,
      windows.aiExecutionLogsMs,
    );
    const aiProposalsBefore = resolveBeforeIso(
      nowMs,
      input.aiProposalsBefore,
      windows.aiProposalsMs,
    );
    const businessSnapshotsBefore = resolveBeforeIso(
      nowMs,
      input.businessSnapshotsBefore,
      windows.businessSnapshotsMs,
    );
    const expiredAuthBefore = resolveBeforeIso(
      nowMs,
      input.expiredAuthBefore,
      windows.expiredAuthMs,
    );
    if (
      expiredAuthBefore !== undefined &&
      Date.parse(expiredAuthBefore) > nowMs
    ) {
      throw new RangeError(
        `Invalid retention cutoff: expiredAuthBefore cannot be in the future (${expiredAuthBefore})`,
      );
    }
    const workflowDeliveriesBefore = resolveBeforeIso(
      nowMs,
      input.workflowDeliveriesBefore,
      windows.workflowDeliveriesMs,
    );
    const taskRecurrenceRunsBefore = resolveBeforeIso(
      nowMs,
      input.taskRecurrenceRunsBefore,
      windows.taskRecurrenceRunsMs,
    );
    const githubWebhookDeliveriesBefore = resolveBeforeIso(
      nowMs,
      input.githubWebhookDeliveriesBefore,
      windows.githubWebhookDeliveriesMs,
    );

    const businessSnapshotsPurged =
      businessSnapshotsBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.outbox.purgeBusinessSnapshotsBefore) {
              return 0;
            }
            return repos.outbox.purgeBusinessSnapshotsBefore(
              businessSnapshotsBefore,
              limit ?? 500,
            );
          });

    const outboxDeliveredPurged =
      outboxBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.outbox.purgeDeliveredBefore) {
              throw new Error("outbox.purgeDeliveredBefore is not implemented");
            }
            return repos.outbox.purgeDeliveredBefore(
              outboxBefore,
              limit,
              { respectBusinessSnapshots: true },
            );
          });

    const automationDeliveriesPurged =
      automationBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.automation.purgeUnconfirmedBefore) {
              throw new Error(
                "automation.purgeUnconfirmedBefore is not implemented",
              );
            }
            return repos.automation.purgeUnconfirmedBefore(
              automationBefore,
              limit,
              nowIso,
            );
          });

    const automationReceipts: AutomationReceiptPurgeResult =
      receiptsBefore === undefined
        ? { deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 }
        : await deps.uow.run(async (repos) => {
            if (!repos.automation.purgeReceiptsBefore) {
              throw new Error(
                "automation.purgeReceiptsBefore is not implemented",
              );
            }
            return repos.automation.purgeReceiptsBefore(receiptsBefore, limit);
          });

    const workflowDeliveriesPurged =
      workflowDeliveriesBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.workflowDeliveries?.purgeConfirmedBefore) {
              return 0;
            }
            return repos.workflowDeliveries.purgeConfirmedBefore(
              workflowDeliveriesBefore,
              limit ?? 500,
            );
          });

    const taskRecurrenceRunsPurged =
      taskRecurrenceRunsBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.taskRecurrences?.purgeHistoricalRunsBefore) {
              return 0;
            }
            return repos.taskRecurrences.purgeHistoricalRunsBefore(
              taskRecurrenceRunsBefore,
              limit ?? 500,
            );
          });

    const githubWebhookDeliveriesPurged =
      githubWebhookDeliveriesBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.devFlow?.purgeDeliveriesBefore) {
              return 0;
            }
            return repos.devFlow.purgeDeliveriesBefore(
              githubWebhookDeliveriesBefore,
              limit ?? 500,
            );
          });

    const realtimeEventsPurged =
      realtimeBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            const result = await repos.realtimeEvents.prune({
              beforeCreatedAt: realtimeBefore,
              nowIso,
            });
            return result.deletedCount;
          });

    const emailNotificationsPurged =
      emailBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.notifications?.purgeTerminalBefore) {
              return 0;
            }
            return repos.notifications.purgeTerminalBefore(emailBefore, limit);
          });

    const scheduledJobRunsPurged =
      scheduleRunsBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.schedules?.purgeRunsBefore) {
              return 0;
            }
            return repos.schedules.purgeRunsBefore(scheduleRunsBefore, limit);
          });

    const aiExecutionLogsPurged =
      aiLogsBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.ai?.purgeExecutionLogsBefore) {
              return 0;
            }
            return repos.ai.purgeExecutionLogsBefore(aiLogsBefore, limit, nowIso);
          });

    const aiProposalsPurged =
      aiProposalsBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.ai?.purgeProposalsBefore) {
              return 0;
            }
            return repos.ai.purgeProposalsBefore(aiProposalsBefore, limit);
          });

    const csvExportJobsPurged = await deps.uow.run(async (repos) => {
      if (!repos.csvExportJobs?.purgeExpiredBefore) {
        return 0;
      }
      return repos.csvExportJobs.purgeExpiredBefore(nowIso, limit ?? 500);
    });

    const expiredAuth: ExpiredAuthPurgeResult =
      expiredAuthBefore === undefined
        ? emptyExpiredAuthPurgeResult()
        : await deps.uow.run(async (repos) => {
            if (!repos.retention?.collectExpiredAuth) {
              return emptyExpiredAuthPurgeResult();
            }
            return repos.retention.collectExpiredAuth(
              expiredAuthBefore,
              limit ?? 500,
              nowIso,
            );
          });

    return {
      nowIso,
      outboxDeliveredPurged,
      businessSnapshotsPurged,
      automationDeliveriesPurged,
      automationReceipts,
      workflowDeliveriesPurged,
      taskRecurrenceRunsPurged,
      githubWebhookDeliveriesPurged,
      realtimeEventsPurged,
      emailNotificationsPurged,
      scheduledJobRunsPurged,
      aiExecutionLogsPurged,
      aiProposalsPurged,
      csvExportJobsPurged,
      expiredAuth,
      timelineCursorsPurged: 0,
      inboxItemsPurged: 0,
      userRecentItemsPurged: 0,
      retentionAuditArchivePurged: 0,
      workerAuditPurged: 0,
    };
  }

  return { purge };
}
