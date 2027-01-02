import {
  DEFAULT_ATTACHMENT_DELETED_RETENTION_MS,
  DEFAULT_ATTACHMENT_UPLOAD_GRACE_MS,
  DEFAULT_RETENTION_POLICY,
  RESERVED_RETENTION_POLICY_FIELDS,
  createAttachmentGcUseCase,
  createRetentionPurgeUseCase,
  emptyExpiredAuthPurgeResult,
  retentionCutoffs,
  retentionPolicyToWindows,
  validateRetentionPolicy,
  validateRetentionWindows,
  type AttachmentGcBacklogSnapshot,
  type ReplayBacklogSnapshot,
  type RetentionPolicyConfig,
  type RetentionProgress,
  createSystemIdGenerator,
  createWorkUseCases,
  createWorkflowApprovalUseCases,
  evaluateAuditBackpressure,
  resolveAuditBackpressurePolicyFromEnv,
  runDueSoonNotifications,
  type AiExecutionStats,
  type AttachmentGcResult,
  type AttachmentStoragePort,
  type AuditBackpressureGuard,
  type AuthorizationEvaluatorPort,
  type AutomationDeliveryStats,
  type Clock,
  type Delivery,
  type DueSoonSweepResult,
  type EmailNotificationStats,
  type EmailTransportPort,
  type IdGenerator,
  type OutboxEventRecord,
  type OutboxQueueStats,
  type ProcessEmailNotificationsResult,
  type RealtimeHub,
  type RetentionPurgeResult,
  type RetentionWindows,
  type ScheduledJobStats,
  type TelemetryHealthSnapshot,
  type TelemetryPort,
  type TelemetrySpanHandle,
  type TransactionRepositories,
  type UnitOfWork,
  type WorkflowApprovalUseCases,
} from "@prood/application";
import type {
  AuditBackpressureMode,
  AuditBackpressurePolicyDto,
  AuditBackpressureReason,
} from "@prood/contracts";
import { RetracedDispatchError } from "@prood/integration-retraced";
import { DraflowDispatchError } from "./draflow-client.js";

export type WorkerPhase =
  | "outbox"
  | "automation"
  | "schedule"
  | "email"
  | "recovery_export"
  | "retention"
  | "due_soon"
  | "attachment_gc"
  | "approval_expiry"
  | "poll";

export interface WorkerCounters {
  outboxClaimed: number;
  outboxDelivered: number;
  outboxFailed: number;
  outboxLeaseLost: number;
  automationClaimed: number;
  automationConfirmed: number;
  automationFailed: number;
  automationConfirmLost: number;
  scheduleTicks: number;
  scheduleJobsProcessed: number;
  scheduleJobsFailed: number;
  emailClaimed: number;
  emailSent: number;
  emailSuppressed: number;
  emailFailed: number;
  emailBounced: number;
  retentionRuns: number;
  approvalExpiryRuns: number;
  approvalExpiredCount: number;
}

export interface WorkerRetentionState {
  enabled: boolean;
  runCount: number;
  lastRunAt: string | null;
  lastResult: RetentionPurgeResult | null;
  lastAttachmentGc?: AttachmentGcResult | null;
  policy?: RetentionPolicyConfig;
  effectiveWindows?: Required<RetentionWindows>;
  reservedPolicyFields?: readonly (typeof RESERVED_RETENTION_POLICY_FIELDS)[number][];
  progress?: RetentionProgress | null;
  replayBacklog?: ReplayBacklogSnapshot | null;
  attachmentGcBacklog?: AttachmentGcBacklogSnapshot | null;
  stalled?: boolean;
  cleanupOverdue?: boolean;
}

export interface WorkerOutboxMetrics extends OutboxQueueStats {
  undelivered?: number;
  oldestUndeliveredOccurredAt?: string | null;
  oldestUndeliveredAgeSeconds?: number | null;
  backpressureActive?: boolean;
  backpressureMode?: AuditBackpressureMode;
  backpressureReasons?: AuditBackpressureReason[];
}

interface PollProgress {
  readonly enabled: Readonly<Record<"approvalExpiry" | "schedules" | "email" | "outbox" | "automation", boolean>>;
  readonly lastCompletedAt: string | null;
  readonly intervalMs: number;
  readonly overdueSeconds: number | null;
}

export interface ProodWorkerMetrics {
  poll?: PollProgress;
  workerId: string;
  running: boolean;
  outbox: WorkerOutboxMetrics | null;
  automation: AutomationDeliveryStats | null;
  schedules: ScheduledJobStats | null;
  email: EmailNotificationStats | null;
  ai: AiExecutionStats | null;
  counters: WorkerCounters;
  retention: WorkerRetentionState;
  recoveryExport?: { lastSuccess: string | null; failed: boolean; stale: boolean };
  telemetry?: TelemetryHealthSnapshot | null;
  lastError: { phase: WorkerPhase; message: string } | null;
}

