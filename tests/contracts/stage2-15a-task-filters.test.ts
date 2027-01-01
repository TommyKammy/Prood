import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { fixtureWrite } from "../fixture-submission.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  type IdGenerator,
  type TaskRecord,
} from "@prood/application";
import {
  type ApiErrorResponse,
  type AppliedTaskFilterDto,
  type DbDriverKind,
  type MeResponse,
  type TaskListResponse,
} from "@prood/contracts";
import {
  compareSortOrder,
  matchesTaskFilter,
  resolveTaskFilter,
  type ProjectId,
  type RawTaskFilterInput,
  type ResolvedTaskFilter,
  type StatusCategory,
  type StatusId,
  type TaskFilterableTask,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type {
  KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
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

const AUTH_SECRET = "prood-stage2-15a-contracts-secret-32chars!";
const FIXED_NOW = new Date("2026-11-30T16:30:00.000Z");
const FIXED_NOW_ISO = FIXED_NOW.toISOString();

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDb {
  openClient(): KyselyBackedDatabaseClient;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-15a-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    const ctx: IsolatedDb = {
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
    cleanups.push(async () => {
      for (const client of opened.splice(0)) {
        await client.close();
      }
      rmSync(dir, { recursive: true, force: true });
    });
    return ctx;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_15a_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);
  const ctx: IsolatedDb = {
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
  cleanups.push(async () => {
    for (const client of opened.splice(0)) {
      await client.close();
    }
    await dropPostgresSchema(connectionString, schema);
  });
  return ctx;
}

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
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
  getJson<T>(
    path: string,
    user: TestUser,
  ): Promise<{ status: number; data: T }>;
}

async function startTestServer(
  db: KyselyBackedDatabaseClient,
  now: () => Date = () => new Date(FIXED_NOW.getTime()),
): Promise<TestServer> {
  const idGenerator = createSystemIdGenerator();
  const clock = { now };
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", resolveListen);
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral TCP port");
  }
  const baseURL = `http://127.0.0.1:${addr.port}`;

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
        password: "15a-test-password-123",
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

  async function getJson<T>(
    path: string,
    user: TestUser,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseURL}${path}`, {
      headers: { cookie: user.jar.toHeader() },
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  return {
    baseURL,
    ids: idGenerator,
    signUpUser,
    getJson,
  };
}

interface WorkspaceSeed {
  id: WorkspaceId;
  slug: string;
  timezone: string;
}

interface ProjectSeed {
  id: ProjectId;
  workspaceId: WorkspaceId;
  visibility: "workspace" | "private";
  name: string;
}

interface StatusSeed {
  id: StatusId;
  projectId: ProjectId;
  category: StatusCategory;
  position: number;
}

interface TaskSeed {
  name: string;
  projectId: ProjectId | null;
  parentName?: string;
  statusName?: string;
  assigneeId?: UserId | null;
  dueOn: string | null;
  sortOrder: string;
  completedAt?: string;
  deleted?: boolean;
}

interface Scenario {
  admin: TestUser;
  member: TestUser;
  outsider: TestUser;
  ws1: WorkspaceSeed;
  ws2: WorkspaceSeed;
  main: ProjectSeed;
  other: ProjectSeed;
  privateProject: ProjectSeed;
  ws2Project: ProjectSeed;
  statuses: Record<string, StatusSeed>;
  tasks: Record<string, TaskRecord>;
  taskIds: Record<string, TaskPublicId>;
  otherStatusId: StatusId;
  ws2StatusId: StatusId;
}

function buildSeedPath(
  basePath: string,
  filter: RawTaskFilterInput,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined || value === null) continue;
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      params.append(key, String(entry));
    }
  }
  const query = params.toString();
  return query ? `${basePath}?${query}` : basePath;
}

async function seedScenario(
  db: KyselyBackedDatabaseClient,
  server: TestServer,
  emailPrefix: string,
): Promise<Scenario> {
  const admin = await server.signUpUser(
    `${emailPrefix}-admin@example.com`,
    "15A Admin",
  );
  const member = await server.signUpUser(
    `${emailPrefix}-member@example.com`,
    "15A Member",
  );
  const outsider = await server.signUpUser(
    `${emailPrefix}-outsider@example.com`,
    "15A Outsider",
  );

  const ws1Id = server.ids.next("wks");
  const ws2Id = server.ids.next("wks");
  const mainId = server.ids.next("prj");
  const otherId = server.ids.next("prj");
  const privateId = server.ids.next("prj");
  const ws2ProjectId = server.ids.next("prj");
  const statusIds = {
    todo: server.ids.next("sts"),
    inProgress: server.ids.next("sts"),
    done: server.ids.next("sts"),
    other: server.ids.next("sts"),
    ws2: server.ids.next("sts"),
  };

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: ws1Id,
      slug: `${emailPrefix}-ws1`,
      name: "15A WS1",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.workspaceSettings.upsert({
      workspaceId: ws1Id,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "Asia/Tokyo",
      updatedAt: FIXED_NOW_ISO,
    });
    await repos.workspaces.create({
      id: ws2Id,
      slug: `${emailPrefix}-ws2`,
      name: "15A WS2",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.workspaceSettings.upsert({
      workspaceId: ws2Id,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "UTC",
      updatedAt: FIXED_NOW_ISO,
    });
    await repos.memberships.create({
      id: server.ids.next("mbr"),
      workspaceId: ws1Id,
      userId: admin.userId,
      role: "admin",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.memberships.create({
      id: server.ids.next("mbr"),
      workspaceId: ws1Id,
      userId: member.userId,
      role: "member",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.memberships.create({
      id: server.ids.next("mbr"),
      workspaceId: ws2Id,
      userId: admin.userId,
      role: "admin",
      createdAt: FIXED_NOW_ISO,
    });
    await repos.memberships.create({
      id: server.ids.next("mbr"),
      workspaceId: ws2Id,
      userId: outsider.userId,
      role: "member",
      createdAt: FIXED_NOW_ISO,
    });

    for (const project of [
      { id: mainId, workspaceId: ws1Id, visibility: "workspace" as const, name: "Main" },
      { id: otherId, workspaceId: ws1Id, visibility: "workspace" as const, name: "Other" },
      { id: privateId, workspaceId: ws1Id, visibility: "private" as const, name: "Private" },
      { id: ws2ProjectId, workspaceId: ws2Id, visibility: "workspace" as const, name: "WS2 Main" },
    ]) {
      await repos.projects.create({
        ...project,
        kind: "general",
        description: "",
        createdAt: FIXED_NOW_ISO,
      });
    }

    const statusSeeds: Array<{
      id: StatusId;
      projectId: ProjectId;
      category: StatusCategory;
      name: string;
      position: number;
    }> = [
      { id: statusIds.todo, projectId: mainId, category: "todo", name: "Todo", position: 0 },
      {
        id: statusIds.inProgress,
        projectId: mainId,
        category: "in_progress",
        name: "Doing",
        position: 1,
      },
      { id: statusIds.done, projectId: mainId, category: "done", name: "Done", position: 2 },
      { id: statusIds.other, projectId: otherId, category: "todo", name: "Other Todo", position: 0 },
      { id: statusIds.ws2, projectId: ws2ProjectId, category: "todo", name: "WS2 Todo", position: 0 },
    ];
    for (const status of statusSeeds) {
      await repos.statuses.create({
        id: status.id,
        workspaceId: status.projectId === ws2ProjectId ? ws2Id : ws1Id,
        projectId: status.projectId,
        name: status.name,
        category: status.category,
        position: status.position,
        createdAt: FIXED_NOW_ISO,
      });
    }
  });

  const statuses: Record<string, StatusSeed> = {
    todo: { id: statusIds.todo, projectId: mainId, category: "todo", position: 0 },
    inProgress: {
      id: statusIds.inProgress,
      projectId: mainId,
      category: "in_progress",
      position: 1,
    },
    done: { id: statusIds.done, projectId: mainId, category: "done", position: 2 },
    other: { id: statusIds.other, projectId: otherId, category: "todo", position: 0 },
    ws2: { id: statusIds.ws2, projectId: ws2ProjectId, category: "todo", position: 0 },
  };

  const defs: TaskSeed[] = [
    {
      name: "overdue",
      projectId: mainId,
      statusName: "todo",
      assigneeId: member.userId,
      dueOn: "2026-11-29",
      sortOrder: "a01",
    },
    {
      name: "today",
      projectId: mainId,
      statusName: "inProgress",
      assigneeId: admin.userId,
      dueOn: "2026-11-30",
      sortOrder: "a02",
    },
    {
      name: "soon",
      projectId: mainId,
      statusName: "todo",
      assigneeId: null,
      dueOn: "2026-12-01",
      sortOrder: "a03",
    },
    {
      name: "next7",
      projectId: mainId,
      assigneeId: member.userId,
      dueOn: "2026-12-07",
      sortOrder: "a04",
    },
    {
      name: "later",
      projectId: mainId,
      statusName: "done",
      assigneeId: admin.userId,
      dueOn: "2026-12-09",
      sortOrder: "a05",
    },
    {
      name: "undated",
      projectId: mainId,
      statusName: "todo",
      assigneeId: null,
      dueOn: null,
      sortOrder: "a06",
    },
    {
      name: "completedAtOnly",
      projectId: mainId,
      statusName: "todo",
      assigneeId: member.userId,
      dueOn: "2026-12-02",
      sortOrder: "a07",
      completedAt: "2026-11-30T01:00:00.000Z",
    },
    {
      name: "doneStatusOnly",
      projectId: mainId,
      statusName: "done",
      assigneeId: admin.userId,
      dueOn: null,
      sortOrder: "a08",
    },
    {
      name: "doneWithCompletedAt",
      projectId: mainId,
      statusName: "done",
      assigneeId: null,
      dueOn: "2026-11-28",
      sortOrder: "a09",
      completedAt: "2026-11-29T01:00:00.000Z",
    },
    {
      name: "incomplete",
      projectId: mainId,
      statusName: "inProgress",
      assigneeId: member.userId,
      dueOn: "2026-12-03",
      sortOrder: "a10",
    },
    {
      name: "parent",
      projectId: mainId,
      statusName: "todo",
      assigneeId: admin.userId,
      dueOn: null,
      sortOrder: "a11",
    },
    {
      name: "childInherited",
      projectId: null,
      parentName: "parent",
      statusName: "todo",
      assigneeId: member.userId,
      dueOn: "2026-12-04",
      sortOrder: "a01",
    },
    {
      name: "grandchildInherited",
      projectId: null,
      parentName: "childInherited",
      statusName: "todo",
      assigneeId: null,
      dueOn: null,
      sortOrder: "a01",
    },
    {
      name: "childOwnProject",
      projectId: mainId,
      parentName: "parent",
      statusName: "inProgress",
      assigneeId: admin.userId,
      dueOn: "2026-12-05",
      sortOrder: "a02",
    },
    {
      name: "childOtherProject",
      projectId: otherId,
      parentName: "parent",
      statusName: "other",
      assigneeId: admin.userId,
      dueOn: "2026-12-06",
      sortOrder: "a01",
    },
    {
      name: "childDeleted",
      projectId: null,
      parentName: "parent",
      statusName: "todo",
      assigneeId: member.userId,
      dueOn: "2026-12-06",
      sortOrder: "a03",
      deleted: true,
    },
    {
      name: "deletedDirect",
      projectId: mainId,
      statusName: "todo",
      assigneeId: admin.userId,
      dueOn: "2026-11-30",
      sortOrder: "a12",
      deleted: true,
    },
    {
      name: "deletedParent",
      projectId: mainId,
      statusName: "todo",
      assigneeId: admin.userId,
      dueOn: null,
      sortOrder: "a13",
      deleted: true,
    },
    {
      name: "orphanOfDeletedParent",
      projectId: null,
      parentName: "deletedParent",
      statusName: "todo",
      assigneeId: null,
      dueOn: "2026-11-30",
      sortOrder: "a01",
    },
    {
      name: "otherTask",
      projectId: otherId,
      statusName: "other",
      assigneeId: admin.userId,
      dueOn: "2026-11-30",
      sortOrder: "a02",
    },
    {
      name: "privateTask",
      projectId: privateId,
      assigneeId: null,
      dueOn: "2026-11-30",
      sortOrder: "a01",
    },
    {
      name: "ws2Overdue",
      projectId: ws2ProjectId,
      statusName: "ws2",
      assigneeId: null,
      dueOn: "2026-11-29",
      sortOrder: "a01",
    },
    {
      name: "ws2Today",
      projectId: ws2ProjectId,
      statusName: "ws2",
      assigneeId: null,
      dueOn: "2026-11-30",
      sortOrder: "a02",
    },
    {
      name: "ws2Next",
      projectId: ws2ProjectId,
      statusName: "ws2",
      assigneeId: null,
      dueOn: "2026-12-01",
      sortOrder: "a03",
    },
    {
      name: "ws2None",
      projectId: ws2ProjectId,
      statusName: "ws2",
      assigneeId: null,
      dueOn: null,
      sortOrder: "a04",
    },
  ];

  const seededTaskIds = new Map<string, TaskPublicId>();
  for (const def of defs) {
    seededTaskIds.set(def.name, server.ids.next("tsk"));
  }

  const tasks: Record<string, TaskRecord> = {};
  await db.uow.run(async (repos) => {
    for (const def of defs) {
      const parentTaskId = def.parentName
        ? (seededTaskIds.get(def.parentName) ?? null)
        : null;
      const task = await repos.tasks.create({
        id: seededTaskIds.get(def.name)!,
        workspaceId:
          def.projectId === ws2ProjectId ? ws2Id : ws1Id,
        projectId: def.projectId,
        parentTaskId,
        statusId: def.statusName ? statuses[def.statusName]!.id : null,
        title: def.name,
        description: "",
        assigneeId: def.assigneeId ?? null,
        createdBy: admin.userId,
        dueOn: def.dueOn,
        position: 0,
        sortOrder: def.sortOrder,
        createdAt: FIXED_NOW_ISO,
      });
      tasks[def.name] = task;
    }
    for (const def of defs) {
      if (def.completedAt) {
        const updated = await repos.tasks.update(seededTaskIds.get(def.name)!, {
          completedAt: def.completedAt,
          updatedAt: FIXED_NOW_ISO,
        });
        if (updated) {
          tasks[def.name] = updated;
        }
      }
    }
    for (const def of defs) {
      if (def.deleted) {
        await repos.tasks.softDeleteSubtree(
          [seededTaskIds.get(def.name)!],
          FIXED_NOW_ISO,
          server.ids.next("del"),
        );
        const deleted = await repos.tasks.findByIdIncludingDeleted(
          seededTaskIds.get(def.name)!,
        );
        if (deleted) {
          tasks[def.name] = deleted;
        }
      }
    }
  });

  const taskIds: Record<string, TaskPublicId> = {};
  for (const [name, id] of seededTaskIds) {
    taskIds[name] = id;
  }

  return {
    admin,
    member,
    outsider,
    ws1: { id: ws1Id, slug: `${emailPrefix}-ws1`, timezone: "Asia/Tokyo" },
    ws2: { id: ws2Id, slug: `${emailPrefix}-ws2`, timezone: "UTC" },
    main: { id: mainId, workspaceId: ws1Id, visibility: "workspace", name: "Main" },
    other: { id: otherId, workspaceId: ws1Id, visibility: "workspace", name: "Other" },
    privateProject: {
      id: privateId,
      workspaceId: ws1Id,
      visibility: "private",
      name: "Private",
    },
    ws2Project: {
      id: ws2ProjectId,
      workspaceId: ws2Id,
      visibility: "workspace",
      name: "WS2 Main",
    },
    statuses,
    tasks,
    taskIds,
    otherStatusId: statuses.other!.id,
    ws2StatusId: statuses.ws2!.id,
  };
}

function taskIdsOf(response: TaskListResponse): TaskPublicId[] {
  return response.tasks.map((task) => task.id);
}

function sortedTaskIds(ids: readonly TaskPublicId[]): TaskPublicId[] {
  return [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function expectSameIdSet(
  actual: readonly TaskPublicId[],
  expected: readonly TaskPublicId[],
): void {
  expect(sortedTaskIds(actual)).toEqual(sortedTaskIds(expected));
}

interface DomainFilterExpectation {
  filter: ResolvedTaskFilter;
  allTasks: TaskRecord[];
  statusCategoryById: Map<StatusId, StatusCategory>;
}

async function loadDomainExpectation(
  db: KyselyBackedDatabaseClient,
  scenario: Scenario,
  rawFilter: RawTaskFilterInput,
): Promise<DomainFilterExpectation> {
  const resolved = resolveTaskFilter(rawFilter, {
    now: FIXED_NOW,
    timezone: scenario.ws1.timezone,
    actorUserId: scenario.admin.userId,
  });
  if (!resolved.ok) {
    throw new Error(`Unexpected invalid filter: ${resolved.reason}`);
  }
  const { filter } = resolved;
  const statusCategories = await db.uow.run(async (repos) => {
    const rows = await repos.statuses.listByProject(scenario.main.id);
    return new Map<StatusId, StatusCategory>(
      rows.map((row) => [row.id, row.category]),
    );
  });
  const allFilter = resolveTaskFilter(
    { completion: "all", includeSubtasks: "true" },
    {
      now: FIXED_NOW,
      timezone: scenario.ws1.timezone,
      actorUserId: scenario.admin.userId,
    },
  );
  if (!allFilter.ok) {
    throw new Error("Expected all-task filter to resolve");
  }
  const allTasks = await db.uow.run((repos) =>
    repos.tasks.listFilteredByProject(scenario.main.id, allFilter.filter),
  );
  return { filter, allTasks, statusCategoryById: statusCategories };
}

function toFilterableTask(
  task: TaskRecord,
  statusCategoryById: Map<StatusId, StatusCategory>,
): TaskFilterableTask {
  return {
    statusId: task.statusId,
    assigneeId: task.assigneeId,
    dueOn: task.dueOn,
    completedAt: task.completedAt,
    parentTaskId: task.parentTaskId,
    deletedAt: task.deletedAt,
    statusCategory: task.statusId
      ? (statusCategoryById.get(task.statusId) ?? null)
      : null,
  };
}

function assertDomainSqlParity(
  response: TaskListResponse,
  expectation: DomainFilterExpectation,
): void {
  const domainIds = expectation.allTasks
    .filter((task) =>
      matchesTaskFilter(
        toFilterableTask(task, expectation.statusCategoryById),
        expectation.filter,
      ),
    )
    .map((task) => task.id);
  expect(taskIdsOf(response)).toEqual(domainIds);

  // Both SQL and the domain predicate must honor sort_order ASC, id ASC.
  const dtos = response.tasks;
  for (let i = 1; i < dtos.length; i += 1) {
    const previous = dtos[i - 1]!;
    const current = dtos[i]!;
    const order = compareSortOrder(previous.sortOrder, current.sortOrder);
    expect(order <= 0).toBe(true);
    if (order === 0) {
      expect(previous.id < current.id).toBe(true);
    }
  }
}

function expectFilterMeta(
  filter: AppliedTaskFilterDto | undefined,
  expected: Partial<AppliedTaskFilterDto>,
): void {
  expect(filter).toBeDefined();
  expect(filter).toEqual(expect.objectContaining(expected));
}

describe(`stage2 15a task filters (${targetDb})`, () => {
  it("resolves the same week URL again at Sunday midnight in each workspace", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    let instant = "2026-12-26T14:59:00Z";
    const server = await startTestServer(db, () => new Date(instant));
    const { admin, main, ws2Project } = await seedScenario(db, server, "week");
    const dates = ["2026-12-26", "2026-12-27", "2027-01-02", "2027-01-03"];
    await db.uow.run(async (repos) => {
      for (const project of [main, ws2Project]) {
        // The list returns all matches. Include hits beyond the first 100 rows.
        const dueDates = project === main
          ? [...Array<string>(100).fill("2026-12-31"), ...dates]
          : dates;
        for (const [index, dueOn] of dueDates.entries()) {
          await repos.tasks.create({
            id: server.ids.next("tsk"),
            workspaceId: project.workspaceId,
            projectId: project.id,
            parentTaskId: null,
            statusId: null,
            title: dueOn,
            description: "",
            assigneeId: null,
            createdBy: admin.userId,
            dueOn,
            position: 0,
            sortOrder: "b" + String(index).padStart(3, "0"),
            createdAt: instant,
          });
        }
      }
    });
    const list = async (project: ProjectSeed, dueBucket: string) => {
      const response = await server.getJson<TaskListResponse>(
        buildSeedPath(`/api/v1/projects/${project.id}/tasks`, { dueBucket }),
        admin,
      );
      expect(response.status).toBe(200);
      return response.data.tasks.map(task => task.dueOn);
    };
    expect(await list(main, "this_week")).toEqual(["2026-12-26"]);
    const next = await list(main, "next_week");
    expect(next).toHaveLength(102);
    expect(next.slice(-2)).toEqual(["2026-12-27", "2027-01-02"]);

    instant = "2026-12-26T15:00:00Z"; // Sunday in Tokyo, still Saturday in UTC.
    expect(await list(main, "this_week")).toEqual(next);
    expect(await list(main, "next_week")).toEqual(["2027-01-03"]);
    expect(await list(ws2Project, "this_week")).toEqual(["2026-12-26"]);
    expect(await list(ws2Project, "next_week")).toEqual(["2026-12-27", "2027-01-02"]);
    expect(await list(ws2Project, "next_week,none,next_7_days")).toEqual([
      null, "2026-12-27", "2027-01-02",
    ]);
  });

  it("resolves workspace-timezone date boundaries, honors explicit asOfDate, and partitions all five due buckets", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "boundary");
    const mainPath = `/api/v1/projects/${scenario.main.id}/tasks`;
    const ws2Path = `/api/v1/projects/${scenario.ws2Project.id}/tasks`;

    // WS1 is Asia/Tokyo: 2026-11-30T16:30Z is already 2026-12-01 locally.
    const tokyoToday = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { dueBucket: "today" }),
      scenario.admin,
    );
    expect(tokyoToday.status).toBe(200);
    expectFilterMeta(tokyoToday.data.filter, {
      asOfDate: "2026-12-01",
      timezone: "Asia/Tokyo",
      dueBucket: ["today"],
    });
    expectSameIdSet(taskIdsOf(tokyoToday.data), [scenario.taskIds.soon!]);

    // The same due date is overdue in Tokyo but today in UTC.
    const tokyoOverdue = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { dueBucket: "overdue" }),
      scenario.admin,
    );
    expect(tokyoOverdue.status).toBe(200);
    expectFilterMeta(tokyoOverdue.data.filter, {
      asOfDate: "2026-12-01",
      timezone: "Asia/Tokyo",
    });
    expect(taskIdsOf(tokyoOverdue.data)).toContain(scenario.taskIds.today);
    expect(taskIdsOf(tokyoOverdue.data)).toContain(scenario.taskIds.overdue);

    const utcToday = await server.getJson<TaskListResponse>(
      buildSeedPath(ws2Path, { dueBucket: "today" }),
      scenario.admin,
    );
    expect(utcToday.status).toBe(200);
    expectFilterMeta(utcToday.data.filter, {
      asOfDate: "2026-11-30",
      timezone: "UTC",
    });
    expectSameIdSet(taskIdsOf(utcToday.data), [scenario.taskIds.ws2Today!]);

    const utcNext = await server.getJson<TaskListResponse>(
      buildSeedPath(ws2Path, { dueBucket: "next_7_days" }),
      scenario.admin,
    );
    expect(utcNext.status).toBe(200);
    expectSameIdSet(taskIdsOf(utcNext.data), [scenario.taskIds.ws2Next!]);

    // Explicit asOfDate overrides the workspace-local derivation but keeps
    // echoing the effective workspace time zone.
    const explicitOnWs1 = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, {
        asOfDate: "2026-11-30",
        dueBucket: "today",
      }),
      scenario.admin,
    );
    expect(explicitOnWs1.status).toBe(200);
    expectFilterMeta(explicitOnWs1.data.filter, {
      asOfDate: "2026-11-30",
      timezone: "Asia/Tokyo",
    });
    expectSameIdSet(taskIdsOf(explicitOnWs1.data), [scenario.taskIds.today!]);

    const explicitOnWs2 = await server.getJson<TaskListResponse>(
      buildSeedPath(ws2Path, {
        asOfDate: "2026-12-01",
        dueBucket: "today",
      }),
      scenario.admin,
    );
    expect(explicitOnWs2.status).toBe(200);
    expectSameIdSet(taskIdsOf(explicitOnWs2.data), [scenario.taskIds.ws2Next!]);

    // Unfiltered requests keep the legacy shape (no filter metadata).
    const unfiltered = await server.getJson<TaskListResponse>(
      mainPath,
      scenario.admin,
    );
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.data.filter).toBeUndefined();

    // All five buckets are mutually exclusive and cover the unfiltered set.
    const allIds = taskIdsOf(unfiltered.data);
    const seen = new Set<TaskPublicId>();
    const union: TaskPublicId[] = [];
    for (const bucket of [
      "overdue",
      "today",
      "next_7_days",
      "later",
      "none",
    ] as const) {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, { dueBucket: bucket }),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      for (const id of taskIdsOf(res.data)) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
        union.push(id);
      }
    }
    expectSameIdSet(union, allIds);
    expect(union).toHaveLength(allIds.length);

    const noneRes = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { dueBucket: "none" }),
      scenario.admin,
    );
    expect(noneRes.data.tasks.every((task) => task.dueOn === null)).toBe(true);
    expectSameIdSet(taskIdsOf(noneRes.data), [
      scenario.taskIds.undated!,
      scenario.taskIds.doneStatusOnly!,
      scenario.taskIds.parent!,
      scenario.taskIds.grandchildInherited!,
    ]);

    // SQL and the domain predicate agree on ordering and membership for each
    // boundary-sensitive filter.
    for (const rawFilter of [
      { dueBucket: "overdue" },
      { dueBucket: "next_7_days" },
      { dueBucket: "later" },
      { dueBucket: "none" },
      { asOfDate: "2026-11-30", dueBucket: "today" },
    ] satisfies RawTaskFilterInput[]) {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      const expectation = await loadDomainExpectation(db, scenario, rawFilter);
      assertDomainSqlParity(res.data, expectation);
    }
  });

  it("filters by status, assignee, and completion with SQL/domain parity", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "fields");
    const mainPath = `/api/v1/projects/${scenario.main.id}/tasks`;
    const all = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { includeSubtasks: "true" }),
      scenario.admin,
    );
    expect(all.status).toBe(200);
    const allTasks = all.data.tasks;

    async function getFiltered(
      rawFilter: RawTaskFilterInput,
    ): Promise<TaskListResponse> {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      return res.data;
    }

    const todo = await getFiltered({ status: scenario.statuses.todo!.id });
    expect(todo.tasks.length).toBeGreaterThan(0);
    expect(
      todo.tasks.every((task) => task.statusId === scenario.statuses.todo!.id),
    ).toBe(true);

    const todoAndDoing = await getFiltered({
      status: `${scenario.statuses.todo!.id},${scenario.statuses.inProgress!.id}`,
    });
    expectSameIdSet(
      taskIdsOf(todoAndDoing),
      allTasks
        .filter(
          (task) =>
            task.statusId === scenario.statuses.todo!.id ||
            task.statusId === scenario.statuses.inProgress!.id,
        )
        .map((task) => task.id),
    );

    const noStatus = await getFiltered({ status: "none" });
    expectSameIdSet(taskIdsOf(noStatus), [scenario.taskIds.next7!]);
    expect(noStatus.tasks.every((task) => task.statusId === null)).toBe(true);

    const todoOrNone = await getFiltered({
      status: `${scenario.statuses.todo!.id},none`,
    });
    expect(taskIdsOf(todoOrNone)).toContain(scenario.taskIds.next7);
    expect(todoOrNone.tasks.every((task) => task.statusId === null || task.statusId === scenario.statuses.todo!.id)).toBe(true);

    // A status id from another project or workspace must never leak matches.
    for (const foreignStatusId of [
      scenario.otherStatusId,
      scenario.ws2StatusId,
    ]) {
      const foreign = await getFiltered({ status: foreignStatusId });
      expect(foreign.tasks).toEqual([]);
    }

    const memberTasks = await getFiltered({
      assignee: scenario.member.userId,
    });
    expect(memberTasks.tasks.length).toBeGreaterThan(0);
    expect(
      memberTasks.tasks.every(
        (task) => task.assigneeId === scenario.member.userId,
      ),
    ).toBe(true);

    const twoAssignees = await getFiltered({
      assignee: `${scenario.member.userId},${scenario.admin.userId}`,
    });
    expectSameIdSet(
      taskIdsOf(twoAssignees),
      allTasks
        .filter(
          (task) =>
            task.assigneeId === scenario.member.userId ||
            task.assigneeId === scenario.admin.userId,
        )
        .map((task) => task.id),
    );

    const unassigned = await getFiltered({ assignee: "unassigned" });
    expect(unassigned.tasks.length).toBeGreaterThan(0);
    expect(unassigned.tasks.every((task) => task.assigneeId === null)).toBe(
      true,
    );

    const memberMe = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { assignee: "me" }),
      scenario.member,
    );
    expect(memberMe.status).toBe(200);
    expectFilterMeta(memberMe.data.filter, {
      assignee: [scenario.member.userId],
    });
    expectSameIdSet(taskIdsOf(memberMe.data), taskIdsOf(memberTasks));

    const completed = await getFiltered({ completion: "completed" });
    const completedIds = taskIdsOf(completed);
    // Done is an ordinary workflow category, independent of the completion filter.
    expect(completedIds).toContain(scenario.taskIds.completedAtOnly);
    expect(completedIds).not.toContain(scenario.taskIds.doneStatusOnly);
    expect(completedIds).toContain(scenario.taskIds.doneWithCompletedAt);
    expect(completedIds).not.toContain(scenario.taskIds.later);
    expect(completedIds).not.toContain(scenario.taskIds.incomplete);
    expect(completed.tasks.every(task => task.completedAt !== null)).toBe(true);

    const incomplete = await getFiltered({ completion: "incomplete" });
    const incompleteIds = taskIdsOf(incomplete);
    expect(incompleteIds).not.toContain(scenario.taskIds.completedAtOnly);
    expect(incompleteIds).toContain(scenario.taskIds.doneStatusOnly);
    expect(incompleteIds).toContain(scenario.taskIds.later);
    expect(incompleteIds).toContain(scenario.taskIds.incomplete);
    expectSameIdSet([...completedIds, ...incompleteIds], taskIdsOf(all.data));

    const allCompletion = await getFiltered({ completion: "all" });
    expectSameIdSet(taskIdsOf(allCompletion), taskIdsOf(all.data));

    for (const rawFilter of [
      { status: scenario.statuses.todo!.id },
      { status: "none" },
      { status: `${scenario.statuses.todo!.id},${scenario.statuses.done!.id}` },
      { assignee: "unassigned" },
      { assignee: `${scenario.member.userId},${scenario.admin.userId}` },
      { assignee: "me" },
      { completion: "completed" },
      { completion: "incomplete" },
      {
        completion: "incomplete",
        status: "none",
        assignee: "unassigned",
        dueBucket: ["today", "overdue"],
        includeSubtasks: "false",
      },
    ] satisfies RawTaskFilterInput[]) {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      const expectation = await loadDomainExpectation(db, scenario, rawFilter);
      assertDomainSqlParity(res.data, expectation);
    }
  });

  it("scopes subtasks, excludes cross-project children, and never returns deleted rows", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "scope");
    const mainPath = `/api/v1/projects/${scenario.main.id}/tasks`;
    const otherPath = `/api/v1/projects/${scenario.other.id}/tasks`;

    const topOnly = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { includeSubtasks: "false" }),
      scenario.admin,
    );
    expect(topOnly.status).toBe(200);
    expectFilterMeta(topOnly.data.filter, { includeSubtasks: false });
    const topIds = taskIdsOf(topOnly.data);
    expect(topIds).toContain(scenario.taskIds.parent);
    expect(topIds).not.toContain(scenario.taskIds.childInherited);
    expect(topIds).not.toContain(scenario.taskIds.grandchildInherited);
    expect(topIds).not.toContain(scenario.taskIds.childOwnProject);
    expect(topIds).not.toContain(scenario.taskIds.childOtherProject);

    const withSubtasks = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, { includeSubtasks: "true" }),
      scenario.admin,
    );
    expect(withSubtasks.status).toBe(200);
    expectFilterMeta(withSubtasks.data.filter, { includeSubtasks: true });
    const subtreeIds = taskIdsOf(withSubtasks.data);
    expect(subtreeIds).toContain(scenario.taskIds.parent);
    expect(subtreeIds).toContain(scenario.taskIds.childInherited);
    expect(subtreeIds).toContain(scenario.taskIds.grandchildInherited);
    expect(subtreeIds).toContain(scenario.taskIds.childOwnProject);
    expect(subtreeIds).not.toContain(scenario.taskIds.childOtherProject);

    // A child explicitly owned by another project is visible only from that project.
    const otherList = await server.getJson<TaskListResponse>(
      buildSeedPath(otherPath, { includeSubtasks: "true" }),
      scenario.admin,
    );
    expect(otherList.status).toBe(200);
    expect(taskIdsOf(otherList.data)).toContain(
      scenario.taskIds.childOtherProject,
    );

    // Deleted parents, deleted children, and orphans under deleted parents are absent.
    for (const deletedName of [
      "deletedDirect",
      "deletedParent",
      "childDeleted",
    ] as const) {
      expect(subtreeIds).not.toContain(scenario.taskIds[deletedName]);
      expect(topIds).not.toContain(scenario.taskIds[deletedName]);
    }
    expect(subtreeIds).not.toContain(scenario.taskIds.orphanOfDeletedParent);
    expect(topIds).not.toContain(scenario.taskIds.orphanOfDeletedParent);

    const deletedIds = new Set<TaskPublicId>([
      scenario.taskIds.deletedDirect!,
      scenario.taskIds.deletedParent!,
      scenario.taskIds.childDeleted!,
      scenario.taskIds.orphanOfDeletedParent!,
    ]);
    const filterCombinations: RawTaskFilterInput[] = [
      {},
      { completion: "completed" },
      { completion: "incomplete" },
      { dueBucket: "overdue" },
      { dueBucket: "today" },
      { dueBucket: "next_7_days" },
      { dueBucket: "later" },
      { dueBucket: "none" },
      { status: "none" },
      { assignee: "unassigned" },
      { includeSubtasks: "false" },
    ];
    for (const rawFilter of filterCombinations) {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      for (const id of taskIdsOf(res.data)) {
        expect(deletedIds.has(id)).toBe(false);
      }
    }

    for (const rawFilter of [
      { includeSubtasks: "false" },
      { includeSubtasks: "true" },
      { includeSubtasks: "true", dueBucket: "none" },
      { includeSubtasks: "false", completion: "completed" },
    ] satisfies RawTaskFilterInput[]) {
      const res = await server.getJson<TaskListResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(200);
      const expectation = await loadDomainExpectation(db, scenario, rawFilter);
      assertDomainSqlParity(res.data, expectation);
    }
  });

  it("negotiates gzip only for large authorized task lists and preserves filter metadata", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "encoding");
    const get = (encoding: string, project = scenario.main, user = scenario.admin) =>
      fetch(`${server.baseURL}/api/v1/projects/${project.id}/tasks?includeSubtasks=true`, {
        headers: { cookie: user.jar.toHeader(), "Accept-Encoding": encoding },
      });

    const identity = await get("identity");
    const plain = await identity.text();
    expect(identity.headers.get("content-encoding")).toBeNull();
    expect(identity.headers.get("vary")).toContain("Accept-Encoding");
    expect(JSON.parse(plain).filter.includeSubtasks).toBe(true);
    for (const [accept, expected] of [
      ["br, gzip", "gzip"],
      ["gzip;q=0, *;q=1", null],
      ["br", null],
      ["GZip;q=0.5", "gzip"],
    ] as const) {
      const response = await get(accept);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("vary")).toContain("Accept-Encoding");
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("content-encoding")).toBe(expected);
      // fetch decodes the wire representation before exposing the text.
      expect(await response.text()).toBe(plain);
    }

    const small = await get("gzip", scenario.other);
    expect(small.status).toBe(200);
    expect(small.headers.get("content-encoding")).toBeNull();
    expect((await small.json() as TaskListResponse).tasks.length).toBeGreaterThan(0);
    const denied = await get("gzip", scenario.main, scenario.outsider);
    expect(denied.status).toBe(404);
    expect(denied.headers.get("content-encoding")).toBeNull();
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect((await denied.json() as ApiErrorResponse).error.code).toBe("NOT_FOUND");
  });

  it("returns a uniform 404 for unreadable projects before validating filters", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "security");
    const privatePath = `/api/v1/projects/${scenario.privateProject.id}/tasks`;
    const mainPath = `/api/v1/projects/${scenario.main.id}/tasks`;

    const denied: Array<{ status: number; data: ApiErrorResponse }> = [];
    for (const rawFilter of [
      {},
      { status: "bogus" },
      { dueBucket: "tomorrow" },
      { asOfDate: "2026-02-29" },
      { completion: "nope" },
      { includeSubtasks: "maybe" },
      { status: scenario.statuses.todo!.id },
      { assignee: scenario.member.userId },
    ] satisfies RawTaskFilterInput[]) {
      const verifyPrivate = await guardRejectedWrite(db, taskTargets, {
        workspace_id: scenario.privateProject.workspaceId, event_type: "project.tasks.read.denied", channel: "web",
        actor_user_id: scenario.member.userId, target_id: scenario.privateProject.id, reason_code: "FORBIDDEN",
      });
      const res = await server.getJson<ApiErrorResponse>(
        buildSeedPath(privatePath, rawFilter),
        scenario.member,
      );
      expect(res.status).toBe(404);
      expect(res.data.error.code).toBe("NOT_FOUND");
      await verifyPrivate();
      denied.push(res);
    }
    const firstDenied = denied[0]!.data;
    for (const entry of denied) {
      expect(entry.data).toEqual(firstDenied);
    }

    // Cross-workspace users get the same 404 for valid and invalid filters.
    const crossWorkspaceValid = await server.getJson<ApiErrorResponse>(
      buildSeedPath(mainPath, { status: scenario.statuses.todo!.id }),
      scenario.outsider,
    );
    const crossWorkspaceInvalid = await server.getJson<ApiErrorResponse>(
      buildSeedPath(mainPath, { status: "bogus" }),
      scenario.outsider,
    );
    expect(crossWorkspaceValid.status).toBe(404);
    expect(crossWorkspaceInvalid.status).toBe(404);
    expect(crossWorkspaceInvalid.data).toEqual(crossWorkspaceValid.data);

    // Non-existent project with an invalid filter is still a 404.
    const missing = await server.getJson<ApiErrorResponse>(
      buildSeedPath(`/api/v1/projects/${server.ids.next("prj")}/tasks`, {
        status: "bogus",
      }),
      scenario.outsider,
    );
    expect(missing.status).toBe(404);
    expect(missing.data.error.code).toBe("NOT_FOUND");

    // The denial was audited through the existing outbox contract.
    const deniedEvents = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "project_id"])
      .where("project_id", "=", scenario.privateProject.id)
      .where("event_type", "=", "project.tasks.read.denied")
      .execute();
    expect(deniedEvents.length).toBeGreaterThan(0);

    // Authorized callers receive validation errors only after authorization.
    for (const rawFilter of [
      { status: "bogus" },
      { dueBucket: "tomorrow" },
      { asOfDate: "2026-02-29" },
      { asOfDate: "2026-04-31" },
      { completion: "nope" },
      { includeSubtasks: "maybe" },
      { asOfDate: ["2026-11-30", "2026-12-01"] },
      { completion: ["all", "completed"] },
      { includeSubtasks: ["true", "false"] },
    ] satisfies RawTaskFilterInput[]) {
      const res = await server.getJson<ApiErrorResponse>(
        buildSeedPath(mainPath, rawFilter),
        scenario.admin,
      );
      expect(res.status).toBe(400);
      expect(res.data.error.code).toBe("VALIDATION_ERROR");
    }

    // Repeated but agreeing scalar values are accepted.
    const repeated = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, {
        asOfDate: ["2026-11-30", "2026-11-30"],
        completion: ["all", "all"],
        includeSubtasks: ["true", "true"],
      }),
      scenario.admin,
    );
    expect(repeated.status).toBe(200);
    expectFilterMeta(repeated.data.filter, {
      asOfDate: "2026-11-30",
      completion: "all",
      includeSubtasks: true,
    });

    // Default and fully-explicit filters return the same task set, proving
    // unfiltered requests stay backward compatible.
    const unfiltered = await server.getJson<TaskListResponse>(
      mainPath,
      scenario.admin,
    );
    const explicitAll = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, {
        completion: "all",
        includeSubtasks: "true",
      }),
      scenario.admin,
    );
    expect(unfiltered.status).toBe(200);
    expect(explicitAll.status).toBe(200);
    expect(unfiltered.data.filter).toBeUndefined();
    expect(explicitAll.data.filter).toEqual({
      asOfDate: "2026-12-01",
      timezone: "Asia/Tokyo",
      status: [],
      assignee: [],
      dueBucket: [],
      completion: "all",
      includeSubtasks: true,
    });
    expect(taskIdsOf(explicitAll.data)).toEqual(taskIdsOf(unfiltered.data));

    // An authenticated-but-forbidden filter still never reveals counts.
    const forbiddenDenied = await server.getJson<ApiErrorResponse>(
      buildSeedPath(privatePath, { dueBucket: "today", status: "none" }),
      scenario.member,
    );
    expect(forbiddenDenied.status).toBe(404);
    expect(forbiddenDenied.data.error.messageKey).toBe("error.notFound");
  });

  it("echoes normalized applied-filter metadata for every dimension", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "meta");
    const mainPath = `/api/v1/projects/${scenario.main.id}/tasks`;

    const res = await server.getJson<TaskListResponse>(
      buildSeedPath(mainPath, {
        status: `${scenario.statuses.todo!.id},none,${scenario.statuses.todo!.id}`,
        assignee: `me,unassigned`,
        dueBucket: "later,next_7_days",
        completion: "incomplete",
        includeSubtasks: "false",
      }),
      scenario.admin,
    );
    expect(res.status).toBe(200);
    expect(res.data.filter).toEqual({
      asOfDate: "2026-12-01",
      timezone: "Asia/Tokyo",
      status: [scenario.statuses.todo!.id, "none"],
      assignee: [scenario.admin.userId, "unassigned"],
      dueBucket: ["next_7_days", "later"],
      completion: "incomplete",
      includeSubtasks: false,
    });

    const expectation = await loadDomainExpectation(db, scenario, {
      status: `${scenario.statuses.todo!.id},none`,
      assignee: `me,unassigned`,
      dueBucket: "later,next_7_days",
      completion: "incomplete",
      includeSubtasks: "false",
    });
    assertDomainSqlParity(res.data, expectation);
  });

  it("rejects non-ISO completedAt values and impossible calendar due dates", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db);
    const scenario = await seedScenario(db, server, "validation");
    const target = scenario.tasks.incomplete!;
    const taskId = target.id;
    const taskPath = `/api/v1/tasks/${taskId}`;

    const patch = async (body: Record<string, unknown>) =>
      fetch(`${server.baseURL}${taskPath}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: server.baseURL,
          cookie: scenario.admin.jar.toHeader(),
        },
        body: JSON.stringify(body),
      });

    for (const invalid of [
      "not-a-date",
      "2026-02-30T12:00:00Z",
      "2026-11-30T12:00:00",
      "2026-11-30T24:00:00Z",
      "2026-11-30T12:00:00+24:00",
    ]) {
      const res = await patch({
        completedAt: invalid,
        expectedVersion: target.version,
      });
      expect(res.status, invalid).toBe(400);
      const body = (await res.json()) as ApiErrorResponse;
      expect(body.error.code).toBe("VALIDATION_ERROR");
    }

    const validCompleted = await patch({
      completedAt: "2026-02-28T12:00:00+09:00",
      expectedVersion: target.version,
    });
    expect(validCompleted.status).toBe(200);
    const completedBody = (await validCompleted.json()) as {
      task: { completedAt: string; version: number };
    };
    expect(completedBody.task.completedAt).toBe("2026-02-28T12:00:00+09:00");
    const versionAfterCompleted = completedBody.task.version;

    const invalidDue = await patch({
      dueOn: "2026-02-30",
      expectedVersion: versionAfterCompleted,
    });
    expect(invalidDue.status).toBe(400);

    const validDue = await patch({
      dueOn: "2028-02-29",
      expectedVersion: versionAfterCompleted,
    });
    expect(validDue.status).toBe(200);
    const dueBody = (await validDue.json()) as {
      task: { dueOn: string };
    };
    expect(dueBody.task.dueOn).toBe("2028-02-29");

    const createInvalid = await fetch(
      `${server.baseURL}/api/v1/projects/${scenario.main.id}/tasks`,
      fixtureWrite(`${server.baseURL}/api/v1/projects/${scenario.main.id}/tasks`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.baseURL,
          cookie: scenario.admin.jar.toHeader(),
        },
        body: JSON.stringify({ title: "Invalid due", dueOn: "2026-04-31" }),
      }),
    );
    expect(createInvalid.status).toBe(400);
  });
});
