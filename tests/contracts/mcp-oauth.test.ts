import { rejectDisclosure } from "./reject-disclosure.js";
import { grantTestClient } from "../grant-mcp.js";
import { runAdminCli } from "@prood/server";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { authorizeBusinessApp, createSystemIdGenerator } from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_REQUIRED_WHOAMI_SCOPE,
  type DbDriverKind,
  type McpWhoamiResponse,
  type MeResponse,
} from "@prood/contracts";
import { isValidEntityId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createWorkerService, sleep, type KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { enableExampleDomainSignups, insertLegacyUser } from "./v12-helpers.js";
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

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-mcp-oauth-test-secret-at-least-32-chars";

interface IsolatedOAuthDb {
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

async function createIsolatedOAuthDb(): Promise<IsolatedOAuthDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-mcp-oauth-sqlite-"));
    const filePath = join(dir, "oauth.sqlite");
    const ctx: IsolatedOAuthDb = {
      openClient() {
        const client = createSqliteDatabase({ filePath });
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

  const schema = `prood_oauth_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedOAuthDb = {
    openClient() {
      const client = createPostgresDatabase({ connectionString, schema });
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

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    const setCookies = res.headers.getSetCookie();
    for (const header of setCookies) {
      const firstPart = header.split(";")[0];
      if (!firstPart) {
        continue;
      }
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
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

function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function startTestHttpServer(
  db: KyselyBackedDatabaseClient,
  options: { accessTokenExpiresIn?: number } = {},
) {
  let whoamiExecutedCount = 0;

  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  );

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral HTTP test port");
  }
  const baseURL = `http://127.0.0.1:${address.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const otherResource = `${baseURL}/other-resource`;

  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL,
    trustedOrigins: [baseURL],
    mcpResource,
    extraValidAudiences: [otherResource],
    accessTokenExpiresIn: options.accessTokenExpiresIn,
  });

  const clock = { now: () => new Date() };
  const idGenerator = createSystemIdGenerator();

  const mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    onWhoamiExecuted: () => {
      whoamiExecutedCount += 1;
    },
  });

  const app = createApp({
    workerService: createWorkerService(db),
    businessAppHttps: true,
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
  });

  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));

  httpServer.on("request", createNodeAppListener(app));

  return {
    baseURL,
    mcpResource,
    otherResource,
    getWhoamiExecutedCount: () => whoamiExecutedCount,
    resetWhoamiExecutedCount: () => {
      whoamiExecutedCount = 0;
    },
  };
}

