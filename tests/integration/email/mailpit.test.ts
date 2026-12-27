import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  enqueueEmailNotificationInTx,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createMailpitClient,
  createSmtpEmailTransport,
} from "@prood/integration-email";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const MAILPIT_SMTP_HOST = process.env.PROOD_MAILPIT_SMTP_HOST ?? "127.0.0.1";
const MAILPIT_SMTP_PORT = Number(process.env.PROOD_MAILPIT_SMTP_PORT ?? "1025");
const MAILPIT_HTTP_URL =
  process.env.PROOD_MAILPIT_HTTP_URL ?? "http://127.0.0.1:8025";

const mailpit = createMailpitClient(MAILPIT_HTTP_URL);
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  await mailpit.deleteAll();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-mailpit-"));
  if (targetDb === "sqlite") {
    const db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    await db.migrate();
    return db;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_mailpit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  const db = createPostgresDatabase({ connectionString: url, schema });
  cleanups.push(async () => {
    await db.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await db.migrate();
  return db;
}

interface Seed {
  ids: ReturnType<typeof createSystemIdGenerator>;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  adminId: UserId;
  memberId: UserId;
  approverId: UserId;
  todoStatusId: StatusId;
}

async function seedWorkspace(
  db: KyselyBackedDatabaseClient,
  timezone = "UTC",
): Promise<Seed> {
  const ids = createSystemIdGenerator();
  const now = "2026-12-06T08:00:00.000Z";
  const workspaceId = ids.next("wks");
  const projectId = ids.next("prj");
  const adminId = ids.next("usr");
  const memberId = ids.next("usr");
  const approverId = ids.next("usr");
  const todoStatusId = ids.next("sts");

  await db.uow.run(async (repos) => {
    await repos.users.create({
      id: adminId,
      email: "admin-mp@example.com",
      displayName: "Admin MP",
      isInstanceAdmin: true,
      createdAt: now,
    });
    await repos.users.create({
      id: memberId,
      email: "member-mp@example.com",
      displayName: "Member MP",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.users.create({
      id: approverId,
      email: "approver-mp@example.com",
      displayName: "Approver MP",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.workspaces.create({
      id: workspaceId,
      name: "Mailpit Test Workspace",
      slug: `mp-${workspaceId.slice(-6)}`,
      createdAt: now,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      devProjectsEnabled: true,
      defaultLocale: "en",
      timezone,
      updatedAt: now,
    });
    for (const [userId, role] of [
      [adminId, "admin"],
      [memberId, "member"],
      [approverId, "member"],
    ] as const) {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId,
        role,
        createdAt: now,
      });
    }
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Mailpit Project",
      kind: "general",
      description: "",
      visibility: "workspace",
      createdAt: now,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId,
      name: "Todo",
      category: "todo",
      position: 0,
      createdAt: now,
    });
  });

  return {
    ids,
    workspaceId,
    projectId,
    adminId,
    memberId,
    approverId,
    todoStatusId,
  };
}

function actor(userId: UserId): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
}

function createMailpitTransport() {
  const transport = createSmtpEmailTransport({
    host: MAILPIT_SMTP_HOST,
    port: MAILPIT_SMTP_PORT,
    secure: false,
    from: "Prood Notifications <no-reply@prood.local>",
  });
  cleanups.push(async () => {
    await transport.close?.();
  });
  return transport;
}

describe(`Stage 4 PR 25: Real Mailpit SMTP integration (${targetDb})`, () => {
  it("delivers Japanese display names, subject and bodies to exactly one mailbox", async () => {
    const transport = createSmtpEmailTransport({
      host: MAILPIT_SMTP_HOST,
      port: MAILPIT_SMTP_PORT,
      from: '"Prood, プロジェクト通知" <notify@prood.local>',
    });
    cleanups.push(async () => { await transport.close?.(); });
    const message = {
      to: "member+notice@example.test",
      subject: "【承認依頼】来期の投資計画をご確認ください",
      text: "四半期の見通しを更新しました。",
      html: "<p>四半期の見通しを更新しました。</p>",
    };
    await transport.sendMail(message);
    const messages = await mailpit.listMessages();
    expect(messages).toHaveLength(1);
    const detail = await mailpit.getMessage(messages[0]!.ID);
    expect(detail.From).toMatchObject({ Name: "Prood, プロジェクト通知", Address: "notify@prood.local" });
    expect(detail.To.map(recipient => recipient.Address)).toEqual([message.to]);
    expect(detail.Subject).toBe(message.subject);
    expect(detail.Text.trim()).toBe(message.text);
    expect(detail.HTML).toContain(message.html);
    const headers = await mailpit.getHeaders(detail.ID);
    expect(headers.To).toHaveLength(1);
    expect(headers.From).toHaveLength(1);
    expect(headers.Cc).toBeUndefined();
    expect(headers.Bcc).toBeUndefined();
  });

  it("delivers task_assigned, mention, due_reminder, and approval_requested through real Nodemailer -> Mailpit with zero duplicates and minimal content", async () => {
    const db = await createIsolatedDb();
    const seed = await seedWorkspace(db, "UTC");
    let now = new Date("2026-12-06T08:00:00.000Z");
    const clock = { now: () => now };

    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: seed.ids,
      clock,
    });

    const taskRes = await work.createTask(actor(seed.adminId), seed.projectId, {
      title: "SECRET_TITLE_BEARER_TOKEN_12345",
      description: "SUPER_SECRET_DESCRIPTION_PASSWORD_99999",
      assigneeId: seed.memberId,
      dueOn: "2026-12-06",
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;
    const taskId = taskRes.data.task.id;

    const commentRes = await work.createTaskComment(
      actor(seed.adminId),
      taskId,
      { body: "Please inspect @member-mp@example.com secret=top_secret_val" },
    );
    expect(commentRes.ok).toBe(true);

    const approvalRes = await work.requestTaskApproval(
      actor(seed.memberId),
      taskId,
      { approverUserId: seed.approverId, note: "Ready to deploy" },
    );
    expect(approvalRes.ok).toBe(true);

    now = new Date("2026-12-06T07:59:00.000Z");
    const scheduleRes = await work.createScheduledJob(
      actor(seed.adminId),
      seed.projectId,
      {
        name: "Daily due reminder",
        kind: "due_reminder",
        cronExpr: "0 8 * * *",
        config: { triggerKinds: ["due_today"], notifyHour: 8 },
      },
    );
    expect(scheduleRes.ok).toBe(true);

    now = new Date("2026-12-06T08:05:00.000Z");

    const transportA = createMailpitTransport();
    const transportB = createMailpitTransport();
    expect(await transportA.verify?.()).toBe(true);

    const workerA = createProodWorker({
      uow: db.uow,
      workerId: "wrk_mp_a",
      clock,
      idGenerator: seed.ids,
      emailTransport: transportA,
      emailAppBaseUrl: "http://127.0.0.1:3000",
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    const workerB = createProodWorker({
      uow: db.uow,
      workerId: "wrk_mp_b",
      clock,
      idGenerator: seed.ids,
      emailTransport: transportB,
      emailAppBaseUrl: "http://127.0.0.1:3000",
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    await workerA.runSchedulesOnce();

    // Replay duplicate enqueue attempt before sending -> must be ignored
    await db.uow.run(async (repos) => {
      const dup = await enqueueEmailNotificationInTx(
        repos,
        { idGenerator: seed.ids, clock },
        {
          workspaceId: seed.workspaceId,
          projectId: seed.projectId,
          recipientUserId: seed.memberId,
          kind: "task_assigned",
          sourceEventId: "evt_mailpit_dup",
          taskId,
          taskVersion: 1,
        },
      );
      expect(dup).toBeNull();
    });

    // Race both workers concurrently against Mailpit
    await Promise.all([
      workerA.runEmailNotificationsOnce(),
      workerB.runEmailNotificationsOnce(),
    ]);

    const messages = await mailpit.listMessages();
    expect(messages).toHaveLength(4);

    const kinds: string[] = [];
    for (const summary of messages) {
      const detail = await mailpit.getMessage(summary.ID);
      const headers = await mailpit.getHeaders(summary.ID);
      const kind = headers["X-Prood-Notification-Kind"]?.[0];
      expect(kind).toBeTruthy();
      kinds.push(kind!);
      expect(headers["Auto-Submitted"]?.[0]).toBe("auto-generated");
      expect(headers["X-Prood-Content-Policy"]?.[0]).toBe("minimal");

      // Minimal content policy: zero task title/description/comment secrets in real SMTP payload
      expect(detail.Subject).not.toContain("SECRET_TITLE_BEARER_TOKEN_12345");
      expect(detail.Text).not.toContain("SECRET_TITLE_BEARER_TOKEN_12345");
      expect(detail.Text).not.toContain("SUPER_SECRET_DESCRIPTION_PASSWORD_99999");
      expect(detail.Text).not.toContain("top_secret_val");
      expect(detail.HTML).not.toContain("SECRET_TITLE_BEARER_TOKEN_12345");
    }

    expect(kinds.sort()).toEqual([
      "approval_requested",
      "due_reminder",
      "mention",
      "task_assigned",
    ]);
  });

  it("delivers zero messages to Mailpit when project visibility is revoked pre-send, and delivers 1 consolidated digest email for digest mode", async () => {
    const db = await createIsolatedDb();
    const seed = await seedWorkspace(db, "Asia/Tokyo");
    // 2026-12-06 08:00 JST = 2026-12-05T23:00:00Z
    let now = new Date("2026-12-05T23:00:00.000Z");
    const clock = { now: () => now };

    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: seed.ids,
      clock,
    });

    // 1. Revoked visibility case for approver (immediate mode, standard policy)
    await work.updateNotificationPreferences(
      actor(seed.approverId),
      seed.workspaceId,
      { contentPolicy: "standard" },
    );
    const secretProjectId = seed.ids.next("prj");
    const secretStatusId = seed.ids.next("sts");
    await db.uow.run(async (repos) => {
      await repos.projects.create({
        id: secretProjectId,
        workspaceId: seed.workspaceId,
        name: "Confidential Project",
        kind: "general",
        description: "",
        visibility: "workspace",
        createdAt: now.toISOString(),
      });
      await repos.statuses.create({
        id: secretStatusId,
        workspaceId: seed.workspaceId,
        projectId: secretProjectId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt: now.toISOString(),
      });
    });

    const revokedTask = await work.createTask(
      actor(seed.adminId),
      secretProjectId,
      {
        title: "DO_NOT_SEND_REVOKED_SECRET",
        assigneeId: seed.approverId,
      },
    );
    expect(revokedTask.ok).toBe(true);

    // Privatize project before worker executes
    await db.kysely
      .updateTable("projects")
      .set({ visibility: "private" })
      .where("id", "=", secretProjectId)
      .execute();

    // 2. Digest mode case for member (09:00 JST, standard policy with secret redaction)
    await work.updateNotificationPreferences(
      actor(seed.memberId),
      seed.workspaceId,
      { deliveryMode: "digest", digestHour: 9, contentPolicy: "standard" },
    );
    await work.createTask(actor(seed.adminId), seed.projectId, {
      title: "Digest item 1 api_key=must_be_redacted_123",
      assigneeId: seed.memberId,
    });
    await work.createTask(actor(seed.adminId), seed.projectId, {
      title: "Digest item 2",
      assigneeId: seed.memberId,
    });

    const transport = createMailpitTransport();
    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: seed.ids,
      emailTransport: transport,
      emailAppBaseUrl: "http://127.0.0.1:3000",
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    // Run at 08:30 JST: revoked immediate notification is suppressed (0 emails in Mailpit), digest waits until 09:00 JST
    now = new Date("2026-12-05T23:30:00.000Z");
    const preDigest = await worker.runEmailNotificationsOnce();
    expect(preDigest.suppressed).toBe(1);
    expect(preDigest.sent).toBe(0);
    expect(await mailpit.listMessages()).toHaveLength(0);

    // Advance to 09:05 JST -> 2 queued notifications consolidated into 1 digest email in Mailpit
    now = new Date("2026-12-06T00:05:00.000Z");
    const postDigest = await worker.runEmailNotificationsOnce();
    expect(postDigest.sent).toBe(2);

    const messages = await mailpit.listMessages();
    expect(messages).toHaveLength(1);
    const detail = await mailpit.getMessage(messages[0]!.ID);
    expect(detail.To.map((t) => t.Address)).toContain("member-mp@example.com");
    expect(detail.Text).toContain("Digest item 1");
    expect(detail.Text).toContain("Digest item 2");
    expect(detail.Text).not.toContain("must_be_redacted_123");
    expect(detail.Text).toContain("[REDACTED]");
    expect(detail.Text).not.toContain("DO_NOT_SEND_REVOKED_SECRET");
  });
});
