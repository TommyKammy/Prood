import { noteTargets, taskTargets, guardRejectedWrite } from "./rejected-write.js";
import { fixtureWrite } from "../fixture-submission.js";
import { taskReorderPreconditions } from "@prood/domain";
import { grantTestClient } from "../grant-mcp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  deliverNext,
  type AuthorizationEvaluatorPort,
  type Delivery,
  type LlmGatewayPort,
  type McpTokenVerifier,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type AccessKitStatusResponse,
  type AiGenerationResponse,
  type AiProposalListResponse,
  type ApiErrorResponse,
  type ApplyTaskTemplateResponse,
  type BulkTaskEditResponse,
  type CreateWorkspaceInvitationResponse,
  type CreateWorkspaceResponse,
  type HomeSummaryResponse,
  type ListNoteRevisionsResponse,
  type ListNotesResponse,
  type MeResponse,
  type MyTasksResponse,
  type NoteResponse,
  type NoteRevisionResponse,
  type ProjectDashboardSummaryResponse,
  type ProjectListResponse,
  type ProjectResponse,
  type ProjectSectionResponse,
  type ProjectTemplateResponse,
  type ProjectViewTabListResponse,
  type ProjectViewTabResponse,
  type ScheduledJobResponse,
  type SearchNotesResponse,
  type StartCsvExportResponse,
  type TaskListResponse,
  type TaskResponse,
  type TaskSearchResponse,
  type TaskTemplateResponse,
  type WorkspaceSearchResponse,
} from "@prood/contracts";
import type { ProjectId, UserId, WorkspaceId } from "@prood/domain";
import {
  authorize,
  buildProodAccessQueryPlan,
  checkMapping,
  checkRls,
  compileProodResourcePolicy,
  createProodAccessKitEvaluator,
  executeAccessKitIdPlanQuery,
  executeRawSql,
  readCurrentSettingInDb,
  sqliteWhereOf,
  whereOf,
  withAuthzContext,
  type Rule,
} from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const AUTH_SECRET = "prood-stage5b-37-accesskit-secret-32";

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response) {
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

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface Harness {
  driver: "sqlite" | "postgres";
  schemaName: string | null;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  authzEvaluator: AuthorizationEvaluatorPort;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createHarness(options?: {
  auditLog?: import("@prood/application").AuditLogReaderPort;
  mode?: "off" | "shadow" | "dual";
  extraDeniesForWorkspace?: (workspaceId: string) => readonly Rule[];
  llmGateway?: LlmGatewayPort;
}): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-07T08:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-5b-37-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5b_37_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const authzEvaluator = createProodAccessKitEvaluator({
    mode: options?.mode ?? "shadow",
    extraDeniesForWorkspace: options?.extraDeniesForWorkspace,
    clock: clock.now,
  });

  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    baseURL: "http://prood.test",
    secret: AUTH_SECRET,
    trustedOrigins: ["http://prood.test"],
  });

  const realtimeHub = createRealtimeHub();
  const storageDir = mkdtempSync(join(tmpdir(), "prood-5b-37-storage-"));
  const attachmentStorage = createLocalFsAttachmentStorage({
    rootDir: storageDir,
  });
  const tokenVerifier: McpTokenVerifier = {
    async verifyBearerToken(headers) {
      const authHeader = headers.get("authorization");
      if (!authHeader?.startsWith("Bearer subject:")) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Invalid token",
        };
      }
      const subject = authHeader.slice("Bearer subject:".length).trim();
      return {
        ok: true,
        token: {
          subject,
          clientId: "mcp-accesskit-test",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE],
          audience: "http://prood.test/mcp",
          expiresAt: Math.floor(clock.now().getTime() / 1000) + 3600,
          issuer: "http://prood.test",
          email: "mcp@example.com",
          emailVerified: true,
          name: "MCP Actor",
        },
      };
    },
    getProtectedResourceMetadata: () => ({}),
    getAuthorizationServerMetadata: async () => ({}),
  };

  await grantTestClient(db.uow, "mcp-accesskit-test");
  const mcpHandler = createProodMcpServer({
    resource: "http://prood.test/mcp",
    trustedOrigins: ["http://prood.test"],
    uow: db.uow,
    idGenerator,
    clock,
    tokenVerifier,
    realtimeHub,
    authzEvaluator,
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    mcpAuth: auth,
    mcpHandler,
    authzEvaluator,
    attachmentStorage,
    ...(options?.auditLog ? { auditLog: options.auditLog } : {}),
    ...(options?.llmGateway ? { llmGateway: options.llmGateway } : {}),
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    routeRateLimit: false,
  });

  const harness: Harness = {
    driver,
    schemaName,
    db,
    app,
    authzEvaluator,
    idGenerator,
    clock,
    async close() {
      await db.close();
      rmSync(storageDir, { recursive: true, force: true });
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      if (schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, schemaName);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function httpJson<T>(
  app: ReturnType<typeof createApp>,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const headers = new Headers({ Origin: "http://prood.test" });
  if (jar) {
    const cookie = jar.toHeader();
    if (cookie) headers.set("Cookie", cookie);
  }
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const res = await app.fetch(
    new Request(`http://prood.test${path}`, fixtureWrite(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })),
  );
  if (jar) jar.updateFrom(res);
  const text = await res.text();
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : null) as T,
  };
}

async function signUp(
  h: Harness,
  email: string,
  displayName: string,
  makeInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await httpJson<{ user?: unknown }>(
    h.app,
    jar,
    "POST",
    "/api/auth/sign-up/email",
    {
      email,
      name: displayName,
      password: "StrongPassword123!",
    },
  );
  expect(res.status).toBe(200);
  const me = await httpJson<MeResponse>(h.app, jar, "GET", "/api/v1/me");
  expect(me.status).toBe(200);
  const userId = me.data.user.id;
  if (makeInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", userId)
      .execute();
  }
  return { jar, userId };
}

