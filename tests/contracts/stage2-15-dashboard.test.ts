import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite } from "./rejected-write.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  type IdGenerator,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  buildDashboardTaskFilterQuery,
  type ApiErrorResponse,
  type DashboardLayoutResponse,
  type DbDriverKind,
  type MeResponse,
  type ProjectDashboardSummaryResponse,
  type TaskListResponse,
} from "@prood/contracts";
import {
  type ProjectId,
  type StatusCategory,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp, createNodeAppListener } from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-15-dashboard-secret-32chars!";
const FIXED_NOW = new Date("2026-11-30T16:30:00.000Z");
const FIXED_NOW_ISO = FIXED_NOW.toISOString();

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface IsolatedDb {
  openClient(): KyselyBackedDatabaseClient;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-15-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    cleanups.push(async () => {
      for (const client of opened.splice(0)) await client.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      openClient() {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: 5000,
          maxRetryAttempts: 6,
          retryBaseDelayMs: 25,
        });
        opened.push(client);
        return client;
      },
    };
  }
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_15_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);
  cleanups.push(async () => {
    for (const client of opened.splice(0)) await client.close();
    await dropPostgresSchema(connectionString, schema);
  });
  return {
    openClient() {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        maxRetryAttempts: 6,
        retryBaseDelayMs: 25,
      });
      opened.push(client);
      return client;
    },
  };
}

