import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import { CONTRACT_VERSION } from "@prood/contracts";
import { fixtureWrite } from "../fixture-submission.js";
import { deliverOne } from "../../apps/worker/src/task-notifications.js";
import { checkIntegrationResponse } from "../integration-task-schema.js";
import { guardWorkerDenial, guardRejectedWrite, taskTargets, mutationState } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeBusinessApp,
  type BusinessAppHandler,
  exchangeBusinessAppSecret,
  createAttachmentUseCases,
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  DeleteProjectResponse,
  DeleteUserFavoriteResponse,
  ProjectListResponse,
  ProjectResponse,
  ProjectSectionResponse,
  ProjectViewTabResponse,
  ScheduledJobListResponse,
  ScheduledJobResponse,
  SidebarProjectOrderResponse,
  TaskListResponse,
  TaskDetailResponse,
  TaskResponse,
  UserFavoriteListResponse,
  UserFavoriteResponse,
  UserRecentListResponse,
  UserRecentResponse,
} from "@prood/contracts";
import type { ProjectId, SectionId, TaskPublicId, UserId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  createWorkerService,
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
import { createApp, runAdminCli } from "@prood/server";

const projectTargets = [
  ...taskTargets, "projects", "project_memberships", "project_statuses", "project_sections",
  "project_view_tabs", "scheduled_jobs", "portfolio_projects", "user_favorites",
] as const;

const AUTH_SECRET = "prood-stage5a-34-lifecycle-secret32";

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
  storage?: ReturnType<typeof createLocalFsAttachmentStorage>;
  auth: ReturnType<typeof createBetterAuthAdapter>;
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];