async function inviteAndAccept(
  h: Harness,
  adminJar: CookieJar,
  workspaceId: WorkspaceId,
  email: string,
  role: "member" | "viewer",
): Promise<{ jar: CookieJar; userId: UserId }> {
  const inv = await httpJson<CreateWorkspaceInvitationResponse>(
    h.app,
    adminJar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/invitations`,
    { email, role },
  );
  expect(inv.status).toBe(201);
  const jar = new CookieJar();
  const acc = await httpJson<{ user: { id: UserId } }>(
    h.app,
    jar,
    "POST",
    "/api/v1/invitations/accept",
    {
      token: inv.data.token,
      displayName: email.split("@")[0]!,
      password: "StrongPassword123!",
    },
  );
  expect(acc.status).toBe(201);
  const signInRes = await httpJson<{ user?: unknown }>(
    h.app,
    jar,
    "POST",
    "/api/auth/sign-in/email",
    { email, password: "StrongPassword123!" },
  );
  expect(signInRes.status).toBe(200);
  return { jar, userId: acc.data.user.id };
}

async function callMcpTool(
  app: ReturnType<typeof createApp>,
  subject: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ sessionId: string; status: number; isError?: boolean; payloadText?: string }> {
  const initRes = await app.fetch(
    new Request("http://prood.test/mcp", {
      method: "POST",
      headers: {
        Origin: "http://prood.test",
        Authorization: `Bearer subject:${subject}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "ak-test", version: "1.0.0" },
        },
      }),
    }),
  );
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id")!;
  expect(sessionId).toBeTruthy();

  const callRes = await app.fetch(
    new Request("http://prood.test/mcp", {
      method: "POST",
      headers: {
        Origin: "http://prood.test",
        Authorization: `Bearer subject:${subject}`,
        "mcp-session-id": sessionId,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  const raw = await callRes.text();
  const dataLine = raw
    .split("\n")
    .find((line) => line.startsWith("data:"))
    ?.slice(5)
    .trim();
  const parsed = JSON.parse(dataLine ?? raw) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
  };
  return {
    sessionId,
    status: callRes.status,
    isError: parsed.result?.isError,
    payloadText: parsed.result?.content?.[0]?.text,
  };
}

describe("Stage 5B PR 37 Contracts: AccessKit I3-02 Shadow -> Dual & Kysely QueryPlan", () => {
  it.each(["off", "shadow", "dual"] as const)(
    "L0 keeps the signed-in member inside their workspace over HTTP, MCP and SSE (%s)",
    async mode => {
      const h = await createHarness({ mode });
      const admin = await signUp(h, "owner@example.com", "Owner", true);
      async function workspace(slug: string) {
        const ws = await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST",
          "/api/v1/workspaces", { name: slug, slug });
        expect(ws.status).toBe(201);
        const id = ws.data.workspace.id;
        const project = await httpJson<ProjectResponse>(h.app, admin.jar, "POST",
          `/api/v1/workspaces/${id}/projects`, { name: slug, visibility: "workspace", kind: "general" });
        expect(project.status).toBe(201);
        return { id, projectId: project.data.project.id, tasks: `/api/v1/projects/${project.data.project.id}/tasks` };
      }
      const home = await workspace("home-ws");
      const other = await workspace("other-ws");
      const member = await inviteAndAccept(h, admin.jar, home.id, "member@example.com", "member");
      const own = await httpJson<TaskResponse>(h.app, member.jar, "POST", home.tasks, { title: "Home item" });
      const foreign = await httpJson<TaskResponse>(h.app, admin.jar, "POST", other.tasks, { title: "Other item" });
      expect(own.status).toBe(201);
      expect(foreign.status).toBe(201);
      expect((await httpJson(h.app, null, "GET", home.tasks)).status).toBe(401);
      expect((await httpJson(h.app, member.jar, "GET", other.tasks)).status).toBe(404);
      expect((await httpJson(h.app, member.jar, "POST", other.tasks, { title: "Not allowed" })).status).toBe(403);
      for (const path of [
        `/api/v1/workspaces/${other.id}/search?q=Other`,
        `/api/v1/workspaces/${other.id}/inbox`,
        `/api/v1/projects/${other.projectId}/dashboard`,
      ]) {
        const result = await httpJson(h.app, member.jar, "GET", path);
        expect(result.status, path).toBe(path.endsWith("/inbox") ? 403 : 404);
        expect(JSON.stringify(result.data)).not.toContain(foreign.data.task.title);
      }
      const claimed = await httpJson(h.app, member.jar, "POST", home.tasks,
        { title: "Not allowed", actorUserId: admin.userId, role: "admin" });
      expect(claimed.status).toBe(400);

      const { auth_subject } = await h.db.kysely.selectFrom("auth_identities").select("auth_subject")
        .where("user_id", "=", member.userId).executeTakeFirstOrThrow();
      const list = (projectRef: string) => callMcpTool(h.app, auth_subject, "list_tasks", { projectRef });
      const allowed = await list(home.projectId);
      expect(allowed.payloadText).toContain(own.data.task.id);
      const denied = await list(other.projectId);
      expect(denied.isError).toBe(true);
      expect(denied.payloadText).not.toContain(foreign.data.task.title);
      const create = await callMcpTool(h.app, auth_subject, "create_task",
        { projectRef: other.projectId, title: "Not allowed", idempotencyKey: "l0-scope-create" });
      expect(create.isError).toBe(true);

      const realtime = createRealtimeUseCases({
        uow: h.db.uow, idGenerator: h.idGenerator, clock: h.clock, authzEvaluator: h.authzEvaluator,
      });
      const actor = { userId: member.userId, actorType: "user", channel: "web" } as const;
      expect((await realtime.openSubscription(actor, home.id, { projectId: home.projectId })).ok).toBe(true);
      expect((await realtime.openSubscription(actor, other.id, { projectId: other.projectId })).ok).toBe(false);
      expect((await realtime.openSubscription(actor, home.id, { projectId: other.projectId })).ok).toBe(false);
      for (const [scope, original] of [[home, own], [other, foreign]] as const) {
        const after = await httpJson<TaskListResponse>(h.app, admin.jar, "GET", scope.tasks);
        expect(after.data.tasks.map(task => task.id)).toEqual([original.data.task.id]);
      }
    },
  );

  it("achieves 100% Shadow parity (0 mismatches, 0 errors) across HTTP, MCP, List, Search, Dashboard, and SSE", async () => {
    const h = await createHarness({ mode: "shadow" });
    const admin = await signUp(h, "admin@example.com", "Admin", true);
    const outsider = await signUp(h, "outsider@example.com", "Outsider");

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "AK Parity WS", slug: "ak-parity-ws" },
    );
    expect(wsRes.status).toBe(201);
    const wsId = wsRes.data.workspace.id;

    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "member@example.com",
      "member",
    );
    const viewer = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "viewer@example.com",
      "viewer",
    );

    const wsPrjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Workspace Project", visibility: "workspace", kind: "general" },
    );
    const privPrjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Private Project", visibility: "private", kind: "general" },
    );
    expect(wsPrjRes.status).toBe(201);
    expect(privPrjRes.status).toBe(201);
    const wsPrjId = wsPrjRes.data.project.id;
    const privPrjId = privPrjRes.data.project.id;

    const t1Res = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${wsPrjId}/tasks`,
      { title: "Workspace Visible Task" },
    );
    expect(t1Res.status).toBe(201);
    const tPrivRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${privPrjId}/tasks`,
      { title: "Private Admin Task" },
    );
    expect(tPrivRes.status).toBe(201);

    // Web reads/writes + denials across roles
    expect(
      (await httpJson<ProjectListResponse>(h.app, viewer.jar, "GET", `/api/v1/workspaces/${wsId}/projects`)).data.projects.map((p) => p.id),
    ).toEqual([wsPrjId]);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, viewer.jar, "POST", `/api/v1/projects/${wsPrjId}/tasks`, { title: "Blocked" })).status,
    ).toBe(403);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, member.jar, "GET", `/api/v1/projects/${privPrjId}/tasks`)).status,
    ).toBe(404);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, outsider.jar, "GET", `/api/v1/projects/${wsPrjId}/tasks`)).status,
    ).toBe(404);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, member.jar, "POST", `/api/v1/projects/${wsPrjId}/tasks/bulk`, { action: "complete", taskIds: [t1Res.data.task.id], expectedVersions: { [t1Res.data.task.id]: t1Res.data.task.version } })).status,
    ).toBe(200);

    // Grant member access to private project as viewer, then check read allowed / write denied
    const addMemRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${privPrjId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemRes.status).toBe(201);
    expect(
      (await httpJson<TaskListResponse>(h.app, member.jar, "GET", `/api/v1/projects/${privPrjId}/tasks`)).status,
    ).toBe(200);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, member.jar, "POST", `/api/v1/projects/${privPrjId}/tasks`, { title: "Viewer Blocked" })).status,
    ).toBe(403);

    // Search + Dashboard + SSE polling
    const searchRes = await httpJson<WorkspaceSearchResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/search?q=Task`,
    );
    expect(searchRes.status).toBe(200);

    const dashRes = await httpJson<ProjectDashboardSummaryResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/projects/${wsPrjId}/dashboard`,
    );
    expect(dashRes.status).toBe(200);

    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const sub = await realtime.openSubscription(
      { userId: member.userId, actorType: "user", channel: "web" },
      wsId,
      { projectId: wsPrjId },
    );
    expect(sub.ok).toBe(true);
    if (sub.ok) {
      const polled = await realtime.pollSubscription(
        { userId: member.userId, actorType: "user", channel: "web" },
        wsId,
        sub.parsedCursor,
        { projectId: wsPrjId },
      );
      expect(polled.status).toBe("ok");
    }

    // MCP calls
    const memberIdentity = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", member.userId)
      .executeTakeFirstOrThrow();
    const mcpList = await callMcpTool(
      h.app,
      memberIdentity.auth_subject,
      "list_tasks",
      { projectRef: wsPrjId },
    );
    expect(mcpList.status).toBe(200);
    expect(mcpList.isError).toBeFalsy();

    const mcpDeniedPrivWrite = await callMcpTool(
      h.app,
      memberIdentity.auth_subject,
      "create_task",
      {
        projectRef: privPrjId,
        title: "MCP Viewer Denied",
        idempotencyKey: "ak-mcp-denied-1",
      },
    );
    expect(mcpDeniedPrivWrite.isError).toBe(true);

    const status = h.authzEvaluator.getStatus();
    expect(status.mode).toBe("shadow");
    expect(status.stats.evaluated).toBeGreaterThan(10);
    expect(status.stats.mismatches).toBe(0);
    expect(status.stats.errors).toBe(0);
    expect(status.stats.byEntryPoint.web?.evaluated).toBeGreaterThan(0);
    expect(status.stats.byEntryPoint.mcp?.evaluated).toBeGreaterThan(0);
    expect(status.stats.byEntryPoint.list?.evaluated).toBeGreaterThan(0);
    expect(status.stats.byEntryPoint.search?.evaluated).toBeGreaterThan(0);
    expect(status.stats.byEntryPoint.aggregate?.evaluated).toBeGreaterThan(0);
    expect(status.stats.byEntryPoint.sse?.evaluated).toBeGreaterThan(0);
  });

  it("denies legacy-allowed writes fail-closed in Dual mode, records ACCESSKIT_DUAL_DENY outbox, and rolls back cleanly to off", async () => {
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => [
        {
          id: "deny_task_write_policy_freeze",
          principalKinds: ["human", "service"],
          roles: [],
          action: "write",
          subjectType: "task",
          conditions: [],
        },
      ],
    });
    const admin = await signUp(h, "admin-dual@example.com", "Admin Dual", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Dual WS", slug: "dual-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Dual Prj", visibility: "workspace", kind: "general" },
    );
    const prjId = prjRes.data.project.id;

    // Even admin write is denied by Dual Enforcement due to extra mandatory deny
    const deniedRes = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Blocked By Dual" },
    );
    expect(deniedRes.status).toBe(403);

    const outboxDenied = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "outcome", "reason_code", "payload_json"])
      .where("workspace_id", "=", wsId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(outboxDenied.length).toBeGreaterThanOrEqual(1);
    expect(outboxDenied[0]?.outcome).toBe("denied");
    expect(outboxDenied[0]?.payload_json).toContain("MANDATORY_DENY");

    // Instant rollback to off
    h.authzEvaluator.setMode?.("off");
    const allowedAfterRollback = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Allowed After Off Rollback" },
    );
    expect(allowedAfterRollback.status).toBe(201);
  });

  it("enforces AccessKit Dual denies across searchWorkspaceInTx, copyTask, reorderTask, and deleteProject", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "admin-dual-ext@example.com", "Admin Dual Ext", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Dual Ext WS", slug: "dual-ext-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Dual Ext Prj", visibility: "workspace", kind: "general" },
    );
    const prjId = prjRes.data.project.id;

    const t1 = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Seed Alpha" },
    );
    expect(t1.status).toBe(201);
    const t2 = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Seed Beta" },
    );
    expect(t2.status).toBe(201);
    const task1Id = t1.data.task.id;
    const task2Id = t2.data.task.id;

    // Activate Dual mandatory denies for task search, task write, and project delete
    activeDenies = [
      {
        id: "deny_task_search_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "search",
        subjectType: "task",
        conditions: [],
      },
      {
        id: "deny_task_write_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "task",
        conditions: [],
      },
      {
        id: "deny_project_delete_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "project",
        conditions: [],
      },
      {
        id: "deny_project_admin_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "admin",
        subjectType: "project",
        conditions: [],
      },
      {
        id: "deny_task_aggregate_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "aggregate",
        subjectType: "task",
        conditions: [],
      },
    ];

    const verifyRegistration = await guardRejectedWrite(h.db, ["business_apps", "business_app_credentials"], {
      workspace_id: wsId, event_type: "business_app.manage.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const registration = await httpJson<ApiErrorResponse>(h.app, admin.jar, "POST",
      `/api/v1/workspaces/${wsId}/business-apps`, {
        displayName: "CRM", origin: "https://crm.example", ownerId: admin.userId,
        projectIds: [prjId], operations: ["task.create"],
      });
    expect(registration.status).toBe(400);
    await verifyRegistration();
    expect(await h.db.uow.run(repos => repos.businessApps.list(wsId))).toEqual([]);
    expect((await h.db.uow.run(repos => repos.outbox.listAll()))
      .filter(e => e.eventType === "business_app.manage.denied")).toEqual([
      expect.objectContaining({ actorUserId: admin.userId, targetId: prjId,
        outcome: "denied", reasonCode: "ACCESSKIT_DUAL_DENY" }),
    ]);

    const searchUnscoped = await httpJson<TaskSearchResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/tasks/search?q=Seed`,
    );
    expect(searchUnscoped.status).toBe(200);
    expect(searchUnscoped.data.items).toHaveLength(0);

    const searchScoped = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/tasks/search?q=Seed&projectId=${prjId}`,
    );
    expect(searchScoped.status).toBe(404);

    // Unified workspace search (HTTP + MCP) also enforces subjectType: "task", action: "search"
    const unifiedSearchHttp = await httpJson<WorkspaceSearchResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/search?q=Seed&types=task`,
    );
    expect(unifiedSearchHttp.status).toBe(200);
    expect(unifiedSearchHttp.data.items).toHaveLength(0);

    const adminIdentity = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();
    const unifiedSearchMcp = await callMcpTool(
      h.app,
      adminIdentity.auth_subject,
      "search_workspace",
      { workspaceId: wsId, query: "Seed", types: ["task"] },
    );
    expect(unifiedSearchMcp.status).toBe(200);
    expect(unifiedSearchMcp.isError).toBeFalsy();
    const mcpParsed = JSON.parse(unifiedSearchMcp.payloadText!) as WorkspaceSearchResponse;
    expect(mcpParsed.items).toHaveLength(0);

    const verifyCopy = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task.copy.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const copyDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task1Id}/copy`,
      { title: "Blocked Copy" },
    );
    expect(copyDenied.status).toBe(403);
    await verifyCopy();

    const verifyDeniedReorderPost = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: wsId, event_type: "task.update.denied", channel: "web",
      actor_user_id: admin.userId, target_id: task1Id, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const reorderDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task1Id}/reorder`,
      { ...taskReorderPreconditions(t1.data.task, null, t2.data.task), afterTaskId: task2Id },
    );
    expect(reorderDenied.status).toBe(403);
    await verifyDeniedReorderPost();

    const verifyStart = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task.start.denied", channel: "web",
      actor_user_id: admin.userId, target_id: task1Id, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const startDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task1Id}/start`,
      {},
    );
    expect(startDenied.status).toBe(403);
    await verifyStart();

    const verifyDeleteProject = await guardRejectedWrite(h.db, ["projects", ...taskTargets], {
      workspace_id: wsId, event_type: "project.delete.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const deleteProjectDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${prjId}`,
    );
    expect(deleteProjectDenied.status).toBe(403);
    await verifyDeleteProject();

    const verifyArchive = await guardRejectedWrite(h.db, ["projects", ...taskTargets], {
      workspace_id: wsId, event_type: "project.archive.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const archiveDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/archive`,
      {},
    );
    expect(archiveDenied.status).toBe(403);
    await verifyArchive();

    // Clear denies momentarily to archive project & schedule a recurring task, then re-lock
    const savedDenies = [...activeDenies];
    activeDenies = [];
    const archivedOk = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/archive`,
      { expectedVersion: 1 },
    );
    expect(archivedOk.status).toBe(200);
    activeDenies = savedDenies;

    const verifyRestore = await guardRejectedWrite(h.db, ["projects", ...taskTargets], {
      workspace_id: wsId, event_type: "project.restore.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const restoreDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/restore`,
      {},
    );
    expect(restoreDenied.status).toBe(403);
    await verifyRestore();

    activeDenies = [];
    const restoredOk = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/restore`,
      { expectedVersion: archivedOk.data.project.version },
    );
    expect(restoredOk.status).toBe(200);

    const schedCreate = await httpJson<ScheduledJobResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/schedules`,
      {
        name: "ak-worker-deny-job",
        kind: "recurring_task",
        cronExpr: "* * * * *",
        config: { kind: "recurring_task", title: "Should Never Spawn" },
      },
    );
    expect(schedCreate.status).toBe(201);
    activeDenies = savedDenies;

    const dashboardDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prjId}/dashboard`,
    );
    expect(dashboardDenied.status).toBe(404);

    h.clock.advanceMs(120_000);
    const worker = createProodWorker({
      uow: h.db.uow,
      clock: h.clock,
      idGenerator: h.idGenerator,
      authzEvaluator: h.authzEvaluator,
    });
    const scheduledCount = await worker.runSchedulesOnce();
    expect(scheduledCount).toBe(1);
    expect(h.authzEvaluator.getStatus().stats.byEntryPoint.worker?.evaluated).toBeGreaterThan(0);

    const tasksAfterWorker = await httpJson<TaskListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks`,
    );
    expect(
      tasksAfterWorker.data.tasks.some((t) => t.title === "Should Never Spawn"),
    ).toBe(false);

    const outboxDenied = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "action", "outcome", "reason_code", "target_id", "payload_json"])
      .where("workspace_id", "=", wsId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();

    expect(
      outboxDenied.some(
        (ev) =>
          ev.event_type === "task.copy.denied" &&
          ev.target_id === prjId &&
          ev.payload_json.includes(task1Id),
      ),
    ).toBe(true);
    expect(
      outboxDenied.some(
        (ev) =>
          ev.event_type === "task.update.denied" &&
          ev.action === "task.reorder" &&
          ev.target_id === task1Id,
      ),
    ).toBe(true);
    expect(
      outboxDenied.some(
        (ev) =>
          ev.event_type === "task.start.denied" &&
          ev.action === "task.start" &&
          ev.target_id === task1Id,
      ),
    ).toBe(true);
    expect(
      outboxDenied.some(
        (ev) => ev.event_type === "project.archive.denied" && ev.target_id === prjId,
      ),
    ).toBe(true);
    expect(
      outboxDenied.some(
        (ev) => ev.event_type === "project.restore.denied" && ev.target_id === prjId,
      ),
    ).toBe(true);
    expect(
      outboxDenied.some(
        (ev) => ev.event_type === "schedule.job.denied" && ev.target_id === schedCreate.data.job.id,
      ),
    ).toBe(true);
    const projectDeleteAudit = outboxDenied.find(
      (ev) => ev.event_type === "project.delete.denied" && ev.target_id === prjId,
    );
    expect(projectDeleteAudit).toBeDefined();
    expect(projectDeleteAudit?.outcome).toBe("denied");
    expect(projectDeleteAudit?.payload_json).toContain("MANDATORY_DENY");

    // Baseline Dual preserves restoring soft-deleted projects for admins while keeping deleted projects unreadable
    activeDenies = [];
    const softDelPrjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Restore Deleted Target", visibility: "workspace", kind: "general" },
    );
    expect(softDelPrjRes.status).toBe(201);
    const softDelId = softDelPrjRes.data.project.id;

    const delOk = await httpJson<{ deletedProjectId: string }>(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${softDelId}?expectedVersion=1`,
    );
    expect(delOk.status).toBe(200);

    const readDeleted = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects/${softDelId}`,
    );
    expect(readDeleted.status).toBe(404);

    const restoreDeletedOk = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${softDelId}/restore`,
      { expectedVersion: 2 },
    );
    expect(restoreDeletedOk.status).toBe(200);
    expect(restoreDeletedOk.data.project.deletedAt).toBeNull();

    // CSV export Dual enforcement: deny task:export blocks start, pre-tokenized generate, and pre-generated download
    const startedExport = await httpJson<StartCsvExportResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/csv-exports`,
      { format: "csv" },
    );
    expect(startedExport.status).toBe(201);
    const exportId = startedExport.data.exportJob.id;
    const downloadToken = startedExport.data.downloadToken;

    const denyTaskExport: Rule[] = [
      {
        id: "deny_task_export_freeze",
        principalKinds: ["human", "service"],
        roles: [],
        action: "export",
        subjectType: "task",
        conditions: [],
      },
    ];
    activeDenies = denyTaskExport;

    const verifyDeniedCsvExportsPost = await guardRejectedWrite(h.db, ["csv_export_jobs"], {
      workspace_id: wsId, event_type: "csv_export.denied", channel: "web",
      actor_user_id: admin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const exportStartDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/csv-exports`,
      { format: "csv" },
    );
    expect(exportStartDenied.status).toBe(404);
    await verifyDeniedCsvExportsPost();

    const exportGenerateDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/csv-exports/${exportId}/generate`,
      { downloadToken },
    );
    expect(exportGenerateDenied.status).toBe(403);

    activeDenies = [];
    const exportGenerateOk = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/csv-exports/${exportId}/generate`,
      { downloadToken },
    );
    expect(exportGenerateOk.status).toBe(200);

    activeDenies = denyTaskExport;
    const verifyDeniedDownloadPost = await guardRejectedWrite(h.db, ["csv_export_jobs"], {
      workspace_id: wsId, event_type: "csv_export.denied", channel: "web",
      actor_user_id: admin.userId, target_id: exportId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const exportDownloadDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/csv-exports/${exportId}/download`,
      { downloadToken },
    );
    expect(exportDownloadDenied.status).toBe(403);
    await verifyDeniedDownloadPost();

    const csvOutboxDenied = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["action", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "csv_export.denied")
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(csvOutboxDenied.some((ev) => ev.action === "csv_export.start")).toBe(true);
    expect(
      csvOutboxDenied.some(
        (ev) => ev.action === "csv_export.generate" && ev.target_id === exportId,
      ),
    ).toBe(true);
    expect(
      csvOutboxDenied.some(
        (ev) => ev.action === "csv_export.deliver" && ev.target_id === exportId,
      ),
    ).toBe(true);

    // Clone project Dual enforcement: deny project:read and deny task:read (with includeTasks: true)
    activeDenies = [
      {
        id: "deny_project_read_clone",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "project",
        conditions: [],
      },
    ];
    const cloneProjDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/clone`,
      { name: "Blocked Clone Proj" },
    );
    expect(cloneProjDenied.status).toBe(404);

    activeDenies = [
      {
        id: "deny_task_read_clone",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const cloneTasksDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/clone`,
      { name: "Blocked Clone With Tasks", includeTasks: true },
    );
    expect(cloneTasksDenied.status).toBe(404);

    const projectListAfterDeniedClone = await httpJson<ProjectListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects`,
    );
    expect(
      projectListAfterDeniedClone.data.projects.some(
        (p) => p.name === "Blocked Clone With Tasks",
      ),
    ).toBe(false);

    const cloneDeniedOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "project.clone.denied")
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(cloneDeniedOutbox.length).toBeGreaterThanOrEqual(2);

    // Automation executeAutomation + HTTP decideAutomation(undo) Dual enforcement
    activeDenies = [];
    const autoWork = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const pubRes = await autoWork.manageAutomation(
      { userId: admin.userId, actorType: "user", channel: "web" },
      prjId,
      "rule_ak_undo",
      {
        op: "publish",
        revision: 0,
        delegate: admin.userId,
        definition: {
          when: "manual",
          apply: true,
          reversible: true,
          action: { field: "assigneeId", value: admin.userId },
        },
      },
    );
    expect(pubRes.ok).toBe(true);
    const manRes = await autoWork.manualAutomation(
      { userId: admin.userId, actorType: "user", channel: "web" },
      prjId,
      "rule_ak_undo",
      task1Id,
    );
    expect(manRes.ok).toBe(true);
    let delivery: Delivery | null = null;
    await deliverNext(
      { uow: h.db.uow, clock: h.clock, idGenerator: h.idGenerator },
      wsId,
      async (d) => {
        delivery = d;
        return "run_ak_undo_1";
      },
    );
    expect(delivery).not.toBeNull();
    const execOk = await autoWork.executeAutomation(
      wsId,
      delivery!.event,
      delivery!.rule,
      "run_ak_undo_1",
      prjId,
      delivery!.revision,
    );
    expect(execOk.status).toBe("applied");

    // Revoke task:write via AccessKit Dual mode: HTTP undo MUST return 403 and preserve assigneeId
    activeDenies = [
      {
        id: "deny_task_write_auto",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "task",
        conditions: [],
      },
    ];
    const verifyUndoDenied = await guardRejectedWrite(h.db, [
      ...taskTargets, "automation_rules", "published_rule_revisions", "automation_checks", "automation_receipts",
    ], {
      workspace_id: wsId, actor_user_id: admin.userId, channel: "web",
      target_id: prjId, reason_code: "FORBIDDEN", event_type: "automation.decide.denied",
    }, "automation.decide");
    const undoDenied = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/automation/rule_ak_undo`,
      { op: "undo", run: "run_ak_undo_1" },
    );
    expect(undoDenied.status).toBe(403);
    await verifyUndoDenied();

    // Enqueue a second manual trigger cleanly, then verify executeAutomation is denied when task:write denied
    activeDenies = [];
    const manRes2 = await autoWork.manualAutomation(
      { userId: admin.userId, actorType: "user", channel: "web" },
      prjId,
      "rule_ak_undo",
      task2Id,
    );
    expect(manRes2.ok).toBe(true);
    let delivery2: Delivery | null = null;
    await deliverNext(
      { uow: h.db.uow, clock: h.clock, idGenerator: h.idGenerator },
      wsId,
      async (d) => {
        delivery2 = d;
        return "run_ak_undo_2";
      },
    );
    expect(delivery2).not.toBeNull();
    activeDenies = [
      {
        id: "deny_task_write_auto_exec",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "task",
        conditions: [],
      },
    ];
    const execDenied = await autoWork.executeAutomation(
      wsId,
      delivery2!.event,
      delivery2!.rule,
      "run_ak_undo_2",
      prjId,
      delivery2!.revision,
    );
    expect(execDenied.status).toBe("denied");
  });

  it("enforces task:read on Home & My Tasks and reauthorizes task-template application replays (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "home-tpl-admin@example.com", "Home Tpl Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Home Tpl WS", slug: "home-tpl-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "home-tpl-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Home Allowed WS", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Home Denied Priv", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Member has ws_member on Project A and prj_viewer on Private Project B
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    const todayIso = h.clock.now().toISOString().slice(0, 10);
    const allowedTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "My Allowed Task", assigneeId: member.userId, dueOn: todayIso },
    );
    const deniedTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "My Denied Task", assigneeId: member.userId, dueOn: todayIso },
    );
    expect(allowedTaskRes.status).toBe(201);
    expect(deniedTaskRes.status).toBe(201);
    const allowedTaskId = allowedTaskRes.data.task.id;
    const deniedTaskId = deniedTaskRes.data.task.id;

    // Create task template in Project A and apply idempotently as member, then move root task to Project B
    const tplRes = await httpJson<TaskTemplateResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/task-templates`,
      {
        projectId: prjAId,
        name: "AK Replay Template",
        payload: { title: "Templated Root Task" },
      },
    );
    expect(tplRes.status).toBe(201);
    const tplId = tplRes.data.template.id;
    const tplKey = "ak-tpl-replay-001";
    const appliedRes = await httpJson<ApplyTaskTemplateResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/task-templates/${tplId}/apply`,
      { idempotencyKey: tplKey },
    );
    expect(appliedRes.status).toBe(201);
    const tplRootId = appliedRes.data.task.id;

    const movedTplRoot = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${tplRootId}/move`,
      { projectId: prjBId, expectedVersion: appliedRes.data.task.version },
    );
    expect(movedTplRoot.status).toBe(200);

    // Enable mandatory deny on task:read for prj_viewer (Project B remains project:read allowed in legacy!)
    activeDenies = [
      {
        id: "deny_prj_viewer_task_read_home_tpl",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];

    // My Tasks & Home must omit deniedTaskId in Project B and keep allowedTaskId in Project A
    const myTasks = await httpJson<MyTasksResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/my-tasks`,
    );
    expect(myTasks.status).toBe(200);
    expect(myTasks.data.tasks.some((t) => t.id === allowedTaskId)).toBe(true);
    expect(myTasks.data.tasks.some((t) => t.id === deniedTaskId)).toBe(false);

    const homeRes = await httpJson<HomeSummaryResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/home`,
    );
    expect(homeRes.status).toBe(200);
    const homeTaskIds = new Set([
      ...homeRes.data.myTasksDueSoon.map((t) => t.id),
      ...homeRes.data.myOverdueTasks.map((t) => t.id),
    ]);
    expect(homeTaskIds.has(allowedTaskId)).toBe(true);
    expect(homeTaskIds.has(deniedTaskId)).toBe(false);

    // Replaying task template application on Project A must reauthorize moved root task in Project B and deny 404
    const tplReplayDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/task-templates/${tplId}/apply`,
      { idempotencyKey: tplKey },
    );
    expect(tplReplayDenied.status).toBe(404);

    const tplDeniedAudit = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "target_id", "reason_code", "project_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", tplRootId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      tplDeniedAudit.some(
        (ev) => ev.event_type === "task.read.denied" && ev.project_id === prjBId,
      ),
    ).toBe(true);
  });

  it("omits task:read-denied page references in note/revision hydration and blocks denied SSE project subscriptions (Codex P1)", async () => {
    let activeDenies: Rule[] = [
      {
        id: "deny_prj_viewer_task_read_note_ref",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "note-ref-admin@example.com", "Note Ref Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Note Ref WS", slug: "note-ref-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "note-ref-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Allowed Note Ref Project", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Denied Note Ref Project", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Grant member viewer role on Project B (prj_viewer -> task:read denied) while ws_member on Project A
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    const allowedTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Allowed Hydration Task" },
    );
    const deniedTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "Secret Hydration Task" },
    );
    expect(allowedTask.status).toBe(201);
    expect(deniedTask.status).toBe(201);
    const allowedTaskId = allowedTask.data.task.id;
    const deniedTaskId = deniedTask.data.task.id;

    const docJson = JSON.stringify({
      version: 1,
      id: "doc_hydration_ref",
      title: "Task Page Ref Note",
      blocks: [
        {
          id: "blk_1",
          type: "paragraph",
          text: [
            {
              text: "Allowed link",
              marks: { page: { id: allowedTaskId, title: "Stale Allowed" } },
            },
            { text: " and " },
            {
              text: "Secret link",
              marks: { page: { id: deniedTaskId, title: "Secret Hydration Task" } },
            },
          ],
          props: {},
          children: [],
        },
      ],
    });

    const createdNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      {
        projectId: prjAId,
        title: "Task Page Ref Note",
        docJson,
      },
    );
    expect(createdNote.status).toBe(201);
    const noteId = createdNote.data.note.id;

    const patchedNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "PATCH",
      `/api/v1/notes/${noteId}`,
      {
        expectedVersion: createdNote.data.note.version,
        title: "Task Page Ref Note v2",
        docJson,
      },
    );
    expect(patchedNote.status).toBe(200);

    // Member reads note & revision: allowed task resolves, denied task metadata is stripped
    const memberNote = await httpJson<NoteResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/notes/${noteId}`,
    );
    expect(memberNote.status).toBe(200);
    expect(memberNote.data.note.resolvedPages[allowedTaskId]?.title).toBe(
      "Allowed Hydration Task",
    );
    expect(memberNote.data.note.resolvedPages[deniedTaskId]).toBeUndefined();
    expect(memberNote.data.note.docJson).toContain("Allowed Hydration Task");
    expect(memberNote.data.note.docJson).not.toContain("Secret Hydration Task");

    const revisions = await httpJson<ListNoteRevisionsResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/notes/${noteId}/revisions`,
    );
    expect(revisions.status).toBe(200);
    expect(revisions.data.revisions.length).toBeGreaterThanOrEqual(1);
    const revId = revisions.data.revisions[0]!.id;

    const memberRevision = await httpJson<NoteRevisionResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/notes/${noteId}/revisions/${revId}`,
    );
    expect(memberRevision.status).toBe(200);
    expect(memberRevision.data.revision.resolvedPages[allowedTaskId]?.title).toBe(
      "Allowed Hydration Task",
    );
    expect(memberRevision.data.revision.resolvedPages[deniedTaskId]).toBeUndefined();
    expect(memberRevision.data.revision.docJson).toContain("Allowed Hydration Task");
    expect(memberRevision.data.revision.docJson).not.toContain("Secret Hydration Task");

    // Also verify project:read deny blocks SSE project subscription with 404
    activeDenies = [
      {
        id: "deny_prj_viewer_project_read_sse",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "project",
        conditions: [],
      },
    ];
    const sseDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/events?projectId=${prjBId}`,
    );
    expect(sseDenied.status).toBe(404);
  });

  it("refills paginated note search results past denied higher-ranked notes (Codex P2)", async () => {
    const activeDenies: Rule[] = [
      {
        id: "deny_prj_viewer_note_search",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "search",
        subjectType: "note",
        conditions: [],
      },
    ];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "note-refill-admin@example.com", "Note Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Note Refill WS", slug: "note-refill-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "note-refill-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Allowed Note WS Project", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Denied Note Private Project", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Grant member viewer role on Project B (prj_viewer -> note:search denied) while ws_member on Project A
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    // Create 1 older matching note in allowed Project A
    const allowedNote = await httpJson<{ note: { id: string } }>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: prjAId, title: "Alpha Refill Target" },
    );
    expect(allowedNote.status).toBe(201);

    // Advance clock and create 52 newer higher-ranked notes in denied Project B (exceeds first pageSize = 50)
    for (let i = 0; i < 52; i += 1) {
      h.clock.advanceMs(1000);
      const deniedNote = await httpJson<{ note: { id: string } }>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/notes`,
        { projectId: prjBId, title: "Alpha" },
      );
      expect(deniedNote.status).toBe(201);
    }

    const noteSearch = await httpJson<SearchNotesResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/notes/search?q=Alpha&limit=1`,
    );
    expect(noteSearch.status).toBe(200);
    expect(noteSearch.data.notes).toHaveLength(1);
    expect(noteSearch.data.notes[0]?.id).toBe(allowedNote.data.note.id);

    const unifiedNoteSearch = await httpJson<WorkspaceSearchResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/search?q=Alpha&types=note&limit=1`,
    );
    expect(unifiedNoteSearch.status).toBe(200);
    expect(unifiedNoteSearch.data.items).toHaveLength(1);
    expect(unifiedNoteSearch.data.items[0]?.id).toBe(allowedNote.data.note.id);
  });

  it("evaluates read permission on bulk idempotency replay precheck for demoted viewers without Dual deny or Shadow mismatch", async () => {
    const h = await createHarness({ mode: "shadow" });
    const admin = await signUp(h, "bulk-admin@example.com", "Bulk Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Bulk Replay WS", slug: "bulk-replay-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "bulk-member@example.com",
      "member",
    );
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Bulk Replay Prj", visibility: "workspace", kind: "general" },
    );
    const prjId = prjRes.data.project.id;
    const tRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Bulk Target" },
    );
    expect(tRes.status).toBe(201);
    const taskId = tRes.data.task.id;

    const idemKey = "bulk-replay-key-001";
    const firstBulk = await httpJson<BulkTaskEditResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [taskId], expectedVersions: { [taskId]: tRes.data.task.version },
        idempotencyKey: idemKey,
      },
    );
    expect(firstBulk.status).toBe(200);
    expect(firstBulk.data.idempotentReplay).toBe(false);

    // Demote member to viewer; legacy allows reading the cached idempotent response
    await h.db.kysely
      .updateTable("workspace_memberships")
      .set({ role: "viewer" })
      .where("workspace_id", "=", wsId)
      .where("user_id", "=", member.userId)
      .execute();

    const shadowReplay = await httpJson<BulkTaskEditResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [taskId], expectedVersions: { [taskId]: tRes.data.task.version },
        idempotencyKey: idemKey,
      },
    );
    expect(shadowReplay.status).toBe(200);
    expect(shadowReplay.data.idempotentReplay).toBe(true);
    expect(h.authzEvaluator.getStatus().stats.mismatches).toBe(0);
    expect(h.authzEvaluator.getStatus().stats.recentMismatches).toHaveLength(0);

    // Same replay under Dual enforcement succeeds cleanly instead of failing closed
    h.authzEvaluator.setMode?.("dual");
    const dualReplay = await httpJson<BulkTaskEditResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [taskId], expectedVersions: { [taskId]: tRes.data.task.version },
        idempotencyKey: idemKey,
      },
    );
    expect(dualReplay.status).toBe(200);
    expect(dualReplay.data.idempotentReplay).toBe(true);
  });

  it("reauthorizes live moved tasks on createTask idempotency replay (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "replay-move-admin@example.com", "Replay Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Replay Move WS", slug: "replay-move-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "replay-move-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Source WS Project", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Target Private Project", visibility: "private", kind: "general" },
    );
    expect(prjARes.status).toBe(201);
    expect(prjBRes.status).toBe(201);
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Grant member legacy viewer access to Private Project B (effective role = prj_viewer)
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    const idemKey = "replay-moved-task-1";
    const createdA = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Moved Replay Task", idempotencyKey: idemKey },
    );
    expect(createdA.status).toBe(201);
    const taskId = createdA.data.task.id;

    // Move task from Project A to Private Project B (member still has legacy read access to B)
    const moved = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${taskId}/move`,
      { projectId: prjBId, expectedVersion: createdA.data.task.version },
    );
    expect(moved.status).toBe(200);

    // Deny task:read specifically for prj_viewer (Project A remains readable as ws_member)
    activeDenies = [
      {
        id: "deny_prj_viewer_task_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];

    const directGet = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/tasks/${taskId}`,
    );
    expect(directGet.status).toBe(404);

    // Replaying creation against Project A must reauthorize live Task in Project B and deny
    const replayCreate = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Moved Replay Task", idempotencyKey: idemKey },
    );
    expect(replayCreate.status).toBe(404);

    const deniedAudit = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "target_id", "reason_code", "project_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", taskId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      deniedAudit.some(
        (ev) => ev.event_type === "task.read.denied" && ev.project_id === prjBId,
      ),
    ).toBe(true);
  });

  it("enforces task read policies before emitting or forwarding SSE task DTOs (Codex P1)", async () => {
    const activeDenies: Rule[] = [
      {
        id: "deny_prj_viewer_task_read_sse",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "sse-task-admin@example.com", "SSE Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "SSE Task WS", slug: "sse-task-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "sse-task-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "SSE Open WS Project", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "SSE Restricted Private Project", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // project:read is allowed for prj_viewer on Project B, while task:read is denied
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const memberActor = {
      userId: member.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const sub = await realtime.openSubscription(memberActor, wsId);
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    const taskBRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "Secret SSE Task B" },
    );
    expect(taskBRes.status).toBe(201);
    const taskBId = taskBRes.data.task.id;

    const bulkBRes = await httpJson<BulkTaskEditResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks/bulk`,
      { action: "complete", taskIds: [taskBId], expectedVersions: { [taskBId]: taskBRes.data.task.version } },
    );
    expect(bulkBRes.status).toBe(200);

    const taskARes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Allowed SSE Task A" },
    );
    expect(taskARes.status).toBe(201);
    const taskAId = taskARes.data.task.id;

    const polled = await realtime.pollSubscription(
      memberActor,
      wsId,
      sub.parsedCursor,
    );
    expect(polled.status).toBe("ok");
    if (polled.status !== "ok") return;

    const itemA = polled.items.find((ev) => ev.taskId === taskAId);
    expect(itemA).toBeDefined();
    expect(polled.items.some((ev) => ev.taskId === taskBId)).toBe(false);

    const syntheticItemB = {
      ...itemA!,
      eventId: "evt_synthetic_denied_task_b" as const,
      eventType: "task.updated" as const,
      projectId: prjBId,
      taskId: taskBId,
      ...(itemA?.task
        ? { task: { ...itemA.task, id: taskBId, projectId: prjBId } }
        : {}),
    };
    const filtered = await realtime.filterAuthorizedExpansionItems(
      memberActor,
      wsId,
      [itemA!, syntheticItemB],
    );
    expect(filtered.status).toBe("ok");
    if (filtered.status !== "ok") return;
    expect(filtered.items.some((ev) => ev.taskId === taskAId)).toBe(true);
    expect(filtered.items.some((ev) => ev.taskId === taskBId)).toBe(false);
  });

  it("produces 100% SQL QueryPlan equivalence between planAccess + plan-kysely/sqliteWhereOf, per-row authorize(), and Prood queries", async () => {
    const h = await createHarness({ mode: "shadow" });
    const admin = await signUp(h, "plan-admin@example.com", "Plan Admin", true);

    const ws1Res = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Plan WS1", slug: "plan-ws1" },
    );
    const ws2Res = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Plan WS2", slug: "plan-ws2" },
    );
    const ws1Id = ws1Res.data.workspace.id;
    const ws2Id = ws2Res.data.workspace.id;

    const member = await inviteAndAccept(
      h,
      admin.jar,
      ws1Id,
      "plan-member@example.com",
      "member",
    );

    const wsOpen = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws1Id}/projects`, {
        name: "Open WS Project",
        visibility: "workspace",
        kind: "general",
      })
    ).data.project;
    const privMember = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws1Id}/projects`, {
        name: "Private Member Project",
        visibility: "private",
        kind: "general",
      })
    ).data.project;
    const privHidden = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws1Id}/projects`, {
        name: "Private Hidden Project",
        visibility: "private",
        kind: "general",
      })
    ).data.project;
    const privDeleted = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws1Id}/projects`, {
        name: "Soft Deleted Project",
        visibility: "workspace",
        kind: "general",
      })
    ).data.project;
    const otherWsPrj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws2Id}/projects`, {
        name: "Other WS Project",
        visibility: "workspace",
        kind: "general",
      })
    ).data.project;

    const privAddMemRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${privMember.id}/members`,
      { userId: member.userId, role: "member" },
    );
    expect(privAddMemRes.status).toBe(201);
    await httpJson(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${privDeleted.id}`,
      { expectedVersion: privDeleted.version },
    );

    const { compiled } = compileProodResourcePolicy(ws1Id, "project");
    const principal = {
      id: member.userId,
      kind: "human" as const,
      tenantId: ws1Id,
      active: true,
      membershipActive: true,
      roles: ["ws_member", "prj_member"],
      accessEpoch: "v1:plan",
    };

    // Note: hasProjectMembership varies per project for member.userId!
    // Build a normalized read projection view for the principal so BOTH PostgreSQL checkMapping+whereOf
    // and SQLite sqliteWhereOf execute directly against real SQL DB schemas.
    const viewName = "ak_member_project_access_view";
    if (h.driver === "postgres") {
      await executeRawSql(
        h.db.kysely,
        `
        CREATE VIEW ${viewName} AS
        SELECT
          p.id AS id,
          p.workspace_id AS workspace_id,
          p.visibility AS visibility,
          (p.archived_at IS NOT NULL) AS archived,
          (p.deleted_at IS NOT NULL) AS deleted,
          EXISTS(
            SELECT 1 FROM project_memberships pm
            WHERE pm.project_id = p.id AND pm.user_id = '${member.userId.replace(/'/g, "''")}'
          ) AS has_project_membership
        FROM projects p
      `,
      );

      const pgMapping = {
        tenantColumn: "workspace_id",
        idColumn: "id",
        attributes: {
          visibility: { column: "visibility", type: "string" as const, columnType: "text" as const },
          archived: { column: "archived", type: "boolean" as const, columnType: "boolean" as const },
          deleted: { column: "deleted", type: "boolean" as const, columnType: "boolean" as const },
          hasProjectMembership: {
            column: "has_project_membership",
            type: "boolean" as const,
            columnType: "boolean" as const,
          },
        },
      };
      const mapCheck = await checkMapping(h.db.kysely, viewName, pgMapping, {
        schema: h.schemaName!,
      });
      expect(mapCheck).toEqual({ status: "ok" });

      const plan = buildProodAccessQueryPlan(compiled, principal, "read", "project");
      expect(plan.status).toBe("ok");
      const compiledWhere = whereOf(plan, pgMapping);
      expect(compiledWhere.status).toBe("ok");
      if (compiledWhere.status === "ok") {
        const sqlIds = (
          await executeAccessKitIdPlanQuery(h.db.kysely, viewName, compiledWhere.where)
        ).sort();
        const legacyIds = (
          await httpJson<ProjectListResponse>(h.app, member.jar, "GET", `/api/v1/workspaces/${ws1Id}/projects`)
        ).data.projects
          .map((p) => p.id)
          .sort();
        expect(sqlIds).toEqual(legacyIds);
        expect(sqlIds).toEqual([wsOpen.id, privMember.id].sort());
        expect(sqlIds).not.toContain(privHidden.id);
        expect(sqlIds).not.toContain(privDeleted.id);
        expect(sqlIds).not.toContain(otherWsPrj.id);
      }
    } else {
      await executeRawSql(
        h.db.kysely,
        `
        CREATE VIEW ${viewName} AS
        SELECT
          p.id AS id,
          p.workspace_id AS workspace_id,
          p.visibility AS visibility,
          CASE WHEN p.archived_at IS NOT NULL THEN 1 ELSE 0 END AS archived,
          CASE WHEN p.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS deleted,
          CASE WHEN EXISTS(
            SELECT 1 FROM project_memberships pm
            WHERE pm.project_id = p.id AND pm.user_id = '${member.userId.replace(/'/g, "''")}'
          ) THEN 1 ELSE 0 END AS has_project_membership
        FROM projects p
      `,
      );

      const sqliteMapping = {
        tenantColumn: "workspace_id",
        idColumn: "id",
        attributes: {
          visibility: { column: "visibility", type: "string" as const },
          archived: { column: "archived", type: "boolean" as const },
          deleted: { column: "deleted", type: "boolean" as const },
          hasProjectMembership: {
            column: "has_project_membership",
            type: "boolean" as const,
          },
        },
      };
      const plan = buildProodAccessQueryPlan(compiled, principal, "read", "project");
      expect(plan.status).toBe("ok");
      const compiledWhere = sqliteWhereOf(plan, sqliteMapping);
      expect(compiledWhere.status).toBe("ok");
      if (compiledWhere.status === "ok") {
        const sqlIds = (
          await executeAccessKitIdPlanQuery(h.db.kysely, viewName, compiledWhere.where)
        ).sort();
        const legacyIds = (
          await httpJson<ProjectListResponse>(h.app, member.jar, "GET", `/api/v1/workspaces/${ws1Id}/projects`)
        ).data.projects
          .map((p) => p.id)
          .sort();
        expect(sqlIds).toEqual(legacyIds);
        expect(sqlIds).toEqual([wsOpen.id, privMember.id].sort());
      }
    }

    // Also verify per-row authorize() agrees on every project
    const allProjects = await h.db.uow.run((repos) =>
      Promise.all([
        repos.projects.findByIdIncludingLifecycle(wsOpen.id, true),
        repos.projects.findByIdIncludingLifecycle(privMember.id, true),
        repos.projects.findByIdIncludingLifecycle(privHidden.id, true),
        repos.projects.findByIdIncludingLifecycle(privDeleted.id, true),
        repos.projects.findByIdIncludingLifecycle(otherWsPrj.id, true),
      ]),
    );
    const perRowAllowed: string[] = [];
    for (const p of allProjects) {
      if (!p) continue;
      const hasMem = p.id === privMember.id;
      const d = authorize(compiled, {
        principal: {
          ...principal,
          roles: hasMem ? ["ws_member", "prj_member"] : ["ws_member"],
        },
        resource: {
          type: "project",
          id: p.id,
          tenantId: p.workspaceId,
          version: String(p.version),
          attributes: {
            visibility: p.visibility,
            archived: p.archivedAt !== null,
            deleted: p.deletedAt !== null,
            hasProjectMembership: hasMem,
          },
        },
        action: "read",
        expectedAccessEpoch: principal.accessEpoch,
      });
      if (d.outcome === "allow") perRowAllowed.push(p.id);
    }
    expect(perRowAllowed.sort()).toEqual([wsOpen.id, privMember.id].sort());
  });

  it("verifies PostgreSQL transaction-local withAuthzContext & checkRls (skipped on SQLite)", async (ctx) => {
    if (targetDriver() !== "postgres") {
      ctx.skip();
      return;
    }
    const h = await createHarness({ mode: "shadow" });

    // withAuthzContext sets current_setting inside transaction and clears outside
    const scopedSetting = await withAuthzContext(
      h.db.kysely,
      { "accesskit.tenant_id": "wks_test_rls_123" },
      async (trx) => readCurrentSettingInDb(trx, "accesskit.tenant_id"),
    );
    expect(scopedSetting).toBe("wks_test_rls_123");

    const afterTx = await readCurrentSettingInDb(
      h.db.kysely,
      "accesskit.tenant_id",
    );
    expect(afterTx).toBeNull();

    // checkRls reports rls_disabled / no_policy cleanly on Prood's tables where RLS is not yet enabled
    const rlsStatus = await checkRls(h.db.kysely, ["tasks"], {
      schema: h.schemaName!,
    });
    expect(rlsStatus.status).toBe("mismatch");
    if (rlsStatus.status === "mismatch") {
      expect(rlsStatus.problems).toContain("rls_disabled:tasks");
      expect(rlsStatus.problems).toContain("no_policy:tasks");
    }
  });

  it("restricts GET /api/v1/admin/accesskit/status to active instance admins", async () => {
    const h = await createHarness({ mode: "shadow" });
    const admin = await signUp(h, "status-admin@example.com", "Admin", true);
    const nonAdmin = await signUp(h, "status-user@example.com", "User", false);

    // Unauthenticated -> 401
    const unauth = await httpJson<ApiErrorResponse>(
      h.app,
      null,
      "GET",
      "/api/v1/admin/accesskit/status",
    );
    expect(unauth.status).toBe(401);

    // Non-instance-admin -> 403
    const forbidden = await httpJson<ApiErrorResponse>(
      h.app,
      nonAdmin.jar,
      "GET",
      "/api/v1/admin/accesskit/status",
    );
    expect(forbidden.status).toBe(403);

    const denied = await h.db.uow.run(repos => repos.outbox.listAll());
    expect(denied.filter(e => e.eventType === "admin.accesskit_status.read.denied")).toEqual([
      expect.objectContaining({ actorUserId: nonAdmin.userId, targetType: "instance", targetId: null, outcome: "denied", reasonCode: "FORBIDDEN" }),
    ]);

    // Instance admin -> 200 with verified refs and zero PII
    const okRes = await httpJson<AccessKitStatusResponse>(
      h.app,
      admin.jar,
      "GET",
      "/api/v1/admin/accesskit/status",
    );
    expect(okRes.status).toBe(200);
    expect(okRes.data.mode).toBe("shadow");
    expect(okRes.data.catalogRef?.id).toBe("prood_work_catalog");
    expect(okRes.data.policyRef?.semanticsVersion).toBe("strict/1");
    expect(okRes.data.providerVersion).toBe("@accesskit-js/provider-casl@0.1.1+@casl/ability@7.1.3");
  });

  it("enforces owner authz on attachments, refills note listings, enforces note:delete & compound create_note, and gates source task read on includeTasks (Codex P1/P2)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c6-admin@example.com", "C6 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C6 WS", slug: "c6-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c6-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C6 Project A", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C6 Project B", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Make member a project viewer on Project B (legacy project:read = true), ws_member on Project A
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    // 1. Upload an attachment to a task in Project B and a note in Project B
    const bTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "Attachment Protected Task" },
    );
    expect(bTask.status).toBe(201);
    const bTaskId = bTask.data.task.id;

    const bNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: prjBId, title: "Attachment Protected Note" },
    );
    expect(bNote.status).toBe(201);
    const bNoteId = bNote.data.note.id;

    const validPng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
      0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00,
      0x02, 0x00, 0x01, 0xe2, 0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const uploadForm = (ownerType: "task" | "note", ownerId: string, filename: string) => {
      const form = new FormData();
      form.set("workspaceId", wsId);
      form.set("ownerType", ownerType);
      form.set("ownerId", ownerId);
      form.set("filename", filename);
      form.set("file", new Blob([validPng], { type: "image/png" }), filename);
      return h.app.request("http://prood.test/api/v1/attachments", fixtureWrite("http://prood.test/api/v1/attachments", {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "X-Prood-Upload": "1",
        },
        body: form,
      }));
    };

    const upTaskRes = await uploadForm("task", bTaskId, "task-secret.png");
    expect(upTaskRes.status).toBe(201);
    const taskAttId = ((await upTaskRes.json()) as { attachment: { id: string } })
      .attachment.id;

    const upNoteRes = await uploadForm("note", bNoteId, "note-secret.png");
    expect(upNoteRes.status).toBe(201);
    const noteAttId = ((await upNoteRes.json()) as { attachment: { id: string } })
      .attachment.id;

    const listed = await httpJson(h.app, member.jar, "GET", `/api/v1/notes/${bNoteId}/attachments`);
    expect(listed.status).toBe(200);
    expect(listed.data).toMatchObject({ attachments: [{ id: noteAttId }] });

    // Baseline viewer can list & download both attachments before AccessKit deny
    expect(
      (await httpJson<unknown>(h.app, member.jar, "GET", `/api/v1/tasks/${bTaskId}/attachments`)).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`http://prood.test/api/v1/attachments/${taskAttId}`, {
          headers: { origin: "http://prood.test", cookie: member.jar.toHeader() },
        })
      ).status,
    ).toBe(200);

    // Deny task:read & note:read for prj_viewer -> attachment list & download MUST return 404
    activeDenies = [
      {
        id: "deny_att_task_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
      {
        id: "deny_att_note_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "note",
        conditions: [],
      },
    ];
    expect(
      (await httpJson<ApiErrorResponse>(h.app, member.jar, "GET", `/api/v1/tasks/${bTaskId}/attachments`)).status,
    ).toBe(404);
    expect(
      (await httpJson<ApiErrorResponse>(h.app, member.jar, "GET", `/api/v1/notes/${bNoteId}/attachments`)).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`http://prood.test/api/v1/attachments/${taskAttId}`, {
          headers: { origin: "http://prood.test", cookie: member.jar.toHeader() },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`http://prood.test/api/v1/attachments/${noteAttId}`, {
          headers: { origin: "http://prood.test", cookie: member.jar.toHeader() },
        })
      ).status,
    ).toBe(404);

    // 2. listNotes refills past >50 newer note:read-denied Project B notes to reach an older workspace-root note
    const rootNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: null, title: "Allowed Workspace Root Note" },
    );
    expect(rootNote.status).toBe(201);
    for (let i = 0; i < 52; i += 1) {
      h.clock.advanceMs(1000);
      const deniedPrjNote = await httpJson<NoteResponse>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/notes`,
        { projectId: prjBId, title: `Denied Note ${i}` },
      );
      expect(deniedPrjNote.status).toBe(201);
    }
    const listedNotes = await httpJson<ListNotesResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/notes?limit=1`,
    );
    expect(listedNotes.status).toBe(200);
    expect(listedNotes.data.notes).toHaveLength(1);
    expect(listedNotes.data.notes[0]?.id).toBe(rootNote.data.note.id);

    // 3. Project template from sourceProjectId with includeTasks=false succeeds under task:read deny while includeTasks=true returns 404
    const tplNoTasks = await httpJson<ProjectTemplateResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/project-templates`,
      {
        name: "Template Without Tasks",
        sourceProjectId: prjBId,
        includeTasks: false,
      },
    );
    expect(tplNoTasks.status).toBe(201);

    for (const sourceProjectId of [prjBId, h.idGenerator.next("prj")]) {
      const verifyDeniedProjectTemplatesPost = await guardRejectedWrite(h.db, ["project_templates", "project_template_versions", "projects", "project_sections", "project_memberships", ...taskTargets], {
        workspace_id: wsId, event_type: "project_template.create.denied", channel: "web",
        actor_user_id: member.userId, target_id: wsId, reason_code: "FORBIDDEN",
      }, "project_template.create");
      const tplWithTasksDenied = await httpJson<ApiErrorResponse>(
        h.app,
        member.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/project-templates`,
        {
          name: "Template With Tasks Denied",
          sourceProjectId,
          includeTasks: true,
        },
      );
      expect(tplWithTasksDenied.status).toBe(404);
      await verifyDeniedProjectTemplatesPost();
    }

    // 4. DELETE /api/v1/notes/:noteId enforces note:delete separately from note:write
    activeDenies = [];
    const targetNote = await httpJson<NoteResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: prjAId, title: "Delete Protected Note" },
    );
    expect(targetNote.status).toBe(201);
    const targetNoteId = targetNote.data.note.id;

    activeDenies = [
      {
        id: "deny_note_delete_only",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "note",
        conditions: [],
      },
    ];
    const verifyDeleteNote = await guardRejectedWrite(h.db, noteTargets, {
      workspace_id: wsId, event_type: "note.delete.denied", channel: "web",
      actor_user_id: member.userId, target_id: targetNoteId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const delDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "DELETE",
      `/api/v1/notes/${targetNoteId}`,
    );
    expect(delDenied.status).toBe(403);
    await verifyDeleteNote();

    const delOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", targetNoteId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      delOutbox.some((ev) => ev.event_type === "note.delete.denied"),
    ).toBe(true);

    // 5. Compound automation with create_note enforces note:write separately from task:write
    activeDenies = [];
    const aTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Compound Note Automation Task" },
    );
    expect(aTask.status).toBe(201);
    const autoWork = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const pubCompound = await autoWork.manageAutomation(
      { userId: admin.userId, actorType: "user", channel: "web" },
      prjAId,
      "rule_create_note_ak",
      {
        op: "publish",
        revision: 0,
        delegate: admin.userId,
        definition: {
          when: "manual",
          apply: true,
          reversible: false,
          action: { field: "assigneeId", value: admin.userId },
          extraActions: [
            {
              type: "create_note",
              title: "Compound Forbidden Note",
              body: "Should be blocked by note:write deny",
            },
          ],
        },
      },
    );
    expect(pubCompound.ok).toBe(true);
    const triggerCompound = await autoWork.manualAutomation(
      { userId: admin.userId, actorType: "user", channel: "web" },
      prjAId,
      "rule_create_note_ak",
      aTask.data.task.id,
    );
    expect(triggerCompound.ok).toBe(true);
    let noteDelivery: Delivery | null = null;
    await deliverNext(
      { uow: h.db.uow, clock: h.clock, idGenerator: h.idGenerator },
      wsId,
      async (d) => {
        noteDelivery = d;
        return "run_compound_note_1";
      },
    );
    expect(noteDelivery).not.toBeNull();

    // Deny note:write only (task:write stays allowed): execution must deny and create zero notes
    activeDenies = [
      {
        id: "deny_auto_note_write",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "note",
        conditions: [],
      },
    ];
    const execCompoundDenied = await autoWork.executeAutomation(
      wsId,
      noteDelivery!.event,
      noteDelivery!.rule,
      "run_compound_note_1",
      prjAId,
      noteDelivery!.revision,
    );
    expect(execCompoundDenied.status).toBe("denied");
  });

  it("enforces delete on trash purge, task:read on approval responses, and recipient task:read before sending email notifications (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c7-admin@example.com", "C7 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C7 WS", slug: "c7-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c7-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C7 Project A", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C7 Project B", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Make member a project viewer on Project B (legacy project:read = true), ws_member on Project A
    const addMemberB = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/members`,
      { userId: member.userId, role: "viewer" },
    );
    expect(addMemberB.status).toBe(201);

    // 1. Trash purge enforces task:delete & note:delete (not just write)
    const tTrashRes = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Trash Purge Protected Task" },
    );
    expect(tTrashRes.status).toBe(201);
    const trashedTaskId = tTrashRes.data.task.id;
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "DELETE",
          `/api/v1/tasks/${trashedTaskId}?expectedVersion=${tTrashRes.data.task.version}`,
        )
      ).status,
    ).toBe(200);

    const nTrashRes = await httpJson<NoteResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: prjAId, title: "Trash Purge Protected Note" },
    );
    expect(nTrashRes.status).toBe(201);
    const trashedNoteId = nTrashRes.data.note.id;
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "DELETE",
          `/api/v1/notes/${trashedNoteId}?expectedVersion=${nTrashRes.data.note.version}`,
        )
      ).status,
    ).toBe(200);

    activeDenies = [
      {
        id: "deny_trash_purge_task_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "task",
        conditions: [],
      },
      {
        id: "deny_trash_purge_note_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "note",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "DELETE",
          `/api/v1/workspaces/${wsId}/trash/task/${trashedTaskId}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "DELETE",
          `/api/v1/workspaces/${wsId}/trash/note/${trashedNoteId}`,
        )
      ).status,
    ).toBe(403);

    // 2. Workflow approval pending list & detail enforce task:read
    activeDenies = [];
    const bTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "Approval Protected Task" },
    );
    expect(bTaskRes.status).toBe(201);
    const bTaskId = bTaskRes.data.task.id;

    const approvalUseCases = createWorkflowApprovalUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    await approvalUseCases.upsertPolicy({
      workspaceId: wsId,
      policyId: "pol_c7_due",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [member.userId],
    });
    const dueReq = await httpJson<{ request: { operationId: string } }>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${bTaskId}/due-change-requests?workspaceId=${wsId}`,
      { requestedDueOn: "2027-03-01" },
    );
    expect(dueReq.status).toBe(201);
    const createdApproval = await approvalUseCases
      .createApprovalPort(wsId)
      .create(
        {
          tenantId: wsId,
          operationId: dueReq.data.request.operationId,
          approvalStepId: "manager",
          occurrence: 1,
          policyId: "pol_c7_due",
          policyRevision: 1,
          runId: "run_c7_due_1",
          nodeId: "approve",
        },
        "key_c7_due_1",
        new AbortController().signal,
      );
    expect(createdApproval.status).toBe("created");
    const requestId =
      createdApproval.status === "created" ? createdApproval.requestId : "";

    // Before AccessKit deny, member sees the pending approval request
    const listBefore = await httpJson<{ items: Array<{ requestId: string }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/approval-requests?workspaceId=${wsId}&scope=mine`,
    );
    expect(listBefore.status).toBe(200);
    expect(listBefore.data.items.some((i) => i.requestId === requestId)).toBe(true);
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/approval-requests/${requestId}?workspaceId=${wsId}`,
        )
      ).status,
    ).toBe(200);

    // 3. Also queue a task_assigned email notification for member on bTask BEFORE denying task:read
    const assignRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${bTaskId}`,
      { expectedVersion: bTaskRes.data.task.version, assigneeId: member.userId },
    );
    expect(assignRes.status).toBe(200);

    // Enable task:read deny for prj_viewer (Project B)
    activeDenies = [
      {
        id: "deny_c7_prj_viewer_task_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];

    const listAfter = await httpJson<{ items: Array<{ requestId: string }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/approval-requests?workspaceId=${wsId}&scope=mine`,
    );
    expect(listAfter.status).toBe(200);
    expect(listAfter.data.items.some((i) => i.requestId === requestId)).toBe(false);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/approval-requests/${requestId}?workspaceId=${wsId}`,
        )
      ).status,
    ).toBe(403);

    // Email worker must suppress queued notification for denied task:read recipient without calling sendMail
    const notifWork = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const sentMessages: Array<{ to: string; subject: string }> = [];
    h.clock.advanceMs(1000);
    const emailProc = await notifWork.processEmailNotificationsOnce({
      workerId: "worker_c7_test",
      transport: {
        async sendMail(msg) {
          sentMessages.push({ to: msg.to, subject: msg.subject });
          return { messageId: `<msg-${sentMessages.length}@test>` };
        },
      },
    });
    expect(emailProc.suppressed).toBeGreaterThanOrEqual(1);
    expect(sentMessages).toHaveLength(0);
  });

  it("enforces task:read on Inbox list/detail and task:write on HostCommandPort apply, executeOperation, and task comments (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c8-admin@example.com", "C8 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C8 WS", slug: "c8-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c8-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C8 Project A", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C8 Project B", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Make member a project viewer on Project B, ws_member on Project A
    expect(
      (
        await httpJson<unknown>(
          h.app,
          admin.jar,
          "POST",
          `/api/v1/projects/${prjBId}/members`,
          { userId: member.userId, role: "viewer" },
        )
      ).status,
    ).toBe(201);

    const bTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "Inbox Protected Secret Task" },
    );
    expect(bTaskRes.status).toBe(201);
    const bTaskId = bTaskRes.data.task.id;

    // Mention member in a Project B task comment -> creates mention inbox item while allowed
    expect(
      (
        await httpJson<unknown>(
          h.app,
          admin.jar,
          "POST",
          `/api/v1/tasks/${bTaskId}/comments`,
          { body: "Please check @c8-member@example.com" },
        )
      ).status,
    ).toBe(201);

    const inboxBefore = await httpJson<{ items: Array<{ id: string; taskId: string | null }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/inbox`,
    );
    expect(inboxBefore.status).toBe(200);
    const taskInboxItem = inboxBefore.data.items.find((i) => i.taskId === bTaskId);
    expect(taskInboxItem).toBeDefined();
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/workspaces/${wsId}/inbox/${taskInboxItem!.id}`,
        )
      ).status,
    ).toBe(200);

    // Enable task:read deny for prj_viewer -> Inbox list omits and detail returns 404
    activeDenies = [
      {
        id: "deny_c8_inbox_task_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const inboxAfter = await httpJson<{ items: Array<{ id: string; taskId: string | null }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/inbox`,
    );
    expect(inboxAfter.status).toBe(200);
    expect(inboxAfter.data.items.some((i) => i.id === taskInboxItem!.id)).toBe(false);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/workspaces/${wsId}/inbox/${taskInboxItem!.id}`,
        )
      ).status,
    ).toBe(404);

    // 2. HostCommandPort apply, executeOperation, and task comments enforce task:write
    activeDenies = [];
    const aTaskRes = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "Workflow & Comment Write Target" },
    );
    expect(aTaskRes.status).toBe(201);
    const aTaskId = aTaskRes.data.task.id;

    // Baseline comment works
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "POST",
          `/api/v1/tasks/${aTaskId}/comments`,
          { body: "Allowed baseline comment" },
        )
      ).status,
    ).toBe(201);

    const approvalUseCases = createWorkflowApprovalUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    await approvalUseCases.upsertPolicy({
      workspaceId: wsId,
      policyId: "pol_c8_due",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [admin.userId],
    });
    const dueReq = await httpJson<{ request: { operationId: string } }>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/tasks/${aTaskId}/due-change-requests?workspaceId=${wsId}`,
      { requestedDueOn: "2027-04-01" },
    );
    expect(dueReq.status).toBe(201);

    const changeTargets = await Promise.all(["First", "Second"].map(async title => {
      const task = await httpJson<TaskResponse>(h.app, member.jar, "POST",
        `/api/v1/projects/${prjAId}/tasks`, { title });
      expect(task.status).toBe(201);
      return task.data.task.id;
    }));
    await approvalUseCases.upsertPolicy({
      workspaceId: wsId, policyId: "agent-change.project-lead", revision: 1,
      mode: "single", approvalMs: 86_400_000, approvers: [admin.userId],
    });
    const changeSet = await approvalUseCases.openChangeSetOperation({
      workspaceId: wsId, requesterUserId: member.userId, agentId: "agent-client-1",
      changes: changeTargets.map(taskRef => ({ taskRef, dueOn: "2027-04-02" })),
    });

    // Deny task:write while keeping task:read allowed
    activeDenies = [
      {
        id: "deny_c8_task_write",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "task",
        conditions: [],
      },
    ];

    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "POST",
          `/api/v1/tasks/${aTaskId}/comments`,
          { body: "Denied Dual comment" },
        )
      ).status,
    ).toBe(403);

    const operationId = dueReq.data.request.operationId;
    const taskState = () => h.db.kysely.selectFrom("tasks")
      .select(["id", "version", "due_on", "subject_content_version"])
      .where("id", "in", [aTaskId, ...changeTargets]).orderBy("id").execute();
    const before = await taskState();
    const checkDenied = async (action: string, target = operationId, ids?: string[]) => {
      const rows = await h.db.kysely.selectFrom("outbox_events")
        .select(["actor_user_id", "reason_code", "event_type", "payload_json", "outcome"])
        .where("workspace_id", "=", wsId).where("target_id", "=", target)
        .where("action", "=", action).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor_user_id: member.userId, reason_code: "FORBIDDEN", outcome: "denied",
        event_type: action + ".denied",
      });
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({
        schemaVersion: 1, actorUserId: member.userId, workspaceId: wsId,
        operationId: target, taskId: ids?.[0] ?? aTaskId, ...(ids ? { taskIds: ids } : {}),
      });
      expect(await taskState()).toEqual(before);
    };
    const apply = () => approvalUseCases.createHostCommandPort(wsId).execute(
      { type: "apply", commandId: "cmd_c8_host_apply", operationId, input: {} },
      new AbortController().signal,
    );
    expect(await apply()).toEqual({ status: "refused", reason: "forbidden" });
    await checkDenied("approval.operation.execute");
    // A persisted refusal is replayed, not a second execution attempt.
    expect(await apply()).toEqual({ status: "refused", reason: "forbidden" });
    await checkDenied("approval.operation.execute");

    for (let i = 0; i < 2; i++) {
      const result = await approvalUseCases.createHostCommandPort(wsId).execute(
        { type: "apply", commandId: "cmd_c8_changes", operationId: changeSet.id, input: {} },
        new AbortController().signal,
      );
      expect(result).toEqual({ status: "refused", reason: "forbidden" });
      await checkDenied("approval.operation.execute", changeSet.id, [...changeTargets].sort());
    }

    const execOpRes = await approvalUseCases.executeOperation({
      tenantId: wsId,
      actor: member.userId,
      commandId: "cmd_c8_exec_op",
      operationId: dueReq.data.request.operationId,
      expectedRecordVersion: aTaskRes.data.task.version,
    });
    expect(execOpRes).toEqual({ status: "rejected", reason: "forbidden" });
    await checkDenied("operation.execute");
  });

  it("enforces task:delete on bulk delete, read authz on favorites/recents, dest task:write rollback on clone, and anchor authz on dependencies (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c9-admin@example.com", "C9 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C9 WS", slug: "c9-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c9-member@example.com",
      "member",
    );

    const prjARes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C9 Project A", visibility: "workspace", kind: "general" },
    );
    const prjBRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C9 Project B", visibility: "private", kind: "general" },
    );
    const prjAId = prjARes.data.project.id;
    const prjBId = prjBRes.data.project.id;

    // Make member viewer on Project B, ws_member on Project A
    expect(
      (
        await httpJson<unknown>(
          h.app,
          admin.jar,
          "POST",
          `/api/v1/projects/${prjBId}/members`,
          { userId: member.userId, role: "viewer" },
        )
      ).status,
    ).toBe(201);

    const aTask1 = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "C9 Anchor Task 1" },
    );
    const aTask2 = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks`,
      { title: "C9 Target Task 2" },
    );
    const bTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjBId}/tasks`,
      { title: "C9 Private B Task" },
    );
    expect(aTask1.status).toBe(201);
    expect(aTask2.status).toBe(201);
    expect(bTask.status).toBe(201);
    const aTask1Id = aTask1.data.task.id;
    const aTask2Id = aTask2.data.task.id;
    const bTaskId = bTask.data.task.id;

    // 1. Save favorite + recent on Project B and bTask while allowed
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "PUT",
          `/api/v1/workspaces/${wsId}/me/favorites`,
          { targetType: "task", targetId: bTaskId },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "PUT",
          `/api/v1/workspaces/${wsId}/me/favorites`,
          { targetType: "project", targetId: prjBId },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await httpJson<unknown>(
          h.app,
          member.jar,
          "POST",
          `/api/v1/workspaces/${wsId}/me/recents`,
          { targetType: "task", targetId: bTaskId },
        )
      ).status,
    ).toBe(200);

    // Deny task:read & project:read for prj_viewer -> favorites & recents omit them
    activeDenies = [
      {
        id: "deny_c9_prj_viewer_task_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
      {
        id: "deny_c9_prj_viewer_project_read",
        principalKinds: ["human", "service"],
        roles: ["prj_viewer"],
        action: "read",
        subjectType: "project",
        conditions: [],
      },
    ];
    const favAfter = await httpJson<{ favorites: Array<{ targetId: string }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/favorites`,
    );
    expect(favAfter.status).toBe(200);
    expect(favAfter.data.favorites.some((i) => i.targetId === bTaskId)).toBe(false);
    expect(favAfter.data.favorites.some((i) => i.targetId === prjBId)).toBe(false);

    const recAfter = await httpJson<{ recents: Array<{ targetId: string }> }>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/recents`,
    );
    expect(recAfter.status).toBe(200);
    expect(recAfter.data.recents.some((i) => i.targetId === bTaskId)).toBe(false);

    // 2. Bulk delete enforces task:delete even when task:bulk_write is allowed
    activeDenies = [
      {
        id: "deny_c9_task_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "task",
        conditions: [],
      },
    ];
    const bulkDeleteDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/tasks/bulk`,
      { action: "delete", taskIds: [aTask1Id], expectedVersions: { [aTask1Id]: aTask1.data.task.version } },
    );
    expect(bulkDeleteDenied.status).toBe(403);
    const bulkDeleteAudit = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code"])
      .where("workspace_id", "=", wsId)
      .where("project_id", "=", prjAId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      bulkDeleteAudit.some((ev) => ev.event_type === "task.bulk_edit.denied"),
    ).toBe(true);

    // 3. Create dependency while allowed, then verify task:write deny blocks POST/DELETE dependency & task:read deny blocks GET dependency
    activeDenies = [];
    const depCreated = await httpJson<{ dependency: { id: string } }>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/tasks/${aTask1Id}/dependencies?workspaceId=${wsId}`,
      { expectedVersion: aTask1.data.task.version, targetTaskId: aTask2Id, type: "blocks" },
    );
    expect(depCreated.status).toBe(201);
    const depId = depCreated.data.dependency.id;

    // 4. Deny task:write (keep source reads allowed): clone with includeTasks=true rolls back cloned project, and dependency create/delete return 403
    const projectsBeforeClone = await httpJson<ProjectListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects`,
    );
    expect(projectsBeforeClone.status).toBe(200);

    activeDenies = [
      {
        id: "deny_c9_task_write",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "task",
        conditions: [],
      },
    ];

    const cloneDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjAId}/clone`,
      { name: "Rollback Clone", includeTasks: true },
    );
    expect(cloneDenied.status).toBe(403);
    const projectsAfterClone = await httpJson<ProjectListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/projects`,
    );
    expect(projectsAfterClone.data.projects).toHaveLength(
      projectsBeforeClone.data.projects.length,
    );

    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "DELETE",
          `/api/v1/tasks/${aTask1Id}/dependencies/${depId}?workspaceId=${wsId}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "POST",
          `/api/v1/tasks/${aTask2Id}/dependencies?workspaceId=${wsId}`,
          { expectedVersion: aTask2.data.task.version, targetTaskId: aTask1Id, type: "blocks" },
        )
      ).status,
    ).toBe(403);

    activeDenies = [
      {
        id: "deny_c9_task_read_all",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/tasks/${aTask1Id}/dependencies?workspaceId=${wsId}`,
        )
      ).status,
    ).toBe(404);
  });

  it("enforces section:delete separately from section:write and project/task/note search on ai search-assist (Codex P1/P2)", async () => {
    let activeDenies: Rule[] = [];
    const capturedPrompts: string[] = [];
    const stubLlmGateway: LlmGatewayPort = {
      async completeChat(request) {
        capturedPrompts.push(
          request.messages.map((m) => m.content).join("\n"),
        );
        return {
          content: "Synthesized answer based on authorized search results.",
          model: request.model,
          promptTokens: 42,
          completionTokens: 16,
          totalTokens: 58,
          estimatedCostMicros: 100,
        };
      },
    };
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
      llmGateway: stubLlmGateway,
    });
    const admin = await signUp(h, "c10-admin@example.com", "C10 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C10 WS", slug: "c10-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c10-member@example.com",
      "member",
    );
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C10 Project", visibility: "workspace", kind: "general" },
    );
    const prjId = prjRes.data.project.id;

    // 1. section:delete denied while section:write allowed: POST & PATCH succeed, DELETE -> 403
    activeDenies = [
      {
        id: "deny_c10_section_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "section",
        conditions: [],
      },
    ];
    const secCreated = await httpJson<ProjectSectionResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/sections`,
      { name: "Allowed Write Section" },
    );
    expect(secCreated.status).toBe(201);
    const secId = secCreated.data.section.id;

    const secUpdated = await httpJson<ProjectSectionResponse>(
      h.app,
      member.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/sections/${secId}`,
      { name: "Renamed Write Section", expectedVersion: secCreated.data.section.version },
    );
    expect(secUpdated.status).toBe(200);

    const secDeleted = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "DELETE",
      `/api/v1/projects/${prjId}/sections/${secId}`,
    );
    expect(secDeleted.status).toBe(403);
    const secOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", secId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      secOutbox.some((ev) => ev.event_type === "project.section.delete.denied"),
    ).toBe(true);

    // 2. ai/search-assist enforces project:search, task:search, and note:search
    activeDenies = [];
    const cfgRes = await httpJson<unknown>(
      h.app,
      admin.jar,
      "PATCH",
      `/api/v1/workspaces/${wsId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: "http://127.0.0.1:4000",
        models: {
          search_assist: "gpt-4o-mini",
          task_summary: "gpt-4o-mini",
          note_draft: "gpt-4o-mini",
        },
        timeoutMs: 10_000,
      },
    );
    expect(cfgRes.status).toBe(200);

    const secretTask = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "Quantum Task Launch", description: "quantum-task-secret" },
    );
    expect(secretTask.status).toBe(201);

    const secretNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/notes`,
      { projectId: prjId, title: "Quantum Note Plan" },
    );
    expect(secretNote.status).toBe(201);
    const updNote = await httpJson<NoteResponse>(
      h.app,
      admin.jar,
      "PATCH",
      `/api/v1/notes/${secretNote.data.note.id}`,
      {
        expectedVersion: secretNote.data.note.version,
        docJson: JSON.stringify({
          version: 1,
          id: secretNote.data.note.id,
          title: "Quantum Note Plan",
          blocks: [{ id: "b1", type: "paragraph", text: [{ text: "quantum-note-secret" }], props: {}, children: [] }],
        }),
      },
    );
    expect(updNote.status).toBe(200);

    // 2a. task:search denied -> only note appears in citations & prompt (primary + token fallback)
    activeDenies = [
      {
        id: "deny_c10_task_search",
        principalKinds: ["human", "service"],
        roles: [],
        action: "search",
        subjectType: "task",
        conditions: [],
      },
    ];
    capturedPrompts.length = 0;
    const assistTaskDenied = await httpJson<AiGenerationResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/search-assist`,
      { query: "Quantum" },
    );
    expect(assistTaskDenied.status).toBe(201);
    const taskDeniedCitations = assistTaskDenied.data.proposal.content
      .citations as Array<{ entityType: string; id: string }>;
    expect(taskDeniedCitations.some((c) => c.id === secretTask.data.task.id)).toBe(false);
    expect(taskDeniedCitations.some((c) => c.id === secretNote.data.note.id)).toBe(true);
    expect(capturedPrompts.join("\n")).not.toContain("quantum-task-secret");
    expect(capturedPrompts.join("\n")).toContain("Quantum Note Plan");

    // 2b. note:search denied -> only task appears in citations & prompt (also exercises token fallback)
    activeDenies = [
      {
        id: "deny_c10_note_search",
        principalKinds: ["human", "service"],
        roles: [],
        action: "search",
        subjectType: "note",
        conditions: [],
      },
    ];
    capturedPrompts.length = 0;
    const assistNoteDenied = await httpJson<AiGenerationResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/search-assist`,
      { query: "Quantum Plan" },
    );
    expect(assistNoteDenied.status).toBe(201);
    const noteDeniedCitations = assistNoteDenied.data.proposal.content
      .citations as Array<{ entityType: string; id: string }>;
    expect(noteDeniedCitations.some((c) => c.id === secretNote.data.note.id)).toBe(false);
    expect(noteDeniedCitations.some((c) => c.id === secretTask.data.task.id)).toBe(true);
    expect(capturedPrompts.join("\n")).not.toContain("Quantum Note Plan");
    expect(capturedPrompts.join("\n")).not.toContain("quantum-note-secret");

    // 2c. project:search denied (with project:read still allowed) -> scoped project search-assist returns 404
    activeDenies = [
      {
        id: "deny_c10_project_search",
        principalKinds: ["human", "service"],
        roles: [],
        action: "search",
        subjectType: "project",
        conditions: [],
      },
    ];
    const promptCount = capturedPrompts.length;
    const verifyScopedProjectSearchDenied = await guardRejectedWrite(h.db, [
      "workspace_ai_settings", "ai_proposals", "ai_execution_logs", ...noteTargets, ...taskTargets,
    ], {
      workspace_id: wsId, actor_user_id: member.userId, channel: "web",
      target_id: wsId, reason_code: "FORBIDDEN", event_type: "ai.search_assist.denied",
    }, "ai.search_assist");
    const scopedProjectSearchDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/search-assist`,
      { projectId: prjId, query: "Quantum" },
    );
    expect(scopedProjectSearchDenied.status).toBe(404);
    await verifyScopedProjectSearchDenied();
    expect(capturedPrompts).toHaveLength(promptCount);

    // 3. GET /api/v1/workspaces/:wsId/ai/proposals reauthorizes source tasks and notes
    activeDenies = [];
    const summaryProposalRes = await httpJson<AiGenerationResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/task-summary`,
      { taskId: secretTask.data.task.id, saveAsNewNote: false },
    );
    expect(summaryProposalRes.status).toBe(201);
    const taskSummaryProposalId = summaryProposalRes.data.proposal.id;

    const mixedNoteDraftRes = await httpJson<AiGenerationResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/note-draft`,
      {
        projectId: prjId,
        title: "Mixed Source Draft",
        prompt: "Summarize task and note together.",
        sourceTaskIds: [secretTask.data.task.id],
        sourceNoteIds: [secretNote.data.note.id],
        saveAsNewNote: false,
      },
    );
    expect(mixedNoteDraftRes.status).toBe(201);
    const mixedDraftProposalId = mixedNoteDraftRes.data.proposal.id;

    const noteOnlyDraftRes = await httpJson<AiGenerationResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/ai/note-draft`,
      {
        projectId: prjId,
        title: "Note-Only Source Draft",
        prompt: "Summarize note only.",
        sourceNoteIds: [secretNote.data.note.id],
        saveAsNewNote: false,
      },
    );
    expect(noteOnlyDraftRes.status).toBe(201);
    const noteOnlyProposalId = noteOnlyDraftRes.data.proposal.id;

    const proposalsAllowed = await httpJson<AiProposalListResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/ai/proposals`,
    );
    expect(proposalsAllowed.status).toBe(200);
    const allowedIds = proposalsAllowed.data.proposals.map((p) => p.id);
    expect(allowedIds).toContain(taskSummaryProposalId);
    expect(allowedIds).toContain(mixedDraftProposalId);
    expect(allowedIds).toContain(noteOnlyProposalId);

    // Deny task:read while keeping project:read allowed -> hides task-referencing proposals
    activeDenies = [
      {
        id: "deny_c10_proposals_task_read",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const proposalsTaskDenied = await httpJson<AiProposalListResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/ai/proposals`,
    );
    expect(proposalsTaskDenied.status).toBe(200);
    const taskDeniedIds = proposalsTaskDenied.data.proposals.map((p) => p.id);
    expect(taskDeniedIds).not.toContain(taskSummaryProposalId);
    expect(taskDeniedIds).not.toContain(mixedDraftProposalId);
    expect(taskDeniedIds).toContain(noteOnlyProposalId);

    // Deny note:read while keeping project:read allowed -> hides note-referencing proposals too
    activeDenies = [
      {
        id: "deny_c10_proposals_note_read",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "note",
        conditions: [],
      },
    ];
    const proposalsNoteDenied = await httpJson<AiProposalListResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/ai/proposals`,
    );
    expect(proposalsNoteDenied.status).toBe(200);
    const noteDeniedIds = proposalsNoteDenied.data.proposals.map((p) => p.id);
    expect(noteDeniedIds).not.toContain(mixedDraftProposalId);
    expect(noteDeniedIds).not.toContain(noteOnlyProposalId);
    expect(noteDeniedIds).toContain(taskSummaryProposalId);
  });

  it("enforces AccessKit policies on task templates, project view tabs, and project membership mutations (Codex P1/P2)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c11-admin@example.com", "C11 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C11 WS", slug: "c11-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const prjAdmin = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c11-prj-admin@example.com",
      "member",
    );
    const targetMember = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c11-target@example.com",
      "member",
    );

    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C11 Project", visibility: "private", kind: "general" },
    );
    const prjId = prjRes.data.project.id;

    // Make prjAdmin a project admin while allowed
    const grantPrjAdmin = await httpJson<unknown>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjId}/members`,
      { userId: prjAdmin.userId, role: "admin" },
    );
    expect(grantPrjAdmin.status).toBe(201);

    // 1. Task templates (`project:read` on GET list + `template:write`/`delete` on mutations)
    const createdTpl = await httpJson<TaskTemplateResponse>(
      h.app,
      prjAdmin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/task-templates`,
      {
        projectId: prjId,
        name: "AccessKit Task Template",
        payload: { title: "Templated Item" },
      },
    );
    expect(createdTpl.status).toBe(201);
    const tplId = createdTpl.data.template.id;

    activeDenies = [
      {
        id: "deny_c11_tpl_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "template",
        conditions: [],
      },
    ];
    const tplPatched = await httpJson<TaskTemplateResponse>(
      h.app,
      prjAdmin.jar,
      "PATCH",
      `/api/v1/task-templates/${tplId}`,
      { name: "Updated Template Name", expectedVersion: createdTpl.data.template.version },
    );
    expect(tplPatched.status).toBe(200);

    const verifyTemplateRemoval = await guardRejectedWrite(h.db, ["task_templates"], {
      workspace_id: wsId, event_type: "task_template.delete.denied", channel: "web",
      actor_user_id: prjAdmin.userId, target_id: wsId, reason_code: "ACCESSKIT_DUAL_DENY",
    }, "task_template.delete");
    const tplDeleteDenied = await httpJson<ApiErrorResponse>(
      h.app,
      prjAdmin.jar,
      "DELETE",
      `/api/v1/task-templates/${tplId}`,
    );
    expect(tplDeleteDenied.status).toBe(403);
    await verifyTemplateRemoval();

    activeDenies = [
      {
        id: "deny_c11_project_read",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "project",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "GET",
          `/api/v1/workspaces/${wsId}/task-templates?projectId=${prjId}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "GET",
          `/api/v1/projects/${prjId}/members`,
        )
      ).status,
    ).toBe(404);

    // 2. Project view tabs (`view_tab:list`, `view_tab:write`, `view_tab:delete`)
    activeDenies = [];
    const createdTab = await httpJson<ProjectViewTabResponse>(
      h.app,
      prjAdmin.jar,
      "POST",
      `/api/v1/projects/${prjId}/views`,
      { name: "Scoped View Tab", viewKind: "list" },
    );
    expect(createdTab.status).toBe(201);
    const tabId = createdTab.data.tab.id;

    activeDenies = [
      {
        id: "deny_c11_view_tab_write",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "view_tab",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "POST",
          `/api/v1/projects/${prjId}/views`,
          { name: "Blocked View Tab", viewKind: "board" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "PATCH",
          `/api/v1/projects/${prjId}/views/${tabId}`,
          { name: "Blocked Rename", expectedVersion: createdTab.data.tab.version },
        )
      ).status,
    ).toBe(403);

    activeDenies = [
      {
        id: "deny_c11_view_tab_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "view_tab",
        conditions: [],
      },
    ];
    const tabPatched = await httpJson<ProjectViewTabResponse>(
      h.app,
      prjAdmin.jar,
      "PATCH",
      `/api/v1/projects/${prjId}/views/${tabId}`,
      { name: "Allowed Rename", expectedVersion: createdTab.data.tab.version },
    );
    expect(tabPatched.status).toBe(200);
    expect(
      (
        await httpJson<ProjectViewTabListResponse>(
          h.app,
          prjAdmin.jar,
          "GET",
          `/api/v1/projects/${prjId}/views`,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "DELETE",
          `/api/v1/projects/${prjId}/views/${tabId}`,
        )
      ).status,
    ).toBe(403);

    const viewOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", tabId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      viewOutbox.some((ev) => ev.event_type === "project.view_tab.delete.denied"),
    ).toBe(true);

    // 3. Project member mutations enforce `project:admin`
    activeDenies = [];
    const addedTarget = await httpJson<unknown>(
      h.app,
      prjAdmin.jar,
      "POST",
      `/api/v1/projects/${prjId}/members`,
      { userId: targetMember.userId, role: "viewer" },
    );
    expect(addedTarget.status).toBe(201);

    activeDenies = [
      {
        id: "deny_c11_project_admin",
        principalKinds: ["human", "service"],
        roles: [],
        action: "admin",
        subjectType: "project",
        conditions: [],
      },
    ];
    const verifyDeniedMembersPost = await guardRejectedWrite(h.db, ["project_memberships", "projects"], {
      workspace_id: wsId, event_type: "project.member.updated", channel: "web",
      actor_user_id: prjAdmin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "POST",
          `/api/v1/projects/${prjId}/members`,
          { userId: targetMember.userId, role: "member" },
        )
      ).status,
    ).toBe(403);
    await verifyDeniedMembersPost();
    const verifyRoleChange = await guardRejectedWrite(h.db, ["project_memberships", "projects"], {
      workspace_id: wsId, event_type: "project.member.updated", channel: "web",
      actor_user_id: prjAdmin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "PATCH",
          `/api/v1/projects/${prjId}/members/${targetMember.userId}`,
          { role: "member" },
        )
      ).status,
    ).toBe(403);
    await verifyRoleChange();
    const verifyMemberRemoval = await guardRejectedWrite(h.db, ["project_memberships", "projects"], {
      workspace_id: wsId, event_type: "project.member.updated", channel: "web",
      actor_user_id: prjAdmin.userId, target_id: prjId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          prjAdmin.jar,
          "DELETE",
          `/api/v1/projects/${prjId}/members/${targetMember.userId}`,
        )
      ).status,
    ).toBe(403);
    await verifyMemberRemoval();

    const memberOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", prjId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(memberOutbox.length).toBeGreaterThanOrEqual(3);
    expect(
      memberOutbox.some((ev) => ev.event_type === "project.member.updated"),
    ).toBe(true);
  });

  it("enforces descendant task:delete authorization across cross-project subtasks before cascading deletion (Codex P1)", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c12-admin@example.com", "C12 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C12 WS", slug: "c12-ws" },
    );
    const wsId = wsRes.data.workspace.id;

    const pubPrjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C12 Public Project", visibility: "workspace", kind: "general" },
    );
    const privPrjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C12 Private Project", visibility: "private", kind: "general" },
    );
    const pubPrjId = pubPrjRes.data.project.id;
    const privPrjId = privPrjRes.data.project.id;

    const parentTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrjId}/tasks`,
      { title: "C12 Public Parent Task" },
    );
    expect(parentTaskRes.status).toBe(201);
    const parentId = parentTaskRes.data.task.id;

    const childTaskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${privPrjId}/tasks`,
      { title: "C12 Private Cross-Project Child" },
    );
    expect(childTaskRes.status).toBe(201);
    const childId = childTaskRes.data.task.id;

    await h.db.kysely
      .updateTable("tasks")
      .set({ parent_task_id: parentId })
      .where("id", "=", childId)
      .execute();

    // Deny task:delete on private projects only (workspace projects remain deletable)
    activeDenies = [
      {
        id: "deny_c12_private_task_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "task",
        conditions: [{ field: "visibility", op: "eq", value: "private" }],
      },
    ];

    const delRes = await httpJson<ApiErrorResponse>(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/tasks/${parentId}`,
    );
    expect(delRes.status).toBe(403);

    // Neither parent nor cross-project child was soft-deleted
    const parentAfter = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/tasks/${parentId}`,
    );
    expect(parentAfter.status).toBe(200);
    const childAfter = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/tasks/${childId}`,
    );
    expect(childAfter.status).toBe(200);

    const cascadeOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", parentId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      cascadeOutbox.some((ev) => ev.event_type === "task.delete.denied"),
    ).toBe(true);
  });

  it("enforces AccessKit policies on recurrence (read/write/delete) and audit_log (read/export) in Dual mode (Codex P2)", async () => {
    let activeDenies: Rule[] = [];
    const searches: string[] = [];
    const h = await createHarness({
      auditLog: {
        viewerTokenTtlSeconds: 300,
        async searchProjectScope() { throw new Error("Unexpected project lookup"); },
        async searchWorkspaceScope({ workspaceId }) {
          searches.push(workspaceId);
          const event = {
            id: "visible", eventId: null, action: "task.create", crud: "c",
            occurredAt: null, receivedAt: null, outcome: "succeeded" as const, channel: "web",
            actorId: null, actorName: null, actorType: null, isAnonymous: false,
            targetType: null, targetId: null, reasonCode: null, scopeKind: "workspace",
            workspaceId, projectId: null, groupId: null, fields: {},
          };
          return { events: [event, { ...event, id: "other", workspaceId: "other" }],
            hasMore: false, nextCursor: null };
        },
      },
      mode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "c13-admin@example.com", "C13 Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "C13 WS", slug: "c13-ws" },
    );
    const wsId = wsRes.data.workspace.id;
    const member = await inviteAndAccept(
      h,
      admin.jar,
      wsId,
      "c13-member@example.com",
      "member",
    );
    const prjRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "C13 Project", visibility: "workspace", kind: "general" },
    );
    const prjId = prjRes.data.project.id;

    const taskRes = await httpJson<TaskResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks`,
      { title: "C13 Recurrence Task" },
    );
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.data.task.id;

    // 1. Seed task recurrence while allowed
    const createRec = await httpJson<{ recurrence: { id: string; version: number } }>(
      h.app,
      member.jar,
      "PUT",
      `/api/v1/tasks/${taskId}/recurrence`,
      { frequency: "daily", interval: 1 },
    );
    expect(createRec.status).toBe(200);

    // 1a. Deny recurrence:delete while keeping task:write and recurrence:write allowed
    activeDenies = [
      {
        id: "deny_c13_recurrence_delete",
        principalKinds: ["human", "service"],
        roles: [],
        action: "delete",
        subjectType: "recurrence",
        conditions: [],
      },
    ];
    const putAllowed = await httpJson<{ recurrence: { version: number } }>(
      h.app,
      member.jar,
      "PUT",
      `/api/v1/tasks/${taskId}/recurrence`,
      { frequency: "daily", interval: 2, expectedVersion: createRec.data.recurrence.version, expectedRecurrenceId: createRec.data.recurrence.id },
    );
    expect(putAllowed.status).toBe(200);

    const verifyDeniedRecurrenceDelete = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
      workspace_id: wsId, event_type: "task_recurrence.denied", channel: "web",
      actor_user_id: member.userId, target_id: taskId, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const delDenied = await httpJson<ApiErrorResponse>(
      h.app,
      member.jar,
      "DELETE",
      `/api/v1/tasks/${taskId}/recurrence`,
    );
    expect(delDenied.status).toBe(403);
    await verifyDeniedRecurrenceDelete();
    const recOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "reason_code", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("target_id", "=", taskId)
      .where("reason_code", "=", "ACCESSKIT_DUAL_DENY")
      .execute();
    expect(
      recOutbox.some((ev) => ev.event_type === "task_recurrence.denied"),
    ).toBe(true);

    // 1b. Deny recurrence:write while keeping task:write allowed -> PUT -> 403
    activeDenies = [
      {
        id: "deny_c13_recurrence_write",
        principalKinds: ["human", "service"],
        roles: [],
        action: "write",
        subjectType: "recurrence",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "PUT",
          `/api/v1/tasks/${taskId}/recurrence`,
          { frequency: "daily", interval: 3 },
        )
      ).status,
    ).toBe(403);

    // 1c. Deny recurrence:read while keeping task:read allowed -> GET -> 404
    activeDenies = [
      {
        id: "deny_c13_recurrence_read",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "recurrence",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<ApiErrorResponse>(
          h.app,
          member.jar,
          "GET",
          `/api/v1/tasks/${taskId}/recurrence`,
        )
      ).status,
    ).toBe(404);

    // 2. Enforce audit_log read & export in Dual mode
    activeDenies = [];
    const audit = `/api/v1/workspaces/${wsId}/audit`;
    const events = await httpJson(h.app, admin.jar, "GET", audit + "/events");
    expect(events.status).toBe(200);
    expect(events.data).toMatchObject({ scope: { workspaceId: wsId }, events: [{ id: "visible" }] });
    const exported = await httpJson(h.app, admin.jar, "GET", audit + "/export?format=json");
    expect(exported.status).toBe(200);
    expect(exported.data).toMatchObject({ workspaceId: wsId, events: [{ id: "visible" }] });
    expect(await h.db.kysely.selectFrom("outbox_events")
      .select(["actor_user_id", "target_id", "outcome", "reason_code"])
      .where("workspace_id", "=", wsId).where("event_type", "=", "audit.exported").execute())
      .toEqual([{ actor_user_id: admin.userId, target_id: wsId, outcome: "succeeded", reason_code: null }]);
    activeDenies = [
      {
        id: "deny_c13_audit_read",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "audit_log",
        conditions: [],
      },
    ];
    const expectDenied = async (path: string) => {
      const verify = await guardRejectedWrite(h.db, ["workspaces", "workspace_memberships"], {
        workspace_id: wsId, event_type: "audit.read.denied", channel: "web",
        actor_user_id: admin.userId, target_id: wsId, reason_code: "ACCESSKIT_DUAL_DENY",
      });
      const response = await httpJson(h.app, admin.jar, "GET", audit + path);
      expect(response.status).toBe(403);
      expect(response.data).not.toHaveProperty("events");
      await verify();
    };
    await expectDenied("/events");
    await expectDenied("/scope");

    // audit_log:export denied while audit_log:read allowed -> scope is 200, export is 403
    activeDenies = [
      {
        id: "deny_c13_audit_export",
        principalKinds: ["human", "service"],
        roles: [],
        action: "export",
        subjectType: "audit_log",
        conditions: [],
      },
    ];
    expect(
      (
        await httpJson<unknown>(
          h.app,
          admin.jar,
          "GET",
          `/api/v1/workspaces/${wsId}/audit/scope`,
        )
      ).status,
    ).toBe(200);
    await expectDenied("/export?format=json");
    expect(searches).toEqual([wsId, wsId]);
  });
});
