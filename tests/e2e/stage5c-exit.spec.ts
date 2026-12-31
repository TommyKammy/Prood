import { fixtureWrite } from "../fixture-submission.js";
import { grantTestClient } from "../grant-mcp.js";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import {
  createAttachmentUseCases,
  createAuditBackpressureGuard,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type AuditBackpressureStatusResponse,
  type BulkTaskEditResponse,
  type CreateWorkspaceResponse,
  type DbDriverKind,
  type McpWhoamiResponse,
  type ProjectResponse,
  type TaskResponse,
} from "@prood/contracts";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthBreakGlassVerifier } from "@prood/integration-better-auth";
import {
  createEnterpriseOidcAdapter,
  type EnterpriseOidcConfig,
} from "@prood/integration-enterprise-oidc";
import { createAiSecretCipher } from "@prood/integration-llm";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import { createWorkerService, type KyselyBackedDatabaseClient } from "@prood/persistence-common";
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
  runAdminCli,
  shutdownServerResources,
} from "@prood/server";
import { createProodWorker } from "@prood/worker";

const AUTH_SECRET = "prood-stage5c-exit-e2e-auth-secret-32chars";
const OIDC_CLIENT_ID = "prood-stage5c-e2e-client";
const OIDC_CLIENT_SECRET = "prood-stage5c-e2e-secret";
const OIDC_PROVIDER_ID = "oidc-stage5c-e2e";
const MAX_PENDING_BACKPRESSURE = 8;

function targetDriver(): DbDriverKind {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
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

interface SigningKeyMaterial {
  kid: string;
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
}

function createRsaKey(kid: string): SigningKeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const exported = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return {
    kid,
    privateKey,
    publicJwk: { ...exported, kid, use: "sig", alg: "RS256" },
  };
}

