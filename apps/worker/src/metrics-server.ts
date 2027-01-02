import { createServer, type Server } from "node:http";
import { RESERVED_RETENTION_POLICY_FIELDS } from "@prood/application";
import type { AuditBackpressureReason } from "@prood/contracts";
import type { ProodWorker, ProodWorkerMetrics } from "./worker.js";

export interface WorkerMetricsServerConfig {
  readonly host: string;
  readonly port: number;
}

export interface WorkerMetricsServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Resolves loopback worker health/metrics listener settings from environment.
 * Returns `undefined` when `PROOD_WORKER_METRICS_PORT` is unset so workers do
 * not unexpectedly bind ports in unit tests or minimal setups.
 */
export function resolveWorkerMetricsServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerMetricsServerConfig | undefined {
  const rawPort = env.PROOD_WORKER_METRICS_PORT?.trim();
  if (!rawPort) {
    return undefined;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(
      `Invalid PROOD_WORKER_METRICS_PORT: ${rawPort} (expected integer 0..65535)`,
    );
  }
  const host = env.PROOD_WORKER_METRICS_HOST?.trim() || "127.0.0.1";
  return { host, port };
}

// Internal diagnostics contain exception text. Never forward it to collectors.
function publicError(error: ProodWorkerMetrics["lastError"]) {
  return error ? { phase: error.phase, code: "worker_error" } : null;
}

// The stored preview is JSON, so its TypeScript type alone does not
// guarantee that only known numeric aggregates reach the HTTP response.
const previewFields = new Set([
  "projects", "tasks", "notes", "portfolios", "trashTasks", "trashNotes",
  "inbox", "recent", "cursors", "responses", "disabledUsers",
  "unknownDay", "unknownWeek", "overdueTransient", "stuckAiExecutions",
]);

const policyFields = new Set([
  "archiveYears",
  "auditYears",
  "trashDays",
  "inboxReadDays",
  "inboxUnreadDays",
  "recentItemsDays",
  "outboxDeliveredDays",
  "automationDays",
  "realtimeEventsDays",
  "emailNotificationsDays",
  "scheduledJobRunsDays",
  "aiExecutionLogsDays",
  "aiProposalsDays",
  "businessSnapshotsDays",
  "expiredAuthDays",
  "disabledUserReviewDays",
]);

const effectiveWindowFields = new Set([
  "outboxDeliveredMs",
  "automationUnconfirmedMs",
  "automationReceiptsMs",
  "realtimeEventsMs",
  "emailNotificationsMs",
  "scheduledJobRunsMs",
  "aiExecutionLogsMs",
  "aiProposalsMs",
  "businessSnapshotsMs",
  "expiredAuthMs",
  "workflowDeliveriesMs",
  "taskRecurrenceRunsMs",
  "githubWebhookDeliveriesMs",
]);

