import { guardRejectedWrite } from "./rejected-write.js";
import { expectMcpPreconditions } from "./mcp-preconditions.js";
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
  DeleteProjectViewTabResponse,
  MeResponse,
  ProjectResponse,
  ProjectViewTabListResponse,
  ProjectViewTabResponse,
  UserUiPreferencesResponse,
} from "@prood/contracts";
import { PROJECT_TAB_KEYS } from "@prood/domain";
import type { ProjectViewTabId, UserId } from "@prood/domain";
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

const AUTH_SECRET = "prood-stage3-21-preferences-contract-secret-32";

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

interface Harness {
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  realtimeHub: ReturnType<typeof createRealtimeHub>;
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
  let currentNow = new Date("2026-12-03T09:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-21-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_21_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const harness: Harness = {
    driver,
    db,
    app,
    realtimeHub,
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
  const res = await h.app.request(`http://prood.test${path}`, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(hasJson ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(hasJson ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  return {
    status: res.status,
    data: (raw ? JSON.parse(raw) : null) as T,
  };
}

async function createWorkspace(
  h: Harness,
  jar: CookieJar,
  name: string,
): Promise<string> {
  const res = await api<CreateWorkspaceResponse>(
    h,
    jar,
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
  workspaceId: string,
  name: string,
  visibility: "workspace" | "private" = "workspace",
): Promise<string> {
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
  workspaceId: string,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: createSystemIdGenerator().next("mbr"),
      workspaceId: workspaceId as never,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function addProjectMember(
  h: Harness,
  projectId: string,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.projects.upsertMembership({
      id: createSystemIdGenerator().next("mbr"),
      projectId: projectId as never,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function listTabs(
  h: Harness,
  jar: CookieJar,
  projectId: string,
): Promise<ProjectViewTabListResponse> {
  const res = await api<ProjectViewTabListResponse>(
    h,
    jar,
    "GET",
    `/api/v1/projects/${projectId}/views`,
  );
  expect(res.status).toBe(200);
  return res.data;
}

async function createTab(
  h: Harness,
  jar: CookieJar,
  projectId: string,
  body: Record<string, unknown>,
): Promise<ProjectViewTabResponse> {
  const res = await api<ProjectViewTabResponse>(
    h,
    jar,
    "POST",
    `/api/v1/projects/${projectId}/views`,
    body,
  );
  expect(res.status).toBe(201);
  return res.data;
}

/* ------------------------------------------------------------------ */
/* SSE helpers                                                        */
/* ------------------------------------------------------------------ */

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

async function connectSse(
  h: Harness,
  jar: CookieJar,
  workspaceId: string,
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
              // Keep raw frames.
            }
            frames.push({ id, event, data: parsed });
            notify();
          }
        }
      }
    } catch {
      // Expected on abort.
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

/* ------------------------------------------------------------------ */
/* MCP helpers                                                        */
/* ------------------------------------------------------------------ */

interface McpToolResult {
  isError: boolean;
  payload: Record<string, unknown>;
}

async function createMcpHarness(h: Harness) {
  const subjects = new Map<string, { subject: string; email: string }>();
  await grantTestClient(h.db.uow, "mcp-view-tab-test-client");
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
            clientId: "mcp-view-tab-test-client",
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

/* ------------------------------------------------------------------ */
/* Tests                                                              */
/* ------------------------------------------------------------------ */

describe(`Stage 3 PR 21 preferences and view-tab contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("persists per-user UI preferences, hydrates /me and enforces validation/audit isolation", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "prefs-admin@example.com", "Prefs Admin");
    const other = await signUpUser(h.app, "prefs-other@example.com", "Prefs Other");

    const defaults = await api<UserUiPreferencesResponse>(
      h,
      admin.jar,
      "GET",
      "/api/v1/me/preferences",
    );
    expect(defaults.status).toBe(200);
    expect(defaults.data.preferences).toEqual({
      theme: "light",
      sidebarWidth: 240,
      sidebarCollapsed: false,
      locale: null,
      updatedAt: null,
    });

    const meDefaults = await api<MeResponse>(h, admin.jar, "GET", "/api/v1/me");
    expect(meDefaults.status).toBe(200);
    expect(meDefaults.data.preferences).toEqual(defaults.data.preferences);

    const patched = await api<UserUiPreferencesResponse>(
      h,
      admin.jar,
      "PATCH",
      "/api/v1/me/preferences",
      {
        expectedUpdatedAt: null,
        theme: "dark",
        sidebarWidth: 336,
        sidebarCollapsed: true,
        locale: "ja",
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.preferences).toMatchObject({
      theme: "dark",
      sidebarWidth: 336,
      sidebarCollapsed: true,
      locale: "ja",
    });
    expect(patched.data.preferences.updatedAt).toBeTruthy();
    const verifyPreferences = await guardRejectedWrite(h.db, ["user_ui_preferences"]);
    expect((await api(h, admin.jar, "PATCH", "/api/v1/me/preferences", { theme: "light" })).status).toBe(400);
    await verifyPreferences();
    expect((await api(h, admin.jar, "PATCH", "/api/v1/me/preferences", {
      theme: "light", expectedUpdatedAt: null,
    })).status).toBe(409);
    await verifyPreferences();

    const meHydrated = await api<MeResponse>(h, admin.jar, "GET", "/api/v1/me");
    expect(meHydrated.status).toBe(200);
    expect(meHydrated.data.preferences).toEqual(patched.data.preferences);

    const otherPrefs = await api<UserUiPreferencesResponse>(
      h,
      other.jar,
      "GET",
      "/api/v1/me/preferences",
    );
    expect(otherPrefs.status).toBe(200);
    expect(otherPrefs.data.preferences.theme).toBe("light");
    expect(otherPrefs.data.preferences.sidebarWidth).toBe(240);
    expect(otherPrefs.data.preferences.locale).toBeNull();

    for (const body of [
      { sidebarWidth: 179 },
      { sidebarWidth: 421 },
      { sidebarWidth: 240.5 },
      { theme: "neon" },
      { locale: "fr" },
      { sidebarCollapsed: "yes" },
      { unknownPreference: true },
    ]) {
      const invalid = await api<ApiErrorResponse>(
        h,
        admin.jar,
        "PATCH",
        "/api/v1/me/preferences",
        body,
      );
      expect(invalid.status, JSON.stringify(body)).toBe(400);
      expect(invalid.data.error.code).toBe("VALIDATION_ERROR");
    }

    // Null locale is an explicit reset to the workspace default.
    const resetLocale = await api<UserUiPreferencesResponse>(
      h,
      admin.jar,
      "PATCH",
      "/api/v1/me/preferences",
      { expectedUpdatedAt: patched.data.preferences.updatedAt, locale: null },
    );
    expect(resetLocale.status).toBe(200);
    expect(resetLocale.data.preferences.locale).toBeNull();

    const outbox = await h.db.uow.run((repos) => repos.outbox.listAll());
    const preferenceEvents = outbox.filter(
      (event) => event.eventType === "user.preferences.updated",
    );
    expect(preferenceEvents.length).toBeGreaterThanOrEqual(2);
    expect(
      preferenceEvents.every(
        (event) =>
          event.targetType === "user" &&
          event.targetId === admin.userId &&
          event.workspaceId === null,
      ),
    ).toBe(true);
    expect(
      preferenceEvents.some(
        (event) => event.payload.theme === "dark" && event.payload.locale === "ja",
      ),
    ).toBe(true);
  });

  it("commits one view and one event for concurrent retries, then permits a distinct operation", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "views-replay@example.com", "Views Replay");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Replay WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "Replay Project");
    const submit = (key: string, name = "Board") => api<ProjectViewTabResponse>(
      h, admin.jar, "POST", `/api/v1/projects/${projectId}/views`,
      { name, viewKind: "board", idempotencyKey: key },
    );
    const pair = await Promise.all([submit("first"), submit("first")]);
    expect(pair.map(r => r.status).sort()).toEqual([200, 201]);
    const id = pair[0]!.data.tab.id;
    expect(pair[1]!.data.tab.id).toBe(id);
    expect((await submit("first")).data.tab.id).toBe(id);
    expect((await submit("first", "Changed")).status).toBe(409);
    expect((await listTabs(h, admin.jar, projectId)).tabs.map(tab => tab.id)).toEqual([id]);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "project.view_tab.created").where("target_id", "=", id).execute()).toHaveLength(1);
    const next = await submit("next");
    expect(next.status).toBe(201);
    expect(next.data.tab.id).not.toBe(id);

    const legacy = (filters = {}) => api<ProjectViewTabResponse>(
      h, admin.jar, "POST", `/api/v1/projects/${projectId}/views`,
      { name: "Legacy", viewKind: "board", filters, isDefault: true },
    );
    const race = await Promise.all([legacy(), legacy()]);
    expect(race.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await legacy()).status).toBe(409);
    expect((await listTabs(h, admin.jar, projectId)).tabs.filter(tab => tab.name === "Legacy")).toHaveLength(1);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "project.view_tab.created").where("project_id", "=", projectId).execute()).toHaveLength(3);
    expect((await legacy({ completion: "incomplete" })).status).toBe(201);
  });

  it("creates, reads, renames, filters, defaults, reorders and deletes view tabs with idempotency and optimistic locking", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "views-admin@example.com", "Views Admin");
    const member = await signUpUser(h.app, "views-member@example.com", "Views Member");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(
        admin.userId,
        true,
        h.clock.now().toISOString(),
      );
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Views WS");
    await addWorkspaceMember(h, workspaceId, member.userId, "member");
    const projectId = await createProject(h, admin.jar, workspaceId, "Views Project");

    const title = "Board focus";
    const created = await createTab(h, admin.jar, projectId, {
      name: title,
      viewKind: "board",
      filters: {
        status: ["none"],
        completion: "incomplete",
        includeSubtasks: false,
      },
      isDefault: true,
      idempotencyKey: "view-tab-create-1",
    });
    expect(created.tab).toMatchObject({
      name: title,
      viewKind: "board",
      position: 0,
      isDefault: true,
      version: 1,
      projectId,
    });
    expect(created.idempotentReplay).toBe(false);

    const replay = await api<ProjectViewTabResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/views`,
      {
        name: title,
        viewKind: "board",
        filters: {
          status: ["none"],
          completion: "incomplete",
          includeSubtasks: false,
        },
        isDefault: true,
        idempotencyKey: "view-tab-create-1",
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.data.tab.id).toBe(created.tab.id);
    expect(replay.data.idempotentReplay).toBe(true);

    const idempotencyConflict = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/views`,
      {
        name: "Different payload",
        viewKind: "board",
        isDefault: true,
        idempotencyKey: "view-tab-create-1",
      },
    );
    expect(idempotencyConflict.status).toBe(409);
    expect(idempotencyConflict.data.error.code).toBe("CONFLICT");

    const second = await createTab(h, member.jar, projectId, {
      name: "Timeline plan",
      viewKind: "timeline",
      filters: { dueBucket: ["next_7_days"] },
    });
    expect(second.tab.position).toBe(1);
    expect(second.tab.isDefault).toBe(false);

    let listed = await listTabs(h, member.jar, projectId);
    expect(listed.tabs.map((tab) => tab.name)).toEqual([
      "Board focus",
      "Timeline plan",
    ]);

    const renamed = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${created.tab.id}`,
      { name: "Board command", expectedVersion: created.tab.version },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.tab.name).toBe("Board command");
    expect(renamed.data.tab.version).toBe(created.tab.version + 1);

    const filtered = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${second.tab.id}`,
      {
        filters: { completion: "completed", includeSubtasks: true },
        expectedVersion: second.tab.version,
      },
    );
    expect(filtered.status).toBe(200);
    expect(filtered.data.tab.filters).toEqual({
      completion: "completed",
      includeSubtasks: true,
    });
    expect(filtered.data.tab.version).toBe(second.tab.version + 1);

    const verifyEdit = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"]);
    expect((await api(h, member.jar, "PATCH", `/api/v1/projects/${projectId}/views/${created.tab.id}`, { name: "Missing" })).status).toBe(400);
    await verifyEdit();
    const stale = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${created.tab.id}`,
      { name: "Stale name", expectedVersion: created.tab.version },
    );
    expect(stale.status).toBe(409);
    expect(stale.data.error.code).toBe("VERSION_CONFLICT");
    await verifyEdit();
    expect(stale.data.error.currentVersion).toBe(created.tab.version + 1);

    // Making the second tab default clears the first tab and bumps its version.
    const makeSecondDefault = await api<ProjectViewTabResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${second.tab.id}`,
      { isDefault: true, expectedVersion: filtered.data.tab.version },
    );
    expect(makeSecondDefault.status).toBe(200);
    expect(makeSecondDefault.data.tab.isDefault).toBe(true);

    listed = await listTabs(h, member.jar, projectId);
    const firstAfterDefault = listed.tabs.find((tab) => tab.id === created.tab.id)!;
    const secondAfterDefault = listed.tabs.find((tab) => tab.id === second.tab.id)!;
    expect(secondAfterDefault.isDefault).toBe(true);
    expect(firstAfterDefault.isDefault).toBe(false);
    expect(firstAfterDefault.version).toBe(created.tab.version + 2);

    // Concurrent defaulting still converges on at most one default tab.
    const [concurrentA, concurrentB] = await Promise.all([
      api<ProjectViewTabResponse>(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/projects/${projectId}/views/${created.tab.id}`,
        { isDefault: true, expectedVersion: firstAfterDefault.version },
      ),
      api<ProjectViewTabResponse>(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/projects/${projectId}/views/${second.tab.id}`,
        { isDefault: true, expectedVersion: secondAfterDefault.version },
      ),
    ]);
    expect([concurrentA.status, concurrentB.status].every((status) =>
      [200, 409].includes(status),
    )).toBe(true);
    listed = await listTabs(h, admin.jar, projectId);
    expect(listed.tabs.filter((tab) => tab.isDefault)).toHaveLength(1);

    // Reorder happy path, missing/duplicate/foreign IDs -> 400.
    const ordered = [listed.tabs[1]!.id, listed.tabs[0]!.id];
    const reorder = await api<ProjectViewTabListResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/views/reorder`,
      { expectedOrder: listed.tabs.map(t => t.id), tabIds: ordered },
    );
    expect(reorder.status).toBe(200);
    const verifyOrder = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"]);
    expect((await api(h, member.jar, "POST", `/api/v1/projects/${projectId}/views/reorder`, { tabIds: ordered })).status).toBe(400);
    await verifyOrder();
    expect((await api(h, member.jar, "POST", `/api/v1/projects/${projectId}/views/reorder`,
      { expectedOrder: listed.tabs.map(t => t.id), tabIds: ordered })).status).toBe(409);
    await verifyOrder();
    expect(reorder.data.tabs.map((tab) => tab.id)).toEqual(ordered);
    expect(reorder.data.tabs.map((tab) => tab.position)).toEqual([0, 1]);

    for (const tabIds of [
      [ordered[0]],
      [ordered[0], ordered[0]],
      [ordered[0], "vtb_00000000000000000000000001"],
      ["not-a-tab-id"],
    ]) {
      const invalid = await api<ApiErrorResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/projects/${projectId}/views/reorder`,
        { tabIds },
      );
      expect(invalid.status, JSON.stringify(tabIds)).toBe(400);
      expect(invalid.data.error.code).toBe("VALIDATION_ERROR");
    }

    const otherProject = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Other Views Project",
    );
    const foreignTab = await createTab(h, admin.jar, otherProject, {
      name: "Foreign tab",
      viewKind: "list",
    });
    const mixedProject = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${projectId}/views/reorder`,
      { tabIds: [ordered[0], foreignTab.tab.id] },
    );
    expect(mixedProject.status).toBe(400);

    listed = await listTabs(h, member.jar, projectId);
    const currentFirst = listed.tabs.find(
      (tab) => tab.id === ordered[0],
    )!;
    const verifyDelete = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"]);
    expect((await api(h, member.jar, "DELETE", `/api/v1/projects/${projectId}/views/${currentFirst.id}`)).status).toBe(400);
    await verifyDelete();
    const staleDelete = await api<ApiErrorResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/projects/${projectId}/views/${currentFirst.id}?expectedVersion=${currentFirst.version + 5}`,
    );
    expect(staleDelete.status).toBe(409);
    expect(staleDelete.data.error.code).toBe("VERSION_CONFLICT");
    await verifyDelete();
    expect(staleDelete.data.error.currentVersion).toBe(currentFirst.version);

    const deleted = await api<DeleteProjectViewTabResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/projects/${projectId}/views/${currentFirst.id}?expectedVersion=${currentFirst.version}`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.data).toMatchObject({
      tabId: currentFirst.id,
      deleted: true,
    });
    listed = await listTabs(h, member.jar, projectId);
    expect(listed.tabs.some((tab) => tab.id === currentFirst.id)).toBe(false);
  });

  it("keeps explicit project defaults when legacy clients clear an unrelated flag", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "default20@example.com", "Owner");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Defaults");
    const project = await createProject(h, admin.jar, ws, "Defaults");
    const tab = (await createTab(h, admin.jar, project, { name: "Saved", viewKind: "timeline", isDefault: true })).tab;
    const path = `/api/v1/projects/${project}/views`;
    const read = async () => (await api<ProjectViewTabListResponse>(h, admin.jar, "GET", path)).data.settings!;
    const write = async (scope: string, defaultKey: string | null) => {
      const layout = { order: [...PROJECT_TAB_KEYS, tab.id], hidden: [], defaultKey };
      const expectedRevision = (await read()).revision;
      expect((await api(h, admin.jar, "PUT", path + "/settings", { scope, layout, expectedRevision })).status).toBe(200);
    };
    await write("personal", null);
    expect((await read()).personal?.defaultKey).toBeNull();
    await write("shared", "board");
    const legacy = (expectedVersion: number, isDefault: boolean) =>
      api<ProjectViewTabResponse>(h, admin.jar, "PATCH", path + "/" + tab.id, { expectedVersion, isDefault });
    const cleared = await legacy(tab.version, false);
    expect(cleared.status).toBe(200);
    expect((await read()).shared?.defaultKey).toBe("board");
    const restored = await legacy(cleared.data.tab.version, true);
    expect((await read()).shared?.defaultKey).toBe(tab.id);
    expect((await legacy(restored.data.tab.version, false)).status).toBe(200);
    expect((await read()).shared?.defaultKey).toBeNull();
  });

  it("keeps mixed tab settings private, protects shared layouts and rejects stale revisions", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "owner20@example.com", "Owner");
    const viewer = await signUpUser(h.app, "reader20@example.com", "Reader");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Layout");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    const project = await createProject(h, admin.jar, ws, "Tabs");
    const tab = (await createTab(h, admin.jar, project, { name: "Saved", viewKind: "list" })).tab;
    const path = `/api/v1/projects/${project}/views`;
    const read = async (jar: CookieJar) => (await api<ProjectViewTabListResponse>(h, jar, "GET", path)).data.settings!;
    const save = (jar: CookieJar, expectedRevision: string, layout: unknown, scope = "personal") =>
      api<ProjectViewTabListResponse>(h, jar, "PUT", path + "/settings", { expectedRevision, scope, layout });
    const start = (await read(viewer.jar)).revision;
    const order = [tab.id, ...PROJECT_TAB_KEYS];
    const layout = { order, hidden: ["calendar"], defaultKey: tab.id };
    for (const bad of [{ order: order.slice(1) }, { order: [...order.slice(1), "list"] },
      { hidden: ["unknown"] }, { hidden: order }, { defaultKey: "calendar" }, { hidden: [tab.id] }]) {
      expect((await save(viewer.jar, start, { ...layout, ...bad })).status).toBe(400);
    }
    expect((await save(viewer.jar, start, layout, "shared")).status).toBe(403);
    expect((await save(viewer.jar, start, layout)).status).toBe(200);
    const verifySettings = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"]);
    expect((await api(h, viewer.jar, "PUT", path + "/settings", { scope: "personal", layout: null })).status).toBe(400);
    await verifySettings();
    expect((await save(viewer.jar, start, null)).status).toBe(409);
    await verifySettings();
    const own = await read(viewer.jar);
    expect(own.personal).toEqual(layout);
    expect((await read(admin.jar)).personal).toBeNull();
    const shared = { ...layout, defaultKey: "board" };
    expect((await save(admin.jar, start, shared, "shared")).status).toBe(200);
    expect((await save(viewer.jar, own.revision, null)).status).toBe(409);
    const current = await read(viewer.jar);
    expect(current.shared).toEqual(shared);
    expect(current.personal).toEqual(layout);
    expect((await save(viewer.jar, current.revision, null)).status).toBe(200);
    const reset = await read(viewer.jar);
    expect(reset.personal).toBeNull();
    expect((await api(h, admin.jar, "DELETE", path + "/" + tab.id + "?expectedVersion=" + tab.version)).status).toBe(200);
    expect((await save(admin.jar, (await read(admin.jar)).revision, layout)).status).toBe(400);
    expect((await read(viewer.jar)).shared?.order).toEqual(PROJECT_TAB_KEYS);
    expect((await save(viewer.jar, reset.revision, null)).status).toBe(409);
  });

  it("separates outsider 404s, viewer read-only access, count limits and SSE access", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "rbac-admin@example.com", "RBAC Admin");
    const member = await signUpUser(h.app, "rbac-member@example.com", "RBAC Member");
    const viewer = await signUpUser(h.app, "rbac-viewer@example.com", "RBAC Viewer");
    const outsider = await signUpUser(
      h.app,
      "rbac-outsider@example.com",
      "RBAC Outsider",
    );
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(
        admin.userId,
        true,
        h.clock.now().toISOString(),
      );
    });
    const workspaceId = await createWorkspace(h, admin.jar, "RBAC WS");
    await addWorkspaceMember(h, workspaceId, member.userId, "member");
    await addWorkspaceMember(h, workspaceId, viewer.userId, "viewer");
    await addWorkspaceMember(h, workspaceId, outsider.userId, "member");

    const publicProject = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Public Views",
    );
    const privateProject = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Private Views",
      "private",
    );
    await addProjectMember(h, privateProject, member.userId, "member");

    const tab = await createTab(h, admin.jar, publicProject, {
      name: "Public board",
      viewKind: "board",
    });

    // Viewer: list works, every write is forbidden.
    const viewerList = await api<ProjectViewTabListResponse>(
      h,
      viewer.jar,
      "GET",
      `/api/v1/projects/${publicProject}/views`,
    );
    expect(viewerList.status).toBe(200);
    expect(viewerList.data.tabs).toHaveLength(1);

    for (const [method, path, body] of [
      [
        "POST",
        `/api/v1/projects/${publicProject}/views`,
        { name: "Viewer tab", viewKind: "list" },
      ],
      [
        "PATCH",
        `/api/v1/projects/${publicProject}/views/${tab.tab.id}`,
        { name: "Viewer rename", expectedVersion: tab.tab.version },
      ],
      [
        "POST",
        `/api/v1/projects/${publicProject}/views/reorder`,
        { tabIds: [tab.tab.id] },
      ],
      [
        "DELETE",
        `/api/v1/projects/${publicProject}/views/${tab.tab.id}?expectedVersion=${tab.tab.version}`,
        undefined,
      ],
    ] as const) {
      const verifyDenied = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"], {
        workspace_id: workspaceId, actor_user_id: viewer.userId, channel: "web",
        event_type: method === "DELETE" ? "project.view_tab.delete.denied" : "project.view_tab.write.denied",
        target_id: method === "POST" ? publicProject : tab.tab.id, reason_code: "FORBIDDEN",
      });
      const denied = await api<ApiErrorResponse>(
        h,
        viewer.jar,
        method,
        path,
        body,
      );
      expect(denied.status, `${method} ${path}`).toBe(403);
      expect(denied.data.error.code).toBe("FORBIDDEN");
      await verifyDenied();
    }

    // Outsider (not a private-project member): every operation is a 404.
    const privateRbacTab = await createTab(h, admin.jar, privateProject, {
      name: "Private RBAC tab",
      viewKind: "list",
    });
    for (const [method, path, body] of [
      ["GET", `/api/v1/projects/${privateProject}/views`, undefined],
      [
        "POST",
        `/api/v1/projects/${privateProject}/views`,
        { name: "Sneaky", viewKind: "list" },
      ],
      [
        "PATCH",
        `/api/v1/projects/${privateProject}/views/${privateRbacTab.tab.id}`,
        { name: "Sneaky rename", expectedVersion: privateRbacTab.tab.version },
      ],
      [
        "POST",
        `/api/v1/projects/${privateProject}/views/reorder`,
        { tabIds: [privateRbacTab.tab.id] },
      ],
      [
        "DELETE",
        `/api/v1/projects/${privateProject}/views/${privateRbacTab.tab.id}?expectedVersion=${privateRbacTab.tab.version}`,
        undefined,
      ],
    ] as const) {
      const hidden = await api<ApiErrorResponse>(
        h,
        outsider.jar,
        method,
        path,
        body,
      );
      expect(hidden.status, `${method} ${path}`).toBe(404);
      expect(hidden.data.error.code).toBe("NOT_FOUND");
    }

    // SSE: public project events reach workspace viewers; private events do not.
    const sseProject = await createProject(
      h,
      admin.jar,
      workspaceId,
      "SSE Views",
    );
    await createTab(h, admin.jar, sseProject, {
      name: "SSE board",
      viewKind: "board",
    });
    await createTab(h, admin.jar, sseProject, {
      name: "SSE timeline",
      viewKind: "timeline",
    });

    const memberSse = await connectSse(h, member.jar, workspaceId);
    const outsiderSse = await connectSse(h, outsider.jar, workspaceId);
    for (const [client, label] of [
      [memberSse, "member"],
      [outsiderSse, "outsider"],
    ] as const) {
      await client.waitForFrame(
        (frame) => (frame.data as { type?: string }).type === "ready",
        `${label} sse ready`,
      );
    }

    const sseCreated = await createTab(h, admin.jar, sseProject, {
      name: "SSE created",
      viewKind: "list",
    });
    await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; projectId?: string };
        return (
          data.eventType === "project.view_tab.created" &&
          data.projectId === sseProject
        );
      },
      "public view tab created",
    );

    const sseTabs = await listTabs(h, admin.jar, sseProject);
    const sseFirst = sseTabs.tabs[0]!;
    const sseUpdated = await api<ProjectViewTabResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${sseProject}/views/${sseFirst.id}`,
      { name: "SSE board renamed", expectedVersion: sseFirst.version },
    );
    expect(sseUpdated.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "project.view_tab.updated" && e.targetId === sseFirst.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; projectId?: string };
        return (
          data.eventType === "project.view_tab.updated" &&
          data.projectId === sseProject
        );
      },
      "public view tab updated",
    );

    const reorderIds = sseTabs.tabs
      .map((tab) => tab.id)
      .reverse();
    const sseReordered = await api<ProjectViewTabListResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${sseProject}/views/reorder`,
      { expectedOrder: sseTabs.tabs.map(t => t.id), tabIds: reorderIds },
    );
    expect(sseReordered.status).toBe(200);
    await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; projectId?: string };
        return (
          data.eventType === "project.view_tab.reordered" &&
          data.projectId === sseProject
        );
      },
      "public view tab reordered",
    );

    const sseDeleted = await api<DeleteProjectViewTabResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${sseProject}/views/${sseCreated.tab.id}?expectedVersion=${sseCreated.tab.version}`,
    );
    expect(sseDeleted.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "project.view_tab.deleted" && e.targetId === sseCreated.tab.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; projectId?: string };
        return (
          data.eventType === "project.view_tab.deleted" &&
          data.projectId === sseProject
        );
      },
      "public view tab deleted",
    );

    // Private project writes are visible to project members but never to a
    // workspace member who is outside the private project.
    const privateTab = await createTab(h, admin.jar, privateProject, {
      name: "Private board",
      viewKind: "board",
    });
    const privateSecond = await createTab(h, admin.jar, privateProject, {
      name: "Private timeline",
      viewKind: "timeline",
    });
    const privateCreated = await createTab(h, admin.jar, privateProject, {
      name: "Private extra",
      viewKind: "list",
    });
    const privateUpdated = await api<ProjectViewTabResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${privateProject}/views/${privateTab.tab.id}`,
      { name: "Private board renamed", expectedVersion: privateTab.tab.version },
    );
    expect(privateUpdated.status).toBe(200);
    const privateReordered = await api<ProjectViewTabListResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privateProject}/views/reorder`,
      {
        expectedOrder: [privateRbacTab.tab.id, privateTab.tab.id, privateSecond.tab.id, privateCreated.tab.id],
        tabIds: [
          privateSecond.tab.id,
          privateTab.tab.id,
          privateRbacTab.tab.id,
          privateCreated.tab.id,
        ],
      },
    );
    expect(privateReordered.status).toBe(200);
    const privateRemoved = await api<DeleteProjectViewTabResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${privateProject}/views/${privateCreated.tab.id}?expectedVersion=${privateCreated.tab.version}`,
    );
    expect(privateRemoved.status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 300));
    const outsiderLeaked = outsiderSse.frames.filter((frame) => {
      const data = frame.data as { eventType?: string; projectId?: string };
      return (
        typeof data.eventType === "string" &&
        data.eventType.startsWith("project.view_tab.") &&
        data.projectId === privateProject
      );
    });
    expect(outsiderLeaked, "private view-tab events must not leak").toEqual([]);
    const memberPrivateEvents = memberSse.frames.filter((frame) => {
      const data = frame.data as { eventType?: string; projectId?: string };
      return (
        typeof data.eventType === "string" &&
        data.eventType.startsWith("project.view_tab.") &&
        data.projectId === privateProject
      );
    });
    expect(memberPrivateEvents.length).toBeGreaterThan(0);

    // Count limit: seed MAX (20) tabs, the next create is a 409.
    const limitProject = await createProject(
      h,
      admin.jar,
      workspaceId,
      "Limit Views",
    );
    const nowIso = h.clock.now().toISOString();
    await h.db.uow.run(async (repos) => {
      for (let index = 0; index < 20; index += 1) {
        await repos.projectViewTabs.create({
          id: createSystemIdGenerator().next("vtb"),
          workspaceId: workspaceId as never,
          projectId: limitProject as never,
          name: `Seeded ${index}`,
          viewKind: "list",
          filters: {},
          position: index,
          isDefault: false,
          createdBy: admin.userId,
          createdAt: nowIso,
        });
      }
    });
    const overLimit = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${limitProject}/views`,
      { name: "One too many", viewKind: "list" },
    );
    expect(overLimit.status).toBe(409);
    expect(overLimit.data.error.code).toBe("CONFLICT");
  });

  it("exposes symmetric MCP view tools and denies viewer writes", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "mcp21-admin@example.com", "MCP21 Admin");
    const member = await signUpUser(h.app, "mcp21-member@example.com", "MCP21 Member");
    const viewer = await signUpUser(h.app, "mcp21-viewer@example.com", "MCP21 Viewer");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(
        admin.userId,
        true,
        h.clock.now().toISOString(),
      );
    });
    const workspaceId = await createWorkspace(h, admin.jar, "MCP Views WS");
    await addWorkspaceMember(h, workspaceId, member.userId, "member");
    await addWorkspaceMember(h, workspaceId, viewer.userId, "viewer");
    const projectId = await createProject(
      h,
      admin.jar,
      workspaceId,
      "MCP Views Project",
    );

    const mcp = await createMcpHarness(h);
    await mcp.registerToken("admin-token", admin.userId, "mcp21-admin@example.com");
    await mcp.registerToken("member-token", member.userId, "mcp21-member@example.com");
    await mcp.registerToken("viewer-token", viewer.userId, "mcp21-viewer@example.com");
    const adminSession = await mcp.openSession("admin-token");
    const memberSession = await mcp.openSession("member-token");
    const viewerSession = await mcp.openSession("viewer-token");
    let requestId = 2;

    const listEmpty = await mcp.callTool(
      "admin-token",
      adminSession,
      "list_project_views",
      { projectId },
      requestId++,
    );
    expect(listEmpty.isError).toBe(false);
    expect(listEmpty.payload.tabs).toEqual([]);

    const created = await mcp.callTool(
      "member-token",
      memberSession,
      "create_project_view",
      {
        projectId,
        name: "MCP Board",
        viewKind: "board",
        filters: { status: ["none"] },
        isDefault: true,
        idempotencyKey: "mcp-view-1",
      },
      requestId++,
    );
    expect(created.isError).toBe(false);
    const createdTab = created.payload.tab as {
      id: string;
      name: string;
      version: number;
      isDefault: boolean;
    };
    expect(createdTab).toMatchObject({ name: "MCP Board", isDefault: true });

    const replay = await mcp.callTool(
      "member-token",
      memberSession,
      "create_project_view",
      {
        projectId,
        name: "MCP Board",
        viewKind: "board",
        filters: { status: ["none"] },
        isDefault: true,
        idempotencyKey: "mcp-view-1",
      },
      requestId++,
    );
    expect(replay.isError).toBe(false);
    expect(replay.payload.idempotentReplay).toBe(true);

    const list = await mcp.callTool(
      "viewer-token",
      viewerSession,
      "list_project_views",
      { projectId },
      requestId++,
    );
    expect(list.isError).toBe(false);
    expect((list.payload.tabs as unknown[]).length).toBe(1);

    const second = await mcp.callTool(
      "member-token",
      memberSession,
      "create_project_view",
      { idempotencyKey: "test-op-2", projectId, name: "MCP Timeline", viewKind: "timeline" },
      requestId++,
    );
    expect(second.isError).toBe(false);
    const secondTab = second.payload.tab as { id: string; version: number };

    const asMember = (name: string) => async (args: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"]);
      const result = await mcp.callTool("member-token", memberSession, name, { projectId, ...args }, requestId++);
      await verify();
      return result;
    };
    await expectMcpPreconditions(asMember("update_project_view"),
      { tabId: createdTab.id, name: "Rejected" }, createdTab.version + 1);
    await expectMcpPreconditions(asMember("delete_project_view"),
      { tabId: secondTab.id }, secondTab.version + 1);
    await expectMcpPreconditions(asMember("reorder_project_views"),
      { tabIds: [secondTab.id, createdTab.id] }, [secondTab.id, createdTab.id], "expectedOrder");
    const updated = await mcp.callTool(
      "member-token",
      memberSession,
      "update_project_view",
      {
        projectId,
        tabId: createdTab.id,
        name: "MCP Board renamed",
        expectedVersion: createdTab.version,
      },
      requestId++,
    );
    expect(updated.isError).toBe(false);
    expect((updated.payload.tab as { name: string }).name).toBe(
      "MCP Board renamed",
    );

    const reordered = await mcp.callTool(
      "member-token",
      memberSession,
      "reorder_project_views",
      { projectId, expectedOrder: [createdTab.id, secondTab.id], tabIds: [secondTab.id, createdTab.id] },
      requestId++,
    );
    expect(reordered.isError).toBe(false);
    expect(
      (reordered.payload.tabs as Array<{ id: string }>).map((tab) => tab.id),
    ).toEqual([secondTab.id, createdTab.id]);

    // Admin exercises the same five tools (list above + create/update/reorder/delete).
    const adminCreated = await mcp.callTool(
      "admin-token",
      adminSession,
      "create_project_view",
      { idempotencyKey: "test-op-1", projectId, name: "Admin view", viewKind: "calendar" },
      requestId++,
    );
    expect(adminCreated.isError).toBe(false);
    const adminTab = adminCreated.payload.tab as { id: string; version: number };
    const adminUpdated = await mcp.callTool(
      "admin-token",
      adminSession,
      "update_project_view",
      {
        projectId,
        tabId: adminTab.id,
        name: "Admin view renamed",
        expectedVersion: adminTab.version,
      },
      requestId++,
    );
    expect(adminUpdated.isError).toBe(false);
    const adminReordered = await mcp.callTool(
      "admin-token",
      adminSession,
      "reorder_project_views",
      { projectId, expectedOrder: [secondTab.id, createdTab.id, adminTab.id], tabIds: [adminTab.id, secondTab.id, createdTab.id] },
      requestId++,
    );
    expect(adminReordered.isError).toBe(false);
    const adminDeleted = await mcp.callTool(
      "admin-token",
      adminSession,
      "delete_project_view",
      {
        projectId,
        tabId: adminTab.id,
        expectedVersion: adminTab.version + 1,
      },
      requestId++,
    );
    expect(adminDeleted.isError).toBe(false);

    const guardView = (target: string, deleting = false) =>
      guardRejectedWrite(h.db, ["project_view_tabs", "project_tab_settings"], {
        workspace_id: workspaceId, actor_user_id: viewer.userId, channel: "mcp",
        event_type: deleting ? "project.view_tab.delete.denied" : "project.view_tab.write.denied",
        target_id: target, reason_code: "FORBIDDEN",
      });
    const verifyWriteDenied = await guardView(projectId);
    const viewerWrite = await mcp.callTool(
      "viewer-token",
      viewerSession,
      "create_project_view",
      { idempotencyKey: "test-op-0", projectId, name: "Viewer write", viewKind: "list" },
      requestId++,
    );
    expect(viewerWrite.isError).toBe(true);
    expect(viewerWrite.payload).toMatchObject({ error: { status: 403, code: "FORBIDDEN" } });
    await verifyWriteDenied();

    const verifyUpdateDenied = await guardView(createdTab.id);
    const viewerUpdate = await mcp.callTool(
      "viewer-token",
      viewerSession,
      "update_project_view",
      {
        projectId,
        tabId: createdTab.id,
        name: "Viewer update",
        expectedVersion: createdTab.version + 1,
      },
      requestId++,
    );
    expect(viewerUpdate.isError).toBe(true);
    expect(viewerUpdate.payload).toMatchObject({ error: { status: 403, code: "FORBIDDEN" } });
    await verifyUpdateDenied();

    const verifyReorderDenied = await guardView(projectId);
    const viewerReorder = await mcp.callTool(
      "viewer-token",
      viewerSession,
      "reorder_project_views",
      { projectId, expectedOrder: [createdTab.id, secondTab.id], tabIds: [secondTab.id, createdTab.id] },
      requestId++,
    );
    expect(viewerReorder.isError).toBe(true);
    expect(viewerReorder.payload).toMatchObject({ error: { status: 403, code: "FORBIDDEN" } });
    await verifyReorderDenied();

    const verifyDeleteDenied = await guardView(secondTab.id, true);
    const viewerDelete = await mcp.callTool(
      "viewer-token",
      viewerSession,
      "delete_project_view",
      { projectId, tabId: secondTab.id, expectedVersion: secondTab.version },
      requestId++,
    );
    expect(viewerDelete.isError).toBe(true);
    expect(viewerDelete.payload).toMatchObject({ error: { status: 403, code: "FORBIDDEN" } });
    await verifyDeleteDenied();

    const deleted = await mcp.callTool(
      "member-token",
      memberSession,
      "delete_project_view",
      {
        projectId,
        tabId: secondTab.id,
        expectedVersion: secondTab.version,
      },
      requestId++,
    );
    expect(deleted.isError).toBe(false);
    expect(deleted.payload.deleted).toBe(true);

    const after = await mcp.callTool(
      "admin-token",
      adminSession,
      "list_project_views",
      { projectId },
      requestId++,
    );
    expect(after.isError).toBe(false);
    expect((after.payload.tabs as unknown[]).length).toBe(1);

    const memberAfter = await mcp.callTool(
      "member-token",
      memberSession,
      "list_project_views",
      { projectId },
      requestId++,
    );
    expect(memberAfter.isError).toBe(false);
    expect((memberAfter.payload.tabs as unknown[]).length).toBe(1);
  });

  it("migrates v18 to v19 and preserves preferences and view tabs across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();
    const wsId = idGen.next("wks");
    const prjId = idGen.next("prj");
    const usrId = idGen.next("usr");
    const tabId = idGen.next("vtb");
    const nowIso = "2026-12-03T09:00:00.000Z";

    const seed = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "mig21@example.com",
          displayName: "Migration User 21",
          createdAt: nowIso,
        });
        await repos.workspaces.create({
          id: wsId,
          slug: "mig-21",
          name: "Migration 21",
          createdAt: nowIso,
        });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Migrated Views",
          description: "",
          createdAt: nowIso,
        });
        await repos.userUiPreferences.upsert({
          userId: usrId,
          theme: "dark",
          sidebarWidth: 312,
          sidebarCollapsed: true,
          locale: "ja",
          updatedAt: nowIso,
        });
        await repos.projectViewTabs.create({
          id: tabId,
          workspaceId: wsId,
          projectId: prjId,
          name: "Migrated board",
          viewKind: "board",
          filters: { status: ["none"], includeSubtasks: false },
          position: 0,
          isDefault: true,
          createdBy: usrId,
          createdAt: nowIso,
        });
      });
    };

    const verify = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        const preferences = await repos.userUiPreferences.findByUserId(usrId);
        expect(preferences).toMatchObject({
          theme: "dark",
          sidebarWidth: 312,
          sidebarCollapsed: true,
          locale: "ja",
          updatedAt: nowIso,
        });
        const tabs = await repos.projectViewTabs.listByProject(prjId);
        expect(tabs).toHaveLength(1);
        expect(tabs[0]).toMatchObject({
          id: tabId,
          name: "Migrated board",
          viewKind: "board",
          filters: { status: ["none"], includeSubtasks: false },
          position: 0,
          isDefault: true,
          version: 1,
          createdBy: usrId,
        });
      });
    };

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-21-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 18 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({
        appliedVersions: [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
        currentVersion: 90,
      });
      await seed(srcDb);
      const backup = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(backup.encrypted).toBe(true);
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
        await verify(dstDb);
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_21_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_21_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 18 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({
        appliedVersions: [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
        currentVersion: 90,
      });
      await seed(srcDb);

      const pgTmpDir = mkdtempSync(join(tmpdir(), "prood-21-pg-bak-"));
      extraTempDirs.push(pgTmpDir);
      const bakPath = join(pgTmpDir, "backup-pg.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.encrypted).toBe(true);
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
        await verify(dstDb);
      } finally {
        await dstDb.close();
      }
    }
  });

  it("preserves unrelated user UI preference fields during concurrent PATCH requests", async () => {
    const h = await createHarness();
    const user = await signUpUser(
      h.app,
      "concurrent-prefs@example.com",
      "Concurrent Prefs User",
    );

    const concurrentEdits = async (edits: object[], expectedUpdatedAt: string | null) => {
      const path = "/api/v1/me/preferences";
      const apply = (edit: object, version: string | null) =>
        api<UserUiPreferencesResponse>(h, user.jar, "PATCH", path, { ...edit, expectedUpdatedAt: version });
      const results = await Promise.all(edits.map(edit => apply(edit, expectedUpdatedAt)));
      expect(results.map(r => r.status).sort()).toEqual([200, 409, 409, 409]);
      for (const [i, result] of results.entries()) {
        if (result.status === 200) continue;
        const fresh = await api<UserUiPreferencesResponse>(h, user.jar, "GET", path);
        expect((await apply(edits[i]!, fresh.data.preferences.updatedAt)).status).toBe(200);
      }
    };
    // Concurrent first-time creation (no existing user_ui_preferences row yet).
    const firstWave = [{ theme: "dark" }, { sidebarWidth: 320 }, { sidebarCollapsed: true }, { locale: "ja" }];
    await concurrentEdits(firstWave, null);

    const afterFirstWave = await api<UserUiPreferencesResponse>(
      h,
      user.jar,
      "GET",
      "/api/v1/me/preferences",
    );
    expect(afterFirstWave.status).toBe(200);
    expect(afterFirstWave.data.preferences).toMatchObject({
      theme: "dark",
      sidebarWidth: 320,
      sidebarCollapsed: true,
      locale: "ja",
    });

    // Concurrent updates against the existing row preserve disjoint fields too.
    const secondWave = [{ theme: "light" }, { sidebarWidth: 280 }, { sidebarCollapsed: false }, { locale: null }];
    await concurrentEdits(secondWave, afterFirstWave.data.preferences.updatedAt);

    const afterSecondWave = await api<UserUiPreferencesResponse>(
      h,
      user.jar,
      "GET",
      "/api/v1/me/preferences",
    );
    expect(afterSecondWave.status).toBe(200);
    expect(afterSecondWave.data.preferences).toMatchObject({
      theme: "light",
      sidebarWidth: 280,
      sidebarCollapsed: false,
      locale: null,
    });
  });

  it("rejects non-empty task filters on dashboard and notes view tabs while allowing unfiltered ones", async () => {
    const h = await createHarness();
    const admin = await signUpUser(
      h.app,
      "dashboard-tab-admin@example.com",
      "Dashboard Tab Admin",
    );
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(
        admin.userId,
        true,
        h.clock.now().toISOString(),
      );
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Tab Filter WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "Tab Filter Project");

    // Creating dashboard or notes tabs with active task filters is rejected (400).
    for (const kind of ["dashboard", "notes"] as const) {
      const rejected = await api(h, admin.jar, "POST", `/api/v1/projects/${projectId}/views`, {
        name: `Filtered ${kind}`,
        viewKind: kind,
        filters: { completion: "incomplete", assignee: ["me"] },
      });
      expect(rejected.status).toBe(400);

      // Creating without filters succeeds.
      const created = await createTab(h, admin.jar, projectId, {
        name: `Clean ${kind}`,
        viewKind: kind,
      });
      expect(created.tab.filters).toEqual({});

      // Updating an existing dashboard/notes tab with active task filters is rejected (400).
      const rejectedUpdate = await api(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/projects/${projectId}/views/${created.tab.id}`,
        {
          filters: { dueBucket: ["overdue"] },
          expectedVersion: created.tab.version,
        },
      );
      expect(rejectedUpdate.status).toBe(400);
    }

    // Switching a filtered list tab to dashboard without clearing filters is also rejected (400).
    const filteredList = await createTab(h, admin.jar, projectId, {
      name: "Filtered List",
      viewKind: "list",
      filters: { completion: "incomplete" },
    });
    const invalidKindSwitch = await api(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${filteredList.tab.id}`,
      {
        viewKind: "dashboard",
        expectedVersion: filteredList.tab.version,
      },
    );
    expect(invalidKindSwitch.status).toBe(400);

    // Clearing filters while switching to dashboard succeeds cleanly.
    const validKindSwitch = await api<ProjectViewTabResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${projectId}/views/${filteredList.tab.id}`,
      {
        viewKind: "dashboard",
        filters: {},
        expectedVersion: filteredList.tab.version,
      },
    );
    expect(validKindSwitch.status).toBe(200);
    expect(validKindSwitch.data.tab.viewKind).toBe("dashboard");
    expect(validKindSwitch.data.tab.filters).toEqual({});
  });
});
