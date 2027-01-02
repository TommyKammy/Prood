import { runJournaledRestoreCli } from "../journaled-restore.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION_POLICY,
  buildInitialCursor,
  createRealtimeHub,
  createRealtimeUseCases,
  createRetentionPurgeUseCase,
  retentionCutoffs,
  createSystemIdGenerator,
  createWorkUseCases,
  encodeRealtimeCursor,
  type AttachmentStoragePort,
  type AuthPort,
  type Delivery,
  type RealtimeHub,
  type TransactionRepositories,
  type UnitOfWork,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type DbDriverKind,
  type MeResponse,
  type ProjectResponse,
  type RealtimeChangeEventDto,
  type RealtimeReadyEventDto,
  type RealtimeResyncEventDto,
  type TaskResponse,
} from "@prood/contracts";
import {
  isValidEntityId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import {
  buildAttachmentGcBacklogQuery,
  isPersistenceError,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresRealtimeListener,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import {
  createSqliteDatabase,
  openSqliteConnection,
} from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  shutdownServerResources,
  type RealtimeAppOptions,
} from "@prood/server";
import {
  createProodWorker,
  DraflowDispatchError,
  startWorkerMetricsServer,
} from "@prood/worker";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-13a-worker-retention-secret-32!";
const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_NOW = "2026-11-30T12:00:00.000Z";
const RETENTION_NOW_MS = Date.parse(RETENTION_NOW);
const OLD = "2026-09-01T00:00:00.000Z";
const RECENT = "2026-11-29T00:00:00.000Z";
const OUTBOX_IN_WINDOW = "2026-11-25T00:00:00.000Z";
const REALTIME_OLD = "2026-11-01T00:00:00.000Z";

interface IsolatedDb {
  openClient(options?: {
    busyTimeoutMs?: number;
    maxRetryAttempts?: number;
    retryBaseDelayMs?: number;
    maxPoolSize?: number;
    readMaxPoolSize?: number;
  }): KyselyBackedDatabaseClient;
  sqliteFilePath?: string;
  connectionString?: string;
  schema?: string;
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
    const dir = mkdtempSync(join(tmpdir(), "prood-13a-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    const ctx: IsolatedDb = {
      sqliteFilePath: filePath,
      openClient(opts) {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: opts?.busyTimeoutMs ?? 15_000,
          maxRetryAttempts: opts?.maxRetryAttempts ?? 12,
          retryBaseDelayMs: opts?.retryBaseDelayMs ?? 25,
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
  const schema = `prood_13a_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedDb = {
    connectionString,
    schema,
    openClient(opts) {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        ...(opts?.maxPoolSize !== undefined
          ? { maxPoolSize: opts.maxPoolSize }
          : {}),
        ...(opts?.readMaxPoolSize !== undefined
          ? { readMaxPoolSize: opts.readMaxPoolSize }
          : {}),
        maxRetryAttempts: opts?.maxRetryAttempts ?? 10,
        retryBaseDelayMs: opts?.retryBaseDelayMs ?? 25,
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

function createTestClock(initialIso = RETENTION_NOW) {
  let currentMs = Date.parse(initialIso);
  return {
    now: () => new Date(currentMs),
    setTime(iso: string) {
      currentMs = Date.parse(iso);
    },
    advanceMs(ms: number) {
      currentMs += ms;
    },
    currentMs: () => currentMs,
  };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function countAll(
  db: KyselyBackedDatabaseClient,
  table: string,
): Promise<number> {
  const row = (await db.kysely
    .selectFrom(table as never)
    .select((eb) => eb.fn.countAll().as("count"))
    .executeTakeFirst()) as { count?: unknown } | undefined;
  return Number(row?.count ?? 0);
}

async function executePostgresRaw<T>(
  db: KyselyBackedDatabaseClient,
  sqlText: string,
  parameters: unknown[] = [],
): Promise<T[]> {
  const result = await db.kysely.executeQuery<T>({
    sql: sqlText,
    parameters,
    query: {
      kind: "RawNode",
      sqlFragments: [sqlText],
      parameters,
    },
  } as never);
  return result.rows as T[];
}

async function appendOutboxEvent(
  repos: TransactionRepositories,
  ids: ReturnType<typeof createSystemIdGenerator>,
  input: {
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    occurredAt: string;
    eventId?: string;
    eventType?: string;
  },
): Promise<string> {
  const eventId = input.eventId ?? ids.next("evt");
  await repos.outbox.append({
    id: ids.next("out"),
    eventId: eventId as never,
    schemaVersion: 1,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    eventType: input.eventType ?? "task.created",
    action: "task.create",
    outcome: "succeeded",
    actorUserId: null,
    actorType: "system",
    channel: "system",
    targetType: "task",
    targetId: ids.next("tsk"),
    reasonCode: null,
    payload: { workspaceId: input.workspaceId, projectId: input.projectId },
    occurredAt: input.occurredAt,
  });
  return eventId;
}

async function enqueueAutomationDelivery(
  repos: TransactionRepositories,
  ids: ReturnType<typeof createSystemIdGenerator>,
  input: {
    workspaceId: WorkspaceId;
    projectId: ProjectId;
    eventId: string;
    rule: string;
    createdAt: string;
  },
): Promise<Delivery> {
  const delivery: Delivery = {
    organization: input.workspaceId,
    project: input.projectId,
    event: input.eventId,
    rule: input.rule,
    revision: 1,
    proposal: {
      task: ids.next("tsk") as TaskPublicId,
      version: 1,
      fields: { statusId: null, assigneeId: null },
      origin: null,
      delegate: ids.next("usr") as UserId,
      delegation: 1,
      definition: {
        when: "manual",
        action: { field: "assigneeId", value: null },
      },
      ancestry: [input.rule],
      cause: null,
    },
  };
  await repos.automation.enqueue(delivery, null, input.createdAt);
  return delivery;
}

async function seedWorkspace(
  db: KyselyBackedDatabaseClient,
  ids: ReturnType<typeof createSystemIdGenerator>,
  input: { slug: string; name?: string; user?: { userId: UserId; role?: "admin" | "member" | "viewer" } },
): Promise<WorkspaceId> {
  const workspaceId = ids.next("wks") as WorkspaceId;
  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: input.slug,
      name: input.name ?? input.slug,
      createdAt: RETENTION_NOW,
    });
    if (input.user) {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: input.user.userId,
        role: input.user.role ?? "admin",
        createdAt: RETENTION_NOW,
      });
    }
  });
  return workspaceId;
}

async function seedProject(
  db: KyselyBackedDatabaseClient,
  ids: ReturnType<typeof createSystemIdGenerator>,
  workspaceId: WorkspaceId,
  name = "Project",
): Promise<ProjectId> {
  const projectId = ids.next("prj") as ProjectId;
  await db.uow.run((repos) =>
    repos.projects.create({
      id: projectId,
      workspaceId,
      kind: "general",
      visibility: "workspace",
      name,
      description: "",
      createdAt: RETENTION_NOW,
    }),
  );
  return projectId;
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

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

interface SseHandle {
  status: number;
  frames: ParsedSseFrame[];
  waitForFrame(
    predicate: (frame: ParsedSseFrame) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<ParsedSseFrame>;
  waitUntilClosed(timeoutMs?: number): Promise<void>;
  isClosed(): boolean;
  close(): void;
}

async function connectSseClient(
  url: string,
  options: { jar: CookieJar; lastEventId?: string },
): Promise<SseHandle> {
  const controller = new AbortController();
  const headers = new Headers();
  headers.set("accept", "text/event-stream");
  const cookieHeader = options.jar.toHeader();
  if (cookieHeader) headers.set("cookie", cookieHeader);
  if (options.lastEventId) headers.set("last-event-id", options.lastEventId);

  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: controller.signal,
  });

  const frames: ParsedSseFrame[] = [];
  let closed = !res.ok || !res.body;
  const closeWaiters: Array<() => void> = [];
  const frameWaiters: Array<() => void> = [];
  const notifyAll = () => {
    for (const waiter of frameWaiters.splice(0)) waiter();
  };
  const markClosed = () => {
    closed = true;
    notifyAll();
    for (const waiter of closeWaiters.splice(0)) waiter();
  };

  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const normalized = buffer.replace(/\r\n/g, "\n");
          let rest = normalized;
          let sepIdx: number;
          while ((sepIdx = rest.indexOf("\n\n")) !== -1) {
            const block = rest.slice(0, sepIdx);
            rest = rest.slice(sepIdx + 2);
            if (!block.trim() || block.startsWith(":")) continue;
            let id: string | null = null;
            let event = "message";
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) continue;
              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
              if (field === "id") id = value;
              else if (field === "event") event = value;
              else if (field === "data") dataLines.push(value);
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join("\n");
              let data: unknown = rawData;
              try {
                data = JSON.parse(rawData);
              } catch {
                // Keep the raw string for non-JSON frames.
              }
              frames.push({ id, event, data });
              notifyAll();
            }
          }
          buffer = rest;
        }
      } catch {
        // Expected on abort/close.
      } finally {
        markClosed();
      }
    })();
  }

  const handle: SseHandle = {
    status: res.status,
    frames,
    async waitForFrame(predicate, label, timeoutMs = 8_000) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE closed before frame: ${label}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40);
          frameWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE frame: ${label}`);
    },
    async waitUntilClosed(timeoutMs = 8_000) {
      if (closed) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for SSE close")),
          timeoutMs,
        );
        closeWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    isClosed: () => closed,
    close() {
      controller.abort();
      markClosed();
    },
  };

  cleanups.push(async () => {
    handle.close();
  });
  return handle;
}

interface TestServerHandle {
  baseUrl: string;
  auth: AuthPort;
  clock: ReturnType<typeof createTestClock>;
  ids: ReturnType<typeof createSystemIdGenerator>;
  workUseCases: ReturnType<typeof createWorkUseCases>;
  realtimeHub: RealtimeHub;
  sessionProbe: { count: number };
  signUpUser(
    email: string,
    name: string,
  ): Promise<{ jar: CookieJar; userId: UserId; email: string }>;
  apiRequest(
    path: string,
    init?: { method?: string; json?: unknown; jar?: CookieJar },
  ): Promise<Response>;
  connectSse(
    workspaceId: WorkspaceId,
    jar: CookieJar,
    options?: { lastEventId?: string },
  ): Promise<SseHandle>;
  close(): Promise<void>;
}

async function startTestServer(
  db: KyselyBackedDatabaseClient,
  isolated: IsolatedDb,
  options: {
    realtime?: Omit<RealtimeAppOptions, "shutdownSignal">;
    postgresListener?: boolean;
    trackSessions?: boolean;
    clock?: ReturnType<typeof createTestClock>;
    uow?: UnitOfWork;
  } = {},
): Promise<TestServerHandle> {
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected an ephemeral TCP port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const mcpResource = `${baseUrl}/mcp`;

  const clock = options.clock ?? createTestClock(new Date().toISOString());
  const ids = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const shutdownSignal = new AbortController();
  const sessionProbe = { count: 0 };

  const authBase = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: baseUrl,
    trustedOrigins: [baseUrl],
    mcpResource,
    clock,
  });
  const auth: AuthPort = options.trackSessions
    ? {
        ...authBase,
        getSession: async (headers) => {
          sessionProbe.count += 1;
          return authBase.getSession(headers);
        },
      }
    : authBase;

  const workUseCases = createWorkUseCases({
    uow: options.uow ?? db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
    auth,
  });

  let listener:
    | Awaited<ReturnType<typeof createPostgresRealtimeListener>>
    | undefined;
  if (options.postgresListener) {
    if (!isolated.connectionString) {
      throw new Error("PostgreSQL listener requires an isolated PostgreSQL database");
    }
    listener = await createPostgresRealtimeListener({
      connectionString: isolated.connectionString,
      ...(isolated.schema ? { schema: isolated.schema } : {}),
      onNotify: (notifiedWorkspaceId) => {
        if (isValidEntityId("wks", notifiedWorkspaceId)) {
          realtimeHub.notify(notifiedWorkspaceId as WorkspaceId);
        }
      },
      onError: () => {},
    });
  }

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: options.uow ?? db.uow,
    idGenerator: ids,
    realtimeHub,
    realtime: {
      pollIntervalMs: options.realtime?.pollIntervalMs ?? 50,
      heartbeatIntervalMs: options.realtime?.heartbeatIntervalMs ?? 30_000,
      retryMs: options.realtime?.retryMs ?? 500,
      retentionMs: options.realtime?.retentionMs,
      maxEvents: options.realtime?.maxEvents,
      maxBufferedBytes: options.realtime?.maxBufferedBytes,
      maxBackpressureMs: options.realtime?.maxBackpressureMs,
      sessionCacheTtlMs: options.realtime?.sessionCacheTtlMs,
      shutdownSignal: shutdownSignal.signal,
    },
  });
  httpServer.on("request", createNodeAppListener(app));

  async function apiRequest(
    path: string,
    init: { method?: string; json?: unknown; jar?: CookieJar } = {},
  ): Promise<Response> {
    const headers = new Headers();
    headers.set("origin", baseUrl);
    if (init.jar) {
      const cookieHeader = init.jar.toHeader();
      if (cookieHeader) headers.set("cookie", cookieHeader);
    }
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    const response = await fetch(`${baseUrl}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
    init.jar?.updateFrom(response);
    return response;
  }

  async function signUpUser(email: string, name: string) {
    const jar = new CookieJar();
    const response = await apiRequest("/api/auth/sign-up/email", {
      method: "POST",
      jar,
      json: { email, password: "prood-13a-password-123", name },
    });
    expect(response.status).toBe(200);
    const meResponse = await apiRequest("/api/v1/me", { jar });
    expect(meResponse.status).toBe(200);
    const me = (await meResponse.json()) as MeResponse;
    return {
      jar,
      userId: me.user.id as UserId,
      email: me.user.email,
    };
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    shutdownSignal.abort();
    await shutdownServerResources({
      server: httpServer,
      closeRealtime: () => shutdownSignal.abort(),
      closeRealtimeListener: listener ? () => listener!.close() : undefined,
      closeDb: async () => {},
      timeoutMs: 3_000,
    });
  };
  cleanups.push(close);

  return {
    baseUrl,
    auth,
    clock,
    ids,
    workUseCases,
    realtimeHub,
    sessionProbe,
    signUpUser,
    apiRequest,
    connectSse: (workspaceId, jar, sseOptions = {}) =>
      connectSseClient(
        `${baseUrl}/api/v1/workspaces/${workspaceId}/events`,
        {
          jar,
          ...sseOptions,
        },
      ),
    close,
  };
}

describe(`Stage 2 PR 13a unified worker, retention & SSE (${targetDb})`, () => {
  it("upgrades a v12 database to v13, backfills automation created_at from outbox occurred_at, and preserves parent data and foreign keys", async () => {
    const isolated = await createIsolatedDb();
    const dbV12 = isolated.openClient();
    const before = await dbV12.migrate({ targetVersion: 12 });
    expect(before.currentVersion).toBe(12);

    const ids = createSystemIdGenerator();
    const workspaceId = ids.next("wks") as WorkspaceId;
    const projectId = ids.next("prj") as ProjectId;
    const taskId = ids.next("tsk") as TaskPublicId;
    const eventId = ids.next("evt");
    const occurredAt = "2026-10-05T03:04:05.000Z";

    await dbV12.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: "v12-upgrade-ws",
        name: "V12 Upgrade Workspace",
        createdAt: occurredAt,
      });
      await repos.projects.create({
        id: projectId,
        workspaceId,
        kind: "general",
        visibility: "workspace",
        name: "V12 Project",
        description: "kept across v13",
        createdAt: occurredAt,
      });
      await repos.outbox.append({
        id: ids.next("out") as never,
        eventId: eventId as never,
        schemaVersion: 1,
        workspaceId,
        projectId,
        eventType: "task.created",
        action: "task.create",
        outcome: "succeeded",
        actorUserId: null,
        actorType: "system",
        channel: "system",
        targetType: "task",
        targetId: taskId,
        reasonCode: null,
        payload: { workspaceId, projectId },
        occurredAt,
      });
      const delivery: Delivery = {
        organization: workspaceId,
        project: projectId,
        event: eventId,
        rule: "rule-v12",
        revision: 1,
        proposal: {
          task: taskId,
          version: 1,
          fields: { statusId: null, assigneeId: null },
          origin: null,
          delegate: ids.next("usr") as UserId,
          delegation: 1,
          definition: {
            when: "manual",
            action: { field: "assigneeId", value: null },
          },
          ancestry: ["rule-v12"],
          cause: null,
        },
      };
      // Seed v12 rows using legacy pre-v26 schema column names outside uow below.
      void delivery;
    });
    const v12Delivery: Delivery = {
      organization: workspaceId,
      project: projectId,
      event: eventId,
      rule: "rule-v12",
      revision: 1,
      proposal: {
        task: taskId,
        version: 1,
        fields: { statusId: null, assigneeId: null },
        origin: null,
        delegate: ids.next("usr") as UserId,
        delegation: 1,
        definition: {
          when: "manual",
          action: { field: "assigneeId", value: null },
        },
        ancestry: ["rule-v12"],
        cause: null,
      },
    };
    await dbV12.kysely
      .insertInto("automation_deliveries" as never)
      .values({
        workspace: workspaceId,
        project: projectId,
        event: eventId,
        rule: "rule-v12",
        envelope: JSON.stringify(v12Delivery),
        token: null,
        expires: null,
        run: null,
        reason: null,
      } as never)
      .execute();
    await dbV12.kysely
      .insertInto("automation_receipts" as never)
      .values({
        workspace: workspaceId,
        run: "run-v12-1",
        event: eventId,
        rule: "rule-v12",
        result: JSON.stringify({
          input: "manual",
          workspace: workspaceId,
          project: projectId,
          event: eventId,
          rule: "rule-v12",
          run: "run-v12-1",
          revision: 1,
          task: taskId,
          field: "assigneeId",
          before: null,
          after: null,
          version: 1,
          status: "skipped",
          decision: null,
          reason: "v12 fixture",
        }),
        decision: null,
      } as never)
      .execute();
    await dbV12.kysely
      .insertInto("tasks")
      .values({
        id: taskId,
        workspace_id: workspaceId,
        project_id: projectId,
        parent_task_id: null,
        status_id: null,
        title: "V12 Task",
        description: "",
        assignee_id: null,
        created_by: null,
        due_on: null,
        completed_at: null,
        position: 0,
        created_at: occurredAt,
        updated_at: occurredAt,
      })
      .execute();
    await dbV12.close();

    const dbV13 = isolated.openClient();
    const upgrade = await dbV13.migrate();
    expect(upgrade).toEqual({ appliedVersions: [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89], currentVersion: 89 });

    const deliveryRow = await dbV13.kysely
      .selectFrom("automation_deliveries")
      .select(["event_id", "rule_id", "created_at", "run_id"])
      .where("event_id", "=", eventId)
      .where("rule_id", "=", "rule-v12")
      .executeTakeFirst();
    expect(deliveryRow?.created_at).toBe(occurredAt);
    expect(deliveryRow?.run_id).toBeNull();

    const receiptRow = await dbV13.kysely
      .selectFrom("automation_receipts")
      .select(["event_id", "rule_id", "created_at", "run_id"])
      .where("event_id", "=", eventId)
      .where("rule_id", "=", "rule-v12")
      .executeTakeFirst();
    expect(receiptRow?.created_at).toBe(occurredAt);
    expect(receiptRow?.run_id).toBe("run-v12-1");

    const workspace = await dbV13.uow.run((repos) =>
      repos.workspaces.findById(workspaceId),
    );
    const project = await dbV13.uow.run((repos) => repos.projects.findById(projectId));
    const task = await dbV13.uow.run((repos) => repos.tasks.findById(taskId));
    expect(workspace?.name).toBe("V12 Upgrade Workspace");
    expect(project?.name).toBe("V12 Project");
    expect(task?.title).toBe("V12 Task");

    // Rolling-upgrade safety: an older v12 process inserting without `created_at`
    // after v13 migration must receive a current UTC ISO-8601 timestamp instead
    // of the 1970 backfill sentinel, so retention does not purge fresh rows.
    const beforeRollingInsertMs = Date.now() - 5_000;
    const rollingEventId = ids.next("evt");
    await dbV13.kysely
      .insertInto("automation_deliveries")
      .values({
        workspace_id: workspaceId,
        project_id: projectId,
        event_id: rollingEventId,
        rule_id: "rule-rolling-v12",
        envelope_json: JSON.stringify({ proposal: { task: taskId } }),
        lease_token: null,
        lease_expires_at: null,
        run_id: null,
        reason: null,
      } as never)
      .execute();
    await dbV13.kysely
      .insertInto("automation_receipts")
      .values({
        workspace_id: workspaceId,
        run_id: "run-rolling-v12",
        event_id: rollingEventId,
        rule_id: "rule-rolling-v12",
        result_json: JSON.stringify({ status: "applied" }),
        decision: null,
      } as never)
      .execute();

    const rollingDelivery = await dbV13.kysely
      .selectFrom("automation_deliveries")
      .select(["created_at"])
      .where("event_id", "=", rollingEventId)
      .where("rule_id", "=", "rule-rolling-v12")
      .executeTakeFirst();
    const rollingReceipt = await dbV13.kysely
      .selectFrom("automation_receipts")
      .select(["created_at"])
      .where("workspace_id", "=", workspaceId)
      .where("run_id", "=", "run-rolling-v12")
      .executeTakeFirst();
    expect(rollingDelivery?.created_at).not.toBe("1970-01-01T00:00:00.000Z");
    expect(rollingReceipt?.created_at).not.toBe("1970-01-01T00:00:00.000Z");
    expect(rollingDelivery?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(rollingReceipt?.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(rollingDelivery!.created_at)).toBeGreaterThanOrEqual(
      beforeRollingInsertMs,
    );
    expect(Date.parse(rollingReceipt!.created_at)).toBeGreaterThanOrEqual(
      beforeRollingInsertMs,
    );

    const rollingPurge = createRetentionPurgeUseCase({
      uow: dbV13.uow,
      clock: { now: () => new Date() },
      windows: {
        outboxDeliveredMs: 30 * DAY_MS,
        automationUnconfirmedMs: 14 * DAY_MS,
        automationReceiptsMs: 30 * DAY_MS,
        realtimeEventsMs: 7 * DAY_MS,
      },
    });
    await rollingPurge.purge();
    const rollingDeliveryAfterPurge = await dbV13.kysely
      .selectFrom("automation_deliveries")
      .select(["event_id"])
      .where("event_id", "=", rollingEventId)
      .where("rule_id", "=", "rule-rolling-v12")
      .executeTakeFirst();
    const rollingReceiptAfterPurge = await dbV13.kysely
      .selectFrom("automation_receipts")
      .select(["run_id"])
      .where("workspace_id", "=", workspaceId)
      .where("run_id", "=", "run-rolling-v12")
      .executeTakeFirst();
    expect(rollingDeliveryAfterPurge?.event_id).toBe(rollingEventId);
    expect(rollingReceiptAfterPurge?.run_id).toBe("run-rolling-v12");

    if (targetDb === "sqlite" && isolated.sqliteFilePath) {
      await dbV13.close();
      const native = openSqliteConnection(isolated.sqliteFilePath);
      try {
        expect(native.pragma("foreign_keys", { simple: true })).toBe(1);
        expect(native.pragma("foreign_key_check")).toEqual([]);
      } finally {
        native.close();
      }
    } else if (targetDb === "postgres") {
      const idxRows = await executePostgresRaw<{ indexname: string }>(
        dbV13,
        "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'realtime_events' AND indexname = 'realtime_events_txid_idx'",
      );
      expect(idxRows.map((row) => row.indexname)).toEqual([
        "realtime_events_txid_idx",
      ]);
    }
  });

  it("delivers 25 outbox events and 12 automation deliveries exactly once with two concurrent workers and zero lease overlap", async () => {
    const isolated = await createIsolatedDb();
    const dbA = isolated.openClient();
    await dbA.migrate();
    const dbB = isolated.openClient();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(dbA, ids, { slug: "workers-ws" });
    const projectId = await seedProject(dbA, ids, workspaceId, "Workers Project");

    const outboxEventIds: string[] = [];
    const automationEventIds: string[] = [];
    await dbA.uow.run(async (repos) => {
      for (let index = 0; index < 25; index += 1) {
        const eventId = await appendOutboxEvent(repos, ids, {
          workspaceId,
          projectId,
          occurredAt: new Date(Date.parse(RETENTION_NOW) - 60_000).toISOString(),
        });
        outboxEventIds.push(eventId);
      }
      for (let index = 0; index < 12; index += 1) {
        const eventId = await appendOutboxEvent(repos, ids, {
          workspaceId,
          projectId,
          occurredAt: new Date(Date.parse(RETENTION_NOW) - 60_000).toISOString(),
        });
        automationEventIds.push(eventId);
        await enqueueAutomationDelivery(repos, ids, {
          workspaceId,
          projectId,
          eventId,
          rule: `rule-${index}`,
          createdAt: new Date(Date.parse(RETENTION_NOW) - 60_000).toISOString(),
        });
      }
    });

    const outboxDeliveries = new Map<string, number>();
    const automationDeliveries = new Map<string, number>();
    const outboxDispatcher = async (event: { eventId: string }) => {
      outboxDeliveries.set(event.eventId, (outboxDeliveries.get(event.eventId) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 2));
    };
    const automationDispatcher = async (delivery: Delivery) => {
      const key = `${delivery.event}|${delivery.rule}`;
      automationDeliveries.set(key, (automationDeliveries.get(key) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return `run_${delivery.event}_${delivery.rule}`;
    };
    const clock = { now: () => new Date(RETENTION_NOW) };
    const workerA = createProodWorker({
      uow: dbA.uow,
      workerId: "wrk_concurrent_a",
      clock,
      pollIntervalMs: 5,
      outboxBatchSize: 5,
      outboxDispatcher,
      automationDispatcher,
      onError: () => {},
    });
    const workerB = createProodWorker({
      uow: dbB.uow,
      workerId: "wrk_concurrent_b",
      clock,
      pollIntervalMs: 5,
      outboxBatchSize: 5,
      outboxDispatcher,
      automationDispatcher,
      onError: () => {},
    });

    try {
      await Promise.all([workerA.start(), workerB.start()]);
      await waitUntil(async () => {
        const metrics = await workerA.getMetrics();
        return metrics.outbox?.delivered === 37 && metrics.automation?.confirmed === 12;
      }, "two workers to drain outbox and automation queues");
    } finally {
      await Promise.all([workerA.stop(), workerB.stop()]);
    }

    expect(outboxDeliveries.size).toBe(37);
    expect([...outboxDeliveries.keys()].sort()).toEqual(
      [...outboxEventIds, ...automationEventIds].sort(),
    );
    expect([...outboxDeliveries.values()].every((count) => count === 1)).toBe(true);
    expect(automationDeliveries.size).toBe(12);
    expect([...automationDeliveries.values()].every((count) => count === 1)).toBe(true);

    const outboxRows = await dbA.kysely
      .selectFrom("outbox_events")
      .select(["id", "delivery_status", "lease_owner", "attempts"])
      .where("workspace_id", "=", workspaceId)
      .execute();
    expect(outboxRows).toHaveLength(37);
    expect(outboxRows.every((row) => row.delivery_status === "delivered")).toBe(true);
    expect(outboxRows.every((row) => row.lease_owner === null)).toBe(true);
    expect(outboxRows.every((row) => Number(row.attempts) === 1)).toBe(true);

    const deliveryRows = await dbA.kysely
      .selectFrom("automation_deliveries")
      .select(["event_id", "rule_id", "run_id", "lease_token", "lease_expires_at"])
      .where("workspace_id", "=", workspaceId)
      .execute();
    expect(deliveryRows).toHaveLength(12);
    expect(deliveryRows.every((row) => typeof row.run_id === "string" && row.run_id.length > 0)).toBe(
      true,
    );
    expect(deliveryRows.every((row) => row.lease_token === null && row.lease_expires_at === null)).toBe(true);
    expect(new Set(deliveryRows.map((row) => row.run_id)).size).toBe(12);
  }, 30_000);

  it("recovers expired outbox and automation leases left behind by a stopped worker", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "expired-lease-ws" });
    const projectId = await seedProject(db, ids, workspaceId, "Expired Lease Project");

    const outboxEventId = await db.uow.run((repos) =>
      appendOutboxEvent(repos, ids, {
        workspaceId,
        projectId,
        occurredAt: new Date(RETENTION_NOW_MS - 120_000).toISOString(),
      }),
    );
    const automationEventId = ids.next("evt");
    await db.uow.run((repos) =>
      enqueueAutomationDelivery(repos, ids, {
        workspaceId,
        projectId,
        eventId: automationEventId,
        rule: "rule-expired",
        createdAt: new Date(RETENTION_NOW_MS - 120_000).toISOString(),
      }),
    );

    const expiredAt = new Date(RETENTION_NOW_MS - 60_000).toISOString();
    await db.kysely
      .updateTable("outbox_events")
      .set({
        delivery_status: "leased",
        lease_owner: "wrk_stopped_a",
        lease_expires_at: expiredAt,
        attempts: 1,
      })
      .where("event_id", "=", outboxEventId)
      .execute();
    await db.kysely
      .updateTable("automation_deliveries")
      .set({
        lease_token: "stale-automation-token",
        lease_expires_at: expiredAt,
        run_id: null,
      })
      .where("event_id", "=", automationEventId)
      .where("rule_id", "=", "rule-expired")
      .execute();

    const outboxSeen: string[] = [];
    const automationSeen: string[] = [];
    const clock = createTestClock();
    const workerB = createProodWorker({
      uow: db.uow,
      workerId: "wrk_recovery_b",
      clock,
      outboxDispatcher: async (event) => {
        outboxSeen.push(event.eventId);
      },
      automationDispatcher: async (delivery) => {
        automationSeen.push(`${delivery.event}|${delivery.rule}`);
        return "run_recovered_1";
      },
      onError: () => {},
    });

    await expect(workerB.runOutboxBatchOnce()).resolves.toBeGreaterThan(0);
    await expect(workerB.runAutomationOnce()).resolves.toBe(true);

    expect(outboxSeen).toEqual([outboxEventId]);
    expect(automationSeen).toEqual([`${automationEventId}|rule-expired`]);

    const outboxRow = await db.kysely
      .selectFrom("outbox_events")
      .select(["delivery_status", "lease_owner", "lease_expires_at", "delivered_at"])
      .where("event_id", "=", outboxEventId)
      .executeTakeFirst();
    expect(outboxRow?.delivery_status).toBe("delivered");
    expect(outboxRow?.lease_owner).toBeNull();
    expect(outboxRow?.lease_expires_at).toBeNull();
    expect(outboxRow?.delivered_at).not.toBeNull();

    const deliveryRow = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["run_id", "lease_token", "lease_expires_at"])
      .where("event_id", "=", automationEventId)
      .where("rule_id", "=", "rule-expired")
      .executeTakeFirst();
    expect(deliveryRow?.run_id).toBe("run_recovered_1");
    expect(deliveryRow?.lease_token).toBeNull();
    expect(deliveryRow?.lease_expires_at).toBeNull();
  });

  it("marks outbox events failed after maxOutboxAttempts and exposes them only as failed backlog", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "terminal-outbox-ws" });
    const projectId = await seedProject(db, ids, workspaceId, "Terminal Outbox");
    const eventId = await db.uow.run((repos) =>
      appendOutboxEvent(repos, ids, {
        workspaceId,
        projectId,
        occurredAt: new Date(RETENTION_NOW_MS - 60_000).toISOString(),
      }),
    );

    let dispatcherCalls = 0;
    const worker = createProodWorker({
      uow: db.uow,
      clock: createTestClock(),
      maxOutboxAttempts: 2,
      retryBaseDelayMs: 0,
      maxRetryDelayMs: 0,
      outboxDispatcher: async () => {
        dispatcherCalls += 1;
        throw new Error("retraced permanent failure");
      },
      onError: () => {},
    });

    await expect(worker.runOutboxBatchOnce()).resolves.toBe(1);
    await expect(worker.runOutboxBatchOnce()).resolves.toBe(1);
    await expect(worker.runOutboxBatchOnce()).resolves.toBe(0);
    expect(dispatcherCalls).toBe(2);

    const row = await db.kysely
      .selectFrom("outbox_events")
      .select(["delivery_status", "attempts", "last_error", "lease_owner"])
      .where("event_id", "=", eventId)
      .executeTakeFirst();
    expect(row?.delivery_status).toBe("failed");
    expect(Number(row?.attempts)).toBe(2);
    expect(row?.last_error).toBe("DELIVERY_FAILED");
    expect(row?.lease_owner).toBeNull();

    const metrics = await worker.getMetrics();
    expect(metrics.counters.outboxFailed).toBe(2);
    expect(metrics.counters.outboxDelivered).toBe(0);
    expect(metrics.outbox?.failed).toBe(1);
    expect(metrics.outbox?.pending).toBe(0);
    expect(metrics.outbox?.leased).toBe(0);
  });

  it("preserves uncertain intake when restore clears a live lease before a rejection", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "restore-dispatch" });
    const projectId = await seedProject(db, ids, workspaceId, "Recovery");
    const clock = createTestClock();
    const expiry = new Date(clock.currentMs() + 60000).toISOString();
    await db.uow.run(async r => {
      await enqueueAutomationDelivery(r, ids, {
        workspaceId, projectId, eventId: ids.next("evt"), rule: "recovery", createdAt: RETENTION_NOW,
      });
      expect(await r.automation.claimAny!("before", RETENTION_NOW, expiry)).toBeTruthy();
    });
    await db.uow.run(r => r.realtimeEvents.finalizeRestore!(ids.next("epc"), RETENTION_NOW));
    await db.uow.run(async r => {
      const d = await r.automation.claimAny!("after", RETENTION_NOW, expiry);
      expect(d).toBeTruthy();
      expect(await r.automation.confirm(d!, "before", "stale", RETENTION_NOW)).toBe(false);
      expect(await r.automation.failLease!(d!, "after", "dispatch_failed:rejected", RETENTION_NOW)).toBe(true);
      expect(await r.automation.getDeliveryStats!(RETENTION_NOW)).toMatchObject({ unknown: 1, failed: 0 });
    });
  });

  it("holds unknown receipts across restarts, late rejections and retention", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "unknown" });
    const projectId = await seedProject(db, ids, workspaceId, "Unknown");
    const clock = createTestClock();
    const seed = (eventId: string) => db.uow.run(repos => enqueueAutomationDelivery(repos, ids, {
      workspaceId, projectId, eventId, rule: "delivery", createdAt: RETENTION_NOW,
    }));
    let attempts = 0;
    const send = (status?: number) => createProodWorker({
      uow: db.uow, clock, retryBaseDelayMs: 0, onError: () => {},
      automationDispatcher: async () => {
        attempts++;
        throw new DraflowDispatchError("private", { retryable: !status || status === 429, status });
      },
    }).runAutomationOnce();
    const lost = await seed("evt_lost");
    for (let i = 0; i < 9; i++) await send();
    expect(attempts).toBe(8);
    // A worker that vanishes during the final attempt leaves no retry callback.
    const crash = await seed("evt_crash");
    const claim = (token: string) => db.uow.run(r => r.automation.claim(
      workspaceId, token, clock.now().toISOString(), new Date(clock.currentMs() + 10).toISOString(),
    ));
    for (let i = 0; i < 8; i++) {
      expect(await claim("lease-" + i)).toEqual(crash);
      clock.advanceMs(11);
    }
    expect(await claim("extra")).toBeNull();
    expect(await db.uow.run(r => r.automation.confirm(crash, "lease-7", "late", clock.now().toISOString()))).toBe(false);
    expect(await db.uow.run(r => r.automation.confirm(lost, "other", "late", clock.now().toISOString()))).toBe(false);
    await seed("evt_rejected");
    await send();
    await send(422);
    await seed("evt_conflict");
    await send(409);
    await seed("evt_capacity");
    for (let i = 0; i < 8; i++) await send(429);
    expect(await db.uow.run(r => r.automation.getDeliveryStats!(RETENTION_NOW)))
      .toMatchObject({ unknown: 4, failed: 1, confirmed: 0 });
    clock.advanceMs(86400000);
    const later = clock.now().toISOString();
    expect(await db.uow.run(r => r.automation.purgeUnconfirmedBefore!(later, 100, later))).toBe(1);
    const rows = await db.kysely.selectFrom("automation_deliveries").select("reason").execute();
    expect(rows.map(r => r.reason).sort()).toEqual([
      "dispatch_unknown:conflict", "dispatch_unknown:expired", "dispatch_unknown:limit", "dispatch_unknown:rejected",
    ]);
  });

  it("defers transient automation failures, quarantines terminal failures, and never starves other deliveries", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceA = await seedWorkspace(db, ids, { slug: "transient-automation-a" });
    const workspaceB = await seedWorkspace(db, ids, { slug: "transient-automation-b" });
    const projectA = await seedProject(db, ids, workspaceA, "Transient A");
    const projectB = await seedProject(db, ids, workspaceB, "Transient B");
    const eventTerminal = "evt_000_terminal";
    const eventTransient = "evt_001_transient";
    const eventHealthy = "evt_002_healthy";
    await db.uow.run(async (repos) => {
      await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: eventTerminal,
        rule: "rule-terminal",
        createdAt: new Date(RETENTION_NOW_MS - 60_000).toISOString(),
      });
      await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: eventTransient,
        rule: "rule-transient",
        createdAt: new Date(RETENTION_NOW_MS - 50_000).toISOString(),
      });
      await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceB,
        projectId: projectB,
        eventId: eventHealthy,
        rule: "rule-healthy",
        createdAt: new Date(RETENTION_NOW_MS - 40_000).toISOString(),
      });
    });

    const clock = createTestClock();
    const workerA = createProodWorker({
      uow: db.uow,
      workerId: "wrk_automation_fail_a",
      clock,
      retryBaseDelayMs: 5_000,
      automationDispatcher: async (delivery) => {
        if (delivery.event === eventTerminal) {
          throw new DraflowDispatchError("schema rejected", {
            retryable: false,
            status: 422,
            code: "DRAFLOW_TERMINAL",
          });
        }
        if (delivery.event === eventTransient) {
          throw new DraflowDispatchError("draflow capacity 503", {
            retryable: true,
            status: 503,
            code: "DRAFLOW_RETRYABLE",
          });
        }
        return "run_healthy_ws_b";
      },
      onError: () => {},
    });

    // 1. Terminal 422 is quarantined (reason set) so it never starves later deliveries.
    await expect(workerA.runAutomationOnce()).resolves.toBe(false);
    // 2. Transient 503 is deferred via backoff (expires = now + 5s) instead of looping immediately.
    await expect(workerA.runAutomationOnce()).resolves.toBe(false);
    // 3. Healthy delivery in workspace B is claimed and confirmed immediately.
    await expect(workerA.runAutomationOnce()).resolves.toBe(true);
    // 4. Nothing else is eligible before the backoff deadline expires.
    await expect(workerA.runAutomationOnce()).resolves.toBe(false);

    const terminalRow = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["run_id", "lease_token", "lease_expires_at", "reason"])
      .where("event_id", "=", eventTerminal)
      .where("rule_id", "=", "rule-terminal")
      .executeTakeFirst();
    expect(terminalRow?.run_id).toBeNull();
    expect(terminalRow?.lease_token).toBeNull();
    expect(terminalRow?.lease_expires_at).toBeNull();
    expect(terminalRow?.reason).toContain("dispatch_failed:");

    const deferredRow = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["run_id", "lease_token", "lease_expires_at", "reason"])
      .where("event_id", "=", eventTransient)
      .where("rule_id", "=", "rule-transient")
      .executeTakeFirst();
    expect(deferredRow?.run_id).toBeNull();
    expect(deferredRow?.lease_token).toBeNull();
    expect(deferredRow?.reason).toBeNull();
    expect(deferredRow?.lease_expires_at).toBe(new Date(RETENTION_NOW_MS + 5_000).toISOString());

    const metricsBeforeRetry = await workerA.getMetrics();
    expect(metricsBeforeRetry.automation?.confirmed).toBe(1);
    expect(metricsBeforeRetry.automation?.failed).toBe(1);
    expect(metricsBeforeRetry.automation?.pending).toBe(1);

    // 5. After advancing past the retry backoff, another worker confirms the transient delivery.
    clock.advanceMs(5_000);
    const workerB = createProodWorker({
      uow: db.uow,
      workerId: "wrk_automation_success_b",
      clock,
      automationDispatcher: async () => "run_after_retry_1",
      onError: () => {},
    });
    await expect(workerB.runAutomationOnce()).resolves.toBe(true);

    const confirmed = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["run_id", "lease_token", "lease_expires_at"])
      .where("event_id", "=", eventTransient)
      .where("rule_id", "=", "rule-transient")
      .executeTakeFirst();
    expect(confirmed?.run_id).toBe("run_after_retry_1");
    expect(confirmed?.lease_token).toBeNull();
    expect(confirmed?.lease_expires_at).toBeNull();
  });
});

describe(`Stage 2 PR 13a retention windows (${targetDb})`, () => {
  it("previews all placements and recomputes expiry after reopening without deleting tasks", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "policy" });
    const a = await seedProject(db, ids, workspaceId, "A");
    const b = await seedProject(db, ids, workspaceId, "B");
    const at = "2024-02-29T12:00:00.000Z";
    const clock = createTestClock("2029-02-28T11:59:59.999Z");
    const task = ids.next("tsk");
    await db.kysely.insertInto("tasks").values({
      id: task, workspace_id: workspaceId, project_id: a, parent_task_id: null, status_id: null,
      title: "retained", description: "", assignee_id: null, created_by: null, due_on: null,
      completed_at: at, position: 0, created_at: at, updated_at: at,
    }).execute();
    await db.kysely.insertInto("task_project_placements").values({
      task_id: task, source_project_id: a, project_id: b, section_id: null, created_at: at,
    }).execute();
    const archive = (id: string, archived_at: string | null) =>
      db.kysely.updateTable("projects").set({ archived_at }).where("id", "=", id).execute();
    const preview = () => db.uow.run(r => r.retention!.preview(retentionCutoffs(clock.now())));
    await archive(a, at);
    expect((await preview()).projects).toBe(0);
    clock.advanceMs(1);
    expect(await preview()).toMatchObject({ projects: 1, tasks: 0 });
    await archive(b, at);
    expect((await preview()).tasks).toBe(1);
    clock.advanceMs(1);
    expect((await preview()).tasks).toBe(1);
    await archive(b, null);
    expect((await preview()).tasks).toBe(0);
    await archive(b, clock.now().toISOString());
    expect((await preview()).tasks).toBe(0);
    expect(await countAll(db, "tasks")).toBe(1);
    await db.close();
  });

  it("protects audit copies, persists worker health and gates transient cleanup", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "checkpoint" });
    const projectId = await seedProject(db, ids, workspaceId);
    const clock = createTestClock();
    const c = retentionCutoffs(clock.now());
    const event = await db.uow.run(r => appendOutboxEvent(r, ids, {
      workspaceId, projectId, occurredAt: c.unread,
    }));
    const uid = ids.next("usr");
    await db.kysely.insertInto("users").values({
      id: uid, display_name: "reader", email: "reader@example.test",
      disabled_at: null, tokens_valid_after: null, created_at: c.unread, updated_at: c.unread,
    }).execute();
    for (const [id, created, read] of [["old", c.unread, null], ["read", c.month, c.month],
      ["keep", c.at, null]] as const) {
      await db.kysely.insertInto("inbox_items").values({
        id, workspace_id: workspaceId, recipient_user_id: uid, kind: "mention",
        actor_user_id: null, project_id: null, task_id: null, comment_id: null, approval_id: null,
        message_id: null, reply_id: null, title: "private", body_preview: "", read_at: read,
        archived_at: null, dedupe_key: null, created_at: created,
      }).execute();
    }
    const worker = (introducedAt?: string) => createProodWorker({
      uow: db.uow, clock, workerId: "check", onError: () => {},
      ...(introducedAt ? { transientRetention: { introducedAt } } : {}),
    });
    await worker().runRetentionOnce();
    expect(await countAll(db, "retention_audit_archive")).toBe(1);
    expect(await countAll(db, "inbox_items")).toBe(3);
    const health = (await worker().getMetrics()).retention;
    expect(health.stalled).toBe(false);
    expect(health.progress?.counts.inbox).toBe(2);
    expect(JSON.stringify(health)).not.toContain("private");
    clock.advanceMs(-1);
    expect((await worker().getMetrics()).retention.stalled).toBe(true);
    clock.advanceMs(900_001);
    expect((await worker().getMetrics()).retention.stalled).toBe(true);
    await worker(c.at).runRetentionOnce();
    expect(await countAll(db, "inbox_items")).toBe(3);
    await worker(c.unread).runRetentionOnce();
    expect(await db.kysely.selectFrom("inbox_items").select("id").execute()).toEqual([{ id: "keep" }]);
    await db.kysely.updateTable("outbox_events").set({
      delivery_status: "delivered", delivered_at: c.unread, action: "mismatched",
    }).where("event_id", "=", event).execute();
    await expect(worker().runRetentionOnce()).rejects.toThrow(/archive verification/);
    expect(await countAll(db, "outbox_events")).toBe(1);
    await db.kysely.updateTable("outbox_events").set({ action: "task.create" })
      .where("event_id", "=", event).execute();
    await worker().runRetentionOnce();
    expect(await countAll(db, "outbox_events")).toBe(0);
    expect(await countAll(db, "retention_audit_archive")).toBe(1);
    clock.advanceMs(6 * 366 * DAY_MS);
    await worker(c.unread).runRetentionOnce();
    expect(await countAll(db, "retention_audit_archive")).toBe(0);
    await db.close();
  });

  it("applies custom retentionPolicy cutoffs and windows independently of defaults", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "custom-policy" });
    const now = new Date("2026-06-15T12:00:00.000Z");
    const clock = createTestClock(now.toISOString());
    const daysAgo = (days: number) =>
      new Date(now.getTime() - days * DAY_MS).toISOString();
    const policy = {
      ...DEFAULT_RETENTION_POLICY,
      archiveYears: 2,
      auditYears: 3,
      trashDays: 10,
      inboxReadDays: 5,
      inboxUnreadDays: 15,
      recentItemsDays: 7,
      outboxDeliveredDays: 5,
      realtimeEventsDays: 2,
      aiExecutionLogsDays: 32,
      aiProposalsDays: 10,
    };
    const cutoffs = retentionCutoffs(now, policy);
    const uid = ids.next("usr");
    await db.kysely.insertInto("users").values({
      id: uid,
      display_name: "Custom Policy User",
      email: "custom-policy@example.test",
      disabled_at: null,
      tokens_valid_after: null,
      created_at: daysAgo(120),
      updated_at: daysAgo(120),
    }).execute();

    // Projects: 2.5 years old expires under archiveYears=2, 1.5 years old stays.
    const expiredProj = await seedProject(db, ids, workspaceId, "Expired");
    const keptProj = await seedProject(db, ids, workspaceId, "Kept");
    await db.kysely.updateTable("projects")
      .set({ archived_at: "2023-12-01T00:00:00.000Z" })
      .where("id", "=", expiredProj).execute();
    await db.kysely.updateTable("projects")
      .set({ archived_at: "2024-12-01T00:00:00.000Z" })
      .where("id", "=", keptProj).execute();

    // Trash tasks: 11d ago expires under trashDays=10, 9d ago stays.
    const makeTask = (id: string, projectId: string, deletedAt: string | null) => ({
      id,
      workspace_id: workspaceId,
      project_id: projectId,
      parent_task_id: null,
      status_id: null,
      title: id,
      description: "",
      assignee_id: null,
      created_by: null,
      due_on: null,
      completed_at: null,
      deleted_at: deletedAt,
      position: 0,
      created_at: daysAgo(30),
      updated_at: daysAgo(30),
    });
    await db.kysely.insertInto("tasks").values([
      makeTask(ids.next("tsk"), keptProj, daysAgo(11)),
      makeTask(ids.next("tsk"), keptProj, daysAgo(9)),
    ]).execute();

    // Inbox: read 6d ago (expires under 5d), read 4d ago (kept), unread 16d ago (expires under 15d).
    const makeInbox = (id: string, createdAt: string, readAt: string | null) => ({
      id,
      workspace_id: workspaceId,
      recipient_user_id: uid,
      kind: "mention" as const,
      actor_user_id: null,
      project_id: null,
      task_id: null,
      comment_id: null,
      approval_id: null,
      message_id: null,
      reply_id: null,
      title: id,
      body_preview: "",
      read_at: readAt,
      archived_at: null,
      dedupe_key: null,
      created_at: createdAt,
    });
    await db.kysely.insertInto("inbox_items").values([
      makeInbox("inb_exp_read", daysAgo(6), daysAgo(6)),
      makeInbox("inb_keep_read", daysAgo(4), daysAgo(4)),
      makeInbox("inb_exp_unread", daysAgo(16), null),
    ]).execute();

    // Recent: 8d ago expires under 7d, 6d ago kept.
    await db.kysely.insertInto("user_recent_items").values([
      { user_id: uid, workspace_id: workspaceId, target_type: "project", target_id: expiredProj, last_opened_at: daysAgo(8) },
      { user_id: uid, workspace_id: workspaceId, target_type: "project", target_id: keptProj, last_opened_at: daysAgo(6) },
    ]).execute();

    // Outbox delivered: 6d ago purged under outboxDeliveredDays=5, 4d ago kept.
    const oldOutbox = await db.uow.run((r) => appendOutboxEvent(r, ids, {
      workspaceId,
      projectId: keptProj,
      occurredAt: "2024-01-01T00:00:00.000Z", // 2.5y old: survives auditYears=3 despite archiveYears=2
    }));
    const newOutbox = await db.uow.run((r) => appendOutboxEvent(r, ids, {
      workspaceId,
      projectId: keptProj,
      occurredAt: daysAgo(4),
    }));
    await db.kysely.updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: daysAgo(6) })
      .where("event_id", "=", oldOutbox).execute();
    await db.kysely.updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: daysAgo(4) })
      .where("event_id", "=", newOutbox).execute();

    // Audit archive: 3.5y old purged under auditYears=3 when transientRetention is enabled.
    const ancientAudit = await db.uow.run((r) => appendOutboxEvent(r, ids, {
      workspaceId,
      projectId: keptProj,
      occurredAt: "2022-12-01T00:00:00.000Z",
    }));
    await db.kysely.updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: "2022-12-01T00:00:00.000Z" })
      .where("event_id", "=", ancientAudit).execute();
    await executePostgresRaw(
      db,
      `INSERT INTO retention_audit_archive (
        event_id, schema_version, workspace_id, project_id, event_type,
        action, outcome, actor_user_id, actor_type, channel,
        target_type, target_id, reason_code, payload_json, occurred_at
      )
      SELECT
        event_id, schema_version, workspace_id, project_id, event_type,
        action, outcome, actor_user_id, actor_type, channel,
        target_type, target_id, reason_code, payload_json, occurred_at
      FROM outbox_events WHERE event_id = '${ancientAudit}'`,
    );

    // Realtime events: 3d ago purged under realtimeEventsDays=2, 1d ago kept.
    // Match the existing retention test pattern: set a historical txid so
    // parallel PostgreSQL contract transactions cannot pin xmin above the aged row.
    const oldRealtimeEventId = ids.next("evt");
    const newRealtimeEventId = ids.next("evt");
    await db.kysely.insertInto("realtime_events").values([
      {
        workspace_id: workspaceId,
        project_id: keptProj,
        event_id: oldRealtimeEventId,
        event_type: "task.updated",
        target_type: "task",
        target_id: null,
        payload_json: "{}",
        occurred_at: daysAgo(3),
        created_at: daysAgo(3),
      },
      {
        workspace_id: workspaceId,
        project_id: keptProj,
        event_id: newRealtimeEventId,
        event_type: "task.updated",
        target_type: "task",
        target_id: null,
        payload_json: "{}",
        occurred_at: daysAgo(1),
        created_at: daysAgo(1),
      },
    ]).execute();
    await db.kysely
      .updateTable("realtime_events")
      .set({ txid: "1" } as never)
      .where("event_id", "in", [oldRealtimeEventId, newRealtimeEventId])
      .execute();

    const preview = await db.uow.run((r) => r.retention!.preview(cutoffs));
    expect(preview).toMatchObject({
      projects: 1,
      trashTasks: 1,
      inbox: 2,
      recent: 1,
    });

    // AI execution logs: 33d old purged under aiExecutionLogsDays=32, 31d old kept.
    await db.kysely.insertInto("ai_execution_logs").values([
      {
        id: "ail_exp_33d",
        workspace_id: workspaceId,
        project_id: keptProj,
        actor_user_id: uid,
        purpose: "task_summary" as const,
        model: "gpt-test",
        target_type: "project" as const,
        target_id: keptProj,
        outcome: "succeeded" as const,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        estimated_cost_micros: 1,
        result_note_id: null,
        result_proposal_id: null,
        error_code: null,
        lease_expires_at: null,
        created_at: daysAgo(33),
      },
      {
        id: "ail_keep_31d",
        workspace_id: workspaceId,
        project_id: keptProj,
        actor_user_id: uid,
        purpose: "task_summary" as const,
        model: "gpt-test",
        target_type: "project" as const,
        target_id: keptProj,
        outcome: "succeeded" as const,
        prompt_tokens: 1,
        completion_tokens: 1,
        total_tokens: 2,
        estimated_cost_micros: 1,
        result_note_id: null,
        result_proposal_id: null,
        error_code: null,
        lease_expires_at: null,
        created_at: daysAgo(31),
      },
    ]).execute();

    // Fixed 30-day introduction grace MUST stay anchored to 30d even when trashDays=10.
    const graceWorker = createProodWorker({
      uow: db.uow,
      clock,
      workerId: "custom-policy-grace-worker",
      retentionPolicy: policy,
      transientRetention: { introducedAt: daysAgo(29) },
      onError: () => {},
    });
    const graceResult = await graceWorker.runRetentionOnce();
    expect(graceResult.aiExecutionLogsPurged).toBe(1);
    expect(await countAll(db, "inbox_items")).toBe(3);

    const customWorker = createProodWorker({
      uow: db.uow,
      clock,
      workerId: "custom-policy-worker",
      retentionPolicy: policy,
      transientRetention: { introducedAt: daysAgo(30) },
      onError: () => {},
    });
    const result = await customWorker.runRetentionOnce();
    expect(result.outboxDeliveredPurged).toBe(0);
    expect(graceResult.outboxDeliveredPurged).toBe(2);
    expect(graceResult.realtimeEventsPurged).toBe(1);
    expect(
      await db.kysely.selectFrom("ai_execution_logs").select("id").execute(),
    ).toEqual([{ id: "ail_keep_31d" }]);

    const remainingOutbox = await db.kysely.selectFrom("outbox_events").select("event_id").execute();
    expect(remainingOutbox).toEqual([{ event_id: newOutbox }]);

    // 2.5y old event stays in audit archive (auditYears=3); newOutbox is backfilled by checkpoint;
    // 3.5y old ancientAudit is purged under auditYears=3.
    const remainingAuditIds = (
      await executePostgresRaw<{ event_id: string }>(
        db,
        "SELECT event_id FROM retention_audit_archive",
      )
    ).map((r) => r.event_id);
    expect(remainingAuditIds).toContain(oldOutbox);
    expect(remainingAuditIds).toContain(newOutbox);
    expect(remainingAuditIds).not.toContain(ancientAudit);

    expect(await countAll(db, "realtime_events")).toBe(1);
    const remainingInbox = await db.kysely.selectFrom("inbox_items").select("id").execute();
    expect(remainingInbox).toEqual([{ id: "inb_keep_read" }]);
    expect(await countAll(db, "user_recent_items")).toBe(1);
    await db.close();
  });

  it("exposes replayBacklog, attachmentGcBacklog, and stalled recovery on /healthz and /metrics", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "metrics-exposure" });
    const projectId = await seedProject(db, ids, workspaceId, "Metrics");
    const uid = ids.next("usr");
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const clock = createTestClock(nowIso);
    const agoFromNow = (ms: number) => new Date(nowMs - ms).toISOString();

    await db.kysely.insertInto("users").values({
      id: uid,
      display_name: "Metrics User",
      email: "metrics-user@example.test",
      disabled_at: null,
      tokens_valid_after: null,
      created_at: agoFromNow(60 * DAY_MS),
      updated_at: agoFromNow(60 * DAY_MS),
    }).execute();

    // Seed expired idempotency_records and business_app_requests (relative to real DB clock).
    const oldestReplayAt = agoFromNow(3 * DAY_MS);
    await db.kysely.insertInto("idempotency_records").values({
      actor_user_id: uid,
      operation: "task.create",
      idempotency_key: "exp_key_1",
      request_fingerprint: "fp",
      workspace_id: workspaceId,
      project_id: projectId,
      target_type: "task",
      target_id: ids.next("tsk"),
      response_json: "{}",
      created_at: agoFromNow(60 * DAY_MS),
      replay_expires_at: agoFromNow(30 * DAY_MS),
      replay_retain_until: agoFromNow(2 * DAY_MS),
    }).execute();

    const appId = "app_metrics_test";
    await db.kysely.insertInto("business_apps").values({
      id: appId,
      workspace_id: workspaceId,
      display_name: "Metrics App",
      origin: "https://app.example.test",
      owner_id: uid,
      status: "active",
      operations_json: "[]",
      project_ids_json: "[]",
      version: 1,
    }).execute();
    await db.kysely.insertInto("business_app_requests").values({
      app_id: appId,
      operation: "task.create",
      key_digest: "d".repeat(64),
      fingerprint: "fp",
      requester_digest: null,
      task_id: null,
      result: "{}",
      task_version: 1,
      state: "succeeded",
      expires_at: oldestReplayAt,
    }).execute();

    // Seed 3 overdue attachment rows (one for each GC category).
    const taskId = ids.next("tsk");
    await db.kysely.insertInto("tasks").values({
      id: taskId,
      workspace_id: workspaceId,
      project_id: projectId,
      parent_task_id: null,
      status_id: null,
      title: "Attachment Host",
      description: "",
      assignee_id: null,
      created_by: null,
      due_on: null,
      completed_at: null,
      position: 0,
      created_at: agoFromNow(60 * DAY_MS),
      updated_at: agoFromNow(60 * DAY_MS),
    }).execute();
    const attDeleting = ids.next("att");
    const attDeleted = ids.next("att");
    const attUploading = ids.next("att");
    const oldestDeletedAt = agoFromNow(32 * DAY_MS);
    await db.kysely.insertInto("attachments").values([
      {
        id: attDeleting,
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/${attDeleting}`,
        filename: "del.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "a".repeat(64),
        upload_status: "deleting",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(40 * DAY_MS),
        updated_at: agoFromNow(2 * DAY_MS),
        deleted_at: agoFromNow(35 * DAY_MS),
      },
      {
        id: attDeleted,
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/${attDeleted}`,
        filename: "soft.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "b".repeat(64),
        upload_status: "ready",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(40 * DAY_MS),
        updated_at: oldestDeletedAt,
        deleted_at: oldestDeletedAt,
      },
      {
        id: attUploading,
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/${attUploading}`,
        filename: "up.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "c".repeat(64),
        upload_status: "uploading",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(2 * DAY_MS),
        updated_at: agoFromNow(2 * DAY_MS),
        deleted_at: null,
      },
      // Retained controls (must NOT be counted as overdue)
      {
        id: ids.next("att"),
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/keep-active`,
        filename: "active.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "d".repeat(64),
        upload_status: "ready",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(60 * DAY_MS),
        updated_at: agoFromNow(60 * DAY_MS),
        deleted_at: null,
      },
      {
        id: ids.next("att"),
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/keep-soft`,
        filename: "soft-recent.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "e".repeat(64),
        upload_status: "ready",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(20 * DAY_MS),
        updated_at: agoFromNow(10 * DAY_MS),
        deleted_at: agoFromNow(10 * DAY_MS),
      },
      {
        id: ids.next("att"),
        workspace_id: workspaceId,
        project_id: projectId,
        owner_type: "task",
        owner_id: taskId,
        storage_key: `ws/${workspaceId}/keep-uploading`,
        filename: "up-recent.bin",
        declared_mime: "application/octet-stream",
        verified_mime: "application/octet-stream",
        is_inline_image: 0,
        size_bytes: 1,
        sha256: "f".repeat(64),
        upload_status: "uploading",
        version: 1,
        uploaded_by: uid,
        idempotency_actor_id: null,
        idempotency_key: null,
        created_at: agoFromNow(10 * 60_000),
        updated_at: agoFromNow(10 * 60_000),
        deleted_at: null,
      },
    ]).execute();

    const deletedKeys: string[] = [];
    const fakeStorage: AttachmentStoragePort = {
      backend: "memory",
      put: async () => {},
      get: async () => null,
      delete: async (key) => {
        deletedKeys.push(key);
        return true;
      },
      list: async function* () {},
    };

    const worker = createProodWorker({
      uow: db.uow,
      clock,
      workerId: "metrics-worker",
      pollIntervalMs: 3_600_000,
      retentionIntervalMs: 3_600_000,
      schedulesEnabled: false,
      approvalExpiryEnabled: false,
      dueSoonEnabled: false,
      attachmentStorage: fakeStorage,
      onError: () => {},
    });
    await worker.start();
    const metricsServer = await startWorkerMetricsServer({ worker, port: 0 });
    try {
      const initialMetrics = await (await fetch(`${metricsServer.url}/metrics`)).json() as {
        retention: {
          stalled: boolean;
          policy: { archiveYears: number; trashDays: number };
          replayBacklog: { count: number; oldest: string | null };
          attachmentGcBacklog: {
            overdueDeleting: number;
            overdueExpiredDeleted: number;
            overdueExpiredUploading: number;
            oldestOverdueAt: string | null;
          };
        };
      };
      expect(initialMetrics.retention.stalled).toBe(true);
      expect(initialMetrics.retention.policy).toMatchObject({
        archiveYears: 5,
        trashDays: 30,
      });
      expect(initialMetrics.retention.replayBacklog).toEqual({
        count: 2,
        oldest: oldestReplayAt,
      });
      expect(initialMetrics.retention.attachmentGcBacklog).toEqual({
        overdueDeleting: 1,
        overdueExpiredDeleted: 1,
        overdueExpiredUploading: 1,
        oldestOverdueAt: oldestDeletedAt,
      });

      // Advance clock 15m -> /healthz reports stalled=true while remaining HTTP 200.
      clock.advanceMs(15 * 60_000);
      const healthRes = await fetch(`${metricsServer.url}/healthz`);
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json() as {
        ok: boolean;
        retention: { enabled: boolean; stalled: boolean };
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.retention).toMatchObject({ enabled: true, stalled: true });

      // Run retention -> drains replay backlog, purges overdue attachments, clears stalled.
      await worker.runRetentionOnce();
      const afterMetrics = await (await fetch(`${metricsServer.url}/metrics`)).json() as {
        retention: {
          stalled: boolean;
          replayBacklog: { count: number; oldest: string | null };
          attachmentGcBacklog: {
            overdueDeleting: number;
            overdueExpiredDeleted: number;
            overdueExpiredUploading: number;
            oldestOverdueAt: string | null;
          };
          lastAttachmentGc: { deletingPurged: number } | null;
        };
      };
      expect(afterMetrics.retention.stalled).toBe(false);
      expect(afterMetrics.retention.replayBacklog).toEqual({ count: 0, oldest: null });
      expect(afterMetrics.retention.attachmentGcBacklog).toEqual({
        overdueDeleting: 0,
        overdueExpiredDeleted: 0,
        overdueExpiredUploading: 0,
        oldestOverdueAt: null,
      });
      expect(afterMetrics.retention.lastAttachmentGc?.deletingPurged).toBe(3);
      expect(deletedKeys.sort()).toEqual([
        `ws/${workspaceId}/${attDeleted}`,
        `ws/${workspaceId}/${attDeleting}`,
        `ws/${workspaceId}/${attUploading}`,
      ].sort());

      const survivingStorageKeys = (
        await db.kysely
          .selectFrom("attachments")
          .select("storage_key")
          .execute()
      ).map((row) => row.storage_key).sort();
      expect(survivingStorageKeys).toEqual([
        `ws/${workspaceId}/keep-active`,
        `ws/${workspaceId}/keep-soft`,
        `ws/${workspaceId}/keep-uploading`,
      ]);

      if (db.driver === "sqlite") {
        const compiled = buildAttachmentGcBacklogQuery("sqlite", {
          deletingBefore: agoFromNow(DAY_MS),
          deletedReadyBefore: agoFromNow(31 * DAY_MS),
          uploadingBefore: agoFromNow(DAY_MS + 3_600_000),
        }).compile(db.kysely);
        const plan = await executePostgresRaw<{ detail: string }>(
          db,
          `EXPLAIN QUERY PLAN ${compiled.sql}`,
          [...compiled.parameters],
        );
        const details = plan.map((r) => r.detail).join(" ");
        expect(details).toContain("attachments_deleted_idx");
        expect(details).not.toMatch(/\bSCAN attachments\b/);
      }

      const healthRecovered = await (await fetch(`${metricsServer.url}/healthz`)).json() as {
        ok: boolean;
        retention: { stalled: boolean };
      };
      expect(healthRecovered.ok).toBe(true);
      expect(healthRecovered.retention.stalled).toBe(false);
    } finally {
      await metricsServer.close();
      await worker.stop();
      await db.close();
    }
  });

  it("purges each independent retention window without FK violations, early receipt loss, or cross-tenant interference, including a 220-row SQLite chunk", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();

    const workspaceA = await seedWorkspace(db, ids, { slug: "retention-a" });
    const workspaceB = await seedWorkspace(db, ids, { slug: "retention-b" });
    const projectA = await seedProject(db, ids, workspaceA, "Retention A");
    const projectB = await seedProject(db, ids, workspaceB, "Retention B");

    const seeded = await db.uow.run(async (repos) => {
      const oldDeliveredA = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        occurredAt: OLD,
      });
      const inWindowDeliveredA = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        occurredAt: OUTBOX_IN_WINDOW,
      });
      const oldPendingA = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        occurredAt: OLD,
      });
      const oldFailedA = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        occurredAt: OLD,
      });
      const oldDeliveredB = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceB,
        projectId: projectB,
        occurredAt: OLD,
      });
      const keepReceiptOutboxA = await appendOutboxEvent(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        occurredAt: OLD,
      });

      const unconfirmedOld = await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: "evt-retention-unconfirmed-old",
        rule: "rule-old-pending",
        createdAt: OLD,
      });
      const unconfirmedRecent = await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: "evt-retention-unconfirmed-recent",
        rule: "rule-recent-pending",
        createdAt: OUTBOX_IN_WINDOW,
      });
      const keepReceiptDelivery = await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: keepReceiptOutboxA,
        rule: "rule-keep-receipt",
        createdAt: OLD,
      });
      const oldReceiptDelivery = await enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: "evt-retention-old-receipt",
        rule: "rule-old-receipt",
        createdAt: OLD,
      });

      await repos.automation.firstCheck(
        unconfirmedOld,
        "run-old-unconfirmed",
        "applied",
      );
      await repos.automation.firstCheck(
        keepReceiptDelivery,
        "run-keep-receipt",
        "applied",
      );
      await repos.automation.firstCheck(
        oldReceiptDelivery,
        "run-old-receipt",
        "applied",
      );
      await repos.automation.record(
        {
          input: "manual",
          workspace: workspaceA,
          project: projectA,
          event: keepReceiptDelivery.event,
          rule: keepReceiptDelivery.rule,
          run: "run-keep-receipt",
          revision: 1,
          task: keepReceiptDelivery.proposal.task,
          field: "assigneeId",
          before: null,
          after: null,
          version: 1,
          status: "applied",
          decision: null,
          reason: "recent receipt",
        } as never,
        RECENT,
      );
      await repos.automation.record(
        {
          input: "manual",
          workspace: workspaceA,
          project: projectA,
          event: oldReceiptDelivery.event,
          rule: oldReceiptDelivery.rule,
          run: "run-old-receipt",
          revision: 1,
          task: oldReceiptDelivery.proposal.task,
          field: "assigneeId",
          before: null,
          after: null,
          version: 1,
          status: "applied",
          decision: null,
          reason: "old receipt",
        } as never,
        OLD,
      );

      const realtimeOldA = ids.next("evt");
      const realtimeNewA = ids.next("evt");
      const realtimeOldB = ids.next("evt");
      const realtimeNewB = ids.next("evt");
      for (const entry of [
        { workspaceId: workspaceA, eventId: realtimeOldA, createdAt: REALTIME_OLD },
        { workspaceId: workspaceA, eventId: realtimeNewA, createdAt: RECENT },
        { workspaceId: workspaceB, eventId: realtimeOldB, createdAt: REALTIME_OLD },
        { workspaceId: workspaceB, eventId: realtimeNewB, createdAt: RECENT },
      ]) {
        await repos.realtimeEvents.append({
          workspaceId: entry.workspaceId,
          projectId: null,
          eventId: entry.eventId as never,
          eventType: "workspace.settings.updated",
          targetType: "workspace",
          targetId: entry.workspaceId,
          payload: {},
          occurredAt: entry.createdAt,
          createdAt: entry.createdAt,
        });
      }

      return {
        oldDeliveredA,
        inWindowDeliveredA,
        oldPendingA,
        oldFailedA,
        oldDeliveredB,
        keepReceiptOutboxA,
        realtimeOldA,
        realtimeNewA,
        realtimeOldB,
        realtimeNewB,
      };
    });

    await db.kysely
      .updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: OLD })
      .where("event_id", "in", [
        seeded.oldDeliveredA,
        seeded.oldDeliveredB,
        seeded.keepReceiptOutboxA,
      ])
      .execute();
    await db.kysely
      .updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: OUTBOX_IN_WINDOW })
      .where("event_id", "=", seeded.inWindowDeliveredA)
      .execute();
    await db.kysely
      .updateTable("outbox_events")
      .set({
        delivery_status: "failed",
        last_error: "permanent",
      })
      .where("event_id", "=", seeded.oldFailedA)
      .execute();
    await db.kysely
      .updateTable("automation_deliveries")
      .set({ run_id: "run-keep-receipt" })
      .where("event_id", "=", seeded.keepReceiptOutboxA)
      .where("rule_id", "=", "rule-keep-receipt")
      .execute();
    await db.kysely
      .updateTable("automation_deliveries")
      .set({ run_id: "run-old-receipt" })
      .where("event_id", "=", "evt-retention-old-receipt")
      .where("rule_id", "=", "rule-old-receipt")
      .execute();

    // Age the realtime rows explicitly. PostgreSQL pruning deliberately waits
    // for `txid < pg_snapshot_xmin(pg_current_snapshot())`; parallel contract
    // files can hold older xmin values, so a low historical txid models an
    // already-aged row without depending on the surrounding transaction mix.
    await db.kysely
      .updateTable("realtime_events")
      .set({ txid: "1" } as never)
      .where("event_id", "in", [seeded.realtimeOldA, seeded.realtimeOldB])
      .execute();

    const purge = createRetentionPurgeUseCase({
      uow: db.uow,
      clock: createTestClock(),
      windows: {
        outboxDeliveredMs: 30 * DAY_MS,
        automationUnconfirmedMs: 14 * DAY_MS,
        automationReceiptsMs: 60 * DAY_MS,
        realtimeEventsMs: 7 * DAY_MS,
      },
    });

    const result = await purge.purge({ nowIso: RETENTION_NOW });
    expect(result).toEqual({
      nowIso: RETENTION_NOW,
      outboxDeliveredPurged: 3,
      automationDeliveriesPurged: 1,
      automationReceipts: {
        deletedReceipts: 1,
        deletedChecks: 1,
        deletedDeliveries: 1,
      },
      realtimeEventsPurged: 2,
      emailNotificationsPurged: 0,
      scheduledJobRunsPurged: 0,
      aiExecutionLogsPurged: 0,
      aiProposalsPurged: 0,
      csvExportJobsPurged: 0,
    });

    const remainingOutbox = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_id", "delivery_status"])
      .where("workspace_id", "in", [workspaceA, workspaceB])
      .execute();
    expect(remainingOutbox.map((row) => row.event_id).sort()).toEqual(
      [
        seeded.inWindowDeliveredA,
        seeded.oldPendingA,
        seeded.oldFailedA,
      ].sort(),
    );
    const pending = remainingOutbox.find(
      (row) => row.event_id === seeded.oldPendingA,
    );
    const failed = remainingOutbox.find(
      (row) => row.event_id === seeded.oldFailedA,
    );
    expect(pending?.delivery_status).toBe("pending");
    expect(failed?.delivery_status).toBe("failed");

    const remainingDeliveries = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["event_id", "rule_id", "run_id"])
      .where("workspace_id", "=", workspaceA)
      .execute();
    expect(remainingDeliveries.map((row) => row.event_id).sort()).toEqual(
      [
        "evt-retention-unconfirmed-recent",
        seeded.keepReceiptOutboxA,
      ].sort(),
    );
    expect(
      remainingDeliveries.find((row) => row.event_id === seeded.keepReceiptOutboxA)?.run_id,
    ).toBe("run-keep-receipt");

    const receiptAfterOutboxPurge = await db.uow.run(async (repos) => ({
      operationRun: await repos.automation.operationRun(
        seeded.keepReceiptOutboxA,
        "rule-keep-receipt",
      ),
      confirmed: await repos.automation.confirmed(
        workspaceA,
        seeded.keepReceiptOutboxA,
        "rule-keep-receipt",
      ),
      receipt: await repos.automation.receipt(workspaceA, "run-keep-receipt"),
    }));
    expect(receiptAfterOutboxPurge.operationRun).toBe("run-keep-receipt");
    expect(receiptAfterOutboxPurge.confirmed).toBe("run-keep-receipt");
    expect(receiptAfterOutboxPurge.receipt).not.toBeNull();

    const oldReceipt = await db.kysely
      .selectFrom("automation_receipts")
      .select(["run_id"])
      .where("run_id", "in", ["run-old-receipt", "run-keep-receipt"])
      .execute();
    expect(oldReceipt.map((row) => row.run_id)).toEqual(["run-keep-receipt"]);

    const checks = await db.kysely
      .selectFrom("automation_checks")
      .select(["event_id", "run_id"])
      .where("event_id", "in", [
        "evt-retention-unconfirmed-old",
        "evt-retention-old-receipt",
        seeded.keepReceiptOutboxA,
      ])
      .execute();
    expect(checks).toHaveLength(1);
    expect(checks[0]?.run_id).toBe("run-keep-receipt");

    const remainingRealtime = await db.kysely
      .selectFrom("realtime_events")
      .select(["event_id", "workspace_id", "created_at"])
      .where("workspace_id", "in", [workspaceA, workspaceB])
      .execute();
    expect(new Set(remainingRealtime.map((row) => row.event_id))).toEqual(
      new Set([seeded.realtimeNewA, seeded.realtimeNewB]),
    );
    expect(
      remainingRealtime.every((row) => row.created_at === RECENT),
    ).toBe(true);

    // 220 expired unconfirmed deliveries must be purged through the bounded
    // (event, rule) chunks without tripping SQLite's 999 variable limit.
    const chunkEventCount = 220;
    const chunkEnvelope = JSON.stringify({ proposal: { task: "tsk_chunk" } });
    for (let start = 0; start < chunkEventCount; start += 40) {
      const end = Math.min(chunkEventCount, start + 40);
      const deliveries = Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        return {
          workspace_id: workspaceA,
          project_id: projectA,
          event_id: `evt-chunk-${index}`,
          rule_id: "rule-chunk",
          envelope_json: chunkEnvelope,
          lease_token: null,
          lease_expires_at: null,
          run_id: null,
          reason: null,
          created_at: OLD,
        };
      });
      await db.kysely
        .insertInto("automation_deliveries")
        .values(deliveries as never)
        .execute();
      const checksForChunk = Array.from({ length: end - start }, (_, offset) => {
        const index = start + offset;
        return {
          event_id: `evt-chunk-${index}`,
          rule_id: "rule-chunk",
          run_id: `run-chunk-${index}`,
          status: "applied",
        };
      });
      await db.kysely
        .insertInto("automation_checks")
        .values(checksForChunk)
        .execute();
    }

    const chunkResult = await purge.purge({ nowIso: RETENTION_NOW });
    expect(chunkResult.automationDeliveriesPurged).toBe(chunkEventCount);
    expect(chunkResult.automationReceipts).toEqual({
      deletedReceipts: 0,
      deletedChecks: 0,
      deletedDeliveries: 0,
    });
    expect(chunkResult.outboxDeliveredPurged).toBe(0);
    expect(chunkResult.realtimeEventsPurged).toBe(0);

    const chunkDeliveries = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["event_id"])
      .where("rule_id", "=", "rule-chunk")
      .execute();
    expect(chunkDeliveries).toEqual([]);
    const chunkChecks = await db.kysely
      .selectFrom("automation_checks")
      .select(["event_id"])
      .where("rule_id", "=", "rule-chunk")
      .execute();
    expect(chunkChecks).toEqual([]);

    // Active unexpired leases on aged unconfirmed deliveries must never be purged
    // while dispatch is in flight; once the lease expires, retention can purge them.
    await db.uow.run((repos) =>
      enqueueAutomationDelivery(repos, ids, {
        workspaceId: workspaceA,
        projectId: projectA,
        eventId: "evt-active-lease-aged",
        rule: "rule-active-lease",
        createdAt: OLD,
      }),
    );
    await db.kysely
      .updateTable("automation_deliveries")
      .set({
        lease_token: "active-lease-token",
        lease_expires_at: new Date(RETENTION_NOW_MS + 60_000).toISOString(),
      })
      .where("event_id", "=", "evt-active-lease-aged")
      .where("rule_id", "=", "rule-active-lease")
      .execute();

    const duringLeasePurge = await purge.purge({ nowIso: RETENTION_NOW });
    expect(duringLeasePurge.automationDeliveriesPurged).toBe(0);
    const stillLeased = await db.kysely
      .selectFrom("automation_deliveries")
      .select(["lease_token"])
      .where("event_id", "=", "evt-active-lease-aged")
      .where("rule_id", "=", "rule-active-lease")
      .executeTakeFirst();
    expect(stillLeased?.lease_token).toBe("active-lease-token");

    const afterLeaseExpiryPurge = await purge.purge({
      nowIso: new Date(RETENTION_NOW_MS + 120_000).toISOString(),
    });
    expect(afterLeaseExpiryPurge.automationDeliveriesPurged).toBe(1);

    if (targetDb === "sqlite" && isolated.sqliteFilePath) {
      await db.close();
      const native = openSqliteConnection(isolated.sqliteFilePath);
      try {
        expect(native.pragma("foreign_key_check")).toEqual([]);
      } finally {
        native.close();
      }
    }
  }, 30_000);
});

