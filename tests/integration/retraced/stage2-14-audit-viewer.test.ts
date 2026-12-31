import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
  type OutboxEventRecord,
} from "@prood/application";
import type {
  AuditEventDto,
  AuditEventsSearchResponse,
  AuditExportJsonPayload,
  AuditViewerScopeResponse,
  DbDriverKind,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createRetracedAuditLogPort,
  createRetracedClient,
} from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker, type ProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const RETRACED_URL =
  process.env.PROOD_RETRACED_URL ?? "http://127.0.0.1:13000/auditlog";
const RETRACED_PROJECT_ID =
  process.env.PROOD_RETRACED_PROJECT_ID ?? "prood";
const RETRACED_API_TOKEN =
  process.env.PROOD_RETRACED_API_TOKEN ?? "prood-retraced-token";

const WAIT_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 200;

const retraced = createRetracedClient({
  baseUrl: RETRACED_URL,
  projectId: RETRACED_PROJECT_ID,
  apiToken: RETRACED_API_TOKEN,
});

interface IsolatedDb {
  openClient(): KyselyBackedDatabaseClient;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-14-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    const ctx: IsolatedDb = {
      openClient() {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: 15_000,
          maxRetryAttempts: 12,
          retryBaseDelayMs: 25,
        });
        opened.push(client);
        return client;
      },
      async cleanup() {
        for (const client of opened.splice(0)) {
          await client.close();
        }
        rmSync(dir, { recursive: true, force: true });
      },
    };
    cleanups.push(() => ctx.cleanup());
    return ctx;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_14_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedDb = {
    openClient() {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        maxPoolSize: 10,
        readMaxPoolSize: 8,
        maxRetryAttempts: 10,
        retryBaseDelayMs: 25,
        lockTimeoutMs: 15_000,
        statementTimeoutMs: 30_000,
      });
      opened.push(client);
      return client;
    },
    async cleanup() {
      for (const client of opened.splice(0)) {
        await client.close();
      }
      await dropPostgresSchema(connectionString, schema);
    },
  };
  cleanups.push(() => ctx.cleanup());
  return ctx;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function pollUntil<T>(
  read: () => Promise<T | null>,
  label: string,
  timeoutMs = WAIT_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const result = await read();
      if (result !== null) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(
    `Timed out waiting for ${label}${
      lastError === undefined ? "" : `: ${errorMessage(lastError)}`
    }`,
  );
}

async function waitForEvents(externalIds: readonly string[]): Promise<void> {
  const ids = [...new Set(externalIds)];
  await pollUntil(async () => {
    const results = await Promise.all(
      ids.map(async (id) => {
        const result = await retraced.searchPublisherEvents({
          query: `external_id:${id}`,
          first: 50,
        });
        return result.edges.length > 0;
      }),
    );
    return results.every(Boolean) ? true : null;
  }, `Retraced events ${ids.join(", ")}`);
}

function randomSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function actorFor(
  userId: UserId,
  channel: AuditActorContext["channel"] = "web",
): AuditActorContext {
  return { userId, actorType: "user", channel };
}

async function createUser(
  db: KyselyBackedDatabaseClient,
  ids: ReturnType<typeof createSystemIdGenerator>,
  email: string,
  displayName: string,
): Promise<UserId> {
  const userId = ids.next("usr") as UserId;
  await db.uow.run((repos) =>
    repos.users.create({
      id: userId,
      email: email.toLowerCase(),
      displayName,
      createdAt: new Date().toISOString(),
    }),
  );
  return userId;
}

async function createWorkspace(
  db: KyselyBackedDatabaseClient,
  ids: ReturnType<typeof createSystemIdGenerator>,
  slug: string,
  members: ReadonlyArray<{
    userId: UserId;
    role: "admin" | "member" | "viewer";
  }>,
): Promise<WorkspaceId> {
  const workspaceId = ids.next("wks") as WorkspaceId;
  const createdAt = new Date().toISOString();
  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug,
      name: slug,
      createdAt,
    });
    for (const member of members) {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: member.userId,
        role: member.role,
        createdAt,
      });
    }
  });
  return workspaceId;
}

