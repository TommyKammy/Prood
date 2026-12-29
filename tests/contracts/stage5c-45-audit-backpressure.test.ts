import { grantTestClient } from "../grant-mcp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuditBackpressureGuard,
  createSystemIdGenerator,
  resolveAuditBackpressurePolicyFromEnv,
  type AuthPort,
  type AuthSessionInfo,
  type McpTokenVerifier,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type AuditBackpressureStatusResponse,
  type DbDriverKind,
  type ProjectResponse,
  type TaskResponse,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createAiSecretCipher } from "@prood/integration-llm";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp, createNodeAppListener } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-bp-sqlite-"));
    const db = createSqliteDatabase({ filePath: join(dir, "bp.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await db.migrate();
    return db;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_bp_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 7)}`;
  await createPostgresSchema(connectionString, schema);
  const db = createPostgresDatabase({ connectionString, schema });
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(connectionString, schema);
  });
  await db.migrate();
  return db;
}

function createHeaderSessionAuth(
  sessionsByToken: Map<string, AuthSessionInfo>,
  mcpResource: string,
  onHandlerCall?: () => void,
): AuthPort & McpTokenVerifier {
  return {
    async handler() {
      onHandlerCall?.();
      return new Response("Not Found", { status: 404 });
    },
    async getSession(headers: Headers) {
      const token = headers.get("x-test-session")?.trim() ?? "";
      return sessionsByToken.get(token) ?? null;
    },
    async revokeUserSessions() {
      return;
    },
    async verifyBearerToken(headers: Headers, options) {
      const auth = headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const session = sessionsByToken.get(token);
      if (!session) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Unknown token",
        };
      }
      const scopes: string[] = [
        MCP_REQUIRED_WHOAMI_SCOPE,
        MCP_READ_SCOPE,
        MCP_WRITE_SCOPE,
      ];
      for (const reqScope of options?.requiredScopes ?? []) {
        if (!scopes.includes(reqScope)) {
          return {
            ok: false,
            status: 403,
            error: "insufficient_scope",
            description: `Missing ${reqScope}`,
            requiredScope: reqScope,
          };
        }
      }
      return {
        ok: true,
        token: {
          authProvider: session.authProvider,
          subject: session.authSubject,
          clientId: "cli_test_backpressure",
          scopes,
          audience: mcpResource,
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          issuer: "https://prood.example.com",
          email: session.email,
          emailVerified: true,
          name: session.name,
        },
      };
    },
    getProtectedResourceMetadata() {
      return {
        resource: mcpResource,
        authorization_servers: ["https://prood.example.com"],
        bearer_methods_supported: ["header"],
      };
    },
    async getAuthorizationServerMetadata() {
      return {};
    },
  };
}

describe(`Stage 5C PR 45 Retraced Capacity-Stop [${targetDb}]`, () => {
  it("blocks Category A high-risk HTTP & MCP mutations with 503 AUDIT_BACKPRESSURE + Retry-After, preserves reads/security containment/normal edits, and recovers automatically when drained", async () => {
    const db = await createIsolatedDb();
    const idGenerator = createSystemIdGenerator();
    let nowMs = Date.parse("2026-12-10T04:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };

    const adminSub = "sub_bp_admin";
    const memberSub = "sub_bp_member";
    const sessions = new Map<string, AuthSessionInfo>([
      [
        "admin-tok",
        {
          sessionId: "sess_admin",
          authProvider: "oidc-test",
          authSubject: adminSub,
          email: "admin-bp@example.com",
          emailVerified: true,
          name: "Admin BP",
          expiresAt: "2026-12-11T00:00:00.000Z",
        },
      ],
      [
        "member-tok",
        {
          sessionId: "sess_member",
          authProvider: "oidc-test",
          authSubject: memberSub,
          email: "member-bp@example.com",
          emailVerified: true,
          name: "Member BP",
          expiresAt: "2026-12-11T00:00:00.000Z",
        },
      ],
    ]);

    let adminUserId!: UserId;
    let memberUserId!: UserId;
    let workspaceId!: WorkspaceId;
    let projectId!: ProjectId;
    let taskId!: TaskPublicId;
    let secondaryTaskId!: TaskPublicId;
    let statusId!: string;
    let sectionId!: string;
    let invitationId!: string;

    await db.uow.run(async (repos) => {
      const createdAt = clock.now().toISOString();
      const admin = await repos.users.create({
        id: idGenerator.next("usr"),
        email: "admin-bp@example.com",
        displayName: "Admin BP",
        isInstanceAdmin: true,
        createdAt,
      });
      adminUserId = admin.id;
      await repos.users.linkAuthIdentity({
        authProvider: "oidc-test",
        authSubject: adminSub,
        userId: admin.id,
        createdAt,
      });

      const member = await repos.users.create({
        id: idGenerator.next("usr"),
        email: "member-bp@example.com",
        displayName: "Member BP",
        isInstanceAdmin: false,
        createdAt,
      });
      memberUserId = member.id;
      await repos.users.linkAuthIdentity({
        authProvider: "oidc-test",
        authSubject: memberSub,
        userId: member.id,
        createdAt,
      });

      const ws = await repos.workspaces.create({
        id: idGenerator.next("wks"),
        slug: "bp-ws",
        name: "Backpressure Workspace",
        createdAt,
      });
      workspaceId = ws.id;
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId: ws.id,
        userId: admin.id,
        role: "admin",
        createdAt,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId: ws.id,
        userId: member.id,
        role: "member",
        createdAt,
      });

      const prj = await repos.projects.create({
        id: idGenerator.next("prj"),
        workspaceId: ws.id,
        kind: "general",
        visibility: "workspace",
        name: "BP Project",
        description: "",
        createdAt,
      });
      projectId = prj.id;
      const st = await repos.statuses.create({
        id: idGenerator.next("sts"),
        workspaceId: ws.id,
        projectId: prj.id,
        name: "Todo",
        category: "todo",
        position: 1,
        createdAt,
      });
      statusId = st.id;
      const sec = await repos.sections.create({
        id: idGenerator.next("sec"),
        workspaceId: ws.id,
        projectId: prj.id,
        name: "Backlog Section",
        sortOrder: "0001",
        createdBy: admin.id,
        createdAt,
      });
      sectionId = sec.id;

      const t1 = await repos.tasks.create({
        id: idGenerator.next("tsk"),
        workspaceId: ws.id,
        projectId: prj.id,
        parentTaskId: null,
        taskKind: "task",
        title: "Keep Editable Task",
        description: "",
        statusId: st.id,
        sectionId: sec.id,
        assigneeId: member.id,
        createdBy: admin.id,
        dueOn: null,
        position: 1,
        createdAt,
      });
      taskId = t1.id;

      const t2 = await repos.tasks.create({
        id: idGenerator.next("tsk"),
        workspaceId: ws.id,
        projectId: prj.id,
        parentTaskId: null,
        taskKind: "task",
        title: "Protected Delete Target",
        description: "",
        statusId: st.id,
        sectionId: sec.id,
        assigneeId: member.id,
        createdBy: admin.id,
        dueOn: null,
        position: 2,
        createdAt,
      });
      secondaryTaskId = t2.id;

      const inv = await repos.workspaceInvitations.create({
        id: idGenerator.next("inv"),
        workspaceId: ws.id,
        email: "pending-invite@example.com",
        role: "member",
        invitedBy: admin.id,
        tokenHash: "bp-test-invite-hash",
        expiresAt: "2026-12-20T00:00:00.000Z",
        createdAt,
      });
      invitationId = inv.id;
    });

    const httpServer: HttpServer = createServer();
    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolveClose, rejectClose) => {
          httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
        }),
    );
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to bind server");
    }
    const baseURL = `http://127.0.0.1:${addr.port}`;
    const mcpResource = `${baseURL}/mcp`;

    let authHandlerCalls = 0;
    const auth = createHeaderSessionAuth(sessions, mcpResource, () => {
      authHandlerCalls += 1;
    });
    const policy = resolveAuditBackpressurePolicyFromEnv({
      PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
      PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "5",
      PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS: "600",
      PROOD_AUDIT_BACKPRESSURE_MAX_FAILED: "2",
      PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "0",
      PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS: "42",
    });
    const auditBackpressure = createAuditBackpressureGuard({
      uow: db.uow,
      clock,
      policy,
    });

    const storageDir = mkdtempSync(join(tmpdir(), "prood-bp-att-"));
    cleanups.push(async () => rmSync(storageDir, { recursive: true, force: true }));

    const knowledgeUseCases = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      auditBackpressure,
    });

    await grantTestClient(db.uow, "cli_test_backpressure");
    const mcpHandler = createProodMcpServer({
      resource: mcpResource,
      tokenVerifier: auth,
      uow: db.uow,
      idGenerator,
      clock,
      auditBackpressure,
      knowledgeUseCases,
      trustedOrigins: [baseURL],
    });

    const app = createApp({
      businessAppHttps: true,
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator,
      mcpAuth: auth,
      mcpHandler,
      trustedOrigins: [baseURL],
      auditBackpressure,
      attachmentStorage: createLocalFsAttachmentStorage({ rootDir: storageDir }),
      aiSecretCipher: createAiSecretCipher("prood-bp-test-cipher-key-32-chars!!"),
    });
    httpServer.on("request", createNodeAppListener(app));

    const dispatchedIds: string[] = [];
    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator,
      auditBackpressure,
      auditBackpressurePolicy: policy,
      outboxDispatcher: async (evt) => {
        dispatchedIds.push(evt.eventId);
      },
    });

    const adminHeaders = {
      "x-test-session": "admin-tok",
      "content-type": "application/json",
      origin: baseURL,
    };

    // 1. Healthy below-threshold state permits high-risk ops
    const statusHealthy = await fetch(
      `${baseURL}/api/v1/admin/audit-backpressure`,
      { headers: { "x-test-session": "admin-tok" } },
    );
    expect(statusHealthy.status).toBe(200);
    expect(((await statusHealthy.json()) as AuditBackpressureStatusResponse).active).toBe(
      false,
    );

    const healthyInviteRes = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/invitations`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          email: "invited-signup@example.com",
          role: "member",
        }),
      },
    );
    expect(healthyInviteRes.status).toBe(201);
    const { token: rawInviteToken } = (await healthyInviteRes.json()) as {
      token: string;
    };
    expect(rawInviteToken.length).toBeGreaterThan(0);

    // 2. Non-instance-admin is denied access to /api/v1/admin/audit-backpressure
    const memberStatus = await fetch(
      `${baseURL}/api/v1/admin/audit-backpressure`,
      { headers: { "x-test-session": "member-tok" } },
    );
    expect(memberStatus.status).toBe(403);

    // 3. Seed 5 pending outbox rows to trigger max_pending_exceeded + advance clock 700s to also trigger max_age_exceeded
    const oldTs = new Date(nowMs).toISOString();
    await db.uow.run(async (repos) => {
      for (let i = 0; i < 5; i += 1) {
        await repos.outbox.append({
          id: idGenerator.next("out"),
          eventId: idGenerator.next("evt"),
          schemaVersion: 1,
          workspaceId,
          projectId,
          eventType: "task.updated",
          action: "task.update",
          outcome: "succeeded",
          actorUserId: adminUserId,
          actorType: "user",
          channel: "web",
          targetType: "task",
          targetId: taskId,
          reasonCode: null,
          payload: { workspaceId, projectId, taskId },
          occurredAt: oldTs,
        });
      }
    });
    nowMs += 700_000;

    const countOutboxRows = async () =>
      (await db.kysely.selectFrom("outbox_events").select("id").execute()).length;
    const outboxBeforeBlocked = await countOutboxRows();

    // 4. Category A high-risk HTTP mutations MUST return 503 AUDIT_BACKPRESSURE with Retry-After and touch 0 rows
    const blockedToken = await app.request("/api/integrations/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    expect(blockedToken.status).toBe(503);
    expect(blockedToken.headers.get("retry-after")).toBe("42");
    expect(await blockedToken.json()).toEqual({ error: "temporarily_unavailable" });
    expect(await countOutboxRows()).toBe(outboxBeforeBlocked);
    expect(await db.kysely.selectFrom("business_app_token_limits").select("bucket").execute()).toEqual([]);

    const blockedWsRes = await fetch(`${baseURL}/api/v1/workspaces`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "Blocked Workspace" }),
    });
    expect(blockedWsRes.status).toBe(503);
    expect(blockedWsRes.headers.get("retry-after")).toBe("42");
    expect(blockedWsRes.headers.get("cache-control")).toBe("no-store");
    expect(((await blockedWsRes.json()) as { error: { code: string } }).error.code).toBe(
      "AUDIT_BACKPRESSURE",
    );

    const blockedVisRes = await fetch(`${baseURL}/api/v1/projects/${projectId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({ visibility: "private", expectedVersion: 1 }),
    });
    expect(blockedVisRes.status).toBe(503);
    expect(blockedVisRes.headers.get("retry-after")).toBe("42");

    const blockedArchiveRes = await fetch(
      `${baseURL}/api/v1/projects/${projectId}/archive`,
      { method: "POST", headers: adminHeaders, body: "{}" },
    );
    expect(blockedArchiveRes.status).toBe(503);

    const blockedScheduleRes = await fetch(
      `${baseURL}/api/v1/projects/${projectId}/schedules`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          name: "Blocked Schedule",
          kind: "recurring_task",
          cronExpr: "0 9 * * *",
          config: { title: "Auto", statusId },
        }),
      },
    );
    expect(blockedScheduleRes.status).toBe(503);
    expect(blockedScheduleRes.headers.get("retry-after")).toBe("42");

    const blockedAiRes = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/ai/settings`,
      {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(blockedAiRes.status).toBe(503);

    const blockedBulkRes = await fetch(
      `${baseURL}/api/v1/projects/${projectId}/tasks/bulk`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          action: "delete",
          taskIds: [secondaryTaskId], expectedVersions: { [secondaryTaskId]: 1 },
        }),
      },
    );
    expect(blockedBulkRes.status).toBe(503);

    const blockedDeleteTaskRes = await fetch(
      `${baseURL}/api/v1/tasks/${secondaryTaskId}?expectedVersion=1`,
      {
        method: "DELETE",
        headers: { "x-test-session": "admin-tok", origin: baseURL },
      },
    );
    expect(blockedDeleteTaskRes.status).toBe(503);

    // Thrown AuditBackpressureError from rulePublicationUseCases also yields 503 + Retry-After via app.onError
    const blockedRulePublishRes = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/rules/publish`,
      {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          definition: { id: "bp-rule", revision: 1 },
        }),
      },
    );
    expect(blockedRulePublishRes.status).toBe(503);
    expect(blockedRulePublishRes.headers.get("retry-after")).toBe("42");

    // Invited sign-up MUST fail closed BEFORE Better Auth creates credentials or records auth.failed
    const authCallsBeforeInviteSignup = authHandlerCalls;
    const blockedInvitedSignupRes = await fetch(
      `${baseURL}/api/auth/sign-up/email`,
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: baseURL },
        body: JSON.stringify({
          email: "invited-signup@example.com",
          password: "StrongPassword!123",
          name: "Invited User",
          inviteToken: rawInviteToken,
        }),
      },
    );
    expect(blockedInvitedSignupRes.status).toBe(503);
    expect(blockedInvitedSignupRes.headers.get("retry-after")).toBe("42");
    expect(blockedInvitedSignupRes.headers.get("cache-control")).toBe(
      "no-store",
    );
    expect(
      ((await blockedInvitedSignupRes.json()) as { error: { code: string } })
        .error.code,
    ).toBe("AUDIT_BACKPRESSURE");
    expect(authHandlerCalls).toBe(authCallsBeforeInviteSignup);

    // 5. Category A MCP destructive tool MUST be blocked with 503 AUDIT_BACKPRESSURE
    const mcpClient = new Client({
      name: "prood-bp-mcp-client",
      version: "1.0.0",
    });
    const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
      requestInit: { headers: { authorization: "Bearer admin-tok" } },
    });
    await mcpClient.connect(transport);
    cleanups.push(async () => {
      await transport.close().catch(() => undefined);
    });

    const mcpDeleteSection = await mcpClient.callTool({
      name: "delete_project_section",
      arguments: {
        expectedVersion: 1,
        projectId,
        sectionId,
      },
    });
    expect(mcpDeleteSection.isError).toBe(true);
    const mcpErrJson = JSON.parse(
      (mcpDeleteSection.content as Array<{ text: string }>)[0]!.text,
    ) as { error: { code: string; status: number } };
    expect(mcpErrJson.error.status).toBe(503);
    expect(mcpErrJson.error.code).toBe("AUDIT_BACKPRESSURE");

    // Verify rejected requests did NOT amplify outbox_events or delete/modify blocked targets
    expect(await countOutboxRows()).toBe(outboxBeforeBlocked);
    const checkProject = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/projects/${projectId}`,
      {
        headers: { "x-test-session": "admin-tok" },
      },
    );
    expect(checkProject.status).toBe(200);
    expect(((await checkProject.json()) as ProjectResponse).project.visibility).toBe(
      "workspace",
    );
    const checkSecondaryTask = await fetch(
      `${baseURL}/api/v1/tasks/${secondaryTaskId}`,
      { headers: { "x-test-session": "admin-tok" } },
    );
    expect(checkSecondaryTask.status).toBe(200);

    // 5b. OOO approval delegation & schedules creation must return 503 + Retry-After,
    // while disabling OOO (Category B revocation) stays allowed
    const profileVersion = (await (await fetch(`${baseURL}/api/v1/me/profile`, {
      headers: adminHeaders,
    })).json() as { profile: { updatedAt: string } }).profile.updatedAt;
    const blockedDelegateRes = await fetch(
      `${baseURL}/api/v1/me/out-of-office`,
      {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          expectedUpdatedAt: profileVersion,
          enabled: true,
          workspaceId,
          delegateApprovalsToUserId: memberUserId,
          message: "Out of office",
        }),
      },
    );
    expect(blockedDelegateRes.status).toBe(503);
    expect(blockedDelegateRes.headers.get("retry-after")).toBe("42");

    const allowedDisableOooRes = await fetch(
      `${baseURL}/api/v1/me/out-of-office`,
      {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({
          expectedUpdatedAt: profileVersion,
          enabled: false,
          delegateApprovalsToUserId: null,
        }),
      },
    );
    expect(allowedDisableOooRes.status).toBe(200);

    // Seed a note before backpressure test would also block delete_note: verify Category B create_note then Category A delete_note
    const createdNoteDuringBp = await mcpClient.callTool({
      name: "create_note",
      arguments: { idempotencyKey: "test-retry-0",
        workspaceId,
        title: "BP Temp Note",
      },
    });
    expect(createdNoteDuringBp.isError).not.toBe(true);
    const createdNoteId = (
      JSON.parse(
        (createdNoteDuringBp.content as Array<{ text: string }>)[0]!.text,
      ) as { note: { id: string } }
    ).note.id;
    const mcpDeleteNote = await mcpClient.callTool({
      name: "delete_note",
      arguments: { noteId: createdNoteId, expectedVersion: 1 },
    });
    expect(mcpDeleteNote.isError).toBe(true);
    expect(
      (
        JSON.parse(
          (mcpDeleteNote.content as Array<{ text: string }>)[0]!.text,
        ) as { error: { status: number; code: string } }
      ).error,
    ).toMatchObject({ status: 503, code: "AUDIT_BACKPRESSURE" });

    // 6. Category B ALWAYS-ALLOWED operations MUST succeed during Capacity-Stop
    // 6a. MCP read tools
    const mcpWhoami = await mcpClient.callTool({ name: "whoami", arguments: {} });
    expect(mcpWhoami.isError).not.toBe(true);
    const mcpListTasks = await mcpClient.callTool({
      name: "list_tasks",
      arguments: { projectRef: projectId, workspaceId },
    });
    expect(mcpListTasks.isError).not.toBe(true);

    // 6b. Non-visibility project edit (name/description only) & normal task edit
    const renameProjectRes = await fetch(
      `${baseURL}/api/v1/projects/${projectId}`,
      {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ name: "Renamed Safely During Backpressure", expectedVersion: 1 }),
      },
    );
    expect(renameProjectRes.status).toBe(200);
    const updateTaskRes = await fetch(`${baseURL}/api/v1/tasks/${taskId}`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({
        title: "Updated Safely During Backpressure",
        expectedVersion: 1,
      }),
    });
    expect(updateTaskRes.status).toBe(200);
    expect(((await updateTaskRes.json()) as TaskResponse).task.title).toBe(
      "Updated Safely During Backpressure",
    );

    // 6c. Security containment: revoke invitation & disable user MUST stay operational!
    const revokeInvRes = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/invitations/${invitationId}`,
      {
        method: "DELETE",
        headers: { "x-test-session": "admin-tok", origin: baseURL },
      },
    );
    expect(revokeInvRes.status).toBe(200);

    const disableUserRes = await fetch(
      `${baseURL}/api/v1/workspaces/${workspaceId}/members/${memberUserId}/disable`,
      { method: "POST", headers: adminHeaders, body: "{}" },
    );
    expect(disableUserRes.status).toBe(200);

    // 7. Worker metrics & admin status reflect active Capacity-Stop + reasons + rejectedCount
    const metricsActive = await worker.getMetrics();
    expect(metricsActive.outbox?.backpressureActive).toBe(true);
    expect(metricsActive.outbox?.backpressureReasons).toEqual(
      expect.arrayContaining(["max_pending_exceeded", "max_age_exceeded"]),
    );
    expect((metricsActive.outbox?.oldestUndeliveredAgeSeconds ?? 0) >= 600).toBe(
      true,
    );

    const adminActiveRes = await fetch(
      `${baseURL}/api/v1/admin/audit-backpressure`,
      { headers: { "x-test-session": "admin-tok" } },
    );
    const adminActiveBody =
      (await adminActiveRes.json()) as AuditBackpressureStatusResponse;
    expect(adminActiveBody.active).toBe(true);
    expect(adminActiveBody.rejectedCount).toBeGreaterThanOrEqual(8);

    // 8. Drain backlog via worker -> cache invalidates -> Capacity-Stop clears automatically
    let drained = 0;
    for (let i = 0; i < 5; i += 1) {
      const n = await worker.runOutboxBatchOnce();
      if (n === 0) break;
      drained += n;
    }
    expect(drained).toBeGreaterThanOrEqual(5);
    expect(dispatchedIds.length).toBe(drained);

    const metricsRecovered = await worker.getMetrics();
    expect(metricsRecovered.outbox?.backpressureActive).toBe(false);
    expect(metricsRecovered.outbox?.undelivered).toBe(0);

    const recoveredDeleteRes = await fetch(
      `${baseURL}/api/v1/tasks/${secondaryTaskId}?expectedVersion=1`,
      {
        method: "DELETE",
        headers: { "x-test-session": "admin-tok", origin: baseURL },
      },
    );
    expect(recoveredDeleteRes.status).toBe(200);
  });
});
