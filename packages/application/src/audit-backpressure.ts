import {
  CONTRACT_VERSION,
  type AuditBackpressureMode,
  type AuditBackpressurePolicyDto,
  type AuditBackpressureReason,
  type AuditBackpressureStatusResponse,
} from "@prood/contracts";
import type { Clock } from "./index.js";
import type {
  OutboxBacklogStats,
  OutboxRepository,
  UnitOfWork,
} from "./persistence.js";
import { fail, type WorkUseCaseResult } from "./work/shared.js";

export const DEFAULT_AUDIT_BACKPRESSURE_MAX_PENDING = 10_000;
export const DEFAULT_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS = 1_800;
export const DEFAULT_AUDIT_BACKPRESSURE_MAX_FAILED = 100;
export const DEFAULT_AUDIT_BACKPRESSURE_CACHE_TTL_MS = 2_000;
export const DEFAULT_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS = 30;
export const MAX_AUDIT_BACKPRESSURE_CACHE_TTL_MS = 60_000;
export const MAX_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS = 3_600;

export const HIGH_RISK_AUDIT_OPERATIONS = [
  "worker.operation",
  "business_app.manage",
  "business_app.token",
  "business_app.operation",
  "admin.signup_policy.update",
  "workspace.create",
  "workspace.settings.update",
  "workspace.member.add",
  "workspace.member.role.update",
  "workspace.member.remove",
  "workspace.invitation.create",
  "workspace.invitation.accept",
  "project.member.upsert",
  "project.member.role.update",
  "project.member.remove",
  "project.lead.update",
  "project.visibility.update",
  "project.archive",
  "project.restore",
  "project.delete",
  "project.clone",
  "project.dev.enable",
  "project.dev.settings.update",
  "project.github_webhook.upsert",
  "project.github_webhook.delete",
  "project.template.apply",
  "automation.rule.manage",
  "automation.rule.publish",
  "schedule.job.create",
  "schedule.job.update",
  "schedule.job.delete",
  "ai.settings.update",
  "approval.policy.upsert",
  "approval.policy.approvers.set",
  "approval.answer",
  "approval.reassign",
  "approval.delegate",
  "approval.operation.execute",
  "task.approval.decide",
  "task.delete",
  "task.bulk_edit",
  "csv.export.start",
  "csv.export.generate",
  "csv.import",
  "portfolio.delete",
  "trash.purge",
  "attachment.delete",
  "attachment.restore",
  "note.delete",
  "project.message.delete",
  "mcp.destructive_tool",
] as const;

export type HighRiskAuditOperation = (typeof HIGH_RISK_AUDIT_OPERATIONS)[number];

export type AuditBackpressureEnv = Record<string, string | undefined>;

export interface AuditBackpressureEvaluation {
  readonly active: boolean;
  readonly mode: AuditBackpressureMode;
  readonly reasons: AuditBackpressureReason[];
  readonly pending: number;
  readonly leased: number;
  readonly failed: number;
  readonly undelivered: number;
  readonly oldestUndeliveredOccurredAt: string | null;
  readonly oldestUndeliveredAgeSeconds: number | null;
  readonly evaluatedAt: string;
}

export class AuditBackpressureError extends Error {
  readonly status = 503 as const;
  readonly code = "AUDIT_BACKPRESSURE" as const;
  readonly messageKey = "error.auditBackpressure" as const;
  readonly details: Record<string, unknown>;

  constructor(details: Record<string, unknown>) {
    super("Audit outbox backlog capacity limit exceeded");
    this.name = "AuditBackpressureError";
    this.details = details;
  }
}

export function isAuditBackpressureError(
  error: unknown,
): error is AuditBackpressureError {
  return (
    error instanceof AuditBackpressureError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { name?: unknown }).name === "AuditBackpressureError" &&
      (error as { code?: unknown }).code === "AUDIT_BACKPRESSURE")
  );
}

