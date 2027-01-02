import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectBlockingGrantIssues,
  type OutboxEventRecord,
} from "@prood/application";
import type { EventId, OutboxId, WorkspaceId } from "@prood/domain";
import {
  classifyIpAddress,
  createOpenAiCompatibleLlmClient,
  resolveAiEgressPolicyFromEnv,
} from "@prood/integration-llm";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import {
  resolveWorkerMetricsServerConfig,
  startWorkerMetricsServer,
  type ProodWorker,
  type ProodWorkerMetrics,
} from "../../apps/worker/src/index.js";

const openClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (openClosers.length > 0) {
    const close = openClosers.pop()!;
    await close().catch(() => undefined);
  }
});

describe("Stage 4 Hardening Part 1 (unit)", () => {
  it("P0-1: collectBlockingGrantIssues inspects changes[].changed effects", () => {
    const issues = collectBlockingGrantIssues({
      changes: [
        {
          trigger: "trigger",
          changed: [
            {
              after: {
                workflowId: "prood:prj_1:rule_1",
                revision: 2,
                nodeId: "http_effect",
                nodeName: "Prood HTTP (POST)",
                phase: "execution",
                kind: "write",
                method: "POST",
                destination: "https://unapproved.example/hook",
                credentialRefs: ["cred_revoked"],
                grantStatus: "noGrant",
              },
            },
            {
              workflowId: "prood:prj_1:rule_1",
              revision: 2,
              nodeId: "http_effect_2",
              nodeName: "Direct Changed",
              phase: "execution",
              kind: "write",
              method: "POST",
              destination: "https://drift.example/hook",
              credentialRefs: ["cred_drift"],
              grantStatus: "originMismatch",
            },
          ],
        },
      ],
    });
    expect(issues).toHaveLength(2);
    expect(issues.map((i) => i.grantStatus)).toEqual([
      "noGrant",
      "originMismatch",
    ]);
  });

  it("P0-2: classifyIpAddress classifies private, loopback, metadata, IPv4-mapped IPv6, and public IPs", () => {
    expect(classifyIpAddress("127.0.0.1")).toBe("private_or_loopback");
    expect(classifyIpAddress("10.0.0.1")).toBe("private_or_loopback");
    expect(classifyIpAddress("172.16.5.1")).toBe("private_or_loopback");
    expect(classifyIpAddress("192.168.1.10")).toBe("private_or_loopback");
    expect(classifyIpAddress("100.64.0.1")).toBe("private_or_loopback");
    expect(classifyIpAddress("::1")).toBe("private_or_loopback");
    expect(classifyIpAddress("fd12:3456::1")).toBe("private_or_loopback");
    expect(classifyIpAddress("::ffff:127.0.0.1")).toBe("private_or_loopback");
    expect(classifyIpAddress("::ffff:7f00:1")).toBe("private_or_loopback");

    expect(classifyIpAddress("169.254.169.254")).toBe("link_local");
    expect(classifyIpAddress("::ffff:169.254.169.254")).toBe("link_local");
    expect(classifyIpAddress("::ffff:a9fe:a9fe")).toBe("link_local");
    expect(classifyIpAddress("fe80::1")).toBe("link_local");
    expect(classifyIpAddress("fd00:ec2::254")).toBe("link_local");

    expect(classifyIpAddress("93.184.216.34")).toBe("public");
    expect(classifyIpAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(
      "public",
    );
  });

  it("P0-2: AI client blocks SSRF, metadata even if allowlisted, DNS rebinding, strict allowlist, redirects, and oversized bodies", async () => {
    const defaultClient = createOpenAiCompatibleLlmClient();
    await expect(
      defaultClient.validateBaseUrl!("http://127.0.0.1:4000"),
    ).rejects.toMatchObject({ code: "egress_blocked" });
    await expect(
      defaultClient.validateBaseUrl!("http://localhost:4000"),
    ).rejects.toMatchObject({ code: "egress_blocked" });
    await expect(
      defaultClient.validateBaseUrl!("http://169.254.169.254"),
    ).rejects.toMatchObject({ code: "egress_blocked" });
    await expect(
      defaultClient.validateBaseUrl!("http://[::ffff:127.0.0.1]:4000"),
    ).rejects.toMatchObject({ code: "egress_blocked" });
    await expect(
      defaultClient.validateBaseUrl!("http://10.0.0.5:4000"),
    ).rejects.toMatchObject({ code: "egress_blocked" });

    // Metadata / link-local MUST remain blocked even when operator lists it!
    const metadataAllowlisted = createOpenAiCompatibleLlmClient({
      allowedHosts: ["169.254.169.254", "metadata.local"],
      lookup: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    await expect(
      metadataAllowlisted.validateBaseUrl!("http://169.254.169.254"),
    ).rejects.toMatchObject({ code: "egress_blocked" });
    await expect(
      metadataAllowlisted.validateBaseUrl!("http://metadata.local"),
    ).rejects.toMatchObject({ code: "egress_blocked" });

    // Dual-record DNS smuggling a private IP alongside a public IP must fail closed
    const rebindClient = createOpenAiCompatibleLlmClient({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    await expect(
      rebindClient.validateBaseUrl!("https://rebind.example"),
    ).rejects.toMatchObject({ code: "egress_blocked" });

    // Strict allowlist blocks external hosts not in PROOD_AI_ALLOWED_HOSTS
    const strictPolicy = resolveAiEgressPolicyFromEnv({
      PROOD_AI_ALLOWED_HOSTS: "litellm.internal:4000",
      PROOD_AI_STRICT_ALLOWLIST: "true",
    });
    const strictClient = createOpenAiCompatibleLlmClient({
      ...strictPolicy,
      lookup: async (host) =>
        host === "litellm.internal"
          ? [{ address: "10.0.0.10", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }],
    });
    await expect(
      strictClient.validateBaseUrl!("http://litellm.internal:4000"),
    ).resolves.toBeUndefined();
    await expect(
      strictClient.validateBaseUrl!("https://api.openai.com"),
    ).rejects.toMatchObject({ code: "egress_blocked" });

    // Real local server testing 3xx redirect prohibition & response byte cap
    let followed = 0;
    let serverMode: "redirect" | "oversized" = "redirect";
    const srv = createServer((_req, res) => {
      if (_req.url === "/destination") {
        followed++;
        res.end();
        return;
      }
      if (serverMode === "redirect") {
        res.writeHead(302, { location: "/destination" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "x".repeat(4096) } }],
        }),
      );
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    openClosers.push(
      () => new Promise<void>((r) => srv.close(() => r())),
    );
    const port = (srv.address() as AddressInfo).port;
    const boundedClient = createOpenAiCompatibleLlmClient({
      allowedHosts: [`127.0.0.1:${port}`],
      maxResponseBytes: 1024,
    });

    await expect(
      boundedClient.completeChat({
        providerKind: "litellm",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: null,
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "egress_blocked" });

    expect(followed).toBe(0);
    serverMode = "oversized";
    await expect(
      boundedClient.completeChat({
        providerKind: "litellm",
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: null,
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "bad_response" });
  });

  it("P1-4: mapOutboxEventToRetraced preserves Stage 4 structured fields for HTTP automation, schedules, notifications, and rules", () => {
    const base: OutboxEventRecord = {
      id: "out_1" as OutboxId,
      eventId: "evt_1" as EventId,
      schemaVersion: 1,
      workspaceId: "wks_1" as WorkspaceId,
      projectId: null,
      eventType: "automation.http.succeeded",
      action: "automation.http",
      outcome: "succeeded",
      actorUserId: null,
      actorType: "user",
      channel: "automation",
      targetType: "task",
      targetId: "tsk_1",
      reasonCode: null,
      payload: {
        workspaceId: "wks_1",
        operationKey: "prood_http:wks_1:run_1",
        method: "POST",
        url: "https://hooks.example/notify",
        credentialRef: "cred_1",
        httpStatus: 200,
      },
      occurredAt: "2026-12-06T00:00:00.000Z",
      deliveryStatus: "pending",
      attempts: 0,
      nextAttemptAt: "2026-12-06T00:00:00.000Z",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      deliveredAt: null,
      createdAt: "2026-12-06T00:00:00.000Z",
    };

    const httpMapped = mapOutboxEventToRetraced(base);
    expect(httpMapped.fields?.["automation.operationKey"]).toBe(
      "prood_http:wks_1:run_1",
    );
    expect(httpMapped.fields?.["automation.httpMethod"]).toBe("POST");
    expect(httpMapped.fields?.["automation.httpUrl"]).toBe(
      "https://hooks.example/notify",
    );
    expect(httpMapped.fields?.["automation.credentialRef"]).toBe("cred_1");
    expect(httpMapped.fields?.["automation.httpStatus"]).toBe("200");

    const scheduleMapped = mapOutboxEventToRetraced({
      ...base,
      eventType: "schedule.cron.triggered",
      action: "schedule.run",
      channel: "system",
      payload: {
        workspaceId: "wks_1",
        jobId: "sjb_1",
        kind: "due_reminder",
        cronExpr: "0 9 * * *",
        slotKey: "due:2026-12-06",
        timeZone: "Asia/Tokyo",
      },
    });
    expect(scheduleMapped.fields?.["schedule.jobId"]).toBe("sjb_1");
    expect(scheduleMapped.fields?.["schedule.kind"]).toBe("due_reminder");
    expect(scheduleMapped.fields?.["schedule.slotKey"]).toBe("due:2026-12-06");
    expect(scheduleMapped.fields?.["schedule.timeZone"]).toBe("Asia/Tokyo");

    const notifMapped = mapOutboxEventToRetraced({
      ...base,
      eventType: "notification.email.sent",
      action: "notification.email.send",
      channel: "system",
      payload: {
        workspaceId: "wks_1",
        recipientUserId: "usr_1",
        kind: "mention",
        digest: true,
        itemCount: 3,
        messageId: "<msg-1@example>",
      },
    });
    expect(notifMapped.fields?.["notification.recipientUserId"]).toBe("usr_1");
    expect(notifMapped.fields?.["notification.digest"]).toBe("true");
    expect(notifMapped.fields?.["notification.itemCount"]).toBe("3");
    expect(notifMapped.fields?.["notification.messageId"]).toBe(
      "<msg-1@example>",
    );

    const ruleMapped = mapOutboxEventToRetraced({
      ...base,
      eventType: "rule.definition.published",
      action: "rule.definition.publish",
      channel: "web",
      payload: {
        workspaceId: "wks_1",
        ruleId: "triage_table",
        revision: 4,
        schemaKind: "draflow.decisionTable",
        contentDigest: "abc123",
        publishedBy: "usr_admin",
      },
    });
    expect(ruleMapped.fields?.["rule.ruleId"]).toBe("triage_table");
    expect(ruleMapped.fields?.["rule.revision"]).toBe("4");
    expect(ruleMapped.fields?.["rule.schemaKind"]).toBe(
      "draflow.decisionTable",
    );
    expect(ruleMapped.fields?.["rule.contentDigest"]).toBe("abc123");
  });

  it("P0-4: loopback worker metrics server exposes /healthz and /metrics JSON", async () => {
    expect(resolveWorkerMetricsServerConfig({})).toBeUndefined();
    expect(
      resolveWorkerMetricsServerConfig({
        PROOD_WORKER_METRICS_PORT: "9091",
      }),
    ).toEqual({ host: "127.0.0.1", port: 9091 });
    expect(() =>
      resolveWorkerMetricsServerConfig({
        PROOD_WORKER_METRICS_PORT: "not-a-port",
      }),
    ).toThrow(RangeError);

    const secret = "private-task user@example.invalid token=synthetic";
    const lastError = { phase: "email" as const, message: secret };
    let isRunning = true;
    const fakeWorker = {
      getHealth: () => ({
        ok: isRunning,
        workerId: "wrk_test_metrics",
        running: isRunning,
        retention: {
          enabled: true,
          stalled: false,
          lastRunAt: "2026-01-01T00:00:00.000Z",
          secretField: secret,
        } as unknown as NonNullable<ProodWorkerMetrics["retention"]> & { stalled: boolean; lastRunAt: string | null },
        lastError,
      }),
      getMetrics: async (): Promise<ProodWorkerMetrics> => ({
        workerId: "wrk_test_metrics",
        running: isRunning,
        outbox: {
          pending: 1, leased: 0, expiredLeases: 0, failed: 0, delivered: 5,
          oldestUndeliveredOccurredAt: secret,
        },
        automation: { oldestDueAgeSeconds: null, pending: 0, leased: 0, expiredLeases: 0, confirmed: 2 },
        schedules: { oldestDueAgeSeconds: null, total: 1, enabled: 1, due: 0, leased: 0 },
        email: {
          pending: 0,
          oldestDueAgeSeconds: null,
          digestPending: 0,
          leased: 0,
          sent: 3,
          suppressed: 0,
          failed: 0,
          bounced: 0,
        },
        ai: JSON.parse(JSON.stringify({
          inFlight: 0,
          expiredInFlight: 1,
          oldestExpiredInFlightAt: "2025-12-31T23:00:00.000Z",
          succeeded: 2,
          failed: 0,
          denied: 0,
          budgetExceeded: 0,
          timeout: 0,
          totalTokens: 300,
          estimatedCostMicros: 500,
          extraAiSecret: secret,
        })),
        telemetry: {
          serviceName: secret, enabled: true, tracesEndpointConfigured: true,
          metricsEndpointConfigured: true, sampleRate: 1, queuedSpans: 0,
          spansExported: 0, spansDropped: 0, metricsExported: 0,
          exportErrors: 2, lastExportError: secret,
        },
        counters: {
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
        },
        retention: {
          enabled: true, runCount: 1, lastRunAt: "2026-01-01T00:00:00.000Z",
          lastResult: JSON.parse(JSON.stringify({
            nowIso: "2026-01-01T00:00:00.000Z",
            outboxDeliveredPurged: 4,
            automationDeliveriesPurged: 1,
            automationReceipts: {
              deletedReceipts: 2,
              deletedChecks: 3,
              deletedDeliveries: 5,
              nestedSecret: secret,
            },
            realtimeEventsPurged: 6,
            emailNotificationsPurged: 7,
            scheduledJobRunsPurged: 8,
            aiExecutionLogsPurged: secret,
            aiProposalsPurged: 9,
            csvExportJobsPurged: 10,
            businessSnapshotsPurged: 11,
            workflowDeliveriesPurged: 12,
            taskRecurrenceRunsPurged: 13,
            githubWebhookDeliveriesPurged: 14,
            timelineCursorsPurged: 15,
            inboxItemsPurged: 16,
            userRecentItemsPurged: 17,
            retentionAuditArchivePurged: 18,
            workerAuditPurged: 19,
            expiredAuth: {
              authSessionsPurged: 1,
              authVerificationsPurged: 2,
              oauthAccessTokensPurged: 3,
              oauthRefreshTokensPurged: 4,
              oauthClientAssertionsPurged: 5,
              passwordResetTokensPurged: 6,
              bootstrapTokensPurged: 7,
              workspaceInvitationsPurged: 8,
              businessAppTokensPurged: 9,
              workerTokensPurged: 10,
              nestedAuthSecret: secret,
            },
            extraSecret: secret,
          })),
          stalled: false,
          cleanupOverdue: false,
          policy: JSON.parse(JSON.stringify({ archiveYears: 5, trashDays: 30, [secret]: 99, auditYears: secret })),
        effectiveWindows: JSON.parse(JSON.stringify({
          outboxDeliveredMs: 2592000000,
          aiExecutionLogsMs: 3888000000,
          businessSnapshotsMs: 2592000000,
          expiredAuthMs: 2592000000,
          extraSecret: secret,
          realtimeEventsMs: secret,
        })),
        reservedPolicyFields: JSON.parse(JSON.stringify([
          "businessSnapshotsDays",
          "expiredAuthDays",
          secret,
        ])),
          replayBacklog: JSON.parse(JSON.stringify({ count: 3, oldest: "2026-01-01T00:00:00.000Z", extra: secret })),
          attachmentGcBacklog: JSON.parse(JSON.stringify({
            overdueDeleting: 1,
            overdueExpiredDeleted: 2,
            overdueExpiredUploading: 3,
            oldestOverdueAt: "2026-01-01T00:00:00.000Z",
            extra: secret,
          })),
          lastAttachmentGc: JSON.parse(JSON.stringify({
            nowIso: "2026-01-01T00:00:00.000Z",
            expiredUploadingClaimed: 1,
            expiredDeletedClaimed: 2,
            deletingPurged: 3,
            unregisteredSwept: 0,
            abandonedTempFilesRemoved: 0,
            extra: secret,
          })),
          progress: {
            lastSuccess: "2026-01-01T00:00:00.000Z", lastPreview: "2026-01-01T00:00:00.000Z",
            counts: JSON.parse(JSON.stringify({ projects: 2, tasks: secret, [secret]: 1 })),
          },
        },
        lastError,
      }),
    } as unknown as ProodWorker;

    const handle = await startWorkerMetricsServer({
      worker: fakeWorker,
      port: 0,
    });
    openClosers.push(() => handle.close());

    const healthOk = await fetch(`${handle.url}/healthz`);
    expect(healthOk.status).toBe(200);
    expect(healthOk.headers.get("cache-control")).toBe("no-store");
    const health = await healthOk.json();
    expect(JSON.stringify(health)).not.toContain(secret);
    expect(health).toMatchObject({
      lastError: { phase: "email", code: "worker_error" },
      ok: true,
      workerId: "wrk_test_metrics",
      retention: {
        enabled: true,
        stalled: false,
        lastRunAt: "2026-01-01T00:00:00.000Z",
      },
    });

    const metricsRes = await fetch(`${handle.url}/metrics`);
    expect(metricsRes.status).toBe(200);
    const metrics = await metricsRes.json();
    expect(JSON.stringify(metrics)).not.toContain(secret);
    expect(metrics).toMatchObject({
      retention: {
        enabled: true,
        stalled: false,
        cleanupOverdue: false,
        lastResult: {
          nowIso: "2026-01-01T00:00:00.000Z",
          outboxDeliveredPurged: 4,
          automationDeliveriesPurged: 1,
          automationReceipts: {
            deletedReceipts: 2,
            deletedChecks: 3,
            deletedDeliveries: 5,
          },
          realtimeEventsPurged: 6,
          emailNotificationsPurged: 7,
          scheduledJobRunsPurged: 8,
          aiExecutionLogsPurged: 0,
          aiProposalsPurged: 9,
          csvExportJobsPurged: 10,
          businessSnapshotsPurged: 11,
          workflowDeliveriesPurged: 12,
          taskRecurrenceRunsPurged: 13,
          githubWebhookDeliveriesPurged: 14,
          timelineCursorsPurged: 15,
          inboxItemsPurged: 16,
          userRecentItemsPurged: 17,
          retentionAuditArchivePurged: 18,
          workerAuditPurged: 19,
          expiredAuth: {
            authSessionsPurged: 1,
            authVerificationsPurged: 2,
            oauthAccessTokensPurged: 3,
            oauthRefreshTokensPurged: 4,
            oauthClientAssertionsPurged: 5,
            passwordResetTokensPurged: 6,
            bootstrapTokensPurged: 7,
            workspaceInvitationsPurged: 8,
            businessAppTokensPurged: 9,
            workerTokensPurged: 10,
          },
        },
        policy: { archiveYears: 5, trashDays: 30 },
        effectiveWindows: {
          outboxDeliveredMs: 2592000000,
          aiExecutionLogsMs: 3888000000,
          businessSnapshotsMs: 2592000000,
          expiredAuthMs: 2592000000,
        },
        reservedPolicyFields: [],
        replayBacklog: { count: 3, oldest: "2026-01-01T00:00:00.000Z" },
        attachmentGcBacklog: {
          overdueDeleting: 1,
          overdueExpiredDeleted: 2,
          overdueExpiredUploading: 3,
          oldestOverdueAt: "2026-01-01T00:00:00.000Z",
        },
        lastAttachmentGc: {
          nowIso: "2026-01-01T00:00:00.000Z",
          expiredUploadingClaimed: 1,
          expiredDeletedClaimed: 2,
          deletingPurged: 3,
          unregisteredSwept: 0,
          abandonedTempFilesRemoved: 0,
        },
        progress: { counts: { projects: 2 } },
      },
    });
    expect(metrics.retention.policy).not.toHaveProperty("auditYears");
    expect(metrics.outbox).toMatchObject({
      pending: 1,
      delivered: 5,
      oldestUndeliveredOccurredAt: null,
    });
    expect(metrics).toMatchObject({
      lastError: { phase: "email", code: "worker_error" },
      telemetry: { exportErrors: 2, lastExportError: "export_failed" },
      workerId: "wrk_test_metrics",
      ai: {
        inFlight: 0,
        expiredInFlight: 1,
        oldestExpiredInFlightAt: "2025-12-31T23:00:00.000Z",
        succeeded: 2,
        totalTokens: 300,
      },
    });
    expect(metrics.ai).not.toHaveProperty("extraAiSecret");

    isRunning = false;
    const healthStopped = await fetch(`${handle.url}/healthz`);
    expect(healthStopped.status).toBe(503);
  });

  it("Codex P2 fixes: DNS timeout enforcement, rejected streaming 503 immediate socket destroy, and multi-address fallback", async () => {
    // 1. Slow DNS lookup MUST be bounded by request.timeoutMs
    let releaseDns: () => void = () => {};
    const slowDnsClient = createOpenAiCompatibleLlmClient({
      allowedHosts: ["slow-dns.local"],
      lookup: () =>
        new Promise((resolve) => {
          releaseDns = () => resolve([{ address: "127.0.0.1", family: 4 }]);
        }),
    });
    const t0 = Date.now();
    await expect(
      slowDnsClient.completeChat({
        providerKind: "litellm",
        baseUrl: "http://slow-dns.local:4000",
        apiKey: null,
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 120,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - t0).toBeLessThan(1_000);
    releaseDns();

    // 2. Streaming non-2xx (503) response MUST destroy socket immediately instead of draining forever
    let socketClosed = false;
    const closePromise = new Promise<void>((resolve) => {
      const streaming503 = createServer((_req, res) => {
        res.writeHead(503, { "content-type": "text/plain" });
        res.write("unending error stream...");
        res.on("close", () => {
          socketClosed = true;
          resolve();
        });
      });
      streaming503.listen(0, "127.0.0.1", () => {
        openClosers.push(
          () => new Promise<void>((r) => streaming503.close(() => r())),
        );
        const port = (streaming503.address() as AddressInfo).port;
        const client = createOpenAiCompatibleLlmClient({
          allowedHosts: [`127.0.0.1:${port}`],
        });
        void client
          .completeChat({
            providerKind: "litellm",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: null,
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: "hi" }],
            timeoutMs: 1_500,
          })
          .catch(() => undefined);
      });
    });
    await Promise.race([
      closePromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("503 socket was not destroyed")), 2_000),
      ),
    ]);
    expect(socketClosed).toBe(true);

    // 3. Multi-address DNS (unreachable ::1 followed by reachable 127.0.0.1) falls back cleanly
    const ipv4OnlyServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: "fallback-ok" } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
      );
    });
    await new Promise<void>((r) => ipv4OnlyServer.listen(0, "127.0.0.1", () => r()));
    openClosers.push(
      () => new Promise<void>((r) => ipv4OnlyServer.close(() => r())),
    );
    const v4Port = (ipv4OnlyServer.address() as AddressInfo).port;
    const fallbackClient = createOpenAiCompatibleLlmClient({
      allowedHosts: [`dualstack.local:${v4Port}`],
      lookup: async () => [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const res = await fallbackClient.completeChat({
      providerKind: "litellm",
      baseUrl: `http://dualstack.local:${v4Port}`,
      apiKey: null,
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 3_000,
    });
    expect(res.content).toBe("fallback-ok");
  });
});
