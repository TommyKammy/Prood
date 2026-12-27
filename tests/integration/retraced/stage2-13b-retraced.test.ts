import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  type OutboxEventRecord,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createRetracedClient,
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  resolveAuditScope,
  resolveAuthorizedAuditGroups,
  RetracedDispatchError,
  type RetracedEventNode,
  type RetracedFetch,
} from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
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
const RETRACED_PG_URL =
  process.env.PROOD_RETRACED_PG_URL ??
  "postgres://retraced:password@127.0.0.1:15434/retraced";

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
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-13b-sqlite-"));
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
  const schema = `prood_13b_${Date.now().toString(36)}_${Math.random()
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
      if (result !== null) {
        return result;
      }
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

async function fetchNodesByExternalId(
  externalId: string,
): Promise<RetracedEventNode[]> {
  const result = await retraced.searchPublisherEvents({
    query: `external_id:${externalId}`,
    first: 50,
  });
  return result.edges.map((edge) => edge.node);
}

async function waitForEvents(
  externalIds: readonly string[],
): Promise<Map<string, RetracedEventNode[]>> {
  const ids = [...new Set(externalIds)];
  return pollUntil(async () => {
    const entries = await Promise.all(
      ids.map(
        async (id) =>
          [id, await fetchNodesByExternalId(id)] as const,
      ),
    );
    const nodes = new Map<string, RetracedEventNode[]>(entries);
    return ids.every((id) => (nodes.get(id)?.length ?? 0) > 0)
      ? nodes
      : null;
  }, `Retraced events ${ids.join(", ")}`);
}

async function waitForEventCount(
  externalId: string,
  expected: number,
): Promise<RetracedEventNode[]> {
  return pollUntil(async () => {
    const nodes = await fetchNodesByExternalId(externalId);
    return nodes.length >= expected ? nodes : null;
  }, `Retraced to index ${expected} rows for ${externalId}`);
}

function fieldValue(
  node: RetracedEventNode | undefined,
  key: string,
): string | undefined {
  return node?.fields.find((entry) => entry.key === key)?.value;
}

function singleNode(
  nodes: Map<string, RetracedEventNode[]>,
  externalId: string,
): RetracedEventNode {
  const matches = nodes.get(externalId);
  expect(matches, `missing Retraced event ${externalId}`).toBeDefined();
  expect(matches).toHaveLength(1);
  return matches![0]!;
}

async function loadOutbox(
  db: KyselyBackedDatabaseClient,
): Promise<OutboxEventRecord[]> {
  return db.uow.run((repos) => repos.outbox.listAll());
}

function expectDeliveredOnce(rows: readonly OutboxEventRecord[]): void {
  expect(rows.every((row) => row.deliveryStatus === "delivered")).toBe(true);
  expect(rows.every((row) => row.lastError === null)).toBe(true);
  expect(rows.every((row) => row.leaseOwner === null)).toBe(true);
  expect(rows.every((row) => row.leaseExpiresAt === null)).toBe(true);
  expect(rows.every((row) => row.attempts === 1)).toBe(true);
}

async function drainOutbox(
  db: KyselyBackedDatabaseClient,
  worker: ProodWorker,
): Promise<OutboxEventRecord[]> {
  for (let batch = 0; batch < 50; batch += 1) {
    const claimed = await worker.runOutboxBatchOnce();
    if (claimed === 0) {
      break;
    }
  }
  return loadOutbox(db);
}

interface TestClock {
  now(): Date;
  advanceMs(ms: number): void;
  currentMs(): number;
}

function createTestClock(initialMs = Date.now()): TestClock {
  let currentMs = initialMs;
  return {
    now: () => new Date(currentMs),
    advanceMs(ms) {
      currentMs += ms;
    },
    currentMs: () => currentMs,
  };
}

function randomSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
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
  members: ReadonlyArray<{ userId: UserId; role: "admin" | "member" | "viewer" }>,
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

function actorFor(
  userId: UserId,
  channel: AuditActorContext["channel"] = "web",
): AuditActorContext {
  return { userId, actorType: "user", channel };
}

async function clearOutbox(
  db: KyselyBackedDatabaseClient,
): Promise<void> {
  await db.kysely.deleteFrom("outbox_events").execute();
}

interface MinimalScenario {
  ids: ReturnType<typeof createSystemIdGenerator>;
  work: ReturnType<typeof createWorkUseCases>;
  userId: UserId;
  actor: AuditActorContext;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  taskId: TaskPublicId;
  eventId: string;
  projectGroupId: string;
}

async function seedMinimalScenario(
  db: KyselyBackedDatabaseClient,
  options: { visibility: "workspace" | "private" },
): Promise<MinimalScenario> {
  const ids = createSystemIdGenerator();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock: { now: () => new Date() },
  });
  const suffix = randomSuffix();
  const userId = await createUser(
    db,
    ids,
    `13b-min-${suffix}@example.com`,
    "13b Minimal Admin",
  );
  const actor = actorFor(userId);
  const workspaceId = await createWorkspace(db, ids, `13b-min-${suffix}`, [
    { userId, role: "admin" },
  ]);

  const createdProject = await work.createProject(actor, workspaceId, {
    name: `Minimal ${suffix}`,
    kind: "general",
    visibility: options.visibility,
    description: "",
  });
  if (!createdProject.ok) {
    throw new Error(`createProject failed: ${createdProject.code}`);
  }
  const projectId = createdProject.data.project.id as ProjectId;

  // Keep exactly one pending event (the task) so lease and retry scenarios can
  // reason about a single row without relying on project bootstrap events.
  await clearOutbox(db);

  const createdTask = await work.createTask(actor, projectId, {
    title: `Minimal task ${suffix}`,
  });
  if (!createdTask.ok) {
    throw new Error(`createTask failed: ${createdTask.code}`);
  }
  const pending = (await loadOutbox(db)).filter(
    (row) => row.deliveryStatus === "pending",
  );
  expect(pending).toHaveLength(1);

  return {
    ids,
    work,
    userId,
    actor,
    workspaceId,
    projectId,
    taskId: createdTask.data.task.id as TaskPublicId,
    eventId: pending[0]!.eventId,
    projectGroupId: formatProjectAuditGroupId(workspaceId, projectId),
  };
}

interface FullScenario {
  ids: ReturnType<typeof createSystemIdGenerator>;
  work: ReturnType<typeof createWorkUseCases>;
  userId: UserId;
  actor: AuditActorContext;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  taskId: TaskPublicId;
  publicProjectId: ProjectId;
  privateProjectId: ProjectId;
  publicGroupId: string;
  privateGroupId: string;
  workspaceGroupId: string;
  workspaceId2: WorkspaceId;
  workspace2GroupId: string;
  allRows: OutboxEventRecord[];
  allEventIds: string[];
  publicEventIds: string[];
  privateEventIds: string[];
  workspaceSharedEventIds: string[];
  workspace2EventIds: string[];
  authEventId: string;
  automationRule: string;
  automationRun: string;
  automationAppliedEventId: string;
  privateDeniedEventId: string;
}

async function seedFullScenario(
  db: KyselyBackedDatabaseClient,
): Promise<FullScenario> {
  const ids = createSystemIdGenerator();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock: { now: () => new Date() },
  });
  const suffix = randomSuffix();

  const adminUserId = await createUser(
    db,
    ids,
    `13b-admin-${suffix}@example.com`,
    "13b Workspace Admin",
  );
  const viewerUserId = await createUser(
    db,
    ids,
    `13b-viewer-${suffix}@example.com`,
    "13b Workspace Viewer",
  );
  const admin = actorFor(adminUserId);
  const viewer = actorFor(viewerUserId);

  const workspaceId = await createWorkspace(db, ids, `13b-ws1-${suffix}`, [
    { userId: adminUserId, role: "admin" },
    { userId: viewerUserId, role: "viewer" },
  ]);
  const workspaceGroupId = formatWorkspaceAuditGroupId(workspaceId);

  const publicProject = await work.createProject(admin, workspaceId, {
    name: `Public ${suffix}`,
    kind: "general",
    visibility: "workspace",
    description: "workspace-visible project",
  });
  if (!publicProject.ok) {
    throw new Error(`public createProject failed: ${publicProject.code}`);
  }
  const publicProjectId = publicProject.data.project.id as ProjectId;
  const publicGroupId = formatProjectAuditGroupId(
    workspaceId,
    publicProjectId,
  );

  const privateProject = await work.createProject(admin, workspaceId, {
    name: `Private ${suffix}`,
    kind: "general",
    visibility: "private",
    description: "private project",
  });
  if (!privateProject.ok) {
    throw new Error(`private createProject failed: ${privateProject.code}`);
  }
  const privateProjectId = privateProject.data.project.id as ProjectId;
  const privateGroupId = formatProjectAuditGroupId(
    workspaceId,
    privateProjectId,
  );

  // Task create / update / start in the public project.
  const publicTask = await work.createTask(admin, publicProjectId, {
    title: `Public task ${suffix}`,
  });
  if (!publicTask.ok) {
    throw new Error(`public createTask failed: ${publicTask.code}`);
  }
  const publicTaskId = publicTask.data.task.id as TaskPublicId;
  const updated = await work.updateTask(admin, publicTaskId, {
    title: `Public task updated ${suffix}`,
  });
  if (!updated.ok) {
    throw new Error(`updateTask failed: ${updated.code}`);
  }
  const started = await work.startTask(admin, publicTaskId, {});
  if (!started.ok) {
    throw new Error(`startTask failed: ${started.code}`);
  }

  // Private task plus an explicit denied read from a workspace viewer who is
  // not a member of the private project.
  const privateTask = await work.createTask(admin, privateProjectId, {
    title: `Private task ${suffix}`,
  });
  if (!privateTask.ok) {
    throw new Error(`private createTask failed: ${privateTask.code}`);
  }
  const privateTaskId = privateTask.data.task.id as TaskPublicId;
  const deniedRead = await work.getTask(viewer, privateTaskId);
  expect(deniedRead.ok).toBe(false);

  // Workspace-scoped event (`ws:<workspaceId>`), not a project event.
  const deniedProject = await work.createProject(viewer, workspaceId, {
    name: `Viewer denied ${suffix}`,
    kind: "general",
    visibility: "workspace",
    description: "",
  });
  expect(deniedProject.ok).toBe(false);

  // Real automation lifecycle: publish -> manual trigger -> prepare -> apply.
  const automationRule = `rule-${suffix}`;
  const automationRun = `run-${suffix}`;
  const published = await work.manageAutomation(
    admin,
    publicProjectId,
    automationRule,
    {
      op: "publish",
      revision: 0,
      delegate: adminUserId,
      definition: {
        when: "manual",
        apply: true,
        action: { field: "assigneeId", value: adminUserId },
      },
    },
  );
  if (!published.ok) {
    throw new Error(`manageAutomation failed: ${published.code}`);
  }
  const automationTask = await work.createTask(admin, publicProjectId, {
    title: `Automation task ${suffix}`,
  });
  if (!automationTask.ok) {
    throw new Error(`automation createTask failed: ${automationTask.code}`);
  }
  const automationTaskId = automationTask.data.task.id as TaskPublicId;
  const manual = await work.manualAutomation(
    admin,
    publicProjectId,
    automationRule,
    automationTaskId,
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

  // Second workspace with its own project and task.
  const workspace2AdminUserId = await createUser(
    db,
    ids,
    `13b-admin2-${suffix}@example.com`,
    "13b Workspace Two Admin",
  );
  const workspace2Admin = actorFor(workspace2AdminUserId);
  const workspaceId2 = await createWorkspace(
    db,
    ids,
    `13b-ws2-${suffix}`,
    [{ userId: workspace2AdminUserId, role: "admin" }],
  );
  const workspace2Project = await work.createProject(
    workspace2Admin,
    workspaceId2,
    {
      name: `Workspace 2 ${suffix}`,
      kind: "general",
      visibility: "workspace",
      description: "",
    },
  );
  if (!workspace2Project.ok) {
    throw new Error(
      `workspace2 createProject failed: ${workspace2Project.code}`,
    );
  }
  const workspace2ProjectId =
    workspace2Project.data.project.id as ProjectId;
  const workspace2GroupId = formatProjectAuditGroupId(
    workspaceId2,
    workspace2ProjectId,
  );
  const workspace2Task = await work.createTask(
    workspace2Admin,
    workspace2ProjectId,
    { title: `Workspace 2 task ${suffix}` },
  );
  if (!workspace2Task.ok) {
    throw new Error(`workspace2 createTask failed: ${workspace2Task.code}`);
  }

  // Tenantless entry authentication failure (`workspace_id IS NULL`).
  await work.recordEntryAuthFailure({
    channel: "mcp",
    path: "/mcp",
    reasonCode: "INVALID_TOKEN",
    detail: "token=super-secret-token",
  });

  const allRows = await loadOutbox(db);
  const publicEventIds: string[] = [];
  const privateEventIds: string[] = [];
  const workspaceSharedEventIds: string[] = [];
  const workspace2EventIds: string[] = [];
  let authEventId = "";
  let automationAppliedEventId = "";
  let privateDeniedEventId = "";

  for (const row of allRows) {
    if (row.workspaceId === null) {
      if (row.eventType === "auth.failed") {
        authEventId = row.eventId;
      }
      continue;
    }
    if (row.workspaceId === workspaceId2) {
      workspace2EventIds.push(row.eventId);
      continue;
    }
    if (row.workspaceId !== workspaceId) {
      continue;
    }
    const groupId = resolveAuditScope(row).groupId;
    if (groupId === publicGroupId) {
      publicEventIds.push(row.eventId);
    } else if (groupId === privateGroupId) {
      privateEventIds.push(row.eventId);
      if (row.eventType === "task.read.denied") {
        privateDeniedEventId = row.eventId;
      }
    } else if (groupId === workspaceGroupId) {
      workspaceSharedEventIds.push(row.eventId);
    }
    if (row.eventType === "automation.applied") {
      automationAppliedEventId = row.eventId;
    }
  }

  expect(authEventId).not.toBe("");
  expect(automationAppliedEventId).not.toBe("");
  expect(privateDeniedEventId).not.toBe("");
  expect(workspaceSharedEventIds).toHaveLength(1);
  expect(workspace2EventIds.length).toBeGreaterThanOrEqual(2);

  return {
    ids,
    work,
    userId: adminUserId,
    actor: admin,
    workspaceId,
    projectId: publicProjectId,
    taskId: publicTaskId,
    publicProjectId,
    privateProjectId,
    publicGroupId,
    privateGroupId,
    workspaceGroupId,
    workspaceId2,
    workspace2GroupId,
    allRows,
    allEventIds: allRows.map((row) => row.eventId),
    publicEventIds,
    privateEventIds,
    workspaceSharedEventIds,
    workspace2EventIds,
    authEventId,
    automationRule,
    automationRun,
    automationAppliedEventId,
    privateDeniedEventId,
  };
}

function createRetracedWorker(
  db: KyselyBackedDatabaseClient,
  options: {
    workerId: string;
    clock?: TestClock;
    outboxDispatcher: (event: OutboxEventRecord) => Promise<void>;
    leaseMs?: number;
    retryBaseDelayMs?: number;
  },
): ProodWorker {
  return createProodWorker({
    uow: db.uow,
    workerId: options.workerId,
    clock: options.clock ?? { now: () => new Date() },
    outboxDispatcher: options.outboxDispatcher,
    outboxBatchSize: 100,
    leaseMs: options.leaseMs ?? 30_000,
    retryBaseDelayMs: options.retryBaseDelayMs ?? 0,
    maxOutboxAttempts: 4,
    onError: () => {},
  });
}

interface RetracedPgPool {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rowCount: number | null }>;
  end(): Promise<void>;
}

interface RetracedPgPoolConstructor {
  new (config: { connectionString: string }): RetracedPgPool;
}

function loadPgPoolConstructor(): RetracedPgPoolConstructor {
  // `pg` is owned by @prood/persistence-postgres (not a root dependency), so
  // resolve the same physical module from that workspace package.
  const testDirectory = dirname(fileURLToPath(import.meta.url));
  const requireFromPersistence = createRequire(
    join(
      testDirectory,
      "../../../packages/persistence/postgres/package.json",
    ),
  );
  const pgModule = requireFromPersistence("pg") as {
    Pool?: RetracedPgPoolConstructor;
  };
  if (!pgModule.Pool) {
    throw new Error("pg.Pool is not available from @prood/persistence-postgres");
  }
  return pgModule.Pool;
}

async function ageViewerDescriptor(viewerToken: string): Promise<void> {
  const Pool = loadPgPoolConstructor();
  const pool = new Pool({ connectionString: RETRACED_PG_URL });
  try {
    const result = await pool.query(
      `UPDATE viewer_descriptors
       SET created = NOW() - INTERVAL '6 minutes'
       WHERE id = $1`,
      [viewerToken],
    );
    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

async function expectDispatchError(
  promise: Promise<unknown>,
  expectedStatus = 401,
): Promise<RetracedDispatchError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RetracedDispatchError);
    const dispatchError = error as RetracedDispatchError;
    expect(dispatchError.statusCode).toBe(expectedStatus);
    expect(dispatchError.retryable).toBe(false);
    return dispatchError;
  }
  throw new Error("Expected the Retraced request to be rejected");
}

async function exchangeViewer(
  groupId: string,
  actorId: string,
): Promise<{ viewerToken: string; sessionToken: string }> {
  const created = await retraced.createViewerToken({ groupId, actorId });
  const session = await retraced.exchangeViewerSession(created.token);
  return { viewerToken: created.token, sessionToken: session.token };
}

function externalIdsFrom(
  edges: ReadonlyArray<{ node: RetracedEventNode }>,
): string[] {
  return edges
    .map((edge) => edge.node.external_id)
    .filter((value): value is string => typeof value === "string" && value !== "")
    .sort();
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

describe(`Stage 2 PR 13b real Retraced delivery & scope (${targetDb})`, () => {
  it("delivers every committed event, including automation.* and workspace_id IS NULL auth.failed, with external_id correlation", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedFullScenario(db);

    const worker = createRetracedWorker(db, {
      workerId: "wrk_13b_all_events",
      outboxDispatcher: retraced.createOutboxDispatcher(),
    });
    const rows = await drainOutbox(db, worker);
    expect(rows).toHaveLength(scenario.allEventIds.length);
    expectDeliveredOnce(rows);

    const nodes = await waitForEvents(scenario.allEventIds);
    for (const row of rows) {
      const node = singleNode(nodes, row.eventId);
      expect(node.external_id).toBe(row.eventId);
      expect(node.group?.id).toBe(resolveAuditScope(row).groupId);
    }

    // Public project events all land in the project group, including the real
    // automation lifecycle.
    for (const eventId of scenario.publicEventIds) {
      expect(singleNode(nodes, eventId).group?.id).toBe(
        scenario.publicGroupId,
      );
    }
    const applied = singleNode(nodes, scenario.automationAppliedEventId);
    expect(applied.action).toBe("automation.applied");
    expect(applied.group?.id).toBe(scenario.publicGroupId);
    expect(fieldValue(applied, "automation.rule")).toBe(
      scenario.automationRule,
    );
    expect(fieldValue(applied, "automation.run")).toBe(
      scenario.automationRun,
    );
    expect(fieldValue(applied, "automation.revision")).toBe("1");
    expect(applied.target?.type).toBe("task");

    const ruleEvent = [...nodes.values()]
      .flat()
      .find((node) => node.action === "automation.rule.publish");
    expect(ruleEvent).toBeDefined();
    expect(fieldValue(ruleEvent, "automation.rule")).toBe(
      scenario.automationRule,
    );

    const preparedEvent = [...nodes.values()]
      .flat()
      .find((node) => node.action === "automation.prepared");
    expect(preparedEvent).toBeDefined();
    expect(fieldValue(preparedEvent, "automation.rule")).toBe(
      scenario.automationRule,
    );
    expect(fieldValue(preparedEvent, "automation.run")).toBe(
      scenario.automationRun,
    );
    expect(fieldValue(preparedEvent, "automation.delegate")).toBe(
      scenario.userId,
    );

    // Denied private-project event keeps the private group.
    const privateDenied = singleNode(nodes, scenario.privateDeniedEventId);
    expect(privateDenied.group?.id).toBe(scenario.privateGroupId);
    expect(privateDenied.is_failure).toBe(true);

    // Second workspace is entirely separate.
    for (const eventId of scenario.workspace2EventIds) {
      expect(singleNode(nodes, eventId).group?.id).toBe(
        scenario.workspace2GroupId,
      );
    }

    // Tenantless auth failure is anonymous, failed, and isolated in sys:entry.
    const auth = singleNode(nodes, scenario.authEventId);
    expect(auth.action).toBe("auth.failed");
    expect(auth.group?.id).toBe("sys:entry");
    expect(auth.is_anonymous).toBe(true);
    expect(auth.is_failure).toBe(true);
    expect(auth.actor?.id ?? null).toBeNull();
    expect(fieldValue(auth, "auth.path")).toBe("/mcp");
    expect(fieldValue(auth, "prood_reason_code")).toBe("INVALID_TOKEN");
    expect(fieldValue(auth, "auth.detail")).toBeUndefined();
    expect(JSON.stringify(auth)).not.toContain("super-secret-token");

    const metrics = await worker.getMetrics();
    expect(metrics.outbox?.failed).toBe(0);
    expect(metrics.outbox?.pending).toBe(0);
  });

  it("recovers a lease claimed by a stopped worker before the event was sent", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedMinimalScenario(db, {
      visibility: "workspace",
    });
    const clock = createTestClock();

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      signalEntered = resolve;
    });

    const workerA = createRetracedWorker(db, {
      workerId: "wrk_13b_stopped_a",
      clock,
      leaseMs: 1_000,
      outboxDispatcher: async () => {
        // Claim succeeded, but the worker "dies" before sending anything.
        signalEntered();
        await gate;
      },
    });

    const runA = workerA.runOutboxBatchOnce();
    try {
      await entered;
      const leased = await db.kysely
        .selectFrom("outbox_events")
        .select(["delivery_status", "lease_owner", "attempts"])
        .where("event_id", "=", scenario.eventId)
        .executeTakeFirst();
      expect(leased?.delivery_status).toBe("leased");
      expect(leased?.lease_owner).toBe("wrk_13b_stopped_a");
      expect(Number(leased?.attempts)).toBe(1);

      clock.advanceMs(2_000);

      const workerB = createRetracedWorker(db, {
        workerId: "wrk_13b_recovery_b",
        clock,
        leaseMs: 30_000,
        outboxDispatcher: retraced.createOutboxDispatcher(),
      });
      const claimedByB = await workerB.runOutboxBatchOnce();
      expect(claimedByB).toBeGreaterThan(0);
    } finally {
      release();
      await runA;
    }

    const rows = await loadOutbox(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deliveryStatus).toBe("delivered");
    expect(rows[0]?.attempts).toBe(2);
    expect(rows[0]?.leaseOwner).toBeNull();

    const nodes = await waitForEvents([scenario.eventId]);
    expect(singleNode(nodes, scenario.eventId).group?.id).toBe(
      scenario.projectGroupId,
    );
    const metricsA = await workerA.getMetrics();
    expect(metricsA.counters.outboxLeaseLost).toBe(1);
  });

  it("retries a lost response as a duplicate delivery and keeps external_id deduplication idempotent", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedMinimalScenario(db, {
      visibility: "workspace",
    });
    const realDispatcher = retraced.createOutboxDispatcher();
    let calls = 0;
    const lostResponseDispatcher = async (event: OutboxEventRecord) => {
      await realDispatcher(event);
      calls += 1;
      if (calls === 1) {
        throw new Error("simulated lost response after Retraced HTTP 201");
      }
    };

    const worker = createRetracedWorker(db, {
      workerId: "wrk_13b_lost_response",
      outboxDispatcher: lostResponseDispatcher,
      retryBaseDelayMs: 0,
    });

    await worker.runOutboxBatchOnce();
    const afterFirst = (await loadOutbox(db))[0]!;
    expect(afterFirst.deliveryStatus).toBe("pending");
    expect(afterFirst.attempts).toBe(1);
    expect(afterFirst.lastError).toBe("DELIVERY_FAILED");

    // The first HTTP 201 is already visible in Retraced.
    const firstIndexed = await waitForEvents([scenario.eventId]);
    expect(singleNode(firstIndexed, scenario.eventId).group?.id).toBe(
      scenario.projectGroupId,
    );

    await worker.runOutboxBatchOnce();
    const afterSecond = (await loadOutbox(db))[0]!;
    expect(afterSecond.deliveryStatus).toBe("delivered");
    expect(afterSecond.attempts).toBe(2);

    const duplicates = await waitForEventCount(scenario.eventId, 2);
    expect(duplicates).toHaveLength(2);
    expect(
      new Set(duplicates.map((node) => node.external_id)),
    ).toEqual(new Set([scenario.eventId]));

    const deduplicated = await retraced.queryAuthorizedEvents({
      allowedGroupIds: [scenario.projectGroupId],
      query: `external_id:${scenario.eventId}`,
      limit: 50,
      deduplicateByExternalId: true,
    });
    expect(deduplicated.edges).toHaveLength(1);
    expect(deduplicated.totalCount).toBe(1);
    expect(deduplicated.edges[0]?.node.external_id).toBe(
      scenario.eventId,
    );

    const undeduplicated = await retraced.queryAuthorizedEvents({
      allowedGroupIds: [scenario.projectGroupId],
      query: `external_id:${scenario.eventId}`,
      limit: 50,
      deduplicateByExternalId: false,
    });
    expect(undeduplicated.edges).toHaveLength(2);
  });

  it("backs off a 503 outage to pending/attempts=1/future nextAttemptAt and recovers on the next delivery", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedMinimalScenario(db, {
      visibility: "workspace",
    });
    const clock = createTestClock();
    const retryDelayMs = 5_000;

    let failedOnce = false;
    const unavailableFetch: RetracedFetch = async (url, init) => {
      if (!failedOnce && url.endsWith("/event")) {
        failedOnce = true;
        return new Response(
          JSON.stringify({ error: "temporarily unavailable" }),
          {
            status: 503,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return fetch(url, init);
    };
    const outageClient = createRetracedClient({
      baseUrl: RETRACED_URL,
      projectId: RETRACED_PROJECT_ID,
      apiToken: RETRACED_API_TOKEN,
      fetch: unavailableFetch,
    });

    const workerA = createRetracedWorker(db, {
      workerId: "wrk_13b_outage_a",
      clock,
      outboxDispatcher: outageClient.createOutboxDispatcher(),
      retryBaseDelayMs: retryDelayMs,
    });
    await workerA.runOutboxBatchOnce();

    const deferred = (await loadOutbox(db))[0]!;
    expect(deferred.deliveryStatus).toBe("pending");
    expect(deferred.attempts).toBe(1);
    expect(deferred.leaseOwner).toBeNull();
    expect(deferred.lastError).toBe("HTTP_503");
    expect(Date.parse(deferred.nextAttemptAt)).toBe(
      clock.currentMs() + retryDelayMs,
    );

    // Not eligible before the backoff expires.
    const workerB = createRetracedWorker(db, {
      workerId: "wrk_13b_outage_b",
      clock,
      outboxDispatcher: retraced.createOutboxDispatcher(),
      retryBaseDelayMs: retryDelayMs,
    });
    expect(await workerB.runOutboxBatchOnce()).toBe(0);

    clock.advanceMs(retryDelayMs);
    expect(await workerB.runOutboxBatchOnce()).toBeGreaterThan(0);

    const delivered = (await loadOutbox(db))[0]!;
    expect(delivered.deliveryStatus).toBe("delivered");
    expect(delivered.attempts).toBe(2);

    const nodes = await waitForEvents([scenario.eventId]);
    expect(singleNode(nodes, scenario.eventId).group?.id).toBe(
      scenario.projectGroupId,
    );
  });

  it("keeps a deleted private project's pending event in its immutable project group and out of the workspace group", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedMinimalScenario(db, {
      visibility: "private",
    });

    const beforeDelete = (await loadOutbox(db))[0]!;
    expect(beforeDelete.projectId).toBe(scenario.projectId);

    await db.kysely
      .deleteFrom("projects")
      .where("id", "=", scenario.projectId)
      .execute();

    const deletedRow = (await loadOutbox(db))[0]!;
    expect(deletedRow.projectId).toBeNull();
    expect(deletedRow.workspaceId).toBe(scenario.workspaceId);
    expect(deletedRow.eventId).toBe(scenario.eventId);
    expect(String(deletedRow.payload.projectId)).toBe(scenario.projectId);

    const worker = createRetracedWorker(db, {
      workerId: "wrk_13b_deleted_project",
      outboxDispatcher: retraced.createOutboxDispatcher(),
    });
    const rows = await drainOutbox(db, worker);
    expectDeliveredOnce(rows);

    const nodes = await waitForEvents([scenario.eventId]);
    const node = singleNode(nodes, scenario.eventId);
    expect(node.group?.id).toBe(
      formatProjectAuditGroupId(
        scenario.workspaceId,
        scenario.projectId,
      ),
    );
    expect(node.group?.id).not.toBe(
      formatWorkspaceAuditGroupId(scenario.workspaceId),
    );

    const workspaceViewer = await exchangeViewer(
      formatWorkspaceAuditGroupId(scenario.workspaceId),
      scenario.ids.next("usr"),
    );
    const viewerResult = await retraced.searchViewerEvents({
      sessionToken: workspaceViewer.sessionToken,
      first: 100,
      skipViewLogEvent: true,
    });
    expect(viewerResult.totalCount).toBe(0);
    expect(externalIdsFrom(viewerResult.edges)).toEqual([]);

    const workspaceGroupQuery = await retraced.queryAuthorizedEvents({
      allowedGroupIds: [
        formatWorkspaceAuditGroupId(scenario.workspaceId),
      ],
    });
    expect(workspaceGroupQuery.edges).toHaveLength(0);
  });

  it("enforces ViewerToken project/workspace/sys:entry scope and workspace-admin/instance-admin publisher scope", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedFullScenario(db);

    const worker = createRetracedWorker(db, {
      workerId: "wrk_13b_scope",
      outboxDispatcher: retraced.createOutboxDispatcher(),
    });
    const rows = await drainOutbox(db, worker);
    expectDeliveredOnce(rows);
    await waitForEvents(scenario.allEventIds);

    // The private project is deleted after delivery. Retraced events stay in
    // their original private group because payload_json is the snapshot source.
    await db.kysely
      .deleteFrom("projects")
      .where("id", "=", scenario.privateProjectId)
      .execute();
    const privateRowsAfterDelete = (await loadOutbox(db)).filter(
      (row) => scenario.privateEventIds.includes(row.eventId),
    );
    expect(privateRowsAfterDelete).toHaveLength(
      scenario.privateEventIds.length,
    );
    expect(privateRowsAfterDelete.every((row) => row.projectId === null)).toBe(
      true,
    );

    const projectAdmin = await exchangeViewer(
      scenario.publicGroupId,
      scenario.ids.next("usr"),
    );
    const projectAdminResult = await retraced.searchViewerEvents({
      sessionToken: projectAdmin.sessionToken,
      first: 100,
      skipViewLogEvent: true,
    });
    expect(projectAdminResult.edges.every((edge) => edge.node.group?.id === scenario.publicGroupId)).toBe(
      true,
    );
    expect(externalIdsFrom(projectAdminResult.edges)).toEqual(
      sorted(scenario.publicEventIds),
    );
    const projectAdminVisible = new Set(
      externalIdsFrom(projectAdminResult.edges),
    );
    for (const eventId of [
      ...scenario.privateEventIds,
      ...scenario.workspaceSharedEventIds,
      ...scenario.workspace2EventIds,
      scenario.authEventId,
    ]) {
      expect(projectAdminVisible.has(eventId)).toBe(false);
    }

    const workspaceViewerToken = await exchangeViewer(
      scenario.workspaceGroupId,
      scenario.ids.next("usr"),
    );
    const workspaceViewerResult = await retraced.searchViewerEvents({
      sessionToken: workspaceViewerToken.sessionToken,
      first: 100,
      skipViewLogEvent: true,
    });
    expect(externalIdsFrom(workspaceViewerResult.edges)).toEqual(
      sorted(scenario.workspaceSharedEventIds),
    );
    const workspaceViewerVisible = new Set(
      externalIdsFrom(workspaceViewerResult.edges),
    );
    for (const eventId of [
      ...scenario.publicEventIds,
      ...scenario.privateEventIds,
      ...scenario.workspace2EventIds,
      scenario.authEventId,
    ]) {
      expect(workspaceViewerVisible.has(eventId)).toBe(false);
    }

    const workspaceAdminGroups = resolveAuthorizedAuditGroups({
      role: "workspace_admin",
      workspaceId: scenario.workspaceId,
    });
    const workspaceAdminResult = await retraced.queryAuthorizedEvents({
      ...workspaceAdminGroups,
      maxPages: 20,
    });
    expect(
      workspaceAdminResult.edges.every((edge) =>
        (edge.node.group?.id ?? "").startsWith(
          formatWorkspaceAuditGroupId(scenario.workspaceId),
        ),
      ),
    ).toBe(true);
    expect(
      workspaceAdminResult.edges.some(
        (edge) => edge.node.group?.id === "sys:entry",
      ),
    ).toBe(false);

    const workspaceAdminVisible = new Set(
      externalIdsFrom(workspaceAdminResult.edges),
    );
    for (const eventId of [
      ...scenario.workspaceSharedEventIds,
      ...scenario.publicEventIds,
      ...scenario.privateEventIds,
    ]) {
      expect(workspaceAdminVisible.has(eventId)).toBe(true);
    }
    for (const eventId of [
      ...scenario.workspace2EventIds,
      scenario.authEventId,
    ]) {
      expect(workspaceAdminVisible.has(eventId)).toBe(false);
    }

    const instanceAdminGroups = resolveAuthorizedAuditGroups({
      role: "instance_admin",
      includeSystemEntry: true,
    });
    const instanceAdminResult = await retraced.queryAuthorizedEvents({
      ...instanceAdminGroups,
      query: `external_id:${scenario.authEventId}`,
      maxPages: 20,
    });
    expect(instanceAdminResult.edges).toHaveLength(1);
    const sysEntry = instanceAdminResult.edges[0]!.node;
    expect(sysEntry.external_id).toBe(scenario.authEventId);
    expect(sysEntry.group?.id).toBe("sys:entry");
    expect(sysEntry.is_anonymous).toBe(true);
    expect(sysEntry.is_failure).toBe(true);

    const withoutSystemEntry = resolveAuthorizedAuditGroups({
      role: "instance_admin",
    });
    const hiddenSystemEntry = await retraced.queryAuthorizedEvents({
      ...withoutSystemEntry,
      query: `external_id:${scenario.authEventId}`,
      maxPages: 20,
    });
    expect(hiddenSystemEntry.edges).toHaveLength(0);
  });

  it("rejects a revoked ViewerSession and a ViewerToken whose 5 minute descriptor TTL has elapsed", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const scenario = await seedMinimalScenario(db, {
      visibility: "workspace",
    });

    const worker = createRetracedWorker(db, {
      workerId: "wrk_13b_viewer_ttl",
      outboxDispatcher: retraced.createOutboxDispatcher(),
    });
    await drainOutbox(db, worker);
    await waitForEvents([scenario.eventId]);

    // Explicit revocation: delete the descriptor, then the already exchanged
    // session token must stop working.
    const revokedActorId = scenario.ids.next("usr");
    const revoked = await exchangeViewer(
      scenario.projectGroupId,
      revokedActorId,
    );
    const beforeRevoke = await retraced.searchViewerEvents({
      sessionToken: revoked.sessionToken,
      first: 100,
      skipViewLogEvent: true,
    });
    expect(externalIdsFrom(beforeRevoke.edges)).toContain(scenario.eventId);

    await retraced.revokeViewerSessions({
      groupId: scenario.projectGroupId,
      actorId: revokedActorId,
    });

    const revokedSearchError = await expectDispatchError(
      retraced.searchViewerEvents({
        sessionToken: revoked.sessionToken,
        first: 100,
        skipViewLogEvent: true,
      }),
    );
    // Required contract: a revoked ViewerSession must be an authentication
    // rejection (401, non-retryable), not a transient Retraced failure.
    expect(revokedSearchError.statusCode).toBe(401);

    // 5 minute descriptor TTL: age the internal Retraced row by six minutes,
    // then both the existing session and a fresh exchange must be rejected.
    const ttlActorId = scenario.ids.next("usr");
    const ttl = await exchangeViewer(scenario.projectGroupId, ttlActorId);
    const beforeTtl = await retraced.searchViewerEvents({
      sessionToken: ttl.sessionToken,
      first: 100,
      skipViewLogEvent: true,
    });
    expect(externalIdsFrom(beforeTtl.edges)).toContain(scenario.eventId);

    await ageViewerDescriptor(ttl.viewerToken);

    // Retraced v1.13.1 validates the descriptor on every viewer call. An
    // expired/revoked descriptor must surface as a 401 auth rejection to
    // Prood callers (not a retryable 5xx).
    const expiredSearchError = await expectDispatchError(
      retraced.searchViewerEvents({
        sessionToken: ttl.sessionToken,
        first: 100,
        skipViewLogEvent: true,
      }),
    );
    expect(expiredSearchError.statusCode).toBe(401);

    const expiredExchangeError = await expectDispatchError(
      retraced.exchangeViewerSession(ttl.viewerToken),
    );
    expect(expiredExchangeError.statusCode).toBe(401);
  });
});