describe(`Stage 2 PR 13a read-only reads & restore guards (${targetDb})`, () => {
  it("rejects writes inside runReadOnly and skips the SQLite event-body query when MAX(seq) is unchanged", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = await seedWorkspace(db, ids, { slug: "readonly-ws" });

    const rejected: unknown[] = [];
    try {
      await db.uow.runReadOnly!((repos) =>
        repos.workspaces.create({
          id: ids.next("wks") as WorkspaceId,
          slug: "should-not-exist",
          name: "Rejected",
          createdAt: RETENTION_NOW,
        }),
      );
    } catch (error) {
      rejected.push(error);
    }
    try {
      await db.uow.runReadOnly!((repos) =>
        appendOutboxEvent(repos, ids, {
          workspaceId,
          projectId: ids.next("prj") as ProjectId,
          occurredAt: RETENTION_NOW,
        }),
      );
    } catch (error) {
      rejected.push(error);
    }
    expect(rejected).toHaveLength(2);
    expect(rejected.every((error) => isPersistenceError(error))).toBe(true);

    const workspaceRows = await db.kysely
      .selectFrom("workspaces")
      .select(["slug"])
      .execute();
    expect(workspaceRows.map((row) => row.slug)).toEqual(["readonly-ws"]);
    expect(await countAll(db, "outbox_events")).toBe(0);

    if (targetDb === "sqlite") {
      const userId = ids.next("usr") as UserId;
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: userId,
          email: "head-probe@example.com",
          displayName: "Head Probe",
          createdAt: RETENTION_NOW,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId,
          userId,
          role: "admin",
          createdAt: RETENTION_NOW,
        });
      });

      let listAfterPositionCalls = 0;
      const instrument = (repos: TransactionRepositories): TransactionRepositories => ({
        ...repos,
        realtimeEvents: {
          ...repos.realtimeEvents,
          listAfterPosition: async (input) => {
            listAfterPositionCalls += 1;
            return repos.realtimeEvents.listAfterPosition(input);
          },
        },
      });
      const baseUow = db.uow;
      const baseRunReadOnly = baseUow.runReadOnly?.bind(baseUow);
      const instrumentedUow: UnitOfWork = {
        run: (fn) => baseUow.run((repos) => fn(instrument(repos))),
        runReadOnly: baseRunReadOnly
          ? (fn) => baseRunReadOnly((repos) => fn(instrument(repos)))
          : undefined,
      };
      const realtimeUseCases = createRealtimeUseCases({
        uow: instrumentedUow,
        clock: createTestClock(),
        idGenerator: ids,
      });
      const actor = {
        userId,
        actorType: "user" as const,
        channel: "web" as const,
      };

      const open = await realtimeUseCases.openSubscription(actor, workspaceId);
      expect(open.ok).toBe(true);
      if (!open.ok) throw new Error("unreachable");

      const unchanged = await realtimeUseCases.pollSubscription(
        actor,
        workspaceId,
        open.parsedCursor,
      );
      expect(unchanged.status).toBe("ok");
      if (unchanged.status !== "ok") throw new Error("unreachable");
      expect(unchanged.items).toEqual([]);
      expect(listAfterPositionCalls).toBe(0);

      await db.uow.run((repos) =>
        repos.realtimeEvents.append({
          workspaceId,
          projectId: null,
          eventId: ids.next("evt") as never,
          eventType: "workspace.settings.updated",
          targetType: "workspace",
          targetId: workspaceId,
          payload: {},
          occurredAt: RECENT,
          createdAt: RECENT,
        }),
      );

      const changed = await realtimeUseCases.pollSubscription(
        actor,
        workspaceId,
        open.parsedCursor,
      );
      expect(changed.status).toBe("ok");
      if (changed.status !== "ok") throw new Error("unreachable");
      expect(changed.items).toHaveLength(1);
      expect(changed.items[0]?.eventType).toBe("workspace.settings.updated");
      expect(listAfterPositionCalls).toBe(1);

      // Snapshot consistency check: inside a single runReadOnly (BEGIN DEFERRED),
      // a concurrent prune committed on another connection must not change what
      // subsequent queries in the same read callback observe.
      const writerDb = isolated.openClient();
      const snapshotEvents = await db.uow.runReadOnly!(async (repos) => {
        const beforePrune = await repos.realtimeEvents.readSnapshotState(workspaceId);
        await writerDb.uow.run((writeRepos) =>
          writeRepos.realtimeEvents.prune({
            keepLast: 0,
            nowIso: RETENTION_NOW,
          }),
        );
        const afterPrune = await repos.realtimeEvents.listAfterPosition({
          workspaceId,
          watermarkTxid: "0",
          watermarkSeq: 0,
          pendingTxids: [],
          limit: 10,
        });
        return {
          beforePrunedSeq: beforePrune.retention.prunedThroughSeq,
          afterPrunedSeq: afterPrune.snapshot.retention.prunedThroughSeq,
          eventCount: afterPrune.events.length,
        };
      });
      expect(snapshotEvents.beforePrunedSeq).toBe(0);
      expect(snapshotEvents.afterPrunedSeq).toBe(0);
      expect(snapshotEvents.eventCount).toBe(1);
    }
  });

  it("runs restore finalize with exit code 0, clears realtime history, rotates the epoch, and forces resync for old and rewound cursors", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    const ids = createSystemIdGenerator();
    const userId = ids.next("usr") as UserId;
    await db.uow.run((repos) =>
      repos.users.create({
        id: userId,
        email: "restore-user@example.com",
        displayName: "Restore User",
        createdAt: RETENTION_NOW,
      }),
    );
    const workspaceId = await seedWorkspace(db, ids, {
      slug: "restore-ws",
      user: { userId },
    });
    await db.uow.run((repos) =>
      repos.realtimeEvents.append({
        workspaceId,
        projectId: null,
        eventId: ids.next("evt") as never,
        eventType: "workspace.settings.updated",
        targetType: "workspace",
        targetId: workspaceId,
        payload: {},
        occurredAt: RECENT,
        createdAt: RECENT,
      }),
    );

    const clock = createTestClock();
    const realtimeUseCases = createRealtimeUseCases({
      uow: db.uow,
      clock,
      idGenerator: ids,
    });
    const actor = {
      userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const open = await realtimeUseCases.openSubscription(actor, workspaceId);
    expect(open.ok).toBe(true);
    if (!open.ok) throw new Error("unreachable");
    const oldCursor = open.parsedCursor;

    const lines: string[] = [];
    const exitCode = await runJournaledRestoreCli(["restore", "finalize"], {
      db,
      clock,
      writeLine: (line) => lines.push(line),
    });
    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    const output = JSON.parse(lines[0]!) as {
      restored: boolean;
      epoch: string;
      driver: string;
    };
    expect(output.restored).toBe(true);
    expect(output.epoch).toMatch(/^epc_/);
    expect(output.driver).toBe(targetDb);

    expect(await countAll(db, "realtime_events")).toBe(0);
    const snapshot = await db.uow.run((repos) =>
      repos.realtimeEvents.readSnapshotState(workspaceId),
    );
    expect(snapshot.retention.epoch).toBe(output.epoch);
    expect(snapshot.retention.epoch).not.toBe(oldCursor.epoch);

    const oldPoll = await realtimeUseCases.pollSubscription(
      actor,
      workspaceId,
      oldCursor,
    );
    expect(oldPoll.status).toBe("resync");
    if (oldPoll.status !== "resync") throw new Error("unreachable");
    expect(oldPoll.reason).toBe("cursor_expired");
    expect(oldPoll.parsedCursor.epoch).toBe(output.epoch);

    if (targetDb === "sqlite") {
      const rewoundCursor = {
        driver: "sqlite" as const,
        epoch: output.epoch,
        workspaceId,
        watermarkTxid: 0n,
        watermarkSeq: snapshot.maxSeq + 5,
        pending: [],
      };
      const rewoundPoll = await realtimeUseCases.pollSubscription(
        actor,
        workspaceId,
        rewoundCursor,
      );
      expect(rewoundPoll.status).toBe("resync");
      if (rewoundPoll.status !== "resync") throw new Error("unreachable");
      expect(rewoundPoll.reason).toBe("cursor_expired");
      expect(rewoundPoll.parsedCursor.watermarkSeq).toBe(snapshot.maxSeq);
      expect(
        buildInitialCursor(workspaceId, snapshot).watermarkSeq,
      ).toBe(snapshot.maxSeq);
      expect(encodeRealtimeCursor(rewoundPoll.parsedCursor)).toContain("v2:sq:");
    }
  });
});

