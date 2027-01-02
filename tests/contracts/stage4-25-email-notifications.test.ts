import { guardRejectedWrite } from "./rejected-write.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  enqueueEmailNotificationInTx,
  type EmailTransportPort,
  type OutboundEmailMessage,
} from "@prood/application";
import type {
  DbDriverKind,
  EmailNotificationDeliveryListResponse,
  NotificationPreferencesResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { EmailSendError } from "@prood/integration-email";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage4-25-email-test-secret-32-chars";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDb {
  openClient: () => KyselyBackedDatabaseClient;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const dir = mkdtempSync(join(tmpdir(), "prood-25-"));
  const opened: KyselyBackedDatabaseClient[] = [];
  if (targetDb === "sqlite") {
    const filePath = join(dir, "prood.sqlite");
    cleanups.push(async () => {
      for (const c of opened) await c.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      openClient: () => {
        const c = createSqliteDatabase({ filePath });
        opened.push(c);
        return c;
      },
    };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_25_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  cleanups.push(async () => {
    for (const c of opened) await c.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    openClient: () => {
      const c = createPostgresDatabase({ connectionString: url, schema });
      opened.push(c);
      return c;
    },
  };
}

interface Fixture {
  db: KyselyBackedDatabaseClient;
  ids: ReturnType<typeof createSystemIdGenerator>;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  adminId: UserId;
  memberId: UserId;
  approverId: UserId;
  todoStatusId: StatusId;
}

async function seedFixture(
  db: KyselyBackedDatabaseClient,
  timezone = "Asia/Tokyo",
): Promise<Fixture> {
  const ids = createSystemIdGenerator();
  const now = "2026-12-06T00:00:00.000Z";
  const workspaceId = ids.next("wks");
  const projectId = ids.next("prj");
  const adminId = ids.next("usr");
  const memberId = ids.next("usr");
  const approverId = ids.next("usr");
  const todoStatusId = ids.next("sts");

  await db.uow.run(async (repos) => {
    await repos.users.create({
      id: adminId,
      email: "admin-25@example.com",
      displayName: "Admin 25",
      isInstanceAdmin: true,
      createdAt: now,
    });
    await repos.users.create({
      id: memberId,
      email: "member-25@example.com",
      displayName: "Member 25",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.users.create({
      id: approverId,
      email: "approver-25@example.com",
      displayName: "Approver 25",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.workspaces.create({
      id: workspaceId,
      name: "PR 25 Workspace",
      slug: `pr25-${workspaceId.slice(-6)}`,
      createdAt: now,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      devProjectsEnabled: true,
      defaultLocale: "en",
      timezone,
      updatedAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: adminId,
      role: "admin",
      createdAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: memberId,
      role: "member",
      createdAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: approverId,
      role: "member",
      createdAt: now,
    });
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Alpha Project",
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
    db,
    ids,
    workspaceId,
    projectId,
    adminId,
    memberId,
    approverId,
    todoStatusId,
  };
}

function makeActor(userId: UserId): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
}

function createRecordingTransport(
  onSend?: (message: OutboundEmailMessage, index: number) => Promise<void> | void,
): { transport: EmailTransportPort; sent: OutboundEmailMessage[] } {
  const sent: OutboundEmailMessage[] = [];
  let seq = 0;
  return {
    sent,
    transport: {
      async sendMail(message) {
        seq += 1;
        if (onSend) {
          await onSend(message, seq);
        }
        sent.push(message);
        return { messageId: `<msg-${seq}@prood.test>` };
      },
    },
  };
}

function extractCookies(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(";")[0]).join("; ");
}

describe(`Stage 4 PR 25: Email notifications (${targetDb})`, () => {
  it("upgrades cleanly from v28 to v29 and is idempotent on re-run", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    const atV28 = await db.migrate({ targetVersion: 28 });
    expect(atV28.currentVersion).toBe(28);

    const upgraded = await db.migrate();
    expect(upgraded).toEqual({ appliedVersions: [29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    const again = await db.migrate();
    expect(again).toEqual({ appliedVersions: [], currentVersion: 90 });
  });

  it("delivers task_assigned, mention, due_reminder, and approval_requested once with zero duplicates on replay or concurrent workers", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-06T08:00:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });

    const admin = makeActor(fx.adminId);
    const member = makeActor(fx.memberId);

    // 1. task_assigned (admin assigns task to member)
    const createdTask = await work.createTask(admin, fx.projectId, {
      title: "Top secret rotate api_key=leak_me_not",
      description: "Confidential description password=do_not_leak",
      assigneeId: fx.memberId,
      dueOn: "2026-12-06",
    });
    expect(createdTask.ok).toBe(true);
    if (!createdTask.ok) return;
    const taskId = createdTask.data.task.id;

    // 2. @mention (admin mentions member in comment)
    const commentRes = await work.createTaskComment(admin, taskId, {
      body: "Hey @member-25@example.com please check this secret password=xyz",
    });
    expect(commentRes.ok).toBe(true);
    if (!commentRes.ok) return;

    // 3. approval_requested (member requests approval from approver)
    const approvalRes = await work.requestTaskApproval(member, taskId, {
      approverUserId: fx.approverId,
      note: "Please approve deployment",
    });
    expect(approvalRes.ok).toBe(true);

    // 4. due_reminder via scheduled job (runs at 08:00 UTC)
    currentTime = new Date("2026-12-06T07:59:00.000Z");
    const scheduleRes = await work.createScheduledJob(admin, fx.projectId, {
      name: "Due date reminder",
      kind: "due_reminder",
      cronExpr: "0 8 * * *",
      config: { triggerKinds: ["due_today"], notifyHour: 8 },
    });
    expect(scheduleRes.ok).toBe(true);
    currentTime = new Date("2026-12-06T08:01:00.000Z");
    const dueWorker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      // Intentionally omit emailTransport: must NOT claim email_notifications!
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    await dueWorker.runSchedulesOnce();
    const unconfiguredEmailRes = await dueWorker.runEmailNotificationsOnce();
    expect(unconfiguredEmailRes.claimed).toBe(0);

    // Simulate duplicate event replay on the exact same dedupe keys
    await db.uow.run(async (repos) => {
      const dupAssign = await enqueueEmailNotificationInTx(
        repos,
        { idGenerator: fx.ids, clock },
        {
          workspaceId: fx.workspaceId,
          projectId: fx.projectId,
          recipientUserId: fx.memberId,
          kind: "task_assigned",
          sourceEventId: "evt_replay_1",
          taskId,
          taskVersion: 1,
        },
      );
      expect(dupAssign).toBeNull();

      const dupMention = await enqueueEmailNotificationInTx(
        repos,
        { idGenerator: fx.ids, clock },
        {
          workspaceId: fx.workspaceId,
          projectId: fx.projectId,
          recipientUserId: fx.memberId,
          kind: "mention",
          sourceEventId: "evt_replay_2",
          taskId,
          commentId: commentRes.data.comment.id,
        },
      );
      expect(dupMention).toBeNull();

      const dupDue = await enqueueEmailNotificationInTx(
        repos,
        { idGenerator: fx.ids, clock },
        {
          workspaceId: fx.workspaceId,
          projectId: fx.projectId,
          recipientUserId: fx.memberId,
          kind: "due_reminder",
          sourceEventId: "evt_replay_3",
          taskId,
          slotKey: `due_today:${taskId}:2026-12-06`,
          dueOn: "2026-12-06",
        },
      );
      expect(dupDue).toBeNull();
    });

    // Race 2 workers concurrently against the same DB
    const { transport, sent } = createRecordingTransport(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    const workerA = createProodWorker({
      uow: db.uow,
      workerId: "wrk_email_a",
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      emailAppBaseUrl: "https://prood.example.com",
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });
    const disabled = createProodWorker({ uow: db.uow, clock, emailTransport: transport, emailEnabled: false });
    expect((await disabled.runEmailNotificationsOnce()).claimed).toBe(0);
    const workerB = createProodWorker({
      uow: db.uow,
      workerId: "wrk_email_b",
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      emailAppBaseUrl: "https://prood.example.com",
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    await Promise.all([
      workerA.runEmailNotificationsOnce(),
      workerB.runEmailNotificationsOnce(),
    ]);

    // Expect strictly 4 emails: task_assigned, mention, approval_requested, due_reminder
    expect(sent).toHaveLength(4);
    const kinds = sent
      .map((m) => m.headers?.["X-Prood-Notification-Kind"])
      .sort();
    expect(kinds).toEqual([
      "approval_requested",
      "due_reminder",
      "mention",
      "task_assigned",
    ]);

    // Default contentPolicy is "minimal": zero task title, description, or secrets leaked
    for (const mail of sent) {
      expect(mail.subject).not.toContain("Top secret");
      expect(mail.subject).not.toContain("leak_me_not");
      expect(mail.text).not.toContain("Top secret");
      expect(mail.text).not.toContain("Confidential description");
      expect(mail.text).not.toContain("do_not_leak");
      expect(mail.text).not.toContain("password=xyz");
      expect(mail.html).not.toContain("leak_me_not");
    }

    const metrics = await workerA.getMetrics();
    expect(metrics.email?.sent).toBe(4);
    expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "notification.email.sent" && e.outcome === "succeeded")).toHaveLength(4);
    expect(metrics.email?.pending).toBe(0);
  });

  it("suppresses pre-send when member is removed, user is disabled, project is privatized, or task is deleted — with zero leak and Retraced denied audit", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    const clock = { now: () => new Date("2026-12-06T10:00:00.000Z") };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);

    // Enable standard policy for member and approver to prove ZERO leak even under standard
    await work.updateNotificationPreferences(makeActor(fx.memberId), fx.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(makeActor(fx.memberId), fx.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      contentPolicy: "standard",
    });
    await work.updateNotificationPreferences(makeActor(fx.approverId), fx.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(makeActor(fx.approverId), fx.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      contentPolicy: "standard",
    });

    // Case A: project privatized after assignment
    const taskA = await work.createTask(admin, fx.projectId, {
      title: "CLASSIFIED_PROJECT_SECRET_A",
      assigneeId: fx.memberId,
    });
    expect(taskA.ok).toBe(true);
    if (!taskA.ok) return;

    // Make project private so member (not a project member) loses read permission
    await db.kysely
      .updateTable("projects")
      .set({ visibility: "private" })
      .where("id", "=", fx.projectId)
      .execute();

    // Case B: second project where approver is disabled after assignment
    const projectBId = fx.ids.next("prj");
    const statusBId = fx.ids.next("sts");
    await db.uow.run(async (repos) => {
      await repos.projects.create({
        id: projectBId,
        workspaceId: fx.workspaceId,
        name: "Public B",
        kind: "general",
        description: "",
        visibility: "workspace",
        createdAt: clock.now().toISOString(),
      });
      await repos.statuses.create({
        id: statusBId,
        workspaceId: fx.workspaceId,
        projectId: projectBId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt: clock.now().toISOString(),
      });
    });
    const taskB = await work.createTask(admin, projectBId, {
      title: "CLASSIFIED_DISABLED_USER_SECRET_B",
      assigneeId: fx.approverId,
    });
    expect(taskB.ok).toBe(true);

    // Disable approver before worker runs
    await db.kysely
      .updateTable("users")
      .set({ disabled_at: clock.now().toISOString() })
      .where("id", "=", fx.approverId)
      .execute();

    // Case C: user removed from workspace after assignment
    const tempUserId = fx.ids.next("usr");
    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: tempUserId,
        email: "removed-25@example.com",
        displayName: "Removed User",
        isInstanceAdmin: false,
        createdAt: clock.now().toISOString(),
      });
      await repos.memberships.create({
        id: fx.ids.next("mbr"),
        workspaceId: fx.workspaceId,
        userId: tempUserId,
        role: "member",
        createdAt: clock.now().toISOString(),
      });
    });
    const taskC = await work.createTask(admin, projectBId, {
      title: "CLASSIFIED_REMOVED_MEMBER_SECRET_C",
      assigneeId: tempUserId,
    });
    expect(taskC.ok).toBe(true);
    await db.kysely
      .deleteFrom("workspace_memberships")
      .where("workspace_id", "=", fx.workspaceId)
      .where("user_id", "=", tempUserId)
      .execute();

    // Case D: task soft-deleted after assignment
    const taskD = await work.createTask(admin, projectBId, {
      title: "DELETED_TASK_SECRET_D",
      assigneeId: fx.memberId,
    });
    expect(taskD.ok).toBe(true);
    if (!taskD.ok) return;
    await db.kysely
      .updateTable("tasks")
      .set({ deleted_at: clock.now().toISOString() })
      .where("id", "=", taskD.data.task.id)
      .execute();

    const { transport, sent } = createRecordingTransport();
    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });
    const res = await worker.runEmailNotificationsOnce();
    expect(res.claimed).toBe(4);
    expect(res.sent).toBe(0);
    expect(res.suppressed).toBe(4);
    expect(sent).toHaveLength(0);

    // Check outbox suppression audit events & Retraced mapping
    const outboxEvents = await db.uow.run((repos) =>
      repos.outbox.listByWorkspace(fx.workspaceId),
    );
    const suppressedEvents = outboxEvents.filter(
      (e) => e.eventType === "notification.email.suppressed",
    );
    expect(suppressedEvents).toHaveLength(4);
    const history = await db.kysely.selectFrom("task_activity_events").select("event_id")
      .where("event_type", "=", "notification.email.suppressed").execute();
    expect(history.map(row => row.event_id).sort()).toEqual(suppressedEvents.map(e => e.eventId).sort());

    const byReason = new Map(suppressedEvents.map((e) => [e.reasonCode, e]));
    expect(byReason.get("project_hidden")?.outcome).toBe("denied");
    expect(byReason.get("user_disabled")?.outcome).toBe("denied");
    expect(byReason.get("member_removed")?.outcome).toBe("denied");
    expect(byReason.get("task_deleted")?.outcome).toBe("succeeded");

    const retracedDenied = mapOutboxEventToRetraced(byReason.get("project_hidden")!);
    expect(retracedDenied.action).toBe("notification.email.suppressed");
    expect(retracedDenied.is_failure).toBe(true);
    expect(retracedDenied.fields.prood_reason_code).toBe("project_hidden");
    expect(JSON.stringify(retracedDenied)).not.toContain("CLASSIFIED_PROJECT_SECRET_A");
  });

  it("supports digest consolidation in workspace timezone with per-item re-auth filtering and per-kind toggles", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "Asia/Tokyo");

    // 2026-12-06 07:30 JST = 2026-12-05T22:30:00Z
    let currentTime = new Date("2026-12-05T22:30:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);
    const member = makeActor(fx.memberId);

    // Configure member for daily digest at 09:00 JST, standard policy, mention disabled
    const prefRes = await work.updateNotificationPreferences(member, fx.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(member, fx.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      deliveryMode: "digest",
      digestHour: 9,
      contentPolicy: "standard",
      enabledKinds: { mention: false },
    });
    expect(prefRes.ok).toBe(true);

    // Create a second private-to-be project
    const project2Id = fx.ids.next("prj");
    const status2Id = fx.ids.next("sts");
    await db.uow.run(async (repos) => {
      await repos.projects.create({
        id: project2Id,
        workspaceId: fx.workspaceId,
        name: "Secret Project 2",
        kind: "general",
        description: "",
        visibility: "workspace",
        createdAt: currentTime.toISOString(),
      });
      await repos.statuses.create({
        id: status2Id,
        workspaceId: fx.workspaceId,
        projectId: project2Id,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt: currentTime.toISOString(),
      });
    });

    // Queue 2 task assignments (project 1 & project 2) + 1 mention (disabled -> not enqueued)
    const t1 = await work.createTask(admin, fx.projectId, {
      title: "Allowed task Authorization: Bearer secret123",
      assigneeId: fx.memberId,
    });
    expect(t1.ok).toBe(true);
    if (!t1.ok) return;

    const t2 = await work.createTask(admin, project2Id, {
      title: "Revoked project secret task",
      assigneeId: fx.memberId,
    });
    expect(t2.ok).toBe(true);

    await work.createTaskComment(admin, t1.data.task.id, {
      body: "Hi @member-25@example.com disabled mention",
    });

    // Privatize project 2 before digest hour
    await db.kysely
      .updateTable("projects")
      .set({ visibility: "private" })
      .where("id", "=", project2Id)
      .execute();

    const { transport, sent } = createRecordingTransport();
    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      emailAppBaseUrl: "https://prood.example.com",
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    // At 08:30 JST (before 09:00 JST) -> nothing sent yet
    currentTime = new Date("2026-12-05T23:30:00.000Z");
    const early = await worker.runEmailNotificationsOnce();
    expect(early.sent).toBe(0);
    expect(sent).toHaveLength(0);

    // At 09:01 JST (2026-12-06T00:01:00Z) -> 1 consolidated digest sent for allowed task only!
    currentTime = new Date("2026-12-06T00:01:00.000Z");
    const due = await worker.runEmailNotificationsOnce();
    expect(due.claimed).toBe(2);
    expect(due.suppressed).toBe(1);
    expect(due.sent).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("member-25@example.com");
    expect(sent[0]!.headers?.["X-Prood-Notification-Kind"]).toBe("digest");
    expect(sent[0]!.text).toContain("Allowed task");
    expect(sent[0]!.text).not.toContain("secret123");
    expect(sent[0]!.text).toContain("[REDACTED]");
    expect(sent[0]!.text).not.toContain("Revoked project secret task");
  });

  it("handles transient SMTP failure retries without breaking app writes, plus hard bounce auto-stop and admin reset", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-06T12:00:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);
    const member = makeActor(fx.memberId);

    // Create task while SMTP is temporarily failing (421)
    const t1 = await work.createTask(admin, fx.projectId, {
      title: "Transient outage task",
      assigneeId: fx.memberId,
    });
    expect(t1.ok).toBe(true);

    let failMode: "transient" | "ok" | "hard_bounce" = "transient";
    const { transport, sent } = createRecordingTransport(async () => {
      if (failMode === "transient") {
        throw new EmailSendError("421 Service temporarily unavailable", {
          permanent: false,
          responseCode: 421,
        });
      }
      if (failMode === "hard_bounce") {
        throw new EmailSendError("550 5.1.1 User unknown", {
          permanent: true,
          responseCode: 550,
        });
      }
    });

    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      retryBaseDelayMs: 5_000,
      maxRetryDelayMs: 60_000,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    // Attempt 1 fails transiently -> stays pending with backoff
    const r1 = await worker.runEmailNotificationsOnce();
    expect(r1.failed).toBe(1);
    expect(r1.sent).toBe(0);
    expect(sent).toHaveLength(0);

    // Before backoff expires -> not reclaimed
    currentTime = new Date("2026-12-06T12:00:02.000Z");
    const rEarly = await worker.runEmailNotificationsOnce();
    expect(rEarly.claimed).toBe(0);

    // After backoff expires + SMTP recovers -> delivers once!
    failMode = "ok";
    currentTime = new Date("2026-12-06T12:00:10.000Z");
    const r2 = await worker.runEmailNotificationsOnce();
    expect(r2.sent).toBe(1);
    expect(sent).toHaveLength(1);

    // Now simulate hard bounce (550) on a new task assignment
    failMode = "hard_bounce";
    const t2 = await work.createTask(admin, fx.projectId, {
      title: "Hard bounce task",
      assigneeId: fx.memberId,
    });
    expect(t2.ok).toBe(true);

    const r3 = await worker.runEmailNotificationsOnce();
    expect(r3.bounced).toBe(1);
    expect(r3.sent).toBe(0);

    // Preferences must now show deliveryStopped = true & bounceReason set
    const prefsAfterBounce = await work.getNotificationPreferences(member, fx.workspaceId);
    expect(prefsAfterBounce.ok).toBe(true);
    if (!prefsAfterBounce.ok) return;
    expect(prefsAfterBounce.data.preferences.deliveryStopped).toBe(true);
    expect(prefsAfterBounce.data.preferences.bounceCount).toBe(1);
    expect(prefsAfterBounce.data.preferences.bounceReason).toContain("550");

    // Subsequent task assignment must NOT enqueue or hit SMTP while stopped
    failMode = "ok";
    const t3 = await work.createTask(admin, fx.projectId, {
      title: "While stopped task",
      assigneeId: fx.memberId,
    });
    expect(t3.ok).toBe(true);
    const r4 = await worker.runEmailNotificationsOnce();
    expect(r4.claimed).toBe(0);
    expect(sent).toHaveLength(1);

    // Admin resets bounce -> delivery resumes
    const resetRes = await work.recordEmailBounce(admin, fx.workspaceId, {
      userId: fx.memberId,
      reset: true,
    });
    expect(resetRes.ok).toBe(true);
    if (!resetRes.ok) return;
    expect(resetRes.data.preferences.deliveryStopped).toBe(false);
    expect(resetRes.data.preferences.bounceCount).toBe(0);

    const t4 = await work.createTask(admin, fx.projectId, {
      title: "Resumed delivery task",
      assigneeId: fx.memberId,
    });
    expect(t4.ok).toBe(true);
    const r5 = await worker.runEmailNotificationsOnce();
    expect(r5.sent).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("enforces HTTP API preferences, delivery history, and bounce RBAC", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const ids = createSystemIdGenerator();
    const clock = { now: () => new Date("2026-12-06T15:00:00.000Z") };
    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL: "http://127.0.0.1:3000",
      mcpResource: "http://127.0.0.1:3000/mcp",
      clock,
    });
    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      trustedOrigins: ["http://127.0.0.1:3000"],
    });

    async function signUp(email: string, name: string) {
      const res = await app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({ email, name, password: "Password123!" }),
      });
      expect(res.status).toBe(200);
      const cookie = extractCookies(res);
      const meRes = await app.request("/api/v1/me", {
        headers: { cookie },
      });
      expect(meRes.status).toBe(200);
      const me = (await meRes.json()) as {
        user: { id: UserId };
        workspaces: Array<{ workspaceId: WorkspaceId }>;
      };
      return { cookie, userId: me.user.id, workspaces: me.workspaces };
    }

    const admin = await signUp("http-admin-25@example.com", "HTTP Admin");
    const member = await signUp("http-member-25@example.com", "HTTP Member");
    const outsider = await signUp("http-outsider-25@example.com", "HTTP Outsider");

    // Seed workspace and add admin + member (not outsider)
    const workspaceId = ids.next("wks");
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        name: "HTTP Test WS",
        slug: `http-ws-${workspaceId.slice(-6)}`,
        createdAt: clock.now().toISOString(),
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: admin.userId,
        role: "admin",
        createdAt: clock.now().toISOString(),
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: member.userId,
        role: "member",
        createdAt: clock.now().toISOString(),
      });
    });

    // Member GET default preferences
    const getRes = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/preferences`,
      { headers: { cookie: member.cookie } },
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as NotificationPreferencesResponse;
    expect(getBody.preferences.deliveryMode).toBe("immediate");
    expect(getBody.preferences.contentPolicy).toBe("minimal");
    expect(getBody.preferences.digestHour).toBe(9);

    // Member PATCH preferences
    const patchRes = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/preferences`,
      {
        method: "PATCH",
        headers: {
          cookie: member.cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
          "x-prood-client": "web",
        },
        body: JSON.stringify({
          expectedUpdatedAt: null,
          deliveryMode: "digest",
          digestHour: 18,
          contentPolicy: "standard",
          enabledKinds: { comment: false },
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const verifyPreferences = await guardRejectedWrite(db, ["user_notification_preferences"]);
    for (const [expectedUpdatedAt, status] of [[undefined, 400], [null, 409]] as const) {
      const rejected = await app.request(`/api/v1/workspaces/${workspaceId}/notifications/preferences`, {
        method: "PATCH",
        headers: { cookie: member.cookie, "content-type": "application/json",
          origin: "http://127.0.0.1:3000", "x-prood-client": "web" },
        body: JSON.stringify({ expectedUpdatedAt, digestHour: 10 }),
      });
      expect(rejected.status).toBe(status);
      await verifyPreferences();
    }
    const patchBody = (await patchRes.json()) as NotificationPreferencesResponse;
    expect(patchBody.preferences.deliveryMode).toBe("digest");
    expect(patchBody.preferences.digestHour).toBe(18);
    expect(patchBody.preferences.contentPolicy).toBe("standard");
    expect(patchBody.preferences.enabledKinds.comment).toBe(false);
    expect(patchBody.preferences.enabledKinds.task_assigned).toBe(true);

    // Invalid payload rejected (400)
    const badPatch = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/preferences`,
      {
        method: "PATCH",
        headers: {
          cookie: member.cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
          "x-prood-client": "web",
        },
        body: JSON.stringify({ digestHour: 25 }),
      },
    );
    expect(badPatch.status).toBe(400);

    // Outsider gets 404 (not 403)
    const outsiderRes = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/preferences`,
      { headers: { cookie: outsider.cookie } },
    );
    expect(outsiderRes.status).toBe(404);

    // Deliveries list works for member
    const deliveriesRes = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/deliveries?limit=10`,
      { headers: { cookie: member.cookie } },
    );
    expect(deliveriesRes.status).toBe(200);
    const deliveriesBody =
      (await deliveriesRes.json()) as EmailNotificationDeliveryListResponse;
    expect(Array.isArray(deliveriesBody.deliveries)).toBe(true);

    // Non-admin member cannot record bounce -> 403
    const verifyDeniedBouncesPost = await guardRejectedWrite(db, ["email_notifications", "user_notification_preferences"], {
      workspace_id: workspaceId, event_type: "notification.bounce.record.denied", channel: "web",
      actor_user_id: member.userId, target_id: workspaceId, reason_code: "FORBIDDEN",
    }, "notification.bounce.record");
    const memberBounce = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/bounces`,
      {
        method: "POST",
        headers: {
          cookie: member.cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
          "x-prood-client": "web",
        },
        body: JSON.stringify({
          userId: member.userId,
          reason: "550 mailbox unavailable",
          permanent: true,
        }),
      },
    );
    expect(memberBounce.status).toBe(403);
    await verifyDeniedBouncesPost();

    // Admin records hard bounce -> 200 and deliveryStopped becomes true
    const bounce = () => app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/bounces`,
      {
        method: "POST",
        headers: {
          cookie: admin.cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
          "x-prood-client": "web",
        },
        body: JSON.stringify({
          userId: member.userId,
          reason: "550 mailbox unavailable",
          permanent: true,
        }),
      },
    );
    const bounces = await Promise.all([bounce(), bounce()]);
    const counts = await Promise.all(bounces.map(async response => {
      expect(response.status).toBe(200);
      const body = await response.json() as NotificationPreferencesResponse;
      expect(body.preferences.deliveryStopped).toBe(true);
      return body.preferences.bounceCount;
    }));
    expect(counts.sort()).toEqual([1, 2]);


    // Admin resets bounce -> 200 and deliveryStopped becomes false
    const adminReset = await app.request(
      `/api/v1/workspaces/${workspaceId}/notifications/bounces`,
      {
        method: "POST",
        headers: {
          cookie: admin.cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1:3000",
          "x-prood-client": "web",
        },
        body: JSON.stringify({
          userId: member.userId,
          reset: true,
        }),
      },
    );
    expect(adminReset.status).toBe(200);
    const resetBody =
      (await adminReset.json()) as NotificationPreferencesResponse;
    expect(resetBody.preferences.deliveryStopped).toBe(false);
    expect(resetBody.preferences.bounceCount).toBe(0);
    const notifications = await db.uow.run(r => r.outbox.listAll());
    const forMember = (type: string) => notifications.filter(e => e.eventType === type && e.targetId === member.userId);
    expect(forMember("notification.preferences.updated")).toContainEqual(
      expect.objectContaining({ actorUserId: member.userId, outcome: "succeeded" }));
    expect(forMember("notification.email.bounced")).toEqual(Array.from({ length: 2 }, () =>
      expect.objectContaining({ actorUserId: admin.userId, outcome: "denied", reasonCode: "HARD_BOUNCE" })));
    expect(forMember("notification.email.bounce.reset")).toEqual([
      expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" }),
    ]);
  });

  it("revalidates batch leases before each send so expired items reclaimed by another worker are never duplicate-sent", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-06T16:00:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);

    const t1 = await work.createTask(admin, fx.projectId, {
      title: "Batch item 1",
      assigneeId: fx.memberId,
    });
    const t2 = await work.createTask(admin, fx.projectId, {
      title: "Batch item 2",
      assigneeId: fx.memberId,
    });
    const t3 = await work.createTask(admin, fx.projectId, {
      title: "Batch item 3",
      assigneeId: fx.memberId,
    });
    expect(t1.ok && t2.ok && t3.ok).toBe(true);

    const sent: OutboundEmailMessage[] = [];
    let sendCall = 0;

    const transportB: EmailTransportPort = {
      async sendMail(msg) {
        sent.push(msg);
        return { messageId: `<b-${sent.length}@prood.test>` };
      },
    };
    const workerB = createProodWorker({
      uow: db.uow,
      workerId: "wrk_reclaimer_b",
      clock,
      idGenerator: fx.ids,
      emailTransport: transportB,
      leaseMs: 5_000,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    const transportA: EmailTransportPort = {
      async sendMail(msg) {
        sendCall += 1;
        sent.push(msg);
        // Item 1 takes 3s (completes before 5s lease).
        // Item 2 renews its own lease at T+3s -> T+8s, then takes 3s (T+6s),
        // at which point item 3's original T+5s lease has expired and workerB
        // reclaims and delivers item 3 before workerA reaches item 3.
        currentTime = new Date(currentTime.getTime() + 3_000);
        if (sendCall === 2) {
          await workerB.runEmailNotificationsOnce();
        }
        return { messageId: `<a-${sent.length}@prood.test>` };
      },
    };
    const workerA = createProodWorker({
      uow: db.uow,
      workerId: "wrk_slow_a",
      clock,
      idGenerator: fx.ids,
      emailTransport: transportA,
      leaseMs: 5_000,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    await workerA.runEmailNotificationsOnce();

    // Items 1 & 2 sent by workerA, item 3 reclaimed & sent by workerB, skipped by workerA -> strictly 3 emails
    expect(sent).toHaveLength(3);
    const dedupeKeys = new Set(
      sent.map((m) => m.headers?.["X-Prood-Dedupe-Key"]),
    );
    expect(dedupeKeys.size).toBe(3);
  });

  it("does not disable recipients on SMTP 535 auth failures, partitions digest retry exhaustion per row, and suppresses pending notifications on task trash purge", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-06T08:00:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);
    const member = makeActor(fx.memberId);

    // 1. SMTP 535 auth error must NOT bounce/disable recipient
    const tAuth = await work.createTask(admin, fx.projectId, {
      title: "Auth failure recovery task",
      assigneeId: fx.memberId,
    });
    expect(tAuth.ok).toBe(true);

    let mode: "auth_error" | "ok" | "transient" = "auth_error";
    const { transport, sent } = createRecordingTransport(async () => {
      if (mode === "auth_error") {
        const err = Object.assign(new Error("535 5.7.8 Invalid credentials"), {
          code: "EAUTH",
          responseCode: 535,
        });
        throw err;
      }
      if (mode === "transient") {
        throw new EmailSendError("421 Temporary failure", {
          permanent: false,
          responseCode: 421,
        });
      }
    });

    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      maxEmailAttempts: 2,
      retryBaseDelayMs: 1_000,
      maxRetryDelayMs: 5_000,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    const authFailRes = await worker.runEmailNotificationsOnce();
    expect(authFailRes.bounced).toBe(0);
    expect(authFailRes.failed).toBe(1);
    const prefsAfter535 = await work.getNotificationPreferences(
      member,
      fx.workspaceId,
    );
    expect(prefsAfter535.ok).toBe(true);
    if (!prefsAfter535.ok) return;
    expect(prefsAfter535.data.preferences.deliveryStopped).toBe(false);
    expect(prefsAfter535.data.preferences.bounceCount).toBe(0);

    // Credentials fixed -> retries and sends!
    mode = "ok";
    currentTime = new Date("2026-12-06T08:00:10.000Z");
    const recovered = await worker.runEmailNotificationsOnce();
    expect(recovered.sent).toBe(1);
    expect(sent).toHaveLength(1);

    // 2. Purge trashed task suppresses pending notification while preserving sent history
    const tPurge = await work.createTask(admin, fx.projectId, {
      title: "To be purged before email send",
      assigneeId: fx.memberId,
    });
    expect(tPurge.ok).toBe(true);
    if (!tPurge.ok) return;

    const softDel = await work.deleteTask(admin, tPurge.data.task.id, { expectedVersion: tPurge.data.task.version });
    expect(softDel.ok).toBe(true);
    const purged = await work.purgeTrashItem(
      admin,
      fx.workspaceId,
      "task",
      tPurge.data.task.id,
    );
    expect(purged.ok).toBe(true);

    // The suppression event is appended after deletion and must not recreate a snapshot.
    expect(await db.kysely.selectFrom("business_event_data").select("event_id")
      .where("subject_id", "=", tPurge.data.task.id).execute()).toEqual([]);

    expect(await db.kysely.selectFrom("task_activity_events").select("event_id")
      .where("task_id", "=", tPurge.data.task.id).execute()).toEqual([]);

    // Worker must NOT send anything for the purged task
    const afterPurge = await worker.runEmailNotificationsOnce();
    expect(afterPurge.claimed).toBe(0);
    expect(afterPurge.sent).toBe(0);
    expect(sent).toHaveLength(1);

    const deliveries = await work.listMyEmailDeliveries(member, fx.workspaceId, 20);
    expect(deliveries.ok).toBe(true);
    if (!deliveries.ok) return;
    const statuses = deliveries.data.deliveries.map((d) => ({
      status: d.deliveryStatus,
      reason: d.suppressionReason,
    }));
    expect(statuses).toContainEqual({ status: "sent", reason: null });
    expect(statuses).toContainEqual({
      status: "suppressed",
      reason: "task_deleted",
    });

    // 3. Digest retry exhaustion is partitioned per row (attempt=1 row stays retryable when attempt=max row fails)
    await work.updateNotificationPreferences(member, fx.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(member, fx.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      deliveryMode: "digest",
      digestHour: 9,
      contentPolicy: "standard",
    });
    const d1 = await work.createTask(admin, fx.projectId, {
      title: "Older digest item",
      assigneeId: fx.memberId,
    });
    expect(d1.ok).toBe(true);

    // First transient failure at 09:00 UTC -> d1 reaches attempt=1
    mode = "transient";
    currentTime = new Date("2026-12-06T09:00:01.000Z");
    await worker.runEmailNotificationsOnce();

    // Now enqueue a brand-new digest item d2 (due immediately for the same digest retry window)
    const d2 = await work.createTask(admin, fx.projectId, {
      title: "Fresh digest item",
      assigneeId: fx.memberId,
    });
    expect(d2.ok).toBe(true);
    if (!d2.ok) return;
    // Align d2's next_attempt_at with d1 so both are claimed in the same digest group
    await db.kysely
      .updateTable("email_notifications")
      .set({ next_attempt_at: "2026-12-06T09:00:02.000Z" })
      .where("task_id", "=", d2.data.task.id)
      .execute();

    // Second transient failure at 09:00:10 UTC: d1 hits attempts=2 (maxEmailAttempts -> failed),
    // while d2 is only on attempts=1 (must stay digest_pending and succeed on recovery!)
    currentTime = new Date("2026-12-06T09:00:10.000Z");
    await worker.runEmailNotificationsOnce();

    mode = "ok";
    currentTime = new Date("2026-12-06T09:00:20.000Z");
    const retryRes = await worker.runEmailNotificationsOnce();
    expect(retryRes.sent).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain("Fresh digest item");
    expect(sent[1]!.text).not.toContain("Older digest item");
    if (!d1.ok) throw new Error("Missing digest task");
    const exhausted = await db.kysely.selectFrom("email_notifications").select("id")
      .where("task_id", "=", d1.data.task.id).executeTakeFirstOrThrow();
    expect((await db.uow.run(r => r.outbox.listByWorkspace(fx.workspaceId)))
      .filter(e => e.eventType === "notification.email.failed" && e.targetId === exhausted.id))
      .toEqual([expect.objectContaining({ outcome: "denied", reasonCode: "DELIVERY_EXHAUSTED" })]);
  });

  it("reconciles queued pending notifications when switching from immediate to digest mode", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "Asia/Tokyo");

    // 2026-12-06 07:30 JST = 2026-12-05T22:30:00Z
    let currentTime = new Date("2026-12-05T22:30:00.000Z");
    const clock = { now: () => currentTime };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
    });
    const admin = makeActor(fx.adminId);
    const member = makeActor(fx.memberId);

    // Enqueue 2 immediate notifications before worker runs (default deliveryMode is immediate)
    const t1 = await work.createTask(admin, fx.projectId, {
      title: "Queued before switch 1",
      assigneeId: fx.memberId,
    });
    const t2 = await work.createTask(admin, fx.projectId, {
      title: "Queued before switch 2",
      assigneeId: fx.memberId,
    });
    expect(t1.ok && t2.ok).toBe(true);

    // User switches to daily digest at 09:00 JST before worker delivers them
    const prefRes = await work.updateNotificationPreferences(
      member,
      fx.workspaceId,
      {
      expectedUpdatedAt: await work.getNotificationPreferences(member, fx.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }), deliveryMode: "digest", digestHour: 9, contentPolicy: "standard" },
    );
    expect(prefRes.ok).toBe(true);

    const { transport, sent } = createRecordingTransport();
    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: fx.ids,
      emailTransport: transport,
      retentionEnabled: false,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
    });

    // At 08:30 JST (before 09:00 JST) -> must NOT send individual immediate emails!
    currentTime = new Date("2026-12-05T23:30:00.000Z");
    const early = await worker.runEmailNotificationsOnce();
    expect(early.sent).toBe(0);
    expect(sent).toHaveLength(0);

    // At 09:05 JST -> consolidated into 1 single digest email containing both items!
    currentTime = new Date("2026-12-06T00:05:00.000Z");
    const due = await worker.runEmailNotificationsOnce();
    expect(due.sent).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers?.["X-Prood-Notification-Kind"]).toBe("digest");
    expect(sent[0]!.text).toContain("Queued before switch 1");
    expect(sent[0]!.text).toContain("Queued before switch 2");
  });
});
