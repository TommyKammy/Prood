import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
} from "@prood/application";
import type {
  DbDriverKind,
  HomeSummaryResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  TaskApprovalId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const targetDb =
  (process.env.PROOD_TEST_DB as DbDriverKind | undefined) ?? "sqlite";
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(`PROOD_TEST_DB must be "sqlite" or "postgres"`);
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function humanActor(userId: UserId): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
}

function createHeaderAuthPort(
  sessionsByToken: Record<string, AuthSessionInfo>,
): AuthPort {
  return {
    async handler() {
      return new Response("not used", { status: 404 });
    },
    async getSession(headers: Headers) {
      const token = headers.get("x-test-session");
      if (!token) return null;
      return sessionsByToken[token] ?? null;
    },
  };
}

async function openDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p29a-sqlite-"));
    const db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return db;
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
  }
  const schema = `prood_p29a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await createPostgresSchema(connectionString, schema);
  const db = createPostgresDatabase({ connectionString, schema });
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(connectionString, schema);
  });
  return db;
}

async function setupHarness() {
  const db = await openDb();
  await db.migrate();
  const ids = createSystemIdGenerator();
  const fixedNow = new Date("2026-12-23T06:00:00.000Z"); // 2026-12-23 15:00 Asia/Tokyo
  const clock = { now: () => fixedNow };
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });
  const realtimeHub = createRealtimeHub();

  const workspaceId = ids.next("wks") as WorkspaceId;
  const publicProjectId = ids.next("prj") as ProjectId;
  const privateProjectId = ids.next("prj") as ProjectId;
  const todoStatusId = ids.next("sts") as StatusId;
  const doneStatusId = ids.next("sts") as StatusId;
  const privateTodoId = ids.next("sts") as StatusId;

  const ownerId = ids.next("usr") as UserId;
  const memberId = ids.next("usr") as UserId;
  const users = [
    { id: ownerId, email: "owner@example.com", name: "Owner", token: "tok-owner", sub: "sub-owner" },
    { id: memberId, email: "member@example.com", name: "Member", token: "tok-member", sub: "sub-member" },
  ];

  const nowIso = fixedNow.toISOString();
  await db.uow.run(async (repos) => {
    for (const u of users) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.name,
        isInstanceAdmin: false,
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
      slug: "p29a-ws",
      name: "P29A",
      createdAt: nowIso,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      timezone: "Asia/Tokyo",
      defaultLocale: "ja",
      devProjectsEnabled: false,
      updatedAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: ownerId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: memberId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: publicProjectId,
      workspaceId,
      name: "Public Alpha",
      description: "",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: privateProjectId,
      workspaceId,
      name: "Private Secret",
      description: "",
      kind: "general",
      visibility: "private",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: privateProjectId,
      userId: ownerId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "To Do",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doneStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "Done",
      category: "done",
      position: 1,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: privateTodoId,
      workspaceId,
      projectId: privateProjectId,
      name: "Secret Todo",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
  });

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const sessions: Record<string, AuthSessionInfo> = {};
  for (const u of users) {
    sessions[u.token] = {
      sessionId: `sess_${u.id}`,
      authProvider: "better-auth",
      authSubject: u.sub,
      email: u.email,
      name: u.name,
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    };
  }
  const app = createApp({
    clock,
    dbHealth: { driver: targetDb, ping: () => db.ping() },
    uow: db.uow,
    idGenerator: ids,
    auth: createHeaderAuthPort(sessions),
    authzEvaluator,
    realtimeHub,
    routeRateLimit: false,
  });

  async function reqAs(
    who: "owner" | "member",
    method: string,
    path: string,
    body?: unknown,
  ) {
    return app.request(path, {
      method,
      headers: {
        "x-test-session": who === "owner" ? "tok-owner" : "tok-member",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  return {
    db,
    ids,
    work,
    workspaceId,
    publicProjectId,
    privateProjectId,
    todoStatusId,
    doneStatusId,
    privateTodoId,
    ownerId,
    memberId,
    fixedNow,
    reqAs,
  };
}

describe("Phase 29 PR-A: Home & My Tasks contracts", () => {
  it("returns todayAgenda (start, due, approval due in ws timezone), myDelegatedTasks, and projectProgress with authz isolation", async () => {
    const h = await setupHarness();

    // Owner tasks in public project
    const startToday = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Starts today",
      statusId: h.todoStatusId,
      assigneeId: h.ownerId,
      startOn: "2026-12-23",
      dueOn: "2026-12-25",
    });
    const dueToday = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Due today",
      statusId: h.todoStatusId,
      assigneeId: h.ownerId,
      dueOn: "2026-12-23",
    });
    const completed = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Already done",
      statusId: h.doneStatusId,
      assigneeId: h.ownerId,
      dueOn: "2026-12-23",
    });
    // Delegated task (owner created, member assigned, overdue)
    const delegatedOpen = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Waiting on member",
      statusId: h.todoStatusId,
      assigneeId: h.memberId,
      dueOn: "2026-12-20",
    });
    // Delegated but completed -> must NOT appear in myDelegatedTasks
    const delegatedDone = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Delegated done",
      statusId: h.doneStatusId,
      assigneeId: h.memberId,
      dueOn: "2026-12-20",
    });
    // Private project task created by owner & assigned to member -> visible only to owner
    const privateTask = await h.work.createTask(humanActor(h.ownerId), h.privateProjectId, {
      title: "Secret task",
      statusId: h.privateTodoId,
      assigneeId: h.ownerId,
      dueOn: "2026-12-23",
    });

    expect(
      startToday.ok &&
        dueToday.ok &&
        completed.ok &&
        delegatedOpen.ok &&
        delegatedDone.ok &&
        privateTask.ok,
    ).toBe(true);
    if (!dueToday.ok) return;
    for (const result of [completed, delegatedDone]) {
      if (!result.ok) throw new Error("Missing completed task fixture");
      expect((await h.work.updateTask(humanActor(h.ownerId), result.data.task.id, {
        expectedVersion: result.data.task.version, completedAt: h.fixedNow.toISOString(),
      })).ok).toBe(true);
    }

    // Insert a pending workflow approval due today in Asia/Tokyo (2026-12-23T14:30:00Z = 2026-12-23 23:30 JST)
    const aprId = h.ids.next("apr") as TaskApprovalId;
    const dueTodayMs = Date.parse("2026-12-23T14:30:00.000Z");
    const aprTomorrowId = h.ids.next("apr") as TaskApprovalId;
    const dueTomorrowMs = Date.parse("2026-12-23T16:30:00.000Z"); // 2026-12-24 01:30 JST -> NOT today!
    await h.db.uow.run(async (repos) => {
      await repos.taskApprovals.create({
        id: aprId,
        workspaceId: h.workspaceId,
        taskId: dueToday.data.task.id,
        requestedBy: h.memberId,
        approverUserId: h.ownerId,
        requestNote: "Need approval today",
        createdAt: h.fixedNow.toISOString(),
      });
      await repos.taskApprovals.create({
        id: aprTomorrowId,
        workspaceId: h.workspaceId,
        taskId: dueToday.data.task.id,
        requestedBy: h.memberId,
        approverUserId: h.ownerId,
        requestNote: "Due tomorrow JST",
        createdAt: h.fixedNow.toISOString(),
      });
    });
    await h.db.kysely
      .updateTable("task_approvals")
      .set({ source: "workflow", due_at_ms: dueTodayMs })
      .where("id", "=", aprId)
      .execute();
    await h.db.kysely
      .updateTable("task_approvals")
      .set({ source: "workflow", due_at_ms: dueTomorrowMs })
      .where("id", "=", aprTomorrowId)
      .execute();

    const ownerHomeRes = await h.reqAs(
      "owner",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/home`,
    );
    expect(ownerHomeRes.status).toBe(200);
    const ownerHome = (await ownerHomeRes.json()) as HomeSummaryResponse;
    expect(ownerHome.asOfDate).toBe("2026-12-23");

    // todayAgenda includes approval_due (today JST only), task_start, and task_due (excluding completed)
    const agenda = ownerHome.todayAgenda ?? [];
    expect(agenda.some((i) => i.kind === "approval_due" && i.approvalId === aprId)).toBe(true);
    expect(agenda.some((i) => i.approvalId === aprTomorrowId)).toBe(false);
    expect(agenda.some((i) => i.kind === "task_start" && i.title === "Starts today")).toBe(true);
    expect(agenda.some((i) => i.kind === "task_due" && i.title === "Due today")).toBe(true);
    expect(agenda.some((i) => i.title === "Already done")).toBe(false);
    expect(agenda[0]?.kind).toBe("approval_due");

    // Approval DTO exposes dueAt
    const matchingApr = ownerHome.pendingApprovalsForMe.find((a) => a.id === aprId);
    expect(matchingApr?.dueAt).toBe(new Date(dueTodayMs).toISOString());

    // myDelegatedTasks includes only open tasks created by owner and assigned to someone else
    expect(ownerHome.myDelegatedCount).toBe(1);
    expect(ownerHome.myDelegatedTasks?.map((t) => t.title)).toEqual(["Waiting on member"]);

    // projectProgress for Public Alpha: 5 tasks total, 2 completed, 1 overdue open -> 40%
    const pubProg = ownerHome.projectProgress?.find((p) => p.projectId === h.publicProjectId);
    expect(pubProg).toEqual({
      projectId: h.publicProjectId,
      totalTasks: 5,
      completedTasks: 2,
      overdueTasks: 1,
      completionPercent: 40,
    });

    // Member cannot see private project in projectProgress or todayAgenda
    const memberHomeRes = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/home`,
    );
    expect(memberHomeRes.status).toBe(200);
    const memberHome = (await memberHomeRes.json()) as HomeSummaryResponse;
    expect(
      memberHome.projectProgress?.some((p) => p.projectId === h.privateProjectId),
    ).toBe(false);
    expect(
      memberHome.todayAgenda?.some((i) => i.title === "Secret task"),
    ).toBe(false);

    // Inherited-project subtask (projectId: null) still appears in todayAgenda and projectProgress
    const subRes = await h.work.createTask(humanActor(h.ownerId), h.publicProjectId, {
      title: "Inherited Subtask",
      parentTaskId: dueToday.data.task.id,
      inheritParentProject: true,
      statusId: h.todoStatusId,
      assigneeId: h.ownerId,
      dueOn: "2026-12-23",
    });
    expect(subRes.ok).toBe(true);
    const ownerHome2Res = await h.reqAs(
      "owner",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/home`,
    );
    const ownerHome2 = (await ownerHome2Res.json()) as HomeSummaryResponse;
    expect(
      ownerHome2.todayAgenda?.some((i) => i.kind === "task_due" && i.title === "Inherited Subtask"),
    ).toBe(true);
    expect(
      ownerHome2.projectProgress?.find((p) => p.projectId === h.publicProjectId)?.totalTasks,
    ).toBe(6);
  });

  it("allows agenda and waiting widgets in personal-lists home allowlist", async () => {
    const h = await setupHarness();
    const putRes = await h.reqAs(
      "owner",
      "PUT",
      `/api/v1/workspaces/${h.workspaceId}/me/personal-lists`,
      {
        userId: h.ownerId,
        revision: 0,
        kind: "home",
        items: ["metrics", "agenda", "waiting", "tasks", "projects", "approvals"],
      },
    );
    expect(putRes.status).toBe(200);
  });
});