export interface AuditBackpressureGuard {
  readonly policy: AuditBackpressurePolicyDto;
  getStatus(options?: {
    bypassCache?: boolean;
    outbox?: OutboxRepository;
  }): Promise<AuditBackpressureStatusResponse>;
  assertAllowed<T>(
    operation: HighRiskAuditOperation,
    options?: { outbox?: OutboxRepository },
  ): Promise<Extract<WorkUseCaseResult<T>, { ok: false }> | null>;
  enforceOrThrow(operation: HighRiskAuditOperation): Promise<void>;
  invalidateCache(): void;
}

function parseBoundedIntEnv(
  raw: string | undefined,
  label: string,
  minValue: number,
  maxValue: number | undefined,
  fallback: number,
): number {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") {
    return fallback;
  }
  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < minValue ||
    (maxValue !== undefined && parsed > maxValue)
  ) {
    const bound =
      maxValue !== undefined ? `${minValue}..${maxValue}` : `>= ${minValue}`;
    throw new RangeError(`Expected an integer (${bound}) for ${label}: ${raw}`);
  }
  return parsed;
}

/**
 * Resolves fail-closed Retraced outbox Capacity-Stop settings from environment.
 *
 * When `PROOD_AUDIT_BACKPRESSURE_MODE` is unset, defaults to `"enforce"` if
 * `retracedConfigured` is true (protecting live audit deployments automatically)
 * and `"off"` otherwise (so unconfigured/local dev deployments are unaffected).
 */
export function resolveAuditBackpressurePolicyFromEnv(
  env: AuditBackpressureEnv = {},
  options?: { retracedConfigured?: boolean },
): AuditBackpressurePolicyDto {
  const rawMode = env.PROOD_AUDIT_BACKPRESSURE_MODE?.trim();
  let mode: AuditBackpressureMode;
  if (!rawMode) {
    mode = options?.retracedConfigured === true ? "enforce" : "off";
  } else if (rawMode === "off" || rawMode === "enforce") {
    mode = rawMode;
  } else {
    throw new Error(
      `Invalid PROOD_AUDIT_BACKPRESSURE_MODE: ${rawMode} (expected "off" or "enforce")`,
    );
  }

  return {
    mode,
    maxPending: parseBoundedIntEnv(
      env.PROOD_AUDIT_BACKPRESSURE_MAX_PENDING,
      "PROOD_AUDIT_BACKPRESSURE_MAX_PENDING",
      1,
      undefined,
      DEFAULT_AUDIT_BACKPRESSURE_MAX_PENDING,
    ),
    maxAgeSeconds: parseBoundedIntEnv(
      env.PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS,
      "PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS",
      1,
      undefined,
      DEFAULT_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS,
    ),
    maxFailed: parseBoundedIntEnv(
      env.PROOD_AUDIT_BACKPRESSURE_MAX_FAILED,
      "PROOD_AUDIT_BACKPRESSURE_MAX_FAILED",
      1,
      undefined,
      DEFAULT_AUDIT_BACKPRESSURE_MAX_FAILED,
    ),
    cacheTtlMs: parseBoundedIntEnv(
      env.PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
      "PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS",
      0,
      MAX_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
      DEFAULT_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
    ),
    retryAfterSeconds: parseBoundedIntEnv(
      env.PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
      "PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS",
      1,
      MAX_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
      DEFAULT_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
    ),
  };
}

export function evaluateAuditBackpressure(
  stats: OutboxBacklogStats,
  policy: AuditBackpressurePolicyDto,
  evaluatedAt: string,
): AuditBackpressureEvaluation {
  const reasons: AuditBackpressureReason[] = [];
  if (policy.mode === "enforce") {
    if (stats.undelivered >= policy.maxPending) {
      reasons.push("max_pending_exceeded");
    }
    if (
      stats.oldestUndeliveredAgeSeconds !== null &&
      stats.oldestUndeliveredAgeSeconds >= policy.maxAgeSeconds
    ) {
      reasons.push("max_age_exceeded");
    }
    if (stats.failed >= policy.maxFailed) {
      reasons.push("max_failed_exceeded");
    }
  }
  return {
    active: reasons.length > 0,
    mode: policy.mode,
    reasons,
    pending: stats.pending,
    leased: stats.leased,
    failed: stats.failed,
    undelivered: stats.undelivered,
    oldestUndeliveredOccurredAt: stats.oldestUndeliveredOccurredAt,
    oldestUndeliveredAgeSeconds: stats.oldestUndeliveredAgeSeconds,
    evaluatedAt,
  };
}

