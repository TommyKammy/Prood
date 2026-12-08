import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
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
  type ProodMcpServerDeps,
} from "@prood/integration-fastmcp";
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
import { createOfficialSdkMcpServer } from "../helpers/mcp-official-sdk-server.js";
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

describe(`Stage 5C PR 42 — FastMCP vs Official MCP SDK Dual-DB Parity (${targetDb})`, () => {
  it("exposes identical 76-tool listTools() catalogs and JSON Schemas across FastMCP and Official MCP SDK", async () => {
    const fast = await startParityServer(createProodMcpServer);
    const official = await startParityServer(createOfficialSdkMcpServer);

    const fastAdmin = await signUp(
      fast.baseURL,
      fast.db,
      "fast@example.com",
      "Fast Admin",
    );
    const offAdmin = await signUp(
      official.baseURL,
      official.db,
      "official@example.com",
      "Official Admin",
    );

    const [fastTok, offTok] = await Promise.all([
      issueOAuthAccessToken({
        baseURL: fast.baseURL,
        cookieJar: fastAdmin.jar,
        scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
        resource: fast.mcpResource,
      }),
      issueOAuthAccessToken({
        baseURL: official.baseURL,
        cookieJar: offAdmin.jar,
        scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
        resource: official.mcpResource,
      }),
    ]);

    const fastClient = await connectMcpClient(fast.mcpResource, fastTok);
    const offClient = await connectMcpClient(official.mcpResource, offTok);

    const [fastToolsRes, offToolsRes] = await Promise.all([
      fastClient.listTools(),
      offClient.listTools(),
    ]);

    expect(fastToolsRes.tools).toHaveLength(76);
    expect(offToolsRes.tools).toHaveLength(76);
    expect(offToolsRes.tools.map((t) => t.name)).toEqual(
      fastToolsRes.tools.map((t) => t.name),
    );

    for (let i = 0; i < fastToolsRes.tools.length; i += 1) {
      const fTool = fastToolsRes.tools[i]!;
      const oTool = offToolsRes.tools[i]!;
      expect(oTool.name).toBe(fTool.name);
      expect(oTool.description).toBe(fTool.description);
      expect(oTool.annotations?.readOnlyHint).toBe(
        fTool.annotations?.readOnlyHint,
      );
      expect(oTool.annotations?.title).toBe(fTool.annotations?.title);

      const fProps = Object.keys(
        (fTool.inputSchema.properties as Record<string, unknown> | undefined) ??
          {},
      ).sort();
      const oProps = Object.keys(
        (oTool.inputSchema.properties as Record<string, unknown> | undefined) ??
          {},
      ).sort();
      expect(oProps).toEqual(fProps);
      expect(oTool.inputSchema.type).toBe("object");
    }
  });

  describe.each([
    { sdkName: "fastmcp", createServer: createProodMcpServer },
    { sdkName: "official-sdk", createServer: createOfficialSdkMcpServer },
  ])(
    "Parity execution with real OAuth client & AccessKit dual [$sdkName]",
    ({ createServer }) => {
      it("executes identical work, knowledge, custom-field, profile/OOO flows and enforces identical authz/validation denials", async () => {
        const srv = await startParityServer(createServer);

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
            body: JSON.stringify({ devProjectsEnabled: true }),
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
            baseURL: srv.baseURL,
            cookieJar: admin.jar,
            scope: fullScope,
            resource: srv.mcpResource,
          }),
          issueOAuthAccessToken({
            baseURL: srv.baseURL,
            cookieJar: viewer.jar,
            scope: fullScope,
            resource: srv.mcpResource,
          }),
          issueOAuthAccessToken({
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

        const comment = await adminClient.callTool({
          name: "create_task_comment",
          arguments: {
            taskRef: createdTask.id,
            body: "Verified via MCP",
            idempotencyKey: "par-cmt-1",
          },
        });
        expect(comment.isError).not.toBe(true);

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

        const setCf = await adminClient.callTool({
          name: "set_task_custom_fields",
          arguments: {
            taskRef: createdTask.id,
            values: { [cfId]: "mcp-sdk" },
          },
        });
        expect(setCf.isError).not.toBe(true);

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

        // 2. Negative authorization parity: Viewer write -> 403 FORBIDDEN; Outsider private project -> 404 NOT_FOUND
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
        expect(["tool-error", "rpc-error"]).toContain(invalidOutcome);
        expect(invalidDetail.length).toBeGreaterThan(0);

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
    },
  );
});
