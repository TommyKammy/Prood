import { fixtureWrite } from "../fixture-submission.js";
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
  ProjectResponse,
  ProjectSectionResponse,
  ProjectViewTabListResponse,
  ProjectViewTabResponse,
  TaskListResponse,
  TaskResponse,
} from "@prood/contracts";
import {
  canonicalizeIdempotencyPayload,
  matchesTaskFilter,
  resolveTaskFilter,
  type ProjectId,
  type ProjectViewTabId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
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

const AUTH_SECRET = "prood-stage45-29a-view-layout-secret-32";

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
  let currentNow = new Date("2026-12-06T14:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-29a-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_29a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
): Promise<ProjectId> {
  const res = await api<ProjectResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/projects`,
    { name, visibility: "workspace", kind: "general" },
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
      // stream aborted on close
    } finally {
      closed = true;
      notify();
    }
  })();

  const handle: SseClientHandle = {
    frames,
    async waitForFrame(predicate, label, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = frames.find(predicate);
        if (match) return match;
        if (closed) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(onNotify);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
          }, 50);
          const onNotify = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.push(onNotify);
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
  await grantTestClient(h.db.uow, "mcp-29a-client");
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
            clientId: "mcp-29a-client",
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
      throw new Error(`MCP tool ${name} returned non-JSON: ${text}`);
    }
    return { isError: Boolean(rpc.result?.isError), payload };
  }

  return { registerToken, openSession, callTool };
}

describe(`Stage 4.5 PR 29a view layout, icon & createdBy filter contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("upgrades v33 -> v34 with default icon/layout on existing tabs and preserves extended tabs across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32));
    const idGen = createSystemIdGenerator();
    const nowIso = "2026-12-06T09:00:00.000Z";
    const usrId = idGen.next("usr");
    const wsId = idGen.next("wks");
    const prjId = idGen.next("prj");
    const secId = idGen.next("sec");
    const legacyTabId = idGen.next("vtb");
    const extendedTabId = idGen.next("vtb");

    const seedBeforeUpgrade = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "mig29a@example.com",
          displayName: "Mig 29a",
          createdAt: nowIso,
        });
        await repos.workspaces.create({
          id: wsId,
          slug: "mig-29a",
          name: "Migration 29a",
          createdAt: nowIso,
        });
        await repos.memberships.create({
          id: idGen.next("mbr"),
          workspaceId: wsId,
          userId: usrId,
          role: "admin",
          createdAt: nowIso,
        });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Migrated Project",
          description: "",
          createdAt: nowIso,
        });
        await repos.sections.create({
          id: secId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Backlog",
          sortOrder: "a0",
          createdBy: usrId,
          createdAt: nowIso,
        });
        await repos.projectViewTabs.create({
          id: legacyTabId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Legacy v33 Tab",
          viewKind: "list",
          filters: { assignee: ["unassigned"] },
          icon: null,
          layout: {},
          position: 0,
          isDefault: true,
          createdBy: usrId,
          createdAt: nowIso,
        });
        await repos.idempotency.createIfAbsent({
          actorUserId: usrId,
          operation: "project.view_tab.create",
          idempotencyKey: "pre-v34-view-create",
          requestFingerprint: canonicalizeIdempotencyPayload({
            projectId: prjId,
            name: "Legacy v33 Tab",
            viewKind: "list",
            filters: { assignee: ["unassigned"] },
            isDefault: true,
          }),
          workspaceId: wsId,
          projectId: prjId,
          targetType: "project_view_tab",
          targetId: legacyTabId,
          responseJson: "{}",
          createdAt: nowIso,
        });
      });
    };

    const verifyPreV34IdempotencyReplay = async (
      db: KyselyBackedDatabaseClient,
    ) => {
      const work = createWorkUseCases({
        uow: db.uow,
        idGenerator: idGen,
        clock: { now: () => new Date(nowIso) },
      });
      const actor = {
        userId: usrId,
        actorType: "user" as const,
        channel: "web" as const,
      };
      const replay = await work.createProjectViewTab(actor, prjId, {
        name: "Legacy v33 Tab",
        viewKind: "list",
        filters: { assignee: ["unassigned"] },
        isDefault: true,
        idempotencyKey: "pre-v34-view-create",
      });
      expect(replay.ok).toBe(true);
      if (!replay.ok) throw new Error("expected pre-v34 replay to succeed");
      expect(replay.data.idempotentReplay).toBe(true);
      expect(replay.data.tab.id).toBe(legacyTabId);
      expect(replay.data.tab.icon).toBeNull();
      expect(replay.data.tab.layout).toEqual({});

      const conflict = await work.createProjectViewTab(actor, prjId, {
        name: "Legacy v33 Tab",
        viewKind: "list",
        filters: { assignee: ["unassigned"] },
        icon: "board",
        isDefault: true,
        idempotencyKey: "pre-v34-view-create",
      });
      expect(conflict.ok).toBe(false);
      if (conflict.ok) throw new Error("expected conflict");
      expect(conflict.status).toBe(409);
      expect(conflict.code).toBe("CONFLICT");
    };

    const verifyRestored = async (db: KyselyBackedDatabaseClient) => {
      const legacy = await db.uow.run((repos) =>
        repos.projectViewTabs.findById(legacyTabId),
      );
      expect(legacy?.icon).toBeNull();
      expect(legacy?.layout).toEqual({});

      const restored = await db.uow.run((repos) =>
        repos.projectViewTabs.findById(extendedTabId),
      );
      expect(restored?.icon).toBe("kanban-2");
      expect(restored?.filters).toEqual({
        section: [secId],
        createdBy: ["me"],
      });
      expect(restored?.layout).toEqual({
        groupBy: "section",
        subGroupBy: "status",
        sortBy: "due",
        sortDir: "asc",
        hiddenColumns: ["createdAt"],
        columnOrder: ["issueKey", "status", "assignee"],
        subtasksExpanded: true,
        showEmptyGroups: false,
      });
    };

    const validLayout = {
      groupBy: "section",
      subGroupBy: "status",
      sortBy: "due",
      sortDir: "asc",
      hiddenColumns: ["createdAt"],
      columnOrder: ["issueKey", "status", "assignee"],
      subtasksExpanded: true,
      showEmptyGroups: false,
    } as const;

    const createExtendedTab = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        const legacy = await repos.projectViewTabs.findById(legacyTabId);
        expect(legacy?.icon).toBeNull();
        expect(legacy?.layout).toEqual({});

        await repos.projectViewTabs.create({
          id: extendedTabId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Grouped by Section",
          viewKind: "board",
          filters: { section: [secId], createdBy: ["me"] },
          icon: "kanban-2",
          layout: {
            groupBy: validLayout.groupBy,
            subGroupBy: validLayout.subGroupBy,
            sortBy: validLayout.sortBy,
            sortDir: validLayout.sortDir,
            hiddenColumns: [...validLayout.hiddenColumns],
            columnOrder: [...validLayout.columnOrder],
            subtasksExpanded: validLayout.subtasksExpanded,
            showEmptyGroups: validLayout.showEmptyGroups,
          },
          position: 1,
          isDefault: false,
          createdBy: usrId,
          createdAt: nowIso,
        });
      });
    };

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-29a-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 33 });
      await seedBeforeUpgrade(srcDb);
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({
        appliedVersions: [34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
        currentVersion: 90,
      });
      const rerun = await srcDb.migrate();
      expect(rerun).toEqual({
        appliedVersions: [],
        currentVersion: 90,
      });
      await verifyPreV34IdempotencyReplay(srcDb);
      await createExtendedTab(srcDb);

      const backup = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(backup.schemaVersion).toBe(90);
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await verifyRestored(dstDb);
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_29a_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_29a_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 33 });
      await seedBeforeUpgrade(srcDb);
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({
        appliedVersions: [34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
        currentVersion: 90,
      });
      const rerun = await srcDb.migrate();
      expect(rerun).toEqual({
        appliedVersions: [],
        currentVersion: 90,
      });
      await verifyPreV34IdempotencyReplay(srcDb);
      await createExtendedTab(srcDb);

      const pgDir = mkdtempSync(join(tmpdir(), "prood-29a-pg-bak-"));
      extraTempDirs.push(pgDir);
      const bakPath = join(pgDir, "snap.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.schemaVersion).toBe(90);
      await srcDb.close();

      const dstDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: dstSchema,
      });
      await dstDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      try {
        await verifyRestored(dstDb);
      } finally {
        await dstDb.close();
      }
    }
  });

  it("validates view tab layout/icon/extended filters on CRUD, idempotency, non-task view kinds, SSE, and MCP", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner29a@example.com", "Owner 29a");
    const member = await signUpUser(h.app, "member29a@example.com", "Member 29a");
    const wsId = await createWorkspace(h, owner, "Views 29a WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");
    const prjId = await createProject(h, owner.jar, wsId, "Views 29a Project");

    const secA = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Active Sprint" },
      )
    ).data.section.id;

    const sse = await connectSse(h, member.jar, wsId);
    await sse.waitForFrame(
      (f) => (f.data as { type?: string }).type === "ready",
      "sse ready",
    );

    // Closed DTO keys & invalid layout / icon / viewKind guards rejected with 400.
    for (const invalidPayload of [
      {
        name: "Unknown Top Key",
        viewKind: "list",
        unexpectedKey: true,
      },
      {
        name: "Bad Icon",
        viewKind: "list",
        icon: "Not Valid Icon",
      },
      {
        name: "Bad Layout Key",
        viewKind: "list",
        layout: { extraOption: 1 },
      },
      {
        name: "Bad Layout Column",
        viewKind: "list",
        layout: { hiddenColumns: ["bogusColumn"] },
      },
      {
        name: "Dashboard With Layout",
        viewKind: "dashboard",
        layout: { groupBy: "section" },
      },
      {
        name: "Notes With Section Filter",
        viewKind: "notes",
        filters: { section: [secA] },
      },
      {
        name: "Notes With CreatedBy Filter",
        viewKind: "notes",
        filters: { createdBy: ["me"] },
      },
    ]) {
      const badRes = await api<ApiErrorResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/projects/${prjId}/views`,
        invalidPayload,
      );
      expect(badRes.status, JSON.stringify(invalidPayload)).toBe(400);
      expect(badRes.data.error.code).toBe("VALIDATION_ERROR");
    }

    // Create view tab with icon, layout, and extended filters (section + createdBy) + idempotency.
    const createBody = {
      name: "My Sprint Board",
      viewKind: "board",
      icon: "layout-grid",
      filters: {
        section: [secA],
        createdBy: ["me"],
        dueBucket: ["next_7_days"],
      },
      layout: {
        groupBy: "section",
        sortBy: "due",
        sortDir: "asc",
        hiddenColumns: ["completedAt"],
        subtasksExpanded: false,
        showEmptyGroups: true,
      },
      isDefault: true,
      idempotencyKey: "view-29a-create-1",
    };

    const created = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/views`,
      createBody,
    );
    expect(created.status).toBe(201);
    expect(created.data.tab.icon).toBe("layout-grid");
    expect(created.data.tab.filters).toEqual({
      section: [secA],
      createdBy: ["me"],
      dueBucket: ["next_7_days"],
    });
    expect(created.data.tab.layout).toEqual({
      groupBy: "section",
      sortBy: "due",
      sortDir: "asc",
      hiddenColumns: ["completedAt"],
      subtasksExpanded: false,
      showEmptyGroups: true,
    });

    const createdSse = await sse.waitForFrame((f) => {
      const data = f.data as { eventType?: string; projectId?: string };
      return (
        data.eventType === "project.view_tab.created" &&
        data.projectId === prjId
      );
    }, "project.view_tab.created");
    expect((createdSse.data as { version?: number }).version).toBe(1);

    const replay = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/views`,
      createBody,
    );
    expect(replay.status).toBe(200);
    expect(replay.data.idempotentReplay).toBe(true);
    expect(replay.data.tab.id).toBe(created.data.tab.id);

    const conflictIdemp = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/views`,
      {
        ...createBody,
        icon: "different-icon",
      },
    );
    expect(conflictIdemp.status).toBe(409);

    // Switching a populated list/board tab to notes/dashboard without clearing layout/filters must fail (400).
    const switchWithoutClearing = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/views/${created.data.tab.id}`,
      {
        viewKind: "notes",
        expectedVersion: created.data.tab.version,
      },
    );
    expect(switchWithoutClearing.status).toBe(400);

    // Updating layout/icon/filters updates version and preserves unspecified fields.
    const updated = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/views/${created.data.tab.id}`,
      {
        icon: null,
        layout: {
          groupBy: "status",
          columnOrder: ["issueKey", "section", "createdBy"],
        },
        expectedVersion: created.data.tab.version,
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.data.tab.icon).toBeNull();
    expect(updated.data.tab.layout).toEqual({
      groupBy: "status",
      columnOrder: ["issueKey", "section", "createdBy"],
    });
    expect(updated.data.tab.filters).toEqual(created.data.tab.filters);

    // Version conflict returns 409 VERSION_CONFLICT.
    const stale = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/views/${created.data.tab.id}`,
      {
        icon: "table",
        expectedVersion: created.data.tab.version,
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.data.error.code).toBe("VERSION_CONFLICT");

    // Switching viewKind to dashboard SUCCEEDS when clearing filters & layout explicitly to `{}`!
    const clearedSwitch = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/views/${created.data.tab.id}`,
      {
        viewKind: "dashboard",
        filters: {},
        layout: {},
        expectedVersion: updated.data.tab.version,
      },
    );
    expect(clearedSwitch.status).toBe(200);
    expect(clearedSwitch.data.tab.viewKind).toBe("dashboard");
    expect(clearedSwitch.data.tab.layout).toEqual({});
    expect(clearedSwitch.data.tab.filters).toEqual({});

    await sse.waitForFrame(
      (f) => {
        const data = f.data as { eventType?: string; projectId?: string };
        return (
          data.eventType === "project.view_tab.updated" &&
          data.projectId === prjId
        );
      },
      "project.view_tab.updated",
    );

    const listed = await api<ProjectViewTabListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${prjId}/views`,
    );
    expect(listed.status).toBe(200);
    expect(listed.data.tabs).toHaveLength(1);
    expect(listed.data.tabs[0]?.layout).toEqual({});

    // MCP round-trip for create_project_view and update_project_view with icon/layout/filters.
    const mcp = await createMcpHarness(h);
    await mcp.registerToken("member-29a-token", member.userId, "member29a@example.com");
    const sessionId = await mcp.openSession("member-29a-token");

    let reqId = 10;
    const mcpCreated = await mcp.callTool(
      "member-29a-token",
      sessionId,
      "create_project_view",
      { idempotencyKey: "test-op-0",
        projectId: prjId,
        name: "MCP Grouped List",
        viewKind: "list",
        icon: "list-checks",
        filters: { section: [secA], createdBy: ["me"] },
        layout: {
          groupBy: "section",
          sortBy: "createdAt",
          sortDir: "desc",
          hiddenColumns: ["dueOn"],
        },
      },
      reqId++,
    );
    expect(mcpCreated.isError).toBe(false);
    const mcpTab = mcpCreated.payload.tab as {
      id: ProjectViewTabId;
      version: number;
      icon: string | null;
      layout: Record<string, unknown>;
      filters: Record<string, unknown>;
    };
    expect(mcpTab.icon).toBe("list-checks");
    expect(mcpTab.layout).toEqual({
      groupBy: "section",
      sortBy: "createdAt",
      sortDir: "desc",
      hiddenColumns: ["dueOn"],
    });
    expect(mcpTab.filters).toEqual({ section: [secA], createdBy: ["me"] });

    const mcpUpdated = await mcp.callTool(
      "member-29a-token",
      sessionId,
      "update_project_view",
      {
        projectId: prjId,
        tabId: mcpTab.id,
        layout: { groupBy: "assignee", showEmptyGroups: true },
        expectedVersion: mcpTab.version,
      },
      reqId++,
    );
    expect(mcpUpdated.isError).toBe(false);
    expect((mcpUpdated.payload.tab as { layout: unknown }).layout).toEqual({
      groupBy: "assignee",
      showEmptyGroups: true,
    });
  });

  it("filters tasks by createdBy (me and userId) + section via REST and MCP with SQL/domain AC-37 parity", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-filter@example.com", "Owner Filter");
    const member = await signUpUser(h.app, "member-filter@example.com", "Member Filter");
    const wsId = await createWorkspace(h, owner, "Filter Parity WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");
    const prjId = await createProject(h, owner.jar, wsId, "Filter Parity Project");

    const secA = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Section A" },
      )
    ).data.section.id;
    const secB = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Section B" },
      )
    ).data.section.id;

    const ownerSecA = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Owner in SecA", sectionId: secA },
      )
    ).data.task;
    const memberSecA = (
      await api<TaskResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Member in SecA", sectionId: secA },
      )
    ).data.task;
    const memberSecB = (
      await api<TaskResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/projects/${prjId}/tasks`,
        { title: "Member in SecB", sectionId: secB },
      )
    ).data.task;

    // 1. REST ?createdBy=me for member matches member's two tasks.
    const memberMe = await api<TaskListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?createdBy=me`,
    );
    expect(memberMe.status).toBe(200);
    expect(memberMe.data.tasks.map((t) => t.id).sort()).toEqual(
      [memberSecA.id, memberSecB.id].sort(),
    );
    expect(memberMe.data.filter?.createdBy).toEqual([member.userId]);

    // 2. REST ?createdBy=me&section=secA narrows to memberSecA.
    const memberMeSecA = await api<TaskListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?createdBy=me&section=${secA}`,
    );
    expect(memberMeSecA.status).toBe(200);
    expect(memberMeSecA.data.tasks.map((t) => t.id)).toEqual([memberSecA.id]);

    // 3. Explicit createdBy userId returns only owner's task.
    const ownerExplicit = await api<TaskListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?createdBy=${owner.userId}`,
    );
    expect(ownerExplicit.status).toBe(200);
    expect(ownerExplicit.data.tasks.map((t) => t.id)).toEqual([ownerSecA.id]);

    // 4. Invalid createdBy query parameter fails closed with 400.
    const badCreatedBy = await api<ApiErrorResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks?createdBy=bogus_user`,
    );
    expect(badCreatedBy.status).toBe(400);

    // 5. AC-37 SQL vs Domain parity (SQL buildTaskFilterCondition vs domain matchesTaskFilter).
    const allTasks = [ownerSecA, memberSecA, memberSecB];
    const checkParity = async (rawFilter: {
      createdBy?: string[];
      section?: string[];
    }) => {
      const resolved = resolveTaskFilter(
        { asOfDate: "2026-12-06", ...rawFilter },
        {
          now: h.clock.now(),
          timezone: "Asia/Tokyo",
          actorUserId: member.userId,
        },
      );
      if (!resolved.ok) throw new Error("expected valid filter");
      const domainMatchedIds: TaskPublicId[] = allTasks
        .filter((t) =>
          matchesTaskFilter(
            {
              statusId: t.statusId,
              sectionId: t.sectionId,
              assigneeId: t.assigneeId,
              createdBy: t.createdBy,
              dueOn: t.dueOn,
              completedAt: t.completedAt,
              parentTaskId: t.parentTaskId,
              deletedAt: null,
            },
            resolved.filter,
          ),
        )
        .map((t) => t.id)
        .sort();

      const params = new URLSearchParams({ asOfDate: "2026-12-06" });
      for (const c of rawFilter.createdBy ?? []) params.append("createdBy", c);
      for (const s of rawFilter.section ?? []) params.append("section", s);
      const restRes = await api<TaskListResponse>(
        h,
        member.jar,
        "GET",
        `/api/v1/projects/${prjId}/tasks?${params.toString()}`,
      );
      expect(restRes.status).toBe(200);
      expect(restRes.data.tasks.map((t) => t.id).sort()).toEqual(domainMatchedIds);
    };

    await checkParity({ createdBy: ["me"], section: [secA] });
    await checkParity({ createdBy: [owner.userId] });
    await checkParity({ createdBy: ["me"], section: ["none"] });

    // 6. FastMCP list_tasks with createdBy: ["me"] and explicit userId.
    const mcp = await createMcpHarness(h);
    await mcp.registerToken("owner-filter-tok", owner.userId, "owner-filter@example.com");
    const ownerMcpSession = await mcp.openSession("owner-filter-tok");

    const mcpMe = await mcp.callTool(
      "owner-filter-tok",
      ownerMcpSession,
      "list_tasks",
      { projectRef: prjId, createdBy: ["me"] },
      21,
    );
    expect(mcpMe.isError).toBe(false);
    expect((mcpMe.payload.tasks as Array<{ id: string }>).map((t) => t.id)).toEqual([
      ownerSecA.id,
    ]);
  });
});