export function createDisabledAuditBackpressureStatus(
  evaluatedAt: string,
  policy?: AuditBackpressurePolicyDto,
): AuditBackpressureStatusResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    active: false,
    mode: policy?.mode ?? "off",
    reasons: [],
    undelivered: 0,
    pending: 0,
    leased: 0,
    failed: 0,
    oldestUndeliveredOccurredAt: null,
    oldestUndeliveredAgeSeconds: null,
    evaluatedAt,
    policy: policy ?? resolveAuditBackpressurePolicyFromEnv({}),
    rejectedCount: 0,
  };
}

export function createAuditBackpressureGuard(deps: {
  readonly uow: UnitOfWork;
  readonly clock: Clock;
  readonly policy: AuditBackpressurePolicyDto;
}): AuditBackpressureGuard {
  const policy: AuditBackpressurePolicyDto = { ...deps.policy };
  let cached: {
    readonly fetchedAtMs: number;
    readonly evaluation: AuditBackpressureEvaluation;
  } | null = null;
  let cacheGeneration = 0;
  let inFlightProbe: Promise<{
    readonly evaluation: AuditBackpressureEvaluation;
    readonly shouldCache: boolean;
    readonly probeGen: number;
    readonly probeStartedAtMs: number;
  }> | null = null;
  let rejectedCount = 0;

  async function readBacklogStatsFromRepo(
    outbox: OutboxRepository,
    nowIso: string,
  ): Promise<OutboxBacklogStats> {
    if (typeof outbox.getUndeliveredBacklogStats === "function") {
      return outbox.getUndeliveredBacklogStats(nowIso);
    }
    if (typeof outbox.getQueueStats === "function") {
      const stats = await outbox.getQueueStats(nowIso);
      const undelivered = stats.pending + stats.leased + stats.failed;
      return {
        pending: stats.pending,
        leased: stats.leased,
        failed: stats.failed,
        undelivered,
        oldestUndeliveredOccurredAt: stats.oldestUndeliveredOccurredAt ?? null,
        oldestUndeliveredAgeSeconds: stats.oldestUndeliveredAgeSeconds ?? null,
      };
    }
    throw new Error(
      "Outbox repository does not implement getUndeliveredBacklogStats or getQueueStats",
    );
  }

  async function readBacklogStats(nowIso: string): Promise<OutboxBacklogStats> {
    const runRead = deps.uow.runReadOnly ?? deps.uow.run;
    return runRead((repos) => readBacklogStatsFromRepo(repos.outbox, nowIso));
  }

  function makeProbeFailureEvaluation(nowIso: string): {
    readonly evaluation: AuditBackpressureEvaluation;
    readonly shouldCache: false;
  } {
    if (policy.mode === "enforce") {
      // Fail closed on probe errors without caching so recovery takes
      // effect immediately on the next healthy probe.
      return {
        evaluation: {
          active: true,
          mode: policy.mode,
          reasons: ["probe_failed" as AuditBackpressureReason],
          pending: 0,
          leased: 0,
          failed: 0,
          undelivered: 0,
          oldestUndeliveredOccurredAt: null,
          oldestUndeliveredAgeSeconds: null,
          evaluatedAt: nowIso,
        },
        shouldCache: false,
      };
    }
    return {
      evaluation: evaluateAuditBackpressure(
        {
          pending: 0,
          leased: 0,
          failed: 0,
          undelivered: 0,
          oldestUndeliveredOccurredAt: null,
          oldestUndeliveredAgeSeconds: null,
        },
        policy,
        nowIso,
      ),
      shouldCache: false,
    };
  }

  async function probeEvaluation(
    outbox?: OutboxRepository,
  ): Promise<AuditBackpressureEvaluation> {
    if (outbox) {
      const nowDate = deps.clock.now();
      const probeStartedAtMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      const probeGen = cacheGeneration;
      let outcome: {
        readonly evaluation: AuditBackpressureEvaluation;
        readonly shouldCache: boolean;
      };
      try {
        const stats = await readBacklogStatsFromRepo(outbox, nowIso);
        outcome = {
          evaluation: evaluateAuditBackpressure(stats, policy, nowIso),
          shouldCache: true,
        };
      } catch {
        outcome = makeProbeFailureEvaluation(nowIso);
      }
      if (
        outcome.shouldCache &&
        policy.cacheTtlMs > 0 &&
        probeGen === cacheGeneration &&
        (!cached || probeStartedAtMs >= cached.fetchedAtMs)
      ) {
        cached = {
          fetchedAtMs: probeStartedAtMs,
          evaluation: outcome.evaluation,
        };
      }
      return outcome.evaluation;
    }

    if (!inFlightProbe) {
      const nowDate = deps.clock.now();
      const probeStartedAtMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();
      const probeGen = cacheGeneration;
      const probe = (async () => {
        try {
          const stats = await readBacklogStats(nowIso);
          return {
            evaluation: evaluateAuditBackpressure(stats, policy, nowIso),
            shouldCache: true,
            probeGen,
            probeStartedAtMs,
          };
        } catch {
          return {
            ...makeProbeFailureEvaluation(nowIso),
            probeGen,
            probeStartedAtMs,
          };
        }
      })().finally(() => {
        if (inFlightProbe === probe) {
          inFlightProbe = null;
        }
      });
      inFlightProbe = probe;
    }

    const result = await inFlightProbe;
    if (
      result.shouldCache &&
      policy.cacheTtlMs > 0 &&
      result.probeGen === cacheGeneration &&
      (!cached || result.probeStartedAtMs >= cached.fetchedAtMs)
    ) {
      cached = {
        fetchedAtMs: result.probeStartedAtMs,
        evaluation: result.evaluation,
      };
    }
    return result.evaluation;
  }

  async function getStatus(options?: {
    bypassCache?: boolean;
    outbox?: OutboxRepository;
  }): Promise<AuditBackpressureStatusResponse> {
    const nowMs = deps.clock.now().getTime();
    const useCache =
      !options?.bypassCache &&
      policy.cacheTtlMs > 0 &&
      cached !== null &&
      nowMs >= cached.fetchedAtMs &&
      nowMs - cached.fetchedAtMs < policy.cacheTtlMs;

    const evaluation = useCache
      ? cached!.evaluation
      : await probeEvaluation(options?.outbox);
    return {
      contractVersion: CONTRACT_VERSION,
      ...evaluation,
      policy: { ...policy },
      rejectedCount,
    };
  }

  async function assertAllowed<T>(
    operation: HighRiskAuditOperation,
    options?: { outbox?: OutboxRepository },
  ): Promise<Extract<WorkUseCaseResult<T>, { ok: false }> | null> {
    if (policy.mode === "off") {
      return null;
    }
    const status = await getStatus(
      options?.outbox ? { outbox: options.outbox } : undefined,
    );
    if (!status.active) {
      return null;
    }
    rejectedCount += 1;
    // Deliberately avoid appending outbox_events when backpressure is active
    // so rejected requests cannot amplify the undelivered audit backlog.
    return fail<T>(503, "AUDIT_BACKPRESSURE", "error.auditBackpressure", {
      details: {
        operation,
        retryAfterSeconds: policy.retryAfterSeconds,
        reasons: status.reasons,
        undelivered: status.undelivered,
        oldestUndeliveredAgeSeconds: status.oldestUndeliveredAgeSeconds,
        failed: status.failed,
      },
    });
  }

  async function enforceOrThrow(
    operation: HighRiskAuditOperation,
  ): Promise<void> {
    const blocked = await assertAllowed<never>(operation);
    if (blocked) {
      throw new AuditBackpressureError(blocked.details ?? { operation });
    }
  }

  function invalidateCache(): void {
    cacheGeneration += 1;
    cached = null;
    inFlightProbe = null;
  }

  return {
    policy,
    getStatus,
    assertAllowed,
    enforceOrThrow,
    invalidateCache,
  };
}
