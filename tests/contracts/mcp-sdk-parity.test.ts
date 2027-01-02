import { scopeWrites } from "./control-mcp-scope.js";
import { approvalTargets, fieldTargets, noteTargets, guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server as HttpServer,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAttachmentUseCases,
  createRealtimeHub,
  createSystemIdGenerator,
  type McpHttpHandler,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type CreateWorkspaceResponse,
  type CustomFieldDefinitionResponse,
  type DbDriverKind,
  type McpToolErrorPayload,
  type McpWhoamiResponse,
  type ProjectResponse,
} from "@prood/contracts";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import {
  createProodMcpServer,
  MCP_TOOL_CATALOG,
  type ProodMcpServerDeps,
} from "@prood/integration-mcp-sdk";
import { createOtelTelemetry } from "@prood/integration-otel";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  mountWebShellAssets,
} from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb: DbDriverKind =
  process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
const AUTH_SECRET = "prood-mcp-sdk-parity-test-secret-32chars";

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

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-mcp-parity-sqlite-"));
    const db = createSqliteDatabase({ filePath: join(dir, "parity.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return db;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_mcp_par_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await createPostgresSchema(connectionString, schema);
  const db = createPostgresDatabase({ connectionString, schema });
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(connectionString, schema);
  });
  return db;
}

async function signUp(
  baseURL: string,
  db: KyselyBackedDatabaseClient,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: string }> {
  const jar = new CookieJar();
  const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await fetch(`${baseURL}/api/v1/me`, {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: string } };
  if (isInstanceAdmin) {
    await db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", body.user.id)
      .execute();
  }
  return { jar, userId: body.user.id };
}

async function issueOAuthAccessToken(params: {
  db: KyselyBackedDatabaseClient;
  baseURL: string;
  cookieJar: CookieJar;
  scope: string;
  resource: string;
}): Promise<string> {
  const redirectUri = "http://127.0.0.1:49152/callback";
  const asRes = await fetch(
    `${params.baseURL}/.well-known/oauth-authorization-server`,
  );
  expect(asRes.status).toBe(200);
  const asMeta = (await asRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };

  const regRes = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Prood Parity Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: params.scope,
    }),
  });
  expect(regRes.status).toBe(201);
  const clientReg = (await regRes.json()) as { client_id: string };
  await grantTestClient(params.db.uow, clientReg.client_id);

  const { verifier, challenge } = createPkcePair();
  const state = randomBytes(12).toString("hex");
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientReg.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", params.scope);
  authUrl.searchParams.set("resource", params.resource);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const authRes = await fetch(authUrl.toString(), {
    method: "GET",
    headers: {
      accept: "text/html",
      cookie: params.cookieJar.toHeader(),
    },
    redirect: "manual",
  });
  params.cookieJar.updateFrom(authRes);
  let location = authRes.headers.get("location");
  if (authRes.status === 200) {
    const redirectJson = (await authRes.json()) as { url?: string };
    location = redirectJson.url ?? null;
  } else {
    expect(authRes.status).toBe(302);
  }
  expect(location).toBeTruthy();

  const redirectTarget = new URL(location!, params.baseURL);
  let code = redirectTarget.searchParams.get("code");
  if (!code) {
    const oauthQuery = redirectTarget.search.replace(/^\?/, "");
    const consentRes = await fetch(`${params.baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: params.baseURL,
        cookie: params.cookieJar.toHeader(),
      },
      body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
    });
    expect(consentRes.status).toBe(200);
    const consentJson = (await consentRes.json()) as { url: string };
    code = new URL(consentJson.url).searchParams.get("code");
  }
  expect(code).toBeTruthy();

  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: redirectUri,
      client_id: clientReg.client_id,
      code_verifier: verifier,
      resource: params.resource,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

async function connectMcpClient(
  mcpResource: string,
  accessToken: string,
): Promise<Client> {
  const client = new Client({
    name: "parity-e2e-client",
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
    requestInit: {
      headers: {
        authorization: `Bearer ${accessToken}`,
        origin: new URL(mcpResource).origin,
      },
    },
  });
  await client.connect(transport);
  cleanups.push(async () => {
    await client.close();
  });
  return client;
}

function parseToolText<T>(result: {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}): T {
  const text = result.content?.[0]?.text ?? "";
  return JSON.parse(text) as T;
}

async function startParityServer(
  factory: (deps: ProodMcpServerDeps) => McpHttpHandler,
) {
  const db = await createIsolatedDb();
  await db.migrate();
  await enableExampleDomainSignups(db);

  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", resolveListen);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolveClose, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolveClose()));
      }),
  );

  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral TCP port");
  }
  const baseURL = `http://127.0.0.1:${addr.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const clock = { now: () => new Date() };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL,
    trustedOrigins: [baseURL],
    mcpResource,
  });

  const attDir = mkdtempSync(join(tmpdir(), "prood-mcp-parity-att-"));
  cleanups.push(async () => rmSync(attDir, { recursive: true, force: true }));
  const attachmentStorage = createLocalFsAttachmentStorage({ rootDir: attDir });
  const knowledgeUseCases = createKnowledgeUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });
  const attachmentUseCases = createAttachmentUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    storage: attachmentStorage,
  });

  const mcpHandler = factory({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
    knowledgeUseCases,
    attachmentUseCases,
    trustedOrigins: [baseURL],
  });
  cleanups.push(async () => {
    await mcpHandler.close?.();
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    authzEvaluator,
    attachmentStorage,
    realtimeHub,
    trustedOrigins: [baseURL],
  });
  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  return { db, baseURL, mcpResource, authzEvaluator };
}

