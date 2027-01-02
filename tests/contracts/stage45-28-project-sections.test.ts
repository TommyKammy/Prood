import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { expectMcpPreconditions } from "./mcp-preconditions.js";
import { taskReorderPreconditions } from "@prood/domain";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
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
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  DeleteProjectSectionResponse,
  ProjectResponse,
  ProjectSectionListResponse,
  ProjectSectionResponse,
  StartTaskResponse,
  TaskListResponse,
  TaskResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  SectionId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  parseBackupKeyMaterial,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage45-28-sections-contract-secret-32";

function targetDriver(): DbDriverKind {
  const value = process.env.PROOD_TEST_DB;
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(
      `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(value)})`,
    );
  }
  return value;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const first = header.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }
  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

interface SseClientHandle {
  frames: ParsedSseFrame[];
  waitForFrame(
    predicate: (frame: ParsedSseFrame) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<ParsedSseFrame>;
  close(): void;
}

interface Harness {
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  realtimeHub: ReturnType<typeof createRealtimeHub>;
  work: ReturnType<typeof createWorkUseCases>;
  clock: {
    now: () => Date;
    set: (iso: string) => void;
  };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];
const activeSseClients: SseClientHandle[] = [];

afterEach(async () => {
  for (const client of activeSseClients.splice(0)) client.close();
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  while (extraTempDirs.length > 0) {
    rmSync(extraTempDirs.pop()!, { recursive: true, force: true });
  }
  if (targetDriver() === "postgres" && process.env.DATABASE_URL) {
    while (extraSchemas.length > 0) {
      await dropPostgresSchema(process.env.DATABASE_URL, extraSchemas.pop()!);
    }
  }
});

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  let currentNow = new Date("2026-12-06T12:00:00.000Z");
  const clock = {
    now: () => new Date(currentNow.getTime()),
    set: (iso: string) => {
      currentNow = new Date(iso);
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-28-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_28_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await createPostgresSchema(databaseUrl, schemaName);
    db = createPostgresDatabase({
      connectionString: databaseUrl,
      schema: schemaName,
    });
  }

  await db.migrate();
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: clock.now().toISOString(),
    });
  });

  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    baseURL: "http://prood.test",
    secret: AUTH_SECRET,
    trustedOrigins: ["http://prood.test"],
  });
  const realtimeHub = createRealtimeHub();
  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    realtime: { pollIntervalMs: 40, heartbeatIntervalMs: 15_000 },
  });
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const harness: Harness = {
    driver,
    db,
    app,
    realtimeHub,
    work,
    clock,
    async close() {
      await db.close();
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      if (schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, schemaName);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function signUpUser(
  app: ReturnType<typeof createApp>,
  email: string,
  name: string,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  return { jar, userId: body.user.id };
}

interface ApiCallResult<T> {
  status: number;
  data: T;
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiCallResult<T>> {
  const hasJson = body !== undefined;
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(hasJson ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(hasJson ? { body: JSON.stringify(body) } : {}),
  }));
  const raw = await res.text();
  return {
    status: res.status,
    data: (raw ? JSON.parse(raw) : null) as T,
  };
}

async function createWorkspace(
  h: Harness,
  actor: { jar: CookieJar; userId: UserId },
  name: string,
): Promise<WorkspaceId> {
  await h.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      actor.userId,
      true,
      h.clock.now().toISOString(),
    );
  });
  const res = await api<CreateWorkspaceResponse>(
    h,
    actor.jar,
    "POST",
    "/api/v1/workspaces",
    { name, timezone: "Asia/Tokyo" },
  );
  expect(res.status).toBe(201);
  return res.data.workspace.id;
}

async function createProject(
  h: Harness,
  jar: CookieJar,
  workspaceId: WorkspaceId,
  name: string,
  visibility: "workspace" | "private" = "workspace",
): Promise<ProjectId> {
  const res = await api<ProjectResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/projects`,
    { name, visibility, kind: "general" },
  );
  expect(res.status).toBe(201);
  return res.data.project.id;
}

async function addWorkspaceMember(
  h: Harness,
  workspaceId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: createSystemIdGenerator().next("mbr"),
      workspaceId,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function connectSse(
  h: Harness,
  jar: CookieJar,
  workspaceId: WorkspaceId,
): Promise<SseClientHandle> {
  const controller = new AbortController();
  const res = await h.app.request(
    `http://prood.test/api/v1/workspaces/${workspaceId}/events`,
    {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        cookie: jar.toHeader(),
      },
      signal: controller.signal,
    },
  );
  expect(res.status).toBe(200);
  expect(res.body).toBeTruthy();

  const frames: ParsedSseFrame[] = [];
  let closed = false;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          let id: string | null = null;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            const rawValue = colon === -1 ? "" : line.slice(colon + 1);
            const value = rawValue.startsWith(" ")
              ? rawValue.slice(1)
              : rawValue;
            if (field === "id") id = value;
            else if (field === "event") event = value;
            else if (field === "data") dataLines.push(value);
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join("\n");
            let parsed: unknown = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // keep raw string
            }
            frames.push({ id, event, data: parsed });
            notify();
          }
        }
      }
    } catch {
      // expected on abort
    } finally {
      closed = true;
      notify();
    }
  })();

  const handle: SseClientHandle = {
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
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(
        `Timed out waiting for SSE frame (${label}). Seen: ${JSON.stringify(frames)}`,
      );
    },
    close() {
      controller.abort();
      closed = true;
      notify();
    },
  };
  activeSseClients.push(handle);
  return handle;
}

interface McpToolResult {
  isError: boolean;
  payload: Record<string, unknown>;
}