class CookieJar {
  private cookies = new Map<string, string>();
  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const first = header.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

interface TestUser {
  jar: CookieJar;
  userId: UserId;
}

interface TestServer {
  baseURL: string;
  ids: IdGenerator;
  signUpUser(email: string, name: string): Promise<TestUser>;
  request<T>(
    method: string,
    path: string,
    user: TestUser,
    options?: { json?: unknown; headers?: Record<string, string> },
  ): Promise<{ status: number; data: T; headers: Headers }>;
}

async function startTestServer(db: KyselyBackedDatabaseClient): Promise<TestServer> {
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW.getTime()) };
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) =>
    httpServer.listen(0, "127.0.0.1", resolveListen),
  );
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("ephemeral port");
  const baseURL = `http://127.0.0.1:${address.port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolveClose) => {
      httpServer.close(() => resolveClose());
      httpServer.closeAllConnections?.();
    });
  });
  const auth = createBetterAuthAdapter({
    db,
    baseURL,
    secret: AUTH_SECRET,
    trustedOrigins: [baseURL],
    clock,
  });
  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    trustedOrigins: [baseURL],
  });
  httpServer.on("request", createNodeAppListener(app));

  async function signUpUser(email: string, name: string): Promise<TestUser> {
    const jar = new CookieJar();
    const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({
        email,
        password: "15-dashboard-password-123",
        name,
      }),
    });
    expect(res.status).toBe(200);
    jar.updateFrom(res);
    const meRes = await fetch(`${baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    return { jar, userId: me.user.id };
  }

  async function request<T>(
    method: string,
    path: string,
    user: TestUser,
    options: { json?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const hasJson = options.json !== undefined;
    const res = await fetch(`${baseURL}${path}`, fixtureWrite(path, {
      method,
      headers: {
        cookie: user.jar.toHeader(),
        ...(hasJson ? { "content-type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
      ...(hasJson ? { body: JSON.stringify(options.json) } : {}),
    }));
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
      headers: res.headers,
    };
  }

  return { baseURL, ids: idGenerator, signUpUser, request };
}

interface Scenario {
  admin: TestUser;
  member: TestUser;
  viewer: TestUser;
  outsider: TestUser;
  ws1: WorkspaceId;
  ws2: WorkspaceId;
  main: ProjectId;
  empty: ProjectId;
  privateProject: ProjectId;
  outside: ProjectId;
  statuses: { todo: StatusId; doing: StatusId; done: StatusId };
  tasks: Record<string, TaskPublicId>;
  allTaskIds: TaskPublicId[];
}

interface TaskSeed {
  key: string;
  statusId: StatusId | null;
  assigneeId: UserId | null;
  dueOn: string | null;
  parentKey?: string;
  completedAt?: string;
  deleted?: boolean;
}

async function seedScenario(
  db: KyselyBackedDatabaseClient,
  server: TestServer,
): Promise<Scenario> {
  const admin = await server.signUpUser("dash-admin@example.com", "Dash Admin");
  const member = await server.signUpUser("dash-member@example.com", "Dash Member");
  const viewer = await server.signUpUser("dash-viewer@example.com", "Dash Viewer");
  const outsider = await server.signUpUser("dash-outsider@example.com", "Dash Outsider");

  const ws1 = server.ids.next("wks");
  const ws2 = server.ids.next("wks");
  const main = server.ids.next("prj");
  const empty = server.ids.next("prj");
  const privateProject = server.ids.next("prj");
  const outside = server.ids.next("prj");
  const todo = server.ids.next("sts");
  const doing = server.ids.next("sts");
  const done = server.ids.next("sts");
  const emptyTodo = server.ids.next("sts");

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: ws1,
      slug: "dash-ws1",
      name: "Dashboard WS1",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.workspaceSettings.upsert({
      workspaceId: ws1,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "Asia/Tokyo",
      updatedAt: FIXED_NOW_ISO,
    });
    await repos.workspaces.create({
      id: ws2,
      slug: "dash-ws2",
      name: "Dashboard WS2",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.workspaceSettings.upsert({
      workspaceId: ws2,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "UTC",
      updatedAt: FIXED_NOW_ISO,
    });
    for (const [userId, role] of [
      [admin.userId, "admin"],
      [member.userId, "member"],
      [viewer.userId, "viewer"],
    ] as const) {
      await repos.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: ws1,
        userId,
        role,
        createdAt: FIXED_NOW_ISO,
      });
    }
    await repos.memberships.create({
      id: server.ids.next("mbr"),
      workspaceId: ws2,
      userId: outsider.userId,
      role: "member",
      createdAt: FIXED_NOW_ISO,
    });
    for (const project of [
      { id: main, workspaceId: ws1, visibility: "workspace" as const, name: "Main" },
      { id: empty, workspaceId: ws1, visibility: "workspace" as const, name: "Empty" },
      {
        id: privateProject,
        workspaceId: ws1,
        visibility: "private" as const,
        name: "Private",
      },
      { id: outside, workspaceId: ws2, visibility: "workspace" as const, name: "Outside" },
    ]) {
      await repos.projects.create({
        ...project,
        kind: "general",
        description: "",
        createdAt: FIXED_NOW_ISO,
      });
    }
    for (const status of [
      { id: todo, projectId: main, name: "Todo", category: "todo" as StatusCategory, position: 0 },
      {
        id: doing,
        projectId: main,
        name: "Doing",
        category: "in_progress" as StatusCategory,
        position: 1,
      },
      { id: done, projectId: main, name: "Done", category: "done" as StatusCategory, position: 2 },
      {
        id: emptyTodo,
        projectId: empty,
        name: "Empty Todo",
        category: "todo" as StatusCategory,
        position: 0,
      },
    ]) {
      await repos.statuses.create({
        id: status.id,
        workspaceId: ws1,
        projectId: status.projectId,
        name: status.name,
        category: status.category,
        position: status.position,
        createdAt: FIXED_NOW_ISO,
      });
    }
  });

  const seeds: TaskSeed[] = [
    { key: "overdue", statusId: todo, assigneeId: member.userId, dueOn: "2026-11-30" },
    { key: "today", statusId: doing, assigneeId: admin.userId, dueOn: "2026-12-01" },
    { key: "next7", statusId: todo, assigneeId: null, dueOn: "2026-12-07" },
    { key: "later", statusId: done, assigneeId: admin.userId, dueOn: "2026-12-09" },
    { key: "noDue", statusId: todo, assigneeId: null, dueOn: null },
    { key: "doneStatus", statusId: done, assigneeId: admin.userId, dueOn: null },
    {
      key: "completedAt",
      statusId: todo,
      assigneeId: member.userId,
      dueOn: "2026-12-02",
      completedAt: "2026-12-01T01:00:00.000Z",
    },
    { key: "parent", statusId: todo, assigneeId: admin.userId, dueOn: null },
    {
      key: "child",
      statusId: todo,
      assigneeId: member.userId,
      dueOn: "2026-12-04",
      parentKey: "parent",
    },
    {
      key: "grandchild",
      statusId: todo,
      assigneeId: null,
      dueOn: null,
      parentKey: "child",
    },
    {
      key: "deleted",
      statusId: todo,
      assigneeId: admin.userId,
      dueOn: "2026-12-01",
      deleted: true,
    },
  ];

  const tasks: Record<string, TaskPublicId> = {};
  const allTaskIds: TaskPublicId[] = [];
  await db.uow.run(async (repos) => {
    let position = 0;
    for (const seed of seeds) {
      const id = server.ids.next("tsk");
      tasks[seed.key] = id;
      const parentId = seed.parentKey ? tasks[seed.parentKey]! : null;
      const task = await repos.tasks.create({
        id,
        workspaceId: ws1,
        projectId: parentId ? null : main,
        parentTaskId: parentId,
        statusId: seed.statusId,
        title: `Task ${seed.key}`,
        description: "",
        assigneeId: seed.assigneeId,
        createdBy: admin.userId,
        dueOn: seed.dueOn,
        position: position++,
        createdAt: FIXED_NOW_ISO,
      });
      if (seed.completedAt) {
        await repos.tasks.update(task.id, {
          completedAt: seed.completedAt,
          updatedAt: FIXED_NOW_ISO,
        });
      }
      if (seed.deleted) {
        await repos.tasks.softDeleteSubtree(
          [task.id],
          FIXED_NOW_ISO,
          "dash-delete-batch",
        );
      } else {
        allTaskIds.push(task.id);
      }
    }
  });

  return {
    admin,
    member,
    viewer,
    outsider,
    ws1,
    ws2,
    main,
    empty,
    privateProject,
    outside,
    statuses: { todo, doing, done },
    tasks,
    allTaskIds,
  };
}

