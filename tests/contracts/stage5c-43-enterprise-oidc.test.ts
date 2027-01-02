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
import { afterEach, describe, expect, it } from "vitest";
import {
  createAttachmentUseCases,
  createIdentityUseCases,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  isIdentityConflictError,
  type AuthProfileInfo,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type CreateWorkspaceResponse,
  type DbDriverKind,
  type McpWhoamiResponse,
  type MeResponse,
  type ProjectResponse,
} from "@prood/contracts";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import {
  createBetterAuthAdapter,
  createBetterAuthBreakGlassVerifier,
} from "@prood/integration-better-auth";
import {
  createEnterpriseOidcAdapter,
  type EnterpriseOidcConfig,
} from "@prood/integration-enterprise-oidc";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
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
  runAdminCli,
} from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage5c-43-enterprise-oidc-test-secret-32c";
const OIDC_CLIENT_ID = "prood-enterprise-client";
const OIDC_CLIENT_SECRET = "prood-enterprise-client-secret";
const OIDC_PROVIDER_ID = "oidc-local-test";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-ent-oidc-sqlite-"));
    const db = createSqliteDatabase({ filePath: join(dir, "ent.sqlite") });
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
  const schema = `prood_ent_${Date.now().toString(36)}_${Math.random()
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
      if (value === "") {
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
  headerExtras: Record<string, unknown> = {},
): string {
  const header = Buffer.from(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT",
      kid: key.kid,
      ...headerExtras,
    }),
  ).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = cryptoSign(
    "sha256",
    Buffer.from(`${header}.${body}`, "utf8"),
    key.privateKey,
  ).toString("base64url");
  return `${header}.${body}.${signature}`;
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

interface MockOidcUserSpec {
  sub: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  acr?: string;
  amr?: string[];
  nonceOverride?: string;
  audOverride?: string | string[];
  azpOverride?: string;
  scope?: string;
  omitEmailFromIdToken?: boolean;
  omitEmailVerifiedFromIdToken?: boolean;
  userInfoEmailOverride?: string;
  omitUserInfoSub?: boolean;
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

async function startLocalOidcServer(
  getNowMs: () => number,
  options: { redirect?: { path: string; sent: number; followed: number }; trailingSlash?: boolean; clientSecretBasicOnly?: boolean } = {},
) {
  let keys: SigningKeyMaterial[] = [createRsaSigningKey("kid-1")];
  const rogueKey = createRsaSigningKey("kid-rogue");
  let jwksFetchCount = 0;

  let nextAuthSpec: MockOidcUserSpec = {
    sub: "oidc_user_alice",
    email: "alice.enterprise@example.com",
    email_verified: true,
    name: "Alice Enterprise",
    acr: "urn:mfa:2fa",
    amr: ["pwd", "mfa"],
    scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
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
    const prefix = options.trailingSlash ? "/tenant" : "";
    const endpointOrigin = `http://127.0.0.1:${port}${prefix}`;
    const issuer = options.trailingSlash ? `${endpointOrigin}/` : endpointOrigin;
    if (options.redirect && url.pathname === options.redirect.path) {
      options.redirect.sent++;
      res.writeHead(307, { location: "/destination" });
      return res.end();
    }
    if (options.redirect && url.pathname === "/destination") {
      options.redirect.followed++;
      return sendNodeJson(res, 400, {});
    }
    const discoveryPath = `${prefix}/.well-known/openid-configuration`;

    if (req.method === "GET" && url.pathname === discoveryPath) {
      return sendNodeJson(res, 200, {
        issuer,
        authorization_endpoint: `${endpointOrigin}/oauth/authorize`,
        token_endpoint: `${endpointOrigin}/oauth/token`,
        jwks_uri: `${endpointOrigin}/.well-known/jwks.json`,
        userinfo_endpoint: `${endpointOrigin}/oauth/userinfo`,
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
        token_endpoint_auth_methods_supported: options.clientSecretBasicOnly
          ? ["client_secret_basic"]
          : ["client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }

    if (req.method === "GET" && url.pathname === `${prefix}/.well-known/jwks.json`) {
      jwksFetchCount += 1;
      return sendNodeJson(res, 200, {
        keys: keys.map((k) => k.publicJwk),
      });
    }

    if (req.method === "GET" && url.pathname === `${prefix}/oauth/authorize`) {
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

    if (req.method === "POST" && url.pathname === `${prefix}/oauth/token`) {
      const bodyStr = await readNodeRequestBody(req);
      const params = new URLSearchParams(bodyStr);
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
      } else if (options.clientSecretBasicOnly) {
        return sendNodeJson(res, 401, { error: "invalid_client" });
      }

      if (
        grantType !== "authorization_code" ||
        clientId !== OIDC_CLIENT_ID ||
        clientSecret !== OIDC_CLIENT_SECRET
      ) {
        return sendNodeJson(res, 401, { error: "invalid_client" });
      }

      const record = authCodes.get(code);
      if (!record) {
        return sendNodeJson(res, 400, { error: "invalid_grant" });
      }
      authCodes.delete(code);

      if (record.redirectUri !== redirectUri) {
        return sendNodeJson(res, 400, { error: "invalid_grant" });
      }
      const computedChallenge = createHash("sha256")
        .update(codeVerifier)
        .digest("base64url");
      if (computedChallenge !== record.codeChallenge) {
        return sendNodeJson(res, 400, { error: "invalid_grant" });
      }

      const nowSec = Math.floor(getNowMs() / 1000);
      const activeKey = keys[0]!;
      const idPayload: Record<string, unknown> = {
        iss: issuer,
        sub: record.spec.sub,
        aud: record.spec.audOverride ?? OIDC_CLIENT_ID,
        iat: nowSec,
        exp: nowSec + 300,
        nonce: record.spec.nonceOverride ?? record.nonce,
        ...(record.spec.azpOverride !== undefined
          ? { azp: record.spec.azpOverride }
          : {}),
        ...(record.spec.acr ? { acr: record.spec.acr } : {}),
        ...(record.spec.amr ? { amr: record.spec.amr } : {}),
      };
      if (!record.spec.omitEmailFromIdToken) {
        idPayload.email = record.spec.email;
        if (
          record.spec.email_verified !== undefined &&
          !record.spec.omitEmailVerifiedFromIdToken
        ) {
          idPayload.email_verified = record.spec.email_verified;
        }
        if (record.spec.name !== undefined) {
          idPayload.name = record.spec.name;
        }
      }

      const idToken = signRs256Jwt(activeKey, idPayload);
      const accessToken = `idp_at_${randomBytes(12).toString("hex")}`;
      accessTokenProfiles.set(accessToken, record.spec);

      return sendNodeJson(res, 200, {
        token_type: "Bearer",
        expires_in: 300,
        id_token: idToken,
        access_token: accessToken,
      });
    }

    if (req.method === "GET" && url.pathname === `${prefix}/oauth/userinfo`) {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length).trim()
        : "";
      const spec = accessTokenProfiles.get(token);
      if (!spec) {
        return sendNodeJson(res, 401, { error: "invalid_token" });
      }
      return sendNodeJson(res, 200, {
        ...(spec.omitUserInfoSub ? {} : { sub: spec.sub }),
        email: spec.userInfoEmailOverride ?? spec.email,
        email_verified: spec.email_verified ?? false,
        name: spec.name ?? spec.email,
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
  const issuer = options.trailingSlash
    ? `http://127.0.0.1:${addr.port}/tenant/`
    : `http://127.0.0.1:${addr.port}`;

  return {
    issuer,
    setNextAuthSpec(spec: MockOidcUserSpec) {
      nextAuthSpec = spec;
    },
    rotateKeys(newKid = "kid-2"): SigningKeyMaterial {
      const rotated = createRsaSigningKey(newKid);
      keys = [rotated];
      return rotated;
    },
    mintAccessToken(
      overrides: {
        iss?: string;
        aud?: string | string[];
        resource?: string;
        sub?: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
        scope?: string;
        scp?: string[];
        acr?: string;
        amr?: string[];
        iat?: number;
        exp?: number;
        cnf?: Record<string, unknown>;
        signingKey?: SigningKeyMaterial;
      } = {},
    ): string {
      const nowSec = Math.floor(getNowMs() / 1000);
      const signingKey = overrides.signingKey ?? keys[0]!;
      const payload: Record<string, unknown> = {
        iss: overrides.iss ?? issuer,
        sub: overrides.sub ?? "oidc_user_alice",
        aud: overrides.aud ?? "https://invalid-placeholder",
        iat: overrides.iat ?? nowSec,
        exp: overrides.exp ?? nowSec + 300,
        client_id: "external-mcp-cli",
        ...(overrides.resource !== undefined
          ? { resource: overrides.resource }
          : {}),
        ...(overrides.email !== undefined ? { email: overrides.email } : {}),
        ...(overrides.email_verified !== undefined
          ? { email_verified: overrides.email_verified }
          : {}),
        ...(overrides.name !== undefined ? { name: overrides.name } : {}),
        ...(overrides.scope !== undefined ? { scope: overrides.scope } : {}),
        ...(overrides.scp !== undefined ? { scp: overrides.scp } : {}),
        ...(overrides.acr !== undefined ? { acr: overrides.acr } : {}),
        ...(overrides.amr !== undefined ? { amr: overrides.amr } : {}),
        ...(overrides.cnf !== undefined ? { cnf: overrides.cnf } : {}),
      };
      return signRs256Jwt(signingKey, payload);
    },
    getJwksFetchCount() {
      return jwksFetchCount;
    },
    getRogueKey() {
      return rogueKey;
    },
  };
}

async function startProodHost(
  db: KyselyBackedDatabaseClient,
  options:
    | { profile: "standalone" }
    | {
        profile: "enterprise";
        issuer: string;
        requiredAcrValues?: string[];
        requiredAmrValues?: string[];
        breakGlass?: { enabled: boolean; allowlistedEmails: string[]; sessionTtlSeconds?: number };
        getNowMs?: () => number;
      },
) {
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
    throw new Error("Failed to bind ephemeral Prood HTTP test port");
  }
  const baseURL = `http://127.0.0.1:${addr.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const clock = {
    now: () =>
      new Date(
        options.profile === "enterprise" && options.getNowMs
          ? options.getNowMs()
          : Date.now(),
      ),
  };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator();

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

  const enterpriseConfig: EnterpriseOidcConfig | null =
    options.profile === "enterprise"
      ? {
          issuer: options.issuer,
          clientId: OIDC_CLIENT_ID,
          clientSecret: OIDC_CLIENT_SECRET,
          providerId: OIDC_PROVIDER_ID,
          discoveryUrl: `${options.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
          scopes: ["openid", "profile", "email"],
          mcpScopes: [
            "openid",
            "profile",
            "email",
            MCP_READ_SCOPE,
            MCP_WRITE_SCOPE,
          ],
          mcpResource,
          mcpAudiences: [mcpResource],
          requiredAcrValues: options.requiredAcrValues ?? [],
          requiredAmrValues: options.requiredAmrValues ?? [],
          sessionTtlSeconds: 3600,
          clockToleranceSeconds: 10,
          breakGlass: {
            enabled: options.breakGlass?.enabled ?? false,
            allowlistedEmails: options.breakGlass?.allowlistedEmails ?? [],
            sessionTtlSeconds: options.breakGlass?.sessionTtlSeconds ?? 900,
          },
        }
      : null;

  const auth =
    options.profile === "enterprise" && enterpriseConfig
      ? createEnterpriseOidcAdapter({
          config: enterpriseConfig,
          secret: AUTH_SECRET,
          baseURL,
          uow: db.uow,
          idGenerator,
          clock,
          onAuthFailure: (info) =>
            enterpriseAuthFailureHook
              ? enterpriseAuthFailureHook(info)
              : Promise.resolve(),
          onBreakGlassEvent: (info) =>
            enterpriseBreakGlassHook
              ? enterpriseBreakGlassHook(info as never)
              : Promise.resolve(),
          ...(enterpriseConfig.breakGlass.enabled
            ? {
                breakGlassCredentialVerifier:
                  createBetterAuthBreakGlassVerifier(db),
              }
            : {}),
        })
      : createBetterAuthAdapter({
          db,
          secret: AUTH_SECRET,
          baseURL,
          trustedOrigins: [baseURL],
          mcpResource,
          clock,
        });

  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    auth,
    authzEvaluator,
  });

  if (options.profile === "enterprise") {
    enterpriseAuthFailureHook = (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "web",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      });
    enterpriseBreakGlassHook = (info) =>
      workUseCases.recordBreakGlassEvent(info as never);
  }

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
    storage: {
      putObject: async () => undefined,
      getObject: async () => null,
      deleteObject: async () => undefined,
    } as never,
    authzEvaluator,
  });
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  if (options.profile === "enterprise") await grantTestClient(db.uow, "external-mcp-cli");
  const mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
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
    authProfile: options.profile,
    enterpriseBreakGlassEnabled: Boolean(enterpriseConfig?.breakGlass.enabled),
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    authzEvaluator,
    trustedOrigins: [baseURL],
    realtimeHub,
    workflowApprovals,
  });

  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  return {
    baseURL,
    mcpResource,
    auth,
    mcpHandler,
  };
}