async function loadOutbox(
  db: KyselyBackedDatabaseClient,
): Promise<OutboxEventRecord[]> {
  return db.uow.run((repos) => repos.outbox.listAll());
}

function createRetracedWorker(
  db: KyselyBackedDatabaseClient,
  workerId: string,
): ProodWorker {
  return createProodWorker({
    uow: db.uow,
    workerId,
    clock: { now: () => new Date() },
    outboxDispatcher: retraced.createOutboxDispatcher(),
    outboxBatchSize: 100,
    leaseMs: 30_000,
    retryBaseDelayMs: 0,
    maxOutboxAttempts: 4,
    onError: () => {},
  });
}

async function drainOutbox(
  db: KyselyBackedDatabaseClient,
  worker: ProodWorker,
): Promise<OutboxEventRecord[]> {
  for (let batch = 0; batch < 50; batch += 1) {
    const claimed = await worker.runOutboxBatchOnce();
    if (claimed === 0) break;
  }
  return loadOutbox(db);
}

interface TestUser {
  id: UserId;
  email: string;
  displayName: string;
}

interface TestAuth {
  port: AuthPort;
  tokenFor(user: TestUser): string;
}

function createTestAuth(): TestAuth {
  const sessions = new Map<string, AuthSessionInfo>();
  return {
    port: {
      handler: async () => new Response("not found", { status: 404 }),
      getSession: async (headers) => {
        const raw = headers.get("authorization");
        if (!raw?.startsWith("Bearer ")) return null;
        return sessions.get(raw.slice("Bearer ".length).trim()) ?? null;
      },
    },
    tokenFor(user) {
      const token = `test_${user.id}`;
      sessions.set(token, {
        sessionId: `ses_${user.id}`,
        authProvider: "test",
        authSubject: `subject_${user.id}`,
        email: user.email,
        emailVerified: true,
        name: user.displayName,
        expiresAt: "2030-01-01T00:00:00.000Z",
      });
      return token;
    },
  };
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function jsonRequest(
  token: string,
  body: Record<string, unknown>,
  method = "POST",
): RequestInit {
  return {
    method,
    headers: {
      ...bearer(token),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  };
}

function expectAttachmentHeaders(response: Response): void {
  expect(response.headers.get("content-disposition")).toMatch(
    /^attachment; filename="prood-audit-.*\.(json|csv)"$/,
  );
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
}

function sortedIds(values: Iterable<string | null>): string[] {
  return [...values]
    .filter((value): value is string => typeof value === "string" && value !== "")
    .sort();
}

function eventIds(events: readonly AuditEventDto[]): string[] {
  return sortedIds(events.map((event) => event.eventId));
}

function rowIds(rows: readonly OutboxEventRecord[]): string[] {
  return sortedIds(rows.map((row) => row.eventId));
}

interface Scenario {
  app: ReturnType<typeof createApp>;
  workspaceId: WorkspaceId;
  workspaceId2: WorkspaceId;
  publicProjectId: ProjectId;
  privateProjectId: ProjectId;
  ws2ProjectId: ProjectId;
  adminToken: string;
  projectAdminToken: string;
  viewerToken: string;
  memberToken: string;
  ws2AdminToken: string;
  disabledAdminToken: string;
  publicTaskId: TaskPublicId;
  privateTaskId: TaskPublicId;
  automationRule: string;
  automationRun: string;
  deliveredRows: OutboxEventRecord[];
  ws1Rows: OutboxEventRecord[];
  publicRows: OutboxEventRecord[];
  privateRows: OutboxEventRecord[];
  ws2Rows: OutboxEventRecord[];
  authRows: OutboxEventRecord[];
  mcpRows: OutboxEventRecord[];
  automationRows: OutboxEventRecord[];
  deniedRows: OutboxEventRecord[];
  taskStartedRows: OutboxEventRecord[];
}

async function seedScenario(
  db: KyselyBackedDatabaseClient,
  app: ReturnType<typeof createApp>,
  auth: TestAuth,
): Promise<Scenario> {
  const ids = createSystemIdGenerator();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock: { now: () => new Date() },
  });
  const suffix = randomSuffix();

  const admin: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-admin-${suffix}@example.com`,
      "14 Workspace Admin",
    ),
    email: `14-admin-${suffix}@example.com`,
    displayName: "14 Workspace Admin",
  };
  const projectAdmin: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-padmin-${suffix}@example.com`,
      "14 Project Admin",
    ),
    email: `14-padmin-${suffix}@example.com`,
    displayName: "14 Project Admin",
  };
  const viewer: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-viewer-${suffix}@example.com`,
      "14 Viewer",
    ),
    email: `14-viewer-${suffix}@example.com`,
    displayName: "14 Viewer",
  };
  const member: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-member-${suffix}@example.com`,
      "14 Member",
    ),
    email: `14-member-${suffix}@example.com`,
    displayName: "14 Member",
  };
  const invitee: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-invitee-${suffix}@example.com`,
      "14 Invitee",
    ),
    email: `14-invitee-${suffix}@example.com`,
    displayName: "14 Invitee",
  };
  const ws2Admin: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-ws2-admin-${suffix}@example.com`,
      "14 Workspace Two Admin",
    ),
    email: `14-ws2-admin-${suffix}@example.com`,
    displayName: "14 Workspace Two Admin",
  };
  const disabledAdmin: TestUser = {
    id: await createUser(
      db,
      ids,
      `14-disabled-${suffix}@example.com`,
      "14 Disabled Admin",
    ),
    email: `14-disabled-${suffix}@example.com`,
    displayName: "14 Disabled Admin",
  };

  const workspaceId = await createWorkspace(db, ids, `14-ws1-${suffix}`, [
    { userId: admin.id, role: "admin" },
    { userId: projectAdmin.id, role: "member" },
    { userId: viewer.id, role: "viewer" },
    { userId: member.id, role: "member" },
    { userId: disabledAdmin.id, role: "admin" },
  ]);
  const workspaceId2 = await createWorkspace(db, ids, `14-ws2-${suffix}`, [
    { userId: ws2Admin.id, role: "admin" },
  ]);

  const adminActor = actorFor(admin.id);
  const ws2AdminActor = actorFor(ws2Admin.id);
  const mcpActor = actorFor(admin.id, "mcp");

  const publicProject = await work.createProject(adminActor, workspaceId, {
    name: `14 Public ${suffix}`,
    kind: "general",
    visibility: "workspace",
    description: "public project",
  });
  if (!publicProject.ok) {
    throw new Error(`public createProject failed: ${publicProject.code}`);
  }
  const publicProjectId = publicProject.data.project.id as ProjectId;

  const privateProject = await work.createProject(adminActor, workspaceId, {
    name: `14 Private ${suffix}`,
    kind: "general",
    visibility: "private",
    description: "private project",
  });
  if (!privateProject.ok) {
    throw new Error(`private createProject failed: ${privateProject.code}`);
  }
  const privateProjectId = privateProject.data.project.id as ProjectId;

  const ws2Project = await work.createProject(ws2AdminActor, workspaceId2, {
    name: `14 Workspace 2 ${suffix}`,
    kind: "general",
    visibility: "workspace",
    description: "",
  });
  if (!ws2Project.ok) {
    throw new Error(`ws2 createProject failed: ${ws2Project.code}`);
  }
  const ws2ProjectId = ws2Project.data.project.id as ProjectId;

  await db.uow.run((repos) =>
    repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: publicProjectId,
      userId: projectAdmin.id,
      role: "admin",
      createdAt: new Date().toISOString(),
    }),
  );

  const ws2Task = await work.createTask(ws2AdminActor, ws2ProjectId, {
    title: `14 Workspace 2 task ${suffix}`,
  });
  if (!ws2Task.ok) {
    throw new Error(`ws2 createTask failed: ${ws2Task.code}`);
  }

  const adminToken = auth.tokenFor(admin);
  const projectAdminToken = auth.tokenFor(projectAdmin);
  const viewerToken = auth.tokenFor(viewer);
  const memberToken = auth.tokenFor(member);
  const ws2AdminToken = auth.tokenFor(ws2Admin);
  const disabledAdminToken = auth.tokenFor(disabledAdmin);

  const publicTaskRes = await app.request(
    `/api/v1/projects/${publicProjectId}/tasks`,
    jsonRequest(adminToken, { idempotencyKey: crypto.randomUUID(), title: `14 Public task ${suffix}` }),
  );
  expect(publicTaskRes.status).toBe(201);
  const publicTaskBody = (await publicTaskRes.json()) as {
    task: { id: TaskPublicId };
  };
  const publicTaskId = publicTaskBody.task.id;

  const privateTaskRes = await app.request(
    `/api/v1/projects/${privateProjectId}/tasks`,
    jsonRequest(adminToken, { idempotencyKey: crypto.randomUUID(), title: `14 Private task ${suffix}` }),
  );
  expect(privateTaskRes.status).toBe(201);
  const privateTaskBody = (await privateTaskRes.json()) as {
    task: { id: TaskPublicId };
  };
  const privateTaskId = privateTaskBody.task.id;

  const mcpTaskRes = await app.request(
    `/api/v1/projects/${publicProjectId}/tasks`,
    jsonRequest(adminToken, { idempotencyKey: crypto.randomUUID(), title: `14 MCP task ${suffix}` }),
  );
  expect(mcpTaskRes.status).toBe(201);
  const mcpTaskBody = (await mcpTaskRes.json()) as {
    task: { id: TaskPublicId };
  };

  const readSettingsVersion = async () => {
    const res = await app.request(`/api/v1/workspaces/${workspaceId}/settings`, { headers: bearer(adminToken) });
    expect(res.status).toBe(200);
    return (await res.json() as { settings: { updatedAt: string } }).settings.updatedAt;
  };
  const settingsRes = await app.request(
    `/api/v1/workspaces/${workspaceId}/settings`,
    jsonRequest(adminToken, { expectedUpdatedAt: await readSettingsVersion(), devProjectsEnabled: false }, "PATCH"),
  );
  expect(settingsRes.status).toBe(200);

  const memberRes = await app.request(
    `/api/v1/workspaces/${workspaceId}/members`,
    jsonRequest(adminToken, { userId: invitee.id, role: "member" }),
  );
  expect(memberRes.status).toBe(201);

  const viewerDenied = await app.request(
    `/api/v1/workspaces/${workspaceId}/settings`,
    jsonRequest(viewerToken, { expectedUpdatedAt: await readSettingsVersion(), devProjectsEnabled: true }, "PATCH"),
  );
  expect(viewerDenied.status).toBe(403);

  const privateReadDenied = await app.request(
    `/api/v1/tasks/${privateTaskId}`,
    { headers: bearer(viewerToken) },
  );
  expect(privateReadDenied.status).toBe(404);

  const started = await work.startTask(mcpActor, mcpTaskBody.task.id, {});
  if (!started.ok) {
    throw new Error(`MCP startTask failed: ${started.code}`);
  }

  const automationRule = `rule-${suffix}`;
  const automationRun = `run-${suffix}`;
  const published = await work.manageAutomation(
    adminActor,
    publicProjectId,
    automationRule,
    {
      op: "publish",
      revision: 0,
      delegate: admin.id,
      definition: {
        when: "manual",
        apply: true,
        action: { field: "assigneeId", value: admin.id },
      },
    },
  );
  if (!published.ok) {
    throw new Error(`manageAutomation failed: ${published.code}`);
  }
  const automationTask = await work.createTask(adminActor, publicProjectId, {
    title: `14 Automation task ${suffix}`,
  });
  if (!automationTask.ok) {
    throw new Error(`automation createTask failed: ${automationTask.code}`);
  }
  const manual = await work.manualAutomation(
    adminActor,
    publicProjectId,
    automationRule,
    automationTask.data.task.id,
  );
  if (!manual.ok) {
    throw new Error(`manualAutomation failed: ${manual.code}`);
  }
  const prepared = await work.prepareAutomation(
    workspaceId,
    manual.data.event,
    automationRule,
    automationRun,
    publicProjectId,
    1,
  );
  expect(prepared.status).toBe("prepared");
  const executed = await work.executeAutomation(
    workspaceId,
    manual.data.event,
    automationRule,
    automationRun,
    publicProjectId,
    1,
  );
  expect(executed.status).toBe("applied");

  await work.recordEntryAuthFailure({
    channel: "mcp",
    path: "/mcp",
    reasonCode: "INVALID_TOKEN",
    detail: "token=super-secret-token",
  });

  const disabledAt = new Date().toISOString();
  await db.uow.run((repos) =>
    repos.users.setDisabled(disabledAdmin.id, disabledAt, disabledAt),
  );

  const worker = createRetracedWorker(db, `wrk_14_${suffix}`);
  const deliveredRows = await drainOutbox(db, worker);
  expect(
    deliveredRows.every((row) => row.deliveryStatus === "delivered"),
  ).toBe(true);
  await waitForEvents(deliveredRows.map((row) => row.eventId));

  const ws1Rows = deliveredRows.filter(
    (row) => row.workspaceId === workspaceId,
  );
  const publicRows = ws1Rows.filter(
    (row) => row.projectId === publicProjectId,
  );
  const privateRows = ws1Rows.filter(
    (row) => row.projectId === privateProjectId,
  );
  const ws2Rows = deliveredRows.filter(
    (row) => row.workspaceId === workspaceId2,
  );
  const authRows = deliveredRows.filter((row) => row.workspaceId === null);
  const mcpRows = ws1Rows.filter((row) => row.channel === "mcp");
  const automationRows = ws1Rows.filter(
    (row) => row.channel === "automation",
  );
  const deniedRows = ws1Rows.filter((row) => row.outcome === "denied");
  const taskStartedRows = ws1Rows.filter(
    (row) => row.eventType === "task.started",
  );

  expect(ws2Rows.length).toBeGreaterThanOrEqual(2);
  expect(authRows).toHaveLength(1);
  expect(authRows[0]?.eventType).toBe("auth.failed");
  expect(publicRows.length).toBeGreaterThan(0);
  expect(privateRows.length).toBeGreaterThan(0);
  expect(mcpRows.some((row) => row.eventType === "task.started")).toBe(true);
  expect(automationRows.length).toBeGreaterThan(0);
  expect(deniedRows.length).toBeGreaterThan(0);
  expect(taskStartedRows).toHaveLength(1);
  expect(
    new Set(
      ws1Rows
        .filter((row) => row.eventType === "workspace.settings.update.denied")
        .map((row) => row.channel),
    ),
  ).toEqual(new Set(["web"]));

  return {
    app,
    workspaceId,
    workspaceId2,
    publicProjectId,
    privateProjectId,
    ws2ProjectId,
    adminToken,
    projectAdminToken,
    viewerToken,
    memberToken,
    ws2AdminToken,
    disabledAdminToken,
    publicTaskId,
    privateTaskId,
    automationRule,
    automationRun,
    deliveredRows,
    ws1Rows,
    publicRows,
    privateRows,
    ws2Rows,
    authRows,
    mcpRows,
    automationRows,
    deniedRows,
    taskStartedRows,
  };
}

