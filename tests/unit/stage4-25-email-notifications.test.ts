import { describe, expect, it } from "vitest";
import {
  buildEmailDedupeKey,
  computeNextDigestAt,
  isValidDigestHour,
  isValidEmailContentPolicy,
  isValidEmailDeliveryMode,
  isValidEmailNotificationKind,
  isValidEntityId,
  redactEmailText,
  renderDigestEmail,
  renderNotificationEmail,
  sanitizeEmailHeader,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";
import {
  createSmtpEmailTransportFromEnv,
  EmailSendError,
  isPermanentSmtpError,
} from "@prood/integration-email";

const USER_A = "usr_01J0000000000000000000000A" as UserId;
const USER_B = "usr_01J0000000000000000000000B" as UserId;
const TASK_1 = "tsk_01J00000000000000000000001" as TaskPublicId;
const TASK_2 = "tsk_01J00000000000000000000002" as TaskPublicId;

describe("Stage 4 PR 25: Domain email notification helpers", () => {
  it("validates notification modes, policies, kinds, hours, and eml entity IDs", () => {
    expect(isValidEmailDeliveryMode("immediate")).toBe(true);
    expect(isValidEmailDeliveryMode("digest")).toBe(true);
    expect(isValidEmailDeliveryMode("off")).toBe(true);
    expect(isValidEmailDeliveryMode("weekly")).toBe(false);

    expect(isValidEmailContentPolicy("minimal")).toBe(true);
    expect(isValidEmailContentPolicy("standard")).toBe(true);
    expect(isValidEmailContentPolicy("full")).toBe(false);

    expect(isValidEmailNotificationKind("task_assigned")).toBe(true);
    expect(isValidEmailNotificationKind("mention")).toBe(true);
    expect(isValidEmailNotificationKind("comment")).toBe(true);
    expect(isValidEmailNotificationKind("due_reminder")).toBe(true);
    expect(isValidEmailNotificationKind("approval_requested")).toBe(true);
    expect(isValidEmailNotificationKind("approval_decided")).toBe(true);
    expect(isValidEmailNotificationKind("unknown")).toBe(false);

    expect(isValidDigestHour(0)).toBe(true);
    expect(isValidDigestHour(9)).toBe(true);
    expect(isValidDigestHour(23)).toBe(true);
    expect(isValidDigestHour(-1)).toBe(false);
    expect(isValidDigestHour(24)).toBe(false);
    expect(isValidDigestHour(9.5)).toBe(false);

    expect(isValidEntityId("eml", "eml_01j00000000000000000000001")).toBe(true);
    expect(isValidEntityId("eml", "tsk_01j00000000000000000000001")).toBe(false);
  });

  it("builds deterministic dedupe keys per kind and recipient", () => {
    const k1 = buildEmailDedupeKey({
      kind: "task_assigned",
      recipientUserId: USER_A,
      sourceEventId: "evt_1",
      taskId: TASK_1,
      taskVersion: 3,
    });
    const k1Replay = buildEmailDedupeKey({
      kind: "task_assigned",
      recipientUserId: USER_A,
      sourceEventId: "evt_2",
      taskId: TASK_1,
      taskVersion: 3,
    });
    const k1NextVersion = buildEmailDedupeKey({
      kind: "task_assigned",
      recipientUserId: USER_A,
      sourceEventId: "evt_3",
      taskId: TASK_1,
      taskVersion: 4,
    });
    const kOtherRecipient = buildEmailDedupeKey({
      kind: "task_assigned",
      recipientUserId: USER_B,
      sourceEventId: "evt_1",
      taskId: TASK_1,
      taskVersion: 3,
    });
    expect(k1).toBe(k1Replay);
    expect(k1).not.toBe(k1NextVersion);
    expect(k1).not.toBe(kOtherRecipient);

    const mention1 = buildEmailDedupeKey({
      kind: "mention",
      recipientUserId: USER_A,
      sourceEventId: "evt_m1",
      commentId: "cmt_1",
    });
    const mention1Replay = buildEmailDedupeKey({
      kind: "mention",
      recipientUserId: USER_A,
      sourceEventId: "evt_m2",
      commentId: "cmt_1",
    });
    expect(mention1).toBe(mention1Replay);

    const due1 = buildEmailDedupeKey({
      kind: "due_reminder",
      recipientUserId: USER_A,
      sourceEventId: "evt_d1",
      taskId: TASK_1,
      slotKey: "2026-12-10",
    });
    const due1Replay = buildEmailDedupeKey({
      kind: "due_reminder",
      recipientUserId: USER_A,
      sourceEventId: "evt_d2",
      taskId: TASK_1,
      slotKey: "2026-12-10",
    });
    expect(due1).toBe(due1Replay);

    const appr1 = buildEmailDedupeKey({
      kind: "approval_requested",
      recipientUserId: USER_A,
      sourceEventId: "evt_a1",
      approvalId: "apr_1",
    });
    const appr1Replay = buildEmailDedupeKey({
      kind: "approval_requested",
      recipientUserId: USER_A,
      sourceEventId: "evt_a2",
      approvalId: "apr_1",
    });
    expect(appr1).toBe(appr1Replay);
  });

  it("sanitizes SMTP headers and redacts credentials from text", () => {
    expect(
      sanitizeEmailHeader("Hello\r\nBcc: evil@attacker.example\nWorld\u0000!"),
    ).toBe("Hello Bcc: evil@attacker.example World !");

    const raw =
      "Fix Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def with api_key=sk_live_1234567890abcdef and ghp_abcdefghijklmnopqrstuvwxyz123456 and AKIAIOSFODNN7EXAMPLE";
    const redacted = redactEmailText(raw);
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("sk_live_1234567890abcdef");
    expect(redacted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).toContain("[REDACTED]");
  });

  it("enforces minimal secret exposure in minimal policy and redacts/escapes in standard policy", () => {
    const secretTitle =
      "Rotate <script>alert(1)</script> api_key=super_secret_token_12345";
    const minimal = renderNotificationEmail({
      kind: "task_assigned",
      contentPolicy: "minimal",
      workspaceId: "wks_01J00000000000000000000001",
      workspaceName: "Acme Corp",
      issueKey: "ENG-42",
      taskId: TASK_1,
      taskTitle: secretTitle,
      appBaseUrl: "https://prood.example.com",
      dedupeKey: "dedupe_1",
    });

    expect(minimal.subject).toContain("ENG-42");
    expect(minimal.subject).not.toContain("Rotate");
    expect(minimal.subject).not.toContain("super_secret_token_12345");
    expect(minimal.text).not.toContain("Rotate");
    expect(minimal.text).not.toContain("super_secret_token_12345");
    expect(minimal.html).not.toContain("Rotate");
    expect(minimal.html).not.toContain("<script>");
    expect(minimal.text).toContain(
      "https://prood.example.com/?workspace=wks_01J00000000000000000000001&task=tsk_01J00000000000000000000001",
    );
    expect(minimal.headers["X-Prood-Content-Policy"]).toBe("minimal");
    expect(minimal.headers["X-Prood-Notification-Kind"]).toBe("task_assigned");
    expect(minimal.headers["Auto-Submitted"]).toBe("auto-generated");

    const standard = renderNotificationEmail({
      kind: "task_assigned",
      contentPolicy: "standard",
      workspaceId: "wks_01J00000000000000000000001",
      workspaceName: "Acme Corp",
      issueKey: "ENG-42",
      taskId: TASK_1,
      taskTitle: secretTitle,
      appBaseUrl: "https://prood.example.com",
      dedupeKey: "dedupe_2",
    });

    expect(standard.text).toContain("Rotate");
    expect(standard.text).not.toContain("super_secret_token_12345");
    expect(standard.text).toContain("[REDACTED]");
    expect(standard.html).not.toContain("<script>");
    expect(standard.html).toContain("&lt;script&gt;");
    expect(standard.headers["X-Prood-Content-Policy"]).toBe("standard");
  });

  it("links taskless workflow approval requests to the approvals tab", () => {
    const message = renderNotificationEmail({
      kind: "approval_requested",
      contentPolicy: "minimal",
      workspaceId: "wks_01J00000000000000000000001",
      workspaceName: "Acme",
      appBaseUrl: "https://prood.example.com",
      dedupeKey: "approval_example",
    });
    expect(message.text).toContain("&view=inbox&inboxFilter=approvals");
  });

  it("renders minimal and standard digest emails cleanly", () => {
    const items = [
      {
        kind: "task_assigned" as const,
        taskId: TASK_1,
        issueKey: "ENG-1",
        taskTitle: "Top secret password=hunter2",
      },
      {
        kind: "due_reminder" as const,
        taskId: TASK_2,
        issueKey: "ENG-2",
        taskTitle: "Ship release",
        dueOn: "2026-12-10",
      },
    ];

    const minimal = renderDigestEmail({
      contentPolicy: "minimal",
      workspaceId: "wks_01J00000000000000000000001",
      workspaceName: "Acme",
      dateIso: "2026-12-06",
      appBaseUrl: "https://prood.example.com",
      dedupeKey: "digest_1",
      items,
    });
    expect(minimal.subject).toContain("2 notifications");
    expect(minimal.text).not.toContain("Top secret");
    expect(minimal.text).not.toContain("hunter2");
    expect(minimal.text).toContain("ENG-1");
    expect(minimal.text).toContain("ENG-2");
    expect(minimal.text).toContain(
      "https://prood.example.com/?workspace=wks_01J00000000000000000000001&view=inbox",
    );
    expect(minimal.html).toContain(
      'href="https://prood.example.com/?workspace=wks_01J00000000000000000000001&amp;view=inbox"',
    );

    const standard = renderDigestEmail({
      contentPolicy: "standard",
      workspaceId: "wks_01J00000000000000000000001",
      workspaceName: "Acme",
      dateIso: "2026-12-06",
      appBaseUrl: "https://prood.example.com",
      dedupeKey: "digest_2",
      items,
    });
    expect(standard.text).toContain("Top secret");
    expect(standard.text).not.toContain("hunter2");
    expect(standard.text).toContain("[REDACTED]");
    expect(standard.text).toContain("Ship release");
  });

  it("computes next digest send timestamp in workspace IANA timezone", () => {
    // 2026-12-06 08:30 JST (2026-12-05T23:30:00Z), digestHour = 9 -> 2026-12-06 09:00 JST = 2026-12-06T00:00:00Z
    const before = computeNextDigestAt(
      new Date("2026-12-05T23:30:00.000Z"),
      9,
      "Asia/Tokyo",
    );
    expect(before.toISOString()).toBe("2026-12-06T00:00:00.000Z");

    // 2026-12-06 09:00 JST (already at digestHour) -> next day 09:00 JST
    const atHour = computeNextDigestAt(
      new Date("2026-12-06T00:00:00.000Z"),
      9,
      "Asia/Tokyo",
    );
    expect(atHour.toISOString()).toBe("2026-12-07T00:00:00.000Z");

    // UTC timezone check
    const utcNext = computeNextDigestAt(
      new Date("2026-12-06T15:10:00.000Z"),
      18,
      "UTC",
    );
    expect(utcNext.toISOString()).toBe("2026-12-06T18:00:00.000Z");
  });
});

describe("Stage 4 PR 25: @prood/integration-email helpers", () => {
  it("classifies permanent recipient bounces vs auth/config errors vs transient SMTP errors", () => {
    expect(isPermanentSmtpError({ responseCode: 550, message: "No such user" })).toEqual({
      permanent: true,
      recipientBounce: true,
      responseCode: 550,
      message: "No such user",
    });
    expect(
      isPermanentSmtpError({
        code: "EAUTH",
        responseCode: 535,
        message: "535 5.7.8 Authentication credentials invalid",
      }),
    ).toEqual({
      permanent: false,
      recipientBounce: false,
      responseCode: 535,
      message: "535 5.7.8 Authentication credentials invalid",
    });
    expect(
      isPermanentSmtpError({
        responseCode: 502,
        message: "502 Command not implemented",
      }),
    ).toEqual({
      permanent: true,
      recipientBounce: false,
      responseCode: 502,
      message: "502 Command not implemented",
    });
    expect(isPermanentSmtpError({ responseCode: 421, message: "Try again later" })).toEqual({
      permanent: false,
      recipientBounce: false,
      responseCode: 421,
      message: "Try again later",
    });
    expect(isPermanentSmtpError(new Error("connect ECONNREFUSED"))).toEqual({
      permanent: false,
      recipientBounce: false,
      message: "connect ECONNREFUSED",
    });
    expect(
      isPermanentSmtpError(
        new EmailSendError("Mailbox unavailable", {
          permanent: true,
          responseCode: 551,
        }),
      ),
    ).toEqual({
      permanent: true,
      recipientBounce: true,
      responseCode: 551,
      message: "Mailbox unavailable",
    });
    expect(
      isPermanentSmtpError({
        message: "Rejected",
        rejectedErrors: [{ responseCode: 553 }],
      }),
    ).toEqual({
      permanent: true,
      recipientBounce: true,
      responseCode: 553,
      message: "Rejected",
    });
  });

  it("returns undefined when PROOD_SMTP_HOST is unset and validates env options", () => {
    expect(createSmtpEmailTransportFromEnv({})).toBeUndefined();
    expect(createSmtpEmailTransportFromEnv({ PROOD_SMTP_HOST: "   " })).toBeUndefined();

    const configured = createSmtpEmailTransportFromEnv({
      PROOD_SMTP_HOST: "127.0.0.1",
      PROOD_SMTP_PORT: "1025",
      PROOD_SMTP_SECURE: "false",
      PROOD_SMTP_FROM: "Prood Test <test@prood.local>",
      PROOD_APP_BASE_URL: "http://127.0.0.1:3000",
    });
    expect(configured).toBeDefined();
    expect(configured?.appBaseUrl).toBe("http://127.0.0.1:3000");

    expect(() =>
      createSmtpEmailTransportFromEnv({
        PROOD_SMTP_HOST: "127.0.0.1",
        PROOD_SMTP_PORT: "99999",
      }),
    ).toThrow(/PROOD_SMTP_PORT/);

    expect(() =>
      createSmtpEmailTransportFromEnv({
        PROOD_SMTP_HOST: "127.0.0.1",
        PROOD_SMTP_SECURE: "maybe",
      }),
    ).toThrow(/Invalid boolean/);
  });
});
