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
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAttachmentUseCases,
  createAuditBackpressureGuard,
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  type AuditBackpressureGuard,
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
  type MeResponse,
  type ProjectResponse,
  type ProjectSectionResponse,
  type ProjectViewTabListResponse,
  type ProjectViewTabResponse,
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
import { createApp, createNodeAppListener, runAdminCli } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage5c-exit-backup-auth-secret-32c";
const CIPHER_KEY = "prood-stage5c-exit-backup-cipher-key-32";
const OIDC_CLIENT_ID = "prood-stage5c-exit-client";
const OIDC_CLIENT_SECRET = "prood-stage5c-exit-client-secret";
const OIDC_PROVIDER_ID = "oidc-stage5c-exit";
const SHARED_LOGICAL_MCP_AUDIENCE = "https://prood.example.com/mcp";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (!valPresent(value)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }
}

function valPresent(val: string): boolean {
  return val.length > 0;
}

interface SigningKeyMaterial {
  kid: string;
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
}

function createRsaSigningKey(kid: string): SigningKeyMaterial {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const exported = publicKey.export({ format: "jwk" }) as Record<
    string,
    unknown
  >;
  return {
    kid,
    privateKey,
    publicJwk: {
      ...exported,
      kid,
      use: "sig",
      alg: "RS256",
    },
  };
}

