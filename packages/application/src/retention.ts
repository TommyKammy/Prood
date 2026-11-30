import type { AutomationReceiptPurgeResult } from "./automation.js";
import type { Clock } from "./index.js";
import type { UnitOfWork } from "./persistence.js";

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
  limit?: number;
}

export interface RetentionPurgeResult {
  nowIso: string;
  outboxDeliveredPurged: number;
  automationDeliveriesPurged: number;
  automationReceipts: AutomationReceiptPurgeResult;
  realtimeEventsPurged: number;
}

const DEFAULT_WINDOWS: Required<RetentionWindows> = {
  outboxDeliveredMs: 30 * DAY_MS,
  automationUnconfirmedMs: 30 * DAY_MS,
  automationReceiptsMs: 30 * DAY_MS,
  realtimeEventsMs: 7 * DAY_MS,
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
  if (!Number.isFinite(windowMs) || windowMs < 0) {
    throw new RangeError(`Invalid retention window: ${windowMs}`);
  }
  return new Date(nowMs - Math.trunc(windowMs)).toISOString();
}

/**
 * Time-based, tenant-independent retention purge executed in the documented
 * order: delivered outbox + expired/unconfirmed automation deliveries, then the
 * independently-windowed automation receipts/checks/deliveries, then realtime
 * events. Each step uses its own transaction so a long receipts purge never
 * holds the outbox writer lock.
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
    const windows = { ...DEFAULT_WINDOWS, ...(deps.windows ?? {}) };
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

    const outboxDeliveredPurged =
      outboxBefore === undefined
        ? 0
        : await deps.uow.run(async (repos) => {
            if (!repos.outbox.purgeDeliveredBefore) {
              throw new Error("outbox.purgeDeliveredBefore is not implemented");
            }
            return repos.outbox.purgeDeliveredBefore(outboxBefore, limit);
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

    return {
      nowIso,
      outboxDeliveredPurged,
      automationDeliveriesPurged,
      automationReceipts,
      realtimeEventsPurged,
    };
  }

  return { purge };
}
