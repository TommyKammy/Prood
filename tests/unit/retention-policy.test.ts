import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION_POLICY,
  getRetentionPolicyWarnings,
  resolveRetentionPolicyFromEnv,
  retentionCutoffs,
  retentionPolicyToWindows,
  validateAttachmentRetentionDurationMs,
  validateRetentionPolicy,
  validateRetentionWindows,
} from "@prood/application";

const DAY_MS = 86_400_000;

describe("retentionCutoffs (unit)", () => {
  it("uses UTC anniversaries and preserves distinct Feb 28/29 time boundaries", () => {
    const c = retentionCutoffs(new Date("2029-02-28T12:00:00Z"));
    expect(c.fiveYears).toBe("2024-02-28T12:00:00.000Z");
    expect(c.leapStart).toBe("2024-02-29T00:00:00.000Z");
    expect(c.leapEnd).toBe("2024-02-29T12:00:00.000Z");
    expect(c.archiveCutoff).toBe(c.fiveYears);
    expect(c.auditCutoff).toBe(c.fiveYears);
    const leap = retentionCutoffs(new Date("2028-02-29T12:00:00Z"));
    expect(leap.fiveYears).toBe("2023-02-28T23:59:59.999Z");
    expect(leap.leapStart).toBeNull();
    expect(() => retentionCutoffs(new Date(NaN))).toThrow();
  });

  it("supports independent custom archiveYears, auditYears, and day cutoffs", () => {
    const policy = {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 2,
      auditYears: 3,
      trashDays: 10,
      inboxReadDays: 5,
      inboxUnreadDays: 15,
      recentItemsDays: 7,
      disabledUserReviewDays: 14,
    };
    const now = new Date("2026-02-28T12:00:00.000Z");
    const c = retentionCutoffs(now, policy);
    // 2024 is a leap year so Feb 28 + 2y back exposes Feb 29 leap range for archiveYears
    expect(c.archiveCutoff).toBe("2024-02-28T12:00:00.000Z");
    expect(c.archiveLeapStart).toBe("2024-02-29T00:00:00.000Z");
    expect(c.archiveLeapEnd).toBe("2024-02-29T12:00:00.000Z");
    // 2023 is not a leap year for auditYears=3
    expect(c.auditCutoff).toBe("2023-02-28T12:00:00.000Z");
    expect(c.auditLeapStart).toBeNull();
    expect(c.auditLeapEnd).toBeNull();
    expect(c.trash).toBe(new Date(now.getTime() - 10 * DAY_MS).toISOString());
    expect(c.inboxRead).toBe(new Date(now.getTime() - 5 * DAY_MS).toISOString());
    expect(c.inboxUnread).toBe(new Date(now.getTime() - 15 * DAY_MS).toISOString());
    expect(c.recent).toBe(new Date(now.getTime() - 7 * DAY_MS).toISOString());
    expect(c.businessSnapshots).toBe(new Date(now.getTime() - 30 * DAY_MS).toISOString());
    expect(c.expiredAuth).toBe(new Date(now.getTime() - 30 * DAY_MS).toISOString());
    expect(c.aiStuckLease).toBe(new Date(now.getTime() - 3_600_000).toISOString());
    expect(c.disabledUserReview).toBe(new Date(now.getTime() - 14 * DAY_MS).toISOString());
    // Fixed replay contract remains 30 days regardless of custom trashDays
    expect(c.replayResponse).toBe(new Date(now.getTime() - 30 * DAY_MS).toISOString());

    // Leap day -> non-leap year with archiveYears=2
    const fromLeap = retentionCutoffs(new Date("2028-02-29T12:00:00.000Z"), policy);
    expect(fromLeap.archiveCutoff).toBe("2026-02-28T23:59:59.999Z");
    expect(fromLeap.archiveLeapStart).toBeNull();

    // Leap day -> leap year with archiveYears=4: Feb 28 MUST NOT fold Feb 29 origins!
    const fromLeapYearFeb28 = retentionCutoffs(new Date("2028-02-28T12:00:00.000Z"), {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 4,
    });
    expect(fromLeapYearFeb28.archiveCutoff).toBe("2024-02-28T12:00:00.000Z");
    expect(fromLeapYearFeb28.archiveLeapStart).toBeNull();
    expect(fromLeapYearFeb28.archiveLeapEnd).toBeNull();

    const fromLeap4 = retentionCutoffs(new Date("2028-02-29T12:00:00.000Z"), {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 4,
    });
    expect(fromLeap4.archiveCutoff).toBe("2024-02-29T12:00:00.000Z");
    expect(fromLeap4.archiveLeapStart).toBeNull();

    // Century non-leap year 2100 MUST fold 2096-02-29 onto 2100-02-28.
    const centuryNonLeap = retentionCutoffs(new Date("2100-02-28T12:00:00.000Z"), {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 4,
    });
    expect(centuryNonLeap.archiveCutoff).toBe("2096-02-28T12:00:00.000Z");
    expect(centuryNonLeap.archiveLeapStart).toBe("2096-02-29T00:00:00.000Z");
    expect(centuryNonLeap.archiveLeapEnd).toBe("2096-02-29T12:00:00.000Z");

    // Century leap year 2000 MUST NOT fold 1996-02-29 onto 2000-02-28.
    const centuryLeap = retentionCutoffs(new Date("2000-02-28T12:00:00.000Z"), {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 4,
    });
    expect(centuryLeap.archiveCutoff).toBe("1996-02-28T12:00:00.000Z");
    expect(centuryLeap.archiveLeapStart).toBeNull();
    expect(centuryLeap.archiveLeapEnd).toBeNull();
  });
});

