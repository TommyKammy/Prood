import { checkEvidence } from "../control-evidence.js";
import { describe, expect, it, vi } from "vitest";
import {
  createRetentionPurgeUseCase,
  type AutomationRepository,
  type Clock,
  type Delivery,
  type OutboxEventRecord,
  type OutboxRepository,
  type PublishedRuleRepository,
  type RealtimeEventsRepository,
  type ScheduledJobRepository,
  type TransactionRepositories,
  type UnitOfWork,
} from "@prood/application";
import type {
  EventId,
  OutboxId,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createDraflowHttpDispatcher,
  createProodWorker,
  DEFAULT_MAX_OUTBOX_ATTEMPTS,
  DEFAULT_MAX_RETRY_DELAY_MS,
  DraflowDispatchError,
  resolvePostgresTxidGuardMode as resolveWorkerTxidGuardMode,
  resolveWorkerOutboxRetryOptions,
} from "@prood/worker";
import {
  resolveEmbeddedWorkerEnabled,
  resolvePostgresTxidGuardMode,
  runRestoreCli,
  shutdownServerResources,
} from "@prood/server";

const NOW = "2026-11-30T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function fixedClock(nowMs = NOW_MS): Clock {
  return { now: () => new Date(nowMs) };
}

function makeOutboxEvent(
  id: string,
  attempts: number,
  overrides: Partial<OutboxEventRecord> = {},
): OutboxEventRecord {
  return {
    id: id as OutboxId,
    eventId: `evt_${id}` as EventId,
    schemaVersion: 1,
    workspaceId: null,
    projectId: null,
    eventType: "task.created",
    action: "task.create",
    outcome: "succeeded",
    actorUserId: null,
    actorType: "system",
    channel: "system",
    targetType: "task",
    targetId: null,
    reasonCode: null,
    payload: {},
    occurredAt: NOW,
    deliveryStatus: "leased",
    attempts,
    leaseOwner: "wrk_a",
    leaseExpiresAt: new Date(NOW_MS + 30_000).toISOString(),
    nextAttemptAt: NOW,
    deliveredAt: null,
    lastError: null,
    createdAt: NOW,
    ...overrides,
  };
}

function makeDelivery(
  event: string,
  overrides: Partial<Delivery> = {},
): Delivery {
  return {
    organization: "wks_00000000000000000000000000" as WorkspaceId,
    project: "prj_00000000000000000000000000" as ProjectId,
    event,
    rule: "rule-1",
    revision: 1,
    proposal: {
      task: "tsk_00000000000000000000000000" as TaskPublicId,
      version: 1,
      fields: { statusId: null, assigneeId: null },
      origin: null,
      delegate: "usr_00000000000000000000000000" as UserId,
      delegation: 1,
      definition: {
        when: "manual",
        action: { field: "assigneeId", value: null },
      },
      ancestry: ["rule-1"],
      cause: null,
    },
    ...overrides,
  };
}

interface FakeRepoOverrides {
  outbox?: Partial<OutboxRepository>;
  automation?: Partial<AutomationRepository>;
  realtimeEvents?: Partial<RealtimeEventsRepository>;
  schedules?: Partial<ScheduledJobRepository>;
}

function createFakeRepos(overrides: FakeRepoOverrides = {}): TransactionRepositories {
  const outbox: OutboxRepository = {
    append: async () => {
      throw new Error("outbox.append is not stubbed");
    },
    listByWorkspace: async () => [],
    listAll: async () => [],
    ...overrides.outbox,
  };
  const automation: AutomationRepository = {
    lockOperation: async () => {},
    routed: async () => [],
    members: async () => [],
    events: async () => [],
    aggregateTransition: async () => null,
    operationRun: async () => null,
    receipt: async () => null,
    record: async () => {},
    decide: async () => false,
    confirmed: async () => null,
    rules: async () => [],
    save: async () => false,
    enqueue: async () => {},
    claim: async () => null,
    confirm: async () => false,
    intent: async () => null,
    firstCheck: async () => false,
    lookup: async () => null,
    ...overrides.automation,
  };
  const realtimeEvents: RealtimeEventsRepository = {
    append: async () => {
      throw new Error("realtimeEvents.append is not stubbed");
    },
    readSnapshotState: async (workspaceId) => ({
      driver: "sqlite",
      xmin: "0",
      xmax: "0",
      maxSeq: 0,
      activeXips: [],
      retention: { prunedThroughTxid: "0", prunedThroughSeq: 0, epoch: "epc_test" },
    }),
    listAfterPosition: async () => ({
      snapshot: {
        driver: "sqlite",
        xmin: "0",
        xmax: "0",
        maxSeq: 0,
        activeXips: [],
        retention: { prunedThroughTxid: "0", prunedThroughSeq: 0, epoch: "epc_test" },
      },
      events: [],
    }),
    prune: async () => ({
      deletedCount: 0,
      prunedThroughTxid: "0",
      prunedThroughSeq: 0,
    }),
    rotateEpoch: async () => {},
    ...overrides.realtimeEvents,
  };

  const schedules: ScheduledJobRepository = {
    create: async () => {
      throw new Error("schedules.create is not stubbed");
    },
    findById: async () => null,
    findByIdForUpdate: async () => null,
    findByProjectAndName: async () => null,
    listByProject: async () => [],
    listEnabledByWorkspaceForUpdate: async () => [],
    updateWithVersion: async () => ({ ok: false, reason: "NOT_FOUND" }),
    deleteById: async () => false,
    claimNextDueJob: async () => null,
    finishJobLease: async () => true,
    releaseJobLease: async () => true,
    insertRunSlotIfAbsent: async () => null,
    updateRunResult: async () => {},
    listRunsByJob: async () => [],
    getStats: async () => ({
      oldestDueAgeSeconds: null,
      total: 0,
      enabled: 0,
      due: 0,
      leased: 0,
      expiredLeases: 0,
    }),
    ...overrides.schedules,
  };

  const publishedRules: PublishedRuleRepository = {
    lockForPublish: async () => {},
    insertIfAbsent: async () => null,
    findByWorkspaceAndKey: async () => null,
    findLatestByWorkspaceAndRuleId: async () => null,
    listByWorkspaceAndRuleId: async () => [],
  };

  return {
    driver: "sqlite",
    outbox,
    automation,
    realtimeEvents,
    schedules,
    publishedRules,
  } as unknown as TransactionRepositories;
}