async function createMcpHarness(h: Harness) {
  const subjects = new Map<string, { subject: string; email: string }>();
  await grantTestClient(h.db.uow, "mcp-section-test-client");
  const server = createProodMcpServer({
    resource: "http://prood.test/mcp",
    trustedOrigins: ["http://prood.test"],
    uow: h.db.uow,
    idGenerator: createSystemIdGenerator(),
    clock: h.clock,
    tokenVerifier: {
      verifyBearerToken: async (headers) => {
        const token = (headers.get("authorization") ?? "").replace(
          /^Bearer\s+/i,
          "",
        );
        const current = subjects.get(token);
        if (!current) {
          return { ok: false as const, reasonCode: "INVALID_TOKEN" } as never;
        }
        return {
          ok: true as const,
          token: {
            subject: current.subject,
            clientId: "mcp-section-test-client",
            scopes: ["prood:read", "prood:write", "prood:whoami"],
            audience: "http://prood.test/mcp",
            issuer: "http://prood.test",
            expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
            email: current.email,
            emailVerified: true,
            name: current.email,
          },
        };
      },
      getProtectedResourceMetadata: () => ({}),
      getAuthorizationServerMetadata: async () => ({}),
    },
  });

  async function registerToken(token: string, userId: UserId, email: string) {
    const row = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    subjects.set(token, { subject: row.auth_subject, email });
  }

  async function openSession(token: string): Promise<string> {
    const initRes = await server.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    return initRes.headers.get("mcp-session-id")!;
  }

  async function callTool(
    token: string,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    requestId: number,
  ): Promise<McpToolResult> {
    const res = await server.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "mcp-session-id": sessionId,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
      result?: { isError?: boolean; content: Array<{ text: string }> };
    };
    const text = rpc.result?.content[0]?.text ?? raw;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (!rpc.result?.isError || !text.startsWith("MCP error -32602:")) {
        throw new Error(`MCP tool ${name} returned non-JSON: ${text}`);
      }
      payload = { message: text };
    }
    return { isError: Boolean(rpc.result?.isError), payload };
  }

  return { registerToken, openSession, callTool };
}

function actorForUser(userId: UserId): AuditActorContext {
  return {
    userId,
    actorType: "user",
    channel: "web",
  };
}