afterEach(async () => {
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

async function createHarness(targetVersion?: number, storage?: Harness["storage"]): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-07T02:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-34-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_34_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await createPostgresSchema(databaseUrl, schemaName);
    db = createPostgresDatabase({
      connectionString: databaseUrl,
      schema: schemaName,
    });
  }

  await db.migrate(targetVersion ? { targetVersion } : undefined);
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
  const app = createApp({
    ...(storage && { attachmentStorage: storage }),
    workerService: createWorkerService(db, { now: () => clock.now() }),
    businessAppHttps: true,
    integrationBaseUrl: "https://prood.test",
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub: createRealtimeHub(),
  });

  const harness: Harness = {
    ...(storage && { storage }),
    auth,
    driver,
    db,
    app,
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
  h: Harness,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await h.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await h.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  if (isInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", body.user.id)
      .execute();
  }
  return { jar, userId: body.user.id };
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
  return { status: res.status, data: (await res.json()) as T };
}

async function callMcpTool(
  h: Harness,
  userId: UserId,
  email: string,
  name: string,
  args: Record<string, unknown>,
  requestId: number,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const identityRow = await h.db.kysely
    .selectFrom("auth_identities")
    .select("auth_subject")
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();

  await grantTestClient(h.db.uow, "mcp-34-client");
  const server = createProodMcpServer({
    ...(h.storage && { attachmentUseCases: createAttachmentUseCases({
      uow: h.db.uow, idGenerator: createSystemIdGenerator(), clock: h.clock, storage: h.storage,
    }) }),
    knowledgeUseCases: createKnowledgeUseCases({ uow: h.db.uow, idGenerator: createSystemIdGenerator(), clock: h.clock }),
    resource: "http://prood.test/mcp",
    trustedOrigins: ["http://prood.test"],
    uow: h.db.uow,
    idGenerator: createSystemIdGenerator(),
    clock: h.clock,
    tokenVerifier: {
      verifyBearerToken: async () => ({
        ok: true as const,
        token: {
          subject: identityRow.auth_subject,
          clientId: "mcp-34-client",
          scopes: ["prood:read", "prood:write", "prood:whoami"],
          audience: "http://prood.test/mcp",
          issuer: "http://prood.test",
          expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
          email,
          emailVerified: true,
          name: email,
        },
      }),
      getProtectedResourceMetadata: () => ({}),
      getAuthorizationServerMetadata: async () => ({}),
    },
  });

  const initRes = await server.handleRequest(
    new Request("http://prood.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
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
  const sessionId = initRes.headers.get("mcp-session-id")!;

  const res = await server.handleRequest(
    new Request("http://prood.test/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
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
  const raw = await res.text();
  const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
  const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  if (rpc.error) {
    return { isError: true, payload: { error: rpc.error.message } };
  }
  const text = rpc.result?.content?.[0]?.text ?? "{}";
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(text) as Record<string, unknown>;
  } catch {
    payload = { rawText: text };
  }
  return {
    isError: Boolean(rpc.result?.isError),
    payload,
  };
}

describe("Stage 5A PR 34 — Project Lifecycle, Clone, Favorites & Recents", () => {
  async function businessAppFixture(visibility: "workspace" | "private" = "workspace", targetVersion?: number, storage?: Harness["storage"]) {
    const h = await createHarness(targetVersion, storage);
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const actor = { actorType: "user", channel: "web", userId: admin.userId } as const;
    const ws = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Apps", slug: "apps" });
    const workspaceId = ws.data.workspace.id;
    const project = await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${workspaceId}/projects`,
      { name: "Source", color: "blue", icon: "rocket", visibility });
    const projectId = project.data.project.id;
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: h.db.uow, idGenerator: ids, clock: h.clock });
    async function register(displayName: string, operations = ["task.create"]) {
      const created = await work.manageBusinessApps(actor, workspaceId, { kind: "create", input: {
        displayName, origin: "https://crm.example", ownerId: admin.userId, projectIds: [projectId],
        operations,
      } });
      if (!created.ok) throw new Error(created.code);
      const id = created.data.apps[0]!.id;
      const secret = await work.manageBusinessApps(actor, workspaceId, { kind: "rotate", id, input: { expectedVersion: 1 } });
      if (!secret.ok || !secret.data.clientSecret) throw new Error("Missing secret");
      const issue = async () => {
        const res = await work.issueBusinessAppToken({ clientId: id, secret: secret.data.clientSecret! });
        if (!("accessToken" in res)) throw new Error(res.error);
        return res.accessToken;
      };
      return { id, issue, secret: secret.data.clientSecret, token: await issue() };
    }
    const handler: BusinessAppHandler = async (repos, principal) => {
      expect(Object.keys(principal).sort()).toEqual(["appId", "workspaceId"]);
      const task = await repos.tasks.create({
        id: ids.next("tsk"), workspaceId, projectId, parentTaskId: null, statusId: null,
        title: "Task", description: "", assigneeId: null, createdBy: null, dueOn: null,
        position: 0, createdAt: h.clock.now().toISOString(),
      });
      return { id: task.id, version: task.version, state: "triage", result: "created" };
    };
    return { h, admin, actor, workspaceId, projectId, ids, work, register, handler };
  }

  it("rejects business app writes without task or receipt changes and audits each refusal", async () => {
    const { h, admin, actor, workspaceId, projectId, ids, work, register } = await businessAppFixture();
    const other = await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${workspaceId}/projects`,
      { name: "Not granted", color: "blue", icon: "rocket" });
    expect(other.status).toBe(201);
    const app = await register("CRM");
    const request = { workspaceId, projectId, operation: "task.create" as const,
      idempotencyKey: "not-applied", input: { title: "Not applied" } };
    async function expectGranted(token: string) {
      const principal = await h.db.uow.run(repos => authorizeBusinessApp(repos, token, h.clock.now(),
        { workspaceId, projectId, operation: request.operation }, ids));
      expect(principal).toEqual({ appId: app.id, workspaceId });
    }
    const decisions = () => h.db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "in", ["business_app.access.allowed", "business_app.access.denied",
        "business_app.operation.succeeded", "business_app.operation.denied"]).execute();
    async function refuse(status: 401 | 403 | 404, patch: {
      projectId?: typeof projectId; operation?: "task.source-state";
    } = {}, token = app.token) {
      const seen = new Set((await decisions()).map(row => row.id));
      const result = await work.executeBusinessAppWrite(token, { ...request, ...patch }, async () => {
        throw new Error("Refused write reached the business handler");
      });
      expect(result).toEqual({ status });
      const fresh = (await decisions()).filter(row => !seen.has(row.id));
      expect(fresh).toHaveLength(1);
      const event = fresh[0]!;
      expect(event).toMatchObject({
        event_type: "business_app.access.denied", channel: "api", target_type: "project",
        target_id: status === 401 ? null : (patch.projectId ?? projectId),
        action: patch.operation ?? request.operation, outcome: "denied", actor_user_id: null,
        actor_type: status === 401 ? "anonymous" : "system",
        workspace_id: status === 401 ? null : workspaceId, project_id: null,
        reason_code: status === 401 ? "INVALID_TOKEN" : "FORBIDDEN",
      });
      expect(JSON.parse(event.payload_json)).toEqual(status === 401 ? {} : { actorAppId: app.id });
      expect(await h.db.kysely.selectFrom("business_app_requests").select("app_id")
        .where("app_id", "=", app.id).execute()).toHaveLength(0);
      expect(await h.db.kysely.selectFrom("tasks").select("id")
        .where("workspace_id", "=", workspaceId).execute()).toHaveLength(0);
    }
    await expectGranted(app.token);
    await refuse(404, { projectId: other.data.project.id });
    await refuse(404, { projectId: ids.next("prj") });
    await refuse(403, { operation: "task.source-state" });
    const change = async (expectedVersion: number, fields: object) => {
      const result = await work.manageBusinessApps(actor, workspaceId, {
        kind: "update", id: app.id, input: { expectedVersion, ...fields },
      });
      expect(result.ok).toBe(true);
    };
    await change(2, { projectIds: [] });
    await refuse(404);
    await change(3, { projectIds: [projectId], operations: [] });
    await refuse(403);
    await change(4, { operations: ["task.create"] });
    await expectGranted(app.token);
    await change(5, { status: "suspended" });
    await refuse(401);
    await change(6, { status: "active" });
    await refuse(401);
    const renewed = await app.issue();
    h.clock.advanceMs(299_999);
    await expectGranted(renewed);
    h.clock.advanceMs(1);
    await refuse(401, {}, renewed);
    const last = await app.issue();
    await expectGranted(last);
    await change(7, { status: "deleted" });
    await refuse(401, {}, last);
  });

  const source = { recordType: "course", recordId: "C-012", purpose: "review",
    recordLabel: "講座 C-012", url: "https://crm.example/course/C-012" };

  async function sourceLifecycleFixture(visibility: "workspace" | "private" = "workspace") {
    const fixture = await businessAppFixture(visibility);
    const { h, workspaceId, projectId, register, work, handler } = fixture;
    const app = await register("CRM");
    const submit = (key: string, purpose = source.purpose) => work.executeBusinessAppWrite(app.token, {
      workspaceId, projectId, operation: "task.create", idempotencyKey: key, input: { source: { ...source, purpose } },
    }, handler);
    const create = async (key: string, purpose = source.purpose) => {
      const result = await submit(key, purpose);
      if (result.status !== 200 || result.data.result !== "created") throw new Error("Expected a new linked task");
      return result.data;
    };
    const links = () => h.db.kysely.selectFrom("task_source_links").select(["task_id", "purpose"])
      .where("app_id", "=", app.id).orderBy("purpose").orderBy("task_id").execute();
    return { ...fixture, app, submit, create, links, now: h.clock.now().toISOString() };
  }

  it("permits HTTP localhost source links only in explicitly enabled development", async () => {
    const { h, actor, workspaceId, projectId, ids, work, register, handler } = await businessAppFixture();
    const app = await register("Local");
    const configured = (nodeEnv: string, allowHttpLocalhost: boolean) => createWorkUseCases({
      uow: h.db.uow, idGenerator: ids, clock: h.clock, sourceUrlPolicy: { nodeEnv, allowHttpLocalhost },
    });
    const dev = configured("development", true);
    const prod = configured("production", true);
    const list = (service: typeof work) => service.manageBusinessApps(actor, workspaceId, { kind: "list" });
    expect(await list(dev)).toMatchObject({ ok: true, data: { allowHttpLocalhost: true } });
    expect(await list(prod)).not.toHaveProperty("data.allowHttpLocalhost");
    const origin = "http://localhost:3100";
    const change = (service: typeof work, next: string, expectedVersion: number) =>
      service.manageBusinessApps(actor, workspaceId, { kind: "update", id: app.id, input: { origin: next, expectedVersion } });
    for (const service of [work, prod, configured("development", false)]) {
      expect(await change(service, origin, 2)).toMatchObject({ ok: false, status: 400 });
    }
    expect(await change(dev, origin, 2)).toMatchObject({ ok: true });
    const url = origin + "/course/local";
    const write = (service: typeof work, key: string) => service.executeBusinessAppWrite(app.token, {
      workspaceId, projectId, operation: "task.create", idempotencyKey: key, input: { source: { ...source, url } },
    }, handler);
    const saved = await write(dev, "local");
    if (saved.status !== 200) throw new Error("Local task missing");
    const read = (service: typeof work) => service.getTask(actor, saved.data.id, { includeSourceLinks: true });
    expect(await read(dev)).toMatchObject({ ok: true, data: { sourceLinks: [{ url }] } });
    expect(await read(prod)).toMatchObject({ ok: true, data: { sourceLinks: [] } });
    expect(await write(prod, "production")).toEqual({ status: 400 });
    expect(await change(dev, "https://crm.example", 3)).toMatchObject({ ok: true });
    expect(await read(prod)).toMatchObject({ ok: true, data: { sourceLinks: [{ url: "https://crm.example/course/local" }] } });
  });

  it("#199 5T checks workspace reads before and after joining", async () => {
    const { h, admin, workspaceId, projectId } = await businessAppFixture();
    const reader = await signUpUser(h, "reader@example.com", "Reader");
    const ws = "/api/v1/workspaces/" + workspaceId;
    const templates = ws + "/project-templates";
    const created = await api<{ template: { id: string } }>(h, admin.jar, "POST", templates,
      { name: "OnlyOwnerBlueprint", sourceProjectId: projectId, visibility: "private", includeTasks: false });
    expect(created.status).toBe(201);
    const id = created.data.template.id;
    const versions = "/api/v1/project-templates/" + id + "/versions";
    for (const [path, code] of [
      [ws + "/members", 403], [ws + "/capacities", 404], [ws + "/custom-fields", 404],
      [templates, 403], [versions, 404],
    ] as const) {
      expect((await api(h, admin.jar, "GET", path)).status, path).toBe(200);
      const denied = await api(h, reader.jar, "GET", path);
      expect(denied.status, path).toBe(code);
      expect(JSON.stringify(denied.data)).not.toContain(admin.userId);
      expect(JSON.stringify(denied.data)).not.toContain("OnlyOwnerBlueprint");
    }
    const tools = ["list_workspace_members", "get_workspace_member_availability"];
    const read = (tool: string) => callMcpTool(h, reader.userId, "reader@example.com", tool, { workspaceId }, 81);
    for (const tool of tools) {
      const denied = await read(tool);
      expect(denied, tool).toMatchObject({ isError: true, payload: { error: { status: 403 } } });
      expect(JSON.stringify(denied.payload)).not.toContain(admin.userId);
    }
    expect((await api(h, admin.jar, "POST", ws + "/members", {
      userId: reader.userId, role: "member",
    })).status).toBe(201);
    for (const tool of tools) {
      const visible = await read(tool);
      expect(visible.isError, tool).toBe(false);
      expect(JSON.stringify(visible.payload)).toContain(admin.userId);
    }
    expect((await api(h, reader.jar, "GET", versions)).status).toBe(404);
    for (const path of [ws + "/members", ws + "/capacities", ws + "/custom-fields"]) {
      expect((await api(h, reader.jar, "GET", path)).status, path).toBe(200);
    }
    const shared = await api<{ template: { id: string } }>(h, admin.jar, "POST", templates,
      { name: "SharedBlueprint", sourceProjectId: projectId, visibility: "workspace", includeTasks: false });
    expect(shared.status).toBe(201);
    const expected = [{ id: shared.data.template.id }];
    expect(await api(h, reader.jar, "GET", templates)).toMatchObject({ status: 200, data: { templates: expected } });
    const full = await callMcpTool(h, admin.userId, "admin@example.com", "list_templates", { workspaceId }, 82);
    expect(full).toMatchObject({ isError: false, payload: { projectTemplates: expect.arrayContaining([expect.objectContaining({ id })]) } });
    const limited = await read("list_templates");
    expect(limited).toMatchObject({ isError: false, payload: { projectTemplates: expected } });
    expect(JSON.stringify(limited.payload)).not.toContain(id);
  });

  it("#199 5T rechecks project membership for attachments, reactions, trash and worker inbox", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "prood-read-attachments-"));
    extraTempDirs.push(rootDir);
    const { h, admin, workspaceId, projectId } = await businessAppFixture(
      "private", undefined, createLocalFsAttachmentStorage({ rootDir }),
    );
    const reader = await signUpUser(h, "reader@example.com", "Reader");
    const ws = "/api/v1/workspaces/" + workspaceId;
    const project = "/api/v1/projects/" + projectId;
    for (const parent of [ws, project]) {
      expect((await api(h, admin.jar, "POST", parent + "/members", {
        userId: reader.userId, role: "member",
      })).status).toBe(201);
    }
    const create = async (title: string) => {
      const result = await api<TaskResponse>(h, admin.jar, "POST", project + "/tasks", { title });
      expect(result.status).toBe(201);
      return result.data.task;
    };
    const task = await create("Current");
    const deleted = await create("Trashed");
    expect((await api(h, admin.jar, "DELETE",
      `/api/v1/tasks/${deleted.id}?expectedVersion=${deleted.version}`)).status).toBe(200);
    const form = new FormData();
    form.set("workspaceId", workspaceId);
    form.set("ownerType", "task");
    form.set("ownerId", task.id);
    form.set("file", new File(["sample"], "private.txt", { type: "text/plain" }));
    const upload = await h.app.request("http://prood.test/api/v1/attachments", fixtureWrite("/api/v1/attachments", {
      method: "POST", body: form, headers: { origin: "http://prood.test", cookie: admin.jar.toHeader(), "x-prood-upload": "1" },
    }));
    expect(upload.status).toBe(201);
    const attachment = (await upload.json()).attachment;
    const attachments = () => callMcpTool(h, reader.userId, "reader@example.com", "list_attachments",
      { ownerType: "task", ownerId: task.id }, 83);
    const trash = () => callMcpTool(h, reader.userId, "reader@example.com", "list_trash", { workspaceId }, 84);
    const paths = [ws + "/projects/" + projectId + "/worker-inbox",
      `/api/v1/tasks/${task.id}/reactions?workspaceId=${workspaceId}`];
    for (const path of paths) expect((await api(h, reader.jar, "GET", path)).status, path).toBe(200);
    expect(await attachments()).toMatchObject({ isError: false, payload: { attachments: [{ id: attachment.id }] } });
    expect(await trash()).toMatchObject({ isError: false, payload: { items: [{ id: deleted.id }] } });
    await h.db.uow.run(repos => repos.projects.deleteMembership(projectId, reader.userId));
    for (const path of paths) expect((await api(h, reader.jar, "GET", path)).status, path).toBe(404);
    const denied = await attachments();
    expect(denied).toMatchObject({ isError: true, payload: { error: { status: 404 } } });
    expect(JSON.stringify(denied.payload)).not.toContain(attachment.id);
    expect(await trash()).toMatchObject({ isError: false, payload: { items: [] } });
  });

  it("#199 5S limits anonymous health, profile, bootstrap and replay responses to public fields", async () => {
    const h = await createHarness();
    const read = async (path: string) => {
      const response = await h.app.request("http://prood.test" + path);
      expect(response.status, path).toBe(200);
      if (!path.endsWith("health") && path !== "/healthz") {
        expect(response.headers.get("cache-control"), path).toContain("no-store");
      }
      return response.json();
    };
    const health = { status: "ok", dbDriver: h.driver };
    expect(await read("/healthz")).toEqual(health);
    expect(await read("/api/v1/health")).toEqual({
      ...health, contractVersion: CONTRACT_VERSION, locale: "en", timestamp: h.clock.now().toISOString(),
    });
    const window = await h.db.uow.run(repos => repos.idempotency!.replayWindow!());
    if (!window) throw new Error("Expected a replay window");
    for (const initialized of [false, true]) {
      if (initialized) await signUpUser(h, "owner@example.com", "Owner", true);
      expect(await read("/api/v1/bootstrap/status")).toEqual({ contractVersion: CONTRACT_VERSION, initialized });
      expect(await read("/api/v1/auth/profile")).toEqual({
        contractVersion: CONTRACT_VERSION, profile: "standalone", localPasswordLoginEnabled: true,
        oidcLoginPath: null, breakGlassEnabled: false, bootstrapRequired: !initialized,
      });
      const policy = await read("/api/v1/replay-policy");
      expect(policy).toEqual({
        format: "p1", generation: window.generation, serverTimeMs: expect.any(Number),
        legacyCutoverMs: window.legacyCutoverMs, integrationCutoverMs: window.integrationCutoverMs ?? null,
        workerCutoverMs: window.workerCutoverMs ?? null,
      });
      expect(Number.isSafeInteger(policy.serverTimeMs)).toBe(true);
    }
  });

  it("#199 5R compares scoped lists for the same private project over HTTP and MCP", async () => {
    const { h, admin, workspaceId, projectId } = await businessAppFixture("private");
    const reader = await signUpUser(h, "lists@example.com", "Lists");
    const ws = "/api/v1/workspaces/" + workspaceId;
    expect((await api(h, admin.jar, "POST", ws + "/members", {
      userId: reader.userId, role: "member",
    })).status).toBe(201);
    const project = "/api/v1/projects/" + projectId;
    const task = await api<TaskResponse>(h, admin.jar, "POST", project + "/tasks", { title: "PrivateListItem" });
    expect(task.status).toBe(201);
    const taskRef = task.data.task.id;
    const note = await api<{ note: { id: string } }>(h, admin.jar, "POST", ws + "/notes",
      { projectId, title: "PrivateListItem" });
    expect(note.status).toBe(201);
    const noteId = note.data.note.id;
    const taskPath = "/api/v1/tasks/" + taskRef;
    for (const path of [
      ...["members", "cycles", "views", "sections", "dependencies", "custom-fields", "triage", "messages",
        "overview", "planning"].map(part => project + "/" + part),
      ...["activity", "approvals", "comments", "followers", "dependencies", "github-links", "similar",
        "timeline"].map(part => taskPath + "/" + part),
      "/api/v1/notes/" + noteId + "/revisions",
    ]) {
      const allowed = await api(h, admin.jar, "GET", path);
      expect.soft(allowed.status, path).toBe(200);
      const denied = await api(h, reader.jar, "GET", path);
      expect.soft(denied.status, path).toBe(404);
      expect(JSON.stringify(denied.data)).not.toContain("PrivateListItem");
    }
    const query = "PrivateListItem";
    for (const [suffix, target] of [
      ["/projects", projectId], ["/notes?limit=1", noteId], ["/notes/search?q=" + query + "&limit=1", noteId],
      ["/pages/suggest?q=" + query, noteId],
    ] as const) {
      const full = await api(h, admin.jar, "GET", ws + suffix);
      const limited = await api(h, reader.jar, "GET", ws + suffix);
      expect([full.status, limited.status], suffix).toEqual([200, 200]);
      expect(JSON.stringify(full.data), suffix).toContain(target);
      expect(JSON.stringify(limited.data), suffix).not.toContain(target);
      expect(JSON.stringify(limited.data), suffix).not.toContain(query);
    }
    for (const [tool, args, target] of [
      ["list_projects", { workspaceId }, projectId],
      ["list_notes", { workspaceId, limit: 1 }, noteId],
      ["search_notes", { workspaceId, query, limit: 1 }, noteId],
      ["search_tasks", { workspaceId, query, limit: 1 }, taskRef],
    ] as const) {
      const full = await callMcpTool(h, admin.userId, "admin@example.com", tool, args, 73);
      const limited = await callMcpTool(h, reader.userId, "lists@example.com", tool, args, 74);
      expect([full.isError, limited.isError], tool).toEqual([false, false]);
      expect(JSON.stringify(full.payload), tool).toContain(target);
      expect(JSON.stringify(limited.payload), tool).not.toContain(target);
      if (tool === "search_tasks") expect(limited.payload.items).toEqual([]);
      else expect(JSON.stringify(limited.payload), tool).not.toContain(query);
    }
    const tools: [string, Record<string, unknown>][] = [
      ["list_project_members", { projectId }],
      ["list_project_views", { projectId }],
      ["list_project_sections", { projectId }],
      ["list_custom_fields", { projectId }],
      ["list_triage_tasks", { projectId }],
      ["list_note_revisions", { noteId }],
      ["list_task_comments", { taskRef }],
      ["list_task_approvals", { taskRef }],
      ["list_task_activity", { taskRef }],
      ["list_task_dependencies", { taskRef }],
      ["list_task_github_links", { taskRef }],
    ];
    for (const [tool, args] of tools) {
      const allowed = await callMcpTool(h, admin.userId, "admin@example.com", tool, args, 71);
      expect.soft(allowed.isError, tool).toBe(false);
      const denied = await callMcpTool(h, reader.userId, "lists@example.com", tool, args, 72);
      expect.soft(denied, tool).toMatchObject({ isError: true, payload: { error: { status: 404 } } });
      expect(JSON.stringify(denied.payload)).not.toContain("PrivateListItem");
    }
  });

  it("#199 5Q isolates personal identities and private task and note details", async () => {
    const { h, admin, projectId, workspaceId } = await businessAppFixture("private");
    const member = await signUpUser(h, "reader@example.com", "Reader");
    const base = "/api/v1/workspaces/" + workspaceId;
    const asAdmin = (tool: string, args: Record<string, unknown>, id: number) =>
      callMcpTool(h, admin.userId, "admin@example.com", tool, args, id);
    const asReader = (tool: string, args: Record<string, unknown>, id: number) =>
      callMcpTool(h, member.userId, "reader@example.com", tool, args, id);
    for (const [call, user] of [[asAdmin, admin], [asReader, member]] as const) {
      expect((await api(h, user.jar, "GET", "/api/v1/me")).data).toMatchObject({ user: { id: user.userId } });
      expect(await call("whoami", {}, 61)).toMatchObject({ isError: false, payload: { userId: user.userId } });
    }
    expect(await asReader("get_my_profile", { workspaceId }, 60)).toMatchObject({
      isError: true, payload: { error: { status: 403 } },
    });
    expect(await asReader("list_inbox", { workspaceId }, 62)).toMatchObject({
      isError: true, payload: { error: { status: 403 } },
    });
    expect((await api(h, admin.jar, "POST", base + "/members", {
      userId: member.userId, role: "member",
    })).status).toBe(201);
    expect(await asReader("list_inbox", { workspaceId }, 63)).toMatchObject({
      isError: false, payload: { items: expect.any(Array) },
    });
    const task = await api<TaskResponse>(h, admin.jar, "POST", "/api/v1/projects/" + projectId + "/tasks",
      { title: "Private task Q" });
    expect(task.status).toBe(201);
    const taskRef = task.data.task.id;
    const note = await api<{ note: { id: string } }>(h, admin.jar, "POST", base + "/notes",
      { projectId, title: "Private note Q" });
    expect(note.status).toBe(201);
    const noteId = note.data.note.id;
    const path = "/api/v1/notes/" + noteId;
    expect((await api(h, admin.jar, "PATCH", path, { expectedVersion: 1, title: "Private note Q2" })).status).toBe(200);
    const history = await api<{ revisions: { id: string }[] }>(h, admin.jar, "GET", path + "/revisions");
    const revision = history.data.revisions[0]!.id;
    for (const url of [base + "/projects/" + projectId, base + "/tasks/" + taskRef, base + "/tasks/" + taskRef + "/worker",
      path, path + "/revisions/" + revision]) {
      expect((await api(h, admin.jar, "GET", url)).status, url).toBe(200);
      const hidden = await api(h, member.jar, "GET", url);
      expect(hidden.status, url).toBe(404);
      expect(JSON.stringify(hidden.data)).not.toMatch(/Private (note|task) Q/);
    }
    for (const [tool, args] of [["get_note", { noteId }], ["get_task_recurrence", { taskRef }]] as const) {
      expect((await asAdmin(tool, args, 64)).isError).toBe(false);
      const hidden = await asReader(tool, args, 65);
      expect(hidden).toMatchObject({ isError: true, payload: { error: { status: 404 } } });
      expect(JSON.stringify(hidden.payload)).not.toMatch(/Private (note|task) Q/);
    }
  });

  it("limits business app source details to task readers and keeps private references out of other surfaces", async () => {
    const { h, admin, create, projectId, workspaceId } = await sourceLifecycleFixture("private");
    const task = await create("private");
    const member = await signUpUser(h, "viewer@example.com", "Viewer");
    const base = "/api/v1/workspaces/" + workspaceId;
    const joined = await api(h, admin.jar, "POST", base + "/members", { userId: member.userId, role: "member" });
    expect(joined.status).toBeLessThan(300);
    const path = "/api/v1/tasks/" + task.id;
    const detail = await api<TaskDetailResponse>(h, admin.jar, "GET", path);
    expect(detail.data.sourceLinks).toMatchObject([{ ...source, appName: "CRM", sourceState: "open" }]);
    expect(detail.data.task).not.toHaveProperty("sourceLinks");
    const triagePath = "/api/v1/projects/" + projectId + "/triage?state=pending";
    const triageDenied = await api(h, member.jar, "GET", triagePath);
    expect(triageDenied.status).toBe(404);
    const denied = await api(h, member.jar, "GET", path);
    expect(denied.status).toBe(404);
    const search = await api<{ items: unknown[] }>(h, member.jar, "GET", base + "/search?q=Task");
    expect(search.status).toBe(200);
    expect(search.data.items).toEqual([]);
    const dashboard = await api(h, member.jar, "GET", "/api/v1/projects/" + projectId + "/dashboard");
    expect(dashboard.status).toBe(404);
    const csv = await api(h, member.jar, "POST", "/api/v1/projects/" + projectId + "/csv-exports", {});
    expect(csv.status).toBe(404);
    const authorized = await callMcpTool(h, admin.userId, "admin@example.com", "get_task", { taskRef: task.id }, 41);
    expect(authorized.isError).toBe(false);
    expect(authorized.payload).not.toHaveProperty("sourceLinks");
    const mcp = await callMcpTool(h, member.userId, "viewer@example.com", "get_task", { taskRef: task.id }, 42);
    expect(mcp.isError).toBe(true);
    for (const response of [denied.data, triageDenied.data, search.data, dashboard.data, csv.data, authorized.payload, mcp.payload]) {
      for (const value of [source.recordLabel, source.url, source.recordId]) {
        expect(JSON.stringify(response)).not.toContain(value);
      }
    }
  });

  it("returns only the requested triage page's sources to HTTP and excludes them from MCP", async () => {
    const { h, admin, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM");
    for (const recordId of ["one", "two"]) {
      expect((await integration(h, token, { projectId, title: "Review", source: { ...source, recordId } }, recordId)).status).toBe(200);
      h.clock.advanceMs(1000);
    }
    const triage = await api<import("@prood/contracts").TriageHttpResponse>(h, admin.jar, "GET",
      "/api/v1/projects/" + projectId + "/triage?state=pending&limit=1");
    expect(triage.status).toBe(200);
    expect(triage.data.tasks).toHaveLength(1);
    expect(triage.data.tasks[0]).not.toHaveProperty("sourceLinks");
    expect(Object.keys(triage.data.sourceLinksByTask!)).toEqual([triage.data.tasks[0]!.id]);
    expect(triage.data.sourceLinksByTask![triage.data.tasks[0]!.id])
      .toMatchObject([{ appName: "CRM", appStatus: "active", purpose: source.purpose }]);
    expect(triage.data.counts).toMatchObject({ pending: 2, totalQueue: 2 });
    expect(triage.data.nextCursor).toBeTruthy();
    const next = await api<import("@prood/contracts").TriageHttpResponse>(h, admin.jar, "GET",
      "/api/v1/projects/" + projectId + "/triage?state=pending&limit=1&cursor=" + encodeURIComponent(triage.data.nextCursor!));
    expect(next.status).toBe(200);
    expect(next.data.tasks).toHaveLength(1);
    expect(next.data.tasks[0]!.id).not.toBe(triage.data.tasks[0]!.id);
    expect(next.data.nextCursor).toBeNull();
    expect(next.data.counts).toEqual(triage.data.counts);
    expect(Object.keys(next.data.sourceLinksByTask!)).toEqual([next.data.tasks[0]!.id]);
    const second = await callMcpTool(h, admin.userId, "admin@example.com", "list_triage_tasks",
      { projectId, state: "pending", limit: 1, cursor: triage.data.nextCursor }, 44);
    expect(second).toMatchObject({ isError: false, payload: {
      tasks: [{ id: next.data.tasks[0]!.id }], counts: triage.data.counts, nextCursor: null,
    } });
    expect(second.payload).not.toHaveProperty("sourceLinksByTask");
    const mcp = await callMcpTool(h, admin.userId, "admin@example.com", "list_triage_tasks", { projectId }, 43);
    expect(mcp.isError).toBe(false);
    expect(mcp.payload).not.toHaveProperty("sourceLinksByTask");
    expect(JSON.stringify(mcp.payload)).not.toContain(source.url);
  });

  it("changes the business app origin atomically and keeps URL suffixes intact", async () => {
    const { h, admin, app, create, workspaceId, projectId, work, handler, submit } = await sourceLifecycleFixture();
    const first = await create("initial");
    const suffix = "//item/42?x=1%2F2#section";
    const add = (url: string, key: string) => work.executeBusinessAppWrite(app.token, {
      workspaceId, projectId, operation: "task.create", idempotencyKey: key,
      input: { source: { ...source, purpose: key, url } },
    }, handler);
    const extra = await add("https://crm.example" + suffix, "extra");
    if (extra.status !== 200) throw new Error("Missing second source");
    const path = `/api/v1/workspaces/${workspaceId}/business-apps/${app.id}`;
    const edit = (origin: string, expectedVersion = 2, patch = {}) =>
      api(h, admin.jar, "PATCH", path, { origin, expectedVersion, ...patch });
    const next = "https://new.example";
    for (const invalid of ["http://new.example", next + "/path", "https://user@new.example", "https://crm.example"]) {
      expect((await edit(invalid)).status).toBe(400);
    }
    expect((await edit(next, 2, { operations: [] })).status).toBe(400);
    expect((await edit(next, 1)).status).toBe(409);
    const read = async (id: string) => (await api<TaskDetailResponse>(h, admin.jar, "GET", "/api/v1/tasks/" + id)).data.sourceLinks;
    expect(await read(first.id)).toMatchObject([{ url: source.url }]);
    expect((await edit("https://NEW.example:443/")).status).toBe(200);
    expect(await read(first.id)).toMatchObject([{ url: next + "/course/C-012" }]);
    expect(await read(extra.data.id)).toMatchObject([{ url: next + suffix }]);
    expect(await submit("old-origin")).toEqual({ status: 400 });
    expect((await add(next + "/new", "new")).status).toBe(200);
    // Span a complete keyset page before the invalid replacement on the next page.
    await h.db.uow.run(async repos => {
      for (let i = 0; i < 128; i++) {
        await repos.businessApps.attachSource(first.id, {
          ...source, appId: app.id, recordType: "archive", recordId: String(i), url: next + "/" + i, sourceState: "open",
        });
      }
    });
    const long = next + "/" + "a".repeat(2047 - next.length);
    expect((await add(long, "long")).status).toBe(200);
    expect((await edit("https://longer.example", 3)).status).toBe(400);
    const unchanged = await read(first.id);
    expect(unchanged).toHaveLength(129);
    expect(unchanged?.every(link => link.url.startsWith(next + "/"))).toBe(true);
    const listing = await api(h, admin.jar, "GET", `/api/v1/workspaces/${workspaceId}/business-apps`);
    expect(listing.data).toMatchObject({ apps: [{ version: 3, origin: next }] });
    expect((await edit("https://x.test", 3)).status).toBe(200);
    const migrated = await read(first.id);
    expect(migrated).toHaveLength(129);
    expect(migrated?.every(link => link.url.startsWith("https://x.test/"))).toBe(true);
  });

  it("transfers business app sources through merges and rolls back conflicting reopens", async () => {
    const { h, admin, projectId, app, actor, work, workspaceId, create, submit, links, now } = await sourceLifecycleFixture();
    const old = await create("old");
    const completed = await h.db.uow.run(r => r.tasks.update(old.id, { completedAt: now, updatedAt: now }));
    const first = await create("first");
    const reopened = await api<ApiErrorResponse>(h, admin.jar, "PATCH", "/api/v1/tasks/" + old.id,
      { completedAt: null, expectedVersion: completed!.version });
    expect(reopened.status).toBe(409);
    expect(reopened.data.error.code).toBe("CONFLICT");
    expect(await h.db.uow.run(r => r.tasks.findById(old.id))).toMatchObject({
      version: completed!.version, completedAt: now,
    });
    const second = await create("second", "update");
    // A closed source cannot be transferred to another open task while its successor owns the key.
    const before = await links();
    const rejected = await api<ApiErrorResponse>(h, admin.jar, "POST",
      `/api/v1/projects/${projectId}/triage/${old.id}/decide`, {
        decision: "merge", duplicateOfTaskId: second.id, markCompleted: true, expectedVersion: completed!.version,
      });
    expect(rejected.status).toBe(409);
    expect(rejected.data.error.code).toBe("CONFLICT");
    expect(await links()).toEqual(before);
    const merge = async (from: typeof first, into: typeof first, version: number) => {
      const merged = await api<TaskResponse>(h, admin.jar, "POST",
        `/api/v1/projects/${projectId}/triage/${from.id}/decide`, {
          decision: "merge", duplicateOfTaskId: into.id, markCompleted: true, expectedVersion: version,
        });
      expect(merged.status).toBe(200);
      expect(merged.data.task.triageMergedIntoTaskId).toBe(into.id);
    };
    const [oldLink] = await h.db.kysely.selectFrom("task_source_links").select("app_id").where("task_id", "=", old.id).execute();
    await h.db.uow.run(repos => repos.businessApps.updateSourceState({
      ...source, appId: oldLink!.app_id as import("@prood/domain").BusinessAppId,
    }, old.id, 9, "deleted"));
    expect((await work.manageBusinessApps(actor, workspaceId, { kind: "update", id: app.id,
      input: { expectedVersion: 2, operations: ["task.create", "task.read", "task.source-state"] },
    })).ok).toBe(true);
    const lookup = async (id: string) => (await integration(h, app.token, undefined, "read", "/" + id)).json();
    await merge(old, first, completed!.version);
    expect(await lookup(old.id)).toMatchObject({ id: first.id });
    expect(await h.db.kysely.selectFrom("task_source_links").select(["source_version", "source_state"])
      .where("task_id", "=", first.id).executeTakeFirst()).toEqual({ source_version: 9, source_state: "deleted" });
    await merge(first, second, first.version);
    for (const id of [old.id, first.id, second.id]) expect(await lookup(id)).toMatchObject({ id: second.id });
    expect((await integration(h, app.token, { recordType: source.recordType, recordId: source.recordId,
      purpose: source.purpose, sourceVersion: 10, sourceState: "resolved" }, "notice", "/" + old.id + "/source-state")).status).toBe(200);
    expect(await h.db.kysely.selectFrom("task_source_links").select("source_state")
      .where("task_id", "=", second.id).where("purpose", "=", source.purpose).executeTakeFirst())
      .toEqual({ source_state: "resolved" });
    expect(await links()).toEqual([{ task_id: second.id, purpose: "review" }, { task_id: second.id, purpose: "update" }]);
    expect(await submit("again")).toMatchObject({ status: 200, data: { result: "existing", id: second.id } });
  });

  it("preserves business app links across trash and moves, hides inaccessible targets and cascades purge", async () => {
    const { h, admin, workspaceId, projectId, create, submit, links, now } = await sourceLifecycleFixture();
    const task = await create("original");
    const { generation } = await h.db.kysely.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
    const scoped = "p1." + generation + "." + Date.now() + "." + crypto.randomUUID();
    expect(await submit(scoped)).toMatchObject({ status: 200, data: { id: task.id } });
    const saved = [{ task_id: task.id, purpose: "review" }];
    const trash = () => h.db.uow.run(r => r.tasks.softDeleteSubtree([task.id], now, "batch"));
    await trash();
    expect(await links()).toEqual(saved);
    expect(await submit("trashed")).toEqual({ status: 404 });
    await h.db.uow.run(r => r.tasks.restoreByIds([task.id], now));
    expect(await submit("restored")).toMatchObject({ data: { result: "existing", id: task.id } });
    const other = await api<ProjectResponse>(h, admin.jar, "POST", "/api/v1/workspaces/" + workspaceId + "/projects",
      { name: "Other", color: "blue", icon: "rocket" });
    const move = async (to: typeof projectId) => {
      const current = await h.db.uow.run(r => r.tasks.findById(task.id));
      const moved = await api<TaskResponse>(h, admin.jar, "PATCH", "/api/v1/tasks/" + task.id,
        { projectId: to, expectedVersion: current!.version });
      expect(moved.status).toBe(200);
      expect(moved.data.task.projectId).toBe(to);
    };
    await move(other.data.project.id);
    expect(await links()).toEqual(saved);
    expect(await submit("moved")).toEqual({ status: 404 });
    expect(await submit("original")).toEqual({ status: 404 });
    await move(projectId);
    await trash();
    await h.db.uow.run(r => r.tasks.purgeByIds([task.id], [task.id], projectId));
    expect(await links()).toEqual([]);
    expect(await submit(scoped)).toEqual({ status: 404 });
    expect(await submit("original")).toEqual({ status: 404 });
    expect(await links()).toEqual([]);
    expect((await create("after-purge")).id).not.toBe(task.id);
  });

  it("does not copy business app links into cloned projects or recurring tasks", async () => {
    const { h, admin, projectId, create, links, now } = await sourceLifecycleFixture();
    const task = await create("original");
    const clone = await api<ProjectResponse>(h, admin.jar, "POST", "/api/v1/projects/" + projectId + "/clone",
      { includeSections: true, includeTasks: true, includeViewTabs: true });
    expect(clone.status).toBe(201);
    expect(await h.db.kysely.selectFrom("tasks").select("id")
      .where("project_id", "=", clone.data.project.id).execute()).toHaveLength(1);
    const path = "/api/v1/tasks/" + task.id;
    const dated = await api<TaskResponse>(h, admin.jar, "PATCH", path, { expectedVersion: task.version, dueOn: "2026-12-03" });
    expect(dated.status).toBe(200);
    expect((await api(h, admin.jar, "PUT", path + "/recurrence", {
      frequency: "daily", interval: 2, endMode: "max_occurrences", maxOccurrences: 2, enabled: true,
    })).status).toBe(200);
    const done = await api<TaskResponse>(h, admin.jar, "PATCH", path,
      { completedAt: now, expectedVersion: dated.data.task.version });
    expect(done.status).toBe(200);
    expect(done.data.nextRecurringTask?.id).toBeTruthy();
    expect(await links()).toEqual([{ task_id: task.id, purpose: "review" }]);
  });

  it("rolls back a business app task and source together if recording the receipt fails", async () => {
    const { h, workspaceId, projectId, register, handler, ids } = await businessAppFixture();
    const app = await register("CRM");
    let attached = false;
    const work = createWorkUseCases({
      clock: h.clock, idGenerator: ids,
      uow: { run: fn => h.db.uow.run(repos => fn({
        ...repos,
        businessApps: {
          ...repos.businessApps,
          async recordReceipt(receipt) {
            await repos.businessApps.recordReceipt(receipt);
            attached = await repos.businessApps.findOpenSource({ ...source, appId: app.id }) === receipt.taskId;
            throw new Error("Simulated receipt failure");
          },
        },
      })) },
    });
    await expect(work.executeBusinessAppWrite(app.token, {
      workspaceId, projectId, operation: "task.create", idempotencyKey: "atomic", input: { source },
    }, handler)).rejects.toThrow("Simulated receipt failure");
    expect(attached).toBe(true);
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("project_id", "=", projectId).execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("task_source_links").select("task_id").execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("business_app_requests").select("app_id").execute()).toEqual([]);
  });

  it("#199 5P keeps management reads within the workspace", async () => {
    const { h, admin, workspaceId, projectId } = await businessAppFixture();
    const outside = await signUpUser(h, "outside-reads@example.com", "Outside");
    expect((await api(h, outside.jar, "GET", "/api/v1/me")).status).toBe(200);
    const ws = "/api/v1/workspaces/" + workspaceId + "/";
    const project = "/api/v1/projects/" + projectId + "/";
    for (const [path, status] of [
      [ws + "invitations", 403],
      [ws + "ai/executions", 404],
      [ws + "notifications/deliveries", 404],
      [ws + "workers", 403],
      [ws + "workers/audit", 403],
      [project + "github-webhook", 404],
      [project + "github-webhook/deliveries", 404],
    ] as const) {
      expect((await api(h, admin.jar, "GET", path)).status, path).toBe(200);
      const result = await api(h, outside.jar, "GET", path);
      expect(result.status, path).toBe(status);
      expect(JSON.stringify(result.data)).not.toContain(projectId);
    }
    expect((await api(h, admin.jar, "POST", ws + "members", {
      userId: outside.userId, role: "member",
    })).status).toBe(201);
    for (const suffix of ["invitations", "workers", "workers/audit"]) {
      expect((await api(h, outside.jar, "GET", ws + suffix)).status, suffix).toBe(403);
    }
    for (const suffix of ["ai/executions", "notifications/deliveries"]) {
      expect((await api(h, outside.jar, "GET", ws + suffix)).status, suffix).toBe(200);
    }
  });

  const endpoint = "https://prood.test/api/integrations/v1/tasks";
  async function integration(h: Harness, token: string, body?: unknown, key = "key", suffix = "") {
    const response = await h.app.request(endpoint + suffix, {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": key },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const path = "/api/integrations/v1/tasks" + suffix.split("?")[0]!.replace(/^\/tsk_[^/]+/, "/{id}");
    await checkIntegrationResponse(path, body === undefined ? "get" : "post", response);
    if (!response.ok) expect((await response.clone().json()).traceId).toBe(response.headers.get("x-correlation-id"));
    return response;
  }

  it("#196 schedules integration cutover independently and blocks reclaimed legacy keys", async () => {
    const { scheduleDedicatedCutover, rotateReplayGeneration } = await import("@prood/persistence-common");
    const { h, register, projectId } = await businessAppFixture("workspace", 88);
    const { token } = await register("CRM");
    const db = h.db.kysely;
    const post = (key: string) => integration(h, token, { projectId, title: "Review", source }, key);
    const policy = async () => (await h.app.request("/api/v1/replay-policy")).json();
    const schedule = (when: string) => db.transaction().execute(tx =>
      scheduleDedicatedCutover(tx, h.driver, "integration", when));
    const iso = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
    const t = iso(31);
    expect((await post("before")).status).toBe(200);
    const original = await db.selectFrom("business_app_requests").select("expires_at").executeTakeFirstOrThrow();
    expect((await h.db.migrate()).appliedVersions).toEqual([89, 90]);
    expect(await db.selectFrom("business_app_requests").selectAll().executeTakeFirstOrThrow())
      .toMatchObject({ replay_format: "unknown", accepted_at: null, expires_at: original.expires_at });
    await db.updateTable("business_app_requests").set({ expires_at: iso(35) }).execute();
    await expect(schedule("+010000-01-01T00:00:00.000Z")).rejects.toThrow("UTC");
    await expect(schedule(iso(29))).rejects.toThrow("30 days");
    await expect(schedule(t)).rejects.toThrow("deadline");
    expect((await policy()).integrationCutoverMs).toBeNull();
    await db.updateTable("business_app_requests").set({ expires_at: iso(-1) }).execute();
    await schedule(t);
    await schedule(t);
    await expect(schedule(iso(32))).rejects.toThrow("already scheduled");
    expect(await policy()).toMatchObject({ integrationCutoverMs: Date.parse(t), legacyCutoverMs: null, workerCutoverMs: null });
    expect(await db.selectFrom("business_app_requests").selectAll().execute()).toHaveLength(0);
    expect((await post("before")).status).toBe(409);
    expect((await post("during")).status).toBe(200);
    const receipt = await db.selectFrom("business_app_requests").selectAll().executeTakeFirstOrThrow();
    expect(receipt).toMatchObject({ replay_format: "legacy", accepted_at: expect.any(String) });
    const past = iso(-1);
    await db.updateTable("replay_policy").set({ integration_cutover: past, last_collection: null }).execute();
    await db.updateTable("legacy_replay_guards").set({ retire_at: past }).execute();
    await h.db.uow.run(r => r.retention!.collectReplayReceipts());
    expect(await db.selectFrom("legacy_replay_guards").selectAll().execute()).toHaveLength(0);
    expect((await post("during")).status).toBe(200);
    expect((await post("after")).status).toBe(409);
    const key = "p1." + (await policy()).generation + "." + Date.now() + "." + crypto.randomUUID();
    expect((await post(key)).status).toBe(200);
    await db.transaction().execute(tx => rotateReplayGeneration(tx, h.driver));
    await schedule(t);
    expect(await policy()).toMatchObject({ integrationCutoverMs: 0, workerCutoverMs: 0 });
    for (const k of ["during", "after", key]) expect((await post(k)).status).toBe(409);
  });

  it("#196 rejects expired integration keys even after idle receipt collection", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM");
    const db = h.db.kysely;
    const { generation } = await db.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
    const key = "p1." + generation + "." + Date.now() + "." + crypto.randomUUID();
    const post = (k: string) => integration(h, token, { projectId, title: "Review", source }, k);
    expect((await post("p1.bad")).status).toBe(400);
    await db.updateTable("replay_policy").set({ started_at: new Date(0).toISOString() }).execute();
    const expired = "p1." + generation + "." + (Date.now() - 31 * 86400000) + "." + crypto.randomUUID();
    expect((await post(expired)).status).toBe(409);
    const first = await post(key);
    expect(first.status).toBe(200);
    expect(await (await post(key)).json()).toEqual(await first.json());
    await db.updateTable("business_app_requests").set({ expires_at: new Date(0).toISOString() }).execute();
    const { replayBacklog } = await import("@prood/persistence-common");
    expect((await replayBacklog(db, h.driver)).count).toBe(1);
    await db.updateTable("replay_policy").set({ generation: "a".repeat(32), last_collection: null }).execute();
    await h.db.uow.run(r => r.retention!.collectReplayReceipts());
    expect(await db.selectFrom("business_app_requests").selectAll().execute()).toHaveLength(0);
    const stale = await post(key);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "REPLAY_EXPIRED" });
    expect(await db.selectFrom("business_app_requests").selectAll().execute()).toHaveLength(0);
  });

  it("#196 rolls back an integration write that expires during processing and audits only the denial", async () => {
    const { h, register, projectId, workspaceId, ids } = await businessAppFixture();
    const { token } = await register("CRM");
    const { generation } = await h.db.kysely.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
    const key = "p1." + generation + "." + Date.now() + "." + crypto.randomUUID();
    let written = false;
    const app = createApp({
      businessAppHttps: true, integrationBaseUrl: "https://prood.test",
      clock: h.clock, auth: h.auth, idGenerator: ids, trustedOrigins: ["http://prood.test"],
      dbHealth: { driver: h.driver, ping: () => h.db.ping() },
      uow: { run: fn => h.db.uow.run(repos => fn({ ...repos,
        businessApps: { ...repos.businessApps, async recordReceipt(receipt) {
          await repos.businessApps.recordReceipt(receipt);
          written = true;
        } },
        idempotency: { ...repos.idempotency, async replayWindow() {
          const window = await repos.idempotency.replayWindow!();
          return window && written ? { ...window, dbNowMs: window.dbNowMs + 31 * 86400000 } : window;
        } },
      })) },
    });
    const verifyExpiredWrite = await guardRejectedWrite(h.db, [...taskTargets, "task_source_links", "business_app_requests"], {
      workspace_id: workspaceId, event_type: "business_app.operation.denied", channel: "api",
      actor_user_id: null, target_id: projectId, reason_code: "REPLAY_EXPIRED",
    });
    const res = await integration({ ...h, app }, token, { projectId, title: "Late", source }, key);
    expect(written).toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "REPLAY_EXPIRED" });
    await verifyExpiredWrite();
    for (const table of ["tasks", "task_source_links", "business_app_requests"] as const)
      expect(await h.db.kysely.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_type")
      .where("event_type", "in", ["business_app.operation.succeeded", "business_app.operation.denied"]).execute())
      .toEqual([{ event_type: "business_app.operation.denied" }]);
  });

  it("rolls back the entire integration request on a late outbox failure and accepts a retry", async () => {
    const { h, register, projectId, ids } = await businessAppFixture();
    const { token } = await register("CRM");
    let failed = false;
    const app = createApp({
      businessAppHttps: true, integrationBaseUrl: "https://prood.test",
      clock: h.clock, auth: h.auth, idGenerator: ids, trustedOrigins: ["http://prood.test"],
      dbHealth: { driver: h.driver, ping: () => h.db.ping() },
      uow: { run: fn => h.db.uow.run(repos => fn({ ...repos, outbox: { ...repos.outbox,
        async append(event) {
          const saved = await repos.outbox.append(event);
          if (event.eventType === "business_app.operation.succeeded") {
            failed = true;
            throw new Error("Simulated late failure");
          }
          return saved;
        },
      } })) },
    });
    const snapshot = async () => Promise.all((["tasks", "task_source_links", "business_app_requests",
      "outbox_events", "business_event_data", "task_activity_events", "timeline_task_events"] as const)
      .map(table => h.db.kysely.selectFrom(table).select(eb => eb.fn.countAll().as("n")).executeTakeFirst()));
    const before = await snapshot();
    const body = { projectId, title: "Review", source };
    expect((await integration({ ...h, app }, token, body)).status).toBe(503);
    expect(failed).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect((await integration(h, token, body)).status).toBe(200);
  });

  it("keeps integration failures private and applies current grants and limits", async () => {
    const { h, admin, register, actor, work, projectId, workspaceId } = await businessAppFixture();
    const app = await register("CRM", ["task.read", "task.create"]);
    const body = { projectId, title: "Review", source };
    const denied = await register("Denied", ["task.read"]);
    const verifyAccess = await guardRejectedWrite(h.db, [...taskTargets, "task_source_links", "business_app_requests"], {
      workspace_id: workspaceId, event_type: "business_app.access.denied", channel: "api",
      actor_user_id: null, target_id: projectId, reason_code: "FORBIDDEN",
    });
    expect((await integration(h, denied.token, body)).status).toBe(403);
    await verifyAccess();
    expect((await integration(h, "invalid", body)).status).toBe(401);
    expect((await integration(h, app.token, body, "")).status).toBe(400);
    const invalid = await integration(h, app.token, { ...body, description: "private" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ code: "UNKNOWN_FIELD", field: "description", traceId: expect.any(String) });
    const { id } = await (await integration(h, app.token, body)).json();
    const read = (task: string) => integration(h, app.token, undefined, "key", "/" + task);
    const human = await api<TaskResponse>(h, admin.jar, "POST", "/api/v1/projects/" + projectId + "/tasks",
      { title: "Personal" });
    expect((await read(human.data.task.id)).status).toBe(404);
    const grants = async () => (await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "business_app.access.allowed" && e.targetId === app.id && e.outcome === "succeeded");
    const list = () => integration(h, app.token, undefined, "read", "?recordType=course&recordId=C-012");
    expect(await (await list()).json()).toMatchObject({ items: [{ id }] });
    const beforeRead = await grants();
    expect((await read(id)).status).toBe(200);
    const afterRead = await grants();
    expect(afterRead).toHaveLength(beforeRead.length + 1);
    expect(afterRead.filter(e => !beforeRead.some(old => old.eventId === e.eventId))).toEqual([
      expect.objectContaining({
        actorType: "system", actorUserId: null, payload: expect.objectContaining({ actorAppId: app.id }),
        action: "task.read", targetId: app.id, outcome: "succeeded", reasonCode: null,
      }),
    ]);
    expect((await work.manageBusinessApps(actor, workspaceId, { kind: "update", id: app.id,
      input: { expectedVersion: 2, projectIds: [] } })).ok).toBe(true);
    expect((await read(id)).status).toBe(404);
    expect(await (await list()).json()).toEqual({ items: [], next: null });
    const verifyReplay = await guardRejectedWrite(h.db, [...taskTargets, "task_source_links",
      "business_app_requests", "issue_key_counters"], {
      workspace_id: workspaceId, event_type: "business_app.access.denied", channel: "api",
      actor_user_id: null, target_id: projectId, reason_code: "FORBIDDEN",
    });
    expect((await integration(h, app.token, body)).status).toBe(404);
    await verifyReplay();
    h.clock.advanceMs(60_000);
    for (let i = 0; i < 60; i++) expect((await read(id)).status).toBe(404);
    expect((await read(id)).status).toBe(429);
  });

  it("retries the integration example after losing the first HTTP response", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const app = await register("CRM", ["task.read", "task.create"]);
    const file = "../../examples/integration-tasks/client.mjs";
    const { submit, issueKey } = await import(file);
    const issued = await issueKey("https://prood.test", (url: URL, init: RequestInit) => {
      expect(new Headers(init.headers).has("Authorization")).toBe(false);
      return h.app.request(url.href, init);
    });
    expect(issued).toMatch(/^p1\./);
    let lost = false;
    const { created, detail } = await submit("https://prood.test", app.id, app.secret,
      { projectId, title: "Review", source }, issued, async (url: URL, options: RequestInit) => {
        const response = await h.app.request(url.href, options);
        if (!lost && url.pathname.endsWith("/tasks") && response.ok) {
          lost = true;
          throw new TypeError("connection lost");
        }
        return response;
      }, async () => {});
    expect(lost).toBe(true);
    expect(created).toMatchObject({ id: detail.id, result: "created" });
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("project_id", "=", projectId).execute())
      .toEqual([{ id: detail.id }]);
  });

  it("#145 rejects unknown integration fields without consuming the operation", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM", ["task.create", "task.source-state"]);
    const check = async (body: object, key: string, suffix: string) => {
      for (const query of [false, true]) {
        const response = await integration(h, token, query ? body : { ...body, unexpected145: "private-value" },
          key, suffix + (query ? "?unexpected145=private-value" : ""));
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code: "UNKNOWN_FIELD", field: "unexpected145", traceId: expect.any(String) });
      }
      const accepted = await integration(h, token, body, key, suffix);
      expect(accepted.status).toBe(200);
      return accepted.json();
    };
    const task = await check({ projectId, title: "Review", source }, "create", "");
    await check({
      recordType: source.recordType, recordId: source.recordId, purpose: source.purpose,
      sourceVersion: 7, sourceState: "deleted",
    }, "notice", "/" + task.id + "/source-state");
  });

  it("follows integration task merges and preserves the notification version at the destination", async () => {
    const { h, admin, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM", ["task.create", "task.read", "task.source-state"]);
    const create = async (purpose: string) => (await integration(h, token, {
      projectId, title: purpose, source: { ...source, purpose },
    }, purpose)).json();
    const first = await create(source.purpose);
    const second = await create("second");
    const notice = (sourceVersion: number, sourceState: string) => integration(h, token, {
      recordType: source.recordType, recordId: source.recordId, purpose: source.purpose, sourceVersion, sourceState,
    }, "notice", "/" + first.id + "/source-state");
    expect((await notice(7, "deleted")).status).toBe(200);
    const merge = await api<TaskResponse>(h, admin.jar, "POST",
      `/api/v1/projects/${projectId}/triage/${first.id}/decide`, {
        decision: "merge", duplicateOfTaskId: second.id, markCompleted: true, expectedVersion: first.version,
      });
    expect(merge.status).toBe(200);
    expect(await (await integration(h, token, undefined, "read", "/" + first.id)).json())
      .toMatchObject({ id: second.id, title: "second" });
    expect((await notice(6, "resolved")).status).toBe(200);
    expect(await h.db.kysely.selectFrom("task_source_links").select(["source_state", "source_version"])
      .where("task_id", "=", second.id).where("purpose", "=", source.purpose).executeTakeFirst())
      .toEqual({ source_state: "deleted", source_version: 7 });
  });

  it("orders integration source notifications without completing tasks or repeating activity", async () => {
    const { h, register, projectId, workspaceId } = await businessAppFixture();
    const own = await register("CRM", ["task.create", "task.source-state"]);
    const other = await register("Other", ["task.source-state"]);
    const { id } = await (await integration(h, own.token, { projectId, title: "Review", source })).json();
    const notify = (token: string, sourceVersion: number, sourceState = "resolved", purpose = source.purpose) =>
      integration(h, token, { recordId: source.recordId, recordType: source.recordType, purpose, sourceVersion,
        sourceState }, "notice", "/" + id + "/source-state");
    const verifyDeniedSourceStatePost = await guardRejectedWrite(h.db, ["tasks", "task_source_links", "task_source_aliases", "business_app_requests"], {
      workspace_id: workspaceId, event_type: "business_app.access.denied", channel: "api",
      actor_user_id: null, target_id: other.id, reason_code: "FORBIDDEN",
    });
    expect((await notify(other.token, 9)).status).toBe(404);
    await verifyDeniedSourceStatePost();
    expect((await notify(own.token, 9, "resolved", "other")).status).toBe(404);
    const guard = () => guardRejectedWrite(h.db, [...taskTargets, "task_source_links"]);
    const missing = await guard();
    expect((await notify(own.token, 0)).status).toBe(400);
    await missing();
    const snapshot = async () => {
      const { outbox_events, ...effects } = await mutationState(h.db, [...taskTargets, "task_source_links"]);
      const events = await h.db.kysely.selectFrom("outbox_events")
        .select(["event_id", "event_type", "target_id", "action", "outcome"]).orderBy("event_id").execute();
      return { effects, events };
    };
    for (const [version, state, unchanged] of [
      [2, "resolved", false], [2, "resolved", true], [4, "deleted", false], [3, "resolved", true],
    ] as const) {
      const before = unchanged ? await snapshot() : undefined;
      const response = await notify(own.token, version, state);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ accepted: true });
      if (before) {
        // Accepted duplicates and older versions still record the access decision.
        const after = await snapshot();
        expect(after.effects).toEqual(before.effects);
        const ids = new Set(before.events.map(e => e.event_id));
        expect(after.events.filter(e => ids.has(e.event_id))).toEqual(before.events);
        expect(after.events.filter(e => !ids.has(e.event_id))).toEqual([{
          event_id: expect.any(String), event_type: "business_app.access.allowed", target_id: own.id,
          action: "task.source-state", outcome: "succeeded",
        }]);
      }
    }
    const conflicting = await guardRejectedWrite(h.db, [...taskTargets, "task_source_links"], {
      workspace_id: workspaceId, channel: "api", actor_user_id: null, target_id: own.id,
      event_type: "business_app.access.denied", reason_code: "VERSION_CONFLICT",
    });
    expect((await notify(own.token, 4, "resolved")).status).toBe(409);
    await conflicting();
    const race = await Promise.all([notify(own.token, 5), notify(own.token, 5, "deleted")]);
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await notify(own.token, 6, "deleted")).status).toBe(200);
    expect(await h.db.kysely.selectFrom("task_source_links").select(["source_state", "source_version"])
      .where("task_id", "=", id).executeTakeFirst()).toEqual({ source_state: "deleted", source_version: 6 });
    const activity = await h.db.kysely.selectFrom("task_activity_events").select(["event_type", "action"])
      .where("task_id", "=", id).where("event_type", "like", "task.source.%").orderBy("event_type").execute();
    expect(activity).toHaveLength(race[0]!.status === 200 ? 4 : 2);
    expect(activity).toContainEqual({ event_type: "task.source.resolved", action: "task.source.resolved" });
    expect(activity).toContainEqual({ event_type: "task.source.deleted", action: "task.source.deleted" });
    const sourceEvents = (await h.db.uow.run(r => r.outbox.listAll())).filter(e => e.targetId === id);
    for (const eventType of ["task.source.resolved", "task.source.deleted"]) {
      expect(sourceEvents).toContainEqual(expect.objectContaining({ eventType, outcome: "succeeded" }));
    }
    const audit = await h.db.kysely.selectFrom("outbox_events").select("payload_json")
      .where("target_id", "=", id).where("event_type", "in", ["task.created", "task.source.deleted", "task.source.resolved"])
      .execute();
    expect(audit).toHaveLength(activity.length + 1);
    for (const row of audit) expect(JSON.parse(row.payload_json).actorAppId).toBe(own.id);
    expect(await h.db.kysely.selectFrom("tasks").select(["completed_at", "version"]).where("id", "=", id)
      .executeTakeFirst()).toEqual({ completed_at: null, version: 1 });
  });

  it("keeps a stalled app outside task transactions and the other delivery lane", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const grants = ["task.create", "task.read", "task.notify"];
    const slow = await register("Slow", grants);
    const fast = await register("Fast", grants);
    const db = h.db.kysely;
    const stamp = h.clock.now().toISOString();
    async function finish(token: string) {
      const task = await (await integration(h, token, {projectId, title: "Review", source})).json();
      await db.updateTable("tasks").set({version: 2, completed_at: stamp}).where("id", "=", task.id).execute();
      return task.id;
    }
    const first = await finish(slow.token);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const clock = () => Date.parse(stamp);
    const ongoing = deliverOne(h.db.uow, slow.id, "", async () => {
      entered();
      await delayed;
      return false;
    }, clock);
    try {
      await started;
      await db.updateTable("tasks").set({version: 3, title: "Edited"}).where("id", "=", first).execute();
      await finish(fast.token);
      await deliverOne(h.db.uow, fast.id, "", async () => true, clock);
      const rows = await db.selectFrom("task_deliveries").select(["app_id", "status"]).execute();
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual({app_id: fast.id, status: "sent"});
      expect(rows).toContainEqual({app_id: slow.id, status: "leased"});
    } finally {
      release();
      await ongoing;
    }
  });

  it("queues only committed category changes for opted-in apps", async () => {
    const { h, register, projectId, work, actor, workspaceId } = await businessAppFixture();
    const own = await register("CRM", ["task.create", "task.read", "task.notify"]);
    const created = await (await integration(h, own.token, { projectId, title: "Review", source })).json();
    const db = h.db.kysely;
    const events = () => db.selectFrom("task_deliveries").selectAll().where("app_id", "=", own.id).execute();
    const stamp = h.clock.now().toISOString();
    await db.updateTable("tasks").set({ version: 2, triage_state: "snoozed" }).where("id", "=", created.id).execute();
    expect(await events()).toEqual([]);
    await expect(db.transaction().execute(async tx => {
      await tx.updateTable("tasks").set({ version: 3, completed_at: stamp }).where("id", "=", created.id).execute();
      expect(await tx.selectFrom("task_deliveries").select("id").execute()).toHaveLength(1);
      throw new Error("rollback delivery");
    })).rejects.toThrow("rollback delivery");
    expect(await events()).toEqual([]);
    await db.updateTable("tasks").set({ version: 3, completed_at: stamp }).where("id", "=", created.id).execute();
    expect(await events()).toMatchObject([{ task_id: created.id, task_version: 3, status: "pending" }]);
    let now = Date.parse(stamp);
    const [lease] = await events();
    let ticks = 0;
    // Pause between claiming the job and checking authorization, past lease expiry.
    await deliverOne(h.db.uow, own.id, "", async () => { throw new Error("expired"); },
      () => ++ticks <= 2 ? now : now + 31_000);
    expect(await events()).toMatchObject([{id: lease!.id, status: "leased", attempts: 0}]);
    now += 31_000;
    const attempts: string[] = [];
    const run = () => deliverOne(h.db.uow, own.id, "", async event => {
      attempts.push(event.id);
      return attempts.length > 1;
    }, () => now);
    await run();
    await run();
    expect(attempts).toEqual([lease!.id]);
    now += 5_000;
    await run();
    expect(attempts).toEqual([lease!.id, lease!.id]);
    expect(await events()).toMatchObject([{status: "sent", attempts: 2}]);
    const changes = "?changedSince=2000-01-01T00:00:00.000Z";
    const get = (token: string, suffix: string) => integration(h, token, undefined, "key", suffix);
    expect(await (await get(own.token, changes)).json()).toEqual({items: [{id: created.id, version: 3}], next: null});
    const other = await register("Other", ["task.read"]);
    expect(await (await get(other.token, changes)).json()).toEqual({items: [], next: null});
    expect((await get(own.token, changes + "&recordId=C-012")).status).toBe(400);
    await db.updateTable("tasks").set({version: 4, completed_at: null}).where("id", "=", created.id).execute();
    for (let i = 0; i < 8; i++) {
      await deliverOne(h.db.uow, own.id, "", async () => false, () => now);
      now += 3600_000;
    }
    const failed = (await events()).find(e => e.status === "failed")!;
    expect(failed.attempts).toBe(8);
    const list = await work.manageBusinessApps(actor, workspaceId, {kind: "list"});
    expect(list.ok && list.data.apps.find(a => a.id === own.id)).toMatchObject({failedDeliveries: 1});
    const update = (input: Record<string, unknown>) =>
      work.manageBusinessApps(actor, workspaceId, {kind: "update", id: own.id, input});
    expect((await update({expectedVersion: 2, retryDeliveries: true})).ok).toBe(true);
    expect(await events()).toContainEqual(expect.objectContaining({id: failed.id, status: "pending", attempts: 0}));
    expect((await update({expectedVersion: 3, status: "suspended"})).ok).toBe(true);
    await run();
    expect(attempts).toHaveLength(2);
    expect(await events()).toContainEqual(expect.objectContaining({id: failed.id, status: "cancelled"}));
  });

  it("measures record polling for three 25-row list views in the same minute", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM", ["task.create", "task.read"]);
    const records = Array.from({ length: 25 }, (_, i) => "R-" + i);
    for (const recordId of records) {
      const result = await integration(h, token, {
        projectId, title: "Review", source: { ...source, recordId, url: "https://crm.example/course/" + recordId },
      }, recordId);
      expect(result.status).toBe(200);
    }
    // Isolate reads from setup. Each list view uses the same app registration.
    h.clock.advanceMs(60_000);
    const read = (id: string) => integration(h, token, undefined, "key", "?recordType=course&recordId=" + id);
    for (const expected of [25, 25, 10]) {
      for (const [index, id] of records.entries()) {
        const response = await read(id);
        if (index < expected) {
          expect(response.status).toBe(200);
          expect((await response.json()).items).toHaveLength(1);
        } else {
          expect(response.status).toBe(429);
          expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
        }
      }
    }
    h.clock.advanceMs(60_000);
    expect((await read(records[10]!)).status).toBe(200);
  });

  it("limits integration detail and record list to the originating app", async () => {
    const { h, register, projectId } = await businessAppFixture("private");
    const own = await register("CRM", ["task.create", "task.read"]);
    const other = await register("Other", ["task.read"]);
    const created = await (await integration(h, own.token, { projectId, title: "Review", source })).json();
    const get = (token: string, suffix: string) => integration(h, token, undefined, "key", suffix);
    const detail = "/" + created.id;
    const query = "?recordType=course&recordId=C-012";
    const expected = { id: created.id, url: created.url, version: 1, state: "triage",
      title: "Review", completedAt: null, dueOn: null };
    expect(await (await get(own.token, detail)).json()).toEqual(expected);
    expect(await (await get(own.token, query)).json()).toEqual({ items: [expected], next: null });
    expect((await get(other.token, detail)).status).toBe(404);
    expect(await (await get(other.token, query)).json()).toEqual({ items: [], next: null });
  });

  it("migrates v79 integration IDs without granting another app access to the merged task", async () => {
    const { h, register, workspaceId, handler } = await businessAppFixture("workspace", 79);
    const own = await register("CRM", ["task.read"]);
    const other = await register("Other", ["task.read"]);
    const makeTask = () => h.db.uow.run(repos => handler(repos, { appId: own.id, workspaceId }));
    const old = await makeTask();
    const target = await makeTask();
    const legacy = { app_id: own.id, original_task_id: old.id, task_id: target.id, record_type: source.recordType,
      record_id: source.recordId, purpose: source.purpose, record_label: null, url: source.url,
      source_state: "resolved" as const, source_version: 7 };
    await h.db.kysely.insertInto("task_source_links").values(legacy).execute();
    expect(await h.db.migrate()).toEqual({ appliedVersions: [80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
    const read = (token: string) => integration(h, token, undefined, "read", "/" + old.id);
    expect(await (await read(own.token)).json()).toMatchObject({ id: target.id });
    expect((await read(other.token)).status).toBe(404);
    expect(await h.db.kysely.selectFrom("task_source_links").select(["source_version", "source_state"])
      .where("task_id", "=", target.id).executeTakeFirst()).toEqual({ source_version: 7, source_state: "resolved" });
  });

  it("returns 404 when the integration project is readable but its write lock fails", async () => {
    const { h, projectId, register, ids } = await businessAppFixture();
    const { token } = await register("CRM");
    let attempts = 0;
    const work = createWorkUseCases({
      clock: h.clock, idGenerator: ids,
      uow: { run: fn => h.db.uow.run(repos => fn({ ...repos, projects: {
        ...repos.projects,
        async lockForTaskWrite() { attempts++; return false; },
      } })) },
    });
    expect(await work.createIntegrationTask(token, { projectId, title: "Blocked", source }, "blocked"))
      .toEqual({ status: 404 });
    expect(attempts).toBe(1);
    for (const table of ["tasks", "task_source_links", "business_app_requests"] as const)
      expect(await h.db.kysely.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("outbox_events").select("id")
      .where("event_type", "in", ["task.created", "business_app.operation.succeeded"]).execute()).toEqual([]);
  });

  it("rejects integration creation while archived and permits the same key after restore", async () => {
    const { h, admin, projectId, register } = await businessAppFixture();
    const { token } = await register("CRM");
    const path = "/api/v1/projects/" + projectId;
    const archive = await api<ProjectResponse>(h, admin.jar, "POST", path + "/archive", { expectedVersion: 1 });
    expect(archive.status).toBe(200);
    const create = () => integration(h, token, { projectId, title: "Review", source });
    expect((await create()).status).toBe(404);
    for (const table of ["tasks", "task_source_links", "business_app_requests"] as const)
      expect(await h.db.kysely.selectFrom(table).selectAll().execute()).toEqual([]);
    expect((await api(h, admin.jar, "POST", path + "/restore",
      { expectedVersion: archive.data.project.version })).status).toBe(200);
    expect(await (await create()).json()).toMatchObject({ result: "created" });
  });

  it("creates a pending integration task once across HTTP retries and concurrent submits", async () => {
    const { h, register, projectId } = await businessAppFixture();
    const { token } = await register("CRM");
    const body = { projectId, source, title: "Review", dueOn: "2028-02-29" };
    const first = await integration(h, token, body);
    expect(first.status).toBe(200);
    const data = await first.json();
    expect(data).toMatchObject({ state: "triage", result: "created", version: 1 });
    expect(await (await integration(h, token, body)).json()).toEqual(data);
    expect((await integration(h, token, { ...body, title: "Changed" })).status).toBe(409);
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      integration(h, token, body, "other-" + i).then(r => r.json())));
    for (const response of responses) expect(response).toMatchObject({ id: data.id, result: "existing" });
    expect(await h.db.kysely.selectFrom("tasks").select(["triage_state", "due_on", "created_by"])
      .where("project_id", "=", projectId).execute())
      .toEqual([{ triage_state: "pending", due_on: body.dueOn, created_by: null }]);
  });

  it("serializes ten business app creates by source across distinct receipt keys", async () => {
    const { h, workspaceId, projectId, register, work, handler } = await businessAppFixture();
    const app = await register("CRM");
    const create = (key: string, value: unknown = source) => work.executeBusinessAppWrite(app.token, {
      workspaceId, projectId, operation: "task.create", idempotencyKey: key, input: { source: value },
    }, handler);
    const links = () => h.db.kysely.selectFrom("task_source_links").selectAll().execute();
    const tasks = () => h.db.kysely.selectFrom("tasks").select("id").where("project_id", "=", projectId).execute();
    for (const url of ["https://other.example/course", "javascript:void(0)", "https://user@crm.example/"]) {
      expect(await create("bad", { ...source, url })).toEqual({ status: 400 });
    }
    expect(await tasks()).toHaveLength(0);
    expect(await links()).toHaveLength(0);
    const batch = await Promise.all(Array.from({ length: 10 }, (_, i) => create("create-" + i)));
    const results = batch.map(response => {
      if (response.status !== 200) throw new Error("Unexpected create status " + response.status);
      return response.data;
    });
    expect(results.filter(row => row.result === "created")).toHaveLength(1);
    expect(results.filter(row => row.result === "existing")).toHaveLength(9);
    const id = results[0]!.id;
    expect(results.every(row => row.id === id)).toBe(true);
    expect(await tasks()).toEqual([{ id }]);
    expect(await links()).toEqual([{ task_id: id, source_version: 0, app_id: app.id, record_type: source.recordType,
      record_id: source.recordId, record_label: source.recordLabel, purpose: source.purpose,
      url: source.url, source_state: "open" }]);
    const now = h.clock.now().toISOString();
    await h.db.uow.run(repos => repos.tasks.update(id, { completedAt: now, updatedAt: now }));
    expect(await create("create-0")).toMatchObject({ replayed: true, data: results[0] });
    const next = await create("next");
    expect(next).toMatchObject({ status: 200, data: { result: "created" } });
    if (next.status !== 200) throw new Error("Missing next task");
    expect(next.data.id).not.toBe(id);
    await h.db.uow.run(repos => repos.tasks.update(next.data.id, { triageState: "declined", updatedAt: now }));
    expect(await create("after-decline")).toMatchObject({ status: 200, data: { result: "created" } });
    expect(await create("different-purpose", { ...source, purpose: "update" }))
      .toMatchObject({ status: 200, data: { result: "created" } });
    expect(await tasks()).toHaveLength(4);
    expect(await links()).toHaveLength(4);
  }, 30_000);

  it("isolates business app receipts, rate windows and reported requesters", async () => {
    const { h, admin, actor, workspaceId, projectId, ids, work, register, handler } = await businessAppFixture();
    const a = await register("CRM");
    const b = await register("ERP");
    const request = { workspaceId, projectId, operation: "task.create" as const, idempotencyKey: "same-key",
      input: { title: "Task", source }, reportedRequesterId: admin.userId };
    const call = (token: string, patch = {}) => work.executeBusinessAppWrite(token, { ...request, ...patch }, handler);
    const success = async (token: string, patch = {}) => {
      const outcome = await call(token, patch);
      if (outcome.status !== 200) throw new Error("Unexpected business app status " + outcome.status);
      return outcome;
    };
    const pair = await Promise.all([success(a.token), success(a.token)]);
    expect(pair.map(r => r.replayed).sort()).toEqual([false, true]);
    expect(pair[0]?.data).toEqual(pair[1]?.data);
    const second = await success(b.token);
    expect(second.status).toBe(200);
    expect(second.data?.id).not.toBe(pair[0]?.data?.id);
    expect((await success(a.token, { input: { source, title: "Task" } })).replayed).toBe(true);
    expect((await call(a.token, { input: { title: "Different" } })).status).toBe(409);
    expect((await call(a.token, { reportedRequesterId: "another" })).status).toBe(409);
    expect((await call(a.token, { reportedRequesterId: { userId: admin.userId } })).status).toBe(400);
    expect((await call(a.token, { idempotencyKey: "" })).status).toBe(400);
    expect((await call(a.token, { operation: "task.source-state" })).status).toBe(403);
    expect((await call(a.token, { projectId: ids.next("prj") })).status).toBe(404);
    expect((await call("invalid")).status).toBe(401);
    await expect(work.executeBusinessAppWrite(a.token, { ...request, idempotencyKey: "rollback",
      input: { ...request.input, source: { ...source, purpose: "rollback" } } },
      async (repos, principal) => { await handler(repos, principal); throw new Error("rollback"); })).rejects.toThrow("rollback");
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("project_id", "=", projectId).execute()).toHaveLength(2);
    const rows = await h.db.kysely.selectFrom("business_app_requests").selectAll().execute();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.requester_digest).not.toBe(rows[1]!.requester_digest);
    expect(JSON.stringify(rows)).not.toContain(admin.userId);
    expect(JSON.stringify(rows)).not.toContain("same-key");
    const events = await h.db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "=", "business_app.operation.succeeded").execute();
    expect(events).toHaveLength(4);
    expect(events.every(e => e.actor_user_id === null && !e.payload_json.includes(admin.userId))).toBe(true);
    expect(events.filter(e => JSON.parse(e.payload_json).replayed)).toHaveLength(2);
    expect(await h.db.kysely.selectFrom("task_activity_events").select("event_id")
      .where("event_type", "=", "business_app.operation.succeeded").execute()).toHaveLength(0);
    expect(await h.db.kysely.selectFrom("timeline_task_events").select("event_id")
      .where("event_type", "=", "business_app.operation.succeeded").execute()).toHaveLength(0);
    h.clock.advanceMs(60_000);
    for (let i = 0; i < 60; i++) expect((await call(a.token)).status).toBe(200);
    expect(await call(a.token)).toMatchObject({ status: 429, headers: { "Retry-After": "60" } });
    // An earlier request may finish waiting for the app lock after a new window has started.
    h.clock.advanceMs(-1);
    expect((await call(a.token)).status).toBe(429);
    h.clock.advanceMs(1);
    expect((await call(a.token)).status).toBe(429);
    expect((await call(b.token)).status).toBe(200);
    expect(await a.issue()).toBeTruthy();
    h.clock.advanceMs(60_000);
    expect((await success(a.token)).replayed).toBe(true);
    const revoke = await work.manageBusinessApps(actor, workspaceId, {
      kind: "update", id: a.id, input: { expectedVersion: 2, operations: [] },
    });
    expect(revoke.ok).toBe(true);
    const usage = async () => {
      const result = await api<{ apps: { id: string; lastUsedAt: string; failures24h: number }[] }>(
        h, admin.jar, "GET", `/api/v1/workspaces/${workspaceId}/business-apps`);
      return new Map(result.data.apps.map(app => [app.id, app]));
    };
    const before = await usage();
    expect(before.get(a.id)?.lastUsedAt).toBe(h.clock.now().toISOString());
    expect((await call(a.token)).status).toBe(403);
    const after = await usage();
    expect(after.get(a.id)?.failures24h).toBe(before.get(a.id)!.failures24h + 1);
    expect(after.get(b.id)).toEqual(before.get(b.id));
    h.clock.advanceMs(30 * 86400_000);
    const fresh = await b.issue();
    const afterExpiry = await success(fresh);
    expect(afterExpiry.replayed).toBe(false);
    expect(afterExpiry.data).toMatchObject({ result: "existing", id: second.data?.id });
    await expect(work.executeBusinessAppWrite(fresh, { ...request, idempotencyKey: "invalid-result",
      input: { ...request.input, source: { ...source, purpose: "invalid" } } },
      async (repos, principal) => {
        const result = await handler(repos, principal);
        return { ...result, version: result.version + 1 };
      })).rejects.toThrow("Business app result version");
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("project_id", "=", projectId).execute()).toHaveLength(2);
  }, 30_000);

  it("37-B serializes worker management updates with the same version", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const ws = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Workers", slug: "workers" });
    const base = "/api/v1/workspaces/" + ws.data.workspace.id;
    const project = await api<ProjectResponse>(h, admin.jar, "POST", base + "/projects",
      { name: "Research", color: "blue", icon: "rocket" });
    const path = base + "/workers/";
    const register = () => api<{ id: string; duties: { id: string }[] }>(h, admin.jar, "POST", path + "register", {
      displayName: "Research", ownerId: admin.userId, expiresAt: new Date(h.clock.now().getTime() + 86400000).toISOString(),
      duties: [{ name: "Draft", origins: [] }],
    });
    const [a,b] = await Promise.all([register(), register()]);
    expect([a.status,b.status]).toEqual([201,201]);
    expect(a.data.id).not.toBe(b.data.id);
    const workerId = a.data.id;
    const post = (action: string, body: object) => api(h, admin.jar, "POST", path + action, body);
    const pair = async (action: string, input: object, expectedVersion: number) => {
      const send = () => post(action, { ...input, expectedVersion });
      const responses = await Promise.all([send(), send()]);
      expect(responses.map(r => r.status).sort()).toEqual([200,409]);
      for (const code of [400,409]) {
        const unchanged = await guardRejectedWrite(h.db, ["ai_workers","worker_duties","worker_grants",
          "worker_assignments","worker_credentials","worker_tokens"]);
        expect((await (code === 400 ? post(action, input) : send())).status).toBe(code);
        await unchanged();
      }
    };
    await pair("grant", { dutyId: a.data.duties[0]!.id, projectId: project.data.project.id, operations: ["list"] }, 1);
    await pair("extend", { workerId, ownerId: admin.userId,
      expiresAt: new Date(h.clock.now().getTime() + 172800000).toISOString() }, 2);
    const stop = () => post("stop", { workerIds: [workerId], reason: "test" });
    expect((await Promise.all([stop(),stop()])).map(r => r.status)).toEqual([200,200]);
    await pair("restart", { workerId }, 4);
  }, 30000);

  it("37-B protects worker administration with a real session and delivers credentials only via CLI", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const other = await signUpUser(h, "other@example.com", "Other");
    const ws = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Workers", slug: "workers" });
    const workspaceId = ws.data.workspace.id;
    const path = `/api/v1/workspaces/${workspaceId}/workers`;
    const body = { displayName: "Assistant", ownerId: admin.userId,
      expiresAt: new Date(h.clock.now().getTime() + 86400000).toISOString(),
      duties: [{ name: "Research", origins: [] }] };
    const verifyDeniedRegisterPost = await guardWorkerDenial(h.db, "register", workspaceId, other.userId);
    expect((await api(h, other.jar, "POST", path + "/register", body)).status).toBe(403);
    await verifyDeniedRegisterPost();
    const res = await api<{ id: string; duties: { id: string }[] }>(h, admin.jar, "POST", path + "/register", body);
    expect(res.status).toBe(201);
    const workerId = res.data.id;
    const duty = res.data.duties[0]!.id;
    const dir = mkdtempSync(join(tmpdir(), "prood-worker-"));
    const file = join(dir, "credential");
    const output: string[] = [];
    try {
      const issue = (actor: string) => runAdminCli(["admin", "worker-secret", workspaceId, duty,
        "--actor-id", actor, "--out", file], { db: h.db, clock: h.clock, writeLine: line => output.push(line) });
      expect(await issue(other.userId)).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(await issue(admin.userId)).toBe(0);
      const credential = readFileSync(file, "utf8");
      expect(credential).toMatch(/^pwc_[a-f0-9]{64}$/);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(await issue(admin.userId)).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(credential);
      const list = await api(h, admin.jar, "GET", path);
      expect(list.status).toBe(200);
      expect(JSON.stringify([res, list, output])).not.toContain(credential);
      const stop = { workerIds: [workerId], reason: "pause" };
      expect((await api(h, other.jar, "POST", path + "/stop", { ...stop, cli: true })).status).toBe(400);
      expect((await api(h, admin.jar, "POST", path + "/stop", stop)).status).toBe(200);
      expect((await api(h, admin.jar, "POST", path + "/restart", { workerId, expectedVersion: 1 })).status).toBe(409);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers business app secrets once and audits and limits client credentials", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const other = await signUpUser(h, "other@example.com", "Other");
    const ws = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Apps", slug: "apps" });
    const workspaceId = ws.data.workspace.id;
    const path = `/api/v1/workspaces/${workspaceId}/business-apps`;
    const created = await api<{ apps: { id: string }[] }>(h, admin.jar, "POST", path, {
      displayName: "CRM", origin: "https://crm.example", ownerId: admin.userId,
    });
    expect(created.status).toBe(201);
    expect(created.data.apps).toHaveLength(1);
    const id = created.data.apps[0]!.id;
    const dir = mkdtempSync(join(tmpdir(), "prood-secrets-"));
    const file = join(dir, "secret");
    const output: string[] = [];
    const issue = (actor: string, version: number) => runAdminCli([
      "admin", "business-app-secret", workspaceId, id, String(version), "--actor-id", actor, "--out", file,
    ], { db: h.db, clock: h.clock, writeLine: line => output.push(line) });
    try {
      const stopped = await runAdminCli([
        "admin", "business-app-secret", workspaceId, id, "1", "--actor-id", admin.userId, "--out", file,
      ], {
        db: h.db, clock: h.clock, writeLine: line => output.push(line),
        env: { PROOD_AUDIT_BACKPRESSURE_MODE: "enforce", PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "1" },
      });
      expect(stopped).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(await h.db.kysely.selectFrom("business_app_credentials").select("app_id").execute()).toHaveLength(0);
      expect(await issue(other.userId, 1)).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(await issue(admin.userId, 1)).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(await issue(admin.userId, 2)).toBe(1);
      const secret = readFileSync(file, "utf8");
      const token = (value: string, body = "grant_type=client_credentials", extra = {}, clientId = id) =>
        h.app.request("https://prood.test/api/integrations/oauth/token", {
          method: "POST", body, headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: "Basic " + btoa(clientId + ":" + value), "x-correlation-id": secret, ...extra,
          },
        });
      expect((await token(secret, "grant_type=client_credentials&scope=admin")).status).toBe(400);
      expect((await token(secret, undefined, { origin: "https://crm.example" })).status).toBe(400);
      // The rate counter is expected to advance on rejection. No token or success event may be added.
      const guardToken = (reason: string) => guardRejectedWrite(h.db,
        ["business_apps", "business_app_credentials", "business_app_tokens", "business_app_requests"], {
          workspace_id: workspaceId, event_type: "business_app.token.denied", channel: "api",
          actor_user_id: null, target_id: id, reason_code: reason,
        });
      const verifyInvalid = await guardToken("INVALID_CLIENT");
      const invalid = await token("pas_" + "0".repeat(64));
      expect(invalid.status).toBe(401);
      expect(await invalid.json()).toEqual({ error: "invalid_client" });
      expect(invalid.headers.get("cache-control")).toBe("no-store");
      expect(invalid.headers.get("www-authenticate")).toBe('Basic realm="prood-integrations"');
      await verifyInvalid();
      const ok = await token(secret);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("cache-control")).toBe("no-store");
      expect(ok.headers.get("x-correlation-id") === secret).toBe(false);
      const data = await ok.json() as { access_token: string; expires_in: number };
      expect(data.expires_in).toBe(300);
      expect(data.access_token.startsWith("pat_")).toBe(true);
      expect(await h.db.kysely.selectFrom("outbox_events")
        .select(["actor_type", "actor_user_id", "target_id", "outcome", "reason_code", "channel"])
        .where("workspace_id", "=", workspaceId).where("event_type", "=", "business_app.token.issued")
        .execute()).toEqual([{ actor_type: "system", actor_user_id: null, target_id: id,
          outcome: "succeeded", reason_code: null, channel: "api" }]);
      const usage = await api(h, admin.jar, "GET", path);
      expect(usage.data).toMatchObject({ apps: [{
        lastUsedAt: h.clock.now().toISOString(), failures24h: 1,
      }] });
      for (let i = 0; i < 28; i++) expect((await token("wrong")).status).toBe(401);
      const verifyLimited = await guardToken("RATE_LIMITED");
      const limited = await token(secret);
      expect(limited.headers.get("cache-control")).toBe("no-store");
      expect(await limited.json()).toEqual({ error: "rate_limited" });
      await verifyLimited();
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
      const second = await api<{ apps: { id: string }[] }>(h, admin.jar, "POST", path, {
        displayName: "ERP", origin: "https://erp.example", ownerId: admin.userId,
      });
      const secondId = second.data.apps[0]!.id;
      const secondFile = join(dir, "second");
      expect(await runAdminCli(["admin", "business-app-secret", workspaceId, secondId, "1",
        "--actor-id", admin.userId, "--out", secondFile], { db: h.db, clock: h.clock,
        writeLine: line => output.push(line) })).toBe(0);
      expect((await token(secret, undefined, {}, secondId)).status).toBe(401);
      expect((await token(readFileSync(secondFile, "utf8"), undefined, {}, secondId)).status).toBe(200);
      h.clock.advanceMs(60_000);
      expect((await token(secret)).status).toBe(200);
      const events = await h.db.kysely.selectFrom("outbox_events").selectAll()
        .where("event_type", "=", "business_app.token.denied").execute();
      expect(events.some(e => e.target_id === id && e.reason_code === "RATE_LIMITED")).toBe(true);
      expect(events.some(e => e.target_id === id && e.reason_code === "INVALID_CLIENT")).toBe(true);
      const logs = JSON.stringify([output, events, (await api(h, admin.jar, "GET", path)).data]);
      const lastUsedAt = h.clock.now().toISOString();
      h.clock.advanceMs(86_400_001);
      expect((await api(h, admin.jar, "GET", path)).data).toMatchObject({
        apps: expect.arrayContaining([expect.objectContaining({ id, lastUsedAt, failures24h: 0 })]),
      });
      expect(logs.includes(secret) || logs.includes(data.access_token)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rotates business app credentials and limits tokens to current grants", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const other = await signUpUser(h, "other@example.com", "Other");
    const workspace = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Apps", slug: "apps" });
    const workspaceId = workspace.data.workspace.id;
    const base = `/api/v1/workspaces/${workspaceId}`;
    const project = await api<ProjectResponse>(h, admin.jar, "POST", base + "/projects",
      { name: "Source", color: "blue", icon: "rocket" });
    const projectId = project.data.project.id;
    const path = base + "/business-apps";
    const created = await api<{ apps: { id: string }[] }>(h, admin.jar, "POST", path, {
      displayName: "CRM", origin: "https://crm.example", ownerId: admin.userId,
      projectIds: [projectId], operations: ["task.create"],
    });
    const id = created.data.apps[0]!.id;
    const work = createWorkUseCases({ uow: h.db.uow, idGenerator: createSystemIdGenerator(), clock: h.clock });
    const rotate = async (expectedVersion: number, userId = admin.userId) => {
      const result = await work.manageBusinessApps({ actorType: "user", channel: "web", userId }, workspaceId,
        { kind: "rotate", id, input: { expectedVersion } });
      return result.ok ? result.data.clientSecret : undefined;
    };
    const exchange = (secret: string) => h.db.uow.run(repos =>
      exchangeBusinessAppSecret(repos, id, secret, h.clock.now()));
    const ids = createSystemIdGenerator();
    const authorize = (token: string, operation: "task.create" | "task.read" = "task.create", project = projectId) =>
      h.db.uow.run(repos => authorizeBusinessApp(repos, token, h.clock.now(),
        { workspaceId, projectId: project, operation }, ids));
    const change = async (expectedVersion: number, fields: object) =>
      expect((await api(h, admin.jar, "PATCH", path + "/" + id, { expectedVersion, ...fields })).status).toBe(200);

    expect(await rotate(1, other.userId)).toBeUndefined();
    const first = (await rotate(1))!;
    expect(await rotate(1)).toBeUndefined();
    expect(await authorize(first)).toBeNull();
    const second = (await rotate(2))!;
    const old = (await exchange(first))!;
    expect(old.expiresIn).toBe(300);
    const mcp = await h.auth.verifyBearerToken(new Headers({ authorization: "Bearer " + old.accessToken }));
    expect(mcp).toMatchObject({ ok: false, status: 401 });
    expect(await authorize(old.accessToken)).toEqual({ appId: id, workspaceId });
    expect(await exchange(old.accessToken)).toBeNull();
    expect(await authorize(old.accessToken, "task.read")).toBeNull();
    expect(await authorize(old.accessToken, "task.create", ids.next("prj"))).toBeNull();
    const decisions = await h.db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "in", ["business_app.access.allowed", "business_app.access.denied"]).execute();
    expect(decisions).toHaveLength(4);
    const verified = decisions.filter(e => e.actor_type === "system");
    expect(verified).toHaveLength(3);
    for (const e of verified) {
      expect(e.actor_user_id).toBeNull();
      expect(JSON.parse(e.payload_json)).toMatchObject({ actorAppId: id });
    }
    expect(verified.find(e => e.outcome === "succeeded")).toMatchObject({
      action: "task.create", project_id: projectId, target_id: projectId,
    });
    expect(verified.filter(e => e.outcome === "denied" && e.reason_code === "FORBIDDEN")).toHaveLength(2);
    expect(decisions.find(e => e.actor_type === "anonymous")).toMatchObject({
      actor_user_id: null, workspace_id: null, target_id: null, reason_code: "INVALID_TOKEN",
    });
    const snapshot = JSON.stringify([
      await h.db.kysely.selectFrom("business_app_credentials").selectAll().execute(),
      await h.db.kysely.selectFrom("business_app_tokens").selectAll().execute(),
      await h.db.kysely.selectFrom("outbox_events").selectAll().execute(),
      (await api(h, admin.jar, "GET", path)).data,
    ]);
    for (const raw of [first, second, old.accessToken]) expect(snapshot.includes(raw)).toBe(false);

    h.clock.advanceMs(300_000);
    expect(await authorize(old.accessToken)).toBeNull();
    h.clock.advanceMs(86_400_000 - 301_000);
    expect((await exchange(first))?.expiresIn).toBe(1);
    h.clock.advanceMs(1);
    // No successful exchange with a zero-second lifetime or orphan token.
    const beforeExpiry = await h.db.kysely.selectFrom("business_app_tokens").select("digest").execute();
    expect(await exchange(first)).toBeNull();
    expect(await h.db.kysely.selectFrom("business_app_tokens").select("digest").execute()).toHaveLength(beforeExpiry.length);
    h.clock.advanceMs(999);
    expect(await exchange(first)).toBeNull();
    const live = (await exchange(second))!.accessToken;
    expect(await authorize(live)).toEqual({ appId: id, workspaceId });
    await change(3, { operations: [] });
    expect(await authorize(live)).toBeNull();
    await change(4, { operations: ["task.create"] });
    await change(5, { status: "suspended" });
    expect(await exchange(second)).toBeNull();
    await change(6, { status: "active" });
    expect(await authorize(live)).toBeNull();
    expect(await exchange(second)).not.toBeNull();
    await change(7, { status: "deleted" });
    expect(await exchange(second)).toBeNull();
    expect(await h.db.kysely.selectFrom("business_app_tokens").select("digest").execute()).toHaveLength(0);
    expect(await h.db.kysely.selectFrom("business_app_credentials").select("digest").execute()).toHaveLength(0);
  });

  it("persists business app grants, serializes edits and preserves deleted identities", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const other = await signUpUser(h, "other@example.com", "Other");
    const workspace = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Apps", slug: "apps" });
    const base = `/api/v1/workspaces/${workspace.data.workspace.id}`;
    const project = await api<ProjectResponse>(h, admin.jar, "POST", base + "/projects",
      { name: "Source", color: "blue", icon: "rocket" });
    const path = base + "/business-apps";
    const input = { displayName: "CRM", origin: "https://crm.example", ownerId: admin.userId,
      projectIds: [project.data.project.id], operations: ["task.create"] };
    type Response = { apps: { id: string; version: number }[] };
    expect((await api(h, other.jar, "GET", path)).status).toBe(404);
    expect((await api(h, other.jar, "POST", path, input)).status).toBe(404);
    expect((await api(h, admin.jar, "POST", path, { ...input, ownerId: other.userId })).status).toBe(400);
    expect((await api(h, admin.jar, "POST", path, { ...input, secret: "unexpected" })).status).toBe(400);
    const secondWorkspace = await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Second", slug: "second" });
    const secondPath = `/api/v1/workspaces/${secondWorkspace.data.workspace.id}/business-apps`;
    expect((await api(h, admin.jar, "POST", secondPath, input)).status).toBe(400);
    const created = await api<Response>(h, admin.jar, "POST", path, input);
    expect(created.status).toBe(201);
    const id = created.data.apps[0]!.id;
    expect(id).toMatch(/^app_/);
    expect((await api(h, admin.jar, "GET", path)).data).toMatchObject({
      apps: [{ ...input, id, version: 1, status: "active" }],
    });
    const second = await api<Response>(h, admin.jar, "POST", path, input);
    expect(second.status).toBe(201);
    expect(second.data.apps[0]!.id).not.toBe(id);
    expect((await api(h, admin.jar, "PATCH", secondPath + "/" + id,
      { expectedVersion: 1, status: "deleted" })).status).toBe(404);
    const verifyForeignAppEdit = await guardRejectedWrite(h.db, ["business_apps", "business_app_credentials", "business_app_tokens", "task_source_links"], null);
    expect((await api(h, other.jar, "PATCH", path + "/" + id,
      { expectedVersion: 1, status: "deleted" })).status).toBe(404);
    await verifyForeignAppEdit();
    const patch = (body: unknown) => api<Response>(h, admin.jar, "PATCH", path + "/" + id, body);
    const missing = await guardRejectedWrite(h.db, ["business_apps"]);
    expect((await patch({ status: "deleted" })).status).toBe(400);
    await missing();
    expect((await patch({ expectedVersion: 1, operations: [] })).status).toBe(200);
    const stale = await guardRejectedWrite(h.db, ["business_apps"]);
    expect((await patch({ expectedVersion: 1, status: "deleted" })).status).toBe(409);
    await stale();
    const race = await Promise.all([1, 2].map(() => patch({ expectedVersion: 2, status: "suspended" })));
    expect(race.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await patch({ expectedVersion: 3, status: "active" })).data.apps[0]).toMatchObject({
      version: 4, operations: [], status: "active",
    });
    expect((await patch({ expectedVersion: 4, status: "deleted" })).status).toBe(200);
    expect((await patch({ expectedVersion: 5, status: "active" })).status).toBe(404);
    expect((await api<Response>(h, admin.jar, "GET", path)).data.apps).toHaveLength(1);
    const events = await h.db.kysely.selectFrom("outbox_events").select(["actor_user_id", "payload_json"])
      .where("event_type", "=", "business_app.changed").where("target_id", "=", id).execute();
    expect(events).toHaveLength(5);
    for (const event of events) {
      expect(event.actor_user_id).toBe(admin.userId);
      expect(event.payload_json).not.toContain(input.origin);
    }
    expect(await h.db.kysely.selectFrom("business_apps").selectAll().where("id", "=", id).executeTakeFirst())
      .toMatchObject({ display_name: "CRM", status: "deleted", version: 5, project_ids_json: "[]" });
  });

  it("PATCH, archive/restore, logical delete, and optimistic concurrency enforce permissions & existence hiding", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const member = await signUpUser(h, "member@example.com", "Member");
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");

    const wsRes = await api<CreateWorkspaceResponse>(
      h,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Lifecycle WS", slug: "lifecycle-ws" },
    );
    expect(wsRes.status).toBe(201);
    const wsId = wsRes.data.workspace.id;

    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const outsider = await signUpUser(h, "outside-lifecycle@example.com", "Outsider");
    const projectsPath = `/api/v1/workspaces/${wsId}/projects`;
    expect((await api(h, outsider.jar, "GET", projectsPath)).status).toBe(403);
    expect((await api(h, outsider.jar, "GET",
      `/api/v1/workspaces/${wsId}/tasks/search?q=Alpha`)).status).toBe(403);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.search.denied" && e.actorUserId === outsider.userId))
      .toEqual([expect.objectContaining({ targetId: wsId, outcome: "denied", reasonCode: "FORBIDDEN" })]);
    const verifyProjectCreate = await guardRejectedWrite(h.db, projectTargets, {
      workspace_id: wsId, event_type: "project.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: wsId, reason_code: "FORBIDDEN",
    });
    expect((await api(h, viewer.jar, "POST", projectsPath, { name: "Denied" })).status).toBe(403);
    await verifyProjectCreate();
    const created = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Alpha Project", description: "Initial", color: "blue", icon: "rocket" },
    );
    expect(created.status).toBe(201);
    const prj = created.data.project;
    expect(prj.color).toBe("blue");
    expect(prj.icon).toBe("rocket");
    expect(prj.projectStatus).toBeNull();
    expect(prj.version).toBe(1);

    const projectGuard = () => guardRejectedWrite(h.db, projectTargets);
    const verifyMissing = await projectGuard();
    // Non-admin member cannot PATCH or archive workspace project (403)
    const missing = await api<ApiErrorResponse>(
      h, admin.jar, "PATCH", `/api/v1/projects/${prj.id}`, { name: "Missing version" },
    );
    expect(missing.status).toBe(400);
    await verifyMissing();
    const verifyProjectUpdate = await guardRejectedWrite(h.db, projectTargets, {
      workspace_id: wsId, event_type: "project.update.denied", channel: "web",
      actor_user_id: member.userId, target_id: prj.id, reason_code: "FORBIDDEN",
    });
    const memberPatch = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      { expectedVersion: 1, name: "Hijack" },
    );
    expect(memberPatch.status).toBe(403);
    await verifyProjectUpdate();

    // Closed DTO / invalid inputs return 400
    const badColor = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      { expectedVersion: 1, color: "#ff0000" },
    );
    expect(badColor.status).toBe(400);
    const unknownKey = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      { expectedVersion: 1, name: "Okay", unknownField: 1 },
    );
    expect(unknownKey.status).toBe(400);

    // Valid PATCH with expectedVersion succeeds and increments version
    const patched = await api<ProjectResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      {
        name: "Alpha Launch",
        description: "Updated plan",
        color: "emerald",
        icon: "flag",
        projectStatus: "on_track",
        visibility: "private",
        expectedVersion: 1,
      },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.project.version).toBe(2);
    expect(patched.data.project.color).toBe("emerald");
    expect(patched.data.project.projectStatus).toBe("on_track");
    expect(patched.data.project.visibility).toBe("private");

    const verifyStale = await projectGuard();
    // Stale expectedVersion returns 409 VERSION_CONFLICT
    const stalePatch = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      { name: "Stale", expectedVersion: 1 },
    );
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.data.error.code).toBe("VERSION_CONFLICT");
    await verifyStale();

    // Private non-member gets 404 (no existence leak!) on PATCH / archive / delete
    const memberPrivatePatch = await api<ApiErrorResponse>(
      h,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}`,
      { expectedVersion: 2, name: "Private Leak Test" },
    );
    expect(memberPrivatePatch.status).toBe(404);
    expect((await api(h, member.jar, "GET", projectsPath + "/" + prj.id)).status).toBe(404);

    // Create a task before archiving
    const taskRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks`,
      { title: "Survives archive and logical delete" },
    );
    expect(taskRes.status).toBe(201);

    // Archive project -> hidden from default list, visible with includeArchived=true, blocks new tasks
    const archived = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/archive`,
      { expectedVersion: 2 },
    );
    expect(archived.status).toBe(200);
    expect(archived.data.project.archivedAt).not.toBeNull();

    const defaultList = await api<ProjectListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects`,
    );
    expect(defaultList.data.projects.map((p) => p.id)).not.toContain(prj.id);

    const archivedList = await api<ProjectListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects?includeArchived=true`,
    );
    expect(archivedList.data.projects.map((p) => p.id)).toContain(prj.id);

    const taskWhileArchived = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks`,
      { title: "Should fail" },
    );
    expect(taskWhileArchived.status).toBe(404);

    const verifyRestore = await projectGuard();
    const restorePath = `/api/v1/projects/${prj.id}/restore`;
    expect((await api(h, admin.jar, "POST", restorePath, {})).status).toBe(400);
    await verifyRestore();
    expect((await api(h, admin.jar, "POST", restorePath, { expectedVersion: 2 })).status).toBe(409);
    await verifyRestore();
    // Restore from archive -> active again
    const restored = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/restore`,
      { expectedVersion: 3 },
    );
    expect(restored.status).toBe(200);
    expect(restored.data.project.archivedAt).toBeNull();
    expect(restored.data.project.version).toBe(4);

    // Logical delete -> hidden from default & includeArchived, visible only to admins with includeDeleted=true
    const verifyDelete = await projectGuard();
    for (const [query, status] of [["", 400], ["?expectedVersion=3", 409]] as const) {
      const rejected = await api(h, admin.jar, "DELETE", `/api/v1/projects/${prj.id}${query}`);
      expect(rejected.status).toBe(status);
      await verifyDelete();
    }
    const deleted = await api<DeleteProjectResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${prj.id}?expectedVersion=4`,
    );
    expect(deleted.status).toBe(200);
    expect(deleted.data.deletedProjectId).toBe(prj.id);
    const lifecycleEvents = await h.db.uow.run(repos => repos.outbox.listAll());
    for (const [eventType, actorUserId, targetId] of [
      ["project.list.denied", outsider.userId, wsId],
      ["project.create.denied", viewer.userId, wsId],
      ["project.read.denied", member.userId, prj.id],
      ["project.update.denied", member.userId, prj.id],
      ["project.created", admin.userId, prj.id],
      ["project.updated", admin.userId, prj.id],
      ["project.archived", admin.userId, prj.id],
      ["project.restored", admin.userId, prj.id],
      ["project.deleted", admin.userId, prj.id],
    ] as const) {
      const denied = eventType.endsWith(".denied");
      expect(lifecycleEvents.some(e => e.eventType === eventType && e.actorUserId === actorUserId &&
        e.targetId === targetId && e.outcome === (denied ? "denied" : "succeeded") &&
        e.reasonCode === (denied ? "FORBIDDEN" : null)), eventType).toBe(true);
    }

    // Make member a project member wouldn't expose deleted project; check viewer also sees nothing
    const viewerDeletedList = await api<ProjectListResponse>(
      h,
      viewer.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects?includeDeleted=true`,
    );
    expect(viewerDeletedList.data.projects.map((p) => p.id)).not.toContain(prj.id);

    const adminDeletedList = await api<ProjectListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects?includeDeleted=true`,
    );
    expect(adminDeletedList.data.projects.map((p) => p.id)).toContain(prj.id);

    // Restore logically deleted project -> tasks preserved!
    const restoredDeleted = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/restore`,
      { expectedVersion: 5 },
    );
    expect(restoredDeleted.status).toBe(200);
    expect(restoredDeleted.data.project.deletedAt).toBeNull();

    const tasksAfterRestore = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${prj.id}/tasks`,
    );
    expect(tasksAfterRestore.data.tasks.map((t) => t.id)).toContain(taskRes.data.task.id);

    // MCP update_project tool works for allowed metadata fields and rejects visibility
    const edit = { projectId: prj.id, color: "violet" };
    const verifyMetadata = await projectGuard();
    const omitted = await callMcpTool(h, admin.userId, "admin@example.com", "update_project", edit, 20);
    expect(omitted.isError).toBe(true);
    expect(JSON.stringify(omitted.payload)).toContain("expectedVersion");
    await verifyMetadata();
    const old = await callMcpTool(h, admin.userId, "admin@example.com", "update_project",
      { ...edit, expectedVersion: restoredDeleted.data.project.version - 1 }, 21);
    expect(old.isError).toBe(true);
    expect(old.payload.error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    await verifyMetadata();
    const mcpOk = await callMcpTool(
      h,
      admin.userId,
      "admin@example.com",
      "update_project",
      {
        projectId: prj.id,
        color: "violet",
        projectStatus: "at_risk",
        expectedVersion: restoredDeleted.data.project.version,
      },
      2,
    );
    expect(mcpOk.isError).toBe(false);
    expect((mcpOk.payload.project as { color: string }).color).toBe("violet");
    expect((mcpOk.payload.project as { projectStatus: string }).projectStatus).toBe(
      "at_risk",
    );

    const mcpRejectedVisibility = await callMcpTool(
      h,
      admin.userId,
      "admin@example.com",
      "update_project",
      {
        projectId: prj.id,
        expectedVersion: (mcpOk.payload.project as { version: number }).version,
        visibility: "workspace",
      },
      3,
    );
    expect(mcpRejectedVisibility.isError).toBe(true);

    // Enabled scheduled job whose nextRunAt was nulled out by worker ticks while archived
    // resumes cleanly when the project is restored.
    const schedCreate = await api<ScheduledJobResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/schedules`,
      {
        name: "restore-resume-job",
        kind: "cron_rule",
        cronExpr: "*/5 * * * *",
        config: { eventLabel: "restore-resume" },
      },
    );
    expect(schedCreate.status).toBe(201);
    const jobId = schedCreate.data.job.id;

    const version = (mcpOk.payload.project as { version: number }).version;
    const verifyArchive = await projectGuard();
    for (const [body, status] of [[{}, 400], [{ expectedVersion: version - 1 }, 409]] as const) {
      expect((await api(h, admin.jar, "POST", `/api/v1/projects/${prj.id}/archive`, body)).status).toBe(status);
      await verifyArchive();
    }
    const latestBeforeArchive = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/projects/${prj.id}/archive`, { expectedVersion: version })
    );
    expect(latestBeforeArchive.status).toBe(200);

    const work = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
    });
    h.clock.advanceMs(6 * 60_000);
    const tickWhileArchived = await work.runDueScheduledJobOnce({
      workerId: "wrk-34",
    });
    expect(tickWhileArchived).toEqual({
      claimed: true,
      jobId,
      status: "skipped",
      emittedCount: 0,
    });
    const storedAfterSkip = await h.db.uow.run((repos) => repos.schedules.findById(jobId));
    expect(storedAfterSkip?.nextRunAt).toBeNull();

    const restoredScheduleProj = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/restore`,
      { expectedVersion: latestBeforeArchive.data.project.version },
    );
    expect(restoredScheduleProj.status).toBe(200);

    const jobsAfterRestore = await api<ScheduledJobListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${prj.id}/schedules`,
    );
    expect(jobsAfterRestore.status).toBe(200);
    const resumedJob = jobsAfterRestore.data.jobs.find((j) => j.id === jobId);
    expect(resumedJob?.nextRunAt).toBeTruthy();

    h.clock.advanceMs(6 * 60_000);
    const tickAfterRestore = await work.runDueScheduledJobOnce({
      workerId: "wrk-34",
    });
    expect(tickAfterRestore.claimed).toBe(true);
    expect(tickAfterRestore.jobId).toBe(jobId);
    expect(tickAfterRestore.status).toBe("succeeded");
  });

  it("clones sections, view tabs (with remapped status/section filters), and topological tasks cleanly", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");
    const wsRes = await api<CreateWorkspaceResponse>(
      h,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Clone WS", slug: "clone-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const srcRes = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Template Source", color: "amber", projectStatus: "on_track" },
    );
    const src = srcRes.data.project;
    const todoStatus = src.statuses[0]!;

    const secRes = await api<ProjectSectionResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${src.id}/sections`,
      { name: "Phase 1" },
    );
    expect(secRes.status).toBe(201);
    const secId = secRes.data.section.id as SectionId;

    const tabRes = await api<ProjectViewTabResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${src.id}/views`,
      {
        name: "Phase 1 View",
        viewKind: "list",
        filters: { section: [secId], status: [todoStatus.id] },
        layout: { groupBy: "section", sortBy: "manual" },
      },
    );
    expect(tabRes.status).toBe(201);

    const parentTask = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${src.id}/tasks`,
      {
        title: "Parent",
        sectionId: secId,
        statusId: todoStatus.id,
        assigneeId: admin.userId,
        progress: 75,
      },
    );
    expect(parentTask.status).toBe(201);
    const childTask = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${src.id}/tasks`,
      {
        title: "Child",
        parentTaskId: parentTask.data.task.id,
        progress: 40,
      },
    );
    expect(childTask.status).toBe(201);

    // Viewer cannot clone (403)
    const verifyProjectClone = await guardRejectedWrite(h.db, projectTargets, {
      workspace_id: wsId, event_type: "project.clone.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: src.id, reason_code: "FORBIDDEN",
    });
    const viewerClone = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/projects/${src.id}/clone`,
      {},
    );
    expect(viewerClone.status).toBe(403);
    await verifyProjectClone();
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "project.clone.denied" && e.targetId === src.id))
      .toEqual([expect.objectContaining({ actorUserId: viewer.userId, outcome: "denied" })]);

    const clonedRes = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${src.id}/clone`,
      { includeSections: true, includeTasks: true, includeViewTabs: true },
    );
    expect(clonedRes.status).toBe(201);
    const cloned = clonedRes.data.project;
    expect(cloned.id).not.toBe(src.id);
    expect(cloned.name).toBe("Template Source (Copy)");
    expect(cloned.color).toBe("amber");
    expect(cloned.projectStatus).toBeNull();

    const clonedSections = await api<{ sections: Array<{ id: SectionId; name: string }> }>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${cloned.id}/sections`,
    );
    expect(clonedSections.data.sections).toHaveLength(1);
    const clonedSecId = clonedSections.data.sections[0]!.id;
    expect(clonedSecId).not.toBe(secId);

    const clonedTabs = await api<{
      tabs: Array<{ filters: { section?: string[]; status?: string[] } }>;
    }>(h, admin.jar, "GET", `/api/v1/projects/${cloned.id}/views`);
    const copiedTab = clonedTabs.data.tabs.find((t) => t.filters.section?.length);
    expect(copiedTab?.filters.section).toEqual([clonedSecId]);
    expect(copiedTab?.filters.status).not.toContain(todoStatus.id);

    const clonedTasks = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${cloned.id}/tasks`,
    );
    expect(clonedTasks.data.tasks).toHaveLength(2);
    const clonedParent = clonedTasks.data.tasks.find((t) => t.title === "Parent")!;
    const clonedChild = clonedTasks.data.tasks.find((t) => t.title === "Child")!;
    expect(clonedParent.sectionId).toBe(clonedSecId);
    expect(clonedParent.assigneeId).toBeNull();
    expect(clonedParent.progress).toBe(0);
    expect(clonedChild.parentTaskId).toBe(clonedParent.id);
    expect(clonedChild.progress).toBe(0);
  });

  it("persists relative sidebar moves per viewer and workspace without changing project data", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h, "owner@example.com", "Owner", true);
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");
    const workspace = async (slug: string) => (await api<CreateWorkspaceResponse>(
      h, owner.jar, "POST", "/api/v1/workspaces", { name: slug, slug },
    )).data.workspace.id;
    const ws = await workspace("sidebar");
    const other = await workspace("other");
    const base = `/api/v1/workspaces/${ws}`;
    await api(h, owner.jar, "POST", base + "/members", { userId: viewer.userId, role: "viewer" });
    const create = async (name: string, workspaceId = ws) => {
      h.clock.advanceMs(10);
      return (await api<ProjectResponse>(
        h, owner.jar, "POST", `/api/v1/workspaces/${workspaceId}/projects`, { name },
      )).data.project.id;
    };
    const a = await create("Alpha");
    const b = await create("Beta");
    const c = await create("Charlie");
    const d = await create("Delta");
    const foreign = await create("Foreign", other);
    const read = async (jar = viewer.jar) =>
      (await api<ProjectListResponse>(h, jar, "GET", base + "/projects")).data;
    const move = (projectId: ProjectId, targetId: ProjectId, extra: Record<string, unknown> = {}) =>
      api<SidebarProjectOrderResponse>(h, viewer.jar, "POST", base + "/me/sidebar-project-order", {
        projectId, targetId, placement: "before", expectedOrder: [a, b, c, d], ...extra,
      });

    const initial = await read();
    expect(initial.projects.map(p => p.id)).toEqual([a, b, c, d]);
    expect(initial.sidebarProjectIds).toBeUndefined();
    const verifyInitialOrder = await guardRejectedWrite(h.db, ["user_sidebar_project_order", "user_favorites", "projects"]);
    expect((await move(b, a, { expectedOrder: undefined })).status).toBe(400);
    await verifyInitialOrder();
    expect((await move(a, a)).status).toBe(400);
    await verifyInitialOrder();
    expect((await move(b, a, { userId: owner.userId })).status).toBe(400);
    await verifyInitialOrder();
    expect((await move(b, a, { scope: "tasks" })).status).toBe(400);
    await verifyInitialOrder();
    expect((await move(b, a, { placement: "sideways" })).status).toBe(400);
    await verifyInitialOrder();
    expect((await move(b, foreign)).status).toBe(404);
    expect((await api(h, viewer.jar, "POST", `/api/v1/workspaces/${other}/me/sidebar-project-order`, {
      projectId: a, targetId: foreign, placement: "after",
    })).status).toBe(403);

    // Exactly one tab wins. Reapply the other intent after reading the new order.
    const results = await Promise.all([move(b, a), move(c, d, { placement: "after" })]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const expectedOrder = (await read()).sidebarProjectIds;
    expect((await (results[0]!.status === 409
      ? move(b, a, { expectedOrder })
      : move(c, d, { placement: "after", expectedOrder }))).status).toBe(200);
    expect(await read()).toEqual({ ...initial, sidebarProjectIds: [b, a, d, c] });
    const verifySavedOrder = await guardRejectedWrite(h.db, ["user_sidebar_project_order", "user_favorites", "projects"]);
    expect((await move(a, b)).status).toBe(409);
    await verifySavedOrder();
    expect((await read(owner.jar)).sidebarProjectIds).toBeUndefined();

    const task = (await api<TaskResponse>(
      h, owner.jar, "POST", `/api/v1/projects/${a}/tasks`, { title: "Pinned" },
    )).data.task;
    const favorites = base + "/me/favorites";
    for (const id of [a, task.id, b]) {
      h.clock.advanceMs(10);
      expect((await api(h, viewer.jar, "PUT", favorites, {
        targetType: id === task.id ? "task" : "project", targetId: id,
      })).status).toBe(200);
    }
    expect((await move(c, b, { scope: "favorites" })).status).toBe(404);
    expect((await move(b, a, { scope: "favorites", expectedOrder: [a, b] })).data.projectIds).toEqual([b, a]);
    const saved = await api<UserFavoriteListResponse>(h, viewer.jar, "GET", favorites);
    expect(saved.data.favorites.map(f => f.targetId)).toEqual([b, task.id, a]);
    // Pre-v45, simultaneous favorite inserts could all receive the same position.
    await h.db.uow.run(repos => repos.userFavorites.setPositions(
      ws, viewer.userId, new Map<ProjectId | TaskPublicId, number>([[a, 0], [task.id, 0], [b, 0]]),
    ));
    expect((await move(b, a, { scope: "favorites", expectedOrder: [a, b] })).status).toBe(200);
    const repaired = await api<UserFavoriteListResponse>(h, viewer.jar, "GET", favorites);
    expect(repaired.data.favorites.map(f => [f.targetId, f.position])).toEqual([
      [b, 0], [task.id, 1], [a, 2],
    ]);
    expect((await read()).sidebarProjectIds).toEqual([b, a, d, c]);

    const extra = await create("Extra");
    expect((await read()).sidebarProjectIds).toEqual([b, a, d, c, extra]);
    await api(h, owner.jar, "PATCH", `/api/v1/projects/${a}`, { expectedVersion: 1, visibility: "private" });
    await api(h, owner.jar, "POST", `/api/v1/projects/${d}/archive`, { expectedVersion: 1 });
    expect((await read()).sidebarProjectIds).toEqual([b, c, extra]);
    const verifyDeniedSidebarProjectOrderPost = await guardRejectedWrite(h.db, ["user_sidebar_project_order"], null);
    expect((await move(a, c)).status).toBe(404);
    await verifyDeniedSidebarProjectOrderPost();
    expect((await move(b, d)).status).toBe(404);
    expect((await move(b, a, { scope: "favorites", expectedOrder: [a, b] })).status).toBe(404);
    expect((await move(extra, b, { expectedOrder: [b, c, extra] })).data.projectIds).toEqual([extra, b, c]);
    await api(h, owner.jar, "POST", `/api/v1/projects/${d}/restore`, { expectedVersion: 2 });
    expect((await read()).sidebarProjectIds).toEqual([extra, d, b, c]);

    await h.db.uow.run(async repos => {
      await repos.memberships.deleteByWorkspaceAndUser(ws, viewer.userId);
      expect(await repos.projects.listSidebarOrder(ws, viewer.userId)).toEqual([]);
    });
  });

  it("enforces user isolation, live re-authorization, and recents cap on Favorites & Recents", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const member = await signUpUser(h, "member@example.com", "Member");
    const wsRes = await api<CreateWorkspaceResponse>(
      h,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Nav WS", slug: "nav-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });

    const pubProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Public Proj",
        color: "cyan",
      })
    ).data.project;
    const privProj = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Secret Proj",
        visibility: "private",
      })
    ).data.project;

    const privTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${privProj.id}/tasks`, {
        title: "Secret Task",
      })
    ).data.task;

    // Non-member cannot favorite or record recent on private project (404, no existence leak)
    const verifyDeniedFavoritesPut = await guardRejectedWrite(h.db, ["user_favorites"], null);
    expect(
      (
        await api<ApiErrorResponse>(
          h,
          member.jar,
          "PUT",
          `/api/v1/workspaces/${wsId}/me/favorites`,
          { targetType: "project", targetId: privProj.id },
        )
      ).status,
    ).toBe(404);
    await verifyDeniedFavoritesPut();
    const verifyDeniedRecentsPost = await guardRejectedWrite(h.db, ["user_recent_items"], null);
    expect(
      (
        await api<ApiErrorResponse>(
          h,
          member.jar,
          "POST",
          `/api/v1/workspaces/${wsId}/me/recents`,
          { targetType: "task", targetId: privTask.id },
        )
      ).status,
    ).toBe(404);
    await verifyDeniedRecentsPost();

    // Member favorites & records recent on open workspace project -> isolated from admin
    const addFavorite = () => api<UserFavoriteResponse>(h, member.jar, "PUT",
      `/api/v1/workspaces/${wsId}/me/favorites`, { targetType: "project", targetId: pubProj.id });
    const favorites = await Promise.all([addFavorite(), addFavorite()]);
    for (const result of favorites) {
      expect(result.status).toBe(200);
      expect(result.data.favorite.title).toBe("Public Proj");
    }
    expect(favorites[0].data.favorite).toEqual(favorites[1].data.favorite);

    const visit = () => api<UserRecentResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/me/recents`,
      { targetType: "project", targetId: pubProj.id },
    );
    const visits = await Promise.all([visit(), visit()]);
    expect(visits.map(r => r.status)).toEqual([200, 200]);
    const history = await api<UserRecentListResponse>(
      h, member.jar, "GET", `/api/v1/workspaces/${wsId}/me/recents`,
    );
    expect(history.data.recents.filter(r => r.targetId === pubProj.id)).toHaveLength(1);

    // Admin does not see member's favorites/recents
    const adminFavs = await api<UserFavoriteListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/favorites`,
    );
    expect(adminFavs.data.favorites).toHaveLength(0);

    const adminHistory = await api<UserRecentListResponse>(
      h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/me/recents`,
    );
    expect(adminHistory.status).toBe(200);
    expect(adminHistory.data.recents).toEqual([]);

    // Switching pubProj to private immediately revokes it from member's live favorites & recents
    // AND emits a payload-free workspace invalidation (`projectId: null`) to workspace subscribers
    // without leaking subsequent private project edits.
    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
    });
    const memberActor = {
      userId: member.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const subOpen = await realtime.openSubscription(memberActor, wsId);
    expect(subOpen.ok).toBe(true);
    if (!subOpen.ok) throw new Error("Failed to open realtime subscription");

    await api(h, admin.jar, "PATCH", `/api/v1/projects/${pubProj.id}`, {
      expectedVersion: 1,
      visibility: "private",
    });
    const revokePoll = await realtime.pollSubscription(
      memberActor,
      wsId,
      subOpen.parsedCursor,
    );
    expect(revokePoll.status).toBe("ok");
    if (revokePoll.status !== "ok") throw new Error("Expected ok poll result");
    expect(
      revokePoll.items.some(
        (item) => item.eventType === "project.updated" && item.projectId === null,
      ),
    ).toBe(true);

    // Subsequent edits to now-private project must NOT be emitted to non-member subscriber
    await api(h, admin.jar, "PATCH", `/api/v1/projects/${pubProj.id}`, {
      expectedVersion: 2,
      name: "Secret Rename",
    });
    const afterRenamePoll = await realtime.pollSubscription(
      memberActor,
      wsId,
      revokePoll.nextCursor,
    );
    expect(afterRenamePoll.status).toBe("ok");
    if (afterRenamePoll.status !== "ok") throw new Error("Expected ok poll result");
    expect(afterRenamePoll.items).toHaveLength(0);

    const memberFavsAfterPrivate = await api<UserFavoriteListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/favorites`,
    );
    expect(memberFavsAfterPrivate.data.favorites).toHaveLength(0);

    const memberRecentsAfterPrivate = await api<UserRecentListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/recents`,
    );
    expect(memberRecentsAfterPrivate.data.recents).toHaveLength(0);

    // Restore visibility & verify DELETE favorite
    await api(h, admin.jar, "PATCH", `/api/v1/projects/${pubProj.id}`, {
      expectedVersion: 3,
      visibility: "workspace",
    });
    const removeFavorite = () => api<DeleteUserFavoriteResponse>(h, member.jar, "DELETE",
      `/api/v1/workspaces/${wsId}/me/favorites/project/${pubProj.id}`);
    const removals = await Promise.all([removeFavorite(), removeFavorite()]);
    expect(removals.map(r => r.status)).toEqual([200, 200]);
    expect(removals.map(r => r.data.removed).sort()).toEqual([false, true]);

    // Prune recents at MAX_USER_RECENT_ITEMS_PER_WORKSPACE (50) using tasks
    const taskIds: TaskPublicId[] = [];
    for (let i = 0; i < 52; i += 1) {
      const createdTask = (
        await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${pubProj.id}/tasks`, {
          title: `Recent Task ${i}`,
        })
      ).data.task;
      taskIds.push(createdTask.id);
      h.clock.advanceMs(1000);
      const r = await api<UserRecentResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/me/recents`,
        { targetType: "task", targetId: createdTask.id },
      );
      expect(r.status).toBe(200);
    }
    const recents50 = await api<UserRecentListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/recents?limit=50`,
    );
    expect(recents50.data.recents).toHaveLength(50);
    expect(recents50.data.recents[0]!.targetId).toBe(taskIds[51]);
    expect(recents50.data.recents.map((r) => r.targetId)).not.toContain(taskIds[0]);
  });

  it("upgrades through v88 without changing tasks or GitHub links and restores links and preferences", async () => {
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();

    async function seedPreV36(db: KyselyBackedDatabaseClient) {
      const nowIso = "2026-12-07T02:00:00.000Z";
      const wksId = idGen.next("wks");
      const usrId = idGen.next("usr");
      const prjId = idGen.next("prj");
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "v35-user@example.com",
          displayName: "V35 User",
          createdAt: nowIso,
        });
        await repos.workspaces.create({
          id: wksId,
          slug: "v35-ws",
          name: "V35 WS",
          createdAt: nowIso,
        });
        await repos.memberships.create({
          id: idGen.next("mbr"),
          workspaceId: wksId,
          userId: usrId,
          role: "admin",
          createdAt: nowIso,
        });
      });
      // Insert pre-v36 project row directly without v36 columns
      await db.kysely
        .insertInto("projects")
        .values({
          id: prjId,
          workspace_id: wksId,
          kind: "general",
          visibility: "workspace",
          name: "Legacy V35 Project",
          description: "",
          archived_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      return { wksId, usrId, prjId };
    }

    async function verifyAfterV36(
      db: KyselyBackedDatabaseClient,
      seeded: Awaited<ReturnType<typeof seedPreV36>>,
    ) {
      const nowIso = "2026-12-07T02:10:00.000Z";
      await db.uow.run(async (repos) => {
        const legacy = await repos.projects.findById(seeded.prjId);
        expect(legacy?.version).toBe(1);
        expect(legacy?.color).toBeNull();
        expect(legacy?.deletedAt).toBeNull();

        const updated = await repos.projects.update(seeded.prjId, {
          color: "rose",
          projectStatus: "complete",
          updatedAt: nowIso,
        });
        expect(updated?.color).toBe("rose");
        expect(updated?.projectStatus).toBe("complete");
        expect(updated?.version).toBe(2);

        await repos.userFavorites.upsert({
          userId: seeded.usrId,
          workspaceId: seeded.wksId,
          targetType: "project",
          targetId: seeded.prjId,
          position: 0,
          createdAt: nowIso,
        });
        await repos.userRecentItems.upsert({
          userId: seeded.usrId,
          workspaceId: seeded.wksId,
          targetType: "project",
          targetId: seeded.prjId,
          lastOpenedAt: nowIso,
        });
      });
    }

    async function upgradeAndOrder(db: KyselyBackedDatabaseClient) {
      await db.migrate({ targetVersion: 35 });
      const seeded = await seedPreV36(db);
      expect(await db.migrate({ targetVersion: 44 })).toEqual({
        appliedVersions: [36, 37, 38, 39, 40, 41, 42, 43, 44], currentVersion: 44,
      });
      await verifyAfterV36(db, seeded);
      expect(await db.migrate({ targetVersion: 45 })).toEqual({ appliedVersions: [45], currentVersion: 45 });
      const taskId = idGen.next("tsk");
      const itemId = idGen.next("ibx");
      const now = "2026-12-13T00:00:00.000Z";
      await db.kysely.insertInto("tasks").values({
        id: taskId, workspace_id: seeded.wksId, project_id: seeded.prjId,
        title: "Legacy task", description: "", position: 1, created_at: now, updated_at: now,
      }).execute();
      await db.uow.run(async repos => {
        expect(await repos.projects.listSidebarOrder(seeded.wksId, seeded.usrId)).toEqual([]);
        await repos.projects.saveSidebarOrder(seeded.wksId, seeded.usrId, [seeded.prjId]);
      });
      await db.kysely.executeQuery({
        sql: `INSERT INTO inbox_items (id, workspace_id, recipient_user_id, kind, actor_user_id, project_id, task_id, comment_id, approval_id, title, body_preview, created_at) VALUES (${process.env.PROOD_TEST_DB === "sqlite" ? "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?" : "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12"})`,
        parameters: [itemId, seeded.wksId, seeded.usrId, "mention", null, seeded.prjId, taskId, null, null, "Legacy mention", "", now],
        query: { kind: "InsertQueryNode" } as never,
        queryId: { queryId: "v45-seed-inbox" },
      });
      expect(await db.migrate({ targetVersion: 77 })).toEqual({ appliedVersions: [46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77], currentVersion: 77 });
      await db.kysely.insertInto("task_github_links").values({
        id: "legacy-issue", workspace_id: seeded.wksId, project_id: seeded.prjId, task_id: taskId,
        kind: "issue", repository_full_name: "example/training", number: 12, title: "Existing issue",
        state: "open", url: "https://github.com/example/training/issues/12", branch_name: null,
        last_event_at: now, created_at: now, updated_at: now,
      }).execute();
      const legacy = await db.kysely.selectFrom("tasks").selectAll().where("id", "=", taskId).executeTakeFirstOrThrow();
      const github = await db.kysely.selectFrom("task_github_links").selectAll().executeTakeFirstOrThrow();
      expect(await db.migrate()).toEqual({ appliedVersions: [78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      expect(await db.kysely.selectFrom("tasks").selectAll().where("id", "=", taskId).executeTakeFirstOrThrow()).toEqual(legacy);
      expect(await db.kysely.selectFrom("task_github_links").selectAll().execute()).toEqual([github]);
      expect(await db.kysely.selectFrom("task_source_links").selectAll().execute()).toEqual([]);
      expect(await db.migrate()).toEqual({ appliedVersions: [], currentVersion: 90 });
      await db.uow.run(async repos => {
        expect(await repos.inboxItems.findById(itemId)).toMatchObject({ readAt: null, archivedAt: null });
        await repos.inboxItems.updateState({
          id: itemId, workspaceId: seeded.wksId, recipientUserId: seeded.usrId,
          change: { archivedAt: now },
        });
      });
      const priority = {
        workspace_id: seeded.wksId, user_id: seeded.usrId, task_id: taskId, priority: "high",
      } as const;
      await db.kysely.insertInto("user_task_priorities").values(priority).execute();
      const destination = idGen.next("prj");
      await db.uow.run(async (repos) => {
        await repos.projects.create({
          id: destination, workspaceId: seeded.wksId, kind: "general", visibility: "workspace",
          name: "Release", description: "", createdAt: now,
        });
        await repos.tasks.addPlacement({
          taskId, projectId: destination, sourceProjectId: seeded.prjId, sectionId: null, createdAt: now,
        });
      });
      return { ...seeded, itemId, priority, archivedAt: now, destination, github, legacy };
    }

    async function verifyRestoredPreferences(
      db: KyselyBackedDatabaseClient, seeded: Awaited<ReturnType<typeof upgradeAndOrder>>,
    ) {
      expect(await db.kysely.selectFrom("task_github_links").selectAll().execute()).toEqual([seeded.github]);
      expect(await db.kysely.selectFrom("tasks").selectAll().where("id", "=", seeded.legacy.id)
        .executeTakeFirstOrThrow()).toEqual(seeded.legacy);
      await db.uow.run(async repos => {
        expect(await repos.projects.listSidebarOrder(seeded.wksId, seeded.usrId)).toEqual([seeded.prjId]);
        expect(await repos.inboxItems.findById(seeded.itemId)).toMatchObject({
          readAt: null, archivedAt: seeded.archivedAt,
        });
        expect(await repos.tasks.listPlacements(seeded.destination)).toMatchObject([{
          taskId: seeded.priority.task_id, sourceProjectId: seeded.prjId, title: "Legacy task",
        }]);
      });
      expect(await db.kysely.selectFrom("user_task_priorities").selectAll().execute()).toEqual([seeded.priority]);
    }

    if (targetDriver() === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-34-mig-bak-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "bak.enc");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      const seeded = await upgradeAndOrder(srcDb);

      const bak = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(bak.schemaVersion).toBe(90);
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await verifyRestoredPreferences(dstDb, seeded);
        await dstDb.uow.run(async (repos) => {
          const restored = await repos.projects.findById(seeded.prjId);
          expect(restored?.color).toBe("rose");
          expect(restored?.projectStatus).toBe("complete");
          const favs = await repos.userFavorites.listByUserAndWorkspace(
            seeded.usrId,
            seeded.wksId,
          );
          expect(favs).toHaveLength(1);
          const recs = await repos.userRecentItems.listByUserAndWorkspace(
            seeded.usrId,
            seeded.wksId,
            10,
          );
          expect(recs).toHaveLength(1);
        });
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_34_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_34_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({ connectionString: databaseUrl, schema: srcSchema });
      const seeded = await upgradeAndOrder(srcDb);

      const pgDir = mkdtempSync(join(tmpdir(), "prood-34-pg-bak-"));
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

      const dstDb = createPostgresDatabase({ connectionString: databaseUrl, schema: dstSchema });
      await dstDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      try {
        await verifyRestoredPreferences(dstDb, seeded);
        await dstDb.uow.run(async (repos) => {
          const restored = await repos.projects.findById(seeded.prjId);
          expect(restored?.color).toBe("rose");
          expect(restored?.projectStatus).toBe("complete");
          const favs = await repos.userFavorites.listByUserAndWorkspace(
            seeded.usrId,
            seeded.wksId,
          );
          expect(favs).toHaveLength(1);
          const recs = await repos.userRecentItems.listByUserAndWorkspace(
            seeded.usrId,
            seeded.wksId,
            10,
          );
          expect(recs).toHaveLength(1);
        });
      } finally {
        await dstDb.close();
      }
    }
  });
});