function signJwt(key: SigningKeyMaterial, payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: key.kid }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = cryptoSign(
    "sha256",
    Buffer.from(`${header}.${body}`, "utf8"),
    key.privateKey,
  ).toString("base64url");
  return `${header}.${body}.${signature}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

interface MockOidcUser {
  sub: string;
  email: string;
  name: string;
  email_verified: boolean;
}

async function startLocalOidcServer() {
  const key = createRsaKey("e2e-exit-kid-1");
  let nextUser: MockOidcUser = {
    sub: "exit_e2e_admin_sub",
    email: "exit-admin@example.com",
    name: "Exit E2E Admin",
    email_verified: true,
  };

  interface AuthCodeEntry {
    user: MockOidcUser;
    codeChallenge: string;
    nonce: string;
    redirectUri: string;
  }
  const codes = new Map<string, AuthCodeEntry>();
  const accessTokens = new Map<string, MockOidcUser>();

  const server: HttpServer = createServer(async (req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${host}`);
    const port = (server.address() as { port: number }).port;
    const issuer = `http://127.0.0.1:${port}`;

    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return writeJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        jwks_uri: `${issuer}/.well-known/jwks.json`,
        userinfo_endpoint: `${issuer}/oauth/userinfo`,
        scopes_supported: [
          "openid",
          "profile",
          "email",
          MCP_REQUIRED_WHOAMI_SCOPE,
          MCP_READ_SCOPE,
          MCP_WRITE_SCOPE,
        ],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }

    if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
      return writeJson(res, 200, { keys: [key.publicJwk] });
    }

    if (req.method === "GET" && url.pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id");
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const nonce = url.searchParams.get("nonce") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const method = url.searchParams.get("code_challenge_method");
      if (
        clientId !== OIDC_CLIENT_ID ||
        !redirectUri ||
        !state ||
        !nonce ||
        !codeChallenge ||
        method !== "S256"
      ) {
        return writeJson(res, 400, { error: "invalid_request" });
      }
      const code = `code_${randomBytes(12).toString("hex")}`;
      codes.set(code, { user: { ...nextUser }, codeChallenge, nonce, redirectUri });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      target.searchParams.set("state", state);
      res.statusCode = 302;
      res.setHeader("location", target.toString());
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const params = new URLSearchParams(await readBody(req));
      const grantType = params.get("grant_type");
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      let clientId = params.get("client_id") ?? "";
      let clientSecret = params.get("client_secret") ?? "";
      const authHeader = req.headers.authorization ?? "";
      if (authHeader.startsWith("Basic ")) {
        const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
        const colonIdx = decoded.indexOf(":");
        if (colonIdx > 0) {
          clientId = decodeURIComponent(decoded.slice(0, colonIdx));
          clientSecret = decodeURIComponent(decoded.slice(colonIdx + 1));
        }
      }
      if (
        grantType !== "authorization_code" ||
        clientId !== OIDC_CLIENT_ID ||
        clientSecret !== OIDC_CLIENT_SECRET
      ) {
        return writeJson(res, 401, { error: "invalid_client" });
      }
      const entry = codes.get(code);
      if (!entry || entry.redirectUri !== redirectUri) {
        return writeJson(res, 400, { error: "invalid_grant" });
      }
      codes.delete(code);
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      if (challenge !== entry.codeChallenge) {
        return writeJson(res, 400, { error: "invalid_grant" });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = signJwt(key, {
        iss: issuer,
        sub: entry.user.sub,
        aud: OIDC_CLIENT_ID,
        iat: nowSec,
        exp: nowSec + 300,
        nonce: entry.nonce,
        email: entry.user.email,
        email_verified: entry.user.email_verified,
        name: entry.user.name,
        acr: "urn:mfa:2fa",
        amr: ["pwd", "mfa"],
      });
      const accessToken = `idp_at_${randomBytes(12).toString("hex")}`;
      accessTokens.set(accessToken, entry.user);
      return writeJson(res, 200, {
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
        access_token: accessToken,
      });
    }

    if (req.method === "GET" && url.pathname === "/oauth/userinfo") {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const user = accessTokens.get(token);
      if (!user) return writeJson(res, 401, { error: "invalid_token" });
      return writeJson(res, 200, {
        sub: user.sub,
        email: user.email,
        email_verified: user.email_verified,
        name: user.name,
      });
    }

    return writeJson(res, 404, { error: "not_found" });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral port for OIDC server");
  }
  const issuer = `http://127.0.0.1:${addr.port}`;

  return {
    issuer,
    setNextUser(user: MockOidcUser) {
      nextUser = user;
    },
    mintMcpToken(mcpResource: string, sub: string, email: string): string {
      const nowSec = Math.floor(Date.now() / 1000);
      return signJwt(key, {
        iss: issuer,
        sub,
        aud: mcpResource,
        resource: mcpResource,
        email,
        email_verified: true,
        scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
        client_id: "stage5c-e2e-mcp-client",
        iat: nowSec,
        exp: nowSec + 300,
      });
    },
    async close() {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}

async function performEnterpriseOidcNodeLogin(baseURL: string): Promise<CookieJar> {
  const jar = new CookieJar();
  const startRes = await fetch(
    `${baseURL}/api/auth/enterprise/login?return_to=${encodeURIComponent("/")}`,
    { redirect: "manual" },
  );
  expect(startRes.status).toBe(302);
  jar.updateFrom(startRes);

  const idpRes = await fetch(startRes.headers.get("location")!, { redirect: "manual" });
  expect(idpRes.status).toBe(302);

  const cbRes = await fetch(idpRes.headers.get("location")!, {
    redirect: "manual",
    headers: { cookie: jar.toHeader() },
  });
  expect(cbRes.status).toBe(302);
  jar.updateFrom(cbRes);
  return jar;
}

async function apiJson<T>(
  baseURL: string,
  path: string,
  init: { method?: string; json?: unknown; jar?: CookieJar } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const res = await fetch(`${baseURL}${path}`, fixtureWrite(path, {
    method: init.method ?? "GET",
    headers: {
      origin: baseURL,
      ...(init.jar ? { cookie: init.jar.toHeader() } : {}),
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
  }));
  const text = await res.text();
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : {}) as T,
    headers: res.headers,
  };
}