export interface ProodWorkerOptions {
  uow: UnitOfWork;
  workerId?: string;
  leaseMs?: number;
  pollIntervalMs?: number;
  outboxBatchSize?: number;
  automationBatchSize?: number;
  maxOutboxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  recoveryExport?: () => Promise<string>;
  retentionIntervalMs?: number;
  retentionPolicy?: RetentionPolicyConfig;
  retentionWindows?: RetentionWindows;
  recoverWorkerJobs?: () => Promise<void>;
  retentionEnabled?: boolean;
  /**
   * Optional override for the durable `retention_progress.transient_introduced_at`
   * grace start timestamp used by `inbox_items` and `user_recent_items` collection.
   */
  transientRetention?: { introducedAt: string };
  dueSoonEnabled?: boolean;
  dueSoonIntervalMs?: number;
  /**
   * Optional outbox sink (Retraced in 13b). When omitted the worker never
   * claims outbox rows, so an unconfigured integration cannot consume or fail
   * events.
   */
  outboxDispatcher?: (event: OutboxEventRecord) => Promise<void>;
  /**
   * Optional automation sink (Draflow). When omitted the worker never claims
   * automation deliveries.
   */
  automationDispatcher?: (delivery: Delivery) => Promise<string>;
  /**
   * Optional attachment storage adapter for periodic orphan/retention GC and
   * unregistered object sweeps (ADR-0004 §4.4).
   */
  attachmentStorage?: AttachmentStoragePort;
  attachmentGc?: {
    uploadGraceMs?: number;
    deletedRetentionMs?: number;
    limit?: number;
  };
  /**
   * Optional pre-configured workflow approval use cases instance for atomic
   * due-date expiry sweeps on the shared worker scheduler.
   */
  workflowApprovals?: WorkflowApprovalUseCases;
  approvalExpiryEnabled?: boolean;
  schedulesEnabled?: boolean;
  scheduleBatchSize?: number;
  /**
   * Optional SMTP / email transport (`@prood/integration-email`). When omitted
   * the worker never claims `email_notifications` rows, so unconfigured
   * deployments cannot consume or fail queued notifications.
   */
  emailTransport?: EmailTransportPort;
  emailAppBaseUrl?: string | null;
  emailEnabled?: boolean;
  emailBatchSize?: number;
  maxEmailAttempts?: number;
  realtimeHub?: RealtimeHub;
  authzEvaluator?: AuthorizationEvaluatorPort;
  telemetry?: TelemetryPort;
  auditBackpressure?: AuditBackpressureGuard;
  auditBackpressurePolicy?: AuditBackpressurePolicyDto;
  clock?: Clock;
  idGenerator?: IdGenerator;
  onError?: (error: unknown, phase: WorkerPhase) => void;
}

export interface WorkerHealthRetentionSummary {
  readonly enabled: boolean;
  readonly stalled: boolean;
  readonly lastRunAt: string | null;
}

export interface WorkerHealthSnapshot {
  readonly poll?: PollProgress;
  readonly ok: boolean;
  readonly workerId: string;
  readonly running: boolean;
  readonly retention?: WorkerHealthRetentionSummary;
  readonly lastError: { phase: WorkerPhase; message: string } | null;
}

export interface ProodWorker {
  readonly workerId: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  runOutboxBatchOnce(): Promise<number>;
  runAutomationOnce(): Promise<boolean>;
  runRetentionOnce(): Promise<RetentionPurgeResult>;
  runAttachmentGcOnce(): Promise<AttachmentGcResult | null>;
  runApprovalExpiryOnce(): Promise<number>;
  runSchedulesOnce(): Promise<number>;
  runEmailNotificationsOnce(): Promise<ProcessEmailNotificationsResult>;
  runDueSoonNotificationsOnce(): Promise<DueSoonSweepResult>;
  getHealth(): WorkerHealthSnapshot;
  getMetrics(): Promise<ProodWorkerMetrics>;
}

const DEFAULT_LEASE_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_OUTBOX_BATCH_SIZE = 20;
const DEFAULT_AUTOMATION_BATCH_SIZE = 10;
/**
 * Default retry budget tolerates ~83 minutes of transient Retraced outage
 * (1s, 2s, 4s, ..., capped at 300s across 25 attempts) before dead-lettering.
 */
export const DEFAULT_MAX_OUTBOX_ATTEMPTS = 25;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 300_000;
const DEFAULT_RETENTION_INTERVAL_MS = 60_000;
const RETENTION_DAY_MS = 86_400_000;
const RETENTION_STALLED_MS = 15 * 60_000;

export interface WorkerOutboxRetryEnvOptions {
  maxOutboxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
}

function parseEnvInt(
  raw: string | undefined,
  label: string,
  minValue: number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < minValue) {
    throw new RangeError(
      `Expected an integer >= ${minValue} for ${label}: ${raw}`,
    );
  }
  return parsed;
}

export function resolveWorkerOutboxRetryOptions(
  env: NodeJS.ProcessEnv = process.env,
): WorkerOutboxRetryEnvOptions {
  const maxOutboxAttempts = parseEnvInt(
    env.PROOD_WORKER_MAX_OUTBOX_ATTEMPTS,
    "PROOD_WORKER_MAX_OUTBOX_ATTEMPTS",
    1,
  );
  const retryBaseDelayMs = parseEnvInt(
    env.PROOD_WORKER_RETRY_BASE_DELAY_MS,
    "PROOD_WORKER_RETRY_BASE_DELAY_MS",
    0,
  );
  const maxRetryDelayMs = parseEnvInt(
    env.PROOD_WORKER_MAX_RETRY_DELAY_MS,
    "PROOD_WORKER_MAX_RETRY_DELAY_MS",
    0,
  );
  return {
    ...(maxOutboxAttempts !== undefined ? { maxOutboxAttempts } : {}),
    ...(retryBaseDelayMs !== undefined ? { retryBaseDelayMs } : {}),
    ...(maxRetryDelayMs !== undefined ? { maxRetryDelayMs } : {}),
  };
}

