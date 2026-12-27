import { describe, expect, it, vi } from "vitest";
import {
  createAuditBackpressureGuard,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  DEFAULT_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_FAILED,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_PENDING,
  DEFAULT_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
  evaluateAuditBackpressure,
  resolveAuditBackpressurePolicyFromEnv,
  type McpTokenVerifier,
  type OutboxEventRecord,
  type UnitOfWork,
} from "@prood/application";
import { MCP_WRITE_SCOPE } from "@prood/contracts";
import type { UserId, WorkspaceId } from "@prood/domain";
import { createProodMcpToolRegistry } from "@prood/integration-mcp-sdk";
import { RetracedDispatchError } from "@prood/integration-retraced";
import { createProodWorker, startWorkerMetricsServer } from "@prood/worker";

describe("Stage 5C PR 45: Audit Backpressure Policy & Guard (unit)", () => {
  it("resolves env defaults fail-closed and rejects invalid configuration", () => {
    const offByDefault = resolveAuditBackpressurePolicyFromEnv({});
    expect(offByDefault).toEqual({
      mode: "off",
      maxPending: DEFAULT_AUDIT_BACKPRESSURE_MAX_PENDING,
      maxAgeSeconds: DEFAULT_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS,
      maxFailed: DEFAULT_AUDIT_BACKPRESSURE_MAX_FAILED,
      cacheTtlMs: DEFAULT_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
      retryAfterSeconds: DEFAULT_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
    });

    const enforceWithRetraced = resolveAuditBackpressurePolicyFromEnv(
      {},
      { retracedConfigured: true },
    );
    expect(enforceWithRetraced.mode).toBe("enforce");

    const explicit = resolveAuditBackpressurePolicyFromEnv(
      {
        PROOD_AUDIT_BACKPRESSURE_MODE: "off",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "250",
        PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS: "60",
        PROOD_AUDIT_BACKPRESSURE_MAX_FAILED: "10",
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "500",
        PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS: "15",
      },
      { retracedConfigured: true },
    );
    expect(explicit).toEqual({
      mode: "off",
      maxPending: 250,
      maxAgeSeconds: 60,
      maxFailed: 10,
      cacheTtlMs: 500,
      retryAfterSeconds: 15,
    });

    expect(() =>
      resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "warn",
      }),
    ).toThrow(/PROOD_AUDIT_BACKPRESSURE_MODE/);
    expect(() =>
      resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "0",
      }),
    ).toThrow(/PROOD_AUDIT_BACKPRESSURE_MAX_PENDING/);
    expect(() =>
      resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS: "-5",
      }),
    ).toThrow(/PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS/);
    expect(() =>
      resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "999999",
      }),
    ).toThrow(/PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS/);
  });

  it("evaluates pending, age, and failed thresholds deterministically", () => {
    const policy = resolveAuditBackpressurePolicyFromEnv({
      PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
      PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "10",
      PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS: "120",
      PROOD_AUDIT_BACKPRESSURE_MAX_FAILED: "5",
    });

    const healthy = evaluateAuditBackpressure(
      {
        pending: 5,
        leased: 2,
        failed: 2,
        undelivered: 9,
        oldestUndeliveredOccurredAt: "2026-12-10T00:00:00.000Z",
        oldestUndeliveredAgeSeconds: 119,
      },
      policy,
      "2026-12-10T00:01:59.000Z",
    );
    expect(healthy.active).toBe(false);
    expect(healthy.reasons).toEqual([]);

    const multiBreach = evaluateAuditBackpressure(
      {
        pending: 6,
        leased: 2,
        failed: 5,
        undelivered: 13,
        oldestUndeliveredOccurredAt: "2026-12-10T00:00:00.000Z",
        oldestUndeliveredAgeSeconds: 120,
      },
      policy,
      "2026-12-10T00:02:00.000Z",
    );
    expect(multiBreach.active).toBe(true);
    expect(multiBreach.reasons).toEqual([
      "max_pending_exceeded",
      "max_age_exceeded",
      "max_failed_exceeded",
    ]);

    const modeOff = evaluateAuditBackpressure(
      {
        pending: 99,
        leased: 0,
        failed: 99,
        undelivered: 198,
        oldestUndeliveredOccurredAt: "2026-12-10T00:00:00.000Z",
        oldestUndeliveredAgeSeconds: 9999,
      },
      { ...policy, mode: "off" },
      "2026-12-10T00:02:00.000Z",
    );
    expect(modeOff.active).toBe(false);
    expect(modeOff.reasons).toEqual([]);
  });

  it("caches healthy/tripped probes within TTL, coalesces concurrent probes, and fails closed on probe errors without caching failures", async () => {
    let nowMs = Date.parse("2026-12-10T01:00:00.000Z");
    let undelivered = 0;
    let shouldFailProbe = false;
    let probeCalls = 0;

    const uow = {
      run: async () => {
        throw new Error("should use runReadOnly");
      },
      runReadOnly: async <T>(
        fn: (repos: {
          outbox: {
            getUndeliveredBacklogStats: () => Promise<{
              pending: number;
              leased: number;
              failed: number;
              undelivered: number;
              oldestUndeliveredOccurredAt: string | null;
              oldestUndeliveredAgeSeconds: number | null;
            }>;
          };
        }) => Promise<T>,
      ): Promise<T> => {
        probeCalls += 1;
        await Promise.resolve();
        if (shouldFailProbe) {
          throw new Error("DB connection lost");
        }
        return fn({
          outbox: {
            getUndeliveredBacklogStats: async () => ({
              pending: undelivered,
              leased: 0,
              failed: 0,
              undelivered,
              oldestUndeliveredOccurredAt:
                undelivered > 0 ? new Date(nowMs - 10_000).toISOString() : null,
              oldestUndeliveredAgeSeconds: undelivered > 0 ? 10 : null,
            }),
          },
        });
      },
    } as unknown as UnitOfWork;

    const guard = createAuditBackpressureGuard({
      uow,
      clock: { now: () => new Date(nowMs) },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "5",
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "2000",
        PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS: "45",
      }),
    });

    // Coalesces 4 concurrent callers into 1 DB probe
    const concurrent = await Promise.all([
      guard.assertAllowed("task.delete"),
      guard.assertAllowed("project.delete"),
      guard.assertAllowed("attachment.delete"),
      guard.assertAllowed("note.delete"),
    ]);
    expect(concurrent).toEqual([null, null, null, null]);
    expect(probeCalls).toBe(1);

    // Within 2000ms cache TTL: stays cached
    nowMs += 1_000;
    undelivered = 10;
    expect(await guard.assertAllowed("task.delete")).toBeNull();
    expect(probeCalls).toBe(1);

    // After cache TTL expires -> trips Capacity-Stop and increments rejectedCount
    nowMs += 1_100;
    const blocked1 = await guard.assertAllowed("workspace.member.remove");
    expect(blocked1?.status).toBe(503);
    expect(blocked1?.code).toBe("AUDIT_BACKPRESSURE");
    expect(blocked1?.details).toMatchObject({
      operation: "workspace.member.remove",
      retryAfterSeconds: 45,
      reasons: ["max_pending_exceeded"],
      undelivered: 10,
    });
    expect(probeCalls).toBe(2);

    // Clock backward movement invalidates stale cache safely
    undelivered = 0;
    nowMs -= 5_000;
    expect(await guard.assertAllowed("task.delete")).toBeNull();
    expect(probeCalls).toBe(3);

    // DB probe failure triggers fail-closed 503 WITHOUT caching the failure
    nowMs += 3_000;
    shouldFailProbe = true;
    const failedProbe = await guard.assertAllowed("ai.settings.update");
    expect(failedProbe?.status).toBe(503);
    expect(failedProbe?.details?.reasons).toEqual(["probe_failed"]);

    shouldFailProbe = false;
    expect(await guard.assertAllowed("ai.settings.update")).toBeNull();

    const status = await guard.getStatus();
    expect(status.rejectedCount).toBe(2);
  });

  it("prevents an in-flight pre-drain probe from repopulating cache after invalidateCache()", async () => {
    const nowMs = Date.parse("2026-12-10T01:30:00.000Z");
    let releaseFirstProbe!: () => void;
    let firstProbe = true;

    const uow = {
      runReadOnly: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> => {
        const isFirst = firstProbe;
        firstProbe = false;
        if (isFirst) {
          await new Promise<void>((resolve) => {
            releaseFirstProbe = resolve;
          });
        }
        return fn({
          outbox: {
            getUndeliveredBacklogStats: async () => ({
              pending: isFirst ? 50 : 0,
              leased: 0,
              failed: 0,
              undelivered: isFirst ? 50 : 0,
              oldestUndeliveredOccurredAt: isFirst
                ? new Date(nowMs - 5_000).toISOString()
                : null,
              oldestUndeliveredAgeSeconds: isFirst ? 5 : null,
            }),
          },
        });
      },
      run: async () => {
        throw new Error("unused");
      },
    } as unknown as UnitOfWork;

    const guard = createAuditBackpressureGuard({
      uow,
      clock: { now: () => new Date(nowMs) },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "10",
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "5000",
      }),
    });

    const slowStaleStatus = guard.getStatus();
    await Promise.resolve();
    // Simulate worker finishing drain & invalidating cache while first probe is still mid-flight
    guard.invalidateCache();
    const freshStatus = await guard.getStatus();
    expect(freshStatus.active).toBe(false);

    releaseFirstProbe();
    await slowStaleStatus;

    // Cache must NOT have been overwritten by the pre-invalidation stale probe
    const afterStatus = await guard.getStatus();
    expect(afterStatus.active).toBe(false);
  });

  it("blocks destructive MCP tools when backpressure is active without touching outbox", async () => {
    const now = new Date("2026-12-10T02:00:00.000Z");
    const outboxAppend = vi.fn(async () => {
      throw new Error("should not append outbox");
    });

    const uow = {
      runReadOnly: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
        fn({
          instanceSettings: { mcpPolicy: async () => ({ enabled: true, clients: ["client_1", "client_2", "cli_1"] }) },
          outbox: {
            getUndeliveredBacklogStats: async () => ({
              pending: 25,
              leased: 0,
              failed: 0,
              undelivered: 25,
              oldestUndeliveredOccurredAt: "2026-12-10T01:00:00.000Z",
              oldestUndeliveredAgeSeconds: 3600,
            }),
          },
        }),
      run: async () => {
        throw new Error("destructive tool must not open write tx during backpressure");
      },
    } as unknown as UnitOfWork;

    const guard = createAuditBackpressureGuard({
      uow,
      clock: { now: () => now },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "10",
      }),
    });

    const registry = createProodMcpToolRegistry({
      resource: "https://prood.example.com/mcp",
      tokenVerifier: {} as McpTokenVerifier,
      uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => now },
      auditBackpressure: guard,
      onAuthFailure: undefined,
    });
    void outboxAppend;

    const deleteTool = registry.tools.find(
      (t) => t.meta.name === "delete_project_section",
    );
    expect(deleteTool).toBeTruthy();

    await expect(
      deleteTool!.execute(
        {
          workspaceId: "wks_01hzzzzzzzzzzzzzzzzzzzzzz",
          projectId: "prj_01hzzzzzzzzzzzzzzzzzzzzzz",
          sectionId: "sec_01hzzzzzzzzzzzzzzzzzzzzzz",
        },
        {
          authProvider: "better-auth",
          subject: "usr_sub_1",
          clientId: "cli_1",
          scopes: [MCP_WRITE_SCOPE],
          audience: "https://prood.example.com/mcp",
          expiresAt: Math.floor(now.getTime() / 1000) + 300,
          issuer: "https://prood.example.com",
        },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "AUDIT_BACKPRESSURE",
      messageKey: "error.auditBackpressure",
    });
  });

  it("rejects non-decimal numeric literals in env config and fails closed on missing stats methods (Hardening-5Cb)", async () => {
    for (const bad of ["0x10", "1e3", "+5", "10.0", "1_000", "-1"]) {
      expect(() =>
        resolveAuditBackpressurePolicyFromEnv({
          PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: bad,
        }),
      ).toThrow(RangeError);
    }

    const uowMissingStats = {
      runReadOnly: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
        fn({ outbox: {} }),
      run: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
        fn({ outbox: {} }),
    } as unknown as UnitOfWork;

    const guard = createAuditBackpressureGuard({
      uow: uowMissingStats,
      clock: { now: () => new Date("2026-12-10T03:00:00.000Z") },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
      }),
    });

    const denied = await guard.assertAllowed("approval.delegate");
    expect(denied?.status).toBe(503);
    expect(denied?.details?.reasons).toEqual(["probe_failed"]);
  });

  it("keeps newer cached probe result when an older-timestamped probe finishes later (Hardening-5Cb)", async () => {
    let nowMs = Date.parse("2026-12-10T03:10:00.000Z");
    let resolveSlowOldProbe!: () => void;

    const uow = {
      runReadOnly: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
        fn({
          outbox: {
            getUndeliveredBacklogStats: async () => ({
              pending: 0,
              leased: 0,
              failed: 0,
              undelivered: 0,
              oldestUndeliveredOccurredAt: null,
              oldestUndeliveredAgeSeconds: null,
            }),
          },
        }),
      run: async () => {
        throw new Error("unused");
      },
    } as unknown as UnitOfWork;

    const guard = createAuditBackpressureGuard({
      uow,
      clock: { now: () => new Date(nowMs) },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "5",
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "5000",
      }),
    });

    const olderProbe = guard.getStatus({
      outbox: {
        getUndeliveredBacklogStats: async () => {
          await new Promise<void>((r) => {
            resolveSlowOldProbe = r;
          });
          return {
            pending: 99,
            leased: 0,
            failed: 0,
            undelivered: 99,
            oldestUndeliveredOccurredAt: null,
            oldestUndeliveredAgeSeconds: null,
          };
        },
      } as never,
    });
    await Promise.resolve();

    nowMs += 100;
    const newerStatus = await guard.getStatus({ bypassCache: true });
    expect(newerStatus.active).toBe(false);

    resolveSlowOldProbe();
    await olderProbe;

    const cachedAfter = await guard.getStatus();
    expect(cachedAfter.active).toBe(false);
  });

  it("uses synchronous worker.getHealth() on /healthz and invalidates cache on terminal markRetry (Hardening-5Cb)", async () => {
    const getMetricsSpy = vi.fn(async () => {
      throw new Error("/healthz must not query DB via getMetrics()");
    });
    const fakeWorker = {
      workerId: "wrk_sync_health",
      start: async () => undefined,
      stop: async () => undefined,
      runOutboxBatchOnce: async () => 0,
      runAutomationOnce: async () => false,
      runRetentionOnce: async () => ({
        realtimeEventsDeleted: 0,
        outboxEventsDeleted: 0,
        automationDeliveriesDeleted: 0,
        emailNotificationsDeleted: 0,
        auditLogsDeleted: 0,
      }),
      runAttachmentGcOnce: async () => null,
      runApprovalExpiryOnce: async () => 0,
      runSchedulesOnce: async () => 0,
      runEmailNotificationsOnce: async () => ({
        digestedCount: 0,
        dispatchedCount: 0,
        failedCount: 0,
      }),
      getHealth: () => ({
        ok: true,
        workerId: "wrk_sync_health",
        running: true,
        lastError: null,
      }),
      getMetrics: getMetricsSpy,
    };

    const server = await startWorkerMetricsServer({
      worker: fakeWorker as never,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const healthRes = await fetch(`${server.url}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({
        ok: true,
        workerId: "wrk_sync_health",
        running: true,
        lastError: null,
      });
      expect(getMetricsSpy).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }

    const invalidateCache = vi.fn();
    const event: OutboxEventRecord = {
      id: "out_1" as never,
      eventId: "evt_1" as never,
      schemaVersion: 1,
      workspaceId: "wks_1" as WorkspaceId,
      projectId: null,
      eventType: "task.created",
      action: "task.create",
      outcome: "succeeded",
      actorUserId: "usr_1" as UserId,
      actorType: "user",
      channel: "web",
      targetType: "task",
      targetId: "tsk_1",
      reasonCode: null,
      payload: {},
      occurredAt: "2026-12-10T03:00:00.000Z",
      deliveryStatus: "leased",
      attempts: 1,
      nextAttemptAt: "2026-12-10T03:00:00.000Z",
      leaseOwner: "wrk_term",
      leaseExpiresAt: "2026-12-10T03:05:00.000Z",
      lastError: null,
      deliveredAt: null,
      createdAt: "2026-12-10T03:00:00.000Z",
    };
    let claimedOnce = false;
    const worker = createProodWorker({
      workerId: "wrk_term",
      clock: { now: () => new Date("2026-12-10T03:00:00.000Z") },
      uow: {
        run: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
          fn({
            outbox: {
              claimNext: async () => {
                if (claimedOnce) return [];
                claimedOnce = true;
                return [event];
              },
              markRetry: async () => true,
            },
          }),
      } as unknown as UnitOfWork,
      auditBackpressure: {
        invalidateCache,
      } as never,
      outboxDispatcher: async () => {
        throw new RetracedDispatchError("Bad request", {
          retryable: false,
          statusCode: 400,
        });
      },
    });
    const claimedCount = await worker.runOutboxBatchOnce();
    expect(claimedCount).toBe(1);
    expect(invalidateCache).toHaveBeenCalledTimes(1);
  });

  it("returns retryable from host command port apply under active backpressure without mutating (Hardening-5Cb)", async () => {
    const workspaceId = "wks_01hzzzzzzzzzzzzzzzzzzzzzz" as WorkspaceId;
    const guard = createAuditBackpressureGuard({
      uow: {
        runReadOnly: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
          fn({
            outbox: {
              getUndeliveredBacklogStats: async () => ({
                pending: 50,
                leased: 0,
                failed: 0,
                undelivered: 50,
                oldestUndeliveredOccurredAt: "2026-12-10T00:00:00.000Z",
                oldestUndeliveredAgeSeconds: 1800,
              }),
            },
          }),
        run: async () => {
          throw new Error("unused");
        },
      } as unknown as UnitOfWork,
      clock: { now: () => new Date("2026-12-10T03:20:00.000Z") },
      policy: resolveAuditBackpressurePolicyFromEnv({
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "5",
      }),
    });

    const saveResult = vi.fn();
    const approvals = createWorkflowApprovalUseCases({
      uow: {
        run: async <T>(fn: (repos: unknown) => Promise<T>): Promise<T> =>
          fn({
            workspaces: {
              findById: async () => ({ id: workspaceId, name: "WS" }),
            },
            workflowCommands: {
              findResult: async () => null,
              saveResult,
            },
            approvalOperations: {
              findByWorkspaceAndIdForUpdate: async () => ({
                id: "aop_01hzzzzzzzzzzzzzzzzzzzzzz",
                workspaceId,
                operationType: "change_set",
                requesterUserId: "usr_01hzzzzzzzzzzzzzzzzzzzzzz",
                immutableSnapshotRef: "aps_1",
              }),
            },
            memberships: {
              findByWorkspaceAndUser: async () => ({
                workspaceId,
                userId: "usr_01hzzzzzzzzzzzzzzzzzzzzzz",
                role: "admin",
              }),
            },
            outbox: {
              getUndeliveredBacklogStats: async () => ({
                pending: 50,
                leased: 0,
                failed: 0,
                undelivered: 50,
                oldestUndeliveredOccurredAt: "2026-12-10T00:00:00.000Z",
                oldestUndeliveredAgeSeconds: 1800,
              }),
            },
          }),
      } as unknown as UnitOfWork,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date("2026-12-10T03:20:00.000Z") },
      auditBackpressure: guard,
    });

    const port = approvals.createHostCommandPort(workspaceId);
    const outcome = await port.execute(
      {
        type: "apply",
        commandId: "cmd_01hzzzzzzzzzzzzzzzzzzzzzz",
        operationId: "aop_01hzzzzzzzzzzzzzzzzzzzzzz",
        input: {},
      },
      new AbortController().signal,
    );
    expect(outcome).toEqual({ status: "retryable" });
    expect(saveResult).not.toHaveBeenCalled();
  });
});