function createFakeUow(repos: TransactionRepositories): UnitOfWork {
  return {
    run: (fn) => fn(repos),
    runReadOnly: (fn) => fn(repos),
  };
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("createProodWorker (unit)", () => {
  it.each([false, true])("schedules retention only when enabled and stops it on shutdown (%s)", async enabled => {
    vi.useFakeTimers();
    const recover = vi.fn(async () => {});
    const purge = vi.fn(async () => 0);
    const worker = createProodWorker({
      uow: createFakeUow(createFakeRepos({
        outbox: { purgeDeliveredBefore: purge },
        automation: {
          purgeUnconfirmedBefore: async () => 0,
          purgeReceiptsBefore: async () => ({ deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 }),
        },
        realtimeEvents: { prune: async () => ({ deletedCount: 0, prunedThroughTxid: "0", prunedThroughSeq: 0 }) },
      })),
      recoverWorkerJobs: recover, retentionEnabled: enabled, retentionIntervalMs: 1000,
      schedulesEnabled: false, approvalExpiryEnabled: false, dueSoonEnabled: false,
    });
    try {
      await worker.start();
      await vi.advanceTimersByTimeAsync(2000);
      expect(recover).toHaveBeenCalledTimes(enabled ? 2 : 0);
      if (enabled) expect(purge).toHaveBeenCalledTimes(2);
      else checkEvidence("stop", "retention-disabled", purge.mock.calls.length, n => n + 1, n => expect(n).toBe(0));
      await worker.stop();
      await vi.advanceTimersByTimeAsync(2000);
      expect(recover).toHaveBeenCalledTimes(enabled ? 2 : 0);
      checkEvidence("stop", "retention-stopped", purge.mock.calls.length, n => n + 1, n => expect(n).toBe(enabled ? 2 : 0));
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("tracks a blocked poll independently of health, empty queues and restart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => { resume = resolve; });
    const worker = createProodWorker({
      uow: createFakeUow(createFakeRepos({
        outbox: { claimNext: async () => { await blocked; return []; } },
      })),
      outboxDispatcher: async () => {},
      approvalExpiryEnabled: false, schedulesEnabled: false,
      dueSoonEnabled: false, retentionEnabled: false, pollIntervalMs: 5000,
    });
    try {
      expect(worker.getHealth().poll?.overdueSeconds).toBeNull();
      await worker.start();
      await vi.advanceTimersByTimeAsync(3200);
      expect(worker.getHealth()).toMatchObject({
        ok: true, poll: { lastCompletedAt: null, overdueSeconds: 3, intervalMs: 5000,
          enabled: { outbox: true, schedules: false, automation: false, email: false } },
      });
      expect((await worker.getMetrics()).poll).toEqual(worker.getHealth().poll);
      resume();
      await vi.advanceTimersByTimeAsync(4999);
      expect(worker.getHealth().poll).toMatchObject({
        lastCompletedAt: new Date(NOW_MS + 3200).toISOString(), overdueSeconds: 0,
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.getHealth().poll?.lastCompletedAt).toBe(new Date(NOW_MS + 8200).toISOString());
      await worker.stop();
      expect(worker.getHealth().poll?.overdueSeconds).toBeNull();
      await worker.start();
      expect(worker.getHealth().poll?.lastCompletedAt).toBeNull();
    } finally {
      resume();
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("runs the due-soon timer only when enabled and stops polling on shutdown", async () => {
    vi.useFakeTimers();
    try {
      for (const enabled of [false, true]) {
        const list = vi.fn(async () => []);
        const repos = { ...createFakeRepos(), taskFollowers: { ...createFakeRepos().taskFollowers,
          listAllWorkspaceTimezones: list } };
        const worker = createProodWorker({
          uow: createFakeUow(repos), dueSoonEnabled: enabled, dueSoonIntervalMs: 1000,
          retentionEnabled: false, approvalExpiryEnabled: false, schedulesEnabled: false,
        });
        try {
          await worker.start();
          await vi.advanceTimersByTimeAsync(2000);
          expect(list).toHaveBeenCalledTimes(enabled ? 2 : 0);
        } finally {
          await worker.stop();
        }
        await vi.advanceTimersByTimeAsync(2000);
        expect(list).toHaveBeenCalledTimes(enabled ? 2 : 0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("signals failed exports, staleness at 15 minutes and recovery on retry", async () => {
    vi.useFakeTimers();
    const write = vi.fn(async () => new Date().toISOString());
    const worker = createProodWorker({ uow: createFakeUow(createFakeRepos()), clock: fixedClock(),
      recoveryExport: write, pollIntervalMs: 3600000, retentionEnabled: false, dueSoonEnabled: false });
    try {
      await worker.start();
      expect(worker.getHealth().ok).toBe(true);
      write.mockRejectedValueOnce(new Error("no storage"));
      await vi.advanceTimersByTimeAsync(600000);
      expect(worker.getHealth().ok).toBe(false);
      expect((await worker.getMetrics()).recoveryExport).toMatchObject({ failed: true, stale: false });
      await vi.advanceTimersByTimeAsync(300000);
      expect((await worker.getMetrics()).recoveryExport?.stale).toBe(true);
      await vi.advanceTimersByTimeAsync(300000);
      expect(worker.getHealth().ok).toBe(true);
      expect(write).toHaveBeenCalledTimes(3);
      await worker.stop();
      await vi.advanceTimersByTimeAsync(600000);
      expect(write).toHaveBeenCalledTimes(3);
    } finally {
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("never claims outbox or automation rows when the dispatchers are not configured", async () => {
    const claimNext = vi.fn(async () => []);
    const claimAny = vi.fn(async () => null);
    const uow = createFakeUow(
      createFakeRepos({
        outbox: { claimNext },
        automation: { claimAny },
      }),
    );
    const worker = createProodWorker({ uow, clock: fixedClock() });

    await expect(worker.runOutboxBatchOnce()).resolves.toBe(0);
    await expect(worker.runAutomationOnce()).resolves.toBe(false);
    expect(claimNext).not.toHaveBeenCalled();
    expect(claimAny).not.toHaveBeenCalled();

    const metrics = await worker.getMetrics();
    expect(metrics.outbox).toBeNull();
    expect(metrics.automation).toBeNull();
    expect(metrics.counters.outboxClaimed).toBe(0);
    expect(metrics.counters.automationClaimed).toBe(0);
  });

  it("applies exponential backoff with a cap and marks terminal failures when maxOutboxAttempts is reached", async () => {
    const attempts = [1, 2, 3, 4, 5];
    const events = attempts.map((attempt) =>
      makeOutboxEvent(`out_${attempt}`, attempt, {
        eventId: `evt_${attempt}` as EventId,
      }),
    );
    const claimNext = vi.fn(async () => {
      const next = events.shift();
      return next ? [next] : [];
    });
    const markRetry = vi.fn(
      async (_input: { id: OutboxId; nextAttemptAt: string; terminal?: boolean }) =>
        true,
    );
    const markDelivered = vi.fn(async () => true);
    const getQueueStats = vi.fn(async () => ({
      pending: 0,
      leased: 0,
      expiredLeases: 0,
      failed: 1,
      delivered: 0,
    }));
    const uow = createFakeUow(
      createFakeRepos({
        outbox: { claimNext, markRetry, markDelivered, getQueueStats },
      }),
    );
    const worker = createProodWorker({
      uow,
      clock: fixedClock(),
      outboxDispatcher: async () => {
        throw new Error("retraced unavailable");
      },
      maxOutboxAttempts: 5,
      retryBaseDelayMs: 1000,
      maxRetryDelayMs: 4000,
      onError: () => {},
    });

    for (let i = 0; i < 6; i += 1) {
      await worker.runOutboxBatchOnce();
    }

    expect(markDelivered).not.toHaveBeenCalled();
    expect(markRetry).toHaveBeenCalledTimes(5);
    const retries = markRetry.mock.calls.map(([input]) => input);
    expect(retries.map((entry) => entry.terminal)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(retries.map((entry) => entry.nextAttemptAt)).toEqual([
      new Date(NOW_MS + 1000).toISOString(),
      new Date(NOW_MS + 2000).toISOString(),
      new Date(NOW_MS + 4000).toISOString(),
      new Date(NOW_MS + 4000).toISOString(),
      new Date(NOW_MS + 4000).toISOString(),
    ]);

    const metrics = await worker.getMetrics();
    expect(metrics.counters.outboxClaimed).toBe(5);
    expect(metrics.counters.outboxFailed).toBe(5);
    expect(metrics.counters.outboxDelivered).toBe(0);
    expect(metrics.outbox?.failed).toBe(1);
    expect(metrics.lastError).toEqual({
      phase: "outbox",
      message: "retraced unavailable",
    });
  });

  it("stop() waits for an in-flight tick to finish before resolving", async () => {
    let releaseClaim: (() => void) | undefined;
    const claimGate = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    let claimStartedResolve: (() => void) | undefined;
    const claimStarted = new Promise<void>((resolve) => {
      claimStartedResolve = resolve;
    });
    let claimCalls = 0;
    const claimNext = vi.fn(async () => {
      claimCalls += 1;
      claimStartedResolve?.();
      await claimGate;
      return [makeOutboxEvent("out_1", 1)];
    });
    const markDelivered = vi.fn(async () => true);
    const uow = createFakeUow(
      createFakeRepos({ outbox: { claimNext, markDelivered } }),
    );
    const worker = createProodWorker({
      uow,
      clock: fixedClock(),
      pollIntervalMs: 5,
      outboxDispatcher: async () => {},
      onError: () => {},
    });

    await worker.start();
    await claimStarted;

    let stopped = false;
    const stopPromise = worker.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);

    releaseClaim?.();
    await stopPromise;
    expect(stopped).toBe(true);
    expect(markDelivered).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(claimCalls).toBe(1);
    const metrics = await worker.getMetrics();
    expect(metrics.running).toBe(false);
  });

  it("refreshes expiring outbox batch leases before dispatch and skips lost leases without sending duplicates", async () => {
    let nowMs = NOW_MS;
    const clock = { now: () => new Date(nowMs) };
    const leaseExpiresAt = new Date(NOW_MS + 10_000).toISOString();
    const batch = [
      makeOutboxEvent("out_b1", 1, {
        eventId: "evt_b1" as EventId,
        deliveryStatus: "leased",
        leaseOwner: "wrk_batch",
        leaseExpiresAt,
      }),
      makeOutboxEvent("out_b2", 1, {
        eventId: "evt_b2" as EventId,
        deliveryStatus: "leased",
        leaseOwner: "wrk_batch",
        leaseExpiresAt,
      }),
      makeOutboxEvent("out_b3", 1, {
        eventId: "evt_b3" as EventId,
        deliveryStatus: "leased",
        leaseOwner: "wrk_batch",
        leaseExpiresAt,
      }),
    ];
    const claimNext = vi.fn(async () => batch);
    const renewLease = vi.fn(async (input: { id: OutboxId }) => input.id === "out_b2");
    const markDelivered = vi.fn(async () => true);
    const dispatched: string[] = [];
    const uow = createFakeUow(
      createFakeRepos({
        outbox: { claimNext, renewLease, markDelivered },
      }),
    );
    const worker = createProodWorker({
      uow,
      workerId: "wrk_batch",
      clock,
      leaseMs: 10_000,
      outboxDispatcher: async (event) => {
        dispatched.push(event.id);
        if (event.id === "out_b1") {
          // Simulate slow first dispatch crossing half the lease window.
          nowMs += 6_000;
        }
      },
      onError: () => {},
    });

    await expect(worker.runOutboxBatchOnce()).resolves.toBe(3);
    expect(renewLease).toHaveBeenCalledTimes(2);
    expect(renewLease.mock.calls.map(([input]) => input.id)).toEqual([
      "out_b2",
      "out_b3",
    ]);
    expect(dispatched).toEqual(["out_b1", "out_b2"]);
    expect(markDelivered).toHaveBeenCalledTimes(2);
    const metrics = await worker.getMetrics();
    expect(metrics.counters.outboxDelivered).toBe(2);
    expect(metrics.counters.outboxLeaseLost).toBe(1);
  });

  it("releases a transient automation failure so another worker can claim and confirm it", async () => {
    const delivery = makeDelivery("evt_auto_1");
    let pending: Delivery | null = delivery;
    const claimAny = vi.fn(async () => {
      const next = pending;
      pending = null;
      return next;
    });
    const releaseLease = vi.fn(
      async (
        _delivery: Delivery,
        _token: string,
        _nextAttemptAt?: string | null,
      ) => {
        pending = delivery;
        return true;
      },
    );
    const failLease = vi.fn(
      async (_delivery: Delivery, _token: string, _reason: string) => true,
    );
    const confirm = vi.fn(async () => true);
    const uow = createFakeUow(
      createFakeRepos({
        automation: { claimAny, releaseLease, failLease, confirm },
      }),
    );

    const failingWorker = createProodWorker({
      uow,
      clock: fixedClock(),
      retryBaseDelayMs: 2500,
      automationDispatcher: async () => {
        throw new Error("draflow 503");
      },
      onError: () => {},
    });
    await expect(failingWorker.runAutomationOnce()).resolves.toBe(false);
    expect(claimAny).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease.mock.calls[0]?.[2]).toBe(
      new Date(NOW_MS + 2500).toISOString(),
    );
    expect(failLease).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();

    const terminalWorker = createProodWorker({
      uow,
      clock: fixedClock(),
      automationDispatcher: async () => {
        throw new DraflowDispatchError("invalid payload", {
          retryable: false,
          status: 422,
          code: "DRAFLOW_TERMINAL",
        });
      },
      onError: () => {},
    });
    await expect(terminalWorker.runAutomationOnce()).resolves.toBe(false);
    expect(failLease).toHaveBeenCalledTimes(1);
    expect(failLease.mock.calls[0]?.[2]).toContain("dispatch_failed:");

    pending = delivery;
    const succeedingWorker = createProodWorker({
      uow,
      clock: fixedClock(),
      automationDispatcher: async () => "run_durable_1",
      onError: () => {},
    });
    await expect(succeedingWorker.runAutomationOnce()).resolves.toBe(true);
    expect(claimAny).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("createDraflowHttpDispatcher (unit)", () => {
  it("POSTs Authorization + JSON to /api/v1/prood/deliveries and returns the run id", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const dispatcher = createDraflowHttpDispatcher({
      baseUrl: "http://draflow.test/",
      serviceToken: "  service-token  ",
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ run: "run_abc123" }), {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const delivery = makeDelivery("evt_http_1");
    await expect(dispatcher(delivery)).resolves.toBe("run_abc123");
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe("http://draflow.test/api/v1/prood/deliveries");
    expect(init.method).toBe("POST");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe("Bearer service-token");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual(delivery);
    expect(headers.get("idempotency-key")).toBe("abe2e539a5893ed38693edb87afe1c424c9710beb6ccb58908f3845bdda9483e");
    await dispatcher({ ...delivery, revision: 2 });
    await dispatcher({ ...delivery, rule: "different" });
    expect(new Headers(calls[1]!.init.headers).get("idempotency-key")).toBe(headers.get("idempotency-key"));
    expect(new Headers(calls[2]!.init.headers).get("idempotency-key")).not.toBe(headers.get("idempotency-key"));
  });

  it.each(["OK", "<html>error</html>", '{"accepted":false,"runId":"run"}',
    '{"run":"a","receipt":{"runId":"b"}}', '{"deliveryId":"wrong","runId":"a"}'])(
    "requires an unambiguous receipt on HTTP success (%s)", async body => {
      const dispatch = createDraflowHttpDispatcher({
        baseUrl: "https://bridge.test", serviceToken: "token", fetch: async () => new Response(body),
      });
      await expect(dispatch(makeDelivery("event"))).rejects.toMatchObject({ code: "DRAFLOW_MISSING_RECEIPT" });
    },
  );

  it("does not turn a content conflict into a capacity retry", async () => {
    const dispatch = createDraflowHttpDispatcher({
      baseUrl: "https://bridge.test", serviceToken: "token", fetch: async () => new Response("QueueFull", { status: 409 }),
    });
    await expect(dispatch(makeDelivery("event"))).rejects.toMatchObject({ retryable: false, status: 409 });
  });

  it("classifies retryable and terminal Draflow HTTP failures", async () => {
    const retryableCases: Array<{ status: number; body: string }> = [
      { status: 429, body: JSON.stringify({ error: "rate_limited" }) },
      { status: 503, body: JSON.stringify({ error: "QueueFull" }) },
      { status: 500, body: JSON.stringify({ error: "internal" }) },
    ];
    for (const entry of retryableCases) {
      const dispatcher = createDraflowHttpDispatcher({
        baseUrl: "http://draflow.test",
        serviceToken: "token",
        fetch: async () => new Response(entry.body, { status: entry.status }),
      });
      const error = await dispatcher(makeDelivery("evt_retry")).catch((e) => e);
      expect(error).toBeInstanceOf(DraflowDispatchError);
      expect(error.retryable).toBe(true);
      expect(error.status).toBe(entry.status);
      expect(error.code).toBe(entry.status === 500 ? "DRAFLOW_RETRYABLE" : "DRAFLOW_CAPACITY");
    }

    const terminalCases = [400, 401, 403, 422];
    for (const status of terminalCases) {
      const dispatcher = createDraflowHttpDispatcher({
        baseUrl: "http://draflow.test",
        serviceToken: "token",
        fetch: async () =>
          new Response(JSON.stringify({ error: "rejected" }), { status }),
      });
      const error = await dispatcher(makeDelivery("evt_terminal")).catch((e) => e);
      expect(error).toBeInstanceOf(DraflowDispatchError);
      expect(error.retryable).toBe(false);
      expect(error.status).toBe(status);
      expect(error.code).toBe("DRAFLOW_TERMINAL");
    }
  });

  it("maps timeouts and transport aborts to retryable DRAFLOW_TIMEOUT errors", async () => {
    const dispatcher = createDraflowHttpDispatcher({
      baseUrl: "http://draflow.test",
      serviceToken: "token",
      timeoutMs: 5,
      fetch: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    });
    const error = await dispatcher(makeDelivery("evt_timeout")).catch((e) => e);
    expect(error).toBeInstanceOf(DraflowDispatchError);
    expect(error.retryable).toBe(true);
    expect(error.code).toBe("DRAFLOW_TIMEOUT");
  });

  it("keeps the timeout active when headers resolve but response body reading stalls", async () => {
    let signalAborted = false;
    const dispatcher = createDraflowHttpDispatcher({
      baseUrl: "http://draflow.test",
      serviceToken: "token",
      timeoutMs: 25,
      fetch: async (_url, init) => {
        init.signal?.addEventListener("abort", () => {
          signalAborted = true;
        });
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"run":'));
            // Never close to simulate a stalled server after sending headers.
          },
        });
        return new Response(stalledBody, {
          status: 202,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const started = performance.now();
    const error = await dispatcher(makeDelivery("evt_stalled_body")).catch(
      (e) => e,
    );
    const elapsed = performance.now() - started;
    expect(error).toBeInstanceOf(DraflowDispatchError);
    expect(error.retryable).toBe(true);
    expect(error.code).toBe("DRAFLOW_TIMEOUT");
    expect(signalAborted).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("rejects invalid configuration and accepted responses without a durable run id", async () => {
    expect(() =>
      createDraflowHttpDispatcher({ baseUrl: "  ", serviceToken: "token" }),
    ).toThrow(/baseUrl must not be empty/);
    expect(() =>
      createDraflowHttpDispatcher({
        baseUrl: "ftp://draflow.test",
        serviceToken: "token",
      }),
    ).toThrow(/must use http\(s\)/);
    expect(() =>
      createDraflowHttpDispatcher({
        baseUrl: "not a url",
        serviceToken: "token",
      }),
    ).toThrow();
    expect(() =>
      createDraflowHttpDispatcher({
        baseUrl: "http://draflow.test",
        serviceToken: "   ",
      }),
    ).toThrow(/serviceToken must not be empty/);

    const missing = createDraflowHttpDispatcher({
      baseUrl: "http://draflow.test",
      serviceToken: "token",
      fetch: async () => new Response(JSON.stringify({ accepted: true }), { status: 200 }),
    });
    const error = await missing(makeDelivery("evt_missing")).catch((e) => e);
    expect(error).toBeInstanceOf(DraflowDispatchError);
    expect(error.retryable).toBe(true);
    expect(error.code).toBe("DRAFLOW_MISSING_RECEIPT");

    const nested = createDraflowHttpDispatcher({
      baseUrl: "http://draflow.test/",
      serviceToken: "token",
      fetch: async () =>
        new Response(JSON.stringify({ delivery: { runId: "run_nested_1" } }), {
          status: 200,
        }),
    });
    await expect(nested(makeDelivery("evt_nested"))).resolves.toBe("run_nested_1");
  });
});

describe("createRetentionPurgeUseCase (unit)", () => {
  it("computes each independent cutoff and runs steps in the documented safe order", async () => {
    const order: string[] = [];
    const received: Record<string, unknown> = {};
    const uow = createFakeUow(
      createFakeRepos({
        outbox: {
          purgeDeliveredBefore: async (beforeIso) => {
            order.push("outboxDelivered");
            received.outboxDelivered = beforeIso;
            return 3;
          },
        },
        automation: {
          purgeUnconfirmedBefore: async (beforeIso) => {
            order.push("automationUnconfirmed");
            received.automationUnconfirmed = beforeIso;
            return 2;
          },
          purgeReceiptsBefore: async (beforeIso) => {
            order.push("automationReceipts");
            received.automationReceipts = beforeIso;
            return { deletedReceipts: 1, deletedChecks: 2, deletedDeliveries: 3 };
          },
        },
        realtimeEvents: {
          prune: async (input) => {
            order.push("realtimeEvents");
            received.realtimeEvents = input;
            return {
              deletedCount: 4,
              prunedThroughTxid: "0",
              prunedThroughSeq: 4,
            };
          },
        },
      }),
    );
    const purge = createRetentionPurgeUseCase({
      uow,
      clock: fixedClock(),
      windows: {
        outboxDeliveredMs: 1_000,
        automationUnconfirmedMs: 2_000,
        automationReceiptsMs: 3_000,
        realtimeEventsMs: 4_000,
      },
    });

    const result = await purge.purge({ nowIso: NOW });
    expect(order).toEqual([
      "outboxDelivered",
      "automationUnconfirmed",
      "automationReceipts",
      "realtimeEvents",
    ]);
    expect(received.outboxDelivered).toBe(
      new Date(NOW_MS - 1_000).toISOString(),
    );
    expect(received.automationUnconfirmed).toBe(
      new Date(NOW_MS - 2_000).toISOString(),
    );
    expect(received.automationReceipts).toBe(
      new Date(NOW_MS - 3_000).toISOString(),
    );
    expect(received.realtimeEvents).toEqual({
      beforeCreatedAt: new Date(NOW_MS - 4_000).toISOString(),
      nowIso: NOW,
    });
    expect(result).toEqual({
      nowIso: NOW,
      outboxDeliveredPurged: 3,
      automationDeliveriesPurged: 2,
      automationReceipts: {
        deletedReceipts: 1,
        deletedChecks: 2,
        deletedDeliveries: 3,
      },
      realtimeEventsPurged: 4,
      emailNotificationsPurged: 0,
      scheduledJobRunsPurged: 0,
      aiExecutionLogsPurged: 0,
      aiProposalsPurged: 0,
      csvExportJobsPurged: 0,
      businessSnapshotsPurged: 0,
      workflowDeliveriesPurged: 0,
      taskRecurrenceRunsPurged: 0,
      githubWebhookDeliveriesPurged: 0,
      expiredAuth: {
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
      },
      timelineCursorsPurged: 0,
      inboxItemsPurged: 0,
      userRecentItemsPurged: 0,
      retentionAuditArchivePurged: 0,
      workerAuditPurged: 0,
    });
  });

  it("honours explicit cutoffs and rejects invalid windows", async () => {
    const uow = createFakeUow(createFakeRepos());
    const purge = createRetentionPurgeUseCase({
      uow,
      clock: fixedClock(),
      windows: { outboxDeliveredMs: -1 },
    });
    await expect(purge.purge({ nowIso: NOW })).rejects.toThrow(
      /Invalid retention window/,
    );

    const explicit = createRetentionPurgeUseCase({
      uow: createFakeUow(
        createFakeRepos({
          outbox: {
            purgeDeliveredBefore: async (beforeIso) => {
              expect(beforeIso).toBe("2026-10-01T00:00:00.000Z");
              return 1;
            },
          },
          automation: {
            purgeUnconfirmedBefore: async () => 0,
            purgeReceiptsBefore: async () => ({
              deletedReceipts: 0,
              deletedChecks: 0,
              deletedDeliveries: 0,
            }),
          },
          realtimeEvents: {
            prune: async () => ({
              deletedCount: 0,
              prunedThroughTxid: "0",
              prunedThroughSeq: 0,
            }),
          },
        }),
      ),
      clock: fixedClock(),
    });
    const result = await explicit.purge({
      nowIso: NOW,
      outboxDeliveredBefore: "2026-10-01T00:00:00.000Z",
      automationUnconfirmedBefore: "2026-10-01T00:00:00.000Z",
      automationReceiptsBefore: "2026-10-01T00:00:00.000Z",
      realtimeEventsBefore: "2026-10-01T00:00:00.000Z",
    });
    expect(result.outboxDeliveredPurged).toBe(1);
  });
});

describe("worker and restore environment guards (unit)", () => {
  it("validates PROOD_PG_TXID_GUARD_MODE in both server and worker entrypoints", () => {
    for (const resolve of [
      resolvePostgresTxidGuardMode,
      resolveWorkerTxidGuardMode,
    ]) {
      expect(resolve({})).toBe("refuse");
      expect(resolve({ PROOD_PG_TXID_GUARD_MODE: "   " })).toBe("refuse");
      expect(resolve({ PROOD_PG_TXID_GUARD_MODE: "refuse" })).toBe("refuse");
      expect(
        resolve({ PROOD_PG_TXID_GUARD_MODE: " auto-finalize " }),
      ).toBe("auto-finalize");
      expect(() =>
        resolve({ PROOD_PG_TXID_GUARD_MODE: "finalize-always" }),
      ).toThrow(/Invalid PROOD_PG_TXID_GUARD_MODE/);
    }
  });

  it("defaults the embedded worker to SQLite only and validates explicit overrides", () => {
    expect(resolveEmbeddedWorkerEnabled("sqlite", {})).toBe(true);
    expect(resolveEmbeddedWorkerEnabled("postgres", {})).toBe(false);
    expect(
      resolveEmbeddedWorkerEnabled("postgres", { PROOD_EMBEDDED_WORKER: "true" }),
    ).toBe(true);
    expect(
      resolveEmbeddedWorkerEnabled("sqlite", { PROOD_EMBEDDED_WORKER: "0" }),
    ).toBe(false);
    expect(
      resolveEmbeddedWorkerEnabled("sqlite", { PROOD_EMBEDDED_WORKER: "FALSE" }),
    ).toBe(false);
    expect(() =>
      resolveEmbeddedWorkerEnabled("sqlite", { PROOD_EMBEDDED_WORKER: "yes" }),
    ).toThrow(/Invalid PROOD_EMBEDDED_WORKER/);
  });

  it("rejects malformed restore finalize arguments before touching the database", async () => {
    const lines: string[] = [];
    const writeLine = (line: string) => {
      lines.push(line);
    };
    const db = {} as never;

    await expect(
      runRestoreCli(["restore"], { db, writeLine }),
    ).resolves.toBe(1);
    await expect(
      runRestoreCli(["restore", "finalize", "--force", "true"], {
        db,
        writeLine,
      }),
    ).resolves.toBe(1);
    await expect(
      runRestoreCli(["restore", "finalize", "extra"], { db, writeLine }),
    ).resolves.toBe(1);
    await expect(
      runRestoreCli(["restore", "--unknown"], { db, writeLine }),
    ).resolves.toBe(1);

    expect(lines.length).toBe(4);
    for (const line of lines) {
      expect(JSON.parse(line)).toHaveProperty("error");
    }
  });
});

describe("shutdownServerResources (unit)", () => {
  it("awaits closeWorker before closeDb so an in-flight tick cannot race a closing DB", async () => {
    const events: string[] = [];
    let resolveWorker: (() => void) | undefined;
    const workerGate = new Promise<void>((resolve) => {
      resolveWorker = resolve;
    });
    const server = {
      close(callback: () => void) {
        events.push("server.close");
        setImmediate(callback);
      },
      closeIdleConnections() {
        events.push("server.closeIdleConnections");
      },
    };

    const shutdownPromise = shutdownServerResources({
      server,
      closeMcp: async () => {
        events.push("mcp.close");
      },
      closeRealtime: () => {
        events.push("realtime.abort");
      },
      closeRealtimeListener: async () => {
        events.push("listener.close");
      },
      closeWorker: async () => {
        events.push("worker.start");
        await workerGate;
        events.push("worker.done");
      },
      closeDb: async () => {
        events.push("db.close");
      },
      timeoutMs: 1000,
    });

    await waitUntil(() => events.includes("worker.start"), "worker close start");
    expect(events).not.toContain("worker.done");
    expect(events).not.toContain("db.close");

    resolveWorker?.();
    await shutdownPromise;

    expect(events).toContain("worker.done");
    expect(events).toContain("db.close");
    expect(events.indexOf("worker.done")).toBeLessThan(
      events.indexOf("db.close"),
    );
    expect(events.indexOf("realtime.abort")).toBeLessThan(
      events.indexOf("worker.start"),
    );
  });

  it("still closes the DB when the worker or listener close rejects", async () => {
    const events: string[] = [];
    const server = {
      close(callback: () => void) {
        events.push("server.close");
        callback();
      },
    };
    await shutdownServerResources({
      server,
      closeRealtimeListener: async () => {
        throw new Error("listener close failed");
      },
      closeWorker: async () => {
        throw new Error("worker close failed");
      },
      closeDb: async () => {
        events.push("db.close");
      },
      timeoutMs: 1000,
    });
    expect(events).toContain("db.close");
  });
});

describe("Stage 2 hardening: worker outbox retry defaults and env parsing", () => {
  it("uses an extended default retry budget capable of surviving multi-minute Retraced outages", () => {
    expect(DEFAULT_MAX_OUTBOX_ATTEMPTS).toBeGreaterThanOrEqual(25);
    expect(DEFAULT_MAX_RETRY_DELAY_MS).toBeGreaterThanOrEqual(300_000);
  });

  it("parses valid worker retry env vars and rejects invalid values", () => {
    expect(resolveWorkerOutboxRetryOptions({})).toEqual({});
    expect(
      resolveWorkerOutboxRetryOptions({
        PROOD_WORKER_MAX_OUTBOX_ATTEMPTS: "40",
        PROOD_WORKER_RETRY_BASE_DELAY_MS: "0",
        PROOD_WORKER_MAX_RETRY_DELAY_MS: "120000",
      }),
    ).toEqual({
      maxOutboxAttempts: 40,
      retryBaseDelayMs: 0,
      maxRetryDelayMs: 120_000,
    });

    expect(() =>
      resolveWorkerOutboxRetryOptions({
        PROOD_WORKER_MAX_OUTBOX_ATTEMPTS: "0",
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveWorkerOutboxRetryOptions({
        PROOD_WORKER_RETRY_BASE_DELAY_MS: "-1",
      }),
    ).toThrow(RangeError);
    expect(() =>
      resolveWorkerOutboxRetryOptions({
        PROOD_WORKER_MAX_RETRY_DELAY_MS: "1.5",
      }),
    ).toThrow(RangeError);
  });

  it("reports retention stalled in getHealth and getMetrics after 15 minutes and clears on next success while keeping ok=true", async () => {
    let nowMs = NOW_MS;
    const clock: Clock = { now: () => new Date(nowMs) };
    let storedProgress: {
      lastSuccess: string;
      lastPreview: string;
      counts: Record<string, number>;
    } | null = null;
    const repos = {
      ...createFakeRepos({
        outbox: { purgeDeliveredBefore: async () => 0 },
        automation: {
          purgeUnconfirmedBefore: async () => 0,
          purgeReceiptsBefore: async () => ({
            deletedReceipts: 0,
            deletedChecks: 0,
            deletedDeliveries: 0,
          }),
        },
        realtimeEvents: {
          prune: async () => ({
            deletedCount: 0,
            prunedThroughTxid: "0",
            prunedThroughSeq: 0,
          }),
        },
      }),
      retention: {
        collectReplayReceipts: async () => {},
        progress: async () => storedProgress,
        checkpoint: async (c: { at: string }) => {
          if (!storedProgress || storedProgress.lastSuccess < c.at) {
            storedProgress = { lastSuccess: c.at, lastPreview: c.at, counts: {} };
          }
        },
        collectTransient: async () => {},
        preview: async () => ({}),
      },
    } as unknown as TransactionRepositories;

    const worker = createProodWorker({
      uow: createFakeUow(repos),
      clock,
      pollIntervalMs: 3_600_000,
      retentionIntervalMs: 3_600_000,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
      dueSoonEnabled: false,
      onError: () => {},
    });

    try {
      await worker.start();
      expect(worker.getHealth()).toMatchObject({
        ok: true,
        retention: { enabled: true, stalled: false, lastRunAt: null },
      });

      // 15 minutes without any retention run -> stalled, yet health.ok stays true
      nowMs += 15 * 60_000;
      expect(worker.getHealth()).toMatchObject({
        ok: true,
        retention: { enabled: true, stalled: true, lastRunAt: null },
      });
      expect((await worker.getMetrics()).retention.stalled).toBe(true);

      // Recovery on successful retention run
      await worker.runRetentionOnce();
      expect(worker.getHealth()).toMatchObject({
        ok: true,
        retention: {
          enabled: true,
          stalled: false,
          lastRunAt: new Date(nowMs).toISOString(),
        },
      });
      expect((await worker.getMetrics()).retention.stalled).toBe(false);

      // Another 15 minutes elapsed after last success -> stalled again
      nowMs += 15 * 60_000;
      expect(worker.getHealth().retention?.stalled).toBe(true);
      expect((await worker.getMetrics()).retention.stalled).toBe(true);

      // Next run recovers
      await worker.runRetentionOnce();
      expect(worker.getHealth().retention?.stalled).toBe(false);
      expect((await worker.getMetrics()).retention.stalled).toBe(false);

      // Clock rollback followed by another run keeps stalled=true consistently across repeated reads
      nowMs -= 60_000;
      await worker.runRetentionOnce();
      expect(worker.getHealth().retention?.stalled).toBe(true);
      expect((await worker.getMetrics()).retention.stalled).toBe(true);
      expect(worker.getHealth().retention?.stalled).toBe(true);

      // Stopping resets in-memory retention state so a restarted lifecycle starts cleanly
      await worker.stop();
      await worker.start();
      expect(worker.getHealth().retention?.stalled).toBe(false);
    } finally {
      await worker.stop();
    }
  });

  it("rejects invalid attachment durations and retentionWindows overrides in direct createProodWorker calls", () => {
    const uow = createFakeUow(createFakeRepos());
    expect(() =>
      createProodWorker({ uow, attachmentGc: { deletedRetentionMs: -1 } }),
    ).toThrow(RangeError);
    expect(() =>
      createProodWorker({ uow, attachmentGc: { deletedRetentionMs: 0 } }),
    ).toThrow(RangeError);
    expect(() =>
      createProodWorker({
        uow,
        attachmentGc: { deletedRetentionMs: 29 * 86_400_000 },
      }),
    ).toThrow(/PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS/);
    expect(() =>
      createProodWorker({ uow, attachmentGc: { uploadGraceMs: 100.5 } }),
    ).toThrow(/PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS/);
    expect(() =>
      createProodWorker({ uow, retentionWindows: { aiExecutionLogsMs: 0 } }),
    ).toThrow(/aiExecutionLogsMs/);
    expect(() =>
      createProodWorker({
        uow,
        retentionWindows: { realtimeEventsMs: 123.4 },
      }),
    ).toThrow(/realtimeEventsMs/);
  });

  it("resets retention lifecycle state only after an in-flight checkpoint settles during stop()", async () => {
    vi.useFakeTimers();
    let nowMs = NOW_MS;
    const clock: Clock = { now: () => new Date(nowMs) };
    let releaseCheckpoint!: () => void;
    const checkpointStarted = new Promise<void>((resolve) => {
      releaseCheckpoint = resolve;
    });
    let unblockCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => {
      unblockCheckpoint = resolve;
    });
    let storedProgress: {
      lastSuccess: string;
      lastPreview: string;
      counts: Record<string, number>;
    } | null = null;
    const repos = {
      ...createFakeRepos({
        outbox: { purgeDeliveredBefore: async () => 0 },
        automation: {
          purgeUnconfirmedBefore: async () => 0,
          purgeReceiptsBefore: async () => ({
            deletedReceipts: 0,
            deletedChecks: 0,
            deletedDeliveries: 0,
          }),
        },
        realtimeEvents: {
          prune: async () => ({
            deletedCount: 0,
            prunedThroughTxid: "0",
            prunedThroughSeq: 0,
          }),
        },
      }),
      retention: {
        collectReplayReceipts: async () => {},
        progress: async () => storedProgress,
        checkpoint: async (c: { at: string }) => {
          releaseCheckpoint();
          await checkpointGate;
          if (!storedProgress || storedProgress.lastSuccess < c.at) {
            storedProgress = { lastSuccess: c.at, lastPreview: c.at, counts: {} };
          }
        },
        collectTransient: async () => {},
        preview: async () => ({}),
      },
    } as unknown as TransactionRepositories;

    const worker = createProodWorker({
      uow: createFakeUow(repos),
      clock,
      pollIntervalMs: 3_600_000,
      retentionIntervalMs: 1_000,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
      dueSoonEnabled: false,
      onError: () => {},
    });

    try {
      await worker.start();
      await vi.advanceTimersByTimeAsync(1_000);
      await checkpointStarted;
      const stopping = worker.stop();
      unblockCheckpoint();
      await stopping;

      nowMs += 16 * 60_000;
      await worker.start();
      expect(worker.getHealth().retention).toEqual({
        enabled: true,
        stalled: false,
        lastRunAt: null,
      });

      // Direct runRetentionOnce() must also be awaited by stop() before resetting lifecycle state.
      let releaseDirectStart!: () => void;
      const directStarted = new Promise<void>((resolve) => {
        releaseDirectStart = resolve;
      });
      let unblockDirect!: () => void;
      const directGate = new Promise<void>((resolve) => {
        unblockDirect = resolve;
      });
      (repos as unknown as { retention: { checkpoint: (c: { at: string }) => Promise<void> } }).retention.checkpoint = async (c: { at: string }) => {
        releaseDirectStart();
        await directGate;
        if (!storedProgress || storedProgress.lastSuccess < c.at) {
          storedProgress = { lastSuccess: c.at, lastPreview: c.at, counts: {} };
        }
      };
      const directRun = worker.runRetentionOnce();
      await directStarted;
      const directStop = worker.stop();
      unblockDirect();
      await Promise.all([directRun, directStop]);

      nowMs += 16 * 60_000;
      await worker.start();
      expect(worker.getHealth().retention).toEqual({
        enabled: true,
        stalled: false,
        lastRunAt: null,
      });
    } finally {
      unblockCheckpoint();
      await worker.stop();
      vi.useRealTimers();
    }
  });

  it("reports effectiveWindows reflecting retentionWindows overrides alongside reservedPolicyFields", async () => {
    let observedAiCutoff: string | undefined;
    const repos = createFakeRepos({
      outbox: { purgeDeliveredBefore: async () => 0 },
      automation: {
        purgeUnconfirmedBefore: async () => 0,
        purgeReceiptsBefore: async () => ({
          deletedReceipts: 0,
          deletedChecks: 0,
          deletedDeliveries: 0,
        }),
      },
      realtimeEvents: {
        prune: async () => ({
          deletedCount: 0,
          prunedThroughTxid: "0",
          prunedThroughSeq: 0,
        }),
      },
    });
    const reposWithAi = {
      ...repos,
      ai: {
        purgeExecutionLogsBefore: async (beforeIso: string) => {
          observedAiCutoff = beforeIso;
          return 0;
        },
      },
    } as unknown as TransactionRepositories;

    const worker = createProodWorker({
      uow: createFakeUow(reposWithAi),
      clock: fixedClock(),
      retentionWindows: { aiExecutionLogsMs: 32 * 86_400_000 },
    });
    await worker.runRetentionOnce();
    expect(observedAiCutoff).toBe(
      new Date(NOW_MS - 32 * 86_400_000).toISOString(),
    );
    const metrics = await worker.getMetrics();
    expect(metrics.retention.effectiveWindows?.aiExecutionLogsMs).toBe(
      32 * 86_400_000,
    );
    expect(metrics.retention.reservedPolicyFields).toEqual([]);
  });
});
