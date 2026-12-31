import { fixtureWrite } from "../fixture-submission.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAiUseCases,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
  type Delivery,
  type DraflowPublicationPort,
  type EmailTransportPort,
  type OutboundEmailMessage,
  type RuleDefinition,
  type UnitOfWork,
} from "@prood/application";
import type {
  AiGenerationResponse,
  DbDriverKind,
  TaskResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { EmailSendError } from "@prood/integration-email";
import {
  createAiSecretCipher,
  createOpenAiCompatibleLlmClient,
} from "@prood/integration-llm";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createDb(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-27h2-"));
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
  const schema = `prood_27h2_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

function createHeaderAuth(
  sessions: Record<string, AuthSessionInfo>,
): AuthPort {
  return {
    async handler() {
      return new Response("not used", { status: 404 });
    },
    async getSession(headers: Headers) {
      const tok = headers.get("x-test-session");
      return tok ? (sessions[tok] ?? null) : null;
    },
  };
}

async function startMockLlm(initialContent = "Useful AI response."): Promise<{
  baseUrl: string;
  content: string;
  callCount: number;
}> {
  const state = { baseUrl: "", content: initialContent, callCount: 0 };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      state.callCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model ?? "gpt-4o-mini",
          choices: [{ message: { content: state.content } }],
          usage: {
            prompt_tokens: 40,
            completion_tokens: 20,
            total_tokens: 60,
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  state.baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return state;
}

async function seedFixture(initialNow: Date) {
  const db = await createDb();
  let current = new Date(initialNow.getTime());
  const clock = {
    now: () => new Date(current.getTime()),
    set: (d: Date) => {
      current = new Date(d.getTime());
    },
  };
  const ids = createSystemIdGenerator();
  const nowIso = clock.now().toISOString();

  const workspaceId = ids.next("wks") as WorkspaceId;
  const projectId = ids.next("prj") as ProjectId;
  const todoStatusId = ids.next("sts") as StatusId;
  const doingStatusId = ids.next("sts") as StatusId;
  const doneStatusId = ids.next("sts") as StatusId;
  const adminId = ids.next("usr") as UserId;
  const memberId = ids.next("usr") as UserId;
  const approverId = ids.next("usr") as UserId;

  await db.uow.run(async (repos) => {
    for (const u of [
      { id: adminId, email: "admin27h2@example.com", name: "Admin H2", sub: "sub-a" },
      { id: memberId, email: "member27h2@example.com", name: "Member H2", sub: "sub-m" },
      { id: approverId, email: "approver27h2@example.com", name: "Approver H2", sub: "sub-ap" },
    ]) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.name,
        isInstanceAdmin: u.id === adminId,
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: u.sub,
        userId: u.id,
        createdAt: nowIso,
      });
    }
    await repos.workspaces.create({
      id: workspaceId,
      slug: "ws-27h2",
      name: "Hardening 2 WS",
      createdAt: nowIso,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      defaultLocale: "en",
      devProjectsEnabled: true,
      timezone: "UTC",
      updatedAt: nowIso,
    });
    for (const [uid, role] of [
      [adminId, "admin"],
      [memberId, "member"],
      [approverId, "member"],
    ] as const) {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: uid,
        role,
        createdAt: nowIso,
      });
    }
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Core Project",
      description: "",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId,
      name: "To Do",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doingStatusId,
      workspaceId,
      projectId,
      name: "In Progress",
      category: "in_progress",
      position: 1,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doneStatusId,
      workspaceId,
      projectId,
      name: "Done",
      category: "done",
      position: 2,
      createdAt: nowIso,
    });
  });

  const sessions: Record<string, AuthSessionInfo> = {
    "tok-admin": {
      sessionId: "sess-a",
      authProvider: "better-auth",
      authSubject: "sub-a",
      email: "admin27h2@example.com",
      name: "Admin H2",
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
    "tok-member": {
      sessionId: "sess-m",
      authProvider: "better-auth",
      authSubject: "sub-m",
      email: "member27h2@example.com",
      name: "Member H2",
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
    "tok-approver": {
      sessionId: "sess-ap",
      authProvider: "better-auth",
      authSubject: "sub-ap",
      email: "approver27h2@example.com",
      name: "Approver H2",
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
  };

  const realtimeHub = createRealtimeHub();
  const adminActor: AuditActorContext = {
    userId: adminId,
    actorType: "user",
    channel: "web",
  };
  const memberActor: AuditActorContext = {
    userId: memberId,
    actorType: "user",
    channel: "web",
  };

  return {
    db,
    clock,
    ids,
    realtimeHub,
    workspaceId,
    projectId,
    todoStatusId,
    doingStatusId,
    doneStatusId,
    adminId,
    memberId,
    approverId,
    adminActor,
    memberActor,
    sessions,
  };
}

describe(`Stage 4 Hardening Part 2 Contracts [${targetDb}]`, () => {
  it("applies Migration v31 idempotently and creates all 3 Stage 4 indexes", async () => {
    const db = await createDb();
    await db.migrate(); // idempotent re-run
    const migrationRows = await db.kysely
      .selectFrom("prood_schema_migrations")
      .select("version")
      .orderBy("version", "desc")
      .limit(1)
      .execute();
    expect(migrationRows[0]?.version).toBe(87);

    const expectedIndexes = [
      "email_notifications_workspace_task_idx",
      "email_notifications_task_idx",
      "scheduled_job_runs_job_started_idx",
    ];

    if (targetDb === "sqlite") {
      const res = await db.kysely.executeQuery<{ name: string }>({
        sql: "SELECT name FROM sqlite_master WHERE type = 'index'",
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "sqlite-idx-check" },
      });
      const names = new Set(res.rows.map((r) => r.name));
      for (const idx of expectedIndexes) {
        expect(names.has(idx), `missing SQLite index ${idx}`).toBe(true);
      }
    } else {
      const res = await db.kysely.executeQuery<{ indexname: string }>({
        sql: "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()",
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "pg-idx-check" },
      });
      const names = new Set(res.rows.map((r) => r.indexname));
      for (const idx of expectedIndexes) {
        expect(names.has(idx), `missing PostgreSQL index ${idx}`).toBe(true);
      }
    }
  });

  it("enforces schedule validation rules and preserves on-time slots under misfirePolicy=skip", async () => {
    const f = await seedFixture(new Date("2026-12-06T08:00:00.000Z"));
    const work = createWorkUseCases({
      uow: f.db.uow,
      idGenerator: f.ids,
      clock: f.clock,
      realtimeHub: f.realtimeHub,
    });

    // due_reminder notifyHour >= cutoffHour MUST fail validation
    const badHours = await work.createScheduledJob(f.adminActor, f.projectId, {
      name: "bad-hours",
      kind: "due_reminder",
      cronExpr: "0 9 * * *",
      config: { triggerKinds: ["due_today"], notifyHour: 18, cutoffHour: 18 },
    });
    expect(badHours.ok).toBe(false);
    if (!badHours.ok) expect(badHours.status).toBe(400);

    // Omitting notifyHour with early cutoffHour (e.g. 8) MUST remain valid (matches evaluateDueReminderTriggers)
    const earlyCutoff = await work.createScheduledJob(f.adminActor, f.projectId, {
      name: "early-cutoff-ok",
      kind: "due_reminder",
      cronExpr: "0 7 * * *",
      config: { triggerKinds: ["due_before_1h"], cutoffHour: 8 },
    });
    expect(earlyCutoff.ok).toBe(true);

    // Unreachable cron (Feb 31) MUST fail even when enabled=false
    const unreachable = await work.createScheduledJob(f.adminActor, f.projectId, {
      name: "feb-31",
      kind: "recurring_task",
      cronExpr: "0 9 31 2 *",
      enabled: false,
      config: { title: "Never" },
    });
    expect(unreachable.ok).toBe(false);
    if (!unreachable.ok) expect(unreachable.status).toBe(400);

    // Create skip-policy recurring_task job at hourly :00
    const created = await work.createScheduledJob(f.adminActor, f.projectId, {
      name: "hourly-skip-job",
      kind: "recurring_task",
      cronExpr: "0 * * * *",
      misfirePolicy: "skip",
      config: {
        title: "Hourly Check",
        statusId: f.todoStatusId,
        assigneeId: f.memberId,
      },
    });
    expect(created.ok).toBe(true);

    // Duplicate name MUST return 409 CONFLICT
    const dup = await work.createScheduledJob(f.adminActor, f.projectId, {
      name: "hourly-skip-job",
      kind: "recurring_task",
      cronExpr: "0 * * * *",
      config: { title: "Duplicate" },
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.status).toBe(409);

    // Simulate outage from 09:00 through 10:59; worker recovers right at 11:00:10 (on-time for 11:00 slot!).
    // Earlier missed slots (09:00, 10:00) are coalesced, and the current on-time 11:00 slot MUST execute!
    f.clock.set(new Date("2026-12-06T11:00:10.000Z"));
    const worker = createProodWorker({
      uow: f.db.uow,
      workerId: "sched-skip-worker",
      clock: f.clock,
      idGenerator: f.ids,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    expect(await worker.runSchedulesOnce()).toBe(1);

    const tasks = await f.db.kysely
      .selectFrom("tasks")
      .select(["id", "title", "assignee_id"])
      .where("project_id", "=", f.projectId)
      .execute();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe("Hourly Check");

    // recurring_task MUST also have enqueued a task_assigned email to assigneeId
    const assignedEmails = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["kind", "recipient_user_id", "task_id"])
      .where("task_id", "=", tasks[0]!.id)
      .execute();
    expect(assignedEmails).toHaveLength(1);
    expect(assignedEmails[0]!.kind).toBe("task_assigned");
    expect(assignedEmails[0]!.recipient_user_id).toBe(f.memberId);
  });

  it("enqueues comment emails, suppresses self/stale/deleted notifications, handles digest transitions & TZ changes, and refines SMTP bounce classification", async () => {
    const f = await seedFixture(new Date("2026-12-06T08:00:00.000Z"));
    const work = createWorkUseCases({
      uow: f.db.uow,
      idGenerator: f.ids,
      clock: f.clock,
      realtimeHub: f.realtimeHub,
    });

    // Create task assigned to member
    const taskRes = await work.createTask(f.adminActor, f.projectId, {
      title: "Notification Hardening Task",
      statusId: f.todoStatusId,
      assigneeId: f.memberId,
      dueOn: "2026-12-06",
    });
    expect(taskRes.ok).toBe(true);
    const taskId = taskRes.ok ? taskRes.data.task.id : ("" as never);

    // 1. Admin posts comment without mentioning member -> MUST enqueue kind="comment" for member
    const cmt1 = await work.createTaskComment(f.adminActor, taskId, {
      body: "Checking status on this task.",
    });
    expect(cmt1.ok).toBe(true);
    const commentId1 = cmt1.ok ? cmt1.data.comment.id : "";

    const commentEmails = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["id", "kind", "recipient_user_id", "comment_id", "delivery_status"])
      .where("comment_id", "=", commentId1)
      .execute();
    expect(commentEmails).toHaveLength(1);
    expect(commentEmails[0]!.kind).toBe("comment");
    expect(commentEmails[0]!.recipient_user_id).toBe(f.memberId);

    // 2. Member comments on their own assigned task & mentions themselves -> ZERO self-emails!
    const beforeSelfCount = (
      await f.db.kysely
        .selectFrom("email_notifications")
        .select("id")
        .where("recipient_user_id", "=", f.memberId)
        .execute()
    ).length;
    const selfCmt = await work.createTaskComment(f.memberActor, taskId, {
      body: "Self update @member27h2@example.com",
    });
    expect(selfCmt.ok).toBe(true);
    const afterSelfCount = (
      await f.db.kysely
        .selectFrom("email_notifications")
        .select("id")
        .where("recipient_user_id", "=", f.memberId)
        .execute()
    ).length;
    expect(afterSelfCount).toBe(beforeSelfCount);

    // 3. Delete commentId1 BEFORE SMTP delivery -> pre-send staleness check MUST suppress it!
    if (!cmt1.ok) throw new Error(cmt1.code);
    const delCmt = await work.deleteTaskComment(f.adminActor, taskId, commentId1, { expectedVersion: cmt1.data.comment.version });
    expect(delCmt.ok).toBe(true);

    // 4. Request approval & cancel it BEFORE delivery -> approval_requested email MUST be suppressed!
    const aprReq = await work.requestTaskApproval(f.adminActor, taskId, {
      approverUserId: f.approverId,
      note: "Please review",
    });
    expect(aprReq.ok).toBe(true);
    if (!aprReq.ok) throw new Error(aprReq.code);
    const approvalId = aprReq.data.approval.id;
    const cancelApr = await work.cancelTaskApproval(f.adminActor, taskId, approvalId, { expectedVersion: aprReq.data.approval.version });
    expect(cancelApr.ok).toBe(true);

    // 5. Digest -> Off -> Immediate transition + Workspace TZ change rescheduling
    await work.updateNotificationPreferences(f.memberActor, f.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(f.memberActor, f.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      deliveryMode: "digest",
      digestHour: 18,
    });
    const copyRes = await work.copyTask(f.adminActor, taskId, {});
    expect(copyRes.ok).toBe(true);
    const copiedTaskId = copyRes.ok ? copyRes.data.task.id : ("" as never);
    const copiedEmail = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["id", "delivery_status", "next_attempt_at"])
      .where("task_id", "=", copiedTaskId)
      .executeTakeFirstOrThrow();
    expect(copiedEmail.delivery_status).toBe("digest_pending");
    const initialNextAttempt = copiedEmail.next_attempt_at;

    // Change workspace timezone UTC -> Asia/Tokyo -> digest_pending next_attempt_at MUST update!
    const displayedWorkspace = await work.getWorkspaceSettings(f.adminActor, f.workspaceId);
    if (!displayedWorkspace.ok) throw new Error(displayedWorkspace.code);
    const tzRes = await work.updateWorkspaceSettings(f.adminActor, f.workspaceId, {
      expectedUpdatedAt: displayedWorkspace.data.settings.updatedAt,
      timezone: "Asia/Tokyo",
    });
    expect(tzRes.ok).toBe(true);
    const afterTzEmail = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["delivery_status", "next_attempt_at"])
      .where("id", "=", copiedEmail.id)
      .executeTakeFirstOrThrow();
    expect(afterTzEmail.delivery_status).toBe("digest_pending");
    expect(afterTzEmail.next_attempt_at).not.toBe(initialNextAttempt);

    // Transition digest -> off -> immediate MUST reschedule digest_pending to pending!
    await work.updateNotificationPreferences(f.memberActor, f.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(f.memberActor, f.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      deliveryMode: "off",
    });
    await work.updateNotificationPreferences(f.memberActor, f.workspaceId, {
      expectedUpdatedAt: await work.getNotificationPreferences(f.memberActor, f.workspaceId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      deliveryMode: "immediate",
    });
    const afterImmediate = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["delivery_status"])
      .where("id", "=", copiedEmail.id)
      .executeTakeFirstOrThrow();
    expect(afterImmediate.delivery_status).toBe("pending");

    // 6. Drain SMTP: deleted comment & cancelled approval MUST be suppressed;
    //    SMTP 554 policy failure MUST NOT increment recipient bounce_count!
    let smtpErrorToThrow: Error | null = new EmailSendError("Policy rejected", {
      responseCode: 554,
      permanent: true,
    });
    const delivered: OutboundEmailMessage[] = [];
    const transport: EmailTransportPort = {
      async sendMail(msg) {
        if (smtpErrorToThrow) {
          throw smtpErrorToThrow;
        }
        delivered.push(msg);
        return { messageId: `<ok-${delivered.length}>` };
      },
    };
    const worker = createProodWorker({
      uow: f.db.uow,
      workerId: "email-h2-worker",
      clock: f.clock,
      idGenerator: f.ids,
      emailTransport: transport,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    await worker.runEmailNotificationsOnce();

    const deletedCommentRow = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["delivery_status", "suppression_reason"])
      .where("comment_id", "=", commentId1)
      .executeTakeFirstOrThrow();
    expect(deletedCommentRow.delivery_status).toBe("suppressed");
    expect(deletedCommentRow.suppression_reason).toBe("task_deleted");

    const cancelledApprovalRow = await f.db.kysely
      .selectFrom("email_notifications")
      .select(["delivery_status", "suppression_reason"])
      .where("approval_id", "=", approvalId)
      .executeTakeFirstOrThrow();
    expect(cancelledApprovalRow.delivery_status).toBe("suppressed");
    expect(cancelledApprovalRow.suppression_reason).toBe("task_deleted");

    // 554 did NOT mark member bounced!
    const prefsAfter554 = await f.db.uow.run((repos) =>
      repos.notifications.findPreferences(f.workspaceId, f.memberId),
    );
    expect(prefsAfter554?.bounceCount ?? 0).toBe(0);
    expect(prefsAfter554?.deliveryMode).toBe("immediate");

    // Now simulate an explicit 550 5.1.1 recipient bounce -> MUST increment bounce_count
    // while preserving deliveryMode!
    const bounceTask = await work.createTask(f.adminActor, f.projectId, {
      title: "Bounce Trigger",
      statusId: f.todoStatusId,
      assigneeId: f.memberId,
    });
    expect(bounceTask.ok).toBe(true);
    smtpErrorToThrow = new EmailSendError("550 5.1.1 User unknown", {
      responseCode: 550,
      permanent: true,
    });
    await worker.runEmailNotificationsOnce();

    const prefsAfter550 = await f.db.uow.run((repos) =>
      repos.notifications.findPreferences(f.workspaceId, f.memberId),
    );
    expect(prefsAfter550?.bounceCount).toBe(1);
    expect(prefsAfter550?.deliveryMode).toBe("immediate");
  });

  it("maintains Dry-Run parity, deterministic Draflow idempotencyKey, and allRules history", async () => {
    const f = await seedFixture(new Date("2026-12-06T09:00:00.000Z"));
    const seenReleaseKeys: string[] = [];
    const mockDraflow: DraflowPublicationPort = {
      async previewPublication(input) {
        return {
          workflowId: input.workflow.id,
          workflowName: input.workflow.name,
          activeRevision: null,
          changes: [],
          review: "a".repeat(64),
        };
      },
      async checkHttpGrants(input) {
        return {
          workflowId: input.workflow.id,
          blocked: false,
          issues: [],
        };
      },
      async releaseWorkflow(input) {
        seenReleaseKeys.push(input.idempotencyKey);
        return {
          workflowId: input.workflow.id,
          draflowRevision: 1,
          review: input.review,
        };
      },
    };
    const work = createWorkUseCases({
      uow: f.db.uow,
      idGenerator: f.ids,
      clock: f.clock,
      realtimeHub: f.realtimeHub,
      draflowPublication: mockDraflow,
    });

    // Enable dev project so startTask emits task.started
    const devRes = await work.enableDevProject(f.adminActor, f.projectId, {
      prefix: "H2",
      startStatusId: f.doingStatusId,
    });
    expect(devRes.ok).toBe(true);

    const taskRes = await work.createTask(f.adminActor, f.projectId, {
      title: "Start & DryRun Task",
      statusId: f.todoStatusId,
      assigneeId: f.memberId,
    });
    expect(taskRes.ok).toBe(true);
    const taskId = taskRes.ok ? taskRes.data.task.id : ("" as never);

    // Start task -> emits task.started
    const started = await work.startTask(f.memberActor, taskId);
    expect(started.ok).toBe(true);

    // Dry-run a status.changed rule matching task.started!
    const startedRule: RuleDefinition = {
      when: "status.changed",
      from: f.todoStatusId,
      to: f.doingStatusId,
      apply: true,
      action: { field: "assigneeId", value: f.approverId },
    };
    const simStarted = await work.simulateAutomation(
      f.adminActor,
      f.projectId,
      "on_start_rule",
      taskId,
      startedRule,
    );
    expect(simStarted.ok).toBe(true);
    if (simStarted.ok) {
      expect(simStarted.data.status).toBe("prepared");
      expect(simStarted.data.reason).toBe("eligible");
    }

    // Dry-run vs live execute parity when primary field is unchanged & only approval is already pending
    await work.requestTaskApproval(f.adminActor, taskId, {
      approverUserId: f.approverId,
    });
    const noopApprovalRule: RuleDefinition = {
      when: "manual",
      apply: true,
      action: { field: "assigneeId", value: f.memberId }, // already memberId
      extraActions: [{ type: "request_approval", approverUserId: f.approverId }],
    };
    const simNoop = await work.simulateAutomation(
      f.adminActor,
      f.projectId,
      "noop_approval_rule",
      taskId,
      noopApprovalRule,
    );
    expect(simNoop.ok).toBe(true);
    if (simNoop.ok) {
      expect(simNoop.data.status).toBe("skipped");
      expect(simNoop.data.reason).toBe("unchanged");
    }

    // Publish rule through mock Draflow -> deterministic idempotencyKey
    const pub1 = await work.manageAutomation(
      f.adminActor,
      f.projectId,
      "noop_approval_rule",
      {
        op: "publish",
        revision: 0,
        delegate: f.adminId,
        review: "a".repeat(64),
        definition: noopApprovalRule,
      },
    );
    expect(pub1.ok).toBe(true);
    expect(seenReleaseKeys).toHaveLength(1);
    expect(seenReleaseKeys[0]).toMatch(/^prood_rel_[0-9a-f]{32}$/);

    // Execute manual automation -> MUST ALSO return status="skipped" (matching simulateAutomation!)
    await work.manualAutomation(
      f.adminActor,
      f.projectId,
      "noop_approval_rule",
      taskId,
    );
    const deliveries: Delivery[] = [];
    const worker = createProodWorker({
      uow: f.db.uow,
      workerId: "auto-h2-worker",
      clock: f.clock,
      idGenerator: f.ids,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (d) => {
        deliveries.push(d);
        return "run_noop_1";
      },
    });
    await worker.runAutomationOnce();
    expect(deliveries).toHaveLength(1);
    const execNoop = await work.executeAutomation(
      f.workspaceId,
      deliveries[0]!.event,
      deliveries[0]!.rule,
      "run_noop_1",
      f.projectId,
      deliveries[0]!.revision,
    );
    expect(execNoop.status).toBe("skipped");

    // HTTP route op:"history" with allRules:true MUST return project-wide history even with rule="studio"
    const app = createApp({
      clock: f.clock,
      dbHealth: f.db,
      auth: createHeaderAuth(f.sessions),
      uow: f.db.uow,
      idGenerator: f.ids,
      realtimeHub: f.realtimeHub,
      draflowPublication: mockDraflow,
    });
    const histRes = await app.request(
      `/api/v1/projects/${f.projectId}/automation/studio`,
      {
        method: "POST",
        headers: {
          "x-test-session": "tok-admin",
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ op: "history", allRules: true }),
      },
    );
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as {
      entries: Array<{ rule: string | null }>;
    };
    expect(
      histJson.entries.some((e) => e.rule === "noop_approval_rule"),
    ).toBe(true);
  });

  it("protects AI apiKey from empty-string wipe, rejects empty sanitized LLM outputs, short-circuits 0-candidate search, and releases in_progress leases on persist failure", async () => {
    const f = await seedFixture(new Date("2026-12-06T10:00:00.000Z"));
    const llm = await startMockLlm("Valid summary.");
    const cipher = createAiSecretCipher("hardening-2-ai-secret-32-chars-key");

    const app = createApp({
      clock: f.clock,
      dbHealth: f.db,
      auth: createHeaderAuth(f.sessions),
      uow: f.db.uow,
      idGenerator: f.ids,
      realtimeHub: f.realtimeHub,
      llmGateway: createOpenAiCompatibleLlmClient({
        allowedHosts: ["127.0.0.1"],
      }),
      aiSecretCipher: cipher,
    });

    const reqAs = (
      tok: "tok-admin" | "tok-member",
      method: string,
      path: string,
      body?: unknown,
    ) =>
      app.request(path, fixtureWrite(path, {
        method,
        headers: {
          "x-test-session": tok,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }));

    // 1. Set API key, then PATCH with apiKey: "" -> key MUST stay intact!
    const setRes = await reqAs(
      "tok-admin",
      "PATCH",
      `/api/v1/workspaces/${f.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: llm.baseUrl,
        apiKey: "sk-keep-me-1234",
        models: { task_summary: "gpt-4o-mini", search_assist: "gpt-4o-mini" },
      },
    );
    expect(setRes.status).toBe(200);

    const emptyPatch = await reqAs(
      "tok-admin",
      "PATCH",
      `/api/v1/workspaces/${f.workspaceId}/ai/settings`,
      { expectedUpdatedAt: (await f.db.uow.run(r => r.ai.findSettings(f.workspaceId)))!.updatedAt, apiKey: "   " },
    );
    expect(emptyPatch.status).toBe(200);
    const afterEmpty = await f.db.kysely
      .selectFrom("workspace_ai_settings")
      .select(["api_key_encrypted", "api_key_last4"])
      .where("workspace_id", "=", f.workspaceId)
      .executeTakeFirstOrThrow();
    expect(afterEmpty.api_key_encrypted).toBeTruthy();
    expect(afterEmpty.api_key_last4).toBe("1234");

    // 2. 0-candidate search-assist MUST short-circuit without invoking LLM!
    const callsBeforeSearch = llm.callCount;
    const emptySearch = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/workspaces/${f.workspaceId}/ai/search-assist`,
      { query: "totally_nonexistent_token_xyz_999" },
    );
    expect(emptySearch.status).toBe(201);
    expect(llm.callCount).toBe(callsBeforeSearch);
    const searchJson = (await emptySearch.json()) as AiGenerationResponse;
    expect(searchJson.execution.totalTokens).toBe(0);

    // 3. Empty post-sanitization LLM output MUST return 503 + EMPTY_AI_RESPONSE!
    const taskRes = await reqAs(
      "tok-admin",
      "POST",
      `/api/v1/projects/${f.projectId}/tasks`,
      { title: "Empty Output Task", statusId: f.todoStatusId },
    );
    const taskId = ((await taskRes.json()) as TaskResponse).task.id;

    llm.content = "   \u0000\u0007  ";
    const emptyAiRes = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/workspaces/${f.workspaceId}/ai/task-summary`,
      { taskId, saveAsNewNote: false },
    );
    expect(emptyAiRes.status).toBe(503);
    const emptyLogs = await f.db.kysely
      .selectFrom("ai_execution_logs")
      .select(["outcome", "error_code"])
      .where("workspace_id", "=", f.workspaceId)
      .where("error_code", "=", "EMPTY_AI_RESPONSE")
      .execute();
    expect(emptyLogs).toHaveLength(1);
    expect(emptyLogs[0]!.outcome).toBe("failed");

    // 4. Simulate persistProposalAndExecution DB failure -> in_progress lease MUST be released immediately!
    llm.content = "Valid summary whose persist will throw.";
    let failProposalInsert = true;
    const flakyUow: UnitOfWork = {
      async run(fn) {
        return f.db.uow.run(async (repos) => {
          const wrappedRepos = {
            ...repos,
            ai: {
              ...repos.ai,
              async createProposal(
                input: Parameters<typeof repos.ai.createProposal>[0],
              ) {
                if (failProposalInsert) {
                  failProposalInsert = false;
                  throw new Error("Simulated DB persist failure");
                }
                return repos.ai.createProposal(input);
              },
            },
          };
          return fn(wrappedRepos);
        });
      },
      ...(f.db.uow.runReadOnly
        ? { runReadOnly: (fn) => f.db.uow.runReadOnly!(fn) }
        : {}),
    };
    const flakyAi = createAiUseCases({
      uow: flakyUow,
      idGenerator: f.ids,
      clock: f.clock,
      llmGateway: createOpenAiCompatibleLlmClient({
        allowedHosts: ["127.0.0.1"],
      }),
      aiSecretCipher: cipher,
    });

    await expect(
      flakyAi.generateTaskSummary(f.memberActor, f.workspaceId, {
        taskId,
        saveAsNewNote: false,
      }),
    ).rejects.toThrow("Simulated DB persist failure");

    // Verify ZERO in_progress rows remain and the failed execution recorded tokens!
    const stranded = await f.db.kysely
      .selectFrom("ai_execution_logs")
      .select("id")
      .where("workspace_id", "=", f.workspaceId)
      .where("outcome", "=", "in_progress")
      .execute();
    expect(stranded).toHaveLength(0);

    const persistFailed = await f.db.kysely
      .selectFrom("ai_execution_logs")
      .select(["outcome", "error_code", "total_tokens"])
      .where("workspace_id", "=", f.workspaceId)
      .where("error_code", "=", "AI_PERSIST_FAILED")
      .execute();
    expect(persistFailed).toHaveLength(1);
    expect(persistFailed[0]!.outcome).toBe("failed");
    expect(persistFailed[0]!.total_tokens).toBe(60);
  });
});
