import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
  runDueSoonNotifications,
  type AuthPort,
  type AuthSessionInfo,
  type LlmGatewayPort,
} from "@prood/application";
import type {
  DbDriverKind,
  InboxListResponse,
  MarkAllInboxReadResponse,
  WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createAiSecretCipher } from "@prood/integration-llm";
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
    const dir = mkdtempSync(join(tmpdir(), "prood-hpr2-sqlite-"));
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
  const schema = `prood_hpr2_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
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
  let tick = 0;
  const clock = {
    now: () => new Date(Date.UTC(2026, 11, 23, 3, 0, tick++)),
  };
  const ids = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

  await db.migrate();

  const workspaceId = ids.next("wks") as WorkspaceId;
  const ws2Id = ids.next("wks") as WorkspaceId;
  const projectId = ids.next("prj") as ProjectId;
  const privateProjectId = ids.next("prj") as ProjectId;
  const todoStatusId = ids.next("sts") as StatusId;
  const inProgressStatusId = ids.next("sts") as StatusId;
  const doneStatusId = ids.next("sts") as StatusId;
  const adminId = ids.next("usr") as UserId;
  const memberId = ids.next("usr") as UserId;
  const aliceId = ids.next("usr") as UserId;

  const users = [
    { id: adminId, email: "admin@example.com", name: "Admin", authSub: "hpr2-admin", token: "tok-admin" },
    { id: memberId, email: "member@example.com", name: "Member", authSub: "hpr2-member", token: "tok-member" },
    { id: aliceId, email: "alice@example.com", name: "Alice", authSub: "hpr2-alice", token: "tok-alice" },
  ] as const;

  const nowIso = clock.now().toISOString();
  await db.uow.run(async (repos) => {
    for (const u of users) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.name,
        isInstanceAdmin: u.id === adminId,
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: u.authSub,
        userId: u.id,
        createdAt: nowIso,
      });
    }
    for (const [id, slug, name] of [
      [workspaceId, "hpr2-ws1", "Hardening WS 1"],
      [ws2Id, "hpr2-ws2", "Hardening WS 2"],
    ] as const) {
      await repos.workspaces.create({ id, slug, name, createdAt: nowIso });
      await repos.workspaceSettings.upsert({
        workspaceId: id,
        defaultLocale: "en",
        devProjectsEnabled: false,
        timezone: "UTC",
        updatedAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: id,
        userId: adminId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: id,
        userId: memberId,
        role: "member",
        createdAt: nowIso,
      });
    }
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: aliceId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Main Project",
      description: "",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: privateProjectId,
      workspaceId,
      name: "Secret Project",
      description: "",
      kind: "general",
      visibility: "private",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: privateProjectId,
      userId: adminId,
      role: "admin",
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
      id: inProgressStatusId,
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
    await repos.statuses.create({
      id: ids.next("sts"),
      workspaceId,
      projectId: privateProjectId,
      name: "Secret To Do",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
  });

  const capturedPrompts: string[] = [];
  const llmGateway: LlmGatewayPort = {
    async validateBaseUrl() {},
    async completeChat(req) {
      capturedPrompts.push(req.messages.map((m) => m.content).join("\n"));
      return {
        content: "Generated draft",
        model: req.model,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        estimatedCostMicros: 100,
      };
    },
  };

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const realtime = createRealtimeUseCases({
    uow: db.uow,
    clock,
    idGenerator: ids,
    authzEvaluator,
  });

  const sessions: Record<string, AuthSessionInfo> = {};
  for (const u of users) {
    sessions[u.token] = {
      sessionId: `sess_${u.id}`,
      authProvider: "better-auth",
      authSubject: u.authSub,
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
    llmGateway,
    aiSecretCipher: createAiSecretCipher("hardening-pr2-test-secret-key-32ch"),
    routeRateLimit: false,
  });

  async function reqAs(
    role: "admin" | "member" | "alice",
    method: string,
    path: string,
    body?: unknown,
  ) {
    const token =
      role === "admin" ? "tok-admin" : role === "member" ? "tok-member" : "tok-alice";
    return app.request(path, {
      method,
      headers: {
        "x-test-session": token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  return {
    db,
    work,
    realtime,
    realtimeHub,
    ids,
    clock,
    workspaceId,
    ws2Id,
    projectId,
    privateProjectId,
    todoStatusId,
    inProgressStatusId,
    doneStatusId,
    adminId,
    memberId,
    aliceId,
    reqAs,
    capturedPrompts,
  };
}

describe("Hardening PR-2: Contract regressions", () => {
  it("Migration v65: upgrades v64 -> v65, creates idx_inbox_items_comment_id, and scrubs deleted comment previews", async () => {
    const db = await openDb();
    const ids = createSystemIdGenerator();
    const nowIso = "2026-12-23T00:00:00.000Z";

    const v64 = await db.migrate({ targetVersion: 64 });
    expect(v64.currentVersion).toBe(64);

    const wsId = ids.next("wks");
    const prjId = ids.next("prj");
    const stsId = ids.next("sts");
    const usrId = ids.next("usr");
    const tskId = ids.next("tsk");
    const deletedCmtId = ids.next("cmt");
    const activeCmtId = ids.next("cmt");
    const delInboxId = ids.next("ibx");
    const actInboxId = ids.next("ibx");

    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: usrId,
        email: "mig65@example.com",
        displayName: "Mig65",
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      await repos.workspaces.create({
        id: wsId,
        slug: "mig65-ws",
        name: "Mig65",
        createdAt: nowIso,
      });
      await repos.projects.create({
        id: prjId,
        workspaceId: wsId,
        name: "Mig65 Prj",
        description: "",
        kind: "general",
        visibility: "workspace",
        createdAt: nowIso,
      });
      await repos.statuses.create({
        id: stsId,
        workspaceId: wsId,
        projectId: prjId,
        name: "Open",
        category: "todo",
        position: 0,
        createdAt: nowIso,
      });
      await repos.tasks.create({
        id: tskId,
        workspaceId: wsId,
        projectId: prjId,
        parentTaskId: null,
        statusId: stsId,
        title: "Mig65 Task",
        description: "",
        assigneeId: usrId,
        dueOn: null,
        sortOrder: "a0",
        position: 0,
        createdBy: usrId,
        createdAt: nowIso,
      });
      await repos.taskComments.create({
        id: deletedCmtId,
        workspaceId: wsId,
        taskId: tskId,
        authorUserId: usrId,
        body: "OLD_SECRET_DELETED",
        mentionedUserIds: [],
        createdAt: nowIso,
      });
      await repos.taskComments.softDelete({
        id: deletedCmtId,
        deletedAt: nowIso,
      });
      await repos.taskComments.create({
        id: activeCmtId,
        workspaceId: wsId,
        taskId: tskId,
        authorUserId: usrId,
        body: "ACTIVE_PREVIEW",
        mentionedUserIds: [],
        createdAt: nowIso,
      });
    });

    // Seed v64 inbox_items directly (omitting v66 message_id/reply_id columns) outside uow.run to avoid SQLite self-lock.
    await db.kysely.executeQuery({
      sql: `INSERT INTO inbox_items (id, workspace_id, project_id, recipient_user_id, actor_user_id, kind, task_id, comment_id, approval_id, title, body_preview, dedupe_key, created_at) VALUES (${targetDb === "sqlite" ? "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?" : "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13"})`,
      parameters: [delInboxId, wsId, prjId, usrId, usrId, "comment", tskId, deletedCmtId, null, "Deleted", "OLD_SECRET_DELETED", "k_del", nowIso],
      query: { kind: "InsertQueryNode" } as never,
      queryId: { queryId: "v64-seed-del-inbox" },
    });
    await db.kysely.executeQuery({
      sql: `INSERT INTO inbox_items (id, workspace_id, project_id, recipient_user_id, actor_user_id, kind, task_id, comment_id, approval_id, title, body_preview, dedupe_key, created_at) VALUES (${targetDb === "sqlite" ? "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?" : "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13"})`,
      parameters: [actInboxId, wsId, prjId, usrId, usrId, "comment", tskId, activeCmtId, null, "Active", "ACTIVE_PREVIEW", "k_act", nowIso],
      query: { kind: "InsertQueryNode" } as never,
      queryId: { queryId: "v64-seed-act-inbox" },
    });

    const upgraded = await db.migrate();
    expect(upgraded).toEqual({ appliedVersions: [65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    if (targetDb === "sqlite") {
      const idxRows = await db.kysely.executeQuery<{ name: string }>({
        sql: `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_inbox_items_comment_id'`,
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "v65-sqlite-idx-check" },
      });
      expect(idxRows.rows.map((r) => r.name)).toContain("idx_inbox_items_comment_id");
    } else {
      const idxRows = await db.kysely.executeQuery<{ indexname: string }>({
        sql: `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_inbox_items_comment_id'`,
        parameters: [],
        query: { kind: "SelectQueryNode" } as never,
        queryId: { queryId: "v65-pg-idx-check" },
      });
      expect(idxRows.rows.map((r) => r.indexname)).toContain("idx_inbox_items_comment_id");
    }

    const delRow = await db.kysely
      .selectFrom("inbox_items")
      .select("body_preview")
      .where("id", "=", delInboxId)
      .executeTakeFirstOrThrow();
    expect(delRow.body_preview).toBe("");

    const actRow = await db.kysely
      .selectFrom("inbox_items")
      .select("body_preview")
      .where("id", "=", actInboxId)
      .executeTakeFirstOrThrow();
    expect(actRow.body_preview).toBe("ACTIVE_PREVIEW");
  });

  it("Due-soon worker excludes already-notified tasks in SQL and isolates per-workspace errors", async () => {
    const h = await setupHarness();
    const ws2Prj = h.ids.next("prj") as ProjectId;
    const ws2Sts = h.ids.next("sts") as StatusId;
    const nowIso = h.clock.now().toISOString();
    await h.db.uow.run(async (repos) => {
      await repos.projects.create({
        id: ws2Prj,
        workspaceId: h.ws2Id,
        name: "WS2 Project",
        description: "",
        kind: "general",
        visibility: "workspace",
        createdAt: nowIso,
      });
      await repos.statuses.create({
        id: ws2Sts,
        workspaceId: h.ws2Id,
        projectId: ws2Prj,
        name: "To Do",
        category: "todo",
        position: 0,
        createdAt: nowIso,
      });
    });

    const t1 = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "WS1 Due Soon",
      statusId: h.todoStatusId,
      assigneeId: h.memberId,
      dueOn: "2026-12-23",
    });
    const t2 = await h.work.createTask(humanActor(h.adminId), ws2Prj, {
      title: "WS2 Due Soon",
      statusId: ws2Sts,
      assigneeId: h.memberId,
      dueOn: "2026-12-23",
    });
    expect(t1.ok && t2.ok).toBe(true);
    if (!t1.ok || !t2.ok) return;

    // M1: create >25 candidates in WS1 to verify multi-batch keyset sweep.
    for (let i = 0; i < 29; i += 1) {
      const res = await h.work.createTask(humanActor(h.adminId), h.projectId, {
        title: `WS1 Batch Task ${i}`,
        statusId: h.todoStatusId,
        assigneeId: h.memberId,
        dueOn: "2026-12-23",
      });
      expect(res.ok).toBe(true);
    }

    const notified: string[] = [];
    const errors: string[] = [];
    let poisonTaskId = t1.data.task.id;
    let poisonOnce = true;
    const wrappedUow = {
      ...h.db.uow,
      async run<T>(fn: Parameters<typeof h.db.uow.run>[0]): Promise<T> {
        return h.db.uow.run(async (repos) => {
          const origFind = repos.tasks.findById.bind(repos.tasks);
          const wrappedRepos = {
            ...repos,
            tasks: {
              ...repos.tasks,
              async findById(id: typeof poisonTaskId) {
                if (poisonOnce && id === poisonTaskId) {
                  throw new Error("Simulated poison task failure");
                }
                return origFind(id);
              },
            },
          };
          return fn(wrappedRepos);
        }) as Promise<T>;
      },
    };

    const first = await runDueSoonNotifications(
      {
        idGenerator: h.ids,
        clock: h.clock,
        realtimeHub: {
          ...h.realtimeHub,
          notify: (wsId) => notified.push(wsId),
        },
        onWorkspaceError: (wsId) => errors.push(wsId),
      },
      wrappedUow,
    );
    // Poison task failed both batch and single retry, while all 29 siblings + WS2 succeeded
    // (2 recipients per task: creator auto-follow `admin` + assignee `member`).
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(first.scannedTasks).toBe(31);
    expect(first.createdCount).toBe(60);
    expect(notified.length).toBeGreaterThanOrEqual(2);

    // Clear poison and retry: catches up the single remaining task (2 recipients).
    poisonOnce = false;
    const second = await runDueSoonNotifications(
      { idGenerator: h.ids, clock: h.clock },
      h.db.uow,
    );
    expect(second.scannedTasks).toBe(1);
    expect(second.createdCount).toBe(2);

    // Third sweep: SQL excludes already-notified tasks, scanning 0.
    const third = await runDueSoonNotifications(
      { idGenerator: h.ids, clock: h.clock },
      h.db.uow,
    );
    expect(third.scannedTasks).toBe(0);
    expect(third.createdCount).toBe(0);
  });

  it("Due-soon revalidates task completion and due date inside write transaction", async () => {
    const h = await setupHarness();
    const tDone = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Completed before write",
      statusId: h.todoStatusId,
      assigneeId: h.memberId,
      dueOn: "2026-12-23",
    });
    const tPostponed = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Postponed before write",
      statusId: h.todoStatusId,
      assigneeId: h.memberId,
      dueOn: "2026-12-23",
    });
    expect(tDone.ok && tPostponed.ok).toBe(true);
    if (!tDone.ok || !tPostponed.ok) return;

    const origRunReadOnly = h.db.uow.runReadOnly!.bind(h.db.uow);
    let readCallCount = 0;
    const raceUow = {
      ...h.db.uow,
      async runReadOnly<T>(fn: Parameters<typeof h.db.uow.run>[0]): Promise<T> {
        const res = await origRunReadOnly(fn);
        readCallCount += 1;
        // Call 1 is listAllWorkspaceTimezones(); call 2 is listDueSoonCandidateTasks().
        if (readCallCount === 2) {
          await h.work.updateTask(humanActor(h.adminId), tDone.data.task.id, {
            expectedVersion: tDone.data.task.version,
            completedAt: h.clock.now().toISOString(),
          });
          await h.work.updateTask(humanActor(h.adminId), tPostponed.data.task.id, {
            expectedVersion: tPostponed.data.task.version,
            dueOn: "2026-12-30",
          });
        }
        return res as T;
      },
    };

    const sweep = await runDueSoonNotifications(
      { idGenerator: h.ids, clock: h.clock },
      raceUow,
    );
    expect(sweep.scannedTasks).toBe(2);
    expect(sweep.createdCount).toBe(0);
  });

  it("Inbox API paginates with cursor/limit and scopes markAllInboxRead by category", async () => {
    const h = await setupHarness();
    const taskRes = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Paginated Inbox Task",
      statusId: h.todoStatusId,
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;

    // Member follows task; Admin posts 2 comments (following) and 1 mention (directed)
    await h.work.setMyTaskFollow(humanActor(h.memberId), taskRes.data.task.id, {
      following: true,
    });
    await h.work.createTaskComment(humanActor(h.adminId), taskRes.data.task.id, {
      body: "Comment one",
    });
    await h.work.createTaskComment(humanActor(h.adminId), taskRes.data.task.id, {
      body: "Comment two",
    });
    await h.work.createTaskComment(humanActor(h.adminId), taskRes.data.task.id, {
      body: "Ping @member@example.com **bold**",
    });

    const page1Res = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/inbox?limit=2`,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as InboxListResponse;
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    // L2: Markdown syntax stripped in notification preview
    const mentionItem = page1.items.find((i) => i.kind === "mention");
    expect(mentionItem).toBeDefined();
    expect(mentionItem!.bodyPreview).not.toContain("**");

    const page2Res = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/inbox?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`,
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as InboxListResponse;
    expect(page2.items.length).toBeGreaterThanOrEqual(1);
    const ids1 = new Set(page1.items.map((i) => i.id));
    for (const item of page2.items) {
      expect(ids1.has(item.id)).toBe(false);
    }

    // L3: non-object JSON bodies are rejected with 400 instead of marking all read
    for (const invalidBody of ["directed", ["directed"], null]) {
      const badRes = await h.reqAs(
        "member",
        "POST",
        `/api/v1/workspaces/${h.workspaceId}/inbox/read-all`,
        invalidBody,
      );
      expect(badRes.status).toBe(400);
    }

    // Category-scoped mark all read ("directed" leaves "following" unread)
    const readDirectedRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/inbox/read-all`,
      { category: "directed" },
    );
    expect(readDirectedRes.status).toBe(200);
    const readDirected = (await readDirectedRes.json()) as MarkAllInboxReadResponse;
    expect(readDirected.updatedCount).toBe(1);
    expect(readDirected.unreadCount).toBe(2);
  });

  it("No-op follower mutations do not emit duplicate events, and task.followers.updated re-authorizes after move", async () => {
    const h = await setupHarness();
    const taskRes = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Follower Dedupe Task",
      statusId: h.todoStatusId,
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;

    // Member subscribes to SSE before the move.
    const sub = await h.realtime.openSubscription(humanActor(h.memberId), h.workspaceId);
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    await h.work.setMyTaskFollow(humanActor(h.memberId), taskRes.data.task.id, {
      following: true,
    });
    await h.work.setMyTaskFollow(humanActor(h.memberId), taskRes.data.task.id, {
      following: true,
    });
    const eventsAfterRepeat = await h.db.kysely
      .selectFrom("outbox_events")
      .select("event_id")
      .where("event_type", "=", "task.followers.updated")
      .where("target_id", "=", taskRes.data.task.id)
      .execute();
    expect(eventsAfterRepeat).toHaveLength(1);

    // Move task to private project unreadable by member -> SSE must suppress task.followers.updated
    const moved = await h.work.moveTask(humanActor(h.adminId), taskRes.data.task.id, {
      projectId: h.privateProjectId,
      expectedVersion: taskRes.data.task.version,
    });
    expect(moved.ok).toBe(true);

    const polled = await h.realtime.pollSubscription(
      humanActor(h.memberId),
      h.workspaceId,
      sub.parsedCursor,
      { limit: 50 },
    );
    expect(polled.status).toBe("ok");
    if (polled.status === "ok") {
      expect(
        polled.items.some(
          (e) =>
            e.eventType === "task.followers.updated" &&
            e.taskId === taskRes.data.task.id,
        ),
      ).toBe(false);
    }
  });

  it("Task start auto-follows assignee & notifies followers; ai.settings.updated delivers secret-free SSE; weekly update includes task facts", async () => {
    const h = await setupHarness();
    const taskRes = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Alpha Milestone",
      description: "Important work **details** for @alice@example.com",
      statusId: h.todoStatusId,
      dueOn: "2026-12-30",
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;

    // L2: description mention preview strips Markdown
    const aliceInbox = await h.work.listInbox(humanActor(h.aliceId), h.workspaceId);
    expect(aliceInbox.ok).toBe(true);
    if (aliceInbox.ok) {
      expect(aliceInbox.data.items[0]?.bodyPreview).not.toContain("**");
    }

    // L7: editing @alice -> @alice@example.com emits 0 duplicate mention notifications
    const beforeMentions = await h.db.kysely
      .selectFrom("inbox_items")
      .select("id")
      .where("recipient_user_id", "=", h.aliceId)
      .where("kind", "=", "mention")
      .execute();
    const updatedRes = await h.work.updateTask(humanActor(h.adminId), taskRes.data.task.id, {
      expectedVersion: taskRes.data.task.version,
      description: "Updated for @alice (same resolved user)",
    });
    expect(updatedRes.ok).toBe(true);
    const afterMentions = await h.db.kysely
      .selectFrom("inbox_items")
      .select("id")
      .where("recipient_user_id", "=", h.aliceId)
      .where("kind", "=", "mention")
      .execute();
    expect(afterMentions).toHaveLength(beforeMentions.length);

    // Task start auto-follows starter and notifies followers
    const startRes = await h.work.startTask(humanActor(h.memberId), taskRes.data.task.id, {});
    expect(startRes.ok).toBe(true);
    const adminInboxAfterStart = await h.work.listInbox(
      humanActor(h.adminId),
      h.workspaceId,
    );
    expect(adminInboxAfterStart.ok).toBe(true);
    if (adminInboxAfterStart.ok) {
      expect(
        adminInboxAfterStart.data.items.some((i) => i.kind === "status_changed"),
      ).toBe(true);
    }

    // ai.settings.updated SSE reaches non-admin member without secrets
    const memberSub = await h.realtime.openSubscription(
      humanActor(h.memberId),
      h.workspaceId,
    );
    expect(memberSub.ok).toBe(true);
    if (!memberSub.ok) return;

    const patchRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: "https://secret-gw.example.test/v1",
        apiKey: "sk-never-leak-sse-9999",
        models: { note_draft: "gpt-4o-mini" },
      },
    );
    expect(patchRes.status).toBe(200);
    const _cfg = (await patchRes.json()) as WorkspaceAiSettingsResponse;
    expect(_cfg.settings?.hasApiKey).toBe(true);

    const polled = await h.realtime.pollSubscription(
      humanActor(h.memberId),
      h.workspaceId,
      memberSub.parsedCursor,
      { limit: 50 },
    );
    expect(polled.status).toBe("ok");
    if (polled.status === "ok") {
      const aiEv = polled.items.find(
        (e) => e.eventType === "ai.settings.updated",
      );
      expect(aiEv).toBeDefined();
      expect(JSON.stringify(aiEv)).not.toContain("secret-gw.example.test");
      expect(JSON.stringify(aiEv)).not.toContain("9999");
    }

    // Weekly update note_draft includes factual task status/due/progress metadata
    const draftRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
      {
        projectId: h.projectId,
        prompt: "Progress:\nConcerns:\nNext Steps:",
        sourceTaskIds: [taskRes.data.task.id],
        saveAsNewNote: false,
      },
    );
    expect(draftRes.status).toBe(201);
    const prompt = h.capturedPrompts[h.capturedPrompts.length - 1] ?? "";
    expect(prompt).toContain("status: In Progress (in_progress)");
    expect(prompt).toContain("due: 2026-12-30");
    expect(prompt).toContain("progress:");
  });

  it("L8: recurring task spawn skips mention re-notification on copied description", async () => {
    const h = await setupHarness();
    const taskRes = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Daily @alice sync",
      description: "Check status with @alice",
      statusId: h.todoStatusId,
      dueOn: "2026-12-23",
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;

    const initialMentions = await h.db.kysely
      .selectFrom("inbox_items")
      .select("id")
      .where("recipient_user_id", "=", h.aliceId)
      .where("kind", "=", "mention")
      .execute();
    expect(initialMentions).toHaveLength(1);

    const recRes = await h.work.upsertTaskRecurrence(
      humanActor(h.adminId),
      taskRes.data.task.id,
      { frequency: "daily", interval: 1, enabled: true },
    );
    expect(recRes.ok).toBe(true);

    const doneRes = await h.work.updateTask(
      humanActor(h.adminId),
      taskRes.data.task.id,
      {
        expectedVersion: taskRes.data.task.version,
        completedAt: h.clock.now().toISOString(),
      },
    );
    expect(doneRes.ok).toBe(true);

    const spawnedTasks = await h.db.kysely
      .selectFrom("tasks")
      .select(["id", "description"])
      .where("project_id", "=", h.projectId)
      .where("title", "=", "Daily @alice sync")
      .execute();
    expect(spawnedTasks).toHaveLength(2);

    const afterMentions = await h.db.kysely
      .selectFrom("inbox_items")
      .select("id")
      .where("recipient_user_id", "=", h.aliceId)
      .where("kind", "=", "mention")
      .execute();
    expect(afterMentions).toHaveLength(1);

    // M3: spawned recurring task still auto-follows mentioned user
    const spawnedTask = spawnedTasks.find((t) => t.id !== taskRes.data.task.id)!;
    const spawnedFollower = await h.db.kysely
      .selectFrom("task_followers")
      .select(["source", "state"])
      .where("task_id", "=", spawnedTask.id)
      .where("user_id", "=", h.aliceId)
      .executeTakeFirst();
    expect(spawnedFollower).toEqual({ source: "mention", state: "following" });
  });
});