async function issueOAuthAccessToken(params: {
  baseURL: string;
  cookieJar: CookieJar;
  scope: string;
  resource: string;
  redirectUri?: string;
}): Promise<{ accessToken: string; clientId: string }> {
  const redirectUri = params.redirectUri ?? "http://127.0.0.1:49152/callback";

  // 1. Discover protected resource & authorization server metadata
  const prRes = await fetch(
    `${params.baseURL}/.well-known/oauth-protected-resource`,
  );
  expect(prRes.status).toBe(200);
  const prMeta = (await prRes.json()) as {
    resource: string;
    authorization_servers: string[];
  };
  expect(prMeta.authorization_servers.length).toBeGreaterThan(0);

  const asRes = await fetch(
    `${params.baseURL}/.well-known/oauth-authorization-server`,
  );
  expect(asRes.status).toBe(200);
  const asMeta = (await asRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };
  expect(asMeta.registration_endpoint).toBeTruthy();

  // 2. Dynamic Client Registration (public PKCE client)
  const regRes = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Prood Test MCP Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: params.scope,
    }),
  });
  expect(regRes.status).toBe(201);
  const clientReg = (await regRes.json()) as { client_id: string };
  expect(clientReg.client_id).toBeTruthy();

  // 3. Authorization request with PKCE S256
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
    const redirectJson = (await authRes.json()) as { redirect?: boolean; url?: string };
    location = redirectJson.url ?? null;
  } else {
    expect(authRes.status).toBe(302);
  }
  expect(location).toBeTruthy();

  const redirectTarget = new URL(location!, params.baseURL);
  let code = redirectTarget.searchParams.get("code");

  if (!code) {
    // 4. Consent page redirect -> submit user approval to /api/auth/oauth2/consent
    expect(redirectTarget.pathname).toBe("/oauth/consent");
    const oauthQuery = redirectTarget.search.replace(/^\?/, "");
    const consentRes = await fetch(
      `${params.baseURL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: params.baseURL,
          cookie: params.cookieJar.toHeader(),
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: oauthQuery,
        }),
      },
    );
    expect(consentRes.status).toBe(200);
    params.cookieJar.updateFrom(consentRes);
    const consentJson = (await consentRes.json()) as {
      redirect: boolean;
      url: string;
    };
    expect(consentJson.redirect).toBe(true);
    const callbackUrl = new URL(consentJson.url);
    expect(callbackUrl.searchParams.get("state")).toBe(state);
    code = callbackUrl.searchParams.get("code");
  }

  expect(code).toBeTruthy();

  // 5. Exchange authorization code + PKCE verifier for JWT access token
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: redirectUri,
    client_id: clientReg.client_id,
    code_verifier: verifier,
    resource: params.resource,
  });

  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: tokenBody.toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as {
    access_token: string;
    token_type: string;
  };
  expect(tokenJson.access_token).toBeTruthy();
  return {
    accessToken: tokenJson.access_token,
    clientId: clientReg.client_id,
  };
}

describe(`MCP OAuth 2.1 interoperability with Better Auth & FastMCP (${targetDb})`, () => {
  it("upgrades from v3 to v4 preserving existing users and workspaces", async () => {
    const ctx = await createIsolatedOAuthDb();
    const db = ctx.openClient();
    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const usrId = ids.next("usr");
    const now = "2026-11-27T12:00:00.000Z";

    await db.migrate({ targetVersion: 3 });
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "v3-ws",
        name: "V3 Workspace",
        createdAt: now,
      });
    });
    await insertLegacyUser(db, {
      id: usrId,
      email: "v3@example.com",
      displayName: "V3 User",
      createdAt: now,
    });

    const v4 = await db.migrate();
    expect(v4).toEqual({
      appliedVersions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });

    const loaded = await db.uow.run(async (repos) => ({
      workspace: await repos.workspaces.findById(wksId),
      user: await repos.users.findById(usrId),
    }));
    expect(loaded.workspace?.slug).toBe("v3-ws");
    expect(loaded.user?.email).toBe("v3@example.com");
  });

  it("completes OAuth discovery, consent, listTools, and whoami matching the Web Prood user ID", async () => {
    const ctx = await createIsolatedOAuthDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const now = "2026-11-27T12:05:00.000Z";
    await db.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId,
        slug: "mcp-eng",
        name: "MCP Engineering",
        createdAt: now,
      }),
    );

    const server = await startTestHttpServer(db);

    const metadata = server.baseURL + "/.well-known/oauth-authorization-server";
    const canonical = await fetch(metadata);
    const alias = await fetch(metadata + "/api/auth");
    expect(canonical.status).toBe(200);
    expect(alias.status).toBe(200);
    const discovery = await canonical.json();
    expect(Object.keys(discovery).sort()).toEqual([
      "acr_values_supported",
      "authorization_endpoint",
      "authorization_response_iss_parameter_supported",
      "backchannel_logout_session_supported",
      "backchannel_logout_supported",
      "claims_parameter_supported",
      "claims_supported",
      "code_challenge_methods_supported",
      "dpop_signing_alg_values_supported",
      "end_session_endpoint",
      "grant_types_supported",
      "id_token_signing_alg_values_supported",
      "introspection_endpoint",
      "introspection_endpoint_auth_methods_supported",
      "introspection_endpoint_auth_signing_alg_values_supported",
      "issuer",
      "jwks_uri",
      "prompt_values_supported",
      "registration_endpoint",
      "request_parameter_supported",
      "request_uri_parameter_supported",
      "response_modes_supported",
      "response_types_supported",
      "revocation_endpoint",
      "revocation_endpoint_auth_methods_supported",
      "revocation_endpoint_auth_signing_alg_values_supported",
      "scopes_supported",
      "subject_types_supported",
      "token_endpoint",
      "token_endpoint_auth_methods_supported",
      "token_endpoint_auth_signing_alg_values_supported",
      "userinfo_endpoint",
    ]);
    expect(discovery).toMatchObject({
      issuer: server.baseURL + "/api/auth",
      authorization_endpoint: server.baseURL + "/api/auth/oauth2/authorize",
      code_challenge_methods_supported: expect.arrayContaining(["S256"]),
    });
    const resource = server.baseURL + "/.well-known/oauth-protected-resource";
    for (const path of [resource, resource + "/mcp"]) {
      const response = await fetch(path);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        resource: server.mcpResource,
        authorization_servers: [discovery.issuer],
        scopes_supported: expect.arrayContaining(["prood:read", "prood:write"]),
        bearer_methods_supported: ["header"],
      });
    }
    expect(await alias.json()).toEqual(discovery);

    // Unauthenticated /mcp call must return 401 + RFC 9728 resource_metadata
    const unauthMcpRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauthMcpRes.status).toBe(401);
    const wwwAuth = unauthMcpRes.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("resource_metadata=");
    expect(wwwAuth).toContain("/.well-known/oauth-protected-resource");

    // Sign up user via Web auth endpoint and add workspace membership
    const jar = new CookieJar();
    const signUpRes = await fetch(`${server.baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "mcp-user@example.com",
        password: "mcp-oauth-password-123",
        name: "MCP Tester",
      }),
    });
    expect(signUpRes.status).toBe(200);
    jar.updateFrom(signUpRes);

    const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    expect(isValidEntityId("usr", me.user.id)).toBe(true);

    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: me.user.id,
        role: "admin",
        createdAt: now,
      }),
    );

    // Issue real OAuth JWT access token with prood:read scope
    const { accessToken, clientId } = await issueOAuthAccessToken({
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: `openid profile email ${MCP_REQUIRED_WHOAMI_SCOPE} prood:write`,
      resource: server.mcpResource,
    });

    const appIdentity = await db.uow.run(repos => authorizeBusinessApp(repos, accessToken, new Date(), {
      workspaceId: wksId, projectId: ids.next("prj"), operation: "task.read",
    }, ids));
    expect(appIdentity).toBeNull();

    // Both real credentials must remain confined to their own HTTP surfaces,
    // even when a valid human session would otherwise authorize the request.
    const service = createWorkerService(db);
    const actor = { workspaceId: wksId, userId: me.user.id };
    const worker = await service.register({
      ...actor, displayName: "Test worker", ownerId: actor.userId, backupId: null,
      expiresAt: new Date(Date.now() + 86400000).toISOString(), duties: [{ name: "Draft", origins: [] }],
    });
    const issued = await service.issue({ ...actor, dutyId: worker.duties[0]!.id });
    const workerToken = await service.exchange(issued);
    for (const mixed of [false, true]) {
      const headers = new Headers();
      if (mixed) headers.set("cookie", jar.toHeader());
      headers.set("authorization", "Bearer " + accessToken);
      const probe = await fetch(server.baseURL + "/api/worker/v1/projects/" + ids.next("prj") + "/access", { headers });
      expect(probe.status).toBe(401);
      expect(await probe.json()).toMatchObject({ code: "INVALID_WORKER_AUTH" });
      headers.set("authorization", "Bearer " + workerToken.accessToken);
      for (const path of [server.mcpResource, server.baseURL + "/api/v1/me"]) {
        const blocked = await fetch(path, { headers });
        expect(blocked.status).toBe(401);
        expect(await blocked.json()).toMatchObject({ code: "INVALID_WORKER_AUTH" });
      }
    }

    // Exercise the registered wildcard separately from the canonical /mcp endpoint.
    const nested = new URL(server.mcpResource + "/tools");
    const anonymous = await fetch(nested, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("resource_metadata=");
    const nestedClient = new Client({ name: "nested-contract", version: "1.0.0" });
    try {
      await nestedClient.connect(new StreamableHTTPClientTransport(nested, {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      }));
      expect((await nestedClient.listTools()).tools.map(tool => tool.name)).toContain("whoami");
    } finally {
      await nestedClient.close();
    }

    // Connect real @modelcontextprotocol/sdk Client over StreamableHTTPClientTransport
    const client = new Client({ name: "prood-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(server.mcpResource),
      {
        requestInit: {
          headers: {
            authorization: `Bearer ${accessToken}`,
          },
        },
      },
    );

    await client.connect(transport);
    try {
      const toolsResult = await client.listTools();
      expect(toolsResult.tools.map((t) => t.name)).toContain("whoami");

      const control = (op: string) => runAdminCli(["admin", "mcp-control", op, "--actor-id", me.user.id],
        { db, writeLine: () => {} });
      await db.kysely.updateTable("users").set({ is_instance_admin: 0 }).where("id", "=", me.user.id).execute();
      expect(await control("stop")).toBe(1);
      await db.kysely.updateTable("users").set({ is_instance_admin: 1 }).where("id", "=", me.user.id).execute();
      expect(await control("stop")).toBe(0);
      const stopped = await client.callTool({ name: "whoami", arguments: {} });
      expect(stopped.isError).toBe(true);
      expect(JSON.stringify(stopped)).toContain("error.mcpStopped");
      expect(server.getWhoamiExecutedCount()).toBe(0);
      expect(await control("resume")).toBe(0);
      const changes = await db.kysely.selectFrom("outbox_events").select(["actor_user_id", "action", "occurred_at"])
        .where("event_type", "=", "mcp.control.changed").execute();
      expect(changes.map(row => row.action).sort()).toEqual(["mcp.resume", "mcp.stop"]);
      expect(changes.every(row => row.actor_user_id === me.user.id && Date.parse(row.occurred_at))).toBe(true);

      const authorize = (op: string) => runAdminCli(["admin", "mcp-control", op, clientId, "--actor-id", me.user.id],
        { db, writeLine: () => {} });
      const denied = async () => {
        const result = await client.callTool({ name: "whoami", arguments: {} });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toContain("error.mcpClientDenied");
      };
      await denied();
      expect(await authorize("grant")).toBe(0);
      const callResult = await client.callTool({
        name: "whoami",
        arguments: {},
      });
      const textContent = (
        callResult.content as Array<{ type: string; text?: string }>
      ).find((item) => item.type === "text");
      expect(textContent?.text).toBeTruthy();

      const whoami = JSON.parse(textContent!.text!) as McpWhoamiResponse;
      expect(whoami).toMatchObject({
        contractVersion: CONTRACT_VERSION,
        userId: me.user.id,
        email: "mcp-user@example.com",
        displayName: "MCP Tester",
        clientId,
        resource: server.mcpResource,
      });
      expect(whoami.scopes).toContain(MCP_REQUIRED_WHOAMI_SCOPE);
      expect(whoami.workspaces).toHaveLength(1);
      expect(whoami.workspaces[0]?.workspaceId).toBe(wksId);
      expect(server.getWhoamiExecutedCount()).toBe(1);
      expect(await authorize("revoke")).toBe(0);
      await denied();
      expect(await authorize("grant")).toBe(0);
      const grants = await db.kysely.selectFrom("outbox_events").selectAll()
        .where("action", "in", ["mcp.grant", "mcp.revoke"]).execute();
      expect(grants).toHaveLength(3);
      expect(grants.every(row => row.actor_user_id === me.user.id && Date.parse(row.occurred_at)
        && JSON.parse(row.payload_json).clientId === clientId)).toBe(true);

      const req = async (path: string, body: unknown, method = "POST") =>
        fetch(server.baseURL + path, {
          method,
          headers: {
            "content-type": "application/json",
            cookie: jar.toHeader(),
            origin: server.baseURL,
          },
          body: JSON.stringify(body),
        });
      const pr = await req("/api/v1/workspaces/" + wksId + "/projects", {
        name: "Automation",
        kind: "general",
        visibility: "private",
      });
      expect(pr.status).toBe(201);
      const { project } = await pr.json();
      for (const [id, when] of [
        ["create", "task.created"],
        ["assigned", "assignee.changed"],
        ["status", "status.changed"],
      ]) {
        const rule = await req("/api/v1/projects/" + project.id + "/automation/" + id, {
          op: "publish",
          revision: 0,
          delegate: me.user.id,
          definition: { when, action: { field: "assigneeId", value: me.user.id } },
        });
        expect(rule.status).toBe(200);
      }
      const restore = await rejectDisclosure(db);
      try {
        for (const call of [
          { name: "whoami", arguments: {} },
          { name: "create_task", arguments: {
            projectRef: project.id, title: "Must roll back", idempotencyKey: "audit-rollback",
          } },
        ]) {
          const blocked = await client.callTool(call);
          expect(blocked.isError).toBe(true);
          expect(JSON.stringify(blocked)).toContain("error.mcpAuditUnavailable");
          expect(JSON.stringify(blocked)).not.toMatch(/Must roll back|mcp-user@|audit unavailable/);
        }
        expect(await db.kysely.selectFrom("tasks").select("id").where("title", "=", "Must roll back").execute()).toEqual([]);
      } finally { await restore(); }

      const result = await client.callTool({
        name: "create_task",
        arguments: {
          projectRef: project.id,
          title: "From MCP",
          idempotencyKey: "mcp-auto-create-1",
        },
      });
      expect(result.isError).not.toBe(true);
      const createdBody = JSON.parse((result.content as { text: string }[])[0]!.text);
      expect(createdBody.idempotentReplay).toBe(false);
      const task = createdBody.task;
      const disclosure = await db.kysely.selectFrom("outbox_events").selectAll()
        .where("event_type", "=", "mcp.disclosure.authorized").where("action", "=", "create_task")
        .executeTakeFirstOrThrow();
      expect(disclosure.actor_user_id).toBe(me.user.id);
      expect(JSON.parse(disclosure.payload_json)).toMatchObject({
        clientId, targetIds: expect.arrayContaining([task.id]),
      });
      expect(disclosure.payload_json).not.toMatch(/From MCP|mcp-auto-create/);
      const replayResult = await client.callTool({
        name: "create_task",
        arguments: {
          projectRef: project.id,
          title: "From MCP",
          idempotencyKey: "mcp-auto-create-1",
        },
      });
      expect(replayResult.isError).not.toBe(true);
      expect(JSON.parse((replayResult.content as { text: string }[])[0]!.text).idempotentReplay).toBe(true);
      expect(
        (
          await client.callTool({
            name: "update_task",
            arguments: {
              taskId: task.id,
              expectedVersion: task.version,
              assigneeId: me.user.id,
              statusId: project.statuses[1].id,
            },
          })
        ).isError,
      ).not.toBe(true);
      const path = "/api/v1/projects/" + project.id + "/tasks";
      const web = await req(path, { title: "From Web", idempotencyKey: "oauth-web-task" });
      expect(web.status).toBe(201);
      const webTask = (await web.json()).task;
      expect(
        (
          await req(
            "/api/v1/tasks/" + webTask.id,
            {
              assigneeId: me.user.id,
              statusId: project.statuses[1].id,
              expectedVersion: webTask.version,
            },
            "PATCH",
          )
        ).status,
      ).toBe(200);
      // Atomic start_task transition also triggers status.changed & assignee.changed once, and no-ops on replay.
      const startCandidateRes = await req(path, { title: "Start via MCP", idempotencyKey: "oauth-start-task" });
      expect(startCandidateRes.status).toBe(201);
      const startCandidate = (await startCandidateRes.json()).task;
      const startRes = await client.callTool({
        name: "start_task",
        arguments: { taskRef: startCandidate.id },
      });
      expect(startRes.isError).not.toBe(true);
      expect(JSON.parse((startRes.content as { text: string }[])[0]!.text).changed).toBe(true);
      const startReplay = await client.callTool({
        name: "start_task",
        arguments: { taskRef: startCandidate.id },
      });
      expect(startReplay.isError).not.toBe(true);
      expect(JSON.parse((startReplay.content as { text: string }[])[0]!.text).changed).toBe(false);
      const envelopes = await db.kysely
        .selectFrom("automation_deliveries")
        .selectAll()
        .where("workspace_id", "=", wksId)
        .execute();
      expect(envelopes.map((r) => r.rule_id).sort()).toEqual([
        "assigned",
        "assigned",
        "assigned",
        "create",
        "create",
        "create",
        "status",
        "status",
        "status",
      ]);
      const audit = await db.uow.run((r) => r.outbox.listByWorkspace(wksId));
      expect(
        audit
          .filter((e) => e.eventType === "task.updated")
          .map((e) => e.channel)
          .sort(),
      ).toEqual(["mcp", "web"]);
      expect(
        audit
          .filter((e) => e.eventType === "task.started")
          .map((e) => e.channel),
      ).toEqual(["mcp"]);
    } finally {
      await client.close();
    }
  });

  it("rejects wrong-audience, expired, and insufficient-scope tokens without executing whoami", async () => {
    const ctx = await createIsolatedOAuthDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const server = await startTestHttpServer(db, {
      accessTokenExpiresIn: 5,
    });

    const jar = new CookieJar();
    const signUpRes = await fetch(`${server.baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "strict-user@example.com",
        password: "strict-oauth-password-123",
        name: "Strict Tester",
      }),
    });
    expect(signUpRes.status).toBe(200);
    jar.updateFrom(signUpRes);

    // 1. Wrong audience: valid token issued for /other-resource, sent to /mcp
    const wrongAudToken = await issueOAuthAccessToken({
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: `openid profile ${MCP_REQUIRED_WHOAMI_SCOPE}`,
      resource: server.otherResource,
    });

    const wrongAudClient = new Client({
      name: "wrong-aud-client",
      version: "1.0.0",
    });
    const wrongAudTransport = new StreamableHTTPClientTransport(
      new URL(server.mcpResource),
      {
        requestInit: {
          headers: { authorization: `Bearer ${wrongAudToken.accessToken}` },
        },
      },
    );
    await expect(wrongAudClient.connect(wrongAudTransport)).rejects.toThrow();

    // 2. Insufficient scope: valid token for /mcp WITHOUT prood:read
    const lowScopeToken = await issueOAuthAccessToken({
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: "openid profile",
      resource: server.mcpResource,
    });

    const lowScopeClient = new Client({
      name: "low-scope-client",
      version: "1.0.0",
    });
    const lowScopeTransport = new StreamableHTTPClientTransport(
      new URL(server.mcpResource),
      {
        requestInit: {
          headers: { authorization: `Bearer ${lowScopeToken.accessToken}` },
        },
      },
    );
    await lowScopeClient.connect(lowScopeTransport);
    try {
      await expect(
        lowScopeClient.callTool({ name: "whoami", arguments: {} }),
      ).rejects.toThrow();
    } finally {
      await lowScopeClient.close();
    }

    // Keep the scope assertion independent of sub-second JWT rounding; wait for this token to expire.
    const shortLivedToken = await issueOAuthAccessToken({
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: `openid profile ${MCP_REQUIRED_WHOAMI_SCOPE}`,
      resource: server.mcpResource,
    });
    const { exp } = JSON.parse(
      Buffer.from(shortLivedToken.accessToken.split(".")[1]!, "base64url").toString(),
    );
    expect(typeof exp).toBe("number");
    await sleep(Math.max(0, exp * 1000 - Date.now() + 50));

    const expiredClient = new Client({
      name: "expired-client",
      version: "1.0.0",
    });
    const expiredTransport = new StreamableHTTPClientTransport(
      new URL(server.mcpResource),
      {
        requestInit: {
          headers: { authorization: `Bearer ${shortLivedToken.accessToken}` },
        },
      },
    );
    await expect(expiredClient.connect(expiredTransport)).rejects.toThrow();

    // Verify tool handler was never invoked by any of the 3 rejected tokens
    expect(server.getWhoamiExecutedCount()).toBe(0);
  });

  it("resumes OAuth authorization after unauthenticated login redirect and serves consent assets", async () => {
    const ctx = await createIsolatedOAuthDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const now = "2026-11-27T12:15:00.000Z";
    await db.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId,
        slug: "resume-ws",
        name: "Resume Workspace",
        createdAt: now,
      }),
    );

    const server = await startTestHttpServer(db);

    // Pre-register user, then clear cookies so authorization starts unauthenticated
    const setupJar = new CookieJar();
    const signUpRes = await fetch(`${server.baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "resume-user@example.com",
        password: "resume-oauth-password-123",
        name: "Resume Tester",
      }),
    });
    expect(signUpRes.status).toBe(200);
    setupJar.updateFrom(signUpRes);

    const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: setupJar.toHeader() },
    });
    const me = (await meRes.json()) as MeResponse;
    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: me.user.id,
        role: "member",
        createdAt: now,
      }),
    );

    // 1. Register public PKCE client via DCR
    const asRes = await fetch(
      `${server.baseURL}/.well-known/oauth-authorization-server`,
    );
    const asMeta = (await asRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    const redirectUri = "http://127.0.0.1:49153/callback";
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Resume Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: `openid profile ${MCP_REQUIRED_WHOAMI_SCOPE}`,
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id: clientId } = (await regRes.json()) as { client_id: string };

    // 2. Start /oauth2/authorize unauthenticated -> must redirect to loginPage with signed query
    const { verifier, challenge } = createPkcePair();
    const state = randomBytes(10).toString("hex");
    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", `openid profile ${MCP_REQUIRED_WHOAMI_SCOPE}`);
    authUrl.searchParams.set("resource", server.mcpResource);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const unauthAuthRes = await fetch(authUrl.toString(), {
      method: "GET",
      headers: { accept: "text/html" },
      redirect: "manual",
    });
    let loginLocation = unauthAuthRes.headers.get("location");
    if (unauthAuthRes.status === 200) {
      const redirectJson = (await unauthAuthRes.json()) as {
        redirect?: boolean;
        url?: string;
      };
      loginLocation = redirectJson.url ?? null;
    } else {
      expect(unauthAuthRes.status).toBe(302);
    }
    expect(loginLocation).toBeTruthy();
    const loginUrl = new URL(loginLocation!, server.baseURL);
    expect(loginUrl.pathname).toBe("/");
    const signedLoginQuery = loginUrl.search.replace(/^\?/, "");
    expect(signedLoginQuery).toContain("sig=");

    // 3. Sign in via /api/auth/sign-in/email forwarding oauth_query -> must resume to consent
    const loginJar = new CookieJar();
    const signInRes = await fetch(`${server.baseURL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "resume-user@example.com",
        password: "resume-oauth-password-123",
        oauth_query: signedLoginQuery,
      }),
    });
    expect(signInRes.status).toBe(200);
    loginJar.updateFrom(signInRes);
    const signInJson = (await signInRes.json()) as {
      redirect?: boolean;
      url?: string;
    };
    expect(signInJson.redirect).toBe(true);
    expect(signInJson.url).toBeTruthy();

    const consentUrl = new URL(signInJson.url!, server.baseURL);
    expect(consentUrl.pathname).toBe("/oauth/consent");

    // Verify mounted web shell assets serve /oauth/consent with hashed asset
    // URLs, immutable caching for hashed assets, and stable compatibility routes.
    const consentPageRes = await fetch(consentUrl.toString());
    expect(consentPageRes.status).toBe(200);
    expect(consentPageRes.headers.get("x-frame-options")).toBe("DENY");
    const consentHtml = await consentPageRes.text();
    expect(consentHtml).toContain('<link rel="icon" href="/favicon.ico"');
    const icon = await fetch(new URL("/favicon.ico", server.baseURL));
    expect(icon.status).toBe(200);
    expect(icon.headers.get("content-type")).toBe("image/vnd.microsoft.icon");
    expect(icon.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = Buffer.from(await icon.arrayBuffer());
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0, 0, 1, 0]));
    expect(bytes.readUInt16LE(4)).toBeGreaterThan(0);

    const hashedShellJsMatch = consentHtml.match(
      /src="(\/assets\/shell-[A-Za-z0-9_-]+\.js)"/,
    );
    const hashedShellCssMatch = consentHtml.match(
      /href="(\/assets\/shell-[A-Za-z0-9_-]+\.css)"/,
    );
    expect(hashedShellJsMatch).not.toBeNull();
    expect(hashedShellCssMatch).not.toBeNull();

    const hashedShellJsRes = await fetch(
      `${server.baseURL}${hashedShellJsMatch![1]}`,
    );
    expect(hashedShellJsRes.status).toBe(200);
    expect(hashedShellJsRes.headers.get("content-type")).toContain(
      "javascript",
    );
    expect(hashedShellJsRes.headers.get("cache-control")).toContain(
      "immutable",
    );

    const hashedShellCssRes = await fetch(
      `${server.baseURL}${hashedShellCssMatch![1]}`,
    );
    expect(hashedShellCssRes.status).toBe(200);
    expect(hashedShellCssRes.headers.get("content-type")).toContain("text/css");
    expect(hashedShellCssRes.headers.get("cache-control")).toContain(
      "immutable",
    );

    const shellJsRes = await fetch(`${server.baseURL}/shell.js`);
    expect(shellJsRes.status).toBe(200);
    expect(shellJsRes.headers.get("content-type")).toContain("javascript");
    expect((await shellJsRes.text()).length).toBeGreaterThan(0);
    const shellCssRes = await fetch(`${server.baseURL}/shell.css`);
    expect(shellCssRes.status).toBe(200);
    expect(shellCssRes.headers.get("content-type")).toContain("text/css");
    expect((await shellCssRes.text()).length).toBeGreaterThan(0);

    // 4. Approve consent and exchange code for JWT token
    const consentRes = await fetch(`${server.baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
        cookie: loginJar.toHeader(),
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentUrl.search.replace(/^\?/, ""),
      }),
    });
    expect(consentRes.status).toBe(200);
    const consentJson = (await consentRes.json()) as { url: string };
    const callbackUrl = new URL(consentJson.url);
    expect(callbackUrl.searchParams.get("state")).toBe(state);
    const code = callbackUrl.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: server.mcpResource,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token: accessToken } = (await tokenRes.json()) as {
      access_token: string;
    };

    await grantTestClient(db.uow, clientId);
    // 5. Connect real MCP client and confirm whoami returns the same user ID
    const client = new Client({ name: "resume-mcp-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(server.mcpResource),
      {
        requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
      },
    );
    await client.connect(transport);
    try {
      const callRes = await client.callTool({ name: "whoami", arguments: {} });
      const text = (
        callRes.content as Array<{ type: string; text?: string }>
      ).find((item) => item.type === "text")?.text;
      const whoami = JSON.parse(text!) as McpWhoamiResponse;
      expect(whoami.userId).toBe(me.user.id);
    } finally {
      await client.close();
    }
  });

  it("enforces consent denial and rejects revoked sessions, disabled clients, and deleted users on /mcp", async () => {
    const ctx = await createIsolatedOAuthDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const jar = new CookieJar();
    const signUpRes = await fetch(`${server.baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "revoke-user@example.com",
        password: "revoke-password-1234",
        name: "Revoke Tester",
      }),
    });
    expect(signUpRes.status).toBe(200);
    jar.updateFrom(signUpRes);

    // 1. Consent denial returns access_denied redirect
    const asMeta = (await (
      await fetch(`${server.baseURL}/.well-known/oauth-authorization-server`)
    ).json()) as { authorization_endpoint: string; registration_endpoint: string };
    const redirectUri = "http://127.0.0.1:49154/callback";
    const regJson = (await (
      await fetch(asMeta.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Deny Test Client",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: `openid ${MCP_REQUIRED_WHOAMI_SCOPE}`,
        }),
      })
    ).json()) as { client_id: string };
    const { challenge } = createPkcePair();
    const denyAuthUrl = new URL(asMeta.authorization_endpoint);
    denyAuthUrl.searchParams.set("response_type", "code");
    denyAuthUrl.searchParams.set("client_id", regJson.client_id);
    denyAuthUrl.searchParams.set("redirect_uri", redirectUri);
    denyAuthUrl.searchParams.set("scope", `openid ${MCP_REQUIRED_WHOAMI_SCOPE}`);
    denyAuthUrl.searchParams.set("resource", server.mcpResource);
    denyAuthUrl.searchParams.set("state", "deny-state");
    denyAuthUrl.searchParams.set("code_challenge", challenge);
    denyAuthUrl.searchParams.set("code_challenge_method", "S256");

    const denyAuthRes = await fetch(denyAuthUrl.toString(), {
      headers: { accept: "text/html", cookie: jar.toHeader() },
      redirect: "manual",
    });
    let denyConsentLoc = denyAuthRes.headers.get("location");
    if (denyAuthRes.status === 200) {
      denyConsentLoc = ((await denyAuthRes.json()) as { url?: string }).url ?? null;
    }
    const denyQuery = new URL(denyConsentLoc!, server.baseURL).search.replace(/^\?/, "");
    const deniedRes = await fetch(`${server.baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
        cookie: jar.toHeader(),
      },
      body: JSON.stringify({ accept: false, oauth_query: denyQuery }),
    });
    expect(deniedRes.status).toBe(200);
    const deniedCallback = new URL(((await deniedRes.json()) as { url: string }).url);
    expect(deniedCallback.searchParams.get("error")).toBe("access_denied");
    expect(deniedCallback.searchParams.get("state")).toBe("deny-state");

    // 2. Issue valid token, confirm 200 on initialize, then test client disable & session/user revocation
    const { accessToken, clientId } = await issueOAuthAccessToken({
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: `openid ${MCP_REQUIRED_WHOAMI_SCOPE}`,
      resource: server.mcpResource,
    });

    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "revoke-check", version: "1.0.0" },
      },
    });
    const okRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: initBody,
    });
    expect(okRes.status).toBe(200);

    // Disable OAuth client -> must fail with 401 invalid_token
    await db.kysely
      .updateTable("oauthClient")
      .set({ disabled: targetDb === "sqlite" ? 1 : true })
      .where("clientId", "=", clientId)
      .execute();
    const disabledRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: initBody,
    });
    expect(disabledRes.status).toBe(401);

    // Re-enable client, verify works again, then sign out (revokes auth_session) & delete auth_user
    await db.kysely
      .updateTable("oauthClient")
      .set({ disabled: targetDb === "sqlite" ? 0 : false })
      .where("clientId", "=", clientId)
      .execute();

    await fetch(`${server.baseURL}/api/auth/sign-out`, {
      method: "POST",
      headers: { origin: server.baseURL, cookie: jar.toHeader() },
    });
    // Also delete auth_user to verify subject revocation regardless of sid claim presence
    await db.kysely.deleteFrom("auth_user").execute();
    const revokedRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${accessToken}`,
      },
      body: initBody,
    });
    expect(revokedRes.status).toBe(401);
  });
});