describe(`Stage 5C PR 42b — Official MCP SDK Production Contracts & OTel Telemetry (${targetDb})`, () => {
  it("exposes all 76 Tool Registry definitions via listTools() with matching metadata and JSON Schema shapes", async () => {
    const srv = await startParityServer(createProodMcpServer);

    const admin = await signUp(
      srv.baseURL,
      srv.db,
      "catalog@example.com",
      "Catalog Admin",
    );

    const tok = await issueOAuthAccessToken({
      db: srv.db,
      baseURL: srv.baseURL,
      cookieJar: admin.jar,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
      resource: srv.mcpResource,
    });

    const client = await connectMcpClient(srv.mcpResource, tok);
    const toolsRes = await client.listTools();

    expect(toolsRes.tools).toHaveLength(76);
    expect(toolsRes.tools.map((t) => t.name)).toEqual(
      MCP_TOOL_CATALOG.map((m) => m.name),
    );

    for (let i = 0; i < toolsRes.tools.length; i += 1) {
      const listed = toolsRes.tools[i]!;
      const catalogEntry = MCP_TOOL_CATALOG[i]!;
      expect(listed.name).toBe(catalogEntry.name);
      expect(listed.description).toBe(catalogEntry.description);
      expect(listed.annotations?.readOnlyHint).toBe(
        catalogEntry.annotations.readOnlyHint,
      );
      expect(listed.annotations?.title).toBe(catalogEntry.annotations.title);
      expect(listed.inputSchema.type).toBe("object");
    }
  });

  describe("Execution with real OAuth 2.1 client, AccessKit dual & official SDK validation", () => {
    it("executes work, knowledge, custom-field, profile/OOO flows and enforces authz/validation denials", async () => {
      const srv = await startParityServer(createProodMcpServer);

      const admin = await signUp(
        srv.baseURL,
        srv.db,
        "admin@example.com",
        "Admin User",
        true,
      );
        const viewer = await signUp(
          srv.baseURL,
          srv.db,
          "viewer@example.com",
          "Viewer User",
        );
        const outsider = await signUp(
          srv.baseURL,
          srv.db,
          "outsider@example.com",
          "Outsider User",
        );

        // Seed workspace + open Dev project + private project via HTTP
        const wsRes = await fetch(`${srv.baseURL}/api/v1/workspaces`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: srv.baseURL,
            cookie: admin.jar.toHeader(),
          },
          body: JSON.stringify({ name: "Parity WS", slug: "parity-ws" }),
        });
        expect(wsRes.status).toBe(201);
        const wsId = ((await wsRes.json()) as CreateWorkspaceResponse)
          .workspace.id;

        const addViewer = await fetch(
          `${srv.baseURL}/api/v1/workspaces/${wsId}/members`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({ userId: viewer.userId, role: "viewer" }),
          },
        );
        expect(addViewer.status).toBe(201);

        const wsSettings = await fetch(
          `${srv.baseURL}/api/v1/workspaces/${wsId}/settings`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({
              expectedUpdatedAt: (await (await fetch(`${srv.baseURL}/api/v1/workspaces/${wsId}/settings`, {
                headers: { cookie: admin.jar.toHeader() },
              })).json() as {settings: {updatedAt: string}}).settings.updatedAt,
              devProjectsEnabled: true,
            }),
          },
        );
        expect(wsSettings.status).toBe(200);

        const pubPrjRes = await fetch(
          `${srv.baseURL}/api/v1/workspaces/${wsId}/projects`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({
              name: "Core Dev",
              kind: "general",
              visibility: "workspace",
            }),
          },
        );
        const pubPrj = ((await pubPrjRes.json()) as ProjectResponse).project;

        const devEnable = await fetch(
          `${srv.baseURL}/api/v1/projects/${pubPrj.id}/dev-settings/enable`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({ prefix: "PRD" }),
          },
        );
        expect(devEnable.status).toBe(200);

        const privPrjRes = await fetch(
          `${srv.baseURL}/api/v1/workspaces/${wsId}/projects`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({
              name: "Private Vault",
              kind: "general",
              visibility: "private",
            }),
          },
        );
        const privPrj = ((await privPrjRes.json()) as ProjectResponse).project;

        // Issue real OAuth tokens for admin, viewer, outsider
        const fullScope = `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`;
        const [adminTok, viewerTok, outsiderTok] = await Promise.all([
          issueOAuthAccessToken({
            db: srv.db,
            baseURL: srv.baseURL,
            cookieJar: admin.jar,
            scope: fullScope,
            resource: srv.mcpResource,
          }),
          issueOAuthAccessToken({
            db: srv.db,
            baseURL: srv.baseURL,
            cookieJar: viewer.jar,
            scope: fullScope,
            resource: srv.mcpResource,
          }),
          issueOAuthAccessToken({
            db: srv.db,
            baseURL: srv.baseURL,
            cookieJar: outsider.jar,
            scope: fullScope,
            resource: srv.mcpResource,
          }),
        ]);

        const adminClient = await connectMcpClient(srv.mcpResource, adminTok);
        const viewerClient = await connectMcpClient(srv.mcpResource, viewerTok);
        const outsiderClient = await connectMcpClient(
          srv.mcpResource,
          outsiderTok,
        );

        const reader = await connectMcpClient(srv.mcpResource, await issueOAuthAccessToken({
          db: srv.db, baseURL: srv.baseURL, cookieJar: admin.jar,
          scope: MCP_READ_SCOPE, resource: srv.mcpResource,
        }));
        expect((await reader.callTool({ name: "whoami", arguments: {} })).isError).not.toBe(true);
        expect(new Set(scopeWrites).size).toBe(35);
        for (const name of scopeWrites) {
          const meta = MCP_TOOL_CATALOG.find(tool => tool.name === name);
          expect(meta?.requiredScopes, name).toContain(MCP_WRITE_SCOPE);
          // Scope checks precede argument validation and business dispatch.
          await expect(reader.callTool({ name, arguments: {} }), name).rejects.toMatchObject({
            code: 403, message: expect.stringContaining("insufficient_scope"),
          });
        }

        // 1. Positive parity flows
        const whoamiRes = await adminClient.callTool({
          name: "whoami",
          arguments: {},
        });
        expect(whoamiRes.isError).not.toBe(true);
        const whoamiJson = parseToolText<McpWhoamiResponse>(whoamiRes as never);
        expect(whoamiJson.contractVersion).toBe(CONTRACT_VERSION);
        expect(whoamiJson.userId).toBe(admin.userId);

        const created1 = await adminClient.callTool({
          name: "create_task",
          arguments: {
            projectRef: "PRD",
            title: "SDK Parity Task",
            idempotencyKey: "par-create-1",
            workspaceId: wsId,
          },
        });
        expect(created1.isError).not.toBe(true);
        const createdTask = parseToolText<{ task: { id: string; issueKey: string } }>(
          created1 as never,
        ).task;
        expect(createdTask.issueKey).toBe("PRD-1");

        // Idempotent replay returns same task without incrementing issue key
        const createdReplay = await adminClient.callTool({
          name: "create_task",
          arguments: {
            projectRef: "PRD",
            title: "SDK Parity Task",
            idempotencyKey: "par-create-1",
            workspaceId: wsId,
          },
        });
        expect(
          parseToolText<{ task: { id: string } }>(createdReplay as never).task.id,
        ).toBe(createdTask.id);

        const started = await adminClient.callTool({
          name: "start_task",
          arguments: { taskRef: "PRD-1", workspaceId: wsId },
        });
        expect(started.isError).not.toBe(true);
        expect(
          parseToolText<{ branchName: string }>(started as never).branchName,
        ).toContain("prd-1");

        const commentCall = {
          name: "create_task_comment",
          arguments: {
            taskRef: createdTask.id,
            body: "Verified via MCP",
            idempotencyKey: "par-cmt-1",
          },
        };
        const comment = await adminClient.callTool(commentCall);
        expect(comment.isError).not.toBe(true);
        const checkComment = await guardRejectedWrite(srv.db, ["task_comments"]);
        await expect(reader.callTool(commentCall)).rejects.toMatchObject({
          code: 403, message: expect.stringContaining("insufficient_scope"),
        });
        await checkComment();

        const note = await adminClient.callTool({
          name: "create_note",
          arguments: {
            workspaceId: wsId,
            projectId: pubPrj.id,
            title: "Parity Note",
            idempotencyKey: "par-note-1",
          },
        });
        expect(note.isError).not.toBe(true);

        const invalidField = await adminClient.callTool({
          name: "create_custom_field",
          arguments: {
            projectId: pubPrj.id, name: "Component", fieldType: "single_select",
            options: [{ label: "One" }, { label: "Two", typo: "private-value" }],
          },
        });
        expect(invalidField.isError).toBe(true);
        expect(JSON.stringify(invalidField)).not.toContain("private-value");

        const cf = await adminClient.callTool({
          name: "create_custom_field",
          arguments: {
            projectId: pubPrj.id,
            name: "Component",
            fieldType: "text",
          },
        });
        expect(cf.isError).not.toBe(true);
        const cfId = parseToolText<CustomFieldDefinitionResponse>(cf as never).field.id;

        const invalidValues = await adminClient.callTool({
          name: "set_task_custom_fields",
          arguments: {
            taskRef: createdTask.id,
            expectedTaskVersion: parseToolText<{ task: {version: number} }>(started as never).task.version,
            values: { [cfId]: "not applied", typo: "private-value" },
          },
        });
        expect(invalidValues.isError).toBe(true);
        expect(JSON.stringify(invalidValues)).not.toContain("private-value");
        const setCf = await adminClient.callTool({
          name: "set_task_custom_fields",
          arguments: {
            taskRef: createdTask.id,
            expectedTaskVersion: parseToolText<{ task: {version: number} }>(started as never).task.version,
            values: { [cfId]: "mcp-sdk" },
          },
        });
        expect(setCf.isError).not.toBe(true);

        for (const [name, args] of [
          ["create_note", { workspaceId: wsId, projectId: pubPrj.id, title: "Parity Note", idempotencyKey: "par-note-1" }],
          ["create_custom_field", { projectId: pubPrj.id, name: "Component", fieldType: "text" }],
          ["set_task_custom_fields", { taskRef: createdTask.id,
            expectedTaskVersion: parseToolText<{ taskVersion: number }>(setCf as never).taskVersion,
            values: { [cfId]: "mcp-sdk" } }],
        ] as const) {
          const checkDenied = await guardRejectedWrite(srv.db, [...fieldTargets, ...noteTargets],
            name === "set_task_custom_fields" ? {
              workspace_id: wsId, event_type: "task.custom_fields.update", actor_user_id: viewer.userId,
              channel: "mcp", target_id: createdTask.id, reason_code: "FORBIDDEN",
            } : name === "create_custom_field" ? {
              workspace_id: wsId, event_type: "project.custom_field.create", actor_user_id: viewer.userId,
              channel: "mcp", target_id: pubPrj.id, reason_code: "FORBIDDEN",
            } : undefined);
          const denied = await viewerClient.callTool({ name, arguments: args });
          expect(denied.isError, name).toBe(true);
          expect(parseToolText<McpToolErrorPayload>(denied as never).error.status, name).toBe(403);
          await checkDenied();
        }

        const fieldAudit = await srv.db.kysely.selectFrom("outbox_events")
          .select(["actor_user_id", "target_id", "outcome", "reason_code"])
          .where("event_type", "=", "task.custom_fields.update").where("channel", "=", "mcp")
          .where("workspace_id", "=", wsId).execute();
        expect(fieldAudit).toEqual([{ actor_user_id: viewer.userId, target_id: createdTask.id,
          outcome: "denied", reason_code: "FORBIDDEN" }]);

        const profile = await adminClient.callTool({
          name: "get_my_profile",
          arguments: { workspaceId: wsId },
        });
        expect(profile.isError).not.toBe(true);

        const att = await adminClient.callTool({
          name: "list_attachments",
          arguments: { ownerType: "task", ownerId: createdTask.id },
        });
        expect(att.isError).not.toBe(true);

        // Compare the same resources for a permitted actor and a non-member.
        for (const [name, args, expected] of [
          ["list_project_cycles", { projectId: pubPrj.id }, { projectId: pubPrj.id, cycles: [] }],
          ["find_similar_tasks", { taskRef: createdTask.id }, { items: expect.any(Array) }],
        ] as const) {
          const allowed = await adminClient.callTool({ name, arguments: args });
          expect(allowed.isError).not.toBe(true);
          expect(parseToolText(allowed as never)).toMatchObject(expected);
          const denied = await outsiderClient.callTool({ name, arguments: args });
          expect(denied.isError).toBe(true);
          expect(parseToolText<McpToolErrorPayload>(denied as never).error.status).toBe(404);
        }
        for (const preview of ["clone-preview", "template-preview"]) {
          const path = srv.baseURL + "/api/v1/projects/" + privPrj.id + "/" + preview;
          const allowed = await fetch(path, { headers: { cookie: admin.jar.toHeader() } });
          expect(allowed.status, preview).toBe(200);
          await allowed.json();
          const denied = await fetch(path, { headers: { cookie: outsider.jar.toHeader() } });
          expect(denied.status, preview).toBe(404);
          expect(await denied.text()).not.toContain("Private Vault");
        }

        // 2. Negative authorization parity: Viewer write -> 403 FORBIDDEN; Outsider private project -> 404 NOT_FOUND
        const unchanged = await guardRejectedWrite(srv.db, taskTargets, {
          workspace_id: wsId, event_type: "task.create.denied", actor_user_id: viewer.userId,
          channel: "mcp", target_id: pubPrj.id, reason_code: "FORBIDDEN",
        });
        const viewerWrite = await viewerClient.callTool({
          name: "create_task",
          arguments: {
            projectRef: pubPrj.id,
            title: "Viewer Denied",
            idempotencyKey: "par-viewer-deny",
          },
        });
        expect(viewerWrite.isError).toBe(true);
        const viewerErr = parseToolText<McpToolErrorPayload>(viewerWrite as never);
        expect(viewerErr.error.status).toBe(403);
        expect(viewerErr.error.code).toBe("FORBIDDEN");

        await unchanged();
        const taskAudit = await srv.db.kysely.selectFrom("outbox_events")
          .select(["event_type", "actor_user_id", "target_id", "reason_code", "outcome"])
          .where("workspace_id", "=", wsId).where("channel", "=", "mcp")
          .where("event_type", "in", ["task.created", "task.create.denied"]).execute();
        expect(taskAudit.filter(row => row.target_id === createdTask.id)).toEqual([{
          event_type: "task.created", actor_user_id: admin.userId, target_id: createdTask.id,
          outcome: "succeeded", reason_code: null,
        }]);
        expect(taskAudit.filter(row => row.actor_user_id === viewer.userId)).toEqual([{
          event_type: "task.create.denied", actor_user_id: viewer.userId, target_id: pubPrj.id,
          outcome: "denied", reason_code: "FORBIDDEN",
        }]);
        const permittedRead = await adminClient.callTool({
          name: "get_project", arguments: { projectRef: privPrj.id },
        });
        expect(permittedRead.isError).not.toBe(true);
        expect(parseToolText<{ project: { id: string } }>(permittedRead as never).project.id).toBe(privPrj.id);
        const outsiderRead = await outsiderClient.callTool({
          name: "get_project",
          arguments: { projectRef: privPrj.id },
        });
        expect(outsiderRead.isError).toBe(true);
        const outsiderErr = parseToolText<McpToolErrorPayload>(
          outsiderRead as never,
        );
        expect(outsiderErr.error.status).toBe(404);
        expect(outsiderErr.error.code).toBe("NOT_FOUND");

        // 3. Invalid `.strict()` schema input rejected (unexpected unknown property)
        let invalidOutcome: "tool-error" | "rpc-error" | "ok" = "ok";
        let invalidDetail = "";
        try {
          const res = await adminClient.callTool({
            name: "list_project_views",
            arguments: {
              projectId: pubPrj.id,
              unexpectedUnknownField: "should-reject",
            } as never,
          });
          if (res.isError) {
            invalidOutcome = "tool-error";
            const items = Array.isArray(res.content) ? res.content : [];
            invalidDetail = (items[0] as { text?: string } | undefined)?.text ?? "";
          }
        } catch (err) {
          invalidOutcome = "rpc-error";
          invalidDetail = err instanceof Error ? err.message : String(err);
        }
        expect(invalidOutcome).toBe("tool-error");
        expect(invalidDetail).toContain(
          "MCP error -32602: Input validation error: Invalid arguments for tool list_project_views:",
        );
        expect(invalidDetail).toContain("unexpectedUnknownField");

        // 5N-15e: valid write scope, existing records, no workspace membership.
        const projectId = pubPrj.id;
        const workspaceId = wsId;
        const sql = srv.db.kysely;
        const seed = async (path: string, body: object, method = "POST") => {
          const res = await fetch(srv.baseURL + "/api/v1" + path, {
            method, headers: { "content-type": "application/json", origin: srv.baseURL, cookie: admin.jar.toHeader() },
            body: JSON.stringify(body),
          });
          expect(res.status, path).toBeLessThan(300);
          return res.json();
        };
        const seedTask = async (title: string, extra = {}) =>
          ((await seed("/projects/" + projectId + "/tasks", { title, idempotencyKey: "seed-" + title, ...extra })) as { task: { id: string; version: number } }).task;
        const pending = await seedTask("Pending", { triageState: "pending" });
        const approvalTask = await seedTask("Approval", { assigneeId: viewer.userId });
        const discarded = await seedTask("Trash");
        await seed("/tasks/" + discarded.id + "?expectedVersion=" + discarded.version, {}, "DELETE");
        await seed("/workspaces/" + wsId + "/project-templates", { name: "Template", sourceProjectId: projectId, includeTasks: false });
        const prepare = async (name: string, args: Record<string, unknown>) => {
          const res = await adminClient.callTool({ name, arguments: args });
          expect(res.isError, name).not.toBe(true);
        };
        const taskRef = createdTask.id;
        await prepare("create_project_section", { projectId, name: "First", idempotencyKey: "section-a" });
        await prepare("create_project_section", { projectId, name: "Second", idempotencyKey: "section-b" });
        await prepare("create_project_cycle", { projectId, name: "Cycle", startsOn: "2026-12-01", endsOn: "2026-12-14", status: "active" });
        await prepare("create_portfolio", { workspaceId, name: "Test" });
        await prepare("request_task_approval", { taskRef: approvalTask.id, approverUserId: admin.userId, idempotencyKey: "approval-a" });
        await prepare("upsert_task_recurrence", { taskRef, frequency: "daily" });
        const template = await sql.selectFrom("project_templates").select("id").executeTakeFirstOrThrow();
        const cycle = await sql.selectFrom("project_cycles").selectAll().executeTakeFirstOrThrow();
        const section = await sql.selectFrom("project_sections").selectAll().where("name", "=", "First").executeTakeFirstOrThrow();
        const anchor = await sql.selectFrom("project_sections").selectAll().where("name", "=", "Second").executeTakeFirstOrThrow();
        const portfolio = await sql.selectFrom("portfolios").selectAll().executeTakeFirstOrThrow();
        const approval = await sql.selectFrom("task_approvals").selectAll().executeTakeFirstOrThrow();
        const inbox = await sql.selectFrom("inbox_items").select("id").executeTakeFirstOrThrow();
        const recurrence = await sql.selectFrom("task_recurrences").selectAll().executeTakeFirstOrThrow();
        const commentRow = await sql.selectFrom("task_comments").selectAll().where("task_id", "=", taskRef).executeTakeFirstOrThrow();
        const taskRow = await sql.selectFrom("tasks").select("version").where("id", "=", taskRef).executeTakeFirstOrThrow();
        const projectRow = await sql.selectFrom("projects").select("version").where("id", "=", projectId).executeTakeFirstOrThrow();
        const field = await sql.selectFrom("custom_field_definitions").select("version").where("id", "=", cfId).executeTakeFirstOrThrow();
        const sectionArgs = { projectId, sectionId: section.id, expectedVersion: section.version };
        const commentArgs = { taskRef, commentId: commentRow.id, expectedVersion: commentRow.version };
        const recurrenceArgs = { taskRef, expectedRecurrenceId: recurrence.id, expectedVersion: recurrence.version };
        const deniedWrites: [string, Record<string, unknown>, number, string?, string?][] = [
          ["apply_project_template", { workspaceId, templateId: template.id, name: "Copy" }, 403],
          ["complete_project_cycle", { projectId, cycleId: cycle.id, expectedVersion: cycle.version }, 404],
          ["complete_task", { taskRef, expectedVersion: taskRow.version }, 404, "task.update.denied", taskRef],
          ["create_portfolio", { workspaceId, name: "Another" }, 404],
          ["create_project_cycle", { projectId, name: "Next", startsOn: "2027-01-01", endsOn: "2027-01-14" }, 404],
          ["decide_task_approval", { taskRef: approvalTask.id, approvalId: approval.id, expectedVersion: approval.version, decision: "approved" }, 404, "task.approval.decide.denied", approvalTask.id],
          ["decide_triage_task", { projectId, taskId: pending.id, expectedVersion: pending.version, decision: "accept" }, 404],
          ["delete_project_section", sectionArgs, 404, "project.section.delete.denied", section.id],
          ["delete_task_comment", commentArgs, 404, "task.comment.delete.denied", taskRef],
          ["delete_task_recurrence", recurrenceArgs, 404],
          ["mark_inbox_read", { workspaceId, inboxItemId: inbox.id }, 403],
          ["move_task", { taskRef, projectId, expectedVersion: taskRow.version }, 404, "task.update.denied", taskRef],
          ["reorder_project_section", { ...sectionArgs, afterSectionId: anchor.id, expectedAfterVersion: anchor.version }, 404, "project.section.reorder.denied", section.id],
          ["restore_trash_item", { workspaceId, itemType: "task", itemId: discarded.id }, 403],
          ["set_portfolio_projects", { workspaceId, portfolioId: portfolio.id, expectedVersion: portfolio.version, projectIds: [projectId] }, 404],
          ["update_custom_field", { projectId, fieldId: cfId, expectedVersion: field.version, name: "Label" }, 404],
          ["update_project", { projectId, expectedVersion: projectRow.version, name: "Other" }, 404, "project.update.denied", projectId],
          ["update_project_section", { ...sectionArgs, name: "Other" }, 404, "project.section.update.denied", section.id],
          ["update_task", { taskId: taskRef, expectedVersion: taskRow.version, description: "Other" }, 404, "task.update.denied", taskRef],
          ["update_task_comment", { ...commentArgs, body: "Other" }, 404, "task.comment.update.denied", taskRef],
          ["upsert_task_recurrence", { ...recurrenceArgs, frequency: "daily", interval: 2 }, 404],
          ["upsert_user_capacity", { workspaceId, userId: admin.userId, weeklyCapacityTasks: 8, weeklyCapacityHours: 40 }, 404],
        ];
        const denialTargets = [
          ...fieldTargets, ...approvalTargets, "projects", "project_memberships", "project_sections", "project_cycles",
          "task_comments", "task_comment_reactions", "portfolios", "portfolio_projects", "user_capacities",
          "project_templates", "project_template_versions", "issue_key_counters",
        ] as const;
        for (const [name, args, status, event, target] of deniedWrites) {
          const verify = await guardRejectedWrite(srv.db, denialTargets, event ? {
            workspace_id: wsId, actor_user_id: outsider.userId, channel: "mcp",
            target_id: target!, reason_code: "FORBIDDEN", event_type: event,
          } : null);
          const result = await outsiderClient.callTool({ name, arguments: args });
          expect(result.isError, name).toBe(true);
          expect(parseToolText<McpToolErrorPayload>(result as never).error.status, name).toBe(status);
          await verify();
        }

        const memberDenials: [string, string, string, string][] = [
          ["restore_trash_item", "task.restore.denied", "task.restore", discarded.id],
          ["complete_project_cycle", "project.cycle.complete.denied", "project.cycle.complete", projectId],
          ["create_portfolio", "portfolio.create", "portfolio.create", wsId],
          ["create_project_cycle", "project.cycle.create.denied", "project.cycle.create", projectId],
          ["decide_triage_task", "task.triage.decide.denied", "task.triage.decide", projectId],
          ["delete_task_recurrence", "task_recurrence.denied", "task_recurrence.delete", taskRef],
          ["set_portfolio_projects", "portfolio.projects.update", "portfolio.projects.update", portfolio.id],
          ["upsert_task_recurrence", "task_recurrence.denied", "task_recurrence.upsert", taskRef],
          ["apply_project_template", "project.create.denied", "project.create", wsId],
          ["update_custom_field", "project.custom_field.update", "project.custom_field.update", projectId],
          ["upsert_user_capacity", "user_capacity.update", "user_capacity.update", wsId],
        ];
        for (const [name, event, action, target] of memberDenials) {
          const [, args] = deniedWrites.find(([operation]) => operation === name)!;
          const verify = await guardRejectedWrite(srv.db, denialTargets, {
            workspace_id: wsId, actor_user_id: viewer.userId, channel: "mcp",
            target_id: target, reason_code: "FORBIDDEN", event_type: event,
          }, action);
          const result = await viewerClient.callTool({ name, arguments: args });
          expect(result.isError, name).toBe(true);
          expect(parseToolText<McpToolErrorPayload>(result as never).error.status, name).toBe(403);
          await verify();
        }

        // 4. Disabled user rejected at /mcp boundary (401 invalid_token)
        const disableRes = await fetch(
          `${srv.baseURL}/api/v1/workspaces/${wsId}/members/${viewer.userId}/disable`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: srv.baseURL,
              cookie: admin.jar.toHeader(),
            },
            body: JSON.stringify({}),
          },
        );
        expect(disableRes.status).toBe(200);
        const disabledCallRes = await fetch(srv.mcpResource, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            origin: srv.baseURL,
            authorization: `Bearer ${viewerTok}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 99,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "disabled-probe", version: "1.0.0" },
            },
          }),
        });
        expect(disabledCallRes.status).toBe(401);

        // 5. AccessKit dual mode had zero mismatches & zero errors
        const akStats = srv.authzEvaluator.getStatus().stats;
        expect(akStats.evaluated).toBeGreaterThan(0);
        expect(akStats.mismatches).toBe(0);
        expect(akStats.errors).toBe(0);
    });
  });

  it("emits OTLP traces across success, authz denial, exception redaction, validation error, and DELETE /mcp without secret leakage", async () => {
    interface RawOtlpAttr {
      key: string;
      value: {
        stringValue?: string;
        intValue?: string;
        doubleValue?: number;
        boolValue?: boolean;
      };
    }
    interface RawOtlpSpan {
      traceId: string;
      spanId: string;
      parentSpanId?: string;
      name: string;
      kind: number;
      startTimeUnixNano: string;
      endTimeUnixNano: string;
      attributes: RawOtlpAttr[];
      status: { code: number; message?: string };
    }
    interface RawTracePayload {
      resourceSpans?: Array<{
        scopeSpans?: Array<{ spans?: RawOtlpSpan[] }>;
      }>;
    }

    const attrMap = (span: RawOtlpSpan) => {
      const out: Record<string, string | number | boolean> = {};
      for (const a of span.attributes) {
        if (a.value.stringValue !== undefined) out[a.key] = a.value.stringValue;
        else if (a.value.intValue !== undefined) out[a.key] = Number(a.value.intValue);
        else if (a.value.doubleValue !== undefined) out[a.key] = a.value.doubleValue;
        else if (a.value.boolValue !== undefined) out[a.key] = a.value.boolValue;
      }
      return out;
    };

    const db = await createIsolatedDb();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const recordedPayloads: Array<{ url: string; rawJson: string; body: RawTracePayload }> = [];
    const collector = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawJson = Buffer.concat(chunks).toString("utf8");
        try {
          recordedPayloads.push({
            url: req.url ?? "/",
            rawJson,
            body: JSON.parse(rawJson) as RawTracePayload,
          });
        } catch {
          // ignore
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ partialSuccess: {} }));
      });
    });
    await new Promise<void>((resolveListen) => collector.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(() => new Promise<void>((r) => collector.close(() => r())));
    const collectorPort = (collector.address() as { port: number }).port;

    const telemetry = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-mcp-otel-contract",
      tracesEndpoint: `http://127.0.0.1:${collectorPort}/v1/traces`,
      metricsEndpoint: `http://127.0.0.1:${collectorPort}/v1/metrics`,
      exportIntervalMs: 60_000,
      sampleRate: 1,
    });
    cleanups.push(() => telemetry.shutdown!());

    const httpServer: HttpServer = createServer();
    await new Promise<void>((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(
      () =>
        new Promise<void>((resolveClose, reject) =>
          httpServer.close((err) => (err ? reject(err) : resolveClose())),
        ),
    );
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected ephemeral TCP port");
    }
    const baseURL = `http://127.0.0.1:${addr.port}`;
    const mcpResource = `${baseURL}/mcp`;
    const clock = { now: () => new Date() };
    const idGenerator = createSystemIdGenerator();
    const realtimeHub = createRealtimeHub();
    const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

    let failOnUowRunCountdown = 0;
    const wrappedUow: typeof db.uow = {
      run: (fn) => {
        if (failOnUowRunCountdown > 0) {
          failOnUowRunCountdown -= 1;
          if (failOnUowRunCountdown === 0) {
            return Promise.reject(
              new Error(
                "unexpected db crash Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.err-canary sk-err-secret-1234567890 bob@example.com",
              ),
            );
          }
        }
        return db.uow.run(fn);
      },
    };

    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL,
      trustedOrigins: [baseURL],
      mcpResource,
    });
    const attDir = mkdtempSync(join(tmpdir(), "prood-mcp-otel-att-"));
    cleanups.push(async () => rmSync(attDir, { recursive: true, force: true }));
    const attachmentStorage = createLocalFsAttachmentStorage({ rootDir: attDir });
    const knowledgeUseCases = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
    });
    const attachmentUseCases = createAttachmentUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      storage: attachmentStorage,
    });

    const mcpHandler = createProodMcpServer({
      resource: mcpResource,
      tokenVerifier: auth,
      uow: wrappedUow,
      idGenerator,
      clock,
      realtimeHub,
      authzEvaluator,
      knowledgeUseCases,
      attachmentUseCases,
      telemetry,
      trustedOrigins: [baseURL],
    });
    cleanups.push(async () => mcpHandler.close?.());

    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator,
      mcpAuth: auth,
      mcpHandler,
      authzEvaluator,
      telemetry,
      attachmentStorage,
      realtimeHub,
      trustedOrigins: [baseURL],
    });
    mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
    httpServer.on("request", createNodeAppListener(app));

    const admin = await signUp(baseURL, db, "otel-admin@example.com", "OTel Admin", true);
    const viewer = await signUp(baseURL, db, "otel-viewer@example.com", "OTel Viewer");
    const outsider = await signUp(baseURL, db, "otel-outsider@example.com", "OTel Outsider");

    const wsRes = await fetch(`${baseURL}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL,
        cookie: admin.jar.toHeader(),
      },
      body: JSON.stringify({ name: "OTel WS", slug: "otel-ws" }),
    });
    expect(wsRes.status).toBe(201);
    const wsId = ((await wsRes.json()) as CreateWorkspaceResponse).workspace.id;

    const addViewerRes = await fetch(`${baseURL}/api/v1/workspaces/${wsId}/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL,
        cookie: admin.jar.toHeader(),
      },
      body: JSON.stringify({ userId: viewer.userId, role: "viewer" }),
    });
    expect(addViewerRes.status).toBe(201);

    const prjRes = await fetch(`${baseURL}/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL,
        cookie: admin.jar.toHeader(),
      },
      body: JSON.stringify({ name: "OTel Prj", kind: "general", visibility: "workspace" }),
    });
    expect(prjRes.status).toBe(201);
    const prjId = ((await prjRes.json()) as ProjectResponse).project.id;

    const adminWriteTok = await issueOAuthAccessToken({
      db,
      baseURL,
      cookieJar: admin.jar,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
      resource: mcpResource,
    });
    const adminReadTok = await issueOAuthAccessToken({
      db,
      baseURL,
      cookieJar: admin.jar,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE}`,
      resource: mcpResource,
    });
    const viewerWriteTok = await issueOAuthAccessToken({
      db,
      baseURL,
      cookieJar: viewer.jar,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
      resource: mcpResource,
    });
    const outsiderTok = await issueOAuthAccessToken({
      db,
      baseURL,
      cookieJar: outsider.jar,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE}`,
      resource: mcpResource,
    });

    let activeCid = "cid-setup";
    let activeTp: string | null = null;
    const openClient = async (token: string, name: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("origin", baseURL);
          headers.set("authorization", `Bearer ${token}`);
          headers.set("x-correlation-id", activeCid);
          if (activeTp) headers.set("traceparent", activeTp);
          return fetch(input, { ...init, headers });
        },
      });
      const client = new Client({ name, version: "1.0.0" });
      await client.connect(transport);
      cleanups.push(async () => client.close());
      return client;
    };

    const drain = async (excludeCid?: string) => {
      await telemetry.flush!();
      const traceBatches = recordedPayloads.filter((p) => p.url === "/v1/traces");
      const rawJson = traceBatches.map((b) => b.rawJson).join("\n");
      const allSpans = traceBatches.flatMap((b) =>
        (b.body.resourceSpans ?? []).flatMap((rs) =>
          (rs.scopeSpans ?? []).flatMap((ss) => ss.spans ?? []),
        ),
      );
      recordedPayloads.length = 0;
      const spans = excludeCid
        ? allSpans.filter((s) => attrMap(s)["prood.correlation_id"] !== excludeCid)
        : allSpans;
      return { spans, rawJson };
    };

    const secretCanaries = [
      adminWriteTok,
      adminReadTok,
      viewerWriteTok,
      outsiderTok,
      "invalid-canary-sig",
      "secret-cookie-canary",
      "sk-task-secret-1234567890",
      "sk-err-secret-1234567890",
      "err-canary",
      "alice@example.com",
      "bob@example.com",
      "otel-admin@example.com",
      "otel-viewer@example.com",
      "otel-outsider@example.com",
    ];
    const assertClean = (rawJson: string) => {
      for (const s of secretCanaries) {
        expect(rawJson).not.toContain(s);
      }
    };

    const adminClient = await openClient(adminWriteTok, "otel-admin");
    const viewerClient = await openClient(viewerWriteTok, "otel-viewer");
    const outsiderClient = await openClient(outsiderTok, "otel-outsider");
    await new Promise((r) => setTimeout(r, 100));
    await drain();

    // S1: instrumented get_my_profile + external W3C traceparent
    activeCid = "cid-s1";
    activeTp = "00-11223344556677889900aabbccddeeff-1111222233334444-01";
    expect((await adminClient.callTool({ name: "get_my_profile", arguments: { workspaceId: wsId } })).isError).not.toBe(true);
    activeTp = null;
    const s1 = await drain("cid-setup");
    assertClean(s1.rawJson);
    expect(s1.spans).toHaveLength(2);
    const s1Http = s1.spans.find((s) => s.name === "http POST")!;
    const s1Tool = s1.spans.find((s) => s.name === "mcp.tool.get_my_profile")!;
    expect(s1Http.traceId).toBe("11223344556677889900aabbccddeeff");
    expect(s1Http.parentSpanId).toBe("1111222233334444");
    expect(attrMap(s1Http)["http.response.status_code"]).toBe(200);
    expect(s1Tool.parentSpanId).toBeUndefined();
    expect(s1Tool.status.code).toBe(1);

    // S2: uninstrumented create_task carrying secret-looking fields -> only http POST, no mcp.tool.*
    activeCid = "cid-s2";
    expect(
      (
        await adminClient.callTool({
          name: "create_task",
          arguments: {
            projectRef: prjId,
            title: "Secret sk-task-secret-1234567890 alice@example.com",
            idempotencyKey: "otel-s2",
          },
        })
      ).isError,
    ).not.toBe(true);
    const s2 = await drain();
    assertClean(s2.rawJson);
    expect(s2.spans).toHaveLength(1);
    expect(s2.spans[0]!.name).toBe("http POST");

    // S3: HTTP 401 invalid_token + Cookie
    const s3Res = await fetch(mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: baseURL,
        "x-correlation-id": "cid-s3",
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.invalid-canary-sig",
        cookie: "prood_session=secret-cookie-canary",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_my_profile", arguments: {} } }),
    });
    expect(s3Res.status).toBe(401);
    const s3 = await drain();
    assertClean(s3.rawJson);
    expect(s3.spans).toHaveLength(1);
    expect(attrMap(s3.spans[0]!)["http.response.status_code"]).toBe(401);

    // S4: HTTP 403 insufficient_scope
    const s4Res = await fetch(mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: baseURL,
        "x-correlation-id": "cid-s4",
        authorization: `Bearer ${adminReadTok}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_task", arguments: { projectRef: prjId, title: "X", idempotencyKey: "s4" } } }),
    });
    expect(s4Res.status).toBe(403);
    const s4 = await drain();
    assertClean(s4.rawJson);
    expect(s4.spans).toHaveLength(1);
    expect(attrMap(s4.spans[0]!)["http.response.status_code"]).toBe(403);

    // S5a/S5b/S5c: Viewer 403, Outsider get_my_profile ok:false, Unexpected Exception redaction
    activeCid = "cid-s5a";
    expect(
      (
        await viewerClient.callTool({
          name: "create_task",
          arguments: { projectRef: prjId, title: "Deny", idempotencyKey: "s5a" },
        })
      ).isError,
    ).toBe(true);
    const s5a = await drain();
    assertClean(s5a.rawJson);
    expect(s5a.spans).toHaveLength(1);

    activeCid = "cid-s5b";
    expect((await outsiderClient.callTool({ name: "get_my_profile", arguments: { workspaceId: wsId } })).isError).toBe(true);
    const s5b = await drain();
    assertClean(s5b.rawJson);
    expect(s5b.spans).toHaveLength(2);
    expect(s5b.spans.find((s) => s.name === "mcp.tool.get_my_profile")!.status.code).toBe(2);

    activeCid = "cid-s5c";
    failOnUowRunCountdown = 3; // policy, identity, use case
    const s5cRes = await adminClient.callTool({
      name: "get_my_profile",
      arguments: { workspaceId: wsId },
    });
    expect(s5cRes.isError).toBe(true);
    const s5cRawResponse = JSON.stringify(s5cRes);
    assertClean(s5cRawResponse);
    expect(s5cRawResponse).not.toContain("unexpected db crash");
    const s5cErr = parseToolText<McpToolErrorPayload>(s5cRes as never);
    expect(s5cErr.error.status).toBe(500);
    expect(s5cErr.error.code).toBe("INTERNAL_ERROR");
    expect(s5cErr.error.messageKey).toBe("error.generic");
    const s5c = await drain();
    assertClean(s5c.rawJson);
    expect(s5c.spans).toHaveLength(2);
    const s5cTool = s5c.spans.find((s) => s.name === "mcp.tool.get_my_profile")!;
    expect(s5cTool.status.code).toBe(2);
    expect(s5cTool.status.message).toBe("Error");
    expect(attrMap(s5cTool)["exception.type"]).toBe("Error");
    expect(attrMap(s5cTool)["exception.message_redacted"]).toBe(
      "Error: unexpected db crash Bearer [REDACTED] [REDACTED_KEY] [REDACTED_EMAIL]",
    );

    // S6: Zod input error on get_my_profile does NOT emit mcp.tool.get_my_profile
    activeCid = "cid-s6b";
    expect((await adminClient.callTool({ name: "get_my_profile", arguments: { workspaceId: 12345 } as never })).isError).toBe(true);
    const s6b = await drain();
    assertClean(s6b.rawJson);
    expect(s6b.spans).toHaveLength(1);
    expect(s6b.spans[0]!.name).toBe("http POST");

    // S7: Session initialize + DELETE /mcp (200) -> subsequent 404, session ID absent from spans
    const initRes = await fetch(mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: baseURL,
        authorization: `Bearer ${adminReadTok}`,
        "x-correlation-id": "cid-s7",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "s7", version: "1.0.0" } },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id")!;
    const delRes = await fetch(mcpResource, {
      method: "DELETE",
      headers: {
        origin: baseURL,
        authorization: `Bearer ${adminReadTok}`,
        "mcp-session-id": sid,
        "x-correlation-id": "cid-s7",
      },
    });
    expect(delRes.status).toBe(200);
    const afterDel = await fetch(mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: baseURL,
        authorization: `Bearer ${adminReadTok}`,
        "mcp-session-id": sid,
        "x-correlation-id": "cid-s7",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }),
    });
    expect(afterDel.status).toBe(404);
    const s7 = await drain();
    assertClean(s7.rawJson);
    expect(s7.rawJson).not.toContain(sid);
    expect(s7.spans.map((s) => `${s.name}:${attrMap(s)["http.response.status_code"]}`)).toEqual([
      "http POST:200",
      "http DELETE:200",
      "http POST:404",
    ]);

    // S8 (Hardening-5Ca): /mcp/* wildcard unauthenticated probes collapse http.route to "/mcp"
    activeCid = "cid-s8-wildcard";
    const wildcardRes = await fetch(`${baseURL}/mcp/attacker_cardinality_probe_12345`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-correlation-id": "cid-s8-wildcard",
      },
      body: "{}",
    });
    expect(wildcardRes.status).toBe(401);
    const s8 = await drain();
    expect(s8.spans).toHaveLength(1);
    expect(attrMap(s8.spans[0]!)["http.route"]).toBe("/mcp");

    // S9 (Hardening-5Ca): non-get_my_profile unexpected error emits redacted OTel error span
    activeCid = "cid-s9-unexpected";
    failOnUowRunCountdown = 3; // policy, identity, use case
    const s9Res = await adminClient.callTool({
      name: "list_projects",
      arguments: { workspaceId: wsId },
    });
    expect(s9Res.isError).toBe(true);
    const s9Err = parseToolText<McpToolErrorPayload>(s9Res as never);
    expect(s9Err.error.status).toBe(500);
    const s9 = await drain();
    assertClean(s9.rawJson);
    const s9Tool = s9.spans.find((s) => s.name === "mcp.tool.list_projects");
    expect(s9Tool).toBeTruthy();
    expect(s9Tool?.status.code).toBe(2);
    expect(attrMap(s9Tool!)["exception.message_redacted"]).toContain("[REDACTED]");
  });
});
