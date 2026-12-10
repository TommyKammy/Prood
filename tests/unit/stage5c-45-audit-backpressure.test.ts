import { describe, expect, it, vi } from "vitest";
import {
  createAuditBackpressureGuard,
  createSystemIdGenerator,
  DEFAULT_AUDIT_BACKPRESSURE_CACHE_TTL_MS,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_FAILED,
  DEFAULT_AUDIT_BACKPRESSURE_MAX_PENDING,
  DEFAULT_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS,
  evaluateAuditBackpressure,
  resolveAuditBackpressurePolicyFromEnv,
  type McpTokenVerifier,
  type UnitOfWork,
} from "@prood/application";
import { MCP_WRITE_SCOPE } from "@prood/contracts";
import { createProodMcpToolRegistry } from "@prood/integration-mcp-sdk";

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
});