function positiveInt(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function nonNegativeInt(
  value: number | undefined,
  fallback: number,
  label: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyRetentionResult(nowIso: string): RetentionPurgeResult {
  return {
    nowIso,
    outboxDeliveredPurged: 0,
    businessSnapshotsPurged: 0,
    automationDeliveriesPurged: 0,
    automationReceipts: {
      deletedReceipts: 0,
      deletedChecks: 0,
      deletedDeliveries: 0,
    },
    workflowDeliveriesPurged: 0,
    taskRecurrenceRunsPurged: 0,
    githubWebhookDeliveriesPurged: 0,
    realtimeEventsPurged: 0,
    emailNotificationsPurged: 0,
    scheduledJobRunsPurged: 0,
    aiExecutionLogsPurged: 0,
    aiProposalsPurged: 0,
    csvExportJobsPurged: 0,
    expiredAuth: emptyExpiredAuthPurgeResult(),
    timelineCursorsPurged: 0,
    inboxItemsPurged: 0,
    userRecentItemsPurged: 0,
    retentionAuditArchivePurged: 0,
    workerAuditPurged: 0,
  };
}

/**
 * Creates the unified worker that owns lease expiry recovery for
 * `outbox_events` and `automation_deliveries`, plus independent retention
 * purges. Every dispatcher call happens outside a DB transaction; only lease
 * claim/confirm/retry state transitions run inside `uow`.
 */
export function createProodWorker(options: ProodWorkerOptions): ProodWorker {
  const clock = options.clock ?? { now: () => new Date() };
  const idGenerator = options.idGenerator ?? createSystemIdGenerator();
  const leaseMs = positiveInt(options.leaseMs, DEFAULT_LEASE_MS, "leaseMs");
  const pollIntervalMs = positiveInt(
    options.pollIntervalMs,
    DEFAULT_POLL_INTERVAL_MS,
    "pollIntervalMs",
  );
  const outboxBatchSize = Math.min(
    500,
    positiveInt(
      options.outboxBatchSize,
      DEFAULT_OUTBOX_BATCH_SIZE,
      "outboxBatchSize",
    ),
  );
  const automationBatchSize = Math.min(
    100,
    positiveInt(
      options.automationBatchSize,
      DEFAULT_AUTOMATION_BATCH_SIZE,
      "automationBatchSize",
    ),
  );
  const maxOutboxAttempts = positiveInt(
    options.maxOutboxAttempts,
    DEFAULT_MAX_OUTBOX_ATTEMPTS,
    "maxOutboxAttempts",
  );
  const retryBaseDelayMs = nonNegativeInt(
    options.retryBaseDelayMs,
    DEFAULT_RETRY_BASE_DELAY_MS,
    "retryBaseDelayMs",
  );
  const maxRetryDelayMs = nonNegativeInt(
    options.maxRetryDelayMs,
    DEFAULT_MAX_RETRY_DELAY_MS,
    "maxRetryDelayMs",
  );
  const retentionIntervalMs = positiveInt(
    options.retentionIntervalMs,
    DEFAULT_RETENTION_INTERVAL_MS,
    "retentionIntervalMs",
  );
  const dueSoonEnabled = options.dueSoonEnabled ?? true;
  const dueSoonIntervalMs = positiveInt(
    options.dueSoonIntervalMs,
    60_000,
    "dueSoonIntervalMs",
  );
  const retentionEnabled = options.retentionEnabled ?? true;
  const workerId =
    options.workerId?.trim() ||
    `wrk_${idGenerator.next("out").slice("out_".length)}`;

  const effectiveUploadGraceMs =
    options.attachmentGc?.uploadGraceMs ?? DEFAULT_ATTACHMENT_UPLOAD_GRACE_MS;
  const effectiveDeletedRetentionMs =
    options.attachmentGc?.deletedRetentionMs ??
    DEFAULT_ATTACHMENT_DELETED_RETENTION_MS;
  const retentionPolicy: RetentionPolicyConfig = validateRetentionPolicy(
    options.retentionPolicy ?? DEFAULT_RETENTION_POLICY,
    {
      attachmentDeletedRetentionMs: effectiveDeletedRetentionMs,
      attachmentUploadGraceMs: effectiveUploadGraceMs,
    },
  );
  const effectiveRetentionWindows = validateRetentionWindows({
    ...retentionPolicyToWindows(retentionPolicy),
    ...(options.retentionWindows ?? {}),
  });
  if (
    options.transientRetention !== undefined &&
    !Number.isFinite(Date.parse(options.transientRetention.introducedAt))
  ) {
    throw new RangeError(
      `Invalid transientRetention.introducedAt timestamp: ${options.transientRetention.introducedAt}`,
    );
  }

  const retentionPurge = createRetentionPurgeUseCase({
    uow: options.uow,
    clock,
    windows: effectiveRetentionWindows,
  });

  const attachmentGc = options.attachmentStorage
    ? createAttachmentGcUseCase({
        uow: options.uow,
        storage: options.attachmentStorage,
        clock,
        uploadGraceMs: effectiveUploadGraceMs,
        deletedRetentionMs: effectiveDeletedRetentionMs,
        ...(options.attachmentGc?.limit !== undefined
          ? { limit: options.attachmentGc.limit }
          : {}),
      })
    : null;

  const approvalExpiryEnabled = options.approvalExpiryEnabled ?? true;
  const schedulesEnabled = options.schedulesEnabled ?? true;
  const scheduleBatchSize = Math.min(
    100,
    positiveInt(options.scheduleBatchSize, 10, "scheduleBatchSize"),
  );
  const emailEnabled = options.emailEnabled ?? true;
  const emailBatchSize = Math.min(
    100,
    positiveInt(options.emailBatchSize, 20, "emailBatchSize"),
  );
  const maxEmailAttempts = positiveInt(
    options.maxEmailAttempts,
    10,
    "maxEmailAttempts",
  );
  const scheduleWorkUseCases = createWorkUseCases({
    uow: options.uow,
    idGenerator,
    clock,
    ...(options.realtimeHub ? { realtimeHub: options.realtimeHub } : {}),
    ...(options.authzEvaluator ? { authzEvaluator: options.authzEvaluator } : {}),
  });
  const workflowApprovals =
    options.workflowApprovals ??
    createWorkflowApprovalUseCases({
      uow: options.uow,
      idGenerator,
      clock,
      ...(options.realtimeHub ? { realtimeHub: options.realtimeHub } : {}),
      ...(options.authzEvaluator ? { authzEvaluator: options.authzEvaluator } : {}),
    });

  const counters: WorkerCounters = {
    outboxClaimed: 0,
    outboxDelivered: 0,
    outboxFailed: 0,
    outboxLeaseLost: 0,
    automationClaimed: 0,
    automationConfirmed: 0,
    automationFailed: 0,
    automationConfirmLost: 0,
    scheduleTicks: 0,
    scheduleJobsProcessed: 0,
    scheduleJobsFailed: 0,
    emailClaimed: 0,
    emailSent: 0,
    emailSuppressed: 0,
    emailFailed: 0,
    emailBounced: 0,
    retentionRuns: 0,
    approvalExpiryRuns: 0,
    approvalExpiredCount: 0,
  };

  let retentionState: WorkerRetentionState = {
    enabled: retentionEnabled,
    runCount: 0,
    lastRunAt: null,
    lastResult: null,
    lastAttachmentGc: null,
    policy: { ...retentionPolicy },
    effectiveWindows: { ...effectiveRetentionWindows },
    reservedPolicyFields: [...RESERVED_RETENTION_POLICY_FIELDS],
  };
  let lastRetentionSuccessMs: number | null = null;
  let startedAtMs: number | null = null;
  let lastError: ProodWorkerMetrics["lastError"] = null;
  let running = false;
  let pollDueAt: number | null = null;
  let lastPollCompletedAt: string | null = null;

  // Measure a whole cycle, not individual job success. Independent timers
  // (retention, recovery export) must never advance this heartbeat.
  function pollProgress(): PollProgress {
    return {
      enabled: {
        approvalExpiry: approvalExpiryEnabled,
        schedules: schedulesEnabled,
        email: emailEnabled && !!options.emailTransport,
        outbox: !!options.outboxDispatcher,
        automation: !!options.automationDispatcher,
      },
      intervalMs: pollIntervalMs,
      lastCompletedAt: lastPollCompletedAt,
      overdueSeconds: running && pollDueAt !== null
        ? Math.max(0, Math.floor((Date.now() - pollDueAt) / 1000))
        : null,
    };
  }

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let lastExport: string | null = null;
  let exportFailed = false;
  let exporting = false;
  let exportTimer: ReturnType<typeof setInterval> | undefined;
  let retentionTimer: ReturnType<typeof setInterval> | undefined;
  let retentionInFlight = false;
  let dueSoonTimer: ReturnType<typeof setInterval> | undefined;
  let dueSoonInFlight = false;
  const inFlight = new Set<Promise<void>>();

  function reportError(error: unknown, phase: WorkerPhase): void {
    lastError = { phase, message: errorMessage(error) };
    if (options.onError) {
      options.onError(error, phase);
      return;
    }
    console.error(`[prood-worker:${phase}]`, error);
  }

  function track(task: Promise<void>): void {
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  }

  function retryDelayMs(attempts: number): number {
    const exponent = Math.max(0, Math.min(30, attempts - 1));
    return Math.min(
      maxRetryDelayMs,
      retryBaseDelayMs * 2 ** exponent,
    );
  }

  async function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    if (options.uow.runReadOnly) {
      return options.uow.runReadOnly(fn);
    }
    return options.uow.run(fn);
  }

  async function runOutboxBatchOnce(): Promise<number> {
    const dispatcher = options.outboxDispatcher;
    if (!dispatcher) {
      return 0;
    }
    const claimNow = clock.now();
    const claimed = await options.uow.run(async (repos) => {
      if (!repos.outbox.claimNext) {
        throw new Error("outbox.claimNext is not implemented");
      }
      return repos.outbox.claimNext({
        leaseOwner: workerId,
        nowIso: claimNow.toISOString(),
        leaseExpiresAt: new Date(claimNow.getTime() + leaseMs).toISOString(),
        limit: outboxBatchSize,
      });
    });

    counters.outboxClaimed += claimed.length;
    let queueUpdated = false;
    for (const event of claimed) {
      // Before dispatching each item in the batch, verify/refresh its lease if
      // more than half the lease window has elapsed so slow earlier dispatches
      // cannot cause stale copies to be sent after another worker reclaims them.
      if (event.leaseExpiresAt !== null) {
        const leaseDeadlineMs = Date.parse(event.leaseExpiresAt);
        const nowMs = clock.now().getTime();
        if (
          Number.isFinite(leaseDeadlineMs) &&
          leaseDeadlineMs - nowMs <= leaseMs / 2
        ) {
          const nextExpiresAt = new Date(nowMs + leaseMs).toISOString();
          const renewed = await options.uow.run(async (repos) => {
            if (!repos.outbox.renewLease) {
              return nowMs < leaseDeadlineMs;
            }
            return repos.outbox.renewLease({
              id: event.id,
              leaseOwner: workerId,
              leaseExpiresAt: nextExpiresAt,
            });
          });
          if (!renewed) {
            counters.outboxLeaseLost += 1;
            try {
              options.telemetry?.recordOutboxDispatch({
                outcome: "lease_lost",
                durationMs: 0,
              });
            } catch {
              // telemetry errors never affect worker execution
            }
            continue;
          }
          event.leaseExpiresAt = nextExpiresAt;
        }
      }
      const dispatchStartedAtMs = Date.now();
      try {
        await dispatcher(event);
        const deliveredAt = clock.now().toISOString();
        const marked = await options.uow.run(async (repos) => {
          if (!repos.outbox.markDelivered) {
            throw new Error("outbox.markDelivered is not implemented");
          }
          return repos.outbox.markDelivered({
            id: event.id,
            leaseOwner: workerId,
            deliveredAt,
          });
        });
        if (marked) {
          counters.outboxDelivered += 1;
          queueUpdated = true;
          try {
            options.telemetry?.recordOutboxDispatch({
              outcome: "delivered",
              durationMs: Math.max(0, Date.now() - dispatchStartedAtMs),
            });
          } catch {
            // telemetry errors never affect outbox delivery
          }
        } else {
          counters.outboxLeaseLost += 1;
          try {
            options.telemetry?.recordOutboxDispatch({
              outcome: "lease_lost",
              durationMs: Math.max(0, Date.now() - dispatchStartedAtMs),
            });
          } catch {
            // ignore
          }
        }
      } catch (error) {
        counters.outboxFailed += 1;
        try {
          options.telemetry?.recordOutboxDispatch({
            outcome: "failed",
            durationMs: Math.max(0, Date.now() - dispatchStartedAtMs),
          });
        } catch {
          // ignore
        }
        // A deterministic Retraced client error (400/401/403/404, ...) will
        // never succeed on retry. Stop it immediately instead of letting it
        // occupy the queue until maxOutboxAttempts and block other events.
        const nonRetryable =
          error instanceof RetracedDispatchError && error.retryable === false;
        const terminal = nonRetryable || event.attempts >= maxOutboxAttempts;
        const nextAttemptAt = new Date(
          clock.now().getTime() + retryDelayMs(event.attempts),
        ).toISOString();
        try {
          const markedRetry = await options.uow.run(async (repos) => {
            if (!repos.outbox.markRetry) {
              throw new Error("outbox.markRetry is not implemented");
            }
            return repos.outbox.markRetry({
              id: event.id,
              leaseOwner: workerId,
              nextAttemptAt,
              error: error instanceof RetracedDispatchError && error.statusCode !== undefined
                ? `HTTP_${error.statusCode}` : "DELIVERY_FAILED",
              terminal,
            });
          });
          if (terminal && markedRetry) {
            queueUpdated = true;
          }
        } catch (retryError) {
          reportError(retryError, "outbox");
        }
        reportError(error, "outbox");
      }
    }
    if (queueUpdated) {
      options.auditBackpressure?.invalidateCache();
    }
    return claimed.length;
  }

  async function runAutomationOnce(): Promise<boolean> {
    const outcome = await runAutomationAttempt();
    return outcome === "confirmed";
  }

  async function runAutomationAttempt(): Promise<
    "empty" | "confirmed" | "failed"
  > {
    const dispatcher = options.automationDispatcher;
    if (!dispatcher) {
      return "empty";
    }
    const token = idGenerator.next("out");
    const claimedAt = clock.now();
    const delivery = await options.uow.run(async (repos) => {
      if (!repos.automation.claimAny) {
        return null;
      }
      return repos.automation.claimAny(
        token,
        claimedAt.toISOString(),
        new Date(claimedAt.getTime() + leaseMs).toISOString(),
      );
    });
    if (!delivery) {
      return "empty";
    }
    counters.automationClaimed += 1;

    try {
      // The transport call must never hold a DB transaction or lease lock.
      const run = await dispatcher(delivery);
      if (!run || !run.trim()) {
        throw new Error("Automation dispatcher returned no durable receipt id");
      }
      const confirmedAt = clock.now().toISOString();
      const confirmed = await options.uow.run((repos) =>
        repos.automation.confirm(delivery, token, run, confirmedAt),
      );
      if (confirmed) {
        counters.automationConfirmed += 1;
        return "confirmed";
      }
      counters.automationConfirmLost += 1;
      return "failed";
    } catch (error) {
      counters.automationFailed += 1;
      const terminal =
        error instanceof DraflowDispatchError && !error.retryable;
      const nextAttemptAt =
        !terminal && retryBaseDelayMs > 0
          ? new Date(clock.now().getTime() + retryBaseDelayMs).toISOString()
          : null;
      const settledAt = clock.now().toISOString();
      const uncertain = !(error instanceof DraflowDispatchError) ||
        (error.status !== 429 && error.code !== "DRAFLOW_CAPACITY");
      const terminalReason = error instanceof DraflowDispatchError && error.status === 409
        ? "dispatch_unknown:conflict" : "dispatch_failed:rejected";
      try {
        await options.uow.run(async (repos) => {
          if (terminal && repos.automation.failLease) {
            await repos.automation.failLease(delivery, token, terminalReason, settledAt);
            return;
          }
          if (repos.automation.releaseLease) {
            await repos.automation.releaseLease(delivery, token, nextAttemptAt, uncertain, settledAt);
          }
        });
      } catch (releaseError) {
        reportError(releaseError, "automation");
      }
      reportError(error, "automation");
      return "failed";
    }
  }

  async function runAutomationBatchOnce(): Promise<number> {
    if (!options.automationDispatcher) {
      return 0;
    }
    let confirmed = 0;
    for (let i = 0; i < automationBatchSize; i += 1) {
      const outcome = await runAutomationAttempt();
      if (outcome === "empty") {
        break;
      }
      if (outcome === "confirmed") {
        confirmed += 1;
      }
    }
    return confirmed;
  }

  async function runAttachmentGcOnce(): Promise<AttachmentGcResult | null> {
    if (!attachmentGc) {
      return null;
    }
    const nowIso = clock.now().toISOString();
    try {
      return await attachmentGc.runOnce({ nowIso });
    } catch (error) {
      reportError(error, "attachment_gc");
      throw error;
    }
  }

  async function runApprovalExpiryOnce(): Promise<number> {
    if (!approvalExpiryEnabled) {
      return 0;
    }
    try {
      const expired = await workflowApprovals.runExpirySweep();
      counters.approvalExpiryRuns += 1;
      counters.approvalExpiredCount += expired;
      return expired;
    } catch (error) {
      reportError(error, "approval_expiry");
      throw error;
    }
  }

  async function runSchedulesOnce(): Promise<number> {
    if (!schedulesEnabled) {
      return 0;
    }
    counters.scheduleTicks += 1;
    let processed = 0;
    for (let i = 0; i < scheduleBatchSize; i += 1) {
      try {
        const result = await scheduleWorkUseCases.runDueScheduledJobOnce({
          workerId,
          leaseMs,
        });
        if (!result.claimed) {
          break;
        }
        if (result.status !== "lease_lost") {
          processed += 1;
          counters.scheduleJobsProcessed += 1;
        }
      } catch (error) {
        counters.scheduleJobsFailed += 1;
        reportError(error, "schedule");
        // Continue to remaining due jobs so a single poison-pill job (which
        // has already been deferred with backoff) cannot starve other jobs.
        continue;
      }
    }
    return processed;
  }

  async function runEmailNotificationsCore(): Promise<ProcessEmailNotificationsResult> {
    const empty: ProcessEmailNotificationsResult = {
      claimed: 0,
      sent: 0,
      suppressed: 0,
      failed: 0,
      bounced: 0,
    };
    const transport = options.emailTransport;
    if (!emailEnabled || !transport) {
      return empty;
    }
    const result = await scheduleWorkUseCases.processEmailNotificationsOnce({
      workerId,
      transport,
      appBaseUrl: options.emailAppBaseUrl ?? null,
      batchSize: emailBatchSize,
      leaseMs,
      maxAttempts: maxEmailAttempts,
      retryBaseDelayMs,
      maxRetryDelayMs,
    });
    counters.emailClaimed += result.claimed;
    counters.emailSent += result.sent;
    counters.emailSuppressed += result.suppressed;
    counters.emailFailed += result.failed;
    counters.emailBounced += result.bounced;
    return result;
  }

  async function runEmailNotificationsOnce(): Promise<ProcessEmailNotificationsResult> {
    try {
      return await runEmailNotificationsCore();
    } catch (error) {
      reportError(error, "email");
      return {
        claimed: 0,
        sent: 0,
        suppressed: 0,
        failed: 0,
        bounced: 0,
      };
    }
  }

  async function runDueSoonNotificationsCore(coreOpts?: {
    rethrowOnWorkspaceError?: boolean;
  }): Promise<DueSoonSweepResult> {
    const workspaceErrors: unknown[] = [];
    const result = await runDueSoonNotifications(
      {
        idGenerator,
        clock,
        onWorkspaceError: (_ws, error) => {
          workspaceErrors.push(error);
        },
        ...(options.authzEvaluator
          ? { authzEvaluator: options.authzEvaluator }
          : {}),
        ...(options.realtimeHub ? { realtimeHub: options.realtimeHub } : {}),
      },
      options.uow,
    );
    if (workspaceErrors.length > 0) {
      if (coreOpts?.rethrowOnWorkspaceError) {
        for (const err of workspaceErrors.slice(1)) {
          reportError(err, "due_soon");
        }
        throw workspaceErrors[0];
      }
      for (const err of workspaceErrors) {
        reportError(err, "due_soon");
      }
    }
    return result;
  }

  async function runDueSoonNotificationsOnce(): Promise<DueSoonSweepResult> {
    try {
      return await runDueSoonNotificationsCore();
    } catch (error) {
      reportError(error, "due_soon");
      return { createdCount: 0, scannedTasks: 0 };
    }
  }

  async function runRetentionCore(): Promise<RetentionPurgeResult> {
    const nowIso = clock.now().toISOString();
    // A failed assignment sweep must not starve the independent retention jobs.
    let recoveryError: Error | undefined;
    try {
      await options.recoverWorkerJobs?.();
    } catch (error) {
      recoveryError = new Error("Worker assignment recovery failed", { cause: error });
    }
    const result = await retentionPurge.purge({ nowIso });
    const attachmentGcResult = attachmentGc ? await runAttachmentGcOnce() : null;
    const cutoffs = retentionCutoffs(new Date(nowIso), retentionPolicy);
    let timelineCursorsPurged = 0;
    let inboxItemsPurged = 0;
    let userRecentItemsPurged = 0;
    let retentionAuditArchivePurged = 0;
    let workerAuditPurged = 0;
    await options.uow.run(async (repos) => {
      if (!repos.retention) return;
      await repos.retention.collectReplayReceipts();
    });
    await options.uow.run(async (repos) => {
      if (!repos.retention?.collectExpiredCursors) return;
      timelineCursorsPurged = await repos.retention.collectExpiredCursors(cutoffs);
    });
    await options.uow.run(async (repos) => {
      if (!repos.retention) return;
      const existingProgress = await repos.retention.progress();
      const effectiveIntroducedAt =
        options.transientRetention?.introducedAt ??
        existingProgress?.transientIntroducedAt ??
        (existingProgress && existingProgress.lastSuccess > nowIso
          ? existingProgress.lastSuccess
          : nowIso);
      const transientResult = await repos.retention.collectTransient(
        cutoffs,
        effectiveIntroducedAt,
      );
      if (transientResult) {
        inboxItemsPurged = transientResult.inboxItemsPurged;
        userRecentItemsPurged = transientResult.userRecentItemsPurged;
      }
    });
    await options.uow.run(async (repos) => {
      if (!repos.retention?.collectAuditArchive) return;
      const auditResult = await repos.retention.collectAuditArchive(cutoffs);
      retentionAuditArchivePurged = auditResult.retentionAuditArchivePurged;
      workerAuditPurged = auditResult.workerAuditPurged;
    });
    await options.uow.run(async (repos) => {
      if (!repos.retention) return;
      await repos.retention.checkpoint(cutoffs);
    });
    const mergedResult: RetentionPurgeResult = {
      ...result,
      timelineCursorsPurged,
      inboxItemsPurged,
      userRecentItemsPurged,
      retentionAuditArchivePurged,
      workerAuditPurged,
    };
    const runMs = Date.parse(nowIso);
    if (Number.isFinite(runMs)) {
      lastRetentionSuccessMs =
        lastRetentionSuccessMs === null
          ? runMs
          : Math.max(lastRetentionSuccessMs, runMs);
    }
    retentionState = {
      ...retentionState,
      lastAttachmentGc: attachmentGcResult,
    };
    if (recoveryError) throw recoveryError;
    counters.retentionRuns += 1;
    retentionState = {
      ...retentionState,
      runCount: counters.retentionRuns,
      lastRunAt: nowIso,
      lastResult: mergedResult,
    };
    return mergedResult;
  }

  async function runRetentionOnce(): Promise<RetentionPurgeResult> {
    const task = (async () => {
      try {
        return await runRetentionCore();
      } catch (error) {
        reportError(error, "retention");
        throw error;
      }
    })();
    track(
      task.then(
        () => undefined,
        () => undefined,
      ),
    );
    return task;
  }

  const resolvedBackpressurePolicy =
    options.auditBackpressurePolicy ??
    options.auditBackpressure?.policy ??
    resolveAuditBackpressurePolicyFromEnv({}, {
      retracedConfigured: Boolean(options.outboxDispatcher),
    });

  function exportStale(): boolean {
    return !lastExport || Date.now() - Date.parse(lastExport) >= 900_000;
  }

  function retentionStalledInMemory(): boolean {
    if (!retentionEnabled) {
      return false;
    }
    const nowMs = clock.now().getTime();
    if (lastRetentionSuccessMs !== null) {
      return nowMs < lastRetentionSuccessMs || nowMs - lastRetentionSuccessMs >= RETENTION_STALLED_MS;
    }
    if (startedAtMs !== null) {
      return nowMs < startedAtMs || nowMs - startedAtMs >= RETENTION_STALLED_MS;
    }
    return false;
  }

  function getHealth(): WorkerHealthSnapshot {
    return {
      poll: pollProgress(),
      ok: running && (!options.recoveryExport || (!exportFailed && !exportStale())),
      workerId,
      running,
      retention: {
        enabled: retentionEnabled,
        stalled: retentionStalledInMemory(),
        lastRunAt: retentionState.lastRunAt,
      },
      lastError,
    };
  }

  async function getMetrics(): Promise<ProodWorkerMetrics> {
    const nowIso = clock.now().toISOString();
    const nowMs = Date.parse(nowIso);
    const gcBacklogCutoffs = {
      deletingBefore: new Date(nowMs - RETENTION_DAY_MS).toISOString(),
      deletedReadyBefore: new Date(
        nowMs - effectiveDeletedRetentionMs - RETENTION_DAY_MS,
      ).toISOString(),
      uploadingBefore: new Date(
        nowMs - effectiveUploadGraceMs - RETENTION_DAY_MS,
      ).toISOString(),
    };
    const queues = await runRead(async (repos) => {
      const outbox = repos.outbox.getQueueStats
        ? await repos.outbox.getQueueStats(nowIso)
        : null;
      const automation = repos.automation.getDeliveryStats
        ? await repos.automation.getDeliveryStats(nowIso)
        : null;
      const schedules = repos.schedules?.getStats
        ? await repos.schedules.getStats(nowIso)
        : null;
      const email = repos.notifications?.getQueueStats
        ? await repos.notifications.getQueueStats(nowIso)
        : null;
      const ai = repos.ai?.getExecutionStats
        ? await repos.ai.getExecutionStats(nowIso)
        : null;
      const progress = await repos.retention?.progress();
      const replayBacklog = repos.retention?.replayBacklog
        ? await repos.retention.replayBacklog()
        : undefined;
      const attachmentGcBacklog = repos.retention?.attachmentGcBacklog
        ? await repos.retention.attachmentGcBacklog(gcBacklogCutoffs)
        : undefined;
      return {
        outbox,
        automation,
        schedules,
        email,
        ai,
        progress,
        replayBacklog,
        attachmentGcBacklog,
      };
    });
    let enrichedOutbox: WorkerOutboxMetrics | null = null;
    if (queues.outbox) {
      const undelivered =
        queues.outbox.pending + queues.outbox.leased + queues.outbox.failed;
      const oldestOccurredAt = queues.outbox.oldestUndeliveredOccurredAt ?? null;
      const oldestAgeSeconds = queues.outbox.oldestUndeliveredAgeSeconds ?? null;
      const evalResult = evaluateAuditBackpressure(
        {
          pending: queues.outbox.pending,
          leased: queues.outbox.leased,
          failed: queues.outbox.failed,
          undelivered,
          oldestUndeliveredOccurredAt: oldestOccurredAt,
          oldestUndeliveredAgeSeconds: oldestAgeSeconds,
        },
        resolvedBackpressurePolicy,
        nowIso,
      );
      enrichedOutbox = {
        ...queues.outbox,
        undelivered,
        oldestUndeliveredOccurredAt: oldestOccurredAt,
        oldestUndeliveredAgeSeconds: oldestAgeSeconds,
        backpressureActive: evalResult.active,
        backpressureMode: evalResult.mode,
        backpressureReasons: evalResult.reasons,
      };
    }
    return {
      workerId,
      running,
      poll: pollProgress(),
      outbox: enrichedOutbox,
      automation: queues.automation,
      schedules: queues.schedules,
      email: queues.email,
      ai: queues.ai,
      counters: { ...counters },
      ...(options.recoveryExport ? { recoveryExport: {
        lastSuccess: lastExport, failed: exportFailed,
        stale: exportStale(),
      } } : {}),
      retention: {
        ...retentionState,
        policy: { ...retentionPolicy },
        effectiveWindows: { ...effectiveRetentionWindows },
        reservedPolicyFields: [...RESERVED_RETENTION_POLICY_FIELDS],
        ...(queues.replayBacklog === undefined
          ? {}
          : { replayBacklog: queues.replayBacklog }),
        ...(queues.attachmentGcBacklog === undefined
          ? {}
          : { attachmentGcBacklog: queues.attachmentGcBacklog }),
        ...(queues.progress === undefined ? {} : (() => {
          const effectiveIntroducedAt =
            options.transientRetention?.introducedAt ??
            queues.progress?.transientIntroducedAt ??
            null;
          const introducedMs =
            effectiveIntroducedAt !== null
              ? Date.parse(effectiveIntroducedAt)
              : Number.NaN;
          return {
            progress: queues.progress,
            cleanupOverdue:
              Number.isFinite(introducedMs) &&
              introducedMs <= nowMs - 31 * RETENTION_DAY_MS &&
              (queues.progress?.counts.overdueTransient ?? 0) > 0,
            stalled:
              !queues.progress ||
              !(Date.parse(queues.progress.lastSuccess) <= nowMs) ||
              nowMs - Date.parse(queues.progress.lastSuccess) >= RETENTION_STALLED_MS,
          };
        })()),
      },
      telemetry: options.telemetry?.getHealthSnapshot?.() ?? null,
      lastError,
    };
  }

  async function runPhase(
    phase: WorkerPhase,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    const phaseStart = Date.now();
    let span: TelemetrySpanHandle | undefined;
    try {
      span = options.telemetry?.startSpan({
        name: `worker.phase.${phase}`,
        kind: "internal",
        attributes: { "prood.worker.phase": phase },
      });
    } catch {
      span = undefined;
    }
    let outcome: "ok" | "error" = "ok";
    try {
      await fn();
    } catch (error) {
      outcome = "error";
      try {
        span?.recordException(error);
      } catch {
        // ignore
      }
      reportError(error, phase);
    } finally {
      const durationMs = Math.max(0, Date.now() - phaseStart);
      try {
        span?.end(outcome, { "prood.worker.phase": phase });
        options.telemetry?.recordWorkerPhase({
          phase,
          outcome,
          durationMs,
        });
      } catch {
        // telemetry errors never affect worker polling
      }
    }
  }

  function schedulePoll(delayMs: number): void {
    pollDueAt = Date.now() + delayMs;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (!running) {
        return;
      }
      const tick = (async () => {
        try {
          await runPhase("approval_expiry", () => runApprovalExpiryOnce());
          await runPhase("schedule", () => runSchedulesOnce());
          await runPhase("email", () => runEmailNotificationsCore());
          await runPhase("outbox", () => runOutboxBatchOnce());
          await runPhase("automation", () => runAutomationBatchOnce());
          lastPollCompletedAt = new Date().toISOString();
        } finally {
          if (running) {
            schedulePoll(pollIntervalMs);
          }
        }
      })();
      track(tick);
    }, delayMs);
  }

  function scheduleRetention(): void {
    if (!retentionEnabled) {
      return;
    }
    retentionTimer = setInterval(() => {
      if (!running || retentionInFlight) {
        return;
      }
      retentionInFlight = true;
      const task = runPhase("retention", () => runRetentionCore()).finally(
        () => {
          retentionInFlight = false;
        },
      );
      track(task);
    }, retentionIntervalMs);
  }

  function scheduleDueSoon(): void {
    if (!dueSoonEnabled) {
      return;
    }
    dueSoonTimer = setInterval(() => {
      if (!running || dueSoonInFlight) {
        return;
      }
      dueSoonInFlight = true;
      const task = runPhase("due_soon", () =>
        runDueSoonNotificationsCore({ rethrowOnWorkspaceError: true }),
      ).finally(() => {
        dueSoonInFlight = false;
      });
      track(task);
    }, dueSoonIntervalMs);
  }

  async function start(): Promise<void> {
    if (running) {
      return;
    }
    if (options.recoveryExport) {
      const write = options.recoveryExport;
      lastExport = await write();
      exportTimer = setInterval(() => {
        if (exporting || !running) return;
        exporting = true;
        track(runPhase("recovery_export", async () => {
          try {
            lastExport = await write();
            exportFailed = false;
          } catch (error) {
            exportFailed = true;
            throw error;
          }
        }).finally(() => { exporting = false; }));
      }, 600_000);
    }
    lastPollCompletedAt = null;
    startedAtMs = clock.now().getTime();
    running = true;
    schedulePoll(0);
    scheduleRetention();
    scheduleDueSoon();
  }

  async function stop(): Promise<void> {
    if (
      !running &&
      inFlight.size === 0 &&
      pollTimer === undefined &&
      retentionTimer === undefined &&
      dueSoonTimer === undefined
    ) {
      return;
    }
    running = false;
    startedAtMs = null;
    if (exportTimer) clearInterval(exportTimer);
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    if (retentionTimer !== undefined) {
      clearInterval(retentionTimer);
      retentionTimer = undefined;
    }
    if (dueSoonTimer !== undefined) {
      clearInterval(dueSoonTimer);
      dueSoonTimer = undefined;
    }
    await Promise.allSettled([...inFlight]);
    lastRetentionSuccessMs = null;
    retentionState = {
      ...retentionState,
      lastRunAt: null,
    };
  }

  return {
    workerId,
    start,
    stop,
    runOutboxBatchOnce,
    runAutomationOnce,
    runRetentionOnce,
    runAttachmentGcOnce,
    runApprovalExpiryOnce,
    runSchedulesOnce,
    runEmailNotificationsOnce,
    runDueSoonNotificationsOnce,
    getHealth,
    getMetrics,
  };
}