const allowedReservedPolicyFields = new Set<string>(
  RESERVED_RETENTION_POLICY_FIELDS,
);

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function sanitizeTimestamp(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function sanitizePolicy(
  policy: ProodWorkerMetrics["retention"]["policy"],
) {
  if (!policy || typeof policy !== "object") {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(policy).filter(
      ([key, value]) =>
        policyFields.has(key) &&
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0,
    ),
  );
}

function sanitizeReplayBacklog(
  backlog: ProodWorkerMetrics["retention"]["replayBacklog"],
) {
  if (backlog === undefined) {
    return undefined;
  }
  if (backlog === null || typeof backlog !== "object") {
    return null;
  }
  return {
    count: nonNegativeInt(backlog.count) ?? 0,
    oldest: sanitizeTimestamp(backlog.oldest),
  };
}

function sanitizeAttachmentGcBacklog(
  backlog: ProodWorkerMetrics["retention"]["attachmentGcBacklog"],
) {
  if (backlog === undefined) {
    return undefined;
  }
  if (backlog === null || typeof backlog !== "object") {
    return null;
  }
  return {
    overdueDeleting: nonNegativeInt(backlog.overdueDeleting) ?? 0,
    overdueExpiredDeleted: nonNegativeInt(backlog.overdueExpiredDeleted) ?? 0,
    overdueExpiredUploading:
      nonNegativeInt(backlog.overdueExpiredUploading) ?? 0,
    oldestOverdueAt: sanitizeTimestamp(backlog.oldestOverdueAt),
  };
}

function sanitizeLastAttachmentGc(
  result: ProodWorkerMetrics["retention"]["lastAttachmentGc"],
) {
  if (result === undefined) {
    return undefined;
  }
  if (result === null || typeof result !== "object") {
    return null;
  }
  return {
    nowIso: sanitizeTimestamp(result.nowIso),
    expiredUploadingClaimed: nonNegativeInt(result.expiredUploadingClaimed) ?? 0,
    expiredDeletedClaimed: nonNegativeInt(result.expiredDeletedClaimed) ?? 0,
    deletingPurged: nonNegativeInt(result.deletingPurged) ?? 0,
    unregisteredSwept: nonNegativeInt(result.unregisteredSwept) ?? 0,
    abandonedTempFilesRemoved:
      nonNegativeInt(result.abandonedTempFilesRemoved) ?? 0,
  };
}

function sanitizeLastResult(
  result: ProodWorkerMetrics["retention"]["lastResult"],
) {
  if (result === undefined) {
    return undefined;
  }
  if (result === null || typeof result !== "object") {
    return null;
  }
  const receipts =
    result.automationReceipts && typeof result.automationReceipts === "object"
      ? {
          deletedReceipts:
            nonNegativeInt(result.automationReceipts.deletedReceipts) ?? 0,
          deletedChecks:
            nonNegativeInt(result.automationReceipts.deletedChecks) ?? 0,
          deletedDeliveries:
            nonNegativeInt(result.automationReceipts.deletedDeliveries) ?? 0,
        }
      : {
          deletedReceipts: 0,
          deletedChecks: 0,
          deletedDeliveries: 0,
        };
  const expiredAuth =
    result.expiredAuth && typeof result.expiredAuth === "object"
      ? {
          authSessionsPurged:
            nonNegativeInt(result.expiredAuth.authSessionsPurged) ?? 0,
          authVerificationsPurged:
            nonNegativeInt(result.expiredAuth.authVerificationsPurged) ?? 0,
          oauthAccessTokensPurged:
            nonNegativeInt(result.expiredAuth.oauthAccessTokensPurged) ?? 0,
          oauthRefreshTokensPurged:
            nonNegativeInt(result.expiredAuth.oauthRefreshTokensPurged) ?? 0,
          oauthClientAssertionsPurged:
            nonNegativeInt(result.expiredAuth.oauthClientAssertionsPurged) ?? 0,
          passwordResetTokensPurged:
            nonNegativeInt(result.expiredAuth.passwordResetTokensPurged) ?? 0,
          bootstrapTokensPurged:
            nonNegativeInt(result.expiredAuth.bootstrapTokensPurged) ?? 0,
          workspaceInvitationsPurged:
            nonNegativeInt(result.expiredAuth.workspaceInvitationsPurged) ?? 0,
          businessAppTokensPurged:
            nonNegativeInt(result.expiredAuth.businessAppTokensPurged) ?? 0,
          workerTokensPurged:
            nonNegativeInt(result.expiredAuth.workerTokensPurged) ?? 0,
        }
      : {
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
  return {
    nowIso: sanitizeTimestamp(result.nowIso) ?? "",
    outboxDeliveredPurged: nonNegativeInt(result.outboxDeliveredPurged) ?? 0,
    businessSnapshotsPurged: nonNegativeInt(result.businessSnapshotsPurged) ?? 0,
    automationDeliveriesPurged:
      nonNegativeInt(result.automationDeliveriesPurged) ?? 0,
    automationReceipts: receipts,
    workflowDeliveriesPurged:
      nonNegativeInt(result.workflowDeliveriesPurged) ?? 0,
    taskRecurrenceRunsPurged:
      nonNegativeInt(result.taskRecurrenceRunsPurged) ?? 0,
    githubWebhookDeliveriesPurged:
      nonNegativeInt(result.githubWebhookDeliveriesPurged) ?? 0,
    realtimeEventsPurged: nonNegativeInt(result.realtimeEventsPurged) ?? 0,
    emailNotificationsPurged:
      nonNegativeInt(result.emailNotificationsPurged) ?? 0,
    scheduledJobRunsPurged: nonNegativeInt(result.scheduledJobRunsPurged) ?? 0,
    aiExecutionLogsPurged: nonNegativeInt(result.aiExecutionLogsPurged) ?? 0,
    aiProposalsPurged: nonNegativeInt(result.aiProposalsPurged) ?? 0,
    csvExportJobsPurged: nonNegativeInt(result.csvExportJobsPurged) ?? 0,
    expiredAuth,
    timelineCursorsPurged: nonNegativeInt(result.timelineCursorsPurged) ?? 0,
    inboxItemsPurged: nonNegativeInt(result.inboxItemsPurged) ?? 0,
    userRecentItemsPurged: nonNegativeInt(result.userRecentItemsPurged) ?? 0,
    retentionAuditArchivePurged:
      nonNegativeInt(result.retentionAuditArchivePurged) ?? 0,
    workerAuditPurged: nonNegativeInt(result.workerAuditPurged) ?? 0,
  };
}

const allowedBackpressureModes = new Set(["off", "enforce"]);
const allowedBackpressureReasons = new Set([
  "max_pending_exceeded",
  "max_age_exceeded",
  "max_failed_exceeded",
  "probe_failed",
]);

function sanitizeOutboxStats(outbox: ProodWorkerMetrics["outbox"]) {
  if (outbox === null || outbox === undefined) {
    return null;
  }
  const base = {
    pending: nonNegativeInt(outbox.pending) ?? 0,
    leased: nonNegativeInt(outbox.leased) ?? 0,
    expiredLeases: nonNegativeInt(outbox.expiredLeases) ?? 0,
    failed: nonNegativeInt(outbox.failed) ?? 0,
    delivered: nonNegativeInt(outbox.delivered) ?? 0,
    oldestUndeliveredOccurredAt: sanitizeTimestamp(
      outbox.oldestUndeliveredOccurredAt,
    ),
    oldestUndeliveredAgeSeconds:
      outbox.oldestUndeliveredAgeSeconds === null ||
      outbox.oldestUndeliveredAgeSeconds === undefined
        ? null
        : (nonNegativeInt(outbox.oldestUndeliveredAgeSeconds) ?? null),
  };
  return {
    ...base,
    ...(outbox.undelivered !== undefined
      ? { undelivered: nonNegativeInt(outbox.undelivered) ?? 0 }
      : {}),
    ...(outbox.backpressureActive !== undefined
      ? { backpressureActive: Boolean(outbox.backpressureActive) }
      : {}),
    ...(outbox.backpressureMode !== undefined &&
    typeof outbox.backpressureMode === "string" &&
    allowedBackpressureModes.has(outbox.backpressureMode)
      ? { backpressureMode: outbox.backpressureMode }
      : {}),
    ...(Array.isArray(outbox.backpressureReasons)
      ? {
          backpressureReasons: outbox.backpressureReasons.filter(
            (r): r is AuditBackpressureReason =>
              typeof r === "string" && allowedBackpressureReasons.has(r),
          ),
        }
      : {}),
  };
}

function sanitizeAutomationStats(automation: ProodWorkerMetrics["automation"]) {
  if (automation === null || automation === undefined) {
    return null;
  }
  return {
    oldestDueAgeSeconds:
      automation.oldestDueAgeSeconds === null ||
      automation.oldestDueAgeSeconds === undefined
        ? null
        : (nonNegativeInt(automation.oldestDueAgeSeconds) ?? null),
    pending: nonNegativeInt(automation.pending) ?? 0,
    leased: nonNegativeInt(automation.leased) ?? 0,
    expiredLeases: nonNegativeInt(automation.expiredLeases) ?? 0,
    confirmed: nonNegativeInt(automation.confirmed) ?? 0,
    ...(automation.failed !== undefined
      ? { failed: nonNegativeInt(automation.failed) ?? 0 }
      : {}),
    ...(automation.unknown !== undefined
      ? { unknown: nonNegativeInt(automation.unknown) ?? 0 }
      : {}),
  };
}

function sanitizeScheduleStats(schedules: ProodWorkerMetrics["schedules"]) {
  if (schedules === null || schedules === undefined) {
    return null;
  }
  return {
    oldestDueAgeSeconds:
      schedules.oldestDueAgeSeconds === null ||
      schedules.oldestDueAgeSeconds === undefined
        ? null
        : (nonNegativeInt(schedules.oldestDueAgeSeconds) ?? null),
    total: nonNegativeInt(schedules.total) ?? 0,
    enabled: nonNegativeInt(schedules.enabled) ?? 0,
    due: nonNegativeInt(schedules.due) ?? 0,
    leased: nonNegativeInt(schedules.leased) ?? 0,
  };
}

function sanitizeEmailStats(email: ProodWorkerMetrics["email"]) {
  if (email === null || email === undefined) {
    return null;
  }
  return {
    pending: nonNegativeInt(email.pending) ?? 0,
    oldestDueAgeSeconds:
      email.oldestDueAgeSeconds === null ||
      email.oldestDueAgeSeconds === undefined
        ? null
        : (nonNegativeInt(email.oldestDueAgeSeconds) ?? null),
    digestPending: nonNegativeInt(email.digestPending) ?? 0,
    leased: nonNegativeInt(email.leased) ?? 0,
    sent: nonNegativeInt(email.sent) ?? 0,
    suppressed: nonNegativeInt(email.suppressed) ?? 0,
    failed: nonNegativeInt(email.failed) ?? 0,
    bounced: nonNegativeInt(email.bounced) ?? 0,
  };
}

function sanitizeAiStats(ai: ProodWorkerMetrics["ai"]) {
  if (ai === null || ai === undefined) {
    return null;
  }
  return {
    inFlight: nonNegativeInt(ai.inFlight) ?? 0,
    expiredInFlight: nonNegativeInt(ai.expiredInFlight) ?? 0,
    oldestExpiredInFlightAt: sanitizeTimestamp(ai.oldestExpiredInFlightAt),
    succeeded: nonNegativeInt(ai.succeeded) ?? 0,
    failed: nonNegativeInt(ai.failed) ?? 0,
    denied: nonNegativeInt(ai.denied) ?? 0,
    budgetExceeded: nonNegativeInt(ai.budgetExceeded) ?? 0,
    timeout: nonNegativeInt(ai.timeout) ?? 0,
    totalTokens: nonNegativeInt(ai.totalTokens) ?? 0,
    estimatedCostMicros: nonNegativeInt(ai.estimatedCostMicros) ?? 0,
  };
}

function sanitizeEffectiveWindows(
  windows: ProodWorkerMetrics["retention"]["effectiveWindows"],
) {
  if (!windows || typeof windows !== "object") {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(windows).filter(
      ([key, value]) =>
        effectiveWindowFields.has(key) &&
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= 0,
    ),
  );
}

function sanitizeReservedPolicyFields(
  fields: ProodWorkerMetrics["retention"]["reservedPolicyFields"],
) {
  if (!Array.isArray(fields)) {
    return undefined;
  }
  return fields.filter(
    (item): item is (typeof RESERVED_RETENTION_POLICY_FIELDS)[number] =>
      typeof item === "string" && allowedReservedPolicyFields.has(item),
  );
}

function publicRetention(retention: ProodWorkerMetrics["retention"]) {
  const progress = retention.progress;
  const policy = sanitizePolicy(retention.policy);
  const effectiveWindows = sanitizeEffectiveWindows(retention.effectiveWindows);
  const reservedPolicyFields = sanitizeReservedPolicyFields(
    retention.reservedPolicyFields,
  );
  const replayBacklog = sanitizeReplayBacklog(retention.replayBacklog);
  const attachmentGcBacklog = sanitizeAttachmentGcBacklog(
    retention.attachmentGcBacklog,
  );
  const lastAttachmentGc = sanitizeLastAttachmentGc(retention.lastAttachmentGc);
  const lastResult = sanitizeLastResult(retention.lastResult);
  return {
    enabled: Boolean(retention.enabled),
    runCount: nonNegativeInt(retention.runCount) ?? 0,
    lastRunAt: sanitizeTimestamp(retention.lastRunAt),
    ...(lastResult !== undefined ? { lastResult } : {}),
    ...(retention.stalled !== undefined
      ? { stalled: Boolean(retention.stalled) }
      : {}),
    ...(retention.cleanupOverdue !== undefined
      ? { cleanupOverdue: Boolean(retention.cleanupOverdue) }
      : {}),
    ...(policy !== undefined ? { policy } : {}),
    ...(effectiveWindows !== undefined ? { effectiveWindows } : {}),
    ...(reservedPolicyFields !== undefined ? { reservedPolicyFields } : {}),
    ...(lastAttachmentGc !== undefined ? { lastAttachmentGc } : {}),
    ...(replayBacklog !== undefined ? { replayBacklog } : {}),
    ...(attachmentGcBacklog !== undefined ? { attachmentGcBacklog } : {}),
    ...(progress === undefined
      ? {}
      : progress === null
        ? { progress: null }
        : {
            progress: {
              lastSuccess: sanitizeTimestamp(progress.lastSuccess) ?? "",
              lastPreview: sanitizeTimestamp(progress.lastPreview) ?? "",
              transientIntroducedAt: sanitizeTimestamp(
                progress.transientIntroducedAt,
              ),
              counts: Object.fromEntries(
                Object.entries(progress.counts ?? {}).filter(
                  ([key, value]) =>
                    previewFields.has(key) &&
                    Number.isSafeInteger(value) &&
                    value >= 0,
                ),
              ),
            },
          }),
  };
}

function publicMetrics(metrics: ProodWorkerMetrics) {
  const t = metrics.telemetry;
  return {
    workerId: metrics.workerId,
    running: metrics.running,
    poll: metrics.poll,
    outbox: sanitizeOutboxStats(metrics.outbox),
    automation: sanitizeAutomationStats(metrics.automation),
    schedules: sanitizeScheduleStats(metrics.schedules),
    email: sanitizeEmailStats(metrics.email),
    ai: sanitizeAiStats(metrics.ai),
    counters: metrics.counters,
    retention: publicRetention(metrics.retention),
    recoveryExport: metrics.recoveryExport,
    lastError: publicError(metrics.lastError),
    telemetry: t && {
      enabled: t.enabled,
      tracesEndpointConfigured: t.tracesEndpointConfigured,
      metricsEndpointConfigured: t.metricsEndpointConfigured,
      sampleRate: t.sampleRate,
      queuedSpans: t.queuedSpans,
      spansExported: t.spansExported,
      spansDropped: t.spansDropped,
      metricsExported: t.metricsExported,
      metricSeriesDropped: t.metricSeriesDropped,
      exportErrors: t.exportErrors,
      lastExportError: t.lastExportError === null ? null : "export_failed",
    },
  };
}

/**
 * Exposes `GET /healthz` and `GET /metrics` (filtered worker snapshot)
 * on a dedicated loopback HTTP listener for container healthchecks and operator
 * monitoring (docs/deployment-and-recovery.md §7.1).
 */
export async function startWorkerMetricsServer(input: {
  readonly worker: ProodWorker;
  readonly host?: string;
  readonly port: number;
}): Promise<WorkerMetricsServerHandle> {
  const host = input.host ?? "127.0.0.1";
  const server: Server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0];

    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");

    if (method !== "GET" && method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    if (pathname === "/healthz") {
      try {
        const health = input.worker.getHealth();
        res.statusCode = health.ok ? 200 : 503;
        res.setHeader("content-type", "application/json; charset=utf-8");
        if (method === "HEAD") {
          res.end();
          return;
        }
        res.end(
          JSON.stringify({
            ok: health.ok,
            workerId: health.workerId,
            running: health.running,
            poll: health.poll,
            ...(health.retention
              ? {
                  retention: {
                    enabled: Boolean(health.retention.enabled),
                    stalled: Boolean(health.retention.stalled),
                    lastRunAt: sanitizeTimestamp(health.retention.lastRunAt),
                  },
                }
              : {}),
            lastError: publicError(health.lastError),
          }),
        );
      } catch {
        res.statusCode = 503;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(method === "HEAD" ? undefined : JSON.stringify({ ok: false }));
      }
      return;
    }

    if (pathname === "/metrics") {
      void input.worker
        .getMetrics()
        .then((metrics) => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json; charset=utf-8");
          if (method === "HEAD") {
            res.end();
            return;
          }
          res.end(JSON.stringify(publicMetrics(metrics)));
        })
        .catch(() => {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(
            method === "HEAD"
              ? undefined
              : JSON.stringify({ error: "metrics_unavailable" }),
          );
        });
      return;
    }

    res.statusCode = 404;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(method === "HEAD" ? undefined : JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectPromise(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(input.port, host);
  });

  const addr = server.address();
  const actualPort =
    addr && typeof addr === "object" ? addr.port : input.port;
  const hostForUrl = host.includes(":") ? `[${host}]` : host;
  const url = `http://${hostForUrl}:${actualPort}`;

  return {
    host,
    port: actualPort,
    url,
    close(): Promise<void> {
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