test.describe("Stage 5C Exit Cross-Cutting E2E (Enterprise OIDC + MCP SDK + Capacity-Stop + PR 47 UI + AccessKit dual)", () => {
  test("verifies Enterprise OIDC login, local auth block, PR 47 deferred UI, @modelcontextprotocol/sdk, and Capacity-Stop enforcement/recovery", async ({
    browser,
  }) => {
    const driver = targetDriver();
    const oidc = await startLocalOidcServer();
    let sqliteDir: string | null = null;
    let schema: string | null = null;
    let pgConnectionString: string | null = null;
    let db: KyselyBackedDatabaseClient;
    let separateWorkerDb: KyselyBackedDatabaseClient | null = null;

    if (driver === "sqlite") {
      sqliteDir = mkdtempSync(join(tmpdir(), "prood-e2e-5c-exit-"));
      db = createSqliteDatabase({ filePath: join(sqliteDir, "prood.sqlite") });
    } else {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
      }
      pgConnectionString = connectionString;
      schema = `prood_e2e_5c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await createPostgresSchema(connectionString, schema);
      db = createPostgresDatabase({ connectionString, schema });
      separateWorkerDb = createPostgresDatabase({ connectionString, schema });
    }
    await db.migrate();

    const attachmentDir = mkdtempSync(join(tmpdir(), "prood-e2e-5c-att-"));
    const attachmentStorage = createLocalFsAttachmentStorage({ rootDir: attachmentDir });
    const httpServer: HttpServer = createServer();
    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, "127.0.0.1", resolveListen);
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected ephemeral port for Prood server");
    }
    const baseURL = `http://127.0.0.1:${addr.port}`;
    const mcpResource = `${baseURL}/mcp`;
    const clock = { now: () => new Date() };
    const idGenerator = createSystemIdGenerator();
    const realtimeHub = createRealtimeHub();
    const shutdown = new AbortController();
    const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

    const auditBackpressure = createAuditBackpressureGuard({
      uow: db.uow,
      clock,
      policy: {
        mode: "enforce",
        maxPending: MAX_PENDING_BACKPRESSURE,
        maxAgeSeconds: 1800,
        maxFailed: 100,
        cacheTtlMs: 0,
        retryAfterSeconds: 30,
      },
    });

    const deliveredEventIds: string[] = [];
    const worker = createProodWorker({
      uow: (separateWorkerDb ?? db).uow,
      clock,
      idGenerator,
      pollIntervalMs: 100,
      outboxDispatcher: async (event) => {
        deliveredEventIds.push(event.eventId);
      },
    });

    let enterpriseAuthFailureHook:
      | ((info: { path: string; reasonCode: string; detail?: string }) => Promise<void>)
      | undefined;
    let enterpriseBreakGlassHook:
      | ((info: {
          outcome: "allowed" | "denied";
          path: string;
          reasonCode: string;
          userId?: string | null;
          detail?: string;
        }) => Promise<void>)
      | undefined;

    const enterpriseConfig: EnterpriseOidcConfig = {
      issuer: oidc.issuer,
      clientId: OIDC_CLIENT_ID,
      clientSecret: OIDC_CLIENT_SECRET,
      providerId: OIDC_PROVIDER_ID,
      discoveryUrl: `${oidc.issuer}/.well-known/openid-configuration`,
      scopes: ["openid", "profile", "email"],
      mcpScopes: [
        "openid",
        "profile",
        "email",
        MCP_REQUIRED_WHOAMI_SCOPE,
        MCP_READ_SCOPE,
        MCP_WRITE_SCOPE,
      ],
      mcpResource,
      mcpAudiences: [mcpResource],
      requiredAcrValues: [],
      requiredAmrValues: [],
      sessionTtlSeconds: 3600,
      clockToleranceSeconds: 10,
      breakGlass: {
        enabled: false,
        allowlistedEmails: [],
        sessionTtlSeconds: 900,
      },
    };

    const auth = createEnterpriseOidcAdapter({
      config: enterpriseConfig,
      secret: AUTH_SECRET,
      baseURL,
      uow: db.uow,
      idGenerator,
      clock,
      onAuthFailure: (info) =>
        enterpriseAuthFailureHook ? enterpriseAuthFailureHook(info) : Promise.resolve(),
      onBreakGlassEvent: (info) =>
        enterpriseBreakGlassHook
          ? enterpriseBreakGlassHook(info as never)
          : Promise.resolve(),
      breakGlassCredentialVerifier: createBetterAuthBreakGlassVerifier(db),
    });

    const workUseCases = createWorkUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
      auth,
      authzEvaluator,
      auditBackpressure,
    });
    enterpriseAuthFailureHook = (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "web",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      });
    enterpriseBreakGlassHook = (info) =>
      workUseCases.recordBreakGlassEvent(info as never);

    const knowledgeUseCases = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
      authzEvaluator,
    });
    const attachmentUseCases = createAttachmentUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      storage: attachmentStorage,
      authzEvaluator,
    });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
      authzEvaluator,
      auditBackpressure,
    });
    await grantTestClient(db.uow, "stage5c-e2e-mcp-client");
    const mcpHandler = createProodMcpServer({
      resource: mcpResource,
      tokenVerifier: auth,
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
      authzEvaluator,
      auditBackpressure,
      knowledgeUseCases,
      attachmentUseCases,
      workflowApprovals,
      trustedOrigins: [baseURL],
      onAuthFailure: (info) =>
        workUseCases.recordEntryAuthFailure({
          channel: "mcp",
          path: info.path,
          reasonCode: info.reasonCode,
          detail: info.detail,
        }),
    });
    const app = createApp({
      workerService: createWorkerService(db, {
        now: clock.now,
        evaluator: authzEvaluator,
      }),
      authProfile: "enterprise",
      enterpriseBreakGlassEnabled: false,
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator,
      mcpAuth: auth,
      mcpHandler,
      authzEvaluator,
      auditBackpressure,
      aiSecretCipher: createAiSecretCipher(AUTH_SECRET),
      attachmentStorage,
      trustedOrigins: [baseURL],
      realtimeHub,
      workflowApprovals,
      realtime: {
        pollIntervalMs: 50,
        heartbeatIntervalMs: 15_000,
        shutdownSignal: shutdown.signal,
      },
    });
    mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
    httpServer.on("request", createNodeAppListener(app));

    const flushWorker = async () => {
      for (let i = 0; i < 20; i += 1) {
        const processed = await worker.runOutboxBatchOnce();
        if (processed === 0) break;
      }
      auditBackpressure.invalidateCache();
    };

    let context: BrowserContext | null = null;
    let mcpTransport: StreamableHTTPClientTransport | null = null;
    const cspViolations: string[] = [];
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];

    try {
      // 1. Seed Enterprise admin + second member + workspace/project/tasks via OIDC
      const cliCode = await runAdminCli([
        "admin",
        "external-admin",
        "--email",
        "exit-admin@example.com",
        "--name",
        "Exit E2E Admin",
      ], {
        db,
        env: { NODE_ENV: "test", PROOD_AUTH_SECRET: AUTH_SECRET, PROOD_BASE_URL: baseURL },
        writeLine: () => undefined,
      });
      expect(cliCode).toBe(0);

      oidc.setNextUser({
        sub: "exit_e2e_admin_sub",
        email: "exit-admin@example.com",
        name: "Exit E2E Admin",
        email_verified: true,
      });
      const adminJar = await performEnterpriseOidcNodeLogin(baseURL);

      oidc.setNextUser({
        sub: "exit_e2e_member_sub",
        email: "exit-member@example.com",
        name: "Exit E2E Member",
        email_verified: true,
      });
      const memberJar = await performEnterpriseOidcNodeLogin(baseURL);

      const wsRes = await apiJson<CreateWorkspaceResponse>(
        baseURL,
        "/api/v1/workspaces",
        {
          method: "POST",
          jar: adminJar,
          json: { name: "Stage 5C Gate WS", slug: "stage5c-gate-ws" },
        },
      );
      expect(wsRes.status).toBe(201);
      const workspaceId = wsRes.data.workspace.id;

      const addMemberRes = await apiJson(
        baseURL,
        `/api/v1/workspaces/${workspaceId}/members`,
        {
          method: "POST",
          jar: adminJar,
          json: { email: "exit-member@example.com", role: "member" },
        },
      );
      expect(addMemberRes.status).toBe(201);

      const prjRes = await apiJson<ProjectResponse>(
        baseURL,
        `/api/v1/workspaces/${workspaceId}/projects`,
        {
          method: "POST",
          jar: adminJar,
          json: { name: "Stage 5C Exit Board", visibility: "workspace" },
        },
      );
      expect(prjRes.status).toBe(201);
      const projectId = prjRes.data.project.id;

      const adminTaskRes = await apiJson<TaskResponse>(
        baseURL,
        `/api/v1/projects/${projectId}/tasks`,
        {
          method: "POST",
          jar: adminJar,
          json: { title: "Enterprise Gate Primary Task", dueOn: "2026-12-25" },
        },
      );
      expect(adminTaskRes.status).toBe(201);
      const adminTaskId = adminTaskRes.data.task.id;

      const memberTaskRes = await apiJson<TaskResponse>(
        baseURL,
        `/api/v1/projects/${projectId}/tasks`,
        {
          method: "POST",
          jar: memberJar,
          json: { title: "Member Seeded Task" },
        },
      );
      expect(memberTaskRes.status).toBe(201);
      const memberTaskId = memberTaskRes.data.task.id;

      await flushWorker();

      // 2. Verify local sign-up blocked & external OAuth metadata advertised
      const signupBlockRes = await apiJson(baseURL, "/api/auth/sign-up/email", {
        method: "POST",
        json: { email: "blocked@example.com", password: "StrongPassword!123", name: "Blocked" },
      });
      expect(signupBlockRes.status).toBe(403);

      const prMetaRes = await apiJson<{ authorization_servers: string[] }>(
        baseURL,
        "/.well-known/oauth-protected-resource",
      );
      expect(prMetaRes.status).toBe(200);
      expect(prMetaRes.data.authorization_servers).toEqual([oidc.issuer]);

      // 3. Real Browser Enterprise OIDC Login
      context = await browser.newContext({ baseURL });
      const page: Page = await context.newPage();
      await page.exposeBinding("__proodStage5cCsp", (_src, message: string) => {
        cspViolations.push(message);
      });
      await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          (
            window as unknown as { __proodStage5cCsp?: (m: string) => void }
          ).__proodStage5cCsp?.(`${event.violatedDirective} ${event.blockedURI}`);
        });
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));

      oidc.setNextUser({
        sub: "exit_e2e_admin_sub",
        email: "exit-admin@example.com",
        name: "Exit E2E Admin",
        email_verified: true,
      });

      await page.goto("/");
      await expect(page.locator('[data-auth-profile="enterprise"]')).toBeVisible();
      const ssoLink = page.locator('[data-enterprise-sso-link="true"]');
      await expect(ssoLink).toBeVisible();
      await ssoLink.click();

      await page.locator("[data-list-toolbar]").waitFor();
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      // 4. PR 47 Deferred UI under Enterprise Mode + AccessKit dual
      await page.locator(`[data-task-row="${adminTaskId}"] [data-list-open-task]`).click();
      await page.locator("aside[data-task-pane]").waitFor();
      const timeline = page.locator("aside[data-task-pane] timeline-kit");
      await timeline.locator("[data-comment-mode=markdown]").click();
      const composer = timeline.locator("[part~='composer'] textarea");
      await expect(composer).toBeVisible({ timeout: 10_000 });

      await composer.click();
      await composer.pressSequentially("確認 @exit-m");
      const popover = page.locator("[data-task-pane-mention-host] [data-mention-popover]");
      await expect(popover).toBeVisible();
      const memberOpt = popover.locator('[data-mention-option="exit-member@example.com"]');
      await expect(memberOpt).toBeVisible();
      await memberOpt.click();
      await expect(composer).toHaveValue(/確認 @exit-member@example\.com/);
      await timeline.locator("[part~='submit-button']").click();
      await expect(timeline.locator("[part~='comment']")).toHaveCount(1, {
        timeout: 10_000,
      });
      await page.locator("[data-task-pane-close]").click();

      // List inline startOn edit + createdBy filter + subGroupBy + custom tab icon + reload persistence
      await page.locator(`[data-inline-edit-start="${adminTaskId}"]`).click();
      await page.locator(`[data-inline-start-input="${adminTaskId}"]`).fill("2026-12-10");
      await expect(
        page.locator(`[data-task-row="${adminTaskId}"] [data-task-start="2026-12-10"]`),
      ).toBeVisible();

      await page.click('[data-list-tool="filter"]');
      await page.click("[data-filter-add]");
      await page.click('[data-filter-choice="createdBy"]');
      await page.locator('[data-task-filter="createdBy"]').selectOption("me");
      await page.click('[data-list-apply]');
      await expect(page.locator(`[data-task-row="${adminTaskId}"]`)).toBeVisible();
      await expect(page.locator(`[data-task-row="${memberTaskId}"]`)).toHaveCount(0);
      await page.click('[data-list-tool="filter"]');
      await page.locator('[data-filter-chip="createdBy"]').click();
      await expect(page.locator(`[data-task-row="${memberTaskId}"]`)).toBeVisible();

      await page.click('[data-list-tool="group"]');
      await page.locator("[data-list-subgroup-by]").selectOption("status");
      await page.locator("[data-add-view-tab]").click();
      await page.locator("[data-view-tab-name-input]").fill("Stage 5C Gate");
      await page.locator("[data-view-tab-icon-select]").selectOption("rocket");
      await page.locator("[data-view-tab-submit]").click();

      const customTab = page.locator("[data-custom-view-tab]", {
        hasText: "Stage 5C Gate",
      });
      await expect(customTab).toBeVisible();
      await expect(customTab.locator('[data-view-tab-icon="rocket"]')).toBeVisible();
      const tabId = (await customTab.getAttribute("data-custom-view-tab"))!;
      await customTab.click();

      await page.reload();
      await page.locator(`[data-custom-view-tab="${tabId}"]`).click();
      await expect(
        page.locator(`[data-custom-view-tab="${tabId}"] [data-view-tab-icon="rocket"]`),
      ).toBeVisible();
      await expect(
        page.locator(`[data-task-row="${adminTaskId}"] [data-task-start="2026-12-10"]`),
      ).toBeVisible();
      await expect(page.locator("[data-list-subgroup-by]")).toHaveValue("status");

      // 5. External OIDC JWKS -> Official @modelcontextprotocol/sdk
      const mcpToken = oidc.mintMcpToken(
        mcpResource,
        "exit_e2e_admin_sub",
        "exit-admin@example.com",
      );
      const mcpClient = new Client({
        name: "stage5c-exit-e2e-mcp",
        version: "1.0.0",
      });
      mcpTransport = new StreamableHTTPClientTransport(new URL(mcpResource), {
        requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
      });
      await mcpClient.connect(mcpTransport);

      const whoami = await mcpClient.callTool({ name: "whoami", arguments: {} });
      expect(whoami.isError).not.toBe(true);
      const whoamiJson = JSON.parse(
        (whoami.content as Array<{ text: string }>)[0]!.text,
      ) as McpWhoamiResponse;
      expect(whoamiJson.email).toBe("exit-admin@example.com");

      const listRes = await mcpClient.callTool({
        name: "list_tasks",
        arguments: { workspaceId, projectRef: projectId },
      });
      expect(listRes.isError).not.toBe(true);
      expect((listRes.content as Array<{ text: string }>)[0]!.text).toContain(
        "Enterprise Gate Primary Task",
      );

      // 6. Capacity-Stop trigger -> fail-closed 503 on high-risk mutation while browser reads succeed -> drain recovery
      for (let i = 1; i <= MAX_PENDING_BACKPRESSURE + 1; i += 1) {
        const created = await apiJson<TaskResponse>(
          baseURL,
          `/api/v1/projects/${projectId}/tasks`,
          {
            method: "POST",
            jar: adminJar,
            json: { title: `Outbox Trigger Task ${i}` },
          },
        );
        expect(created.status).toBe(201);
      }

      const activeBp = await apiJson<AuditBackpressureStatusResponse>(
        baseURL,
        "/api/v1/admin/audit-backpressure",
        { jar: adminJar },
      );
      expect(activeBp.status).toBe(200);
      expect(activeBp.data.active).toBe(true);

      const blockedBulk = await apiJson<{ error: { code: string } }>(
        baseURL,
        `/api/v1/projects/${projectId}/tasks/bulk`,
        {
          method: "POST",
          jar: adminJar,
          json: { action: "delete", taskIds: [memberTaskId], expectedVersions: { [memberTaskId]: memberTaskRes.data.task.version } },
        },
      );
      expect(blockedBulk.status).toBe(503);
      expect(blockedBulk.data.error.code).toBe("AUDIT_BACKPRESSURE");
      expect(blockedBulk.headers.get("retry-after")).toBe("30");

      // Browser reads must remain 100% functional during Capacity-Stop
      await page.reload();
      await expect(
        page.locator(`[data-task-row="${adminTaskId}"]`),
      ).toBeVisible();

      // Drain outbox -> Capacity-Stop clears -> high-risk bulk delete succeeds
      const beforeDrainCount = deliveredEventIds.length;
      await flushWorker();
      expect(deliveredEventIds.length).toBeGreaterThan(beforeDrainCount);

      const clearedBp = await apiJson<AuditBackpressureStatusResponse>(
        baseURL,
        "/api/v1/admin/audit-backpressure",
        { jar: adminJar },
      );
      expect(clearedBp.status).toBe(200);
      expect(clearedBp.data.active).toBe(false);

      const resumedBulk = await apiJson<BulkTaskEditResponse>(
        baseURL,
        `/api/v1/projects/${projectId}/tasks/bulk`,
        {
          method: "POST",
          jar: adminJar,
          json: { action: "delete", taskIds: [memberTaskId], expectedVersions: { [memberTaskId]: memberTaskRes.data.task.version } },
        },
      );
      expect(resumedBulk.status).toBe(200);
    } finally {
      await mcpTransport?.close().catch(() => undefined);
      await context?.close().catch(() => undefined);
      shutdown.abort();
      await worker.stop().catch(() => undefined);
      await shutdownServerResources({
        server: httpServer,
        closeMcp: () => mcpHandler.close?.() ?? Promise.resolve(),
        closeDb: () => Promise.resolve(),
        timeoutMs: 3000,
      });
      await oidc.close().catch(() => undefined);
      if (separateWorkerDb) await separateWorkerDb.close().catch(() => undefined);
      await db.close().catch(() => undefined);
      rmSync(attachmentDir, { recursive: true, force: true });
      if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
      if (schema && pgConnectionString) {
        await dropPostgresSchema(pgConnectionString, schema).catch(() => undefined);
      }
    }

    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