function signRs256Jwt(
  key: SigningKeyMaterial,
  payload: Record<string, unknown>,
): string {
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

interface MockOidcUserSpec {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  acr?: string;
  amr?: string[];
}

async function readNodeRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendNodeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

async function startLocalOidcServer(getNowMs: () => number) {
  const activeKey = createRsaSigningKey("exit-kid-1");
  let nextAuthSpec: MockOidcUserSpec = {
    sub: "exit_admin_sub",
    email: "exit-admin@example.com",
    email_verified: true,
    name: "Exit Enterprise Admin",
    acr: "urn:mfa:2fa",
    amr: ["pwd", "mfa"],
  };

  interface AuthCodeRecord {
    spec: MockOidcUserSpec;
    codeChallenge: string;
    nonce: string;
    redirectUri: string;
  }
  const authCodes = new Map<string, AuthCodeRecord>();
  const accessTokenProfiles = new Map<string, MockOidcUserSpec>();

  const server: HttpServer = createServer(async (req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${host}`);
    const port = (server.address() as { port: number }).port;
    const issuer = `http://127.0.0.1:${port}`;

    if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
      return sendNodeJson(res, 200, {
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
        token_endpoint_auth_methods_supported: [
          "client_secret_post",
          "client_secret_basic",
        ],
        code_challenge_methods_supported: ["S256"],
      });
    }

    if (req.method === "GET" && url.pathname === "/.well-known/jwks.json") {
      return sendNodeJson(res, 200, { keys: [activeKey.publicJwk] });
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
        return sendNodeJson(res, 400, { error: "invalid_request" });
      }
      const code = `code_${randomBytes(12).toString("hex")}`;
      authCodes.set(code, {
        spec: { ...nextAuthSpec },
        codeChallenge,
        nonce,
        redirectUri,
      });
      const target = new URL(redirectUri);
      target.searchParams.set("code", code);
      target.searchParams.set("state", state);
      res.statusCode = 302;
      res.setHeader("location", target.toString());
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/oauth/token") {
      const params = new URLSearchParams(await readNodeRequestBody(req));
      const grantType = params.get("grant_type");
      const code = params.get("code") ?? "";
      const redirectUri = params.get("redirect_uri") ?? "";
      const codeVerifier = params.get("code_verifier") ?? "";
      let clientId = params.get("client_id") ?? "";
      let clientSecret = params.get("client_secret") ?? "";
      const authHeader = req.headers.authorization ?? "";
      if (authHeader.startsWith("Basic ")) {
        const decoded = Buffer.from(
          authHeader.slice("Basic ".length).trim(),
          "base64",
        ).toString("utf8");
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
        return sendNodeJson(res, 401, { error: "invalid_client" });
      }
      const record = authCodes.get(code);
      if (!record || record.redirectUri !== redirectUri) {
        return sendNodeJson(res, 400, { error: "invalid_grant" });
      }
      authCodes.delete(code);
      const computedChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      if (computedChallenge !== record.codeChallenge) {
        return sendNodeJson(res, 400, { error: "invalid_grant" });
      }
      const nowSec = Math.floor(getNowMs() / 1000);
      const idToken = signRs256Jwt(activeKey, {
        iss: issuer,
        sub: record.spec.sub,
        aud: OIDC_CLIENT_ID,
        iat: nowSec,
        exp: nowSec + 300,
        nonce: record.nonce,
        email: record.spec.email,
        email_verified: record.spec.email_verified,
        name: record.spec.name,
        ...(record.spec.acr ? { acr: record.spec.acr } : {}),
        ...(record.spec.amr ? { amr: record.spec.amr } : {}),
      });
      const accessToken = `idp_at_${randomBytes(12).toString("hex")}`;
      accessTokenProfiles.set(accessToken, record.spec);
      return sendNodeJson(res, 200, {
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
        access_token: accessToken,
      });
    }

    if (req.method === "GET" && url.pathname === "/oauth/userinfo") {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : "";
      const spec = accessTokenProfiles.get(token);
      if (!spec) {
        return sendNodeJson(res, 401, { error: "invalid_token" });
      }
      return sendNodeJson(res, 200, {
        sub: spec.sub,
        email: spec.email,
        email_verified: spec.email_verified,
        name: spec.name,
      });
    }

    return sendNodeJson(res, 404, { error: "not_found" });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  );

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local OIDC test server");
  }
  const issuer = `http://127.0.0.1:${addr.port}`;

  return {
    issuer,
    setNextAuthSpec(spec: MockOidcUserSpec) {
      nextAuthSpec = spec;
    },
    mintAccessToken(overrides: {
      aud?: string | string[];
      resource?: string;
      sub?: string;
      email?: string;
      email_verified?: boolean;
      scope?: string;
      iat?: number;
      exp?: number;
    } = {}): string {
      const nowSec = Math.floor(getNowMs() / 1000);
      return signRs256Jwt(activeKey, {
        iss: issuer,
        sub: overrides.sub ?? "exit_admin_sub",
        aud: overrides.aud ?? SHARED_LOGICAL_MCP_AUDIENCE,
        iat: overrides.iat ?? nowSec,
        exp: overrides.exp ?? nowSec + 300,
        client_id: "stage5c-exit-mcp-client",
        email: overrides.email ?? "exit-admin@example.com",
        email_verified: overrides.email_verified ?? true,
        scope:
          overrides.scope ??
          `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
        ...(overrides.resource !== undefined
          ? { resource: overrides.resource }
          : {}),
      });
    },
  };
}

async function startStage5cEnterpriseHost(params: {
  db: KyselyBackedDatabaseClient;
  issuer: string;
  attachmentDir: string;
  getNowMs: () => number;
  maxPending: number;
}): Promise<{
  baseURL: string;
  mcpResource: string;
  auditBackpressure: AuditBackpressureGuard;
  closeServer: () => Promise<void>;
}> {
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind Prood Stage 5C test server");
  }
  const baseURL = `http://127.0.0.1:${addr.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const clock = { now: () => new Date(params.getNowMs()) };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });
  const auditBackpressure = createAuditBackpressureGuard({
    uow: params.db.uow,
    clock,
    policy: {
      mode: "enforce",
      maxPending: params.maxPending,
      maxAgeSeconds: 1800,
      maxFailed: 100,
      cacheTtlMs: 0,
      retryAfterSeconds: 30,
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
    issuer: params.issuer,
    clientId: OIDC_CLIENT_ID,
    clientSecret: OIDC_CLIENT_SECRET,
    providerId: OIDC_PROVIDER_ID,
    discoveryUrl: `${params.issuer}/.well-known/openid-configuration`,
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
    mcpAudiences: [mcpResource, SHARED_LOGICAL_MCP_AUDIENCE],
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
    uow: params.db.uow,
    idGenerator,
    clock,
    onAuthFailure: (info) =>
      enterpriseAuthFailureHook ? enterpriseAuthFailureHook(info) : Promise.resolve(),
    onBreakGlassEvent: (info) =>
      enterpriseBreakGlassHook
        ? enterpriseBreakGlassHook(info as never)
        : Promise.resolve(),
    breakGlassCredentialVerifier: createBetterAuthBreakGlassVerifier(params.db),
  });

  const workUseCases = createWorkUseCases({
    uow: params.db.uow,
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
    uow: params.db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
    auditBackpressure,
  });
  const attachmentStorage = createLocalFsAttachmentStorage({
    rootDir: params.attachmentDir,
  });
  const attachmentUseCases = createAttachmentUseCases({
    uow: params.db.uow,
    idGenerator,
    clock,
    storage: attachmentStorage,
    authzEvaluator,
    auditBackpressure,
  });
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: params.db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
    auditBackpressure,
  });

  await grantTestClient(params.db.uow, "stage5c-exit-mcp-client");
  const mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: params.db.uow,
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
    authProfile: "enterprise",
    enterpriseBreakGlassEnabled: false,
    clock,
    dbHealth: params.db,
    auth,
    uow: params.db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    authzEvaluator,
    auditBackpressure,
    aiSecretCipher: createAiSecretCipher(CIPHER_KEY),
    attachmentStorage,
    trustedOrigins: [baseURL],
    realtimeHub,
    workflowApprovals,
  });

  httpServer.on("request", createNodeAppListener(app));

  let closed = false;
  const closeServer = async () => {
    if (closed) return;
    closed = true;
    await mcpHandler.close?.();
    await new Promise<void>((resolveClose, rejectClose) => {
      httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
    });
  };
  cleanups.push(closeServer);

  return {
    baseURL,
    mcpResource,
    auditBackpressure,
    closeServer,
  };
}