describe("resolveRetentionPolicyFromEnv (unit)", () => {
  it("returns recommended defaults when env vars are unset or blank", () => {
    expect(resolveRetentionPolicyFromEnv({})).toEqual(DEFAULT_RETENTION_POLICY);
    expect(
      resolveRetentionPolicyFromEnv({
        PROOD_RETENTION_ARCHIVE_YEARS: "   ",
        PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS: "",
      }),
    ).toEqual(DEFAULT_RETENTION_POLICY);
  });

  it("parses valid custom values for every PROOD_RETENTION_* variable", () => {
    const policy = resolveRetentionPolicyFromEnv(
      {
        PROOD_RETENTION_ARCHIVE_YEARS: "7",
        PROOD_RETENTION_AUDIT_YEARS: "6",
        PROOD_RETENTION_TRASH_DAYS: "45",
        PROOD_RETENTION_INBOX_READ_DAYS: "14",
        PROOD_RETENTION_INBOX_UNREAD_DAYS: "60",
        PROOD_RETENTION_RECENT_ITEMS_DAYS: "21",
        PROOD_RETENTION_OUTBOX_DELIVERED_DAYS: "10",
        PROOD_RETENTION_AUTOMATION_DAYS: "15",
        PROOD_RETENTION_REALTIME_EVENTS_DAYS: "3",
        PROOD_RETENTION_EMAIL_NOTIFICATIONS_DAYS: "20",
        PROOD_RETENTION_SCHEDULED_JOB_RUNS_DAYS: "12",
        PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS: "32",
        PROOD_RETENTION_AI_PROPOSALS_DAYS: "18",
        PROOD_RETENTION_BUSINESS_SNAPSHOTS_DAYS: "25",
        PROOD_RETENTION_EXPIRED_AUTH_DAYS: "7",
        PROOD_RETENTION_DISABLED_USER_REVIEW_DAYS: "60",
      },
      { attachmentDeletedRetentionMs: 45 * DAY_MS },
    );
    expect(policy).toEqual({
      archiveYears: 7,
      auditYears: 6,
      trashDays: 45,
      inboxReadDays: 14,
      inboxUnreadDays: 60,
      recentItemsDays: 21,
      outboxDeliveredDays: 10,
      automationDays: 15,
      realtimeEventsDays: 3,
      emailNotificationsDays: 20,
      scheduledJobRunsDays: 12,
      aiExecutionLogsDays: 32,
      aiProposalsDays: 18,
      businessSnapshotsDays: 25,
      expiredAuthDays: 7,
      disabledUserReviewDays: 60,
    });
    expect(retentionPolicyToWindows(policy)).toEqual({
      outboxDeliveredMs: 10 * DAY_MS,
      automationUnconfirmedMs: 15 * DAY_MS,
      automationReceiptsMs: 15 * DAY_MS,
      realtimeEventsMs: 3 * DAY_MS,
      emailNotificationsMs: 20 * DAY_MS,
      scheduledJobRunsMs: 12 * DAY_MS,
      aiExecutionLogsMs: 32 * DAY_MS,
      aiProposalsMs: 18 * DAY_MS,
      businessSnapshotsMs: 25 * DAY_MS,
      expiredAuthMs: 7 * DAY_MS,
      workflowDeliveriesMs: 15 * DAY_MS,
      taskRecurrenceRunsMs: 12 * DAY_MS,
      githubWebhookDeliveriesMs: 15 * DAY_MS,
    });
  });

  it("rejects invalid syntax, out-of-range values, and lower-bound violations naming the env var", () => {
    for (const [env, expectedVar] of [
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "abc" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "-1" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "0" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "3.5" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "1e2" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_ARCHIVE_YEARS: "101" }, "PROOD_RETENTION_ARCHIVE_YEARS"],
      [{ PROOD_RETENTION_TRASH_DAYS: "36501" }, "PROOD_RETENTION_TRASH_DAYS"],
      [{ PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS: "31" }, "PROOD_RETENTION_AI_EXECUTION_LOGS_DAYS"],
    ] as const) {
      expect(() => resolveRetentionPolicyFromEnv(env)).toThrow(RangeError);
      expect(() => resolveRetentionPolicyFromEnv(env)).toThrow(expectedVar);
    }
  });

  it("rejects cross-setting inconsistencies for inbox and attachment vs trash retention", () => {
    expect(() =>
      resolveRetentionPolicyFromEnv({ PROOD_RETENTION_INBOX_READ_DAYS: "91" }),
    ).toThrow(/PROOD_RETENTION_INBOX_READ_DAYS.*PROOD_RETENTION_INBOX_UNREAD_DAYS/);

    expect(() =>
      resolveRetentionPolicyFromEnv({ PROOD_RETENTION_TRASH_DAYS: "45" }),
    ).toThrow(/PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS.*PROOD_RETENTION_TRASH_DAYS/);

    expect(() =>
      resolveRetentionPolicyFromEnv({}, { attachmentDeletedRetentionMs: 29 * DAY_MS }),
    ).toThrow(/PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS.*PROOD_RETENTION_TRASH_DAYS/);

    expect(() =>
      validateRetentionPolicy({ ...DEFAULT_RETENTION_POLICY, trashDays: 30 }, {
        attachmentDeletedRetentionMs: 30 * DAY_MS,
      }),
    ).not.toThrow();

    expect(() =>
      validateAttachmentRetentionDurationMs(
        30 * DAY_MS + 0.5,
        "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS",
        1,
      ),
    ).toThrow(RangeError);
    expect(() =>
      validateAttachmentRetentionDurationMs(
        Number.MAX_SAFE_INTEGER,
        "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS",
        1,
      ),
    ).toThrow(RangeError);

    expect(() =>
      validateRetentionWindows({
        ...retentionPolicyToWindows(DEFAULT_RETENTION_POLICY),
        aiExecutionLogsMs: 0,
      }),
    ).toThrow(/aiExecutionLogsMs/);
    expect(() =>
      validateRetentionWindows({
        ...retentionPolicyToWindows(DEFAULT_RETENTION_POLICY),
        realtimeEventsMs: 100.5,
      }),
    ).toThrow(/realtimeEventsMs/);
  });

  it("warns only when auditYears is configured below the recommended 5 years", () => {
    expect(getRetentionPolicyWarnings(DEFAULT_RETENTION_POLICY)).toEqual([]);
    expect(
      getRetentionPolicyWarnings({ ...DEFAULT_RETENTION_POLICY, auditYears: 7 }),
    ).toEqual([]);
    expect(
      getRetentionPolicyWarnings({
        ...DEFAULT_RETENTION_POLICY,
        businessSnapshotsDays: 14,
        expiredAuthDays: 7,
      }),
    ).toEqual([]);
    const warnings = getRetentionPolicyWarnings({
      ...DEFAULT_RETENTION_POLICY,
      auditYears: 3,
      businessSnapshotsDays: 14,
      expiredAuthDays: 7,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("PROOD_RETENTION_AUDIT_YEARS");
    expect(warnings[0]).toContain("3");
  });
});