describe(`Stage 2 PR 13a SSE session cache, LISTEN/NOTIFY & txid guards (${targetDb})`, () => {
  it("caches SSE session revalidation, then revokes on TTL expiry, membership removal, and user disable", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestServer(db, isolated, {
      trackSessions: true,
      realtime: {
        pollIntervalMs: 80,
        sessionCacheTtlMs: 900,
      },
    });

    const alice = await server.signUpUser("cache-alice@example.com", "Cache Alice");
    const workspaceId = await seedWorkspace(db, server.ids, {
      slug: "session-cache-ws",
      user: { userId: alice.userId },
    });

    const outsider = await server.signUpUser("cache-outsider@example.com", "Cache Outsider");
    const denied = await server.apiRequest(`/api/v1/workspaces/${workspaceId}/events`, { jar: outsider.jar });
    expect(denied.status).toBe(403);
    expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "realtime.subscribe.denied" && e.targetId === workspaceId))
      .toEqual([expect.objectContaining({ actorUserId: outsider.userId, outcome: "denied", reasonCode: "FORBIDDEN" })]);

    const aliceSse = await server.connectSse(workspaceId, alice.jar);
    expect(aliceSse.status).toBe(200);
    await aliceSse.waitForFrame((frame) => frame.event === "ready", "alice ready");

    await new Promise((resolve) => setTimeout(resolve, 250));
    const cachedCalls = server.sessionProbe.count;
    expect(cachedCalls).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.sessionProbe.count).toBe(cachedCalls);

    await db.uow.run((repos) =>
      repos.memberships.deleteByWorkspaceAndUser(workspaceId, alice.userId),
    );
    await aliceSse.waitForFrame(
      (frame) => frame.event === "revoked",
      "membership removal revoked",
      4_000,
    );
    await aliceSse.waitUntilClosed(4_000);

    const bob = await server.signUpUser("cache-bob@example.com", "Cache Bob");
    const bobWorkspace = await seedWorkspace(db, server.ids, {
      slug: "session-ttl-ws",
      user: { userId: bob.userId },
    });
    const bobSse = await server.connectSse(bobWorkspace, bob.jar);
    expect(bobSse.status).toBe(200);
    await bobSse.waitForFrame((frame) => frame.event === "ready", "bob ready");

    const callsBeforeSessionDelete = server.sessionProbe.count;
    await db.kysely.deleteFrom("auth_session").execute();
    await bobSse.waitForFrame(
      (frame) => frame.event === "revoked",
      "session TTL expiry revoked",
      6_000,
    );
    await bobSse.waitUntilClosed(6_000);
    expect(server.sessionProbe.count).toBeGreaterThan(callsBeforeSessionDelete);

    const carol = await server.signUpUser("cache-carol@example.com", "Cache Carol");
    const carolWorkspace = await seedWorkspace(db, server.ids, {
      slug: "session-disabled-ws",
      user: { userId: carol.userId },
    });
    const carolSse = await server.connectSse(carolWorkspace, carol.jar);
    expect(carolSse.status).toBe(200);
    await carolSse.waitForFrame((frame) => frame.event === "ready", "carol ready");
    await db.uow.run((repos) =>
      repos.users.setDisabled(carol.userId, RETENTION_NOW, RETENTION_NOW),
    );
    await carolSse.waitForFrame(
      (frame) => frame.event === "revoked",
      "disabled user revoked",
      4_000,
    );
    await carolSse.waitUntilClosed(4_000);
  }, 30_000);

  it.runIf(targetDb === "postgres")(
    "wakes a 10s-poll SSE stream via PostgreSQL LISTEN/NOTIFY within 2 seconds from a separate connection",
    async () => {
      const isolated = await createIsolatedDb();
      const db = isolated.openClient();
      await db.migrate();
      await enableExampleDomainSignups(db);
      const server = await startTestServer(db, isolated, {
        postgresListener: true,
        realtime: {
          pollIntervalMs: 10_000,
          sessionCacheTtlMs: 0,
        },
      });

      const alice = await server.signUpUser("listen-alice@example.com", "Listen Alice");
      const workspaceId = await seedWorkspace(db, server.ids, {
        slug: "listen-ws",
        user: { userId: alice.userId },
      });
      const projectResponse = await server.apiRequest(
        `/api/v1/workspaces/${workspaceId}/projects`,
        {
          method: "POST",
          jar: alice.jar,
          json: { name: "LISTEN Project", visibility: "workspace" },
        },
      );
      expect(projectResponse.status).toBe(201);
      const project = ((await projectResponse.json()) as ProjectResponse).project;

      const sse = await server.connectSse(workspaceId, alice.jar);
      expect(sse.status).toBe(200);
      await sse.waitForFrame((frame) => frame.event === "ready", "listen ready");

      const db2 = isolated.openClient();
      const writer = createWorkUseCases({
        uow: db2.uow,
        idGenerator: createSystemIdGenerator(),
        clock: server.clock,
      });
      const actor = {
        userId: alice.userId,
        actorType: "user" as const,
        channel: "web" as const,
      };

      const createStarted = performance.now();
      const created = await writer.createTask(actor, project.id, {
        title: "LISTEN-created task",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("unreachable");
      const createdFrame = await sse.waitForFrame(
        (frame) =>
          frame.event === "change" &&
          (frame.data as RealtimeChangeEventDto).taskId === created.data.task.id &&
          (frame.data as RealtimeChangeEventDto).eventType === "task.created",
        "LISTEN create change",
        2_000,
      );
      const createElapsed = performance.now() - createStarted;
      expect(createElapsed).toBeLessThanOrEqual(2_000);
      expect(
        (createdFrame.data as RealtimeChangeEventDto).contractVersion,
      ).toBe(CONTRACT_VERSION);

      const updateStarted = performance.now();
      const updated = await writer.updateTask(actor, created.data.task.id, {
        title: "LISTEN-updated task",
      });
      expect(updated.ok).toBe(true);
      await sse.waitForFrame(
        (frame) =>
          frame.event === "change" &&
          (frame.data as RealtimeChangeEventDto).taskId === created.data.task.id &&
          (frame.data as RealtimeChangeEventDto).eventType === "task.updated",
        "LISTEN update change",
        2_000,
      );
      const updateElapsed = performance.now() - updateStarted;
      expect(updateElapsed).toBeLessThanOrEqual(2_000);
      console.log(
        `[13a] PG LISTEN/NOTIFY latency: create=${createElapsed.toFixed(1)}ms update=${updateElapsed.toFixed(1)}ms (poll=10000ms)`,
      );
    },
    30_000,
  );

  it.runIf(targetDb === "postgres")(
    "refuses future txids, forces SSE resync, and auto-finalizes the realtime epoch without consuming an xid probe",
    async () => {
      const isolated = await createIsolatedDb();
      const db = isolated.openClient();
      await db.migrate();
      const ids = createSystemIdGenerator();
      const userId = ids.next("usr") as UserId;
      await db.uow.run((repos) =>
        repos.users.create({
          id: userId,
          email: "txid@example.com",
          displayName: "Txid User",
          createdAt: RETENTION_NOW,
        }),
      );
      const workspaceId = await seedWorkspace(db, ids, {
        slug: "txid-ws",
        user: { userId },
      });
      await db.uow.run((repos) =>
        repos.realtimeEvents.append({
          workspaceId,
          projectId: null,
          eventId: ids.next("evt") as never,
          eventType: "workspace.settings.updated",
          targetType: "workspace",
          targetId: workspaceId,
          payload: {},
          occurredAt: RECENT,
          createdAt: RECENT,
        }),
      );

      const futureRows = await executePostgresRaw<{ future: string }>(
        db,
        "SELECT (pg_snapshot_xmax(pg_current_snapshot())::text::bigint + 1000)::text AS future",
      );
      const futureTxid = futureRows[0]!.future;
      await db.kysely
        .insertInto("realtime_events")
        .values({
          txid: futureTxid,
          workspace_id: workspaceId,
          project_id: null,
          event_id: ids.next("evt"),
          event_type: "workspace.settings.updated",
          target_type: "workspace",
          target_id: workspaceId,
          payload_json: "{}",
          occurred_at: RECENT,
          created_at: RECENT,
        } as never)
        .execute();

      const clock = createTestClock();
      const realtimeUseCases = createRealtimeUseCases({
        uow: db.uow,
        clock,
        idGenerator: ids,
      });
      const actor = {
        userId,
        actorType: "user" as const,
        channel: "web" as const,
      };

      const refused = await realtimeUseCases.checkPostgresTxidGuard({
        mode: "refuse",
      });
      expect(refused.ok).toBe(false);
      expect(refused.action).toBe("refused");
      expect(BigInt(refused.maxTxid)).toBeGreaterThanOrEqual(BigInt(refused.xmax));

      const open = await realtimeUseCases.openSubscription(actor, workspaceId);
      expect(open.ok).toBe(true);
      if (!open.ok) throw new Error("unreachable");
      const unsafePoll = await realtimeUseCases.pollSubscription(
        actor,
        workspaceId,
        open.parsedCursor,
      );
      expect(unsafePoll.status).toBe("resync");
      if (unsafePoll.status !== "resync") throw new Error("unreachable");
      expect(unsafePoll.reason).toBe("cursor_expired");

      const finalized = await realtimeUseCases.checkPostgresTxidGuard({
        mode: "auto-finalize",
      });
      expect(finalized.ok).toBe(true);
      expect(finalized.action).toBe("finalized");
      expect(finalized.epoch).toMatch(/^epc_/);
      expect(await countAll(db, "realtime_events")).toBe(0);

      const rechecked = await realtimeUseCases.checkPostgresTxidGuard({
        mode: "refuse",
      });
      expect(rechecked).toEqual({
        ok: true,
        driver: "postgres",
        maxTxid: "0",
        xmax: expect.any(String),
        action: "none",
      });

      const oldPoll = await realtimeUseCases.pollSubscription(
        actor,
        workspaceId,
        open.parsedCursor,
      );
      expect(oldPoll.status).toBe("resync");
      if (oldPoll.status !== "resync") throw new Error("unreachable");
      expect(oldPoll.reason).toBe("cursor_expired");
      expect(oldPoll.parsedCursor.epoch).toBe(finalized.epoch);
    },
    30_000,
  );
});