async function listTaskIds(
  server: TestServer,
  user: TestUser,
  projectId: ProjectId,
  filter: Parameters<typeof buildDashboardTaskFilterQuery>[0],
): Promise<string[]> {
  const query = buildDashboardTaskFilterQuery(filter);
  const res = await server.request<TaskListResponse>(
    "GET",
    `/api/v1/projects/${projectId}/tasks?${query}`,
    user,
  );
  expect(res.status).toBe(200);
  return res.data.tasks.map((task) => task.id).sort();
}

describe(`stage2 15 project dashboard (${targetDb})`, () => {
  it("applies v14 and preserves parent tables when upgrading from v13", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    const ids = createSystemIdGenerator();
    await db.migrate({ targetVersion: 13 });
    expect(await db.getAppliedMigrationVersions()).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13,
    ]);

    const workspaceId = ids.next("wks");
    const projectId = ids.next("prj");
    const userId = ids.next("usr");
    const taskId = ids.next("tsk");
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: "upgrade-ws",
        name: "Upgrade WS",
        createdAt: FIXED_NOW_ISO,
      });
      await repos.users.create({
        id: userId,
        email: "upgrade@example.com",
        displayName: "Upgrade User",
        createdAt: FIXED_NOW_ISO,
      });
      await repos.projects.create({
        id: projectId,
        workspaceId,
        kind: "general",
        visibility: "workspace",
        name: "Upgrade Project",
        description: "",
        createdAt: FIXED_NOW_ISO,
      });
    });
    await db.kysely
      .insertInto("tasks")
      .values({
        id: taskId,
        workspace_id: workspaceId,
        project_id: projectId,
        parent_task_id: null,
        status_id: null,
        title: "Upgrade Task",
        description: "",
        assignee_id: null,
        created_by: userId,
        due_on: null,
        completed_at: null,
        position: 0,
        created_at: FIXED_NOW_ISO,
        updated_at: FIXED_NOW_ISO,
      })
      .execute();

    const upgrade = await db.migrate();
    expect(upgrade).toEqual({
      appliedVersions: [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });
    expect(
      (await db.getAppliedMigrationVersions()).slice(-1)[0],
    ).toBe(90);

    const verified = await db.uow.run(async (repos) => ({
      workspace: await repos.workspaces.findById(workspaceId),
      project: await repos.projects.findById(projectId),
      user: await repos.users.findById(userId),
      task: await repos.tasks.findById(taskId),
      layout: await repos.dashboard.findLayout(projectId, userId),
    }));
    expect(verified.workspace?.id).toBe(workspaceId);
    expect(verified.project?.id).toBe(projectId);
    expect(verified.user?.id).toBe(userId);
    expect(verified.task?.id).toBe(taskId);
    expect(verified.layout).toBeNull();

    const saved = await db.uow.run((repos) =>
      repos.dashboard.upsertLayout({
        workspaceId,
        projectId,
        userId,
        layoutJson: "[]",
        createdAt: FIXED_NOW_ISO,
        updatedAt: FIXED_NOW_ISO,
      }),
    );
    expect(saved.projectId).toBe(projectId);

    await expect(
      db.uow.run((repos) =>
        repos.dashboard.upsertLayout({
          workspaceId,
          projectId: ids.next("prj"),
          userId,
          layoutJson: "[]",
          createdAt: FIXED_NOW_ISO,
          updatedAt: FIXED_NOW_ISO,
        }),
      ),
    ).rejects.toThrow();

    const reRun = await db.migrate();
    expect(reRun).toEqual({ appliedVersions: [], currentVersion: 90 });
  });

  it("returns summary counts that match every 15a drill-down list exactly", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server);

    const summaryRes = await server.request<ProjectDashboardSummaryResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard?includeSubtasks=false`,
      scenario.admin,
    );
    expect(summaryRes.status).toBe(200);
    const summary = summaryRes.data.summary;
    expect(summary.asOfDate).toBe("2026-12-01");
    expect(summary.timezone).toBe("Asia/Tokyo");
    expect(summary.includeSubtasks).toBe(false);
    expect(summary.totalTasks).toBe(8);
    expect(summary.openTasks).toBe(7);
    expect(summary.completedTasks).toBe(1);
    expect(summary.byStatus.map((entry) => entry.name)).toEqual([
      "Todo",
      "Doing",
      "Done",
    ]);
    expect(summary.byDueBucket.map((entry) => entry.bucket)).toEqual([
      "overdue",
      "today",
      "next_7_days",
      "later",
      "none",
    ]);
    expect(summary.byDueBucket.map((entry) => entry.count)).toEqual([1, 1, 2, 1, 3]);
    expect(summary.byCompletion.map((entry) => entry.count)).toEqual([7, 1]);
    expect(summary.byAssignee.at(-1)?.assigneeId).toBeNull();

    const base = await listTaskIds(server, scenario.admin, scenario.main, {
      asOfDate: summary.asOfDate,
      includeSubtasks: false,
    });
    expect(base).toHaveLength(8);
    const union = new Set<string>();
    for (const entry of summary.byStatus) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
      for (const id of ids) union.add(id);
    }
    expect([...union].sort()).toEqual(base);

    const dueUnion = new Set<string>();
    for (const entry of summary.byDueBucket) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
      for (const id of ids) dueUnion.add(id);
    }
    expect([...dueUnion].sort()).toEqual(base);

    for (const entry of summary.byCompletion) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }

    const assigneeUnion = new Set<string>();
    for (const entry of summary.byAssignee) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
      for (const id of ids) assigneeUnion.add(id);
    }
    expect([...assigneeUnion].sort()).toEqual(base);

    // Explicit as-of date moves the same tasks between buckets without drift.
    const explicit = await server.request<ProjectDashboardSummaryResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard?includeSubtasks=false&asOfDate=2026-11-30`,
      scenario.admin,
    );
    expect(explicit.status).toBe(200);
    expect(explicit.data.summary.asOfDate).toBe("2026-11-30");
    expect(explicit.data.summary.byDueBucket.map((entry) => entry.count)).toEqual([
      0, 1, 3, 1, 3,
    ]);
    for (const entry of explicit.data.summary.byDueBucket) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of explicit.data.summary.byStatus) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of explicit.data.summary.byCompletion) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of explicit.data.summary.byAssignee) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }

    // Subtasks included changes the scope and every breakdown consistently.
    const withSubtasks = await server.request<ProjectDashboardSummaryResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard?includeSubtasks=true`,
      scenario.admin,
    );
    expect(withSubtasks.status).toBe(200);
    const included = withSubtasks.data.summary;
    expect(included.totalTasks).toBe(10);
    const includedBase = await listTaskIds(server, scenario.admin, scenario.main, {
      asOfDate: included.asOfDate,
      includeSubtasks: true,
    });
    expect(includedBase).toHaveLength(10);
    for (const entry of included.byStatus) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of included.byDueBucket) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of included.byCompletion) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    for (const entry of included.byAssignee) {
      const ids = await listTaskIds(
        server,
        scenario.admin,
        scenario.main,
        entry.filter,
      );
      expect(ids).toHaveLength(entry.count);
    }
    expect(
      included.byStatus.reduce((sum, entry) => sum + entry.count, 0),
    ).toBe(included.totalTasks);
    expect(
      included.byDueBucket.reduce((sum, entry) => sum + entry.count, 0),
    ).toBe(included.totalTasks);
    expect(
      included.byAssignee.reduce((sum, entry) => sum + entry.count, 0),
    ).toBe(included.totalTasks);
  });

  it("handles an empty project, soft deletes, and invalid query values", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server);

    const empty = await server.request<ProjectDashboardSummaryResponse>(
      "GET",
      `/api/v1/projects/${scenario.empty}/dashboard`,
      scenario.admin,
    );
    expect(empty.status).toBe(200);
    expect(empty.data.summary.includeSubtasks).toBe(true);
    expect(empty.data.summary.totalTasks).toBe(0);
    expect(empty.data.summary.openTasks).toBe(0);
    expect(empty.data.summary.completedTasks).toBe(0);
    expect(empty.data.summary.byStatus).toHaveLength(1);
    expect(empty.data.summary.byStatus[0]!.count).toBe(0);
    expect(empty.data.summary.byDueBucket).toHaveLength(5);
    expect(empty.data.summary.byDueBucket.every((entry) => entry.count === 0)).toBe(
      true,
    );
    expect(empty.data.summary.byCompletion.map((entry) => entry.count)).toEqual([0, 0]);
    expect(empty.data.summary.byAssignee.map((entry) => entry.count)).toEqual([0]);

    const missingDeleted = await listTaskIds(
      server,
      scenario.admin,
      scenario.main,
      { asOfDate: "2026-12-01", includeSubtasks: false },
    );
    expect(missingDeleted).not.toContain(scenario.tasks.deleted);
    expect(missingDeleted).toHaveLength(8);

    for (const query of [
      "asOfDate=2026-02-30",
      "asOfDate=2026-12-01&asOfDate=2026-12-02",
      "includeSubtasks=maybe",
      "includeSubtasks=true&includeSubtasks=false",
    ]) {
      const res = await server.request<ApiErrorResponse>(
        "GET",
        `/api/v1/projects/${scenario.main}/dashboard?${query}`,
        scenario.admin,
      );
      expect(res.status).toBe(400);
      expect(res.data.error.code).toBe("VALIDATION_ERROR");
    }
  });

  it("enforces 404 for private projects and other workspaces on every dashboard route", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server);

    const privateRequests: Array<{
      method: string;
      path: string;
      json?: unknown;
    }> = [
      { method: "GET", path: `/api/v1/projects/${scenario.privateProject}/dashboard` },
      {
        method: "GET",
        path: `/api/v1/projects/${scenario.privateProject}/dashboard/layout`,
      },
      {
        method: "PUT",
        path: `/api/v1/projects/${scenario.privateProject}/dashboard/layout`,
        json: { widgets: [] },
      },
      {
        method: "DELETE",
        path: `/api/v1/projects/${scenario.privateProject}/dashboard/layout`,
      },
    ];
    for (const request of privateRequests) {
      for (const deniedUser of [
        scenario.member,
        scenario.viewer,
        scenario.outsider,
      ]) {
        const denied = await server.request<ApiErrorResponse>(
          request.method,
          request.path,
          deniedUser,
          request.json === undefined ? {} : { json: request.json },
        );
        expect(denied.status).toBe(404);
        expect(denied.data.error.code).toBe("NOT_FOUND");
      }
    }

    const foreignRequests: Array<{
      method: string;
      path: string;
      json?: unknown;
    }> = [
      { method: "GET", path: `/api/v1/projects/${scenario.main}/dashboard` },
      {
        method: "GET",
        path: `/api/v1/projects/${scenario.main}/dashboard/layout`,
      },
      {
        method: "PUT",
        path: `/api/v1/projects/${scenario.main}/dashboard/layout`,
        json: { widgets: [] },
      },
      {
        method: "DELETE",
        path: `/api/v1/projects/${scenario.main}/dashboard/layout`,
      },
    ];
    for (const request of foreignRequests) {
      const verifyForeignDashboard = await guardRejectedWrite(db, ["dashboard_layouts"], null);
      const denied = await server.request<ApiErrorResponse>(
        request.method,
        request.path,
        scenario.outsider,
        request.json === undefined ? {} : { json: request.json },
      );
      expect(denied.status).toBe(404);
      expect(denied.data.error.code).toBe("NOT_FOUND");
      await verifyForeignDashboard();
    }

    // Workspace admins can see private projects, members without membership cannot.
    const adminPrivate = await server.request<ProjectDashboardSummaryResponse>(
      "GET",
      `/api/v1/projects/${scenario.privateProject}/dashboard`,
      scenario.admin,
    );
    expect(adminPrivate.status).toBe(200);
  });

  it("stores per-user layouts, supports reset, validates strictly, and enforces CSRF", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server);

    const defaultLayout = await server.request<DashboardLayoutResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
    );
    expect(defaultLayout.status).toBe(200);
    expect(defaultLayout.data.contractVersion).toBe(CONTRACT_VERSION);
    expect(defaultLayout.data.layout.isDefault).toBe(true);
    expect(defaultLayout.data.layout.updatedAt).toBeNull();
    expect(defaultLayout.data.layout.widgets).toHaveLength(5);

    const customWidgets = defaultLayout.data.layout.widgets.map((widget) =>
      widget.id === "summary_kpi"
        ? { ...widget, y: 2 }
        : widget.id === "status_chart"
          ? { ...widget, x: 0, y: 0 }
          : widget,
    );
    const saved = await server.request<DashboardLayoutResponse>(
      "PUT",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      { json: { expectedUpdatedAt: null, widgets: customWidgets } },
    );
    expect(saved.status).toBe(200);
    expect(saved.data.layout.isDefault).toBe(false);
    const verifySavedLayout = await guardRejectedWrite(db, ["dashboard_layouts"]);
    expect((await server.request("DELETE", `/api/v1/projects/${scenario.main}/dashboard/layout`, scenario.admin,
      { json: {} })).status).toBe(400);
    await verifySavedLayout();
    expect(saved.data.layout.updatedAt).toBe(FIXED_NOW_ISO);
    expect((await server.request("PUT", `/api/v1/projects/${scenario.main}/dashboard/layout`, scenario.admin,
      { json: { widgets: customWidgets } })).status).toBe(400);
    await verifySavedLayout();
    expect((await server.request("DELETE", `/api/v1/projects/${scenario.main}/dashboard/layout`, scenario.admin,
      { json: { expectedUpdatedAt: null } })).status).toBe(409);
    await verifySavedLayout();
    expect(saved.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(2);

    const restored = await server.request<DashboardLayoutResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
    );
    expect(restored.data.layout.isDefault).toBe(false);
    expect(restored.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(2);

    const memberLayout = await server.request<DashboardLayoutResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.member,
    );
    expect(memberLayout.data.layout.isDefault).toBe(true);
    expect(memberLayout.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(0);

    const viewerLayout = await server.request<DashboardLayoutResponse>(
      "PUT",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.viewer,
      { json: { expectedUpdatedAt: null, widgets: defaultLayout.data.layout.widgets } },
    );
    expect(viewerLayout.status).toBe(200);
    expect(viewerLayout.data.layout.isDefault).toBe(false);

    const adminStillOwn = await server.request<DashboardLayoutResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
    );
    expect(adminStillOwn.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(2);
    const viewerOwn = await server.request<DashboardLayoutResponse>(
      "GET",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.viewer,
    );
    expect(viewerOwn.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(0);

    for (const payload of [
      { widgets: [{ ...customWidgets[0]!, type: "heatmap" }] },
      { widgets: [customWidgets[0]!, customWidgets[0]!] },
      { widgets: [{ ...customWidgets[0]!, x: 8, w: 6 }] },
      { widgets: [{ ...customWidgets[0]!, x: 1.5 }] },
      { widgets: [{ ...customWidgets[0]!, unknown: true }] },
      { widgets: [], extra: true },
      { widgets: Array.from({ length: 25 }, (_, index) => ({
        id: `widget_${index}`,
        type: "summary_kpi",
        x: 0,
        y: 0,
        w: 12,
        h: 2,
      })) },
    ]) {
      const rejected = await server.request<ApiErrorResponse>(
        "PUT",
        `/api/v1/projects/${scenario.main}/dashboard/layout`,
        scenario.admin,
        { json: payload },
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.error.code).toBe("VALIDATION_ERROR");
    }

    const reset = await server.request<DashboardLayoutResponse>(
      "DELETE",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      { json: { expectedUpdatedAt: saved.data.layout.updatedAt } },
    );
    expect(reset.status).toBe(200);
    expect(reset.data.layout.isDefault).toBe(true);
    for (const expectedUpdatedAt of [null, saved.data.layout.updatedAt]) {
      const verifyResetLayout = await guardRejectedWrite(db, ["dashboard_layouts"]);
      const stale = await server.request("PUT", `/api/v1/projects/${scenario.main}/dashboard/layout`, scenario.admin,
        { json: { expectedUpdatedAt, widgets: customWidgets } });
      expect(stale.status).toBe(409);
      await verifyResetLayout();
    }
    expect((await server.request("PUT", `/api/v1/projects/${scenario.main}/dashboard/layout`, scenario.admin,
      { json: { expectedUpdatedAt: reset.data.layout.updatedAt, widgets: customWidgets } })).status).toBe(200);
    expect(reset.data.layout.widgets.find((w) => w.id === "summary_kpi")?.y).toBe(0);

    const missingContentType = await fetch(
      `${server.baseURL}/api/v1/projects/${scenario.main}/dashboard/layout`,
      {
        method: "PUT",
        headers: { cookie: scenario.admin.jar.toHeader(), origin: server.baseURL },
        body: JSON.stringify({ widgets: [] }),
      },
    );
    expect([400, 403]).toContain(missingContentType.status);

    const crossSite = await server.request<ApiErrorResponse>(
      "PUT",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      {
        json: { widgets: [] },
        headers: { "sec-fetch-site": "cross-site" },
      },
    );
    expect(crossSite.status).toBe(403);

    const untrustedOrigin = await server.request<ApiErrorResponse>(
      "PUT",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      {
        json: { widgets: [] },
        headers: { origin: "https://evil.example" },
      },
    );
    expect(untrustedOrigin.status).toBe(403);

    const crossSiteDelete = await server.request<ApiErrorResponse>(
      "DELETE",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      {
        headers: { "sec-fetch-site": "cross-site" },
      },
    );
    expect(crossSiteDelete.status).toBe(403);

    const untrustedDelete = await server.request<ApiErrorResponse>(
      "DELETE",
      `/api/v1/projects/${scenario.main}/dashboard/layout`,
      scenario.admin,
      {
        headers: { origin: "https://evil.example" },
      },
    );
    expect(untrustedDelete.status).toBe(403);
  });
});