async function performEnterpriseOidcLogin(baseURL: string): Promise<CookieJar> {
  const jar = new CookieJar();
  const startRes = await fetch(
    `${baseURL}/api/auth/enterprise/login?return_to=${encodeURIComponent("/")}`,
    { redirect: "manual" },
  );
  expect(startRes.status).toBe(302);
  jar.updateFrom(startRes);

  const idpRes = await fetch(startRes.headers.get("location")!, {
    redirect: "manual",
  });
  expect(idpRes.status).toBe(302);

  const cbRes = await fetch(idpRes.headers.get("location")!, {
    redirect: "manual",
    headers: { cookie: jar.toHeader() },
  });
  expect(cbRes.status).toBe(302);
  expect(cbRes.headers.get("location")).toBe("/");
  jar.updateFrom(cbRes);
  expect(jar.has("prood_ent_session")).toBe(true);
  return jar;
}

async function apiJson<T>(
  baseURL: string,
  jar: CookieJar,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T; headers: Headers }> {
  const res = await fetch(`${baseURL}${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: baseURL,
      cookie: jar.toHeader(),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  const text = await res.text();
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : {}) as T,
    headers: res.headers,
  };
}

async function connectMcp(mcpResource: string, token: string): Promise<Client> {
  const client = new Client({
    name: "prood-stage5c-exit-client",
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  cleanups.push(async () => {
    await transport.close().catch(() => undefined);
  });
  return client;
}

describe(`Stage 5C Exit Backup & Recovery Contract (${targetDb})`, () => {
  it("preserves Enterprise OIDC identities, MCP external JWKS access & revocation, PR 47 UI state, and Capacity-Stop state/recovery across encrypted backup & restore", async () => {
    let nowMs = Date.now();
    const getNowMs = () => nowMs;
    const oidc = await startLocalOidcServer(getNowMs);
    const tempDir = mkdtempSync(join(tmpdir(), `prood-5c-exit-${targetDb}-`));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));
    const attachmentDir = join(tempDir, "attachments");

    let primarySqlitePath: string | null = null;
    let primarySchema: string | null = null;
    let pgUrl: string | null = null;
    let primaryDb: KyselyBackedDatabaseClient;

    if (targetDb === "sqlite") {
      primarySqlitePath = join(tempDir, "primary-5c.sqlite");
      primaryDb = createSqliteDatabase({ filePath: primarySqlitePath });
      cleanups.push(async () => {
        await primaryDb.close().catch(() => undefined);
      });
    } else {
      const connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
      }
      pgUrl = connectionString;
      primarySchema = `prood_5c_pri_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await createPostgresSchema(connectionString, primarySchema);
      primaryDb = createPostgresDatabase({ connectionString, schema: primarySchema });
      cleanups.push(async () => {
        await primaryDb.close().catch(() => undefined);
        await dropPostgresSchema(connectionString, primarySchema!).catch(() => undefined);
      });
    }

    const migration = await primaryDb.migrate();
    expect(migration.currentVersion).toBe(90);

    // Threshold maxPending = 6 allows seeding base records without blocking once drained,
    // then creating 7 undelivered events before taking the backup snapshot.
    const primaryHost = await startStage5cEnterpriseHost({
      db: primaryDb,
      issuer: oidc.issuer,
      attachmentDir,
      getNowMs,
      maxPending: 6,
    });

    // 1. Provision initial Enterprise instance admin via CLI & authenticate via OIDC PKCE
    const cliLines: string[] = [];
    const cliCode = await runAdminCli(
      [
        "admin",
        "external-admin",
        "--email",
        "exit-admin@example.com",
        "--name",
        "Exit Enterprise Admin",
      ],
      { db: primaryDb, writeLine: (line) => cliLines.push(line) },
    );
    expect(cliCode).toBe(0);
    const provisionedAdminId = (
      JSON.parse(cliLines[0]!) as { user: { id: string } }
    ).user.id;

    const adminJar = await performEnterpriseOidcLogin(primaryHost.baseURL);
    const meBefore = await apiJson<MeResponse>(
      primaryHost.baseURL,
      adminJar,
      "GET",
      "/api/v1/me",
    );
    expect(meBefore.status).toBe(200);
    expect(meBefore.data.user.id).toBe(provisionedAdminId);

    // 2. Seed workspace, project, section, PR 47 task fields (startOn/dueOn), and custom view tab (icon + subGroupBy + columnOrder + showEmptyGroups)
    const wsRes = await apiJson<CreateWorkspaceResponse>(
      primaryHost.baseURL,
      adminJar,
      "POST",
      "/api/v1/workspaces",
      { name: "Stage 5C Exit WS", slug: "stage5c-exit-ws" },
    );
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.data.workspace.id;

    const prjRes = await apiJson<ProjectResponse>(
      primaryHost.baseURL,
      adminJar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/projects`,
      { name: "Stage 5C Exit Project", visibility: "workspace" },
    );
    expect(prjRes.status).toBe(201);
    const projectId = prjRes.data.project.id;

    const secRes = await apiJson<ProjectSectionResponse>(
      primaryHost.baseURL,
      adminJar,
      "POST",
      `/api/v1/projects/${projectId}/sections`,
      { name: "Exit Audit Section" },
    );
    expect(secRes.status).toBe(201);
    const sectionId = secRes.data.section.id;

    const taskRes = await apiJson<TaskResponse>(
      primaryHost.baseURL,
      adminJar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Stage 5C Preserved Task",
        startOn: "2026-12-10",
        dueOn: "2026-12-24",
      },
    );
    expect(taskRes.status).toBe(201);
    const preservedTaskId = taskRes.data.task.id;

    const tabRes = await apiJson<ProjectViewTabResponse>(
      primaryHost.baseURL,
      adminJar,
      "POST",
      `/api/v1/projects/${projectId}/views`,
      {
        name: "Executive Focus",
        viewKind: "list",
        icon: "rocket",
        layout: {
          groupBy: "section",
          subGroupBy: "status",
          showEmptyGroups: false,
          columnOrder: ["dueOn", "startOn", "status", "assignee", "progress"],
        },
      },
    );
    expect(tabRes.status).toBe(201);
    const preservedTabId = tabRes.data.tab.id;

    // 3. Connect official @modelcontextprotocol/sdk client with pre-backup external OIDC token
    const preBackupMcpToken = oidc.mintAccessToken({
      aud: SHARED_LOGICAL_MCP_AUDIENCE,
      sub: "exit_admin_sub",
      email: "exit-admin@example.com",
      iat: Math.floor(nowMs / 1000) - 30,
    });
    const mcpPrimary = await connectMcp(primaryHost.mcpResource, preBackupMcpToken);
    const whoamiPrimary = await mcpPrimary.callTool({
      name: "whoami",
      arguments: {},
    });
    expect(whoamiPrimary.isError).not.toBe(true);
    expect(
      (JSON.parse((whoamiPrimary.content as Array<{ text: string }>)[0]!.text) as McpWhoamiResponse)
        .userId,
    ).toBe(provisionedAdminId);

    // 4. Push undelivered outbox_events past maxPending (6) so Capacity-Stop is active at backup time
    for (let i = 1; i <= 5; i += 1) {
      const filler = await apiJson<TaskResponse>(
        primaryHost.baseURL,
        adminJar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: `Backlog Filler Task ${i}` },
      );
      expect(filler.status).toBe(201);
    }
    const primaryBp = await apiJson<AuditBackpressureStatusResponse>(
      primaryHost.baseURL,
      adminJar,
      "GET",
      "/api/v1/admin/audit-backpressure",
    );
    expect(primaryBp.status).toBe(200);
    expect(primaryBp.data.active).toBe(true);
    expect(primaryBp.data.undelivered).toBeGreaterThanOrEqual(6);

    await primaryHost.closeServer();

    // Seed an active 'leased' outbox_events row before taking backup so we verify
    // finalizeRestore() clears stale leases back to 'pending'
    const leasedOutboxId = createSystemIdGenerator().next("out");
    await primaryDb.kysely
      .insertInto("outbox_events")
      .values({
        id: leasedOutboxId,
        event_id: createSystemIdGenerator().next("evt"),
        schema_version: 1,
        workspace_id: workspaceId,
        project_id: projectId,
        event_type: "task.created",
        action: "task.create",
        outcome: "succeeded",
        actor_user_id: provisionedAdminId,
        actor_type: "user",
        channel: "web",
        target_type: "task",
        target_id: preservedTaskId,
        reason_code: null,
        payload_json: "{}",
        occurred_at: new Date(getNowMs()).toISOString(),
        delivery_status: "leased",
        attempts: 1,
        next_attempt_at: new Date(getNowMs()).toISOString(),
        lease_owner: "wrk_pre_backup_stale",
        lease_expires_at: new Date(getNowMs() + 60_000).toISOString(),
        last_error: null,
        delivered_at: null,
        created_at: new Date(getNowMs()).toISOString(),
      })
      .execute();

    // 5. Encrypted Backup -> Wrong-Key Rejection -> Encrypted Restore -> Finalize Restore
    const backupKey = parseBackupKeyMaterial(randomBytes(32));
    const wrongKey = parseBackupKeyMaterial(randomBytes(32));
    const archivePath = join(tempDir, `stage5c-exit-${targetDb}.prood.bak`);

    let restoredDb: KyselyBackedDatabaseClient;
    if (targetDb === "sqlite") {
      const backupOut = await backupSqliteDatabase({
        sourcePath: primarySqlitePath!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(backupOut.encrypted).toBe(true);
      expect(backupOut.schemaVersion).toBe(90);

      await expect(
        restoreSqliteDatabase({
          inputPath: archivePath,
          targetPath: join(tempDir, "wrong-key.sqlite"),
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const restoredPath = join(tempDir, "restored-5c.sqlite");
      const restoreOut = await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: restoredPath,
        decryptionKey: backupKey,
      });
      expect(restoreOut.encrypted).toBe(true);
      restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(async () => restoredDb.close().catch(() => undefined));
    } else {
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: primarySchema!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(exported.encrypted).toBe(true);
      expect(exported.schemaVersion).toBe(90);

      const badSchema = `prood_5c_bad_${Date.now().toString(36)}`;
      await expect(
        importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: badSchema,
          inputPath: archivePath,
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const restoredSchema = `prood_5c_rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const imported = await importPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: restoredSchema,
        inputPath: archivePath,
        decryptionKey: backupKey,
      });
      expect(imported.encrypted).toBe(true);
      expect(imported.schemaVersion).toBe(90);
      restoredDb = createPostgresDatabase({
        connectionString: pgUrl!,
        schema: restoredSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close().catch(() => undefined);
        await dropPostgresSchema(pgUrl!, restoredSchema).catch(() => undefined);
      });
    }

    const postMigration = await restoredDb.migrate();
    expect(postMigration.currentVersion).toBe(90);
    expect(postMigration.appliedVersions).toEqual([]);

    const realtimeUc = createRealtimeUseCases({
      uow: restoredDb.uow,
      clock: { now: () => new Date(getNowMs()) },
      idGenerator: createSystemIdGenerator(),
    });
    const finalized = await realtimeUc.finalizeRestore();
    expect(finalized.epoch).toBeTruthy();

    const restoredLeasedRow = await restoredDb.kysely
      .selectFrom("outbox_events")
      .select(["delivery_status", "lease_owner", "lease_expires_at"])
      .where("id", "=", leasedOutboxId)
      .executeTakeFirst();
    expect(restoredLeasedRow).toEqual({
      delivery_status: "pending",
      lease_owner: null,
      lease_expires_at: null,
    });
    await primaryDb.close();

    // 6. Boot fresh Enterprise Host on Restored DB
    const restoredHost = await startStage5cEnterpriseHost({
      db: restoredDb,
      issuer: oidc.issuer,
      attachmentDir,
      getNowMs,
      maxPending: 6,
    });

    // A. Enterprise OIDC re-login binds to exact same user ID (zero duplicate user)
    oidc.setNextAuthSpec({
      sub: "exit_admin_sub",
      email: "exit-admin@example.com",
      email_verified: true,
      name: "Exit Enterprise Admin",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const restoredAdminJar = await performEnterpriseOidcLogin(restoredHost.baseURL);
    const meRestored = await apiJson<MeResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "GET",
      "/api/v1/me",
    );
    expect(meRestored.status).toBe(200);
    expect(meRestored.data.user.id).toBe(provisionedAdminId);

    // Same verified email under a different OIDC subject MUST be rejected (IDENTITY_CONFLICT -> 403)
    oidc.setNextAuthSpec({
      sub: "rogue_collision_sub",
      email: "exit-admin@example.com",
      email_verified: true,
      name: "Rogue Collision",
    });
    const colStart = await fetch(
      `${restoredHost.baseURL}/api/auth/enterprise/login`,
      { redirect: "manual" },
    );
    const colJar = new CookieJar();
    colJar.updateFrom(colStart);
    const colIdp = await fetch(colStart.headers.get("location")!, {
      redirect: "manual",
    });
    const colCb = await fetch(colIdp.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: colJar.toHeader() },
    });
    expect(colCb.status).toBe(403);

    // B. Pre-backup external JWKS token still authenticates against /mcp with AccessKit dual parity
    const mcpRestored = await connectMcp(
      restoredHost.mcpResource,
      preBackupMcpToken,
    );
    const listTasksMcp = await mcpRestored.callTool({
      name: "list_tasks",
      arguments: {
        projectRef: projectId,
        workspaceId,
      },
    });
    expect(listTasksMcp.isError).not.toBe(true);
    expect((listTasksMcp.content as Array<{ text: string }>)[0]!.text).toContain(
      "Stage 5C Preserved Task",
    );

    // C. PR 47 task startOn/dueOn and custom view tab (icon + layout) survive restore intact
    const taskAfter = await apiJson<TaskResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "GET",
      `/api/v1/tasks/${preservedTaskId}`,
    );
    expect(taskAfter.status).toBe(200);
    expect(taskAfter.data.task.startOn).toBe("2026-12-10");
    expect(taskAfter.data.task.dueOn).toBe("2026-12-24");

    const tabsAfter = await apiJson<ProjectViewTabListResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "GET",
      `/api/v1/projects/${projectId}/views`,
    );
    expect(tabsAfter.status).toBe(200);
    const restoredTab = tabsAfter.data.tabs.find((t) => t.id === preservedTabId);
    expect(restoredTab).toBeTruthy();
    expect(restoredTab?.icon).toBe("rocket");
    expect(restoredTab?.layout).toMatchObject({
      groupBy: "section",
      subGroupBy: "status",
      showEmptyGroups: false,
      columnOrder: ["dueOn", "startOn", "status", "assignee", "progress"],
    });

    // D. Capacity-Stop persists across restore: high-risk HTTP & MCP fail closed with 503 AUDIT_BACKPRESSURE, reads stay live
    const bpBeforeDrain = await apiJson<AuditBackpressureStatusResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "GET",
      "/api/v1/admin/audit-backpressure",
    );
    expect(bpBeforeDrain.status).toBe(200);
    expect(bpBeforeDrain.data.active).toBe(true);

    const blockedBulk = await apiJson<{ error: { code: string } }>(
      restoredHost.baseURL,
      restoredAdminJar,
      "POST",
      `/api/v1/projects/${projectId}/tasks/bulk`,
      { action: "delete", taskIds: [preservedTaskId], expectedVersions: { [preservedTaskId]: taskRes.data.task.version } },
    );
    expect(blockedBulk.status).toBe(503);
    expect(blockedBulk.data.error.code).toBe("AUDIT_BACKPRESSURE");
    expect(blockedBulk.headers.get("retry-after")).toBe("30");

    const mcpBlockedSection = await mcpRestored.callTool({
      name: "delete_project_section",
      arguments: { projectId, sectionId, expectedVersion: 1 },
    });
    expect(mcpBlockedSection.isError).toBe(true);
    const mcpErrJson = JSON.parse(
      (mcpBlockedSection.content as Array<{ text: string }>)[0]!.text,
    ) as { error: { status: number; code: string } };
    expect(mcpErrJson.error.status).toBe(503);
    expect(mcpErrJson.error.code).toBe("AUDIT_BACKPRESSURE");

    // E. Worker outbox drain clears Capacity-Stop automatically -> blocked high-risk bulk delete succeeds
    const deliveredIds: string[] = [];
    const drainWorker = createProodWorker({
      uow: restoredDb.uow,
      clock: { now: () => new Date(getNowMs()) },
      idGenerator: createSystemIdGenerator(),
      pollIntervalMs: 100,
      outboxDispatcher: async (event) => {
        deliveredIds.push(event.eventId);
      },
    });
    for (let i = 0; i < 10; i += 1) {
      const processed = await drainWorker.runOutboxBatchOnce();
      if (processed === 0) break;
    }
    expect(deliveredIds.length).toBeGreaterThanOrEqual(6);
    restoredHost.auditBackpressure.invalidateCache();

    const bpAfterDrain = await apiJson<AuditBackpressureStatusResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "GET",
      "/api/v1/admin/audit-backpressure",
    );
    expect(bpAfterDrain.status).toBe(200);
    expect(bpAfterDrain.data.active).toBe(false);

    const resumedBulk = await apiJson<BulkTaskEditResponse>(
      restoredHost.baseURL,
      restoredAdminJar,
      "POST",
      `/api/v1/projects/${projectId}/tasks/bulk`,
      { action: "delete", taskIds: [preservedTaskId], expectedVersions: { [preservedTaskId]: taskRes.data.task.version } },
    );
    expect(resumedBulk.status).toBe(200);

    // F. Durable tokens_valid_after revocation immediately rejects pre-backup external MCP token
    nowMs += 5_000;
    const signOutRes = await fetch(`${restoredHost.baseURL}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: restoredAdminJar.toHeader(),
        origin: restoredHost.baseURL,
      },
      body: "{}",
    });
    expect(signOutRes.status).toBe(200);

    const revokedMcpRes = await fetch(restoredHost.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${preBackupMcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "whoami", arguments: {} },
      }),
    });
    expect(revokedMcpRes.status).toBe(401);
  });
});