async function performEnterpriseOidcLogin(
  baseURL: string,
  returnTo = "/",
  expectedLocation = returnTo,
): Promise<CookieJar> {
  const { jar, cbRes } = await enterpriseCallback(baseURL, returnTo);
  expect(cbRes.status).toBe(302);
  expect(cbRes.headers.get("location")).toBe(expectedLocation);
  jar.updateFrom(cbRes);
  expect(jar.has("prood_ent_session")).toBe(true);
  return jar;
}

async function enterpriseCallback(
  baseURL: string,
  returnTo = "/",
) {
  const jar = new CookieJar();
  const startRes = await fetch(
    `${baseURL}/api/auth/enterprise/login?return_to=${encodeURIComponent(returnTo)}`,
    { redirect: "manual" },
  );
  expect(startRes.status).toBe(302);
  jar.updateFrom(startRes);

  const idpAuthLocation = startRes.headers.get("location");
  expect(idpAuthLocation).toBeTruthy();

  const idpRes = await fetch(idpAuthLocation!, { redirect: "manual" });
  expect(idpRes.status).toBe(302);
  const callbackLocation = idpRes.headers.get("location");
  expect(callbackLocation).toBeTruthy();

  const cbRes = await fetch(callbackLocation!, {
    redirect: "manual",
    headers: { cookie: jar.toHeader() },
  });
  return { jar, cbRes };
}

async function connectMcpClient(
  mcpResource: string,
  accessToken: string,
): Promise<Client> {
  const client = new Client({
    name: "prood-stage5c-43-test-client",
    version: "1.0.0",
  });
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
    requestInit: {
      headers: {
        authorization: `Bearer ${accessToken}`,
      },
    },
  });
  await client.connect(transport);
  cleanups.push(async () => {
    await transport.close().catch(() => undefined);
  });
  return client;
}