describe(`Stage 4.5 PR 28 independent ProjectSection & atomic reorderTask contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("upgrades v32 -> v33 preserving existing tasks with sectionId=null and preserves sections across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32));
    const idGen = createSystemIdGenerator();
    const nowIso = "2026-12-06T08:00:00.000Z";
    const usrId = idGen.next("usr");
    const wsId = idGen.next("wks");
    const prjId = idGen.next("prj");
    const preTaskId = idGen.next("tsk");
    const secAId = idGen.next("sec");
    const secBId = idGen.next("sec");
    const postTaskId = idGen.next("tsk");

    const seedPreUpgrade = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "sec-mig@example.com",
          displayName: "Section Migrator",
          createdAt: nowIso,
        });
        await repos.workspaces.create({
          id: wsId,
          slug: "sec-mig-ws",
          name: "Section Migrator WS",
          createdAt: nowIso,
        });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Migration Project",
          description: "",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: preTaskId,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Legacy v32 task",
          description: "",
          assigneeId: null,
          createdBy: usrId,
          dueOn: null,
          position: 0,
          sortOrder: "a0",
          createdAt: nowIso,
        });
      });
    };

    const seedPostUpgradeAndVerify = async (db: KyselyBackedDatabaseClient) => {
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      expect(await db.migrate()).toEqual({
        appliedVersions: [],
        currentVersion: 90,
      });

      await db.uow.run(async (repos) => {
        const legacy = await repos.tasks.findById(preTaskId);
        expect(legacy?.sectionId).toBeNull();

        await repos.sections.create({
          id: secAId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Planning",
          sortOrder: "a0",
          createdBy: usrId,
          createdAt: nowIso,
        });
        await repos.sections.create({
          id: secBId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Execution",
          sortOrder: "a1",
          createdBy: usrId,
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: postTaskId,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          sectionId: secBId,
          title: "v33 Sectioned task",
          description: "",
          assigneeId: null,
          createdBy: usrId,
          dueOn: null,
          position: 1,
          sortOrder: "a1",
          createdAt: nowIso,
        });
      });
    };

    const verifyRestored = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        const sections = await repos.sections.listByProject(prjId);
        expect(sections.map((s) => ({ id: s.id, name: s.name }))).toEqual([
          { id: secAId, name: "Planning" },
          { id: secBId, name: "Execution" },
        ]);
        const preTask = await repos.tasks.findById(preTaskId);
        const postTask = await repos.tasks.findById(postTaskId);
        expect(preTask?.sectionId).toBeNull();
        expect(postTask?.sectionId).toBe(secBId);
      });
    };

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-28-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 32 });
      await seedPreUpgrade(srcDb);
      await seedPostUpgradeAndVerify(srcDb);

      const backup = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(backup.encrypted).toBe(true);
      expect(backup.schemaVersion).toBe(90);
      await srcDb.close();

      const restored = await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      expect(restored.encrypted).toBe(true);
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await verifyRestored(dstDb);
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_28_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_28_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 32 });
      await seedPreUpgrade(srcDb);
      await seedPostUpgradeAndVerify(srcDb);

      const pgTmpDir = mkdtempSync(join(tmpdir(), "prood-28-pg-bak-"));
      extraTempDirs.push(pgTmpDir);
      const bakPath = join(pgTmpDir, "backup-pg.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.encrypted).toBe(true);
      expect(exported.schemaVersion).toBe(90);
      await srcDb.close();

      const dstDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: dstSchema,
      });
      await dstDb.migrate();
      const imported = await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      expect(imported.encrypted).toBe(true);
      try {
        await verifyRestored(dstDb);
      } finally {
        await dstDb.close();
      }
    }
  });

  it("enforces section CRUD lifecycle, idempotency, optimistic concurrency, reorder rebalance, fallback delete, and AuthZ", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "sec-admin@example.com", "Admin");
    const member = await signUpUser(h.app, "sec-member@example.com", "Member");
    const viewer = await signUpUser(h.app, "sec-viewer@example.com", "Viewer");
    const outsider = await signUpUser(
      h.app,
      "sec-outsider@example.com",
      "Outsider",
    );

    const workspaceId = await createWorkspace(h, admin, "Sections WS");
    await addWorkspaceMember(h, workspaceId, member.userId, "member");
    await addWorkspaceMember(h, workspaceId, viewer.userId, "viewer");

    const projectId = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Main Project",
      "workspace",
    );
    const privateProjectId = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Secret Project",
      "private",
    );

    // Idempotent section creation via header key.
    const create1 = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "  Backlog  " },
      { "Idempotency-Key": "sec-create-1" },
    );
    expect(create1.status).toBe(201);
    expect(create1.data.idempotentReplay).toBe(false);
    expect(create1.data.section.name).toBe("Backlog");
    expect(create1.data.section.version).toBe(1);
    const sec1 = create1.data.section.id;

    const replay1 = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "Backlog" },
      { "Idempotency-Key": "sec-create-1" },
    );
    expect(replay1.status).toBe(200);
    expect(replay1.data.idempotentReplay).toBe(true);
    expect(replay1.data.section.id).toBe(sec1);

    const mismatch1 = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "Different Name" },
      { "Idempotency-Key": "sec-create-1" },
    );
    expect(mismatch1.status).toBe(409);

    const sec2Res = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "In Review" },
    );
    expect(sec2Res.status).toBe(201);
    const sec2 = sec2Res.data.section.id;

    const sec3Res = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "Ready" },
    );
    expect(sec3Res.status).toBe(201);
    const sec3 = sec3Res.data.section.id;

    // Viewer can read, cannot mutate.
    const viewerList = await api<ProjectSectionListResponse>(
      h,
      viewer.jar,
      "GET",
      `/api/v1/projects/${projectId}/sections`,
    );
    expect(viewerList.status).toBe(200);
    expect(viewerList.data.sections.map((s) => s.id)).toEqual([sec1, sec2, sec3]);

    const verifyViewerCreate = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: workspaceId, event_type: "project.section.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: projectId, reason_code: "FORBIDDEN",
    });
    expect(
      (
        await api(
          h,
          viewer.jar,
          "POST",
          `/api/v1/projects/${projectId}/sections`,
          { name: "Blocked" },
        )
      ).status,
    ).toBe(403);
    await verifyViewerCreate();
    const verifyViewerUpdate = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: workspaceId, event_type: "project.section.update.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: sec1, reason_code: "FORBIDDEN",
    });
    expect(
      (
        await api(
          h,
          viewer.jar,
          "PATCH",
          `/api/v1/projects/${projectId}/sections/${sec1}`,
          { name: "X", expectedVersion: 1 },
        )
      ).status,
    ).toBe(403);
    await verifyViewerUpdate();
    const verifyViewerReorder = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: workspaceId, event_type: "project.section.reorder.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: sec3, reason_code: "FORBIDDEN",
    });
    expect(
      (
        await api(
          h,
          viewer.jar,
          "POST",
          `/api/v1/projects/${projectId}/sections/${sec3}/reorder`,
          { beforeSectionId: null, afterSectionId: sec1 },
        )
      ).status,
    ).toBe(403);
    await verifyViewerReorder();
    const verifyViewerDelete = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: workspaceId, event_type: "project.section.delete.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: sec1, reason_code: "FORBIDDEN",
    });
    expect(
      (
        await api(
          h,
          viewer.jar,
          "DELETE",
          `/api/v1/projects/${projectId}/sections/${sec1}`,
        )
      ).status,
    ).toBe(403);
    await verifyViewerDelete();

    // Outsider & private project isolation -> 404.
    expect(
      (
        await api(
          h,
          outsider.jar,
          "GET",
          `/api/v1/projects/${projectId}/sections`,
        )
      ).status,
    ).toBe(404);
    const sectionEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const [eventType, actorUserId, targetId] of [
      ["project.section.create.denied", viewer.userId, projectId],
      ["project.section.delete.denied", viewer.userId, sec1],
      ["project.section.read.denied", outsider.userId, projectId],
      ["project.section.update.denied", viewer.userId, sec1],
      ["project.section.reorder.denied", viewer.userId, sec3],
    ]) {
      expect(sectionEvents.filter(e => e.eventType === eventType && e.actorUserId === actorUserId &&
        e.targetId === targetId), eventType).toEqual([expect.objectContaining({ outcome: "denied", reasonCode: "FORBIDDEN" })]);
    }

    expect(
      (
        await api(
          h,
          member.jar,
          "GET",
          `/api/v1/projects/${privateProjectId}/sections`,
        )
      ).status,
    ).toBe(404);

    // Closed DTO keys & validation.
    expect(
      (
        await api(
          h,
          member.jar,
          "POST",
          `/api/v1/projects/${projectId}/sections`,
          { name: "Ok", unexpected: true },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          h,
          member.jar,
          "PATCH",
          `/api/v1/projects/${projectId}/sections/${sec1}`,
          { name: "   ", expectedVersion: 1 },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          h,
          member.jar,
          "POST",
          `/api/v1/projects/${projectId}/sections/${sec1}/reorder`,
          { beforeSectionId: null, afterSectionId: null },
        )
      ).status,
    ).toBe(400);

    // Rename + stale expectedVersion 409.
    const renamed = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/sections/${sec1}`,
      { name: "Triage", expectedVersion: 1 },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.section.name).toBe("Triage");
    expect(renamed.data.section.version).toBe(2);

    const verifyRename = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"]);
    expect((await api(h, member.jar, "PATCH", `/api/v1/projects/${projectId}/sections/${sec1}`, { name: "Missing" })).status).toBe(400);
    await verifyRename();
    const staleRename = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/sections/${sec1}`,
      { name: "Old Write", expectedVersion: 1 },
    );
    expect(staleRename.status).toBe(409);
    expect(staleRename.data.error.code).toBe("VERSION_CONFLICT");
    await verifyRename();

    // Reorder sec3 to the front, then force tight sortOrder keys to trigger rebalance!
    for (const [anchors, status] of [[{}, 400], [{ expectedAfterVersion: 1 }, 409]] as const) {
      const verifyReorder = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"]);
      const rejected = await api(h, member.jar, "POST", `/api/v1/projects/${projectId}/sections/${sec3}/reorder`,
        { afterSectionId: sec1, expectedVersion: 1, ...anchors });
      expect(rejected.status).toBe(status);
      await verifyReorder();
    }
    const movedFront = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections/${sec3}/reorder`,
      { beforeSectionId: null, afterSectionId: sec1, expectedAfterVersion: 2, expectedVersion: 1 },
    );
    expect(movedFront.status).toBe(200);
    expect(movedFront.data.section.version).toBe(2);

    const afterReorderList = await api<ProjectSectionListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${projectId}/sections`,
    );
    expect(afterReorderList.data.sections.map((s) => s.id)).toEqual([
      sec3,
      sec1,
      sec2,
    ]);

    // Force tight fractional sort_order keys on sec3 < sec1 to exercise section rebalance path.
    await h.db.uow.run(async (repos) => {
      await repos.sections.bulkUpdateSortOrders(
        [
          { id: sec3, sortOrder: `a0${"V".repeat(44)}1` },
          { id: sec1, sortOrder: `a0${"V".repeat(44)}2` },
        ],
        h.clock.now().toISOString(),
      );
    });
    const rebalancedReorder = await api<ProjectSectionResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/sections/${sec2}/reorder`,
      { beforeSectionId: sec3, afterSectionId: sec1, expectedBeforeVersion: 2, expectedAfterVersion: 2, expectedVersion: 1 },
    );
    expect(rebalancedReorder.status).toBe(200);
    expect(
      (
        await api<ProjectSectionListResponse>(
          h,
          member.jar,
          "GET",
          `/api/v1/projects/${projectId}/sections`,
        )
      ).data.sections.map((s) => s.id),
    ).toEqual([sec3, sec2, sec1]);

    // Assign tasks to sec1 & sec2, then test fallback delete vs null delete.
    const tIn1 = await api<TaskResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Task in sec1", sectionId: sec1 },
    );
    expect(tIn1.status).toBe(201);
    expect(tIn1.data.task.sectionId).toBe(sec1);

    const tIn2 = await api<TaskResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Task in sec2", sectionId: sec2 },
    );
    expect(tIn2.status).toBe(201);

    // Self-fallback and cross-project fallback are rejected.
    const privSec = await api<ProjectSectionResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privateProjectId}/sections`,
      { name: "Private Sec" },
    );
    expect(privSec.status).toBe(201);
    expect(
      (
        await api(
          h,
          member.jar,
          "DELETE",
          `/api/v1/projects/${projectId}/sections/${sec1}`,
          { fallbackSectionId: sec1, expectedVersion: 2 },
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          h,
          admin.jar,
          "DELETE",
          `/api/v1/projects/${projectId}/sections/${sec1}`,
          { fallbackSectionId: privSec.data.section.id, expectedVersion: 2 },
        )
      ).status,
    ).toBe(400);
    const verifyDelete = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"]);
    expect((await api(h, member.jar, "DELETE", `/api/v1/projects/${projectId}/sections/${sec1}`, {})).status).toBe(400);
    await verifyDelete();
    expect(
      (
        await api(
          h,
          member.jar,
          "DELETE",
          `/api/v1/projects/${projectId}/sections/${sec1}?expectedVersion=999`,
        )
      ).status,
    ).toBe(409);
    await verifyDelete();

    // Delete sec1 with explicit fallbackSectionId = sec3.
    const delWithFallback = await api<DeleteProjectSectionResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/projects/${projectId}/sections/${sec1}`,
      { fallbackSectionId: sec3, expectedVersion: 2 },
    );
    expect(delWithFallback.status).toBe(200);
    const sectionAudit = await h.db.uow.run(r => r.outbox.listAll());
    for (const [eventType, targetId] of [
      ["project.section.created", sec1], ["project.section.updated", sec1],
      ["project.section.reordered", sec3], ["project.section.deleted", sec1],
    ] as const) {
      expect(sectionAudit.filter(e => e.eventType === eventType && e.targetId === targetId), eventType)
        .toEqual([expect.objectContaining({ projectId, actorUserId: member.userId, outcome: "succeeded" })]);
    }
    expect(delWithFallback.data).toEqual({
      contractVersion: 1,
      deletedSectionId: sec1,
      fallbackSectionId: sec3,
    });
    const tIn1After = await api<TaskResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${tIn1.data.task.id}`,
    );
    expect(tIn1After.data.task.sectionId).toBe(sec3);
    expect(tIn1After.data.task.version).toBeGreaterThan(tIn1.data.task.version);

    // Delete sec2 without fallbackSectionId -> fallback to null (unsectioned).
    const delDefaultNull = await api<DeleteProjectSectionResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/projects/${projectId}/sections/${sec2}`,
      { expectedVersion: rebalancedReorder.data.section.version },
    );
    expect(delDefaultNull.status).toBe(200);
    expect(delDefaultNull.data.fallbackSectionId).toBeNull();
    const tIn2After = await api<TaskResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${tIn2.data.task.id}`,
    );
    expect(tIn2After.data.task.sectionId).toBeNull();
  });

  it("persists the unassigned heading independently of task assignment and checks stale edits", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "heading@example.com", "Admin");
    const viewer = await signUpUser(h.app, "heading-viewer@example.com", "Viewer");
    const ws = await createWorkspace(h, admin, "Heading WS");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    const project = await createProject(h, admin.jar, ws, "Headings");
    const path = `/api/v1/projects/${project}/sections`;
    const list = async () => (await api<ProjectSectionListResponse>(h, admin.jar, "GET", path)).data;
    const real = (await api<ProjectSectionResponse>(h, admin.jar, "POST", path, { name: "Plan" })).data.section;
    const initial = (await list()).unsectioned!;
    expect(initial.version).toBe(0);
    const heading = `${path}/${initial.id}`;
    const edit = { name: "Incoming", expectedVersion: 0 };
    expect((await api(h, viewer.jar, "PATCH", heading, edit)).status).toBe(403);
    expect((await api(h, admin.jar, "POST", heading + "/reorder", {
      expectedVersion: 0, afterSectionId: real.id, expectedAfterVersion: real.version,
    })).status).toBe(200);
    const moved = (await list()).unsectioned!;
    expect(moved.sortOrder < real.sortOrder).toBe(true);
    expect((await api(h, admin.jar, "PATCH", heading, edit)).status).toBe(409);
    expect((await api(h, admin.jar, "PATCH", heading, { ...edit, expectedVersion: moved.version })).status).toBe(200);
    expect((await api(h, admin.jar, "POST", heading + "/reorder", {
      expectedVersion: moved.version, beforeSectionId: real.id, expectedBeforeVersion: real.version,
    })).status).toBe(409);
    expect((await api(h, admin.jar, "POST", `/api/v1/projects/${project}/tasks`, {
      title: "Invalid assignment", sectionId: initial.id,
    })).status).toBe(400);
    expect((await api(h, admin.jar, "DELETE", heading, {})).status).toBe(404);
    const saved = await list();
    expect(saved.sections.map(s => s.id)).toEqual([real.id]);
    expect(saved.unsectioned).toMatchObject({ name: "Incoming", sortOrder: moved.sortOrder });

    // Moving an ordinary section past the untouched group also establishes its position.
    const second = await createProject(h, admin.jar, ws, "Another");
    const other = `/api/v1/projects/${second}/sections`;
    const first = (await api<ProjectSectionResponse>(h, admin.jar, "POST", other, { name: "Plan" })).data.section;
    const group = (await api<ProjectSectionListResponse>(h, admin.jar, "GET", other)).data.unsectioned!;
    expect((await api(h, admin.jar, "POST", `${other}/${first.id}/reorder`, {
      expectedVersion: first.version, beforeSectionId: group.id, expectedBeforeVersion: group.version,
    })).status).toBe(200);
    const ordered = (await api<ProjectSectionListResponse>(h, admin.jar, "GET", other)).data;
    expect(ordered.unsectioned!.sortOrder < ordered.sections[0]!.sortOrder).toBe(true);
  });

  it("integrates sectionId across task create/update/copy/move/start_task, task filters, and atomic reorderTask (including empty sections & rebalance)", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "sec-tasks@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "Task Section WS");
    const prjA = await createProject(h, owner.jar, wsId, "Project A");
    const prjB = await createProject(h, owner.jar, wsId, "Project B");

    const secA1 = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/sections`,
        { name: "Section A1" },
      )
    ).data.section.id;
    const secA2 = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/sections`,
        { name: "Section A2" },
      )
    ).data.section.id;
    const secAEmpty = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/sections`,
        { name: "Section Empty" },
      )
    ).data.section.id;
    const secB1 = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjB}/sections`,
        { name: "Section B1" },
      )
    ).data.section.id;

    // Cross-project sectionId rejected on create/update/move/copy.
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/projects/${prjA}/tasks`, {
          title: "Bad section",
          sectionId: secB1,
        })
      ).status,
    ).toBe(400);

    const t1 = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/tasks`,
        { title: "T1", sectionId: secA1 },
      )
    ).data.task;
    const t2 = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/tasks`,
        { title: "T2", sectionId: secA2 },
      )
    ).data.task;
    const tUnsec = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA}/tasks`,
        { title: "T Unsec" },
      )
    ).data.task;
    expect(tUnsec.sectionId).toBeNull();

    // Filter ?section=... parity.
    const fSecA1 = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjA}/tasks?section=${secA1}`,
    );
    expect(fSecA1.status).toBe(200);
    expect(fSecA1.data.tasks.map((t) => t.id)).toEqual([t1.id]);
    expect(fSecA1.data.filter?.section).toEqual([secA1]);

    const fNone = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjA}/tasks?section=none`,
    );
    expect(fNone.data.tasks.map((t) => t.id)).toEqual([tUnsec.id]);

    const fCombined = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjA}/tasks?section=${secA2}&section=none`,
    );
    expect(fCombined.data.tasks.map((t) => t.id)).toEqual([t2.id, tUnsec.id]);
    expect(fCombined.data.filter?.section).toEqual([secA2, "none"]);

    expect(
      (
        await api(
          h,
          owner.jar,
          "GET",
          `/api/v1/projects/${prjA}/tasks?section=bad_token`,
        )
      ).status,
    ).toBe(400);

    // Same-project copy preserves sectionId; explicit sectionId overrides.
    const copiedSame = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/tasks/${t1.id}/copy`,
        {},
      )
    ).data.task;
    expect(copiedSame.sectionId).toBe(secA1);

    const copiedOverride = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/tasks/${t1.id}/copy`,
        { sectionId: secA2 },
      )
    ).data.task;
    expect(copiedOverride.sectionId).toBe(secA2);

    // Cross-project copy/move clears sectionId unless target sectionId given.
    const copiedCross = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/tasks/${t1.id}/copy`,
        { projectId: prjB },
      )
    ).data.task;
    expect(copiedCross.projectId).toBe(prjB);
    expect(copiedCross.sectionId).toBeNull();

    const movedClearRes = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${copiedSame.id}/move`,
      { projectId: prjB, expectedVersion: copiedSame.version },
    );
    expect(movedClearRes.status).toBe(200);
    expect(movedClearRes.data.task.sectionId).toBeNull();

    const movedWithTargetSecRes = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${copiedOverride.id}/move`,
      {
        projectId: prjB,
        sectionId: secB1,
        expectedVersion: copiedOverride.version,
      },
    );
    expect(movedWithTargetSecRes.status).toBe(200);
    expect(movedWithTargetSecRes.data.task.sectionId).toBe(secB1);

    // Enable dev mode on Project A and verify start_task leaves sectionId intact.
    expect(
      (
        await api(h, owner.jar, "PATCH", `/api/v1/workspaces/${wsId}/settings`, {
      expectedUpdatedAt: (await api<{settings: {updatedAt: string}}>(h, owner.jar, "GET", `/api/v1/workspaces/${wsId}/settings`)).data.settings.updatedAt,
          devProjectsEnabled: true,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          h,
          owner.jar,
          "POST",
          `/api/v1/projects/${prjA}/dev-settings/enable`,
          { prefix: "SEC" },
        )
      ).status,
    ).toBe(200);
    const started = await api<StartTaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${t1.id}/start`,
      {},
    );
    expect(started.status).toBe(200);
    expect(started.data.task.sectionId).toBe(secA1);

    // Atomic reorderTask tests:
    // 1) Empty-neighbor without sectionId still rejected (400).
    expect(
      (
        await api(
          h,
          owner.jar,
          "POST",
          `/api/v1/tasks/${t1.id}/reorder`,
          { ...taskReorderPreconditions(t1), beforeTaskId: null, afterTaskId: null },
        )
      ).status,
    ).toBe(400);

    // 2) Cross-section drop with neighbors emits ONE task.updated outbox event.
    const beforeOutboxCount = (
      await h.db.kysely.selectFrom("outbox_events").selectAll().execute()
    ).length;
    const startedRow = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${t1.id}`);
    const crossNeighbor = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${tUnsec.id}/reorder`,
      { ...taskReorderPreconditions(tUnsec, startedRow.data.task, t2), beforeTaskId: t1.id, afterTaskId: t2.id, sectionId: secA2 },
    );
    expect(crossNeighbor.status).toBe(200);
    expect(crossNeighbor.data.task.sectionId).toBe(secA2);
    expect(crossNeighbor.data.task.version).toBe(tUnsec.version + 1);

    const outboxAfterReorder = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("target_id", "=", tUnsec.id)
      .where("action", "=", "task.reorder")
      .execute();
    expect(outboxAfterReorder.length).toBe(1);
    expect(outboxAfterReorder[0]?.event_type).toBe("task.updated");
    expect(outboxAfterReorder[0]?.action).toBe("task.reorder");
    expect(
      (await h.db.kysely.selectFrom("outbox_events").selectAll().execute())
        .length,
    ).toBe(beforeOutboxCount + 1);

    // 3) Empty-section drop (beforeTaskId: null, afterTaskId: null, sectionId: secAEmpty).
    const dropEmpty = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${tUnsec.id}/reorder`,
      { ...taskReorderPreconditions(crossNeighbor.data.task), beforeTaskId: null, afterTaskId: null, sectionId: secAEmpty },
    );
    expect(dropEmpty.status).toBe(200);
    expect(dropEmpty.data.task.sectionId).toBe(secAEmpty);
    expect(dropEmpty.data.task.version).toBe(crossNeighbor.data.task.version + 1);

    // 4) Drop back to unsectioned (sectionId: null).
    const dropUnsec = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${tUnsec.id}/reorder`,
      { ...taskReorderPreconditions(dropEmpty.data.task), beforeTaskId: null, afterTaskId: null, sectionId: null },
    );
    expect(dropUnsec.status).toBe(200);
    expect(dropUnsec.data.task.sectionId).toBeNull();

    // 5) Rebalance TX path during reorderTask with sectionId change preserves sectionId & bumps version!
    await h.db.uow.run(async (repos) => {
      await repos.tasks.bulkUpdateSortOrders(
        [
          { id: t1.id, sortOrder: "a0" },
          { id: t2.id, sortOrder: "a0" },
        ],
        h.clock.now().toISOString(),
      );
    });
    const anchor1 = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${t1.id}`);
    const anchor2 = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${t2.id}`);
    const rebalancedMove = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${tUnsec.id}/reorder`,
      { ...taskReorderPreconditions(dropUnsec.data.task, anchor1.data.task, anchor2.data.task), beforeTaskId: t1.id, afterTaskId: t2.id, sectionId: secA1 },
    );
    expect(rebalancedMove.status).toBe(200);
    expect(rebalancedMove.data.task.sectionId).toBe(secA1);
    expect(rebalancedMove.data.task.version).toBe(dropUnsec.data.task.version + 1);

    const fetchedAfterRebalance = await api<TaskResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/tasks/${tUnsec.id}`,
    );
    expect(fetchedAfterRebalance.data.task.sectionId).toBe(secA1);
    expect(fetchedAfterRebalance.data.task.version).toBe(
      rebalancedMove.data.task.version,
    );
  });

  it("serializes concurrent section deletion against concurrent task writes with zero dangling section_id", async () => {
    const h = await createHarness();
    const owner = await signUpUser(
      h.app,
      "sec-conc@example.com",
      "Concurrency Owner",
    );
    const wsId = await createWorkspace(h, owner, "Concurrency WS");
    const prjId = await createProject(h, owner.jar, wsId, "Concurrency Project");

    const secTarget = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Ephemeral" },
      )
    ).data.section.id;
    const preTask = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Pre-existing" },
      )
    ).data.task;

    const actor = actorForUser(owner.userId);
    const [delRes, createRes, updateRes] = await Promise.all([
      h.work.deleteProjectSection(actor, prjId, secTarget, { expectedVersion: 1 }),
      h.work.createTask(actor, prjId, {
        title: "Racing create",
        sectionId: secTarget,
      }),
      h.work.updateTask(actor, preTask.id, { sectionId: secTarget }),
    ]);

    expect(delRes.ok).toBe(true);
    // Whether create/update ran before delete (succeeded then cleared by delete) or after delete (rejected 400),
    // zero active tasks in DB may still reference the deleted section.
    expect([true, false]).toContain(createRes.ok);
    expect([true, false]).toContain(updateRes.ok);

    const activeTasks = await h.db.kysely
      .selectFrom("tasks")
      .select(["id", "section_id"])
      .where("project_id", "=", prjId)
      .where("deleted_at", "is", null)
      .execute();
    for (const row of activeTasks) {
      expect(row.section_id).not.toBe(secTarget);
    }
  });

  it("emits project.section.* SSE events scoped to authorized readers and supports full MCP tool round-trip", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "sec-sse-owner@example.com", "Owner");
    const outsider = await signUpUser(
      h.app,
      "sec-sse-out@example.com",
      "Outsider",
    );

    const wsId = await createWorkspace(h, owner, "SSE MCP WS");
    await addWorkspaceMember(h, wsId, outsider.userId, "member");
    const privPrj = await createProject(
      h,
      owner.jar,
      wsId,
      "Private SSE Project",
      "private",
    );

    const ownerSse = await connectSse(h, owner.jar, wsId);
    const outsiderSse = await connectSse(h, outsider.jar, wsId);
    await ownerSse.waitForFrame((f) => f.event === "ready", "owner ready");
    await outsiderSse.waitForFrame((f) => f.event === "ready", "outsider ready");

    // Create second section via HTTP so reorder has a neighbor.
    const baseSec = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${privPrj}/sections`,
        { name: "Anchor" },
      )
    ).data.section;
    await ownerSse.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as { eventType?: string }).eventType === "project.section.created",
      "project.section.created",
    );

    // Exercise MCP server tools end-to-end.
    const mcp = await createMcpHarness(h);
    await mcp.registerToken("tok-owner", owner.userId, "sec-sse-owner@example.com");
    const sessionId = await mcp.openSession("tok-owner");

    const mcpCreate = await mcp.callTool(
      "tok-owner",
      sessionId,
      "create_project_section",
      { projectId: privPrj, name: "MCP Section", idempotencyKey: "mcp-sec-1" },
      2,
    );
    expect(mcpCreate.isError).toBe(false);
    const mcpSec = (mcpCreate.payload.section as { id: SectionId; version: number }).id;

    let probeId = 100;
    const asOwner = (name: string) => async (args: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"]);
      const result = await mcp.callTool("tok-owner", sessionId, name, { projectId: privPrj, ...args }, probeId++);
      await verify();
      return result;
    };
    await expectMcpPreconditions(asOwner("update_project_section"), { sectionId: mcpSec, name: "Rejected" }, 2);
    await expectMcpPreconditions(asOwner("delete_project_section"),
      { sectionId: baseSec.id, fallbackSectionId: mcpSec }, baseSec.version + 1);
    const mcpUpdate = await mcp.callTool(
      "tok-owner",
      sessionId,
      "update_project_section",
      {
        projectId: privPrj,
        sectionId: mcpSec,
        name: "MCP Renamed",
        expectedVersion: 1,
      },
      3,
    );
    expect(mcpUpdate.isError).toBe(false);
    await ownerSse.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as { eventType?: string }).eventType === "project.section.updated",
      "project.section.updated",
    );

    await expectMcpPreconditions(asOwner("reorder_project_section"), {
      sectionId: mcpSec, beforeSectionId: null, afterSectionId: baseSec.id, expectedAfterVersion: baseSec.version,
    }, 1);
    const mcpReorder = await mcp.callTool(
      "tok-owner",
      sessionId,
      "reorder_project_section",
      {
        projectId: privPrj,
        sectionId: mcpSec,
        beforeSectionId: null,
        afterSectionId: baseSec.id, expectedAfterVersion: baseSec.version,
        expectedVersion: 2,
      },
      4,
    );
    expect(mcpReorder.isError).toBe(false);
    await ownerSse.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as { eventType?: string }).eventType ===
          "project.section.reordered",
      "project.section.reordered",
    );

    const mcpListSecs = await mcp.callTool(
      "tok-owner",
      sessionId,
      "list_project_sections",
      { projectId: privPrj },
      5,
    );
    expect(mcpListSecs.isError).toBe(false);
    expect(
      (mcpListSecs.payload.sections as Array<{ id: string }>).map((s) => s.id),
    ).toEqual([mcpSec, baseSec.id]);

    const mcpTask = await mcp.callTool(
      "tok-owner",
      sessionId,
      "create_task",
      {
        projectRef: privPrj,
        title: "MCP Sectioned Task",
        idempotencyKey: "mcp-tsk-1",
        sectionId: mcpSec,
      },
      6,
    );
    expect(mcpTask.isError).toBe(false);
    const taskId = (mcpTask.payload.task as { id: TaskPublicId }).id;

    const mcpFilteredList = await mcp.callTool(
      "tok-owner",
      sessionId,
      "list_tasks",
      { projectRef: privPrj, section: mcpSec },
      7,
    );
    expect(mcpFilteredList.isError).toBe(false);
    expect(
      (mcpFilteredList.payload.tasks as Array<{ id: string }>).map((t) => t.id),
    ).toEqual([taskId]);

    const mcpTaskUpdate = await mcp.callTool(
      "tok-owner",
      sessionId,
      "update_task",
      { taskId, sectionId: baseSec.id, expectedVersion: 1 },
      8,
    );
    expect(mcpTaskUpdate.isError).toBe(false);
    expect((mcpTaskUpdate.payload.task as { sectionId: string }).sectionId).toBe(
      baseSec.id,
    );

    const mcpDeleteSec = await mcp.callTool(
      "tok-owner",
      sessionId,
      "delete_project_section",
      { projectId: privPrj, sectionId: baseSec.id, fallbackSectionId: mcpSec, expectedVersion: 1 },
      9,
    );
    expect(mcpDeleteSec.isError).toBe(false);
    expect(mcpDeleteSec.payload).toMatchObject({
      deletedSectionId: baseSec.id,
      fallbackSectionId: mcpSec,
    });
    await ownerSse.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as { eventType?: string }).eventType === "project.section.deleted",
      "project.section.deleted",
    );

    // Wait briefly for poll interval and confirm outsider received ZERO private section events.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const leaked = outsiderSse.frames.filter(
      (f) =>
        f.event === "change" &&
        typeof (f.data as { eventType?: string }).eventType === "string" &&
        (f.data as { eventType: string }).eventType.startsWith("project.section."),
    );
    expect(leaked).toHaveLength(0);
  });

  it("supports positioned section creation and reassigns trashed tasks cleanly when their section is deleted", async () => {
    const h = await createHarness();
    const owner = await signUpUser(
      h.app,
      "sec-pos-trash@example.com",
      "Position & Trash Owner",
    );
    const wsId = await createWorkspace(h, owner, "Position & Trash WS");
    const prjId = await createProject(h, owner.jar, wsId, "Pos Trash Project");

    // 1. Positioned section creation (before/after anchors + explicit null append + invalid anchors)
    const secBase = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Middle" },
      )
    ).data.section.id;

    const secFirst = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "First", beforeSectionId: null, afterSectionId: secBase },
      )
    ).data.section.id;

    const secLast = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Last", beforeSectionId: null, afterSectionId: null },
      )
    ).data.section.id;

    const secBetween = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        {
          name: "Between",
          beforeSectionId: secFirst,
          afterSectionId: secBase,
        },
      )
    ).data.section.id;

    // Reversed anchor order must be rejected (400).
    expect(
      (
        await api(
          h,
          owner.jar,
          "POST",
          `/api/v1/projects/${prjId}/sections`,
          {
            name: "Bad Order",
            beforeSectionId: secBase,
            afterSectionId: secFirst,
          },
        )
      ).status,
    ).toBe(400);

    const ordered = await api<ProjectSectionListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/sections`,
    );
    expect(ordered.data.sections.map((s) => s.id)).toEqual([
      secFirst,
      secBetween,
      secBase,
      secLast,
    ]);

    // 2. Trashed tasks in a deleted section are reassigned (both fallback and null) prior to restore.
    const tFallback = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Trashed Fallback", sectionId: secFirst },
      )
    ).data.task.id;
    const tNull = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Trashed Null", sectionId: secBetween },
      )
    ).data.task.id;

    expect(
      (await api(h, owner.jar, "DELETE", `/api/v1/tasks/${tFallback}?expectedVersion=1`)).status,
    ).toBe(200);
    expect(
      (await api(h, owner.jar, "DELETE", `/api/v1/tasks/${tNull}?expectedVersion=1`)).status,
    ).toBe(200);

    expect(
      (
        await api(
          h,
          owner.jar,
          "DELETE",
          `/api/v1/projects/${prjId}/sections/${secFirst}`,
          { fallbackSectionId: secLast, expectedVersion: 1 },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          h,
          owner.jar,
          "DELETE",
          `/api/v1/projects/${prjId}/sections/${secBetween}`,
          { expectedVersion: 1 },
        )
      ).status,
    ).toBe(200);

    const restoreFallback = await api(
      h,
      owner.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/trash/task/${tFallback}/restore`,
    );
    expect(restoreFallback.status).toBe(200);

    const restoreNull = await api(
      h,
      owner.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/trash/task/${tNull}/restore`,
    );
    expect(restoreNull.status).toBe(200);

    const inSecLast = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?section=${secLast}`,
    );
    expect(inSecLast.data.tasks.map((t) => t.id)).toEqual([tFallback]);

    const inNone = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?section=none`,
    );
    expect(inNone.data.tasks.map((t) => t.id)).toEqual([tNull]);

    // 3. Inherited subtask trashed in Project A before active parent moves to Project B
    //    must clear its stale Project A section on Trash restore.
    const prjB = await createProject(h, owner.jar, wsId, "Target Project B");
    const parentInA = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Parent in A", sectionId: secLast },
      )
    ).data.task;
    const childInA = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        {
          title: "Inherited Subtask in A",
          parentTaskId: parentInA.id,
          inheritParentProject: true,
          sectionId: secLast,
        },
      )
    ).data.task;
    expect(childInA.sectionId).toBe(secLast);

    expect(
      (await api(h, owner.jar, "DELETE", `/api/v1/tasks/${childInA.id}?expectedVersion=${childInA.version}`)).status,
    ).toBe(200);
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/tasks/${parentInA.id}/move`, {
          projectId: prjB,
          expectedVersion: parentInA.version,
        })
      ).status,
    ).toBe(200);

    const restoreMovedChild = await api(
      h,
      owner.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/trash/task/${childInA.id}/restore`,
    );
    expect(restoreMovedChild.status).toBe(200);

    const restoredChild = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${childInA.id}`)
    ).data.task;
    expect(restoredChild.effectiveProjectId).toBe(prjB);
    expect(restoredChild.sectionId).toBeNull();

    const prjBUnsec = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjB}/tasks?section=none`,
    );
    expect(prjBUnsec.data.tasks.map((t) => t.id)).toContain(childInA.id);
    const prjASec = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?section=${secLast}`,
    );
    expect(prjASec.data.tasks.map((t) => t.id)).not.toContain(childInA.id);

    // 4. ASCII/BINARY (COLLATE "C") ordering verification: uppercase 'Z' (90) must sort before lowercase 'a' (97).
    const secAa = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Key aa" },
      )
    ).data.section.id;
    const secAZ = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Key aZ" },
      )
    ).data.section.id;
    const secMid = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Key Mid" },
      )
    ).data.section.id;
    await h.db.uow.run(async (repos) => {
      await repos.sections.bulkUpdateSortOrders(
        [
          { id: secBase, sortOrder: "a0" },
          { id: secLast, sortOrder: "a1" },
          { id: secAZ, sortOrder: "aZ" },
          { id: secAa, sortOrder: "aa" },
          { id: secMid, sortOrder: "az" },
        ],
        h.clock.now().toISOString(),
      );
    });
    const asciiOrdered = await api<ProjectSectionListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/sections`,
    );
    expect(asciiOrdered.data.sections.map((s) => s.id)).toEqual([
      secBase,
      secLast,
      secAZ,
      secAa,
      secMid,
    ]);
    const missingVersion = await api<ProjectSectionResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjId}/sections/${secMid}/reorder`,
      { beforeSectionId: secAZ, afterSectionId: secAa },
    );
    expect(missingVersion.status).toBe(400);
    const betweenAscii = await api<ProjectSectionResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjId}/sections/${secMid}/reorder`,
      { expectedVersion: asciiOrdered.data.sections.find(s => s.id === secMid)!.version,
        expectedBeforeVersion: asciiOrdered.data.sections.find(s => s.id === secAZ)!.version,
        expectedAfterVersion: asciiOrdered.data.sections.find(s => s.id === secAa)!.version, beforeSectionId: secAZ, afterSectionId: secAa },
    );
    expect(betweenAscii.status).toBe(200);
  });
});