describe(`Stage 2 PR 14 real Retraced audit viewer (${targetDb})`, () => {
  it(
    "enforces workspace/project scopes, hides other tenants and sys:entry, exports consistently, and pages through real Retraced data",
    async () => {
      const isolated = await createIsolatedDb();
      const db = isolated.openClient();
      await db.migrate();

      const auth = createTestAuth();
      const app = createApp({
        clock: { now: () => new Date() },
        dbHealth: { driver: targetDb, ping: async () => ({ ok: true }) },
        auth: auth.port,
        uow: db.uow,
        idGenerator: createSystemIdGenerator(),
        auditLog: createRetracedAuditLogPort(retraced),
      });
      const scenario = await seedScenario(db, app, auth);
      const workspaceBase = `/api/v1/workspaces/${scenario.workspaceId}/audit`;

      async function getJson<T>(
        path: string,
        token: string,
      ): Promise<{ response: Response; body: T }> {
        const response = await app.request(path, {
          headers: bearer(token),
        });
        const body = (await response.json()) as T;
        return { response, body };
      }

      async function filteredIds(
        params: Record<string, string>,
      ): Promise<string[]> {
        const query = new URLSearchParams({ ...params, limit: "200" });
        const { response, body } = await getJson<AuditEventsSearchResponse>(
          `${workspaceBase}/events?${query.toString()}`,
          scenario.adminToken,
        );
        expect(response.status).toBe(200);
        return eventIds(body.events);
      }

      // Workspace administrator: scope and all ws1 events.
      const scopeResult = await getJson<AuditViewerScopeResponse>(
        `${workspaceBase}/scope`,
        scenario.adminToken,
      );
      expect(scopeResult.response.status).toBe(200);
      expect(scopeResult.body.role).toBe("workspace_admin");
      expect(scopeResult.body.canViewWorkspaceEvents).toBe(true);
      expect(scopeResult.body.retracedConfigured).toBe(true);
      expect(scopeResult.body.viewerTokenTtlSeconds).toBe(300);
      expect(
        sortedIds(scopeResult.body.allowedProjects.map((project) => project.id)),
      ).toEqual(
        sortedIds([scenario.publicProjectId, scenario.privateProjectId]),
      );

      const listResult = await getJson<AuditEventsSearchResponse>(
        `${workspaceBase}/events?limit=200`,
        scenario.adminToken,
      );
      expect(listResult.response.status).toBe(200);
      expect(eventIds(listResult.body.events)).toEqual(
        rowIds(scenario.ws1Rows),
      );
      const listedById = new Map(
        listResult.body.events.map((event) => [event.eventId, event]),
      );
      for (const row of scenario.ws1Rows) {
        const event = listedById.get(row.eventId);
        expect(event, `missing listed event ${row.eventId}`).toBeDefined();
        expect(event!.action).toBe(row.eventType);
        expect(event!.fields.prood_action).toBe(row.action);
        expect(event!.outcome).toBe(row.outcome);
        expect(event!.channel).toBe(row.channel);
        expect(event!.actorId).toBe(row.actorUserId);
        expect(event!.projectId).toBe(row.projectId);
      }
      expect(
        listResult.body.events.every(
          (event) => event.workspaceId === scenario.workspaceId,
        ),
      ).toBe(true);
      expect(
        listResult.body.events.some(
          (event) => event.targetId === scenario.publicTaskId,
        ),
      ).toBe(true);
      expect(
        listResult.body.events.some(
          (event) => event.targetId === scenario.privateTaskId,
        ),
      ).toBe(true);
      const hiddenIds = [
        ...scenario.ws2Rows.map((row) => row.eventId),
        ...scenario.authRows.map((row) => row.eventId),
      ];
      for (const hiddenId of hiddenIds) {
        expect(listedById.has(hiddenId)).toBe(false);
      }

      expect(await filteredIds({ channel: "mcp" })).toEqual(
        rowIds(scenario.mcpRows),
      );
      expect(await filteredIds({ channel: "automation" })).toEqual(
        rowIds(scenario.automationRows),
      );
      expect(await filteredIds({ outcome: "denied" })).toEqual(
        rowIds(scenario.deniedRows),
      );
      expect(await filteredIds({ action: "task.started" })).toEqual(
        rowIds(scenario.taskStartedRows),
      );
      const qEventId = scenario.taskStartedRows[0]!.eventId;
      expect(await filteredIds({ q: qEventId })).toEqual([qEventId]);

      const appliedEvent = listResult.body.events.find(
        (event) => event.action === "automation.applied",
      );
      expect(appliedEvent).toBeDefined();
      expect(appliedEvent!.fields["automation.rule"]).toBe(
        scenario.automationRule,
      );
      expect(appliedEvent!.fields["automation.run"]).toBe(
        scenario.automationRun,
      );

      const adminJson = await getJson<AuditExportJsonPayload>(
        `${workspaceBase}/export?format=json&limit=200`,
        scenario.adminToken,
      );
      expect(adminJson.response.status).toBe(200);
      expectAttachmentHeaders(adminJson.response);
      expect(adminJson.body.workspaceId).toBe(scenario.workspaceId);
      expect(adminJson.body.projectId).toBeNull();
      expect(adminJson.body.role).toBe("workspace_admin");
      expect(adminJson.body.truncated).toBe(false);
      expect(eventIds(adminJson.body.events)).toEqual(rowIds(scenario.ws1Rows));

      const adminCsvResponse = await app.request(
        `${workspaceBase}/export?format=csv&limit=200`,
        { headers: bearer(scenario.adminToken) },
      );
      expect(adminCsvResponse.status).toBe(200);
      expectAttachmentHeaders(adminCsvResponse);
      const adminCsv = await adminCsvResponse.text();
      for (const row of scenario.ws1Rows) {
        expect(adminCsv).toContain(row.eventId);
      }
      for (const hiddenId of hiddenIds) {
        expect(adminCsv).not.toContain(hiddenId);
      }

      // Project administrator: public project only, through a real ViewerToken.
      const projectScopeResult = await getJson<AuditViewerScopeResponse>(
        `${workspaceBase}/scope`,
        scenario.projectAdminToken,
      );
      expect(projectScopeResult.response.status).toBe(200);
      expect(projectScopeResult.body.role).toBe("project_admin");
      expect(projectScopeResult.body.canViewWorkspaceEvents).toBe(false);
      expect(projectScopeResult.body.viewerTokenTtlSeconds).toBe(300);
      expect(
        sortedIds(
          projectScopeResult.body.allowedProjects.map((project) => project.id),
        ),
      ).toEqual([scenario.publicProjectId]);
      expect(
        projectScopeResult.body.allowedProjects.some(
          (project) => project.id === scenario.privateProjectId,
        ),
      ).toBe(false);

      const projectListQuery = new URLSearchParams({
        projectId: scenario.publicProjectId,
        limit: "200",
      });
      const projectList = await getJson<AuditEventsSearchResponse>(
        `${workspaceBase}/events?${projectListQuery.toString()}`,
        scenario.projectAdminToken,
      );
      expect(projectList.response.status).toBe(200);
      expect(eventIds(projectList.body.events)).toEqual(
        rowIds(scenario.publicRows),
      );
      expect(
        projectList.body.events.every(
          (event) =>
            event.projectId === scenario.publicProjectId &&
            event.workspaceId === scenario.workspaceId,
        ),
      ).toBe(true);
      const projectListIds = new Set(eventIds(projectList.body.events));
      for (const row of [
        ...scenario.privateRows,
        ...scenario.ws2Rows,
        ...scenario.authRows,
      ]) {
        expect(projectListIds.has(row.eventId)).toBe(false);
      }
      for (const row of scenario.ws1Rows.filter(
        (row) => row.projectId !== scenario.publicProjectId,
      )) {
        expect(projectListIds.has(row.eventId)).toBe(false);
      }

      const projectJson = await getJson<AuditExportJsonPayload>(
        `${workspaceBase}/export?${new URLSearchParams({
          format: "json",
          projectId: scenario.publicProjectId,
          limit: "200",
        }).toString()}`,
        scenario.projectAdminToken,
      );
      expect(projectJson.response.status).toBe(200);
      expectAttachmentHeaders(projectJson.response);
      expect(projectJson.body.projectId).toBe(scenario.publicProjectId);
      expect(eventIds(projectJson.body.events)).toEqual(
        rowIds(scenario.publicRows),
      );
      for (const row of [
        ...scenario.privateRows,
        ...scenario.ws2Rows,
        ...scenario.authRows,
      ]) {
        expect(eventIds(projectJson.body.events)).not.toContain(row.eventId);
      }

      const projectCsvResponse = await app.request(
        `${workspaceBase}/export?${new URLSearchParams({
          format: "csv",
          projectId: scenario.publicProjectId,
          limit: "200",
        }).toString()}`,
        { headers: bearer(scenario.projectAdminToken) },
      );
      expect(projectCsvResponse.status).toBe(200);
      expectAttachmentHeaders(projectCsvResponse);
      const projectCsv = await projectCsvResponse.text();
      for (const row of scenario.publicRows) {
        expect(projectCsv).toContain(row.eventId);
      }
      for (const row of [
        ...scenario.privateRows,
        ...scenario.ws2Rows,
        ...scenario.authRows,
      ]) {
        expect(projectCsv).not.toContain(row.eventId);
      }

      for (const projectId of [
        scenario.privateProjectId,
        scenario.ws2ProjectId,
      ]) {
        const eventsDenied = await app.request(
          `${workspaceBase}/events?projectId=${encodeURIComponent(projectId)}`,
          { headers: bearer(scenario.projectAdminToken) },
        );
        expect(eventsDenied.status).toBe(404);
        expect(await eventsDenied.json()).toMatchObject({
          error: { code: "NOT_FOUND" },
        });
      }
      const privateCsvDenied = await app.request(
        `${workspaceBase}/export?${new URLSearchParams({
          format: "csv",
          projectId: scenario.privateProjectId,
        }).toString()}`,
        { headers: bearer(scenario.projectAdminToken) },
      );
      expect(privateCsvDenied.status).toBe(404);
      expect(await privateCsvDenied.json()).toMatchObject({
        error: { code: "NOT_FOUND" },
      });
      const ws2JsonDenied = await app.request(
        `${workspaceBase}/export?${new URLSearchParams({
          format: "json",
          projectId: scenario.ws2ProjectId,
        }).toString()}`,
        { headers: bearer(scenario.projectAdminToken) },
      );
      expect(ws2JsonDenied.status).toBe(404);
      expect(await ws2JsonDenied.json()).toMatchObject({
        error: { code: "NOT_FOUND" },
      });

      for (const path of [
        `${workspaceBase}/events`,
        `${workspaceBase}/export?format=json`,
      ]) {
        const workspaceScopeDenied = await app.request(path, {
          headers: bearer(scenario.projectAdminToken),
        });
        expect(workspaceScopeDenied.status).toBe(403);
        expect(await workspaceScopeDenied.json()).toMatchObject({
          error: { code: "FORBIDDEN" },
        });
      }

      // Viewers, plain members, another workspace's admin, and a disabled admin
      // cannot read any ws1 audit endpoint.
      const forbiddenTokens = [
        { label: "viewer", token: scenario.viewerToken },
        { label: "member", token: scenario.memberToken },
        { label: "ws2 admin", token: scenario.ws2AdminToken },
      ];
      const auditPaths = [
        `${workspaceBase}/scope`,
        `${workspaceBase}/events`,
        `${workspaceBase}/export?format=json`,
      ];
      for (const candidate of forbiddenTokens) {
        for (const path of auditPaths) {
          const denied = await app.request(path, {
            headers: bearer(candidate.token),
          });
          expect(
            denied.status,
            `${candidate.label} ${path}`,
          ).toBe(403);
        }
      }
      for (const path of auditPaths) {
        const disabled = await app.request(path, {
          headers: bearer(scenario.disabledAdminToken),
        });
        expect([401, 403]).toContain(disabled.status);
      }

      // Real Retraced cursor paging: limit=2 must traverse every event exactly once.
      async function collectPages(
        token: string,
        extra: Record<string, string> = {},
      ): Promise<{ ids: string[]; pages: number }> {
        const ids: string[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | null = null;
        for (let page = 0; page < 100; page += 1) {
          const query = new URLSearchParams({ ...extra, limit: "2" });
          if (cursor !== null) query.set("cursor", cursor);
          const { response, body } = await getJson<AuditEventsSearchResponse>(
            `${workspaceBase}/events?${query.toString()}`,
            token,
          );
          expect(response.status).toBe(200);
          ids.push(
            ...body.events
              .map((event) => event.eventId)
              .filter((id): id is string => typeof id === "string"),
          );
          if (!body.hasMore || !body.nextCursor) {
            return { ids, pages: page + 1 };
          }
          expect(seenCursors.has(body.nextCursor)).toBe(false);
          seenCursors.add(body.nextCursor);
          cursor = body.nextCursor;
        }
        throw new Error("Audit paging did not terminate within 100 pages");
      }

      const adminPages = await collectPages(scenario.adminToken);
      expect(adminPages.pages).toBeGreaterThan(1);
      expect(adminPages.ids).toHaveLength(scenario.ws1Rows.length);
      expect(new Set(adminPages.ids).size).toBe(adminPages.ids.length);
      expect(sortedIds(adminPages.ids)).toEqual(rowIds(scenario.ws1Rows));

      const projectPages = await collectPages(scenario.projectAdminToken, {
        projectId: scenario.publicProjectId,
      });
      expect(projectPages.pages).toBeGreaterThan(1);
      expect(projectPages.ids).toHaveLength(scenario.publicRows.length);
      expect(new Set(projectPages.ids).size).toBe(projectPages.ids.length);
      expect(sortedIds(projectPages.ids)).toEqual(rowIds(scenario.publicRows));
    },
    180_000,
  );
});