async function issueStandaloneOAuthToken(db: Awaited<ReturnType<typeof createIsolatedDb>>, params: {
  baseURL: string;
  cookieJar: CookieJar;
  scope: string;
  resource: string;
}): Promise<string> {
  const redirectUri = "http://127.0.0.1:49199/callback";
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
      client_name: "Standalone Regression Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: params.scope,
    }),
  });
  expect(regRes.status).toBe(201);
  const clientReg = (await regRes.json()) as { client_id: string };
  await grantTestClient(db.uow, clientReg.client_id);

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

  const consentRes = await fetch(authUrl.toString(), {
    headers: {
      accept: "text/html",
      cookie: params.cookieJar.toHeader(),
    },
    redirect: "manual",
  });
  let location = consentRes.headers.get("location");
  if (consentRes.status === 200) {
    const redirectJson = (await consentRes.json()) as {
      redirect?: boolean;
      url?: string;
    };
    location = redirectJson.url ?? null;
  } else {
    expect(consentRes.status).toBe(302);
  }
  expect(location).toBeTruthy();
  const consentUrl = new URL(location!, params.baseURL);
  let code = consentUrl.searchParams.get("code");
  if (!code) {
    const oauthQuery = consentUrl.search.slice(1);
    expect(oauthQuery).toBeTruthy();

    const approveRes = await fetch(`${params.baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: params.cookieJar.toHeader(),
        origin: params.baseURL,
      },
      body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
    });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as {
      redirect?: boolean;
      url?: string;
      redirect_uri?: string;
    };
    const cbUrl = new URL(approved.url ?? approved.redirect_uri!);
    code = cbUrl.searchParams.get("code");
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

describe(`Stage 5C PR 43 (5C-02) Enterprise IdP & MCP External Token Verification [${targetDb}]`, () => {
  it("preserves Standalone Better Auth + DCR + MCP OAuth flow (AC-05, AC-19, AC-38)", async () => {
    const db = await createIsolatedDb();
    await enableExampleDomainSignups(db);
    const server = await startProodHost(db, { profile: "standalone" });

    const profileRes = await fetch(`${server.baseURL}/api/v1/auth/profile`);
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()) as AuthProfileInfo;
    expect(profile).toEqual({
      contractVersion: CONTRACT_VERSION,
      profile: "standalone",
      localPasswordLoginEnabled: true,
      oidcLoginPath: null,
      breakGlassEnabled: false,
      bootstrapRequired: true,
    });

    const asMetaRes = await fetch(
      `${server.baseURL}/.well-known/oauth-authorization-server`,
    );
    expect(asMetaRes.status).toBe(200);

    const jar = new CookieJar();
    const signUpRes = await fetch(`${server.baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
      },
      body: JSON.stringify({
        email: "standalone-user@example.com",
        password: "Password123!",
        name: "Standalone User",
      }),
    });
    expect(signUpRes.status).toBe(200);
    jar.updateFrom(signUpRes);

    const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;

    const token = await issueStandaloneOAuthToken(db, {
      baseURL: server.baseURL,
      cookieJar: jar,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      resource: server.mcpResource,
    });
    const mcpClient = await connectMcpClient(server.mcpResource, token);
    const whoamiResult = await mcpClient.callTool({
      name: "whoami",
      arguments: {},
    });
    const whoamiPayload = JSON.parse(
      (whoamiResult.content as Array<{ text: string }>)[0]!.text,
    ) as McpWhoamiResponse;
    expect(whoamiPayload.userId).toBe(me.user.id);
    expect(whoamiPayload.email).toBe("standalone-user@example.com");
  });

  it.each(["/oauth/token", "/.well-known/jwks.json", "/oauth/userinfo"])(
    "stops login on a redirect from %s", async (path) => {
      const redirect = { path, sent: 0, followed: 0 };
      const oidc = await startLocalOidcServer(Date.now, { redirect });
      oidc.setNextAuthSpec({
        sub: "test", email: "user@example.com", email_verified: true, omitEmailFromIdToken: true,
      });
      const server = await startProodHost(await createIsolatedDb(), {
        profile: "enterprise", issuer: oidc.issuer,
      });
      const { jar, cbRes } = await enterpriseCallback(server.baseURL);
      jar.updateFrom(cbRes);
      expect(redirect.sent).toBeGreaterThan(0);
      expect(redirect.followed).toBe(0);
      expect(jar.has("prood_ent_session")).toBe(false);
      expect(cbRes.status).toBeGreaterThanOrEqual(400);
    },
  );

  it("supports Enterprise OIDC PKCE Web login -> /api/v1 -> /mcp external JWKS with key rotation & sign-out (AC-04, AC-06, AC-19, AC-22, AC-38)", async () => {
    let nowMs = Date.now();
    const oidc = await startLocalOidcServer(() => nowMs);
    const db = await createIsolatedDb();
    const server = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      getNowMs: () => nowMs,
    });

    const profileRes = await fetch(`${server.baseURL}/api/v1/auth/profile`);
    expect(profileRes.status).toBe(200);
    expect(await profileRes.json()).toEqual({
      contractVersion: CONTRACT_VERSION,
      profile: "enterprise",
      localPasswordLoginEnabled: false,
      oidcLoginPath: "/api/auth/enterprise/login",
      breakGlassEnabled: false,
      bootstrapRequired: false,
    });

    // Protected resource metadata points to external AS & advertises MCP scopes; local AS metadata is disabled
    const prRes = await fetch(
      `${server.baseURL}/.well-known/oauth-protected-resource`,
    );
    expect(prRes.status).toBe(200);
    const prMeta = (await prRes.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(prMeta.resource).toBe(server.mcpResource);
    expect(prMeta.authorization_servers).toEqual([oidc.issuer]);
    expect(prMeta.scopes_supported).toContain(MCP_READ_SCOPE);
    expect(prMeta.scopes_supported).toContain(MCP_WRITE_SCOPE);

    const prMcpRes = await fetch(
      `${server.baseURL}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(prMcpRes.status).toBe(200);
    expect(await prMcpRes.json()).toEqual(prMeta);
    expect(prMeta).toEqual({
      resource: server.mcpResource,
      authorization_servers: [oidc.issuer],
      scopes_supported: expect.arrayContaining([MCP_READ_SCOPE, MCP_WRITE_SCOPE]),
      bearer_methods_supported: ["header"],
    });
    expect((await fetch(server.baseURL + "/.well-known/oauth-authorization-server/api/auth")).status).toBe(404);

    const asRes = await fetch(
      `${server.baseURL}/.well-known/oauth-authorization-server`,
    );
    expect(asRes.status).toBe(404);
    const jwksRes = await fetch(`${server.baseURL}/api/auth/jwks`);
    expect(jwksRes.status).toBe(404);

    // Unauthenticated /api/v1/me is rejected fail-closed
    const unauthMe = await fetch(`${server.baseURL}/api/v1/me`);
    expect(unauthMe.status).toBe(401);

    // Provision initial Enterprise instance administrator via explicit external-admin CLI path
    const cliLines: string[] = [];
    const cliCode = await runAdminCli(
      [
        "admin",
        "external-admin",
        "--email",
        "alice.oidc@example.com",
        "--name",
        "Alice OIDC",
      ],
      { db, writeLine: (line) => cliLines.push(line) },
    );
    expect(cliCode).toBe(0);
    const cliOut = JSON.parse(cliLines[0]!) as {
      user: { id: string; email: string; isInstanceAdmin: boolean };
    };
    expect(cliOut.user.email).toBe("alice.oidc@example.com");
    expect(cliOut.user.isInstanceAdmin).toBe(true);

    // Second external-admin provisioning must fail closed once an active admin exists
    const dupLines: string[] = [];
    const dupCode = await runAdminCli(
      [
        "admin",
        "external-admin",
        "--email",
        "bob@example.com",
        "--name",
        "Bob",
      ],
      { db, writeLine: (line) => dupLines.push(line) },
    );
    expect(dupCode).toBe(1);

    // Perform OIDC PKCE S256 login (userinfo fallback also works if email omitted from ID token)
    oidc.setNextAuthSpec({
      sub: "alice_ext_sub_1",
      email: "alice.oidc@example.com",
      email_verified: true,
      name: "Alice OIDC",
      omitEmailFromIdToken: true,
    });
    const jar = await performEnterpriseOidcLogin(server.baseURL);

    const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    expect(me.user.id).toBe(cliOut.user.id);
    expect(me.user.email).toBe("alice.oidc@example.com");
    expect(me.user.isInstanceAdmin).toBe(true);

    // Verify auth_identities links to OIDC provider, NOT better-auth
    const identities = await db.kysely
      .selectFrom("auth_identities")
      .select(["auth_provider", "auth_subject"])
      .where("user_id", "=", me.user.id)
      .execute();
    expect(identities).toEqual([
      { auth_provider: OIDC_PROVIDER_ID, auth_subject: "alice_ext_sub_1" },
    ]);

    // Pre-provisioned Enterprise instance admin can immediately create workspace & project via OIDC Web session
    const wsRes = await fetch(`${server.baseURL}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: jar.toHeader(),
        origin: server.baseURL,
      },
      body: JSON.stringify({ name: "Ent Corp", slug: "ent-corp" }),
    });
    expect(wsRes.status).toBe(201);
    const wsBody = (await wsRes.json()) as CreateWorkspaceResponse;

    const projRes = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wsBody.workspace.id}/projects`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: jar.toHeader(),
          origin: server.baseURL,
        },
        body: JSON.stringify({
          name: "OIDC Project",
          visibility: "workspace",
        }),
      },
    );
    expect(projRes.status).toBe(201);
    const projBody = (await projRes.json()) as ProjectResponse;

    // Connect real MCP SDK client with external IdP JWT (using Azure/Entra-style scp array too)
    const extToken1 = oidc.mintAccessToken({
      sub: "alice_ext_sub_1",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scp: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE],
      email: "alice.oidc@example.com",
      email_verified: true,
    });
    const mcpClient1 = await connectMcpClient(server.mcpResource, extToken1);
    const whoamiRes = await mcpClient1.callTool({
      name: "whoami",
      arguments: {},
    });
    const whoami = JSON.parse(
      (whoamiRes.content as Array<{ text: string }>)[0]!.text,
    ) as McpWhoamiResponse;
    expect(whoami.userId).toBe(me.user.id);

    const createdTask = await mcpClient1.callTool({
      name: "create_task",
      arguments: {
        projectRef: projBody.project.id,
        workspaceId: wsBody.workspace.id,
        title: "Verify Enterprise MCP Task",
        idempotencyKey: "ent_oidc_task_1",
      },
    });
    expect(createdTask.isError).not.toBe(true);

    // Rotate IdP signing key (kid-1 -> kid-2) and call MCP immediately (triggers JWKS cache refresh)
    oidc.rotateKeys("kid-2");
    const extToken2 = oidc.mintAccessToken({
      sub: "alice_ext_sub_1",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: `${MCP_REQUIRED_WHOAMI_SCOPE} ${MCP_READ_SCOPE}`,
      email: "alice.oidc@example.com",
      email_verified: true,
    });
    const mcpClient2 = await connectMcpClient(server.mcpResource, extToken2);
    const listTasksRes = await mcpClient2.callTool({
      name: "list_tasks",
      arguments: {
        projectRef: projBody.project.id,
        workspaceId: wsBody.workspace.id,
      },
    });
    expect(listTasksRes.isError).not.toBe(true);
    const listText = (listTasksRes.content as Array<{ text: string }>)[0]!.text;
    expect(listText).toContain("Verify Enterprise MCP Task");

    // Sign out invalidates Web session even if old cookie header is replayed
    const oldCookieHeader = jar.toHeader();
    const signOutRes = await fetch(`${server.baseURL}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: oldCookieHeader,
        origin: server.baseURL,
      },
      body: "{}",
    });
    expect(signOutRes.status).toBe(200);

    const afterSignOutMe = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: oldCookieHeader },
    });
    expect(afterSignOutMe.status).toBe(401);

    // Simulate server restart / peer instance with fresh in-memory state: signed-out cookie remains rejected via DB tokens_valid_after
    const restartedAdapter = createEnterpriseOidcAdapter({
      config: {
        issuer: oidc.issuer,
        clientId: OIDC_CLIENT_ID,
        clientSecret: OIDC_CLIENT_SECRET,
        providerId: OIDC_PROVIDER_ID,
        discoveryUrl: `${oidc.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
        scopes: ["openid", "profile", "email"],
        mcpScopes: ["openid", "profile", "email", MCP_READ_SCOPE, MCP_WRITE_SCOPE],
        mcpResource: server.mcpResource,
        mcpAudiences: [server.mcpResource],
        requiredAcrValues: [],
        requiredAmrValues: [],
        sessionTtlSeconds: 3600,
        clockToleranceSeconds: 10,
        breakGlass: { enabled: false, allowlistedEmails: [], sessionTtlSeconds: 900 },
      },
      secret: AUTH_SECRET,
      baseURL: server.baseURL,
      uow: db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
    });
    expect(
      await restartedAdapter.getSession(new Headers({ cookie: oldCookieHeader })),
    ).toBeNull();

    // Fresh OIDC re-login succeeds cleanly even immediately after sign-out
    const reLoginJar = await performEnterpriseOidcLogin(server.baseURL);
    const reLoginMe = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: reLoginJar.toHeader() },
    });
    expect(reLoginMe.status).toBe(200);

    // Second consecutive sign-out under the same clock instant revokes the iatMs-bumped session durably too
    const reCookieHeader = reLoginJar.toHeader();
    const reSignOutRes = await fetch(`${server.baseURL}/api/auth/sign-out`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: reCookieHeader,
        origin: server.baseURL,
      },
      body: "{}",
    });
    expect(reSignOutRes.status).toBe(200);
    expect(
      await restartedAdapter.getSession(new Headers({ cookie: reCookieHeader })),
    ).toBeNull();

    // Out-of-order / concurrent older cutoff cannot regress durable tokens_valid_after
    const signedOutUser = await db.uow.run((repos) =>
      repos.users.findByEmail("alice.oidc@example.com"),
    );
    expect(signedOutUser?.tokensValidAfter).toBeTruthy();
    const durableCutoff = signedOutUser!.tokensValidAfter!;
    const olderCutoffIso = new Date(Date.parse(durableCutoff) - 60_000).toISOString();
    await db.uow.run((repos) =>
      repos.users.advanceTokensValidAfter!(
        signedOutUser!.id,
        olderCutoffIso,
        olderCutoffIso,
      ),
    );
    const afterOlderAttempt = await db.uow.run((repos) =>
      repos.users.findById(signedOutUser!.id),
    );
    expect(afterOlderAttempt?.tokensValidAfter).toBe(durableCutoff);
    expect(
      await restartedAdapter.getSession(new Headers({ cookie: reCookieHeader })),
    ).toBeNull();
  });

  it("preserves trailing-slash OIDC issuer identifiers, supports client_secret_basic & return_to deep links, and bounds unknown-kid JWKS refreshes", async () => {
    const nowMs = Date.now();
    const oidc = await startLocalOidcServer(() => nowMs, {
      trailingSlash: true,
      clientSecretBasicOnly: true,
    });
    expect(oidc.issuer.endsWith("/tenant/")).toBe(true);

    const db = await createIsolatedDb();
    const cliCode = await runAdminCli(
      [
        "admin",
        "external-admin",
        "--email",
        "slash-admin@example.com",
        "--name",
        "Slash Admin",
        "--provider",
        OIDC_PROVIDER_ID,
        "--subject",
        "slash_sub_1",
      ],
      { db, writeLine: () => undefined },
    );
    expect(cliCode).toBe(0);

    const server = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      getNowMs: () => nowMs,
    });

    oidc.setNextAuthSpec({
      sub: "slash_sub_1",
      email: "slash-admin@example.com",
      email_verified: true,
      name: "Slash Admin",
    });
    const deepLink = "/invite?token=inv_deep_link_123";
    const jar = await performEnterpriseOidcLogin(server.baseURL, deepLink);
    // Embedded tab / triple-slash open-redirect smuggle is rejected back to "/"
    await performEnterpriseOidcLogin(
      server.baseURL,
      "/\t/attacker.example",
      "/",
    );
    await performEnterpriseOidcLogin(
      server.baseURL,
      "///attacker.example",
      "/",
    );
    const meRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    expect(me.user.isInstanceAdmin).toBe(true);

    // Flooding unknown-kid tokens triggers at most 1 forced JWKS refresh inside cooldown window
    const beforeFlood = oidc.getJwksFetchCount();
    const rogueToken = oidc.mintAccessToken({
      sub: "slash_sub_1",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      signingKey: oidc.getRogueKey(),
    });
    await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(server.mcpResource, {
          method: "POST",
          headers: {
            authorization: `Bearer ${rogueToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      ),
    );
    expect(oidc.getJwksFetchCount() - beforeFlood).toBeLessThanOrEqual(1);

    const extToken = oidc.mintAccessToken({
      sub: "slash_sub_1",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      email: "slash-admin@example.com",
      email_verified: true,
    });
    const mcpClient = await connectMcpClient(server.mcpResource, extToken);
    const whoamiRes = await mcpClient.callTool({ name: "whoami", arguments: {} });
    const whoami = JSON.parse(
      (whoamiRes.content as Array<{ text: string }>)[0]!.text,
    ) as McpWhoamiResponse;
    expect(whoami.userId).toBe(me.user.id);
  });

  it("rejects forged/wrong-iss/wrong-aud/wrong-resource/expired/MFA/scope/disabled/revoked/unverified/cross-IdP tokens without auto-linking (AC-06, AC-07, AC-12, AC-22)", async () => {
    let nowMs = Date.now();
    const oidc = await startLocalOidcServer(() => nowMs);
    const db = await createIsolatedDb();
    const server = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      requiredAcrValues: ["urn:mfa:2fa"],
      requiredAmrValues: ["mfa"],
      getNowMs: () => nowMs,
    });

    // 1. Pre-seed an existing Better Auth user in DB for collision testing
    const idGen = createSystemIdGenerator();
    const existingUserId = idGen.next("usr");
    const nowIso = new Date(nowMs).toISOString();
    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: existingUserId,
        email: "victim@example.com",
        displayName: "Victim User",
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: "ba_victim_subj_1",
        userId: existingUserId,
        createdAt: nowIso,
      });
    });

    // Cross-IdP collision via OIDC Web callback MUST be rejected without linking
    oidc.setNextAuthSpec({
      sub: "attacker_ext_sub",
      email: "victim@example.com",
      email_verified: true,
      name: "Attacker Same Email",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const loginStart = await fetch(`${server.baseURL}/api/auth/enterprise/login`, {
      redirect: "manual",
    });
    const loginJar = new CookieJar();
    loginJar.updateFrom(loginStart);
    const idpStep = await fetch(loginStart.headers.get("location")!, {
      redirect: "manual",
    });
    const collisionCb = await fetch(idpStep.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: loginJar.toHeader() },
    });
    expect(collisionCb.status).toBe(403);
    const collisionBody = (await collisionCb.json()) as {
      error: { messageKey: string };
    };
    expect(collisionBody.error.messageKey).toBe("error.identityConflict");

    // Verify auth_identities was NOT modified
    const victimIdentitiesAfterWeb = await db.kysely
      .selectFrom("auth_identities")
      .select(["auth_provider", "auth_subject"])
      .where("user_id", "=", existingUserId)
      .execute();
    expect(victimIdentitiesAfterWeb).toEqual([
      { auth_provider: "better-auth", auth_subject: "ba_victim_subj_1" },
    ]);

    // Replay of consumed OIDC transaction cookie/state MUST fail 401
    const replayCb = await fetch(idpStep.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: loginJar.toHeader() },
    });
    expect(replayCb.status).toBe(401);

    // Cross-IdP collision via /mcp Bearer token MUST also be rejected
    const collisionToken = oidc.mintAccessToken({
      sub: "attacker_ext_sub",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      email: "victim@example.com",
      email_verified: true,
    });
    const collisionMcpRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${collisionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(collisionMcpRes.status).toBe(401);

    const victimIdentitiesAfterMcp = await db.kysely
      .selectFrom("auth_identities")
      .select(["auth_provider", "auth_subject"])
      .where("user_id", "=", existingUserId)
      .execute();
    expect(victimIdentitiesAfterMcp).toEqual([
      { auth_provider: "better-auth", auth_subject: "ba_victim_subj_1" },
    ]);

    // 2. Unverified email rejected on OIDC callback & /mcp (zero user row created)
    oidc.setNextAuthSpec({
      sub: "unverified_sub_1",
      email: "unverified@example.com",
      email_verified: false,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const uvStart = await fetch(`${server.baseURL}/api/auth/enterprise/login`, {
      redirect: "manual",
    });
    const uvJar = new CookieJar();
    uvJar.updateFrom(uvStart);
    const uvIdp = await fetch(uvStart.headers.get("location")!, {
      redirect: "manual",
    });
    const uvCb = await fetch(uvIdp.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: uvJar.toHeader() },
    });
    expect(uvCb.status).toBe(403);

    const unverifiedToken = oidc.mintAccessToken({
      sub: "unverified_sub_1",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      email: "unverified@example.com",
      email_verified: false,
    });
    const uvMcp = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${unverifiedToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(uvMcp.status).toBe(401);
    const createdUnverified = await db.uow.run((r) =>
      r.users.findByEmail("unverified@example.com"),
    );
    expect(createdUnverified).toBeNull();

    // 3. Invalid signature / wrong iss / wrong aud / wrong resource / expired / missing MFA
    const baseValidOpts = {
      sub: "alice_mfa_sub",
      aud: server.mcpResource,
      resource: server.mcpResource,
      scope: MCP_REQUIRED_WHOAMI_SCOPE,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      email: "alice.mfa@example.com",
      email_verified: true,
    };

    const rejectedTokens = [
      oidc.mintAccessToken({ ...baseValidOpts, signingKey: oidc.getRogueKey() }),
      oidc.mintAccessToken({ ...baseValidOpts, iss: "https://evil-idp.example" }),
      oidc.mintAccessToken({ ...baseValidOpts, aud: "https://other-api.example" }),
      oidc.mintAccessToken({
        ...baseValidOpts,
        resource: `${server.baseURL}/other-resource`,
      }),
      oidc.mintAccessToken({
        ...baseValidOpts,
        iat: Math.floor(nowMs / 1000) - 600,
        exp: Math.floor(nowMs / 1000) - 60,
      }),
      oidc.mintAccessToken({ ...baseValidOpts, acr: "urn:loa:1", amr: ["pwd"] }),
      oidc.mintAccessToken({ ...baseValidOpts, cnf: { jkt: "dpop-thumbprint" } }),
    ];

    for (const badTok of rejectedTokens) {
      const res = await fetch(server.mcpResource, {
        method: "POST",
        headers: {
          authorization: `Bearer ${badTok}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(res.status).toBe(401);
    }

    // Wrong scope returns 403 insufficient_scope on tools/call before dispatching
    const lowScopeToken = oidc.mintAccessToken({
      ...baseValidOpts,
      scope: `openid profile ${MCP_READ_SCOPE}`,
    });
    const lowScopeRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${lowScopeToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_task", arguments: {} },
      }),
    });
    expect(lowScopeRes.status).toBe(403);
    expect(lowScopeRes.headers.get("www-authenticate")).toContain(
      "insufficient_scope",
    );

    // Nonce mismatch rejected on OIDC callback
    oidc.setNextAuthSpec({
      sub: "nonce_mismatch_sub",
      email: "alice.mfa@example.com",
      email_verified: true,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      nonceOverride: "wrong_nonce_value",
    });
    const nmStart = await fetch(`${server.baseURL}/api/auth/enterprise/login`, {
      redirect: "manual",
    });
    const nmJar = new CookieJar();
    nmJar.updateFrom(nmStart);
    const nmIdp = await fetch(nmStart.headers.get("location")!, {
      redirect: "manual",
    });
    const nmCb = await fetch(nmIdp.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: nmJar.toHeader() },
    });
    expect(nmCb.status).toBe(401);

    // Divergent ID-token email (omitting email_verified) + different UserInfo verified email MUST be rejected
    oidc.setNextAuthSpec({
      sub: "divergent_email_sub",
      email: "victim@example.com",
      email_verified: true,
      omitEmailVerifiedFromIdToken: true,
      userInfoEmailOverride: "attacker-owned@example.com",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const divStart = await fetch(`${server.baseURL}/api/auth/enterprise/login`, {
      redirect: "manual",
    });
    const divJar = new CookieJar();
    divJar.updateFrom(divStart);
    const divIdp = await fetch(divStart.headers.get("location")!, {
      redirect: "manual",
    });
    const divCb = await fetch(divIdp.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: divJar.toHeader() },
    });
    expect(divCb.status).toBe(403);

    // UserInfo response omitting `sub` MUST be rejected with 401 OIDC_USERINFO_SUBJECT_MISMATCH
    oidc.setNextAuthSpec({
      sub: "missing_ui_sub",
      email: "victim@example.com",
      email_verified: true,
      omitEmailFromIdToken: true,
      omitUserInfoSub: true,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const uiMissingStart = await fetch(
      `${server.baseURL}/api/auth/enterprise/login`,
      { redirect: "manual" },
    );
    const uiMissingJar = new CookieJar();
    uiMissingJar.updateFrom(uiMissingStart);
    const uiMissingIdp = await fetch(uiMissingStart.headers.get("location")!, {
      redirect: "manual",
    });
    const uiMissingCb = await fetch(uiMissingIdp.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: uiMissingJar.toHeader() },
    });
    expect(uiMissingCb.status).toBe(401);

    // 4. Valid MFA user logs in -> test session revocation (tokens_valid_after) & user disablement (disabled_at)
    oidc.setNextAuthSpec({
      sub: "alice_mfa_sub",
      email: "alice.mfa@example.com",
      email_verified: true,
      name: "Alice MFA",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const validJar = await performEnterpriseOidcLogin(server.baseURL);
    const validMeRes = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: validJar.toHeader() },
    });
    expect(validMeRes.status).toBe(200);
    const validUserId = ((await validMeRes.json()) as MeResponse).user.id;

    const preRevokeMcpToken = oidc.mintAccessToken({
      ...baseValidOpts,
      iat: Math.floor(nowMs / 1000) - 5,
    });
    const mcpPreRevoke = await connectMcpClient(
      server.mcpResource,
      preRevokeMcpToken,
    );
    const preWhoami = await mcpPreRevoke.callTool({
      name: "whoami",
      arguments: {},
    });
    expect(preWhoami.isError).not.toBe(true);

    // Advance clock +10s and revoke user sessions (sets tokens_valid_after)
    nowMs += 10_000;
    await server.auth.revokeUserSessions!({
      userId: validUserId as never,
      email: "alice.mfa@example.com",
      identities: [],
    });

    // Old Web cookie AND pre-revocation MCP token MUST be rejected
    const webAfterRevoke = await fetch(`${server.baseURL}/api/v1/me`, {
      headers: { cookie: validJar.toHeader() },
    });
    expect(webAfterRevoke.status).toBe(401);

    const mcpAfterRevokeRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${preRevokeMcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpAfterRevokeRes.status).toBe(401);

    // Fresh token issued AFTER tokens_valid_after succeeds
    nowMs += 5_000;
    const postRevokeMcpToken = oidc.mintAccessToken({
      ...baseValidOpts,
      iat: Math.floor(nowMs / 1000),
    });
    const mcpPostRevoke = await connectMcpClient(
      server.mcpResource,
      postRevokeMcpToken,
    );
    const postWhoami = await mcpPostRevoke.callTool({
      name: "whoami",
      arguments: {},
    });
    expect(postWhoami.isError).not.toBe(true);

    // Disable user -> Web login callback AND new /mcp token rejected
    const disabledAtIso = new Date(nowMs).toISOString();
    await db.uow.run(async (repos) => {
      await repos.users.setDisabled(
        validUserId as never,
        disabledAtIso,
        disabledAtIso,
      );
    });
    const mcpDisabledRes = await fetch(server.mcpResource, {
      method: "POST",
      headers: {
        authorization: `Bearer ${postRevokeMcpToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpDisabledRes.status).toBe(401);

    // 5. Distinct subjects differing only by whitespace ("pad_sub" vs " pad_sub ") stay isolated
    oidc.setNextAuthSpec({
      sub: "pad_sub",
      email: "pad.one@example.com",
      email_verified: true,
      name: "Pad One",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const padOneJar = await performEnterpriseOidcLogin(server.baseURL);
    const padOneMe = (await (
      await fetch(`${server.baseURL}/api/v1/me`, {
        headers: { cookie: padOneJar.toHeader() },
      })
    ).json()) as MeResponse;

    oidc.setNextAuthSpec({
      sub: " pad_sub ",
      email: "pad.two@example.com",
      email_verified: true,
      name: "Pad Two",
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
    });
    const padTwoJar = await performEnterpriseOidcLogin(server.baseURL);
    const padTwoMe = (await (
      await fetch(`${server.baseURL}/api/v1/me`, {
        headers: { cookie: padTwoJar.toHeader() },
      })
    ).json()) as MeResponse;
    expect(padTwoMe.user.id).not.toBe(padOneMe.user.id);

    const padTwoMcpToken = oidc.mintAccessToken({
      ...baseValidOpts,
      sub: " pad_sub ",
      email: "pad.two@example.com",
      email_verified: true,
      iat: Math.floor(nowMs / 1000),
    });
    const mcpPadTwo = await connectMcpClient(server.mcpResource, padTwoMcpToken);
    const padTwoWhoami = JSON.parse(
      ((
        await mcpPadTwo.callTool({ name: "whoami", arguments: {} })
      ).content as Array<{ text: string }>)[0]!.text,
    ) as McpWhoamiResponse;
    expect(padTwoWhoami.userId).toBe(padTwoMe.user.id);
    expect(padTwoWhoami.userId).not.toBe(padOneMe.user.id);

    // 6. Concurrent claim race on an identity-free pre-provisioned user serializes via row lock
    const raceDb = await createIsolatedDb();
    const raceWork = createWorkUseCases({
      uow: raceDb.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
    });
    const preRaceUser = await raceWork.createExternalInitialAdmin({
      email: "race-claim@example.com",
      displayName: "Race Claim User",
    });
    expect(preRaceUser.ok).toBe(true);
    if (!preRaceUser.ok) {
      throw new Error("Expected preRaceUser creation to succeed");
    }
    const raceIdentityUseCases = createIdentityUseCases({
      uow: raceDb.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
    });
    const [raceA, raceB] = await Promise.allSettled([
      raceIdentityUseCases.resolveProodUser({
        sessionId: "race_s1",
        authProvider: OIDC_PROVIDER_ID,
        authSubject: "race_sub_a",
        email: "race-claim@example.com",
        emailVerified: true,
        name: "Race A",
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
      }),
      raceIdentityUseCases.resolveProodUser({
        sessionId: "race_s2",
        authProvider: OIDC_PROVIDER_ID,
        authSubject: "race_sub_b",
        email: "race-claim@example.com",
        emailVerified: true,
        name: "Race B",
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
      }),
    ]);
    const raceFulfilled = [raceA, raceB].filter((r) => r.status === "fulfilled");
    const raceRejected = [raceA, raceB].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(raceFulfilled).toHaveLength(1);
    expect(raceRejected).toHaveLength(1);
    expect(isIdentityConflictError(raceRejected[0]!.reason)).toBe(true);
    const claimedIdentities = await raceDb.uow.run((repos) =>
      repos.users.listAuthIdentitiesForUser(preRaceUser.data.user.id),
    );
    expect(claimedIdentities).toHaveLength(1);

    // Check failure outbox events were recorded
    const outbox = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "payload_json"])
      .where("event_type", "=", "auth.failed")
      .execute();
    const reasons = outbox.map((r) => {
      const parsed = JSON.parse(r.payload_json) as { reasonCode?: string };
      return parsed.reasonCode;
    });
    expect(reasons).toContain("IDENTITY_CONFLICT");
    expect(reasons).toContain("OIDC_INVALID_STATE");
    expect(reasons).toContain("EMAIL_VERIFICATION_REQUIRED");
    expect(reasons).toContain("OIDC_NONCE_MISMATCH");
  });

  it("blocks local sign-up, local sign-in, DCR, bootstrap, unauthenticated invite accept, and password reset in Enterprise mode (AC-05, AC-12, AC-40)", async () => {
    const oidc = await startLocalOidcServer(() => Date.now());
    const db = await createIsolatedDb();
    const server = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
    });

    const checks: Array<{ path: string; body: unknown; expectedKey: string }> = [
      {
        path: "/api/auth/sign-up/email",
        body: { email: "new@example.com", password: "Password123!", name: "New" },
        expectedKey: "error.enterpriseAuthOnly",
      },
      {
        path: "/api/auth/sign-in/email",
        body: { email: "new@example.com", password: "Password123!" },
        expectedKey: "error.enterpriseAuthOnly",
      },
      {
        path: "/api/auth/oauth2/register",
        body: {
          client_name: "Rogue DCR Client",
          redirect_uris: ["http://127.0.0.1:49000/cb"],
        },
        expectedKey: "error.enterpriseOAuthDisabled",
      },
      {
        path: "/api/v1/bootstrap/admin",
        body: {
          bootstrapToken: "tok",
          email: "admin@example.com",
          password: "Password123!",
          displayName: "Admin",
        },
        expectedKey: "error.enterpriseAuthOnly",
      },
      {
        path: "/api/v1/invitations/accept",
        body: {
          token: "inv_tok",
          password: "Password123!",
          displayName: "Invitee",
        },
        expectedKey: "error.enterpriseAuthOnly",
      },
      {
        path: "/api/v1/auth/password-reset/complete",
        body: { token: "reset_tok", newPassword: "Password123!" },
        expectedKey: "error.enterpriseAuthOnly",
      },
    ];

    for (const check of checks) {
      const res = await fetch(`${server.baseURL}${check.path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.baseURL,
        },
        body: JSON.stringify(check.body),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { messageKey: string } };
      expect(body.error.messageKey).toBe(check.expectedKey);
    }

    const outbox = await db.kysely
      .selectFrom("outbox_events")
      .select(["payload_json"])
      .where("event_type", "=", "auth.failed")
      .execute();
    const payloads = outbox.map(
      (r) => JSON.parse(r.payload_json) as { reasonCode?: string; path?: string },
    );
    const reasons = payloads.map((p) => p.reasonCode);
    const paths = payloads.map((p) => p.path);
    expect(reasons).toContain("LOCAL_SIGNUP_DISABLED_IN_ENTERPRISE");
    expect(reasons).toContain("LOCAL_SIGNIN_DISABLED_IN_ENTERPRISE");
    expect(reasons).toContain("LOCAL_OAUTH_DISABLED_IN_ENTERPRISE");
    expect(paths).toContain("/api/v1/bootstrap/admin");
    expect(paths).toContain("/api/v1/invitations/accept");
    expect(paths).toContain("/api/v1/auth/password-reset/complete");
  });

  it("enforces fail-closed break-glass defaults, allowlist + instance-admin-only + credential checks, and records auth.break_glass.* audits (AC-12, AC-41)", async () => {
    const oidc = await startLocalOidcServer(() => Date.now());

    // Part A: Disabled by default -> 403 + auth.break_glass.denied
    const dbDisabled = await createIsolatedDb();
    const serverDisabled = await startProodHost(dbDisabled, {
      profile: "enterprise",
      issuer: oidc.issuer,
    });
    const disabledRes = await fetch(
      `${serverDisabled.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: serverDisabled.baseURL,
        },
        body: JSON.stringify({
          email: "emergency@example.com",
          password: "EmergencyPassword123!",
        }),
      },
    );
    expect(disabledRes.status).toBe(403);
    const disabledEvents = await dbDisabled.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "payload_json"])
      .where("event_type", "=", "auth.break_glass.denied")
      .execute();
    expect(disabledEvents.length).toBe(1);
    expect(JSON.parse(disabledEvents[0]!.payload_json)).toMatchObject({
      reasonCode: "BREAK_GLASS_DISABLED",
    });

    // Part B: Enabled with allowlist -> seed Better Auth credential users via temporary Standalone adapter
    const db = await createIsolatedDb();
    await enableExampleDomainSignups(db);
    const bootstrapPort = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL: "http://127.0.0.1:3999",
      trustedOrigins: ["http://127.0.0.1:3999"],
      mcpResource: "http://127.0.0.1:3999/mcp",
    });
    const idGen = createSystemIdGenerator();
    const idUseCases = createIdentityUseCases({
      uow: db.uow,
      idGenerator: idGen,
      clock: { now: () => new Date() },
    });

    const bgCred = await bootstrapPort.createCredentialUser!({
      email: "emergency@example.com",
      displayName: "Emergency Admin",
      password: "EmergencyPassword123!",
      emailVerified: true,
    });
    const bgUser = await idUseCases.resolveProodUser({
      sessionId: "seed_bg",
      authProvider: bgCred.authProvider,
      authSubject: bgCred.authSubject,
      email: "emergency@example.com",
      emailVerified: true,
      name: "Emergency Admin",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", bgUser.id)
      .execute();

    // Also seed a non-admin allowlisted user to confirm isInstanceAdmin requirement
    const regularCred = await bootstrapPort.createCredentialUser!({
      email: "regular-allowlisted@example.com",
      displayName: "Regular Allowlisted",
      password: "RegularPassword123!",
      emailVerified: true,
    });
    await idUseCases.resolveProodUser({
      sessionId: "seed_reg",
      authProvider: regularCred.authProvider,
      authSubject: regularCred.authSubject,
      email: "regular-allowlisted@example.com",
      emailVerified: true,
      name: "Regular Allowlisted",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const entServer = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      breakGlass: {
        enabled: true,
        allowlistedEmails: [
          "emergency@example.com",
          "regular-allowlisted@example.com",
          "mismatch-admin@example.com",
          "disabled-admin@example.com",
        ],
        sessionTtlSeconds: 600,
      },
    });

    // Cross-site request blocked by mutatingApiGuard
    const crossSiteRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({
          email: "emergency@example.com",
          password: "EmergencyPassword123!",
        }),
      },
    );
    expect(crossSiteRes.status).toBe(403);

    // Non-allowlisted email rejected 403
    const nonAllowRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "other@example.com",
          password: "Password123!",
        }),
      },
    );
    expect(nonAllowRes.status).toBe(403);

    // Non-instance-admin allowlisted user rejected 403
    const nonAdminRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "regular-allowlisted@example.com",
          password: "RegularPassword123!",
        }),
      },
    );
    expect(nonAdminRes.status).toBe(403);

    // Wrong password rejected 401
    const wrongPassRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "emergency@example.com",
          password: "WrongPassword!",
        }),
      },
    );
    expect(wrongPassRes.status).toBe(401);

    // Mismatched better-auth subject binding -> 403 BREAK_GLASS_IDENTITY_MISMATCH
    const mismatchCred = await bootstrapPort.createCredentialUser!({
      email: "mismatch-admin@example.com",
      displayName: "Mismatch Admin",
      password: "MismatchPassword123!",
      emailVerified: true,
    });
    const mismatchUid = idGen.next("usr");
    await db.uow.run(async (repos) => {
      const nowIso = new Date().toISOString();
      await repos.users.create({
        id: mismatchUid,
        email: "mismatch-admin@example.com",
        displayName: "Mismatch Admin",
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: `${mismatchCred.authSubject}_other`,
        userId: mismatchUid,
        createdAt: nowIso,
      });
    });
    await db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", mismatchUid)
      .execute();
    // Temporarily test with mismatch-admin allowlisted via a dedicated server instance or direct allowlist:
    // Reuse allowlist including mismatch-admin and disabled-admin below.

    // Disabled allowlisted instance admin -> 403 BREAK_GLASS_USER_DISABLED
    const disabledAdminCred = await bootstrapPort.createCredentialUser!({
      email: "disabled-admin@example.com",
      displayName: "Disabled Admin",
      password: "DisabledPassword123!",
      emailVerified: true,
    });
    const disabledAdminUser = await idUseCases.resolveProodUser({
      sessionId: "seed_dis_admin",
      authProvider: disabledAdminCred.authProvider,
      authSubject: disabledAdminCred.authSubject,
      email: "disabled-admin@example.com",
      emailVerified: true,
      name: "Disabled Admin",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await db.kysely
      .updateTable("users")
      .set({
        is_instance_admin: 1,
        disabled_at: new Date().toISOString(),
      })
      .where("id", "=", disabledAdminUser.id)
      .execute();

    const mismatchRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "mismatch-admin@example.com",
          password: "MismatchPassword123!",
        }),
      },
    );
    expect(mismatchRes.status).toBe(403);

    const disabledAdminRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "disabled-admin@example.com",
          password: "DisabledPassword123!",
        }),
      },
    );
    expect(disabledAdminRes.status).toBe(403);

    // Valid allowlisted instance admin succeeds -> short-lived cookie + audit event
    const okRes = await fetch(
      `${entServer.baseURL}/api/auth/enterprise/break-glass`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: entServer.baseURL,
        },
        body: JSON.stringify({
          email: "emergency@example.com",
          password: "EmergencyPassword123!",
        }),
      },
    );
    expect(okRes.status).toBe(200);
    const bgJar = new CookieJar();
    bgJar.updateFrom(okRes);
    const okBody = (await okRes.json()) as {
      breakGlass: boolean;
      user: { id: string; isInstanceAdmin: boolean };
    };
    expect(okBody.breakGlass).toBe(true);
    expect(okBody.user.id).toBe(bgUser.id);
    expect(okBody.user.isInstanceAdmin).toBe(true);

    const meRes = await fetch(`${entServer.baseURL}/api/v1/me`, {
      headers: { cookie: bgJar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    expect(me.user.id).toBe(bgUser.id);
    expect(me.user.isInstanceAdmin).toBe(true);

    // Rapid repeated break-glass guesses hit 429 RATE_LIMITED with Retry-After and record audit
    let gotRateLimited = false;
    let retryAfterHeader: string | null = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const rlRes = await fetch(
        `${entServer.baseURL}/api/auth/enterprise/break-glass`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: entServer.baseURL,
          },
          body: JSON.stringify({
            email: "emergency@example.com",
            password: "WrongPassword!",
          }),
        },
      );
      if (rlRes.status === 429) {
        gotRateLimited = true;
        retryAfterHeader = rlRes.headers.get("retry-after");
        break;
      }
    }
    expect(gotRateLimited).toBe(true);
    expect(Number(retryAfterHeader)).toBeGreaterThan(0);

    const bgEvents = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "payload_json"])
      .where("event_type", "in", [
        "auth.break_glass.denied",
        "auth.break_glass.succeeded",
      ])
      .execute();
    const deniedReasons = bgEvents
      .filter((e) => e.event_type === "auth.break_glass.denied")
      .map(
        (e) =>
          (JSON.parse(e.payload_json) as { reasonCode?: string }).reasonCode,
      );
    expect(deniedReasons).toContain("BREAK_GLASS_NOT_ALLOWLISTED");
    expect(deniedReasons).toContain("BREAK_GLASS_REQUIRES_INSTANCE_ADMIN");
    expect(deniedReasons).toContain("BREAK_GLASS_INVALID_CREDENTIALS");
    expect(deniedReasons).toContain("BREAK_GLASS_IDENTITY_MISMATCH");
    expect(deniedReasons).toContain("BREAK_GLASS_USER_DISABLED");
    expect(deniedReasons).toContain("BREAK_GLASS_RATE_LIMITED");

    const succeeded = bgEvents.filter(
      (e) => e.event_type === "auth.break_glass.succeeded",
    );
    expect(succeeded.length).toBe(1);
    expect(JSON.parse(succeeded[0]!.payload_json)).toMatchObject({
      reasonCode: "BREAK_GLASS_AUTHENTICATED",
      userId: bgUser.id,
    });
  });

  it("revokes break-glass sessions when disabled/unlisted, ignores X-Forwarded-For, blocks oversized bodies & Enterprise password-reset-token, and rejects discovery http downgrade (Hardening-5Ca)", async () => {
    const db = await createIsolatedDb();
    let nowMs = Date.now();
    const oidc = await startLocalOidcServer(() => nowMs);

    const server = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      getNowMs: () => nowMs,
      breakGlass: {
        enabled: true,
        allowlistedEmails: ["emergency5ca@example.com"],
        sessionTtlSeconds: 1800,
      },
    });

    const userId = await (async () => {
      await enableExampleDomainSignups(db);
      const bootstrapPort = createBetterAuthAdapter({
        db,
        secret: AUTH_SECRET,
        baseURL: server.baseURL,
        trustedOrigins: [server.baseURL],
        mcpResource: server.mcpResource,
      });
      const idUseCases = createIdentityUseCases({
        uow: db.uow,
        idGenerator: createSystemIdGenerator(),
        clock: { now: () => new Date(nowMs) },
      });
      const cred = await bootstrapPort.createCredentialUser!({
        email: "emergency5ca@example.com",
        displayName: "BG 5Ca",
        password: "BgSecret5Ca!99",
        emailVerified: true,
      });
      const resolved = await idUseCases.resolveProodUser({
        sessionId: "seed_bg5ca",
        authProvider: cred.authProvider,
        authSubject: cred.authSubject,
        email: "emergency5ca@example.com",
        emailVerified: true,
        name: "BG 5Ca",
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      });
      await db.kysely
        .updateTable("users")
        .set({ is_instance_admin: 1 })
        .where("id", "=", resolved.id)
        .execute();
      return resolved.id;
    })();

    // Log in with Break-Glass
    const bgLogin = await fetch(`${server.baseURL}/api/auth/enterprise/break-glass`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.baseURL },
      body: JSON.stringify({
        email: "emergency5ca@example.com",
        password: "BgSecret5Ca!99",
      }),
    });
    expect(bgLogin.status).toBe(200);
    const bgJar = new CookieJar();
    bgJar.updateFrom(bgLogin);

    // Password reset token issuance must be blocked in Enterprise mode
    const wsRes = await fetch(`${server.baseURL}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: bgJar.toHeader(),
        origin: server.baseURL,
      },
      body: JSON.stringify({ name: "BG 5Ca WS", slug: "bg-5ca-ws" }),
    });
    expect(wsRes.status).toBe(201);
    const wsId = ((await wsRes.json()) as CreateWorkspaceResponse).workspace.id;
    const resetIssue = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wsId}/members/${userId}/password-reset-token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: bgJar.toHeader(),
          origin: server.baseURL,
        },
        body: "{}",
      },
    );
    expect(resetIssue.status).toBe(403);

    // Oversized >16 KiB Break-Glass body returns 413 PAYLOAD_TOO_LARGE
    const largeRes = await fetch(`${server.baseURL}/api/auth/enterprise/break-glass`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.baseURL },
      body: JSON.stringify({ email: "emergency5ca@example.com", password: "x".repeat(20_000) }),
    });
    expect(largeRes.status).toBe(413);

    // Rotating X-Forwarded-For cannot reset per-source or per-email limits
    let saw429 = false;
    for (let i = 0; i < 6; i += 1) {
      const spoofed = await fetch(`${server.baseURL}/api/auth/enterprise/break-glass`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: server.baseURL,
          "x-forwarded-for": `203.0.113.${10 + i}`,
        },
        body: JSON.stringify({
          email: "emergency5ca@example.com",
          password: "WrongPassword!",
        }),
      });
      if (spoofed.status === 429) {
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);

    // Restart with Break-Glass DISABLED -> pre-existing Break-Glass cookie immediately returns 401
    const restartedDisabled = createEnterpriseOidcAdapter({
      config: {
        issuer: oidc.issuer,
        clientId: OIDC_CLIENT_ID,
        clientSecret: OIDC_CLIENT_SECRET,
        providerId: OIDC_PROVIDER_ID,
        discoveryUrl: `${oidc.issuer}/.well-known/openid-configuration`,
        scopes: ["openid", "profile", "email"],
        mcpResource: server.mcpResource,
        mcpAudiences: [server.mcpResource],
        requiredAcrValues: [],
        requiredAmrValues: [],
        sessionTtlSeconds: 3600,
        clockToleranceSeconds: 10,
        breakGlass: {
          enabled: false,
          allowlistedEmails: [],
          sessionTtlSeconds: 900,
        },
      },
      secret: AUTH_SECRET,
      baseURL: server.baseURL,
      uow: db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
    });
    expect(
      await restartedDisabled.getSession(new Headers({ cookie: bgJar.toHeader() })),
    ).toBeNull();

    // Restart with Break-Glass ENABLED for different email -> removed admin cookie still rejected
    const restartedOtherList = createEnterpriseOidcAdapter({
      config: {
        issuer: oidc.issuer,
        clientId: OIDC_CLIENT_ID,
        clientSecret: OIDC_CLIENT_SECRET,
        providerId: OIDC_PROVIDER_ID,
        discoveryUrl: `${oidc.issuer}/.well-known/openid-configuration`,
        scopes: ["openid", "profile", "email"],
        mcpResource: server.mcpResource,
        mcpAudiences: [server.mcpResource],
        requiredAcrValues: [],
        requiredAmrValues: [],
        sessionTtlSeconds: 3600,
        clockToleranceSeconds: 10,
        breakGlass: {
          enabled: true,
          allowlistedEmails: ["different-admin@example.com"],
          sessionTtlSeconds: 900,
        },
      },
      secret: AUTH_SECRET,
      baseURL: server.baseURL,
      uow: db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
    });
    expect(
      await restartedOtherList.getSession(new Headers({ cookie: bgJar.toHeader() })),
    ).toBeNull();

    // GET when disabled returns 405 without inserting outbox rows
    const disabledHost = await startProodHost(db, {
      profile: "enterprise",
      issuer: oidc.issuer,
      getNowMs: () => nowMs,
    });
    const outboxBeforeGet = (
      await db.kysely.selectFrom("outbox_events").select(["id"]).execute()
    ).length;
    const getBgDisabled = await fetch(
      `${disabledHost.baseURL}/api/auth/enterprise/break-glass`,
    );
    expect(getBgDisabled.status).toBe(405);
    const outboxAfterGet = (
      await db.kysely.selectFrom("outbox_events").select(["id"]).execute()
    ).length;
    expect(outboxAfterGet).toBe(outboxBeforeGet);

    // Discovery returning HTTP endpoint when allowInsecureHttp is false fails closed
    const downgradeAdapter = createEnterpriseOidcAdapter({
      config: {
        issuer: "https://idp.example.com",
        clientId: OIDC_CLIENT_ID,
        clientSecret: OIDC_CLIENT_SECRET,
        providerId: "oidc:idp.example.com",
        discoveryUrl: "https://idp.example.com/.well-known/openid-configuration",
        scopes: ["openid", "profile", "email"],
        mcpResource: server.mcpResource,
        mcpAudiences: [server.mcpResource],
        requiredAcrValues: [],
        requiredAmrValues: [],
        sessionTtlSeconds: 3600,
        clockToleranceSeconds: 10,
        allowInsecureHttp: false,
        breakGlass: {
          enabled: false,
          allowlistedEmails: [],
          sessionTtlSeconds: 900,
        },
      },
      secret: AUTH_SECRET,
      baseURL: server.baseURL,
      uow: db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date(nowMs) },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            issuer: "https://idp.example.com",
            authorization_endpoint: "https://idp.example.com/authorize",
            token_endpoint: "http://idp.example.com/token",
            jwks_uri: "https://idp.example.com/jwks",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const downgradedRes = await downgradeAdapter.handler(
      new Request(`${server.baseURL}/api/auth/enterprise/login`),
    );
    expect(downgradedRes.status).toBe(502);

    // Multi-audience ID token without azp is rejected; with matching azp succeeds
    const completeCallback = async (spec: MockOidcUserSpec) => {
      oidc.setNextAuthSpec(spec);
      const loginRes = await fetch(
        `${server.baseURL}/api/auth/enterprise/login`,
        { redirect: "manual" },
      );
      expect(loginRes.status).toBe(302);
      const jar = new CookieJar();
      jar.updateFrom(loginRes);
      const authzRes = await fetch(loginRes.headers.get("location")!, {
        redirect: "manual",
      });
      expect(authzRes.status).toBe(302);
      return fetch(authzRes.headers.get("location")!, {
        redirect: "manual",
        headers: { cookie: jar.toHeader() },
      });
    };

    const multiAudNoAzpRes = await completeCallback({
      sub: "oidc_multi_aud_no_azp",
      email: "multi.aud@example.com",
      email_verified: true,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      audOverride: [OIDC_CLIENT_ID, "other-relying-party"],
    });
    expect(multiAudNoAzpRes.status).toBe(401);

    const wrongAzpRes = await completeCallback({
      sub: "oidc_wrong_azp",
      email: "wrong.azp@example.com",
      email_verified: true,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      audOverride: OIDC_CLIENT_ID,
      azpOverride: "other-relying-party",
    });
    expect(wrongAzpRes.status).toBe(401);

    const multiAudValidAzpRes = await completeCallback({
      sub: "oidc_multi_aud_valid_azp",
      email: "multi.aud.ok@example.com",
      email_verified: true,
      acr: "urn:mfa:2fa",
      amr: ["pwd", "mfa"],
      audOverride: [OIDC_CLIENT_ID, "other-relying-party"],
      azpOverride: OIDC_CLIENT_ID,
    });
    expect(multiAudValidAzpRes.status).toBe(302);
  });
});
