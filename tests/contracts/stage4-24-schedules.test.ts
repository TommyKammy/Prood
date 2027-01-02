import { guardRejectedWrite } from "./rejected-write.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  DbDriverKind,
  ScheduledJobListResponse,
  ScheduledJobResponse,
  ScheduledJobRunListResponse,
} from "@prood/contracts";
import type {
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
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

const AUTH_SECRET = "prood-stage4-24-schedule-test-secret-32-chars";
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
  const dir = mkdtempSync(join(tmpdir(), "prood-24-"));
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
  const schema = `prood_24_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
  viewerId: UserId;
  todoStatusId: StatusId;
  doingStatusId: StatusId;
  doneStatusId: StatusId;
}

async function seedFixture(
  db: KyselyBackedDatabaseClient,
  timezone = "Asia/Tokyo",
): Promise<Fixture> {
  const ids = createSystemIdGenerator();
  const now = "2026-12-04T00:00:00.000Z";
  const workspaceId = ids.next("wks");
  const projectId = ids.next("prj");
  const adminId = ids.next("usr");
  const memberId = ids.next("usr");
  const viewerId = ids.next("usr");
  const todoStatusId = ids.next("sts");
  const doingStatusId = ids.next("sts");
  const doneStatusId = ids.next("sts");

  await db.uow.run(async (repos) => {
    await repos.users.create({
      id: adminId,
      email: "admin-24@example.com",
      displayName: "Admin 24",
      isInstanceAdmin: true,
      createdAt: now,
    });
    await repos.users.create({
      id: memberId,
      email: "member-24@example.com",
      displayName: "Member 24",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.users.create({
      id: viewerId,
      email: "viewer-24@example.com",
      displayName: "Viewer 24",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.workspaces.create({
      id: workspaceId,
      name: "PR 24 Workspace",
      slug: `pr24-${workspaceId.slice(-6)}`,
      createdAt: now,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      devProjectsEnabled: true,
      defaultLocale: "ja",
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
      userId: viewerId,
      role: "viewer",
      createdAt: now,
    });
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Scheduled Project",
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
    await repos.statuses.create({
      id: doingStatusId,
      workspaceId,
      projectId,
      name: "In Progress",
      category: "in_progress",
      position: 1,
      createdAt: now,
    });
    await repos.statuses.create({
      id: doneStatusId,
      workspaceId,
      projectId,
      name: "Done",
      category: "done",
      position: 2,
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
    viewerId,
    todoStatusId,
    doingStatusId,
    doneStatusId,
  };
}

describe(`Stage 4 PR 24 scheduled jobs & schedule trigger engine (${targetDb})`, () => {
  it("upgrades cleanly from v26 to v27 and enforces UNIQUE(job_id, slot_key)", async () => {
    const isolated = await createIsolatedDb();
    const dbV26 = isolated.openClient();
    const atV26 = await dbV26.migrate({ targetVersion: 26 });
    expect(atV26.currentVersion).toBe(26);

    const upgraded = await dbV26.migrate();
    expect(upgraded).toEqual({ appliedVersions: [27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    const fx = await seedFixture(dbV26);
    const nowIso = "2026-12-05T00:00:00.000Z";
    const job = await dbV26.uow.run((repos) =>
      repos.schedules.create({
        id: fx.ids.next("sch"),
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        name: "unique-slot-test",
        kind: "cron_rule",
        enabled: true,
        cronExpr: "0 9 * * *",
        misfirePolicy: "fire_once",
        configJson: JSON.stringify({ kind: "cron_rule" }),
        actorUserId: fx.adminId,
        nextRunAt: nowIso,
        createdAt: nowIso,
      }),
    );

    const first = await dbV26.uow.run((repos) =>
      repos.schedules.insertRunSlotIfAbsent({
        id: fx.ids.next("sjr"),
        jobId: job.id,
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        slotKey: "cron:2026-12-05T00:00Z",
        scheduledFor: nowIso,
        status: "succeeded",
        workerId: "w1",
        resultJson: "{}",
        startedAt: nowIso,
        finishedAt: nowIso,
      }),
    );
    expect(first).not.toBeNull();

    const duplicate = await dbV26.uow.run((repos) =>
      repos.schedules.insertRunSlotIfAbsent({
        id: fx.ids.next("sjr"),
        jobId: job.id,
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        slotKey: "cron:2026-12-05T00:00Z",
        scheduledFor: nowIso,
        status: "succeeded",
        workerId: "w2",
        resultJson: "{}",
        startedAt: nowIso,
        finishedAt: nowIso,
      }),
    );
    expect(duplicate).toBeNull();
  });

  it("fires each cron & recurring_task slot exactly once across 5 concurrent workers with zero deadlocks and allocates dev issue keys", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "Asia/Tokyo");

    let currentTime = new Date("2026-12-04T23:55:00.000Z"); // 2026-12-05 08:55 JST
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // Enable dev project issue keys (SCH-*)
    const devRes = await work.enableDevProject(adminActor, fx.projectId, {
      prefix: "SCH",
    });
    expect(devRes.ok).toBe(true);

    const cronJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "daily-standup-ping",
      kind: "cron_rule",
      cronExpr: "0 9 * * *", // 09:00 JST = 00:00 UTC
      config: { eventLabel: "daily-standup" },
    });
    expect(cronJob.ok).toBe(true);
    if (!cronJob.ok) return;
    expect(cronJob.data.job.nextRunAt).toBe("2026-12-05T00:00:00.000Z");

    const recurringJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "daily-triage-task",
      kind: "recurring_task",
      cronExpr: "0 9 * * *",
      config: {
        title: "Daily triage checklist",
        description: "Auto-created at 09:00 JST",
        statusId: fx.todoStatusId,
        assigneeId: fx.memberId,
        dueOffsetDays: 2,
      },
    });
    expect(recurringJob.ok).toBe(true);

    // Advance clock to exact boundary 09:00:00 JST (00:00:00Z)
    currentTime = new Date("2026-12-05T00:00:00.000Z");

    // Spawn 5 independent worker instances sharing separate DB clients (simulating 5 PG workers / concurrent ticks)
    const workers = Array.from({ length: 5 }, (_, idx) => {
      const client = targetDb === "postgres" ? isolated.openClient() : db;
      return createProodWorker({
        uow: client.uow,
        workerId: `worker-race-${idx}`,
        clock,
        retentionEnabled: false,
        approvalExpiryEnabled: false,
      });
    });

    const processedCounts = await Promise.all(
      workers.map((w) => w.runSchedulesOnce()),
    );
    expect(processedCounts.reduce((a, b) => a + b, 0)).toBe(2);

    // Second wave at same timestamp must process 0 jobs
    const secondWave = await Promise.all(
      workers.map((w) => w.runSchedulesOnce()),
    );
    expect(secondWave.reduce((a, b) => a + b, 0)).toBe(0);

    // Verify exactly 1 cron event & exactly 1 recurring task with SCH-1 & dueOn 2026-12-07
    const cronOutbox = await db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "schedule.cron.triggered")
      .execute();
    expect(cronOutbox).toHaveLength(1);

    const tasks = await db.uow.run((r) => r.tasks.listTopLevelByProject(fx.projectId));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.title).toBe("Daily triage checklist");
    expect(tasks[0]!.assigneeId).toBe(fx.memberId);
    expect(tasks[0]!.dueOn).toBe("2026-12-07");

    await db.uow.run(async (repos) => {
      const keys = await repos.issueKeys.findByTaskIds([tasks[0]!.id]);
      const key = keys.get(tasks[0]!.id);
      expect(key?.currentPrefix).toBe("SCH");
      expect(key?.issueNumber).toBe(1);
    });

    // Verify metrics expose schedule stats
    const metrics = await workers[0]!.getMetrics();
    expect(metrics.schedules?.total).toBe(2);
    expect(metrics.schedules?.due).toBe(0);
  });

  it("recovers safely from misfire (fire_once vs skip) and expired leases without duplicate firing", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-05T00:30:00.000Z");
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const fireOnceJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "hourly-fire-once",
      kind: "cron_rule",
      cronExpr: "0 * * * *",
      misfirePolicy: "fire_once",
      config: { eventLabel: "hourly" },
    });
    const skipJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "hourly-skip",
      kind: "cron_rule",
      cronExpr: "0 * * * *",
      misfirePolicy: "skip",
      config: { eventLabel: "hourly-skip" },
    });
    expect(fireOnceJob.ok && skipJob.ok).toBe(true);
    if (!fireOnceJob.ok || !skipJob.ok) return;

    // Worker was down across 4 missed ticks (01:00, 02:00, 03:00, 04:00) and wakes at 04:20:00Z
    currentTime = new Date("2026-12-05T04:20:00.000Z");
    const worker = createProodWorker({
      uow: db.uow,
      workerId: "recovery-worker",
      clock,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    const disabled = createProodWorker({ uow: db.uow, clock, schedulesEnabled: false });
    expect(await disabled.runSchedulesOnce()).toBe(0);
    const processed = await worker.runSchedulesOnce();
    expect(processed).toBe(2);

    // fire_once emitted EXACTLY 1 event (for latest missed slot 04:00Z, NOT 4!)
    const fireOnceRuns = await work.listScheduledJobRuns(
      adminActor,
      fx.projectId,
      fireOnceJob.data.job.id,
    );
    expect(fireOnceRuns.ok).toBe(true);
    if (fireOnceRuns.ok) {
      expect(fireOnceRuns.data.runs).toHaveLength(1);
      expect(fireOnceRuns.data.runs[0]!.slotKey).toBe("cron:2026-12-05T04:00Z");
      expect(fireOnceRuns.data.runs[0]!.status).toBe("succeeded");
    }

    // skip emitted 0 cron triggers and recorded skipped status
    const skipRuns = await work.listScheduledJobRuns(
      adminActor,
      fx.projectId,
      skipJob.data.job.id,
    );
    expect(skipRuns.ok).toBe(true);
    if (skipRuns.ok) {
      expect(skipRuns.data.runs).toHaveLength(1);
      expect(skipRuns.data.runs[0]!.status).toBe("skipped");
      expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
        e.eventType === "schedule.job.skipped" && e.targetId === skipJob.data.job.id))
        .toEqual([expect.objectContaining({ outcome: "succeeded", reasonCode: "misfire_skip" })]);
    }

    // Both jobs advanced next_run_at to 05:00:00Z
    const updatedJobs = await work.listScheduledJobs(adminActor, fx.projectId);
    expect(updatedJobs.ok).toBe(true);
    if (updatedJobs.ok) {
      for (const j of updatedJobs.data.jobs) {
        expect(j.nextRunAt).toBe("2026-12-05T05:00:00.000Z");
      }
    }

    // Simulate expired lease: Worker A claims at 05:00:00Z with 10s lease and crashes;
    // Worker B reclaims at 05:00:15Z and succeeds once.
    currentTime = new Date("2026-12-05T05:00:00.000Z");
    const staleClaim = await db.uow.run((repos) =>
      repos.schedules.claimNextDueJob({
        workerId: "crashed-worker-a",
        leaseToken: "stale_token_a",
        nowIso: currentTime.toISOString(),
        leaseExpiresAt: "2026-12-05T05:00:10.000Z",
      }),
    );
    expect(staleClaim).not.toBeNull();

    currentTime = new Date("2026-12-05T05:00:15.000Z");
    const reclaimedCount = await worker.runSchedulesOnce();
    expect(reclaimedCount).toBe(2);

    // Stale worker attempting finishJobLease with expired token returns false
    const staleFinish = await db.uow.run((repos) =>
      repos.schedules.finishJobLease({
        id: staleClaim!.id,
        leaseToken: "stale_token_a",
        nextRunAt: "2026-12-05T06:00:00.000Z",
        lastRunAt: currentTime.toISOString(),
        updatedAt: currentTime.toISOString(),
      }),
    );
    expect(staleFinish).toBe(false);
  });

  it("fires fixed-clock workspace-timezone due reminders (1h before / today / overdue) exactly once per task & dueOn", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "Asia/Tokyo");

    let currentTime = new Date("2026-12-04T12:00:00.000Z"); // 2026-12-04 21:00 JST
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const activeTask = await work.createTask(adminActor, fx.projectId, {
      title: "Submit Q4 report",
      statusId: fx.doneStatusId,
      assigneeId: fx.memberId,
      dueOn: "2026-12-05",
    });
    const completedTask = await work.createTask(adminActor, fx.projectId, {
      title: "Already finished",
      statusId: fx.todoStatusId,
      dueOn: "2026-12-05",
    });
    expect(activeTask.ok && completedTask.ok).toBe(true);
    if (!activeTask.ok || !completedTask.ok) return;
    expect((await work.updateTask(adminActor, completedTask.data.task.id, {
      expectedVersion: completedTask.data.task.version, completedAt: "2026-12-01T00:00:00Z",
    })).ok).toBe(true);
    const dueJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "deadline-watcher",
      kind: "due_reminder",
      cronExpr: "* * * * *",
      config: {
        triggerKinds: ["due_before_1h", "due_today", "due_overdue"],
      },
    });
    expect(dueJob.ok).toBe(true);

    const worker = createProodWorker({
      uow: db.uow,
      workerId: "due-worker",
      clock,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });

    // T1: 2026-12-05 09:00 JST (00:00Z) -> due_today fires ONCE for activeTask only
    currentTime = new Date("2026-12-05T00:00:00.000Z");
    await worker.runSchedulesOnce();
    currentTime = new Date("2026-12-05T00:05:00.000Z");
    await worker.runSchedulesOnce();

    // T2: 2026-12-05 23:10 JST (14:10Z) -> due_before_1h fires ONCE (due_today NOT duplicated!)
    currentTime = new Date("2026-12-05T14:10:00.000Z");
    await worker.runSchedulesOnce();
    currentTime = new Date("2026-12-05T14:20:00.000Z");
    await worker.runSchedulesOnce();

    // T3: 2026-12-06 00:05 JST (15:05Z) -> due_overdue fires ONCE
    currentTime = new Date("2026-12-05T15:05:00.000Z");
    await worker.runSchedulesOnce();
    currentTime = new Date("2026-12-05T16:05:00.000Z");
    await worker.runSchedulesOnce();

    const dueEvents = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "target_id"])
      .where("event_type", "in", [
        "task.due.today",
        "task.due.before_1h",
        "task.due.overdue",
      ])
      .orderBy("occurred_at", "asc")
      .execute();

    expect(dueEvents).toEqual([
      { event_type: "task.due.today", target_id: activeTask.data.task.id },
      { event_type: "task.due.before_1h", target_id: activeTask.data.task.id },
      { event_type: "task.due.overdue", target_id: activeTask.data.task.id },
    ]);
  });

  it("detects stalled tasks, routes cron to manual automation, denies disabled delegates, and enforces HTTP API RBAC & Retraced mapping", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-01T00:00:00.000Z");
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const oldTask = await work.createTask(adminActor, fx.projectId, {
      title: "Stale task",
      statusId: fx.doingStatusId,
    });
    expect(oldTask.ok).toBe(true);
    if (!oldTask.ok) return;

    // Publish manual automation rule targeted by cron_rule
    const pubManual = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "cron_target_rule",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition: {
          when: "manual",
          apply: true,
          action: { field: "statusId", value: fx.doneStatusId },
        },
      },
    );
    expect(pubManual.ok).toBe(true);

    // Move clock forward 5 days so oldTask is stalled (> 3 days)
    currentTime = new Date("2026-12-06T08:50:00.000Z");
    const freshTask = await work.createTask(adminActor, fx.projectId, {
      title: "Fresh task",
      statusId: fx.doingStatusId,
    });
    expect(freshTask.ok).toBe(true);

    const stalledJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "stalled-detector",
      kind: "stalled_task",
      cronExpr: "0 9 * * *",
      config: { inactiveDays: 3, statusIds: [fx.doingStatusId] },
    });
    const cronToRuleJob = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "cron-to-draflow",
      kind: "cron_rule",
      cronExpr: "0 9 * * *",
      config: {
        ruleId: "cron_target_rule",
        targetTaskId: oldTask.data.task.id as TaskPublicId,
      },
    });
    expect(stalledJob.ok && cronToRuleJob.ok).toBe(true);

    currentTime = new Date("2026-12-06T09:00:00.000Z");
    const worker = createProodWorker({
      uow: db.uow,
      workerId: "stalled-worker",
      clock,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });
    await worker.runSchedulesOnce();

    // Only oldTask detected as stalled (not freshTask)
    const stalledEvents = await db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "task.stalled.detected")
      .execute();
    expect(stalledEvents).toHaveLength(1);
    expect(stalledEvents[0]!.target_id).toBe(oldTask.data.task.id);

    // Retraced mapping works cleanly on scheduled outbox events
    const mapped = mapOutboxEventToRetraced({
      id: stalledEvents[0]!.id as never,
      eventId: stalledEvents[0]!.event_id as never,
      schemaVersion: 1,
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      eventType: stalledEvents[0]!.event_type,
      action: stalledEvents[0]!.action,
      outcome: "succeeded",
      actorUserId: fx.adminId,
      actorType: "user",
      channel: "system",
      targetType: "task",
      targetId: oldTask.data.task.id,
      reasonCode: null,
      payload: JSON.parse(stalledEvents[0]!.payload_json) as Record<string, unknown>,
      occurredAt: stalledEvents[0]!.occurred_at,
      deliveryStatus: "pending",
      attempts: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: stalledEvents[0]!.next_attempt_at,
      deliveredAt: null,
      lastError: null,
      createdAt: stalledEvents[0]!.created_at,
    });
    expect(mapped.action).toBe("task.stalled.detected");
    expect(mapped.external_id).toBe(stalledEvents[0]!.event_id);

    // cron_rule routed task.manual into automation_deliveries
    const deliveries = await db.kysely
      .selectFrom("automation_deliveries")
      .selectAll()
      .where("rule_id", "=", "cron_target_rule")
      .execute();
    expect(deliveries).toHaveLength(1);

    // Disable delegating admin -> next tick MUST deny immediately with 0 tasks created
    await db.kysely
      .updateTable("users")
      .set({ disabled_at: "2026-12-06T09:05:00.000Z" })
      .where("id", "=", fx.adminId)
      .execute();
    currentTime = new Date("2026-12-07T09:00:00.000Z");
    await worker.runSchedulesOnce();

    const deniedEvents = await db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "schedule.job.denied")
      .execute();
    expect(deniedEvents.length).toBeGreaterThanOrEqual(1);

    // Re-enable admin and verify HTTP API CRUD + RBAC (viewer 403, conflict 409)
    await db.kysely
      .updateTable("users")
      .set({ disabled_at: null })
      .where("id", "=", fx.adminId)
      .execute();

    await enableExampleDomainSignups(db);
    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL: "http://localhost:3000",
    });
    const app = createApp({
      clock,
      dbHealth: { driver: db.driver, ping: async () => ({ ok: true }) },
      auth,
      uow: db.uow,
      idGenerator: fx.ids,
      realtimeHub: createRealtimeHub(),
    });

    // Sign up a fresh admin & viewer via Better Auth for HTTP session cookies
    const signUp = async (email: string, name: string) => {
      const res = await app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ email, password: "Password123!", name }),
      });
      expect(res.status).toBe(200);
      const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
      const me = (await (
        await app.request("/api/v1/me", { headers: { cookie } })
      ).json()) as { user: { id: UserId } };
      return { cookie, userId: me.user.id };
    };

    const httpAdmin = await signUp("http-admin-24@example.com", "HTTP Admin");
    const httpViewer = await signUp("http-viewer-24@example.com", "HTTP Viewer");
    await db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: fx.ids.next("mbr"),
        workspaceId: fx.workspaceId,
        userId: httpAdmin.userId,
        role: "admin",
        createdAt: currentTime.toISOString(),
      });
      await repos.memberships.create({
        id: fx.ids.next("mbr"),
        workspaceId: fx.workspaceId,
        userId: httpViewer.userId,
        role: "viewer",
        createdAt: currentTime.toISOString(),
      });
    });

    // Viewer cannot create (403), can list (200)
    async function guardViewerDenial(action: "schedule.create" | "schedule.update" | "schedule.delete") {
      const verify = await guardRejectedWrite(db, ["scheduled_jobs", "scheduled_job_runs"], {
        workspace_id: fx.workspaceId, event_type: "schedule.job.denied", channel: "web",
        actor_user_id: httpViewer.userId, target_id: fx.projectId, reason_code: "FORBIDDEN",
      });
      return async () => {
        await verify();
        const receipts = await db.kysely.selectFrom("outbox_events").select("target_type")
          .where("actor_user_id", "=", httpViewer.userId).where("event_type", "=", "schedule.job.denied")
          .where("action", "=", action).where("target_id", "=", fx.projectId).execute();
        expect(receipts).toEqual([{ target_type: "project" }]);
      };
    }
    const verifyViewerCreate = await guardViewerDenial("schedule.create");
    const viewerPost = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: httpViewer.cookie,
        },
        body: JSON.stringify({
          name: "viewer-denied",
          kind: "cron_rule",
          cronExpr: "0 9 * * *",
          config: {},
        }),
      },
    );
    expect(viewerPost.status).toBe(403);
    await verifyViewerCreate();

    const viewerList = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules`,
      { headers: { cookie: httpViewer.cookie } },
    );
    expect(viewerList.status).toBe(200);
    const listBody = (await viewerList.json()) as ScheduledJobListResponse;
    expect(listBody.jobs.length).toBeGreaterThanOrEqual(2);

    // Admin POST -> PATCH (with version check) -> GET runs -> DELETE
    const createRes = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: httpAdmin.cookie,
        },
        body: JSON.stringify({
          name: "api-created-job",
          kind: "cron_rule",
          cronExpr: "15 10 * * *",
          config: { eventLabel: "api-test" },
        }),
      },
    );
    expect(createRes.status).toBe(201);
    const createdJob = ((await createRes.json()) as ScheduledJobResponse).job;

    const verifyCreatedJob = await guardRejectedWrite(db, ["scheduled_jobs", "scheduled_job_runs"]);
    const missingPatch = await app.request(`/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "http://localhost:3000", cookie: httpAdmin.cookie },
      body: JSON.stringify({ enabled: false }),
    });
    expect(missingPatch.status).toBe(400);
    await verifyCreatedJob();
    const stalePatch = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: httpAdmin.cookie,
        },
        body: JSON.stringify({ expectedVersion: 99, enabled: false }),
      },
    );
    expect(stalePatch.status).toBe(409);
    await verifyCreatedJob();

    const verifyViewerUpdate = await guardViewerDenial("schedule.update");
    const viewerUpdate = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: "http://localhost:3000", cookie: httpViewer.cookie },
        body: JSON.stringify({ expectedVersion: createdJob.version, enabled: false }),
      },
    );
    expect(viewerUpdate.status).toBe(403);
    await verifyViewerUpdate();

    const okPatch = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
          cookie: httpAdmin.cookie,
        },
        body: JSON.stringify({ expectedVersion: 1, enabled: false }),
      },
    );
    expect(okPatch.status).toBe(200);
    const jobEvents = await db.uow.run(r => r.outbox.listAll());
    for (const eventType of ["schedule.job.created", "schedule.job.updated"]) {
      expect(jobEvents.filter(e => e.eventType === eventType && e.targetId === createdJob.id))
        .toEqual([expect.objectContaining({ actorUserId: httpAdmin.userId, outcome: "succeeded" })]);
    }

    const outside = await signUp("outside-24@example.com", "Outside");
    for (const suffix of ["", "/" + createdJob.id + "/runs"]) {
      const path = "/api/v1/projects/" + fx.projectId + "/schedules" + suffix;
      expect((await app.request(path, { headers: { cookie: httpViewer.cookie } })).status).toBe(200);
      const hidden = await app.request(path, { headers: { cookie: outside.cookie } });
      expect(hidden.status).toBe(404);
      expect(await hidden.text()).not.toContain(createdJob.id);
    }

    const runsRes = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}/runs`,
      { headers: { cookie: httpAdmin.cookie } },
    );
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as ScheduledJobRunListResponse;
    expect(runsBody.runs).toEqual([]);

    const remove = (query: string) => app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}${query}`,
      { method: "DELETE", headers: { origin: "http://localhost:3000", cookie: httpAdmin.cookie } },
    );
    const events = () => db.kysely.selectFrom("outbox_events").select("target_id")
      .where("event_type", "=", "schedule.job.deleted").where("target_id", "=", createdJob.id).execute();
    const verifyUpdatedJob = await guardRejectedWrite(db, ["scheduled_jobs", "scheduled_job_runs"]);
    expect((await remove("")).status).toBe(400);
    await verifyUpdatedJob();
    expect((await remove("?expectedVersion=1.5")).status).toBe(400);
    await verifyUpdatedJob();
    expect((await remove("?expectedVersion=2&expectedVersion=1")).status).toBe(400);
    await verifyUpdatedJob();
    const stale = await remove("?expectedVersion=1");
    expect(stale.status).toBe(409);
    await verifyUpdatedJob();
    expect(await stale.json()).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    expect(await events()).toHaveLength(0);
    const version = ((await okPatch.json()) as ScheduledJobResponse).job.version;
    const verifyViewerDelete = await guardViewerDenial("schedule.delete");
    const viewerDelete = await app.request(
      `/api/v1/projects/${fx.projectId}/schedules/${createdJob.id}?expectedVersion=${version}`,
      { method: "DELETE", headers: { origin: "http://localhost:3000", cookie: httpViewer.cookie } },
    );
    expect(viewerDelete.status).toBe(403);
    await verifyViewerDelete();
    const results = await Promise.all([1, 2].map(() => remove(`?expectedVersion=${version}`)));
    expect(results.filter(r => r.status === 200)).toHaveLength(1);
    expect([404, 409]).toContain(results.find(r => r.status !== 200)?.status);
    expect(await events()).toHaveLength(1);
  });

  it("fences execution with row locking & version checks so concurrent job updates never lose next_run_at", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    let currentTime = new Date("2026-12-05T08:00:00.000Z");
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // Daily job at 09:00 UTC -> nextRunAt = 2026-12-05T09:00:00Z
    const created = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "daily-fenced",
      kind: "cron_rule",
      cronExpr: "0 9 * * *",
      config: { eventLabel: "daily" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const jobId = created.data.job.id;

    // At 09:00 UTC, worker claims lease, then admin updates cron to 10:00 UTC before worker finishes.
    currentTime = new Date("2026-12-05T09:00:00.000Z");
    const claimed = await db.uow.run((repos) =>
      repos.schedules.claimNextDueJob({
        workerId: "wrk-stale",
        leaseToken: "tok-stale",
        nowIso: currentTime.toISOString(),
        leaseExpiresAt: new Date(currentTime.getTime() + 30_000).toISOString(),
      }),
    );
    expect(claimed?.version).toBe(1);

    const updated = await work.updateScheduledJob(adminActor, fx.projectId, jobId, {
      expectedVersion: 1,
      cronExpr: "0 10 * * *",
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.data.job.version).toBe(2);
    expect(updated.data.job.nextRunAt).toBe("2026-12-05T10:00:00.000Z");

    // Stale worker attempting to finish with old leaseToken/version MUST be rejected
    // and MUST NOT overwrite today's 10:00Z nextRunAt with tomorrow's 09:00Z.
    const staleFinish = await db.uow.run((repos) =>
      repos.schedules.finishJobLease({
        id: jobId,
        leaseToken: "tok-stale",
        expectedVersion: 1,
        nextRunAt: "2026-12-06T09:00:00.000Z",
        lastRunAt: currentTime.toISOString(),
        updatedAt: currentTime.toISOString(),
      }),
    );
    expect(staleFinish).toBe(false);

    const storedAfterUpdate = await db.uow.run((repos) =>
      repos.schedules.findById(jobId),
    );
    expect(storedAfterUpdate?.cronExpr).toBe("0 10 * * *");
    expect(storedAfterUpdate?.nextRunAt).toBe("2026-12-05T10:00:00.000Z");
    expect(storedAfterUpdate?.leaseToken).toBeNull();

    // And at 10:00 UTC, worker executes the updated schedule cleanly (today's 10:00 occurrence is not missed!)
    currentTime = new Date("2026-12-05T10:00:00.000Z");
    const runAt10 = await work.runDueScheduledJobOnce({ workerId: "wrk-fresh" });
    expect(runAt10).toEqual({
      claimed: true,
      jobId,
      status: "succeeded",
      emittedCount: 1,
    });

    const runs = await work.listScheduledJobRuns(adminActor, fx.projectId, jobId);
    expect(runs.ok).toBe(true);
    if (!runs.ok) return;
    expect(runs.data.runs.map((r) => r.slotKey)).toEqual([
      "cron:2026-12-05T10:00Z",
    ]);

    // Also test a live concurrent race between runDueScheduledJobOnce and updateScheduledJob
    // (10:00 -> 11:00 at 2026-12-06T10:00:00Z): regardless of lock acquisition order,
    // the updated cronExpr and today's 11:00Z nextRunAt MUST be preserved.
    currentTime = new Date("2026-12-06T10:00:00.000Z");
    const [raceRun, raceUpdate] = await Promise.all([
      work.runDueScheduledJobOnce({ workerId: "wrk-race" }),
      work.updateScheduledJob(adminActor, fx.projectId, jobId, {
        expectedVersion: 2,
        cronExpr: "0 11 * * *",
      }),
    ]);
    expect(raceUpdate.ok).toBe(true);
    expect(["succeeded", "lease_lost"]).toContain(raceRun.status);

    const afterRace = await db.uow.run((repos) => repos.schedules.findById(jobId));
    expect(afterRace?.cronExpr).toBe("0 11 * * *");
    expect(afterRace?.nextRunAt).toBe("2026-12-06T11:00:00.000Z");
    expect(afterRace?.version).toBe(3);
  });

  it("recalculates pending scheduled jobs immediately with version/lease fencing when workspace timezone changes", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const fx = await seedFixture(db, "UTC");

    // 2026-12-04 23:00Z == 2026-12-05 08:00 Asia/Tokyo
    let currentTime = new Date("2026-12-04T23:00:00.000Z");
    const clock = { now: () => new Date(currentTime.getTime()) };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // Create a daily 09:00 job while workspace is UTC -> nextRunAt = 2026-12-05T09:00:00Z (18:00 JST)
    const created = await work.createScheduledJob(adminActor, fx.projectId, {
      name: "tz-sensitive-daily",
      kind: "cron_rule",
      cronExpr: "0 9 * * *",
      config: { eventLabel: "morning" },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.job.nextRunAt).toBe("2026-12-05T09:00:00.000Z");

    // Switch workspace timezone from UTC -> Asia/Tokyo at 2026-12-04T23:00:00Z (08:00 JST)
    const displayedWorkspace = await work.getWorkspaceSettings(adminActor, fx.workspaceId);
    if (!displayedWorkspace.ok) throw new Error(displayedWorkspace.code);
    const tzRes = await work.updateWorkspaceSettings(adminActor, fx.workspaceId, {
      expectedUpdatedAt: displayedWorkspace.data.settings.updatedAt,
      timezone: "Asia/Tokyo",
    });
    expect(tzRes.ok).toBe(true);

    // Pending nextRunAt MUST immediately move to 2026-12-05T00:00:00Z (09:00 JST) and bump version
    const refreshed = await db.uow.run((repos) =>
      repos.schedules.findById(created.data.job.id),
    );
    expect(refreshed?.nextRunAt).toBe("2026-12-05T00:00:00.000Z");
    expect(refreshed?.version).toBe(2);
    expect(refreshed?.leaseToken).toBeNull();

    // At 2026-12-05T00:00:00Z (09:00 JST), worker fires right on time in Asia/Tokyo!
    currentTime = new Date("2026-12-05T00:00:00.000Z");
    const runResult = await work.runDueScheduledJobOnce({ workerId: "tz-worker" });
    expect(runResult).toEqual({
      claimed: true,
      jobId: created.data.job.id,
      status: "succeeded",
      emittedCount: 1,
    });

    // Next fire is 2026-12-06 09:00 JST (2026-12-05T00:00Z + 24h -> 2026-12-06T00:00:00Z), NOT 09:00Z (18:00 JST)
    const afterFire = await db.uow.run((repos) =>
      repos.schedules.findById(created.data.job.id),
    );
    expect(afterFire?.nextRunAt).toBe("2026-12-06T00:00:00.000Z");
  });
});
