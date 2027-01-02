import { raceOneEvent } from "./state-race.js";
import { guardRejectedWrite } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign as signWithKey,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorResponse,
  type AuthUserSummary,
  type BootstrapAdminResponse,
  type BootstrapStatusResponse,
  type CreateWorkspaceInvitationResponse,
  type CreateWorkspaceResponse,
  type DbDriverKind,
  type InstanceSignupPolicyResponse,
  type IssueBootstrapTokenResponse,
  type IssuePasswordResetTokenResponse,
  type McpToolErrorPayload,
  type MeResponse,
  type ProjectMemberListResponse,
  type ProjectResponse,
  type RealtimeChangeEventDto,
  type RealtimeReadyEventDto,
  type UpdateUserDisabledResponse,
  type WorkspaceMemberListResponse,
  type WorkspaceMemberResponse,
} from "@prood/contracts";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  runAdminCli,
  shutdownServerResources,
} from "@prood/server";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-12b-contracts-secret-32chars!";
const ADMIN_EMAIL = "bootstrap-admin@example.com";
const ADMIN_PASSWORD = "bootstrap-admin-password-123";
const MEMBER_PASSWORD = "workspace-member-password-123";

interface IsolatedDb {
  openClient(options?: {
    busyTimeoutMs?: number;
    maxRetryAttempts?: number;
    retryBaseDelayMs?: number;
  }): KyselyBackedDatabaseClient;
  sqliteFilePath?: string;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-v12b-sqlite-"));
    const filePath = join(dir, "prood.sqlite");
    const ctx: IsolatedDb = {
      sqliteFilePath: filePath,
      openClient(opts) {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: opts?.busyTimeoutMs ?? 5000,
          maxRetryAttempts: opts?.maxRetryAttempts ?? 6,
          retryBaseDelayMs: opts?.retryBaseDelayMs ?? 25,
        });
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
  const schema = `prood_v12b_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedDb = {
    openClient(opts) {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        maxRetryAttempts: opts?.maxRetryAttempts ?? 6,
        retryBaseDelayMs: opts?.retryBaseDelayMs ?? 25,
      });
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
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

async function connectSseClient(
  url: string,
  options: { jar: CookieJar; lastEventId?: string },
) {
  const controller = new AbortController();
  const headers = new Headers();
  headers.set("accept", "text/event-stream");
  const cookieHeader = options.jar.toHeader();
  if (cookieHeader) headers.set("cookie", cookieHeader);
  if (options.lastEventId) headers.set("last-event-id", options.lastEventId);

  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: controller.signal,
  });

  const frames: ParsedSseFrame[] = [];
  let closed = !res.ok || !res.body;
  const frameWaiters: Array<() => void> = [];
  const notifyAll = () => {
    for (const w of frameWaiters.splice(0)) w();
  };

  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const normalized = buffer.replace(/\r\n/g, "\n");
          let sepIdx: number;
          let rest = normalized;
          while ((sepIdx = rest.indexOf("\n\n")) !== -1) {
            const block = rest.slice(0, sepIdx);
            rest = rest.slice(sepIdx + 2);
            if (!block.trim() || block.startsWith(":")) continue;
            let id: string | null = null;
            let event = "message";
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) continue;
              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              const valRaw = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              const val = valRaw.startsWith(" ") ? valRaw.slice(1) : valRaw;
              if (field === "id") id = val;
              else if (field === "event") event = val;
              else if (field === "data") dataLines.push(val);
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join("\n");
              let parsedData: unknown = rawData;
              try {
                parsedData = JSON.parse(rawData);
              } catch {
                // ignore non-JSON frames
              }
              frames.push({ id, event, data: parsedData });
              notifyAll();
            }
          }
          buffer = rest;
        }
      } catch {
        // expected on close
      } finally {
        closed = true;
        notifyAll();
      }
    })();
  }

  const stream = {
    frames,
    async waitForFrame(
      predicate: (f: ParsedSseFrame) => boolean,
      label: string,
      timeoutMs = 8000,
    ): Promise<ParsedSseFrame> {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE closed before frame: ${label}`);
        await new Promise<void>((resolveWait) => {
          const t = setTimeout(resolveWait, 40);
          frameWaiters.push(() => {
            clearTimeout(t);
            resolveWait();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE frame: ${label}`);
    },
    close() {
      controller.abort();
      closed = true;
      notifyAll();
    },
  };

  cleanups.push(async () => {
    stream.close();
  });

  return { status: res.status, headers: res.headers, stream };
}

function parseToolSuccess<T>(result: unknown): T {
  const rec = result as {
    isError?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  expect(rec.isError).not.toBe(true);
  const text = rec.content?.find((c) => c.type === "text")?.text;
  return JSON.parse(text!) as T;
}

function parseToolError(result: unknown): McpToolErrorPayload {
  const rec = result as {
    isError?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  expect(rec.isError).toBe(true);
  const text = rec.content?.find((c) => c.type === "text")?.text;
  return JSON.parse(text!) as McpToolErrorPayload;
}

interface TestClock {
  now(): Date;
  advance(ms: number): void;
}

function createTestClock(): TestClock {
  let nowMs = Date.now();
  return {
    now: () => new Date(nowMs),
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

interface DcrPolicyOptions {
  maxUnauthenticatedClients?: number;
  unusedClientTtlMs?: number;
  maxRegistrationsPerWindow?: number;
  windowMs?: number;
}

interface SigningKey {
  kid: string;
  privateKey: KeyObject;
}

async function startTestHttpServer(
  db: KyselyBackedDatabaseClient,
  options: {
    clock?: TestClock;
    dcrPolicy?: DcrPolicyOptions;
  } = {},
) {
  const clock = options.clock ?? createTestClock();
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", resolveListen);
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral TCP port");
  }
  const baseURL = `http://127.0.0.1:${addr.port}`;
  const mcpResource = `${baseURL}/mcp`;

  const controller = new AbortController();
  let mcpHandler: ReturnType<typeof createProodMcpServer> | undefined;
  cleanups.push(async () => {
    controller.abort();
    await shutdownServerResources({
      server: httpServer,
      closeMcp: () => mcpHandler?.close?.() ?? Promise.resolve(),
      closeDb: () => Promise.resolve(),
      timeoutMs: 2000,
    });
  });

  const auth = createBetterAuthAdapter({
    db,
    baseURL,
    secret: AUTH_SECRET,
    mcpResource,
    trustedOrigins: [baseURL],
    clock,
    ...(options.dcrPolicy ? { dcrPolicy: options.dcrPolicy } : {}),
  });

  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    auth,
  });

  mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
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
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    realtimeHub,
    realtime: {
      pollIntervalMs: 50,
      heartbeatIntervalMs: 15_000,
      shutdownSignal: controller.signal,
    },
    trustedOrigins: [baseURL],
  });
  httpServer.on("request", createNodeAppListener(app));

  async function request(
    path: string,
    init: {
      method?: string;
      json?: unknown;
      jar?: CookieJar;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    return fetch(`${baseURL}${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: baseURL,
        ...(init.jar ? { cookie: init.jar.toHeader() } : {}),
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
    });
  }

  async function webJson<T>(
    path: string,
    jar: CookieJar,
    init: {
      method?: string;
      json?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; data: T; headers: Headers }> {
    const res = await request(path, { ...init, jar });
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
      headers: res.headers,
    };
  }

  async function signUp(
    email: string,
    name: string,
    password = MEMBER_PASSWORD,
    options: { inviteToken?: string; inviteHeader?: boolean } = {},
  ) {
    const jar = new CookieJar();
    const res = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email,
        name,
        password,
        ...(options.inviteToken && !options.inviteHeader
          ? { inviteToken: options.inviteToken }
          : {}),
      },
      ...(options.inviteToken && options.inviteHeader
        ? { headers: { "x-prood-invite-token": options.inviteToken } }
        : {}),
    });
    jar.updateFrom(res);
    return { status: res.status, jar, data: (await res.json()) as unknown };
  }

  async function signIn(email: string, password = MEMBER_PASSWORD) {
    const jar = new CookieJar();
    const res = await request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email, password },
    });
    jar.updateFrom(res);
    return {
      status: res.status,
      jar,
      data: (await res.json().catch(() => null)) as unknown,
    };
  }

  async function runCli(
    argv: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<{ code: number; output: string[]; json: Record<string, unknown> }> {
    const output: string[] = [];
    const code = await runAdminCli(argv, {
      db,
      clock,
      env: {
        ...process.env,
        PROOD_BASE_URL: baseURL,
        PROOD_AUTH_SECRET: AUTH_SECRET,
        ...extraEnv,
      },
      writeLine: (line) => output.push(line),
    });
    let json: Record<string, unknown> = {};
    const last = output[output.length - 1];
    if (last) {
      try {
        json = JSON.parse(last) as Record<string, unknown>;
      } catch {
        json = { raw: last };
      }
    }
    return { code, output, json };
  }

  async function issueOAuthAccessToken(
    jar: CookieJar,
    scope = `openid profile email ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
  ) {
    const redirectUri = "http://127.0.0.1:49152/callback";
    const asMeta = (await (
      await fetch(`${baseURL}/.well-known/oauth-authorization-server`)
    ).json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };

    const clientReg = (await (
      await fetch(asMeta.registration_endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Prood 12b Test Client",
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope,
        }),
      })
    ).json()) as { client_id: string };
    await grantTestClient(db.uow, clientReg.client_id);

    const { verifier, challenge } = createPkcePair();
    const state = randomBytes(12).toString("hex");
    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientReg.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("resource", mcpResource);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const authRes = await fetch(authUrl.toString(), {
      method: "GET",
      headers: { accept: "text/html", cookie: jar.toHeader() },
      redirect: "manual",
    });
    jar.updateFrom(authRes);
    let location = authRes.headers.get("location");
    if (authRes.status === 200) {
      location = ((await authRes.json()) as { url?: string }).url ?? null;
    }
    const redirectTarget = new URL(location!, baseURL);
    let code = redirectTarget.searchParams.get("code");
    if (!code) {
      const consentRes = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseURL,
          cookie: jar.toHeader(),
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: redirectTarget.search.replace(/^\?/, ""),
        }),
      });
      jar.updateFrom(consentRes);
      code = new URL(
        ((await consentRes.json()) as { url: string }).url,
      ).searchParams.get("code");
    }

    const tokenJson = (await (
      await fetch(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          redirect_uri: redirectUri,
          client_id: clientReg.client_id,
          code_verifier: verifier,
          resource: mcpResource,
        }).toString(),
      })
    ).json()) as { access_token: string };

    return { accessToken: tokenJson.access_token, clientId: clientReg.client_id };
  }

  async function connectMcpClient(accessToken: string) {
    const client = new Client({ name: "prood-v12b-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
      requestInit: {
        headers: { authorization: `Bearer ${accessToken}` },
      },
    });
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
    });
    return client;
  }

  async function bootstrapAdmin(
    email = ADMIN_EMAIL,
    password = ADMIN_PASSWORD,
  ): Promise<{ userId: string; jar: CookieJar }> {
    const tokenRes = await runCli(["admin", "bootstrap-token"]);
    expect(tokenRes.code).toBe(0);
    const token = tokenRes.json.token as string;
    expect(typeof token).toBe("string");
    const res = await request("/api/v1/bootstrap/admin", {
      method: "POST",
      json: {
        token,
        email,
        displayName: "Bootstrap Admin",
        password,
      },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as BootstrapAdminResponse;
    const signInResult = await signIn(email, password);
    expect(signInResult.status).toBe(200);
    return { userId: body.user.id, jar: signInResult.jar };
  }

  async function registerDcrClient(name: string) {
    const res = await fetch(`${baseURL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: ["http://127.0.0.1:49152/callback"],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: `openid profile email ${MCP_READ_SCOPE}`,
      }),
    });
    return {
      status: res.status,
      retryAfter: res.headers.get("retry-after"),
      data: (await res.json().catch(() => null)) as Record<string, unknown> | null,
    };
  }

  async function insertNoSidSigningKey(): Promise<SigningKey> {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const kid = `test-key-${randomBytes(6).toString("hex")}`;
    await db.kysely
      .insertInto("jwks")
      .values({
        id: kid,
        publicKey: JSON.stringify(publicKey.export({ format: "jwk" })),
        privateKey: "unused-test-key",
        createdAt: new Date().toISOString(),
        expiresAt: null,
        alg: "EdDSA",
        crv: "Ed25519",
      })
      .execute();
    return { kid, privateKey };
  }

  function signNoSidJwt(
    key: SigningKey,
    subject: string,
    scope = `openid profile email ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
    issuedAtSeconds = Math.floor(Date.now() / 1000),
    clientId: string | null = null,
  ): string {
    const header = { alg: "EdDSA", typ: "at+jwt", kid: key.kid };
    const payload = {
      iss: `${baseURL}/api/auth`,
      aud: mcpResource,
      sub: subject,
      ...(clientId ? { client_id: clientId } : {}),
      scope,
      iat: issuedAtSeconds,
      exp: issuedAtSeconds + 3600,
    };
    const encoded = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(
      JSON.stringify(payload),
    ).toString("base64url")}`;
    const signature = signWithKey(null, Buffer.from(encoded), key.privateKey);
    return `${encoded}.${signature.toString("base64url")}`;
  }

  async function authSubjectForUser(userId: string): Promise<string> {
    const row = await db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", userId)
      .where("auth_provider", "=", "better-auth")
      .executeTakeFirstOrThrow();
    return row.auth_subject;
  }

  return {
    baseURL,
    mcpResource,
    clock,
    db,
    ids: idGenerator,
    auth,
    workUseCases,
    realtimeHub,
    request,
    webJson,
    signUp,
    signIn,
    runCli,
    issueOAuthAccessToken,
    connectMcpClient,
    bootstrapAdmin,
    registerDcrClient,
    insertNoSidSigningKey,
    signNoSidJwt,
    authSubjectForUser,
  };
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const membershipTargets = [
  "workspace_memberships", "project_memberships", "workspace_invitations",
  "workspaces", "projects", "project_planning",
] as const;

describe(`Stage 2 PR 12b admin, members & signup contracts (${targetDb})`, () => {
  it("creates the initial admin via CLI and stops a second initialization", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const server = await startTestHttpServer(db);
    const create = (email: string) => server.runCli([
      "admin", "create", "--email", email, "--name", "Initial Admin", "--password", ADMIN_PASSWORD,
    ]);
    const first = await create(ADMIN_EMAIL);
    expect(first.code).toBe(0);
    expect(first.json.user).toMatchObject({ email: ADMIN_EMAIL, isInstanceAdmin: true });
    const id = (first.json.user as { id: string }).id;
    expect(id).toBeTruthy();
    expect(await db.kysely.selectFrom("outbox_events")
      .select(["actor_user_id", "target_id", "outcome", "reason_code"])
      .where("event_type", "=", "admin.created").execute()).toEqual([
      { actor_user_id: id, target_id: id, outcome: "succeeded", reason_code: null },
    ]);
    const unchanged = await guardRejectedWrite(db, ["users", "auth_user", "auth_account", "auth_identities"]);
    const second = await create("second-admin@example.com");
    expect(second.code).toBe(1);
    expect(second.json).toMatchObject({ error: "CONFLICT", messageKey: "error.bootstrapAlreadyInitialized" });
    await unchanged();
  }, 30_000);

  it(
    "runs the full bootstrap → workspace → invitations → roles → project members → statuses → password reset flow without direct DB edits",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      const expiredToken = await server.runCli([
        "admin",
        "bootstrap-token",
        "--ttl-minutes",
        "1",
      ]);
      expect(expiredToken.code).toBe(0);
      server.clock.advance(2 * 60_000);
      const expiredId = await db.kysely.selectFrom("bootstrap_tokens").select("id")
        .where("token_hash", "=", hashToken(String(expiredToken.json.token))).executeTakeFirstOrThrow();
      const verifyBootstrap = await guardRejectedWrite(db, ["bootstrap_tokens", "users", "instance_settings"], {
        workspace_id: null, event_type: "admin.bootstrap.denied", channel: "web",
        actor_user_id: null, target_id: expiredId.id, reason_code: "FORBIDDEN",
      });
      const expiredBootstrap = await server.request("/api/v1/bootstrap/admin", {
        method: "POST",
        json: {
          token: expiredToken.json.token,
          email: ADMIN_EMAIL,
          displayName: "Expired Admin",
          password: ADMIN_PASSWORD,
        },
      });
      expect(expiredBootstrap.status).toBe(403);
      await verifyBootstrap();

      const tokenResult = await server.runCli(["admin", "bootstrap-token"]);
      expect(tokenResult.code).toBe(0);
      const bootstrapToken = tokenResult.json.token as string;
      const bootstrapInput = {
        token: bootstrapToken,
        email: ADMIN_EMAIL,
        displayName: "Bootstrap Admin",
        password: ADMIN_PASSWORD,
      };
      const bootstrapBadQuery = await server.request("/api/v1/bootstrap/admin?unexpected145=not-for-output", {
        method: "POST", json: bootstrapInput,
      });
      expect(bootstrapBadQuery.status).toBe(400);
      const bootstrapError = await bootstrapBadQuery.json();
      expect(bootstrapError).toMatchObject({ error: { details: { fields: ["unexpected145"] } } });
      expect(JSON.stringify(bootstrapError)).not.toContain("not-for-output");
      const bootstrapRes = await server.request("/api/v1/bootstrap/admin", {
        method: "POST",
        json: bootstrapInput,
      });
      expect(bootstrapRes.status).toBe(201);
      const bootstrapBody = (await bootstrapRes.json()) as BootstrapAdminResponse;
      expect(bootstrapBody.user.email).toBe(ADMIN_EMAIL);
      expect(bootstrapBody.user.isInstanceAdmin).toBe(true);

      const replayBootstrap = await server.request("/api/v1/bootstrap/admin", {
        method: "POST",
        json: {
          token: bootstrapToken,
          email: "other-admin@example.com",
          displayName: "Replay Admin",
          password: ADMIN_PASSWORD,
        },
      });
      expect(replayBootstrap.status).toBe(409);
      const reissue = await server.runCli(["admin", "bootstrap-token"]);
      expect(reissue.code).toBe(1);
      const status = await server.webJson<BootstrapStatusResponse>(
        "/api/v1/bootstrap/status",
        new CookieJar(),
      );
      expect(status.status).toBe(200);
      expect(status.data.initialized).toBe(true);

      const outboxRows = await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type", "payload_json"])
        .execute();
      for (const row of outboxRows) {
        expect(row.payload_json).not.toContain(bootstrapToken);
        expect(row.payload_json).not.toContain(hashToken(bootstrapToken));
      }

      const adminSignIn = await server.signIn(ADMIN_EMAIL, ADMIN_PASSWORD);
      expect(adminSignIn.status).toBe(200);
      const adminJar = adminSignIn.jar;
      const workspaceRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        adminJar,
        { method: "POST", json: { name: "Acme", slug: "acme-admin" } },
      );
      expect(workspaceRes.status).toBe(201);
      const workspaceId = workspaceRes.data.workspace.id;

      const secondWorkspaceRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        adminJar,
        { method: "POST", json: { name: "Beta", slug: "beta-admin" } },
      );
      expect(secondWorkspaceRes.status).toBe(201);
      const secondWorkspaceId = secondWorkspaceRes.data.workspace.id;
      // Expired invitation
      const expiredInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        adminJar,
        {
          method: "POST",
          json: { email: "expired-invite@example.com", ttlHours: 1 },
        },
      );
      expect(expiredInvitation.status).toBe(201);
      server.clock.advance(2 * 60 * 60_000);
      const verifyInvitation = await guardRejectedWrite(db, ["workspace_invitations", "users", "workspace_memberships"], {
        workspace_id: null, event_type: "workspace.invitation.denied", channel: "web",
        actor_user_id: null, target_id: null, reason_code: "FORBIDDEN",
      });
      const expiredAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: expiredInvitation.data.token,
          displayName: "Expired Invitee",
          password: MEMBER_PASSWORD,
        },
      });
      expect(expiredAccept.status).toBe(403);
      await verifyInvitation();
      // Valid invitation creates a new user and membership.
      const memberInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        adminJar,
        {
          method: "POST",
          json: { email: "member@example.com", role: "member" },
        },
      );
      expect(memberInvitation.status).toBe(201);
      const listedInvitations = await server.webJson<{ invitations: { id: string }[] }>(
        `/api/v1/workspaces/${workspaceId}/invitations`, adminJar, { method: "GET" });
      expect(listedInvitations.status).toBe(200);
      expect(listedInvitations.data.invitations.map(invitation => invitation.id))
        .toContain(memberInvitation.data.invitation.id);
      expect(JSON.stringify(listedInvitations.data)).not.toContain(memberInvitation.data.token);
      const acceptInput = {
        token: memberInvitation.data.token,
        displayName: "Workspace Member",
        password: MEMBER_PASSWORD,
      };
      const acceptBadQuery = await server.request("/api/v1/invitations/accept?unexpected145=not-for-output", {
        method: "POST", json: acceptInput,
      });
      expect(acceptBadQuery.status).toBe(400);
      const acceptError = await acceptBadQuery.json();
      expect(acceptError).toMatchObject({ error: { details: { fields: ["unexpected145"] } } });
      expect(JSON.stringify(acceptError)).not.toContain("not-for-output");
      const acceptInvitation = () => server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: acceptInput,
      });
      const acceptInvitationResults = await Promise.all([acceptInvitation(), acceptInvitation()]);
      expect(acceptInvitationResults.filter(r => r.status === 201)).toHaveLength(1);
      // Precheck after consumption rejects the token. Concurrent claims conflict at commit.
      expect([403, 409]).toContain(acceptInvitationResults.find(r => r.status !== 201)?.status);
      const memberAccept = acceptInvitationResults.find(r => r.status === 201)!;
      expect(memberAccept.status).toBe(201);
      const memberAcceptBody = (await memberAccept.json()) as {
        user: AuthUserSummary;
        membership: { role: string };
      };
      expect(memberAcceptBody.membership.role).toBe("member");
      const memberUserId = memberAcceptBody.user.id;

      const reusedAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: memberInvitation.data.token,
          displayName: "Reused Invitee",
          password: MEMBER_PASSWORD,
        },
      });
      expect(reusedAccept.status).toBe(403);
      // Revoked invitation
      const revokedInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        adminJar,
        { method: "POST", json: { email: "revoked@example.com" } },
      );
      expect(revokedInvitation.status).toBe(201);
      const revokeInvitation = () => server.webJson<{ revoked: boolean }>(
        `/api/v1/workspaces/${workspaceId}/invitations/${revokedInvitation.data.invitation.id}`,
        adminJar,
        { method: "DELETE" },
      );
      const revokeInvitationResults = await Promise.all([revokeInvitation(), revokeInvitation()]);
      expect(revokeInvitationResults.map(r => r.status).sort()).toEqual([200, 409]);
      const revokeRes = revokeInvitationResults.find(r => r.status === 200)!;
      expect(revokeRes.status).toBe(200);
      const revokedAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: revokedInvitation.data.token,
          displayName: "Revoked Invitee",
          password: MEMBER_PASSWORD,
        },
      });
      expect(revokedAccept.status).toBe(403);
      // Existing user accepts a later invitation through an active session.
      const memberSignIn = await server.signIn("member@example.com", MEMBER_PASSWORD);
      expect(memberSignIn.status).toBe(200);
      const existingInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${secondWorkspaceId}/invitations`,
        adminJar,
        { method: "POST", json: { email: "member@example.com" } },
      );
      expect(existingInvitation.status).toBe(201);
      const existingAccept = await server.webJson<{ membership: { role: string } }>(
        "/api/v1/invitations/accept",
        memberSignIn.jar,
        { method: "POST", json: { token: existingInvitation.data.token } },
      );
      expect(existingAccept.status).toBe(201);
      expect(existingAccept.data.membership.role).toBe("member");
      // invitation-only sign-up rejects an outsider without a token.
      const outsiderSignUp = await server.signUp(
        "outsider@example.com",
        "Outsider",
      );
      expect(outsiderSignUp.status).toBe(403);
      const outsiderBody = outsiderSignUp.data as ApiErrorResponse;
      expect(outsiderBody.error.code).toBe("FORBIDDEN");

      // A valid invitation token in the sign-up body auto-joins the workspace.
      const invitedSignUpInvitation =
        await server.webJson<CreateWorkspaceInvitationResponse>(
          `/api/v1/workspaces/${workspaceId}/invitations`,
          adminJar,
          { method: "POST", json: { email: "invited@example.com" } },
        );
      const invitedSignUp = await server.signUp(
        "invited@example.com",
        "Invited User",
        MEMBER_PASSWORD,
        { inviteToken: invitedSignUpInvitation.data.token },
      );
      expect(invitedSignUp.status).toBe(200);
      const invitedMe = await server.webJson<MeResponse>(
        "/api/v1/me",
        invitedSignUp.jar,
      );
      expect(invitedMe.status).toBe(200);
      expect(
        invitedMe.data.memberships.some((m) => m.workspaceId === workspaceId),
      ).toBe(true);
      for (const [expectedUpdatedAt, status] of [[undefined, 400], ["2000-01-01T00:00:00.000Z", 409]] as const) {
        const verifyPolicy = await guardRejectedWrite(db, ["instance_settings"]);
        expect((await server.webJson("/api/v1/admin/settings/signup-policy", adminJar, {
          method: "PATCH", json: { expectedUpdatedAt, signupMode: "allowed_domains", allowedDomains: ["example.com"] },
        })).status).toBe(status);
        await verifyPolicy();
      }
      const verifyWorkspaceCreate = await guardRejectedWrite(db, ["workspaces", "workspace_memberships", "workspace_settings"], {
        workspace_id: null, event_type: "workspace.create.denied", channel: "web",
        actor_user_id: invitedMe.data.user.id, target_id: null, reason_code: "FORBIDDEN",
      });
      expect((await server.webJson("/api/v1/workspaces", invitedSignUp.jar, {
        method: "POST", json: { name: "Denied workspace", slug: "denied-workspace" },
      })).status).toBe(403);
      await verifyWorkspaceCreate();
      const policyPath = "/api/v1/admin/settings/signup-policy";
      const policyBefore = await server.webJson<InstanceSignupPolicyResponse>(policyPath, adminJar);
      const verifyDeniedPolicy = await guardRejectedWrite(db, ["instance_settings"], {
        workspace_id: null, event_type: "instance.signup_policy.update.denied",
        actor_user_id: invitedMe.data.user.id, channel: "web", target_id: null, reason_code: "FORBIDDEN",
      });
      expect((await server.webJson(policyPath, invitedSignUp.jar, {
        method: "PATCH", json: { expectedUpdatedAt: policyBefore.data.policy.updatedAt,
          signupMode: "allowed_domains", allowedDomains: ["example.com"] },
      })).status).toBe(403);
      await verifyDeniedPolicy();
      // allowed_domains permits only matching domains.
      const policyUpdate = await server.webJson<InstanceSignupPolicyResponse>(
        "/api/v1/admin/settings/signup-policy",
        adminJar,
        {
          method: "PATCH",
          json: {
            expectedUpdatedAt: (await server.webJson<InstanceSignupPolicyResponse>("/api/v1/admin/settings/signup-policy", adminJar)).data.policy.updatedAt,
            signupMode: "allowed_domains", allowedDomains: ["example.com"],
          },
        },
      );
      expect(policyUpdate.status).toBe(200);
      expect(policyUpdate.data.policy.signupMode).toBe("allowed_domains");
      const disallowedSignUp = await server.signUp(
        "blocked@other.test",
        "Blocked User",
      );
      expect(disallowedSignUp.status).toBe(403);
      const allowedSignUp = await server.signUp(
        "allowed@example.com",
        "Allowed User",
      );
      expect(allowedSignUp.status).toBe(200);
      const allowedMe = await server.webJson<MeResponse>(
        "/api/v1/me",
        allowedSignUp.jar,
      );
      expect(allowedMe.status).toBe(200);
      const allowedUserId = allowedMe.data.user.id;
      const verifyMemberAdd = await guardRejectedWrite(db, membershipTargets, {
        workspace_id: workspaceId, channel: "web", actor_user_id: invitedMe.data.user.id,
        event_type: "workspace.member.add.denied", target_id: allowedUserId, reason_code: "FORBIDDEN",
      });
      expect((await server.webJson(`/api/v1/workspaces/${workspaceId}/members`, invitedSignUp.jar,
        { method: "POST", json: { userId: allowedUserId, role: "member" } })).status).toBe(403);
      await verifyMemberAdd();
      const emailOnly = "not-a-member@example.com";
      const verifyEmailAdd = await guardRejectedWrite(db, membershipTargets, {
        workspace_id: workspaceId, channel: "web", actor_user_id: invitedMe.data.user.id,
        event_type: "workspace.member.add.denied", target_id: workspaceId, reason_code: "FORBIDDEN",
      });
      expect((await server.webJson(`/api/v1/workspaces/${workspaceId}/members`, invitedSignUp.jar,
        { method: "POST", json: { email: emailOnly, role: "member" } })).status).toBe(403);
      await verifyEmailAdd();
      // Workspace member roles: add, promote, demote, then protect the last admin.
      const addedMember = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members`,
        adminJar,
        { method: "POST", json: { userId: allowedUserId, role: "member" } },
      );
      expect(addedMember.status).toBe(201);
      const memberPath = `/api/v1/workspaces/${workspaceId}/members/${allowedUserId}`;
      for (const json of [{ role: "admin" }, { role: "admin", expectedMembershipVersion: "invalid" }]) {
        const verifyRole = await guardRejectedWrite(db, membershipTargets);
        expect((await server.webJson(memberPath, adminJar, { method: "PATCH", json })).status).toBe(400);
        await verifyRole();
      }
      const promoted = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${allowedUserId}`,
        adminJar,
        { method: "PATCH", json: { expectedMembershipVersion: addedMember.data.member.membershipVersion, role: "admin" } },
      );
      expect(promoted.status).toBe(200);
      expect(promoted.data.member.role).toBe("admin");
      const verifyPromoted = await guardRejectedWrite(db, membershipTargets);
      expect((await server.webJson(memberPath, adminJar, { method: "DELETE" })).status).toBe(400);
      await verifyPromoted();
      const old = addedMember.data.member.membershipVersion!;
      expect((await server.webJson(memberPath, adminJar, {
        method: "PATCH", json: { role: "viewer", expectedMembershipVersion: old },
      })).status).toBe(409);
      await verifyPromoted();
      expect((await server.webJson(memberPath + "?expectedMembershipVersion=" + encodeURIComponent(old),
        adminJar, { method: "DELETE" })).status).toBe(409);
      await verifyPromoted();

      const invitations = `/api/v1/workspaces/${workspaceId}/invitations`;
      const inviteBody = { method: "POST", json: { email: "role-transition@example.com" } };
      expect((await server.webJson(invitations, allowedSignUp.jar, inviteBody)).status).toBe(201);
      const demoted = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${allowedUserId}`,
        adminJar,
        { method: "PATCH", json: { expectedMembershipVersion: promoted.data.member.membershipVersion, role: "member" } },
      );
      expect(demoted.status).toBe(200);
      expect(demoted.data.member.role).toBe("member");

      // The same principal loses invitation rights immediately after demotion.
      const current = demoted.data.member.membershipVersion!;
      for (const [path, options, event_type, target_id] of [
        [invitations, inviteBody, "workspace.invitation.create.denied", workspaceId],
        [memberPath, { method: "PATCH", json: { expectedMembershipVersion: current, role: "viewer" } },
          "workspace.member.role_update.denied", allowedUserId],
        [memberPath + "?expectedMembershipVersion=" + encodeURIComponent(current), { method: "DELETE" },
          "workspace.member.remove.denied", allowedUserId],
      ] as const) {
        const verifyDenied = await guardRejectedWrite(db, membershipTargets, {
          workspace_id: workspaceId, channel: "web", actor_user_id: allowedUserId,
          event_type, target_id, reason_code: "FORBIDDEN",
        });
        expect((await server.webJson(path, allowedSignUp.jar, options)).status, path).toBe(403);
        await verifyDenied();
      }

      const lastAdminDemote = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${bootstrapBody.user.id}`,
        adminJar,
        { method: "PATCH", json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, adminJar, bootstrapBody.user.id), role: "member" } },
      );
      expect(lastAdminDemote.status).toBe(409);
      expect(lastAdminDemote.data.error.code).toBe("CONFLICT");
      const lastAdminRemove = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${bootstrapBody.user.id}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, adminJar, bootstrapBody.user.id))}`,
        adminJar,
        { method: "DELETE" },
      );
      expect(lastAdminRemove.status).toBe(409);
      const deniedChanges = await db.uow.run(r => r.outbox.listAll());
      const privateDenials = deniedChanges.filter(e =>
        e.eventType === "workspace.member.add.denied" || e.eventType === "workspace.invitation.create.denied");
      expect(JSON.stringify(privateDenials)).not.toContain(emailOnly);
      expect(JSON.stringify(privateDenials)).not.toContain(inviteBody.json.email);
      for (const action of ["workspace.member.role_update", "workspace.member.remove"]) {
        expect(deniedChanges.filter(e => e.eventType === "workspace.member.updated" &&
          e.action === action && e.targetId === bootstrapBody.user.id && e.workspaceId === workspaceId))
          .toEqual([expect.objectContaining({
            outcome: "denied", actorUserId: bootstrapBody.user.id, reasonCode: "CONFLICT",
          })]);
      }

      const memberList = await server.webJson<WorkspaceMemberListResponse>(
        `/api/v1/workspaces/${workspaceId}/members`,
        adminJar,
      );
      expect(memberList.status).toBe(200);
      expect(memberList.data.members.map((m) => m.userId)).toContain(memberUserId);
      // Private project candidate list excludes unassigned workspace members.
      const project = await server.webJson<ProjectResponse>(
        `/api/v1/workspaces/${workspaceId}/projects`,
        adminJar,
        {
          method: "POST",
          json: { name: "Private Board", visibility: "private" },
        },
      );
      expect(project.status).toBe(201);
      const projectId = project.data.project.id;

      const initialCandidates = await server.webJson<ProjectMemberListResponse>(
        `/api/v1/projects/${projectId}/members`,
        adminJar,
      );
      expect(initialCandidates.status).toBe(200);
      expect(initialCandidates.data.members.map((m) => m.userId)).toEqual([
        bootstrapBody.user.id,
      ]);

      const outsiderProjectProbe = await server.webJson<ApiErrorResponse>(
        `/api/v1/projects/${projectId}/members`,
        allowedSignUp.jar,
      );
      expect(outsiderProjectProbe.status).toBe(404);

      const projectMember = await server.webJson<{ member: { userId: string } }>(
        `/api/v1/projects/${projectId}/members`,
        adminJar,
        { method: "POST", json: { userId: memberUserId, role: "member" } },
      );
      expect(projectMember.status).toBe(201);
      const candidatesWithMember = await server.webJson<ProjectMemberListResponse>(
        `/api/v1/projects/${projectId}/members`,
        adminJar,
      );
      expect(candidatesWithMember.data.members.map((m) => m.userId)).toContain(
        memberUserId,
      );

      const disable = () => server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${memberUserId}/disable`,
        adminJar,
        { method: "POST", json: {} },
      );
      const [disableMember, disableAgain] = await raceOneEvent(db, "user.disabled", disable);
      expect(disableAgain.status).toBe(200);
      expect(disableAgain.data).toEqual(disableMember.data);
      expect(disableMember.status).toBe(200);
      expect(disableMember.data.disabledAt).toBeTruthy();
      const candidatesWithoutDisabled = await server.webJson<ProjectMemberListResponse>(
        `/api/v1/projects/${projectId}/members`,
        adminJar,
      );
      expect(candidatesWithoutDisabled.data.members.map((m) => m.userId)).not.toContain(
        memberUserId,
      );
      const enable = () => server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${memberUserId}/enable`,
        adminJar,
        { method: "POST", json: {} },
      );
      const [enableMember, enableAgain] = await raceOneEvent(db, "user.enabled", enable);
      expect(enableAgain.status).toBe(200);
      expect(enableAgain.data).toEqual(enableMember.data);
      expect(enableMember.status).toBe(200);
      expect(enableMember.data.disabledAt).toBeNull();

      const statusRes = await server.webJson<{
        status: { name: string; category: string; position: number };
      }>(`/api/v1/projects/${projectId}/statuses`, adminJar, {
        method: "POST",
        json: { name: "QA Review", category: "in_progress" },
      });
      expect(statusRes.status).toBe(201);
      expect(statusRes.data.status.name).toBe("QA Review");
      expect(statusRes.data.status.category).toBe("in_progress");
      // Admin-issued password reset: single-use, short-lived, hashed, outboxed,
      // revokes old sessions, rejects old password, accepts new password.
      const resetSignIn = await server.signIn("member@example.com", MEMBER_PASSWORD);
      expect(resetSignIn.status).toBe(200);
      const resetTokenRes = await server.webJson<IssuePasswordResetTokenResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${memberUserId}/password-reset-token`,
        adminJar,
        { method: "POST", json: { ttlMinutes: 30 } },
      );
      expect(resetTokenRes.status).toBe(201);
      const resetToken = resetTokenRes.data.token;
      const resetRow = await db.kysely
        .selectFrom("password_reset_tokens")
        .selectAll()
        .where("user_id", "=", memberUserId)
        .orderBy("created_at", "desc")
        .executeTakeFirstOrThrow();
      expect(resetRow.token_hash).toBe(hashToken(resetToken));
      expect(resetRow.token_hash).not.toBe(resetToken);
      const memberIdentities = await db.uow.run((repos) =>
        repos.users.listAuthIdentitiesForUser(memberUserId as never),
      );
      const memberSubject = memberIdentities[0]!.authSubject;
      const passwordHashBefore = await db.kysely
        .selectFrom("auth_account")
        .select("password")
        .where("userId", "=", memberSubject)
        .where("providerId", "=", "credential")
        .executeTakeFirstOrThrow();
      const newPassword = "brand-new-member-password-456";
      const finishReset = () => server.request("/api/v1/auth/password-reset/complete", {
        method: "POST",
        json: { token: resetToken, newPassword },
      });
      const finishResetResults = await Promise.all([finishReset(), finishReset()]);
      expect(finishResetResults.map(r => r.status).sort()).toEqual([200, 403]);
      const complete = finishResetResults.find(r => r.status === 200)!;
      expect(complete.status).toBe(200);

      const passwordHashAfter = await db.kysely
        .selectFrom("auth_account")
        .select("password")
        .where("userId", "=", memberSubject)
        .where("providerId", "=", "credential")
        .executeTakeFirstOrThrow();
      expect(passwordHashAfter.password).not.toBe(passwordHashBefore.password);
      expect(passwordHashAfter.password).not.toBe(newPassword);

      const resetOutbox = await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type", "payload_json"])
        .where("event_type", "=", "user.password_reset.completed")
        .execute();
      expect(resetOutbox.length).toBeGreaterThan(0);
      for (const row of resetOutbox) {
        expect(row.payload_json).not.toContain(resetToken);
        expect(row.payload_json).not.toContain(hashToken(resetToken));
      }
      const allOutboxPayloads = await db.kysely
        .selectFrom("outbox_events")
        .select("payload_json")
        .execute();
      const opaqueTokens = [
        memberInvitation.data.token,
        revokedInvitation.data.token,
        existingInvitation.data.token,
        invitedSignUpInvitation.data.token,
        resetToken,
      ];
      for (const row of allOutboxPayloads) {
        for (const token of opaqueTokens) {
          expect(row.payload_json).not.toContain(token);
          expect(row.payload_json).not.toContain(hashToken(token));
        }
      }
      const oldPasswordSignIn = await server.signIn(
        "member@example.com",
        MEMBER_PASSWORD,
      );
      expect(oldPasswordSignIn.status).toBe(401);
      const revokedSession = await server.webJson<ApiErrorResponse>(
        "/api/v1/me",
        resetSignIn.jar,
      );
      expect(revokedSession.status).toBe(401);
      const newPasswordSignIn = await server.signIn(
        "member@example.com",
        newPassword,
      );
      expect(newPasswordSignIn.status).toBe(200);

      const verifyReset = await guardRejectedWrite(db, ["users", "password_reset_tokens"], {
        workspace_id: workspaceId, event_type: "user.password_reset.denied", channel: "web",
        actor_user_id: null, target_id: resetRow.id, reason_code: "FORBIDDEN",
      });
      const reuseReset = await server.request("/api/v1/auth/password-reset/complete", {
        method: "POST",
        json: { token: resetToken, newPassword: "another-password-789" },
      });
      expect(reuseReset.status).toBe(403);
      await verifyReset();
      const expiringReset = await server.webJson<IssuePasswordResetTokenResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${memberUserId}/password-reset-token`,
        adminJar,
        { method: "POST", json: { ttlMinutes: 1 } },
      );
      expect(expiringReset.status).toBe(201);
      server.clock.advance(2 * 60_000);
      const expiredReset = await server.request(
        "/api/v1/auth/password-reset/complete",
        {
          method: "POST",
          json: { token: expiringReset.data.token, newPassword: "expired-password" },
        },
      );
      expect(expiredReset.status).toBe(403);
      const records = await db.uow.run(repos => repos.outbox.listAll());
      for (const eventType of [
        "admin.bootstrap_token.issued", "admin.bootstrap_token.denied",
        "admin.bootstrap.completed", "admin.bootstrap.denied",
        "instance.signup_policy.updated", "workspace.created", "workspace.create.denied",
        "workspace.invitation.created", "workspace.invitation.denied",
        "workspace.invitation.revoked", "workspace.member.role_updated",
        "user.password_reset_token.issued", "user.password_reset.denied", "project.status.created",
      ]) {
        expect(records.some(row => row.eventType === eventType &&
          row.outcome === (eventType.endsWith(".denied") ? "denied" : "succeeded")), eventType).toBe(true);
      }

      expect((await server.webJson(memberPath + "?expectedMembershipVersion=" + encodeURIComponent(current),
        adminJar, { method: "DELETE" })).status).toBe(200);
      const changes = await db.uow.run(r => r.outbox.listAll());
      for (const [eventType, targetId, actorUserId] of [
        ["workspace.invitation.accepted", memberInvitation.data.invitation.id, memberUserId],
        ["workspace.member.added", allowedUserId, bootstrapBody.user.id],
        ["workspace.member.removed", allowedUserId, bootstrapBody.user.id],
      ]) {
        expect(changes.filter(e => e.eventType === eventType && e.workspaceId === workspaceId &&
          e.targetId === targetId), eventType).toEqual([expect.objectContaining({ actorUserId, outcome: "succeeded" })]);
      }
    },
    60_000,
  );

  it(
    "immediately rejects disabled users across web login, live sessions, SSE, regular MCP tokens, and sid-less MCP JWTs",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);
      const admin = await server.bootstrapAdmin();

      const workspace = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Disable WS", slug: "disable-ws" } },
      );
      const workspaceId = workspace.data.workspace.id;

      const invitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        admin.jar,
        { method: "POST", json: { email: "disabled@example.com" } },
      );
      const newUser = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invitation.data.token,
          displayName: "Disabled User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(newUser.status).toBe(201);
      const newUserBody = (await newUser.json()) as { user: AuthUserSummary };
      const targetUserId = newUserBody.user.id;
      const memberSignIn = await server.signIn(
        "disabled@example.com",
        MEMBER_PASSWORD,
      );
      const memberJar = memberSignIn.jar;

      const oauth = await server.issueOAuthAccessToken(memberJar);
      const mcp = await server.connectMcpClient(oauth.accessToken);
      const whoamiBefore = parseToolSuccess<{ userId: string }>(
        await mcp.callTool({ name: "whoami", arguments: {} }),
      );
      expect(whoamiBefore.userId).toBe(targetUserId);

      const authSubject = await server.authSubjectForUser(targetUserId);
      const signingKey = await server.insertNoSidSigningKey();
      const noSidToken = server.signNoSidJwt(signingKey, authSubject, undefined, undefined, oauth.clientId);
      const noSidBefore = await server.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${noSidToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        json: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        },
      });
      expect(noSidBefore.status).not.toBe(401);

      const sse = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${workspaceId}/events`,
        { jar: memberJar },
      );
      const ready = await sse.stream.waitForFrame(
        (f) => f.event === "ready",
        "ready",
      );
      expect((ready.data as RealtimeReadyEventDto).type).toBe("ready");

      const disabled = await server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${targetUserId}/disable`,
        admin.jar,
        { method: "POST", json: {} },
      );
      expect(disabled.status).toBe(200);

      const revoked = await sse.stream.waitForFrame(
        (f) => f.event === "revoked",
        "revoked",
      );
      expect((revoked.data as { type: string }).type).toBe("revoked");

      const loginAfterDisable = await server.signIn(
        "disabled@example.com",
        MEMBER_PASSWORD,
      );
      expect(loginAfterDisable.status).toBe(403);
      const sessionAfterDisable = await server.webJson<ApiErrorResponse>(
        "/api/v1/me",
        memberJar,
      );
      expect(sessionAfterDisable.status).toBe(401);
      expect(["UNAUTHORIZED", "FORBIDDEN"]).toContain(
        sessionAfterDisable.data.error.code,
      );

      const mcpAfterDisable = await server.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${oauth.accessToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        json: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        },
      });
      expect(mcpAfterDisable.status).toBe(401);
      const mcpBody = (await mcpAfterDisable.json()) as {
        error: string;
        error_description: string;
      };
      expect(mcpBody.error).toBe("invalid_token");
      expect(mcpBody.error_description).toContain("disabled");

      const noSidAfterDisable = await server.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${noSidToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        json: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "whoami", arguments: {} },
        },
      });
      expect(noSidAfterDisable.status).toBe(401);
      const noSidBody = (await noSidAfterDisable.json()) as {
        error: string;
        error_description: string;
      };
      expect(noSidBody.error).toBe("invalid_token");
      expect(noSidBody.error_description).toBe("User account is disabled");
    },
    60_000,
  );

  it(
    "applies workspace leave, private project leave, viewer demotion, and disable immediately to SSE, MCP, and automation delegation",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);
      const admin = await server.bootstrapAdmin();

      const workspace = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Access WS", slug: "access-ws" } },
      );
      const workspaceId = workspace.data.workspace.id;

      const invitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        admin.jar,
        {
          method: "POST",
          json: { email: "delegate@example.com", role: "member" },
        },
      );
      const accepted = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invitation.data.token,
          displayName: "Delegate User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accepted.status).toBe(201);
      const acceptedBody = (await accepted.json()) as { user: AuthUserSummary };
      const delegateId = acceptedBody.user.id;
      const delegateSignIn = await server.signIn(
        "delegate@example.com",
        MEMBER_PASSWORD,
      );
      const delegateJar = delegateSignIn.jar;
      const oauth = await server.issueOAuthAccessToken(delegateJar);
      const mcp = await server.connectMcpClient(oauth.accessToken);

      const project = await server.webJson<ProjectResponse>(
        `/api/v1/workspaces/${workspaceId}/projects`,
        admin.jar,
        {
          method: "POST",
          json: { name: "Access Project", visibility: "private" },
        },
      );
      const projectId = project.data.project.id;
      const addProjectMember = await server.webJson(
        `/api/v1/projects/${projectId}/members`,
        admin.jar,
        { method: "POST", json: { userId: delegateId, role: "member" } },
      );
      expect(addProjectMember.status).toBe(201);

      const statusRows = await db.uow.run((repos) =>
        repos.statuses.listByProject(projectId as never),
      );
      const statusId = statusRows[0]!.id;
      const task = await db.uow.run((repos) =>
        repos.tasks.create({
          id: server.ids.next("tsk"),
          workspaceId: workspaceId as never,
          projectId: projectId as never,
          parentTaskId: null,
          statusId,
          title: "Delegated Task",
          description: "",
          assigneeId: null,
          createdBy: admin.userId as never,
          dueOn: null,
          position: 0,
          createdAt: server.clock.now().toISOString(),
        }),
      );
      const taskId = task.id;
      const definition = {
        when: "manual" as const,
        apply: true,
        reversible: false,
        ifUnassigned: false,
        action: { field: "assigneeId" as const, value: delegateId },
      };
      const rule = {
        project: projectId as never,
        rule: "delegate",
        revision: 1,
        delegation: 1,
        actor: delegateId as never,
        enabled: true,
        definition,
      };
      const eventId = randomBytes(8).toString("hex");
      const delivery = {
        organization: workspaceId as never,
        project: projectId as never,
        event: eventId,
        rule: "delegate",
        revision: 1,
        proposal: {
          task: taskId,
          version: 1,
          fields: { statusId, assigneeId: null },
          origin: delegateId as never,
          delegate: delegateId as never,
          delegation: 1,
          definition,
          ancestry: [],
          cause: null,
        },
      };
      await db.uow.run(async (repos) => {
        await repos.automation.save(rule as never, 0);
        await repos.automation.enqueue(delivery as never, null);
      });

      const preparedBeforeLeave = await server.workUseCases.prepareAutomation(
        workspaceId as never,
        eventId,
        "delegate",
        "leave-before",
        projectId as never,
        1,
      );
      expect(preparedBeforeLeave.status).toBe("prepared");
      const executeBeforeLeave = await server.workUseCases.executeAutomation(
        workspaceId as never,
        eventId,
        "delegate",
        "leave-before",
        projectId as never,
        1,
      );
      expect(executeBeforeLeave.status).toBe("applied");

      // Workspace leave: active SSE is revoked and MCP workspace access is denied.
      const workspaceSse = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${workspaceId}/events`,
        { jar: delegateJar },
      );
      await workspaceSse.stream.waitForFrame((f) => f.event === "ready", "workspace ready");
      const removeMember = await server.webJson(
        `/api/v1/workspaces/${workspaceId}/members/${delegateId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin.jar, delegateId))}`,
        admin.jar,
        { method: "DELETE" },
      );
      expect(removeMember.status).toBe(200);
      await workspaceSse.stream.waitForFrame((f) => f.event === "revoked", "workspace revoked");

      const mcpAfterLeave = await mcp.callTool({
        name: "list_projects",
        arguments: { workspaceId },
      });
      const leaveError = parseToolError(mcpAfterLeave);
      expect([403, 404]).toContain(leaveError.error.status);

      const preparedAfterLeave = await server.workUseCases.prepareAutomation(
        workspaceId as never,
        eventId,
        "delegate",
        "leave-after",
        projectId as never,
        1,
      );
      expect(preparedAfterLeave.status).toBe("denied");
      const executeAfterLeave = await server.workUseCases.executeAutomation(
        workspaceId as never,
        eventId,
        "delegate",
        "leave-before",
        projectId as never,
        1,
      );
      expect(executeAfterLeave.status).toBe("denied");

      // Re-add the delegate to test private-project membership withdrawal.
      const reAdd = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members`,
        admin.jar,
        { method: "POST", json: { userId: delegateId, role: "member" } },
      );
      expect(reAdd.status).toBe(201);
      const reAddProject = await server.webJson(
        `/api/v1/projects/${projectId}/members`,
        admin.jar,
        { method: "POST", json: { userId: delegateId, role: "member" } },
      );
      expect(reAddProject.status).toBe(201);

      const roster = `/api/v1/projects/${projectId}/members`;
      const seat = roster + "/" + delegateId;
      const originalVersion = await displayedMembership(server, roster, admin.jar, delegateId);
      const verifyMember = await guardRejectedWrite(db, membershipTargets);
      expect((await server.webJson(roster, admin.jar, {
        method: "POST", json: { userId: delegateId, role: "viewer" },
      })).status).toBe(409);
      await verifyMember();
      expect(await displayedMembership(server, roster, admin.jar, delegateId)).toBe(originalVersion);
      const role = (expectedMembershipVersion?: string) => server.webJson(seat, admin.jar, {
        method: "PATCH", json: { role: "member", expectedMembershipVersion },
      });
      expect((await role()).status).toBe(400);
      await verifyMember();
      expect((await server.webJson(seat, admin.jar, { method: "DELETE" })).status).toBe(400);
      await verifyMember();
      expect((await server.webJson(seat, admin.jar, {
        method: "PATCH", json: { role: "viewer", expectedMembershipVersion: originalVersion },
      })).status).toBe(200);
      const verifyChangedRole = await guardRejectedWrite(db, membershipTargets);
      expect((await role(originalVersion)).status).toBe(409);
      await verifyChangedRole();
      expect((await server.webJson(seat + "?expectedMembershipVersion=" + encodeURIComponent(originalVersion),
        admin.jar, { method: "DELETE" })).status).toBe(409);
      await verifyChangedRole();
      expect((await role(await displayedMembership(server, roster, admin.jar, delegateId))).status).toBe(200);

      const projectSse = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${workspaceId}/events?projectId=${projectId}`,
        { jar: delegateJar },
      );
      await projectSse.stream.waitForFrame((f) => f.event === "ready", "project ready");
      const removeProjectMember = await server.webJson(
        `/api/v1/projects/${projectId}/members/${delegateId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/projects/${projectId}/members`, admin.jar, delegateId))}`,
        admin.jar,
        { method: "DELETE" },
      );
      expect(removeProjectMember.status).toBe(200);
      await projectSse.stream.waitForFrame((f) => f.event === "revoked", "project revoked");
      const mcpAfterProjectLeave = await mcp.callTool({
        name: "get_project",
        arguments: { projectRef: projectId },
      });
      const projectLeaveError = parseToolError(mcpAfterProjectLeave);
      expect(projectLeaveError.error.status).toBe(404);
      const preparedAfterProjectLeave = await server.workUseCases.prepareAutomation(
        workspaceId as never,
        eventId,
        "delegate",
        "project-leave",
        projectId as never,
        1,
      );
      expect(preparedAfterProjectLeave.status).toBe("denied");

      // Viewer demotion: write access and automation delegation are denied immediately.
      const reAddProjectForViewer = await server.webJson(
        `/api/v1/projects/${projectId}/members`,
        admin.jar,
        { method: "POST", json: { userId: delegateId, role: "member" } },
      );
      expect(reAddProjectForViewer.status).toBe(201);
      const viewerDemotion = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${delegateId}`,
        admin.jar,
        { method: "PATCH", json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin.jar, delegateId), role: "viewer" } },
      );
      expect(viewerDemotion.status).toBe(200);
      expect(viewerDemotion.data.member.role).toBe("viewer");

      const mcpAfterViewer = await mcp.callTool({
        name: "create_task",
        arguments: {
          projectRef: projectId,
          title: "Should Not Be Created",
          idempotencyKey: "viewer-denied-1",
        },
      });
      const viewerError = parseToolError(mcpAfterViewer);
      expect(viewerError.error.status).toBe(403);
      const viewerEventId = randomBytes(8).toString("hex");
      const viewerRule = {
        ...rule,
        rule: "delegate-viewer",
      };
      const viewerDelivery = {
        ...delivery,
        event: viewerEventId,
        rule: "delegate-viewer",
      };
      await db.uow.run(async (repos) => {
        await repos.automation.save(viewerRule as never, 0);
        await repos.automation.enqueue(viewerDelivery as never, null);
      });
      const preparedAfterViewer = await server.workUseCases.prepareAutomation(
        workspaceId as never,
        viewerEventId,
        "delegate-viewer",
        "viewer-after",
        projectId as never,
        1,
      );
      expect(preparedAfterViewer.status).toBe("denied");
      const executeAfterViewer = await server.workUseCases.executeAutomation(
        workspaceId as never,
        viewerEventId,
        "delegate-viewer",
        "viewer-after",
        projectId as never,
        1,
      );
      expect(executeAfterViewer.status).toBe("denied");

      // User disable: active SSE revoked and MCP denied.
      const viewerSignIn = await server.signIn(
        "delegate@example.com",
        MEMBER_PASSWORD,
      );
      expect(viewerSignIn.status).toBe(200);
      const disableSse = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${workspaceId}/events`,
        { jar: viewerSignIn.jar },
      );
      await disableSse.stream.waitForFrame((f) => f.event === "ready", "disable ready");
      const disabled = await server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${delegateId}/disable`,
        admin.jar,
        { method: "POST", json: {} },
      );
      expect(disabled.status).toBe(200);
      await disableSse.stream.waitForFrame((f) => f.event === "revoked", "disable revoked");
      const mcpAfterDisable = await server.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${oauth.accessToken}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        json: {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "list_projects", arguments: {} },
        },
      });
      expect(mcpAfterDisable.status).toBe(401);
    },
    60_000,
  );

  it(
    "prevents workspace admins from resetting instance-admin passwords",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);
      const admin = await server.bootstrapAdmin();

      const workspace = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Reset Guard WS", slug: "reset-guard" } },
      );
      const workspaceId = workspace.data.workspace.id;

      const wsAdminInvitation =
        await server.webJson<CreateWorkspaceInvitationResponse>(
          `/api/v1/workspaces/${workspaceId}/invitations`,
          admin.jar,
          {
            method: "POST",
            json: { email: "workspace-admin@example.com", role: "admin" },
          },
        );
      const wsAdminAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: wsAdminInvitation.data.token,
          displayName: "Workspace Admin",
          password: MEMBER_PASSWORD,
        },
      });
      expect(wsAdminAccept.status).toBe(201);
      const wsAdminId = ((await wsAdminAccept.json()) as {
        user: AuthUserSummary;
      }).user.id;
      const wsAdminSignIn = await server.signIn(
        "workspace-admin@example.com",
        MEMBER_PASSWORD,
      );
      expect(wsAdminSignIn.status).toBe(200);

      const verifyResetIssue = await guardRejectedWrite(db, ["users", "password_reset_tokens"], {
        workspace_id: workspaceId, event_type: "user.password_reset_token.denied", channel: "web",
        actor_user_id: wsAdminId, target_id: admin.userId, reason_code: "FORBIDDEN",
      });
      const denied = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${admin.userId}/password-reset-token`,
        wsAdminSignIn.jar,
        { method: "POST", json: {} },
      );
      expect(denied.status).toBe(403);
      expect(denied.data.error.code).toBe("FORBIDDEN");
      await verifyResetIssue();
      expect(denied.data.error.messageKey).toBe("error.forbidden");

      const deniedOutbox = await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type", "outcome", "payload_json"])
        .where("event_type", "=", "user.password_reset_token.denied")
        .execute();
      expect(deniedOutbox.length).toBeGreaterThan(0);
      expect(deniedOutbox[0]!.outcome).toBe("denied");
      expect(deniedOutbox[0]!.payload_json).toContain("INSTANCE_ADMIN_TARGET");

      // The instance admin can reset their own password in a workspace.
      const selfReset = await server.webJson<IssuePasswordResetTokenResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${admin.userId}/password-reset-token`,
        admin.jar,
        { method: "POST", json: {} },
      );
      expect(selfReset.status).toBe(201);

      // A second instance admin can reset another instance admin.
      await db.uow.run((repos) =>
        repos.users.setInstanceAdmin(
          wsAdminId as never,
          true,
          new Date().toISOString(),
        ),
      );
      const otherAdminReset =
        await server.webJson<IssuePasswordResetTokenResponse>(
          `/api/v1/workspaces/${workspaceId}/members/${admin.userId}/password-reset-token`,
          wsAdminSignIn.jar,
          { method: "POST", json: {} },
        );
      expect(otherAdminReset.status).toBe(201);
    },
    30_000,
  );

  it(
    "revokes sessionless MCP bearer JWTs immediately after a password reset",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);
      const admin = await server.bootstrapAdmin();

      const workspace = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Sessionless WS", slug: "sessionless" } },
      );
      const workspaceId = workspace.data.workspace.id;
      const invitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        admin.jar,
        { method: "POST", json: { email: "sessionless@example.com" } },
      );
      const accepted = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invitation.data.token,
          displayName: "Sessionless User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accepted.status).toBe(201);
      const memberId = ((await accepted.json()) as {
        user: AuthUserSummary;
      }).user.id;
      const authSubject = await server.authSubjectForUser(memberId);
      const { clientId } = await server.issueOAuthAccessToken(admin.jar);
      const signingKey = await server.insertNoSidSigningKey();
      const scope = `openid profile email ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`;
      const oldToken = server.signNoSidJwt(
        signingKey,
        authSubject,
        scope,
        Math.floor(Date.now() / 1000) - 5,
        clientId,
      );

      const mcpRequest = (token: string) =>
        server.request("/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          json: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "whoami", arguments: {} },
          },
        });

      const anonymousClient = server.signNoSidJwt(signingKey, authSubject, scope, undefined, null);
      expect((await mcpRequest(anonymousClient)).status).toBe(401);
      const beforeReset = await mcpRequest(oldToken);
      expect(beforeReset.status).not.toBe(401);

      const resetToken = await server.webJson<IssuePasswordResetTokenResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${memberId}/password-reset-token`,
        admin.jar,
        { method: "POST", json: {} },
      );
      expect(resetToken.status).toBe(201);
      const newPassword = "sessionless-new-password-456";
      const complete = await server.request(
        "/api/v1/auth/password-reset/complete",
        {
          method: "POST",
          json: { token: resetToken.data.token, newPassword },
        },
      );
      expect(complete.status).toBe(200);

      const afterReset = await mcpRequest(oldToken);
      expect(afterReset.status).toBe(401);
      const afterResetBody = (await afterReset.json()) as {
        error: string;
        error_description: string;
      };
      expect(afterResetBody.error).toBe("invalid_token");
      expect(afterResetBody.error_description).toBe(
        "Access token has been revoked",
      );

      const userRow = await db.uow.run((repos) =>
        repos.users.findById(memberId as never),
      );
      expect(userRow?.tokensValidAfter).toBeTruthy();
      const newIssuedAt =
        Math.ceil(Date.parse(userRow!.tokensValidAfter!) / 1000) + 1;
      const newToken = server.signNoSidJwt(
        signingKey,
        authSubject,
        scope,
        newIssuedAt,
        clientId,
      );
      const afterNewToken = await mcpRequest(newToken);
      expect(afterNewToken.status).not.toBe(401);
    },
    30_000,
  );

  it(
    "checks every workspace where the target is an active admin before disabling",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);
      const admin = await server.bootstrapAdmin();

      const workspaceA = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Admin A", slug: "admin-a" } },
      );
      const workspaceB = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "Admin B", slug: "admin-b" } },
      );
      const workspaceAId = workspaceA.data.workspace.id;
      const workspaceBId = workspaceB.data.workspace.id;

      const adminAInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceAId}/invitations`,
        admin.jar,
        {
          method: "POST",
          json: { email: "admin-a@example.com", role: "admin" },
        },
      );
      const adminAAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: adminAInvitation.data.token,
          displayName: "Admin A",
          password: MEMBER_PASSWORD,
        },
      });
      expect(adminAAccept.status).toBe(201);
      const adminASignIn = await server.signIn(
        "admin-a@example.com",
        MEMBER_PASSWORD,
      );
      expect(adminASignIn.status).toBe(200);

      const targetInvitation = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceAId}/invitations`,
        admin.jar,
        { method: "POST", json: { email: "target@example.com", role: "member" } },
      );
      const targetAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: targetInvitation.data.token,
          displayName: "Target User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(targetAccept.status).toBe(201);
      const targetUserId = ((await targetAccept.json()) as {
        user: AuthUserSummary;
      }).user.id;

      const addTargetToB = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceBId}/members`,
        admin.jar,
        { method: "POST", json: { userId: targetUserId, role: "admin" } },
      );
      expect(addTargetToB.status).toBe(201);

      // Remove the bootstrap admin from B so the target is B's sole admin.
      const removeBootstrapFromB = await server.webJson(
        `/api/v1/workspaces/${workspaceBId}/members/${admin.userId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceBId}/members`, admin.jar, admin.userId))}`,
        admin.jar,
        { method: "DELETE" },
      );
      expect(removeBootstrapFromB.status).toBe(200);

      const secondAdminInvitation =
        await server.webJson<CreateWorkspaceInvitationResponse>(
          `/api/v1/workspaces/${workspaceAId}/invitations`,
          admin.jar,
          {
            method: "POST",
            json: { email: "admin-b@example.com", role: "member" },
          },
        );
      const secondAdminAccept = await server.request(
        "/api/v1/invitations/accept",
        {
          method: "POST",
          json: {
            token: secondAdminInvitation.data.token,
            displayName: "Second B Admin",
            password: MEMBER_PASSWORD,
          },
        },
      );
      expect(secondAdminAccept.status).toBe(201);
      const secondAdminId = ((await secondAdminAccept.json()) as {
        user: AuthUserSummary;
      }).user.id;

      const denied = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${workspaceAId}/members/${targetUserId}/disable`,
        adminASignIn.jar,
        { method: "POST", json: {} },
      );
      expect(denied.status).toBe(409);
      expect(denied.data.error.code).toBe("CONFLICT");
      expect(denied.data.error.messageKey).toBe("error.lastWorkspaceAdmin");
      const stillActive = await db.uow.run((repos) =>
        repos.users.findById(targetUserId as never),
      );
      expect(stillActive?.disabledAt).toBeNull();

      const targetSignIn = await server.signIn(
        "target@example.com",
        MEMBER_PASSWORD,
      );
      expect(targetSignIn.status).toBe(200);
      const addSecondAdminToB = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceBId}/members`,
        targetSignIn.jar,
        { method: "POST", json: { userId: secondAdminId, role: "admin" } },
      );
      expect(addSecondAdminToB.status).toBe(201);

      const allowed = await server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${workspaceAId}/members/${targetUserId}/disable`,
        adminASignIn.jar,
        { method: "POST", json: {} },
      );
      expect(allowed.status).toBe(200);
      expect(allowed.data.disabledAt).toBeTruthy();
    },
    30_000,
  );

  it(
    "enforces unauthenticated DCR limits, records auth.dcr.denied, prunes stale unused clients, and retains consented clients",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db, {
        dcrPolicy: {
          maxUnauthenticatedClients: 10,
          unusedClientTtlMs: 1_000,
          maxRegistrationsPerWindow: 2,
          windowMs: 60_000,
        },
      });
      const admin = await server.bootstrapAdmin();

      const first = await server.registerDcrClient("DCR Unused");
      expect(first.status).toBeLessThan(300);
      const consentClient = await server.issueOAuthAccessToken(admin.jar);
      const afterTwo = await server.auth.countUnauthenticatedDcrClients?.();
      expect(afterTwo).toBeGreaterThanOrEqual(2);

      const limited = await server.registerDcrClient("DCR Limited");
      expect(limited.status).toBe(429);
      expect(limited.retryAfter).toBeTruthy();
      const limitedBody = limited.data as {
        error: string;
        error_description: string;
      };
      expect(limitedBody.error).toBe("too_many_requests");
      expect(limitedBody.error_description.length).toBeGreaterThan(0);

      const deniedOutbox = await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type", "reason_code", "payload_json"])
        .where("event_type", "=", "auth.failed")
        .where("reason_code", "=", "DCR_LIMIT_EXCEEDED")
        .execute();
      expect(deniedOutbox.length).toBeGreaterThan(0);
      expect(deniedOutbox[0]!.payload_json).toContain("HTTP_429");

      const firstClientRow = await db.kysely
        .selectFrom("oauthClient")
        .select(["clientId"])
        .where("name", "=", "DCR Unused")
        .executeTakeFirstOrThrow();
      const consentClientId = consentClient.clientId;
      const consentedRow = await db.kysely
        .selectFrom("oauthConsent")
        .select("clientId")
        .where("clientId", "=", consentClientId)
        .executeTakeFirst();
      expect(consentedRow).toBeTruthy();

      server.clock.advance(61_000);
      const freshRegistration = await server.registerDcrClient("DCR Fresh");
      expect(freshRegistration.status).toBeLessThan(300);

      const pruned = await db.kysely
        .selectFrom("oauthClient")
        .select("clientId")
        .where("clientId", "=", firstClientRow.clientId)
        .executeTakeFirst();
      expect(pruned).toBeUndefined();
      const retainedConsentClient = await db.kysely
        .selectFrom("oauthClient")
        .select("clientId")
        .where("clientId", "=", consentClientId)
        .executeTakeFirst();
      expect(retainedConsentClient).toBeTruthy();
      const allClients = await db.kysely
        .selectFrom("oauthClient")
        .select("clientId")
        .execute();
      expect(allClients.map((c) => c.clientId)).toContain(consentClientId);
      expect(allClients.length).toBeGreaterThanOrEqual(2);
    },
    60_000,
  );

  it(
    "rejects unauthenticated DCR once the active client count cap is reached",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db, {
        dcrPolicy: {
          maxUnauthenticatedClients: 1,
          unusedClientTtlMs: 86_400_000,
          maxRegistrationsPerWindow: 100,
          windowMs: 900_000,
        },
      });

      const [capA, capB] = await Promise.all([
        server.registerDcrClient("DCR Cap First"),
        server.registerDcrClient("DCR Cap Second"),
      ]);
      const statuses = [capA.status, capB.status].sort((a, b) => a - b);
      expect(statuses[0]).toBeLessThan(300);
      expect(statuses[1]).toBe(429);
      const overCap = capA.status === 429 ? capA : capB;
      expect(overCap.retryAfter).toBeTruthy();
      expect(await server.auth.countUnauthenticatedDcrClients?.()).toBe(1);
      const deniedOutbox = await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type", "reason_code"])
        .where("event_type", "=", "auth.failed")
        .where("reason_code", "=", "DCR_LIMIT_EXCEEDED")
        .execute();
      expect(deniedOutbox.length).toBeGreaterThan(0);
      const clients = await db.kysely
        .selectFrom("oauthClient")
        .select("clientId")
        .execute();
      expect(clients).toHaveLength(1);
    },
    30_000,
  );

  it(
    "upgrades v11 to v12 preserving users, tasks, and outbox rows, adding columns without recreating users, and initializing invite_only settings",
    async () => {
      const ctx = await createIsolatedDb();
      const dbV11 = ctx.openClient();
      const initial = await dbV11.migrate({ targetVersion: 11 });
      expect(initial.currentVersion).toBe(11);

      const now = "2026-11-29T09:00:00.000Z";
      const ids = createSystemIdGenerator();
      const wksId = ids.next("wks");
      const usrId = ids.next("usr");
      const prjId = ids.next("prj");
      const tskId = ids.next("tsk");
      const outboxId = ids.next("out");
      const outboxEventId = ids.next("evt");
      await dbV11.kysely
        .insertInto("workspaces")
        .values({
          id: wksId,
          slug: "v11-upgrade-ws",
          name: "V11 Upgrade WS",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await dbV11.kysely
        .insertInto("users")
        .values({
          id: usrId,
          email: "legacy-v11@example.com",
          display_name: "Legacy V11 User",
          created_at: now,
          updated_at: now,
        } as never)
        .execute();
      await dbV11.kysely
        .insertInto("projects")
        .values({
          id: prjId,
          workspace_id: wksId,
          kind: "general",
          visibility: "workspace",
          name: "Legacy Project",
          description: "",
          archived_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      await dbV11.kysely
        .insertInto("tasks")
        .values({
          id: tskId,
          workspace_id: wksId,
          project_id: prjId,
          parent_task_id: null,
          status_id: null,
          title: "Legacy Task",
          description: "",
          assignee_id: usrId,
          created_by: usrId,
          due_on: null,
          completed_at: null,
          position: 0,
          sort_order: "a0",
          created_at: now,
          updated_at: now,
        })
        .execute();
      await dbV11.kysely
        .insertInto("outbox_events")
        .values({
          id: outboxId,
          event_id: outboxEventId,
          schema_version: 1,
          workspace_id: wksId,
          project_id: prjId,
          event_type: "task.created",
          action: "task.create",
          outcome: "succeeded",
          actor_user_id: usrId,
          actor_type: "user",
          channel: "web",
          target_type: "task",
          target_id: tskId,
          reason_code: null,
          payload_json: JSON.stringify({ taskId: tskId, legacy: true }),
          occurred_at: now,
          delivery_status: "pending",
          attempts: 0,
          lease_owner: null,
          lease_expires_at: null,
          next_attempt_at: now,
          delivered_at: null,
          last_error: null,
          created_at: now,
        })
        .execute();
      await dbV11.close();

      const dbV12 = ctx.openClient();
      const upgraded = await dbV12.migrate();
      expect(upgraded).toEqual({
        appliedVersions: [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
        currentVersion: 90,
      });

      const userRow = await dbV12.kysely
        .selectFrom("users")
        .select([
          "id",
          "email",
          "disabled_at",
          "is_instance_admin",
          "tokens_valid_after",
        ])
        .where("id", "=", usrId)
        .executeTakeFirstOrThrow();
      expect(userRow.id).toBe(usrId);
      expect(userRow.email).toBe("legacy-v11@example.com");
      expect(userRow.disabled_at).toBeNull();
      expect(Number(userRow.is_instance_admin)).toBe(0);
      expect(userRow.tokens_valid_after).toBeNull();

      const settings = await dbV12.uow.run((repos) =>
        repos.instanceSettings.get(),
      );
      expect(settings.signupMode).toBe("invite_only");
      expect(settings.allowedDomains).toEqual([]);

      const taskRow = await dbV12.kysely
        .selectFrom("tasks")
        .select(["id", "title", "assignee_id"])
        .where("id", "=", tskId)
        .executeTakeFirstOrThrow();
      expect(taskRow.title).toBe("Legacy Task");
      expect(taskRow.assignee_id).toBe(usrId);

      const outboxRow = await dbV12.kysely
        .selectFrom("outbox_events")
        .select(["event_id", "payload_json"])
        .where("event_id", "=", outboxEventId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(outboxRow.payload_json)).toEqual({ taskId: tskId });
      const snapshot = await dbV12.kysely.selectFrom("business_event_data")
        .select("snapshot_json").where("event_id", "=", outboxEventId).executeTakeFirstOrThrow();
      expect(JSON.parse(snapshot.snapshot_json)).toEqual({ taskId: tskId, legacy: true });

      // The v11 users row is the same physical row after the upgrade (only
      // ALTER TABLE ADD COLUMN), and no replacement table exists.
      const userCount = await dbV12.kysely
        .selectFrom("users")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .executeTakeFirstOrThrow();
      expect(Number(userCount.count)).toBe(1);
    },
    60_000,
  );

  it(
    "serializes concurrent admin demotions, removals, and disables so a workspace never loses its last active admin",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      const bootstrap = await server.bootstrapAdmin();
      const wsRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        bootstrap.jar,
        {
          method: "POST",
          json: { name: "Race Guard WS", slug: "race-guard-ws" },
        },
      );
      expect(wsRes.status).toBe(201);
      const workspaceId = wsRes.data.workspace.id;

      // Invite two workspace admins, then remove the bootstrap admin from the
      // workspace so admin1 and admin2 are the only two active workspace admins.
      const inv1 = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        bootstrap.jar,
        {
          method: "POST",
          json: { email: "admin1@example.com", role: "admin" },
        },
      );
      expect(inv1.status).toBe(201);
      const accept1 = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: inv1.data.token,
          displayName: "Admin One",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accept1.status).toBe(201);
      const admin1UserId = (
        (await accept1.json()) as { user: { id: string } }
      ).user.id;
      const admin1SignIn = await server.signIn("admin1@example.com");
      expect(admin1SignIn.status).toBe(200);

      const inv2 = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${workspaceId}/invitations`,
        bootstrap.jar,
        {
          method: "POST",
          json: { email: "admin2@example.com", role: "admin" },
        },
      );
      expect(inv2.status).toBe(201);
      const accept2 = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: inv2.data.token,
          displayName: "Admin Two",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accept2.status).toBe(201);
      const admin2UserId = (
        (await accept2.json()) as { user: { id: string } }
      ).user.id;
      const admin2SignIn = await server.signIn("admin2@example.com");
      expect(admin2SignIn.status).toBe(200);

      const removeBootstrap = await server.webJson(
        `/api/v1/workspaces/${workspaceId}/members/${bootstrap.userId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, bootstrap.jar, bootstrap.userId))}`,
        bootstrap.jar,
        {
          method: "DELETE",
        },
      );
      expect(removeBootstrap.status).toBe(200);

      // 1) Concurrent self-demotions of the last two admins must leave exactly 1 active admin.
      const demoteResults = await Promise.all([
        server.webJson<WorkspaceMemberResponse | ApiErrorResponse>(
          `/api/v1/workspaces/${workspaceId}/members/${admin1UserId}`,
          admin1SignIn.jar,
          {
            method: "PATCH",
            json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin1UserId), role: "member" },
          },
        ),
        server.webJson<WorkspaceMemberResponse | ApiErrorResponse>(
          `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}`,
          admin2SignIn.jar,
          {
            method: "PATCH",
            json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin2SignIn.jar, admin2UserId), role: "member" },
          },
        ),
      ]);
      expect(demoteResults.map((r) => r.status).sort()).toEqual([200, 409]);
      const demoteConflict = demoteResults.find((r) => r.status === 409)!;
      expect((demoteConflict.data as ApiErrorResponse).error.messageKey).toBe(
        "error.lastWorkspaceAdmin",
      );
      const remainingAfterDemote = await db.uow.run((repos) =>
        repos.memberships.countActiveAdmins(workspaceId),
      );
      expect(remainingAfterDemote).toBe(1);

      // Re-promote whichever admin was demoted so both are active admins again.
      const remainingAdminJar =
        demoteResults[0]!.status === 409 ? admin1SignIn.jar : admin2SignIn.jar;
      const demotedUserId =
        demoteResults[0]!.status === 200 ? admin1UserId : admin2UserId;
      const repromote = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${demotedUserId}`,
        remainingAdminJar,
        {
          method: "PATCH",
          json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, remainingAdminJar, demotedUserId), role: "admin" },
        },
      );
      expect(repromote.status).toBe(200);

      // 2) Concurrent removal of admin1 and disable of admin2 must leave exactly 1 active admin.
      const removeVsDisableResults = await Promise.all([
        server.webJson<Record<string, unknown> | ApiErrorResponse>(
          `/api/v1/workspaces/${workspaceId}/members/${admin1UserId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin1UserId))}`,
          admin1SignIn.jar,
          {
            method: "DELETE",
          },
        ),
        server.webJson<UpdateUserDisabledResponse | ApiErrorResponse>(
          `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}/disable`,
          bootstrap.jar,
          {
            method: "POST",
          },
        ),
      ]);
      expect(removeVsDisableResults.map((r) => r.status).sort()).toEqual([
        200, 409,
      ]);
      const removeVsDisableConflict = removeVsDisableResults.find(
        (r) => r.status === 409,
      )!;
      expect(
        (removeVsDisableConflict.data as ApiErrorResponse).error.messageKey,
      ).toBe("error.lastWorkspaceAdmin");
      const remainingAfterRemoveVsDisable = await db.uow.run((repos) =>
        repos.memberships.countActiveAdmins(workspaceId),
      );
      expect(remainingAfterRemoveVsDisable).toBe(1);

      // 3) Disabled workspace admins do not count toward active admins, so they can be
      //    demoted and removed while one active admin remains, whereas the sole active
      //    admin still cannot be demoted or removed.
      if (removeVsDisableResults[0]!.status === 200) {
        // admin1 was removed while admin2 remained active: re-add admin1 as admin, then disable admin2.
        const readd = await server.webJson(
          `/api/v1/workspaces/${workspaceId}/members`,
          admin2SignIn.jar,
          { method: "POST", json: { userId: admin1UserId, role: "admin" } },
        );
        expect(readd.status).toBe(201);
        const disableAdmin2 = await server.webJson(
          `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}/disable`,
          bootstrap.jar,
          { method: "POST" },
        );
        expect(disableAdmin2.status).toBe(200);
      }

      // Active admin1 is now the sole active admin; demoting disabled admin2 must succeed.
      const demoteDisabled = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}`,
        admin1SignIn.jar,
        { method: "PATCH", json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin2UserId), role: "member" } },
      );
      expect(demoteDisabled.status).toBe(200);

      // Promote disabled admin2 back to admin, then remove disabled admin2 -> must succeed.
      const repromoteDisabled = await server.webJson<WorkspaceMemberResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}`,
        admin1SignIn.jar,
        { method: "PATCH", json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin2UserId), role: "admin" } },
      );
      expect(repromoteDisabled.status).toBe(200);

      const removeDisabled = await server.webJson(
        `/api/v1/workspaces/${workspaceId}/members/${admin2UserId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin2UserId))}`,
        admin1SignIn.jar,
        { method: "DELETE" },
      );
      expect(removeDisabled.status).toBe(200);

      // Sole active admin1 still cannot be demoted or removed.
      const demoteLastActive = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${workspaceId}/members/${admin1UserId}`,
        admin1SignIn.jar,
        { method: "PATCH", json: { expectedMembershipVersion: await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin1SignIn.jar, admin1UserId), role: "member" } },
      );
      expect(demoteLastActive.status).toBe(409);
      expect(demoteLastActive.data.error.messageKey).toBe(
        "error.lastWorkspaceAdmin",
      );
    },
    60_000,
  );

  it(
    "ignores caller-supplied existingActor on anonymous invitation acceptance, supports pre-workspace admin password reset, and rolls back Prood user on failed invited signup",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      // 1) Bootstrap initial admin WITHOUT creating any workspace yet, then recover password via CLI.
      const bootstrap = await server.bootstrapAdmin();
      const unknown = await server.runCli(["admin", "reset-password-token", "--email", "missing@example.com"]);
      expect(unknown.code).toBe(1);
      expect(unknown.json).toEqual({ error: "USER_NOT_FOUND" });
      const preWsReset = await server.runCli([
        "admin",
        "reset-password-token",
        "--email",
        ADMIN_EMAIL,
      ]);
      expect(preWsReset.code).toBe(0);
      expect(typeof preWsReset.json.token).toBe("string");
      const newAdminPassword = "recovered-before-workspace-123";
      const resetComplete = await server.request(
        "/api/v1/auth/password-reset/complete",
        {
          method: "POST",
          json: {
            token: preWsReset.json.token,
            newPassword: newAdminPassword,
          },
        },
      );
      expect(resetComplete.status).toBe(200);
      const recoveredSignIn = await server.signIn(ADMIN_EMAIL, newAdminPassword);
      expect(recoveredSignIn.status).toBe(200);
      const adminJar = recoveredSignIn.jar;

      // Create workspace A and workspace B for the next checks.
      const wsARes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        adminJar,
        {
          method: "POST",
          json: { name: "WS Alpha", slug: "ws-alpha" },
        },
      );
      expect(wsARes.status).toBe(201);
      const wsA = wsARes.data.workspace.id;

      const wsBRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        adminJar,
        {
          method: "POST",
          json: { name: "WS Beta", slug: "ws-beta" },
        },
      );
      expect(wsBRes.status).toBe(201);
      const wsB = wsBRes.data.workspace.id;

      // 2) Existing user in WS Alpha is invited to WS Beta; an unauthenticated caller
      //    sending spoofed existingActor must be rejected and leave the invitation intact.
      const invAlpha = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${wsA}/invitations`,
        adminJar,
        {
          method: "POST",
          json: { email: "victim@example.com", role: "member" },
        },
      );
      expect(invAlpha.status).toBe(201);
      const acceptAlpha = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invAlpha.data.token,
          displayName: "Victim User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(acceptAlpha.status).toBe(201);
      const victimUserId = (
        (await acceptAlpha.json()) as { user: { id: string } }
      ).user.id;

      const invBeta = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${wsB}/invitations`,
        adminJar,
        {
          method: "POST",
          json: { email: "victim@example.com", role: "admin" },
        },
      );
      expect(invBeta.status).toBe(201);

      const spoofedAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invBeta.data.token,
          existingActor: {
            userId: victimUserId,
            actorType: "user",
            channel: "web",
          },
        },
      });
      expect(spoofedAccept.status).toBe(400);

      // Victim is NOT in WS Beta yet, and can still legitimately accept while signed in.
      const betaMembersBefore = await server.webJson<WorkspaceMemberListResponse>(
        `/api/v1/workspaces/${wsB}/members`,
        adminJar,
      );
      expect(
        betaMembersBefore.data.members.some((m) => m.userId === victimUserId),
      ).toBe(false);

      const victimSignIn = await server.signIn("victim@example.com");
      expect(victimSignIn.status).toBe(200);
      const legitimateAccept = await server.webJson(
        "/api/v1/invitations/accept",
        victimSignIn.jar,
        {
          method: "POST",
          json: { token: invBeta.data.token },
        },
      );
      expect(legitimateAccept.status).toBe(201);

      // 3) In allowed_domains mode, signing up via /api/auth/sign-up/email with an
      //    invalid inviteToken fails and leaves NO orphaned Prood user or auth_identity,
      //    so subsequent anonymous invitation acceptance succeeds.
      const policyRes = await server.webJson<InstanceSignupPolicyResponse>(
        "/api/v1/admin/settings/signup-policy",
        adminJar,
        {
          method: "PATCH",
          json: {
            expectedUpdatedAt: (await server.webJson<InstanceSignupPolicyResponse>("/api/v1/admin/settings/signup-policy", adminJar)).data.policy.updatedAt,
            signupMode: "allowed_domains", allowedDomains: ["example.com"],
          },
        },
      );
      expect(policyRes.status).toBe(200);

      const failedSignUp = await server.signUp(
        "rollback-user@example.com",
        "Rollback User",
        MEMBER_PASSWORD,
        { inviteToken: "invalid-invite-token" },
      );
      expect(failedSignUp.status).toBe(403);

      const orphanedUser = await db.uow.run((repos) =>
        repos.users.findByEmail("rollback-user@example.com"),
      );
      expect(orphanedUser).toBeNull();

      const validInv = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${wsA}/invitations`,
        adminJar,
        {
          method: "POST",
          json: { email: "rollback-user@example.com", role: "member" },
        },
      );
      expect(validInv.status).toBe(201);
      const retryAccept = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: validInv.data.token,
          displayName: "Rollback User",
          password: MEMBER_PASSWORD,
        },
      });
      expect(retryAccept.status).toBe(201);
    },
    60_000,
  );

  it(
    "serializes concurrent initial admin bootstrap requests with distinct tokens so only one initial admin is created",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      const tok1 = await server.runCli(["admin", "bootstrap-token"]);
      const tok2 = await server.runCli(["admin", "bootstrap-token"]);
      expect(tok1.code).toBe(0);
      expect(tok2.code).toBe(0);

      const results = await Promise.all([
        server.request("/api/v1/bootstrap/admin", {
          method: "POST",
          json: {
            token: tok1.json.token,
            email: "first-admin@example.com",
            displayName: "First Admin",
            password: ADMIN_PASSWORD,
          },
        }),
        server.request("/api/v1/bootstrap/admin", {
          method: "POST",
          json: {
            token: tok2.json.token,
            email: "second-admin@example.com",
            displayName: "Second Admin",
            password: ADMIN_PASSWORD,
          },
        }),
      ]);

      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 409]);
      const conflictRes = results.find((r) => r.status === 409)!;
      const conflictBody = (await conflictRes.json()) as ApiErrorResponse;
      expect(conflictBody.error.messageKey).toBe(
        "error.bootstrapAlreadyInitialized",
      );

      const adminCount = await db.uow.run((repos) =>
        repos.users.countActiveInstanceAdmins(),
      );
      expect(adminCount).toBe(1);
    },
    60_000,
  );

  it(
    "enforces Better Auth 128-character password max and notifies removed private-project members via workspace SSE",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      // 1) 129-character password rejected; 128-character password succeeds and can sign in.
      const tok = await server.runCli(["admin", "bootstrap-token"]);
      expect(tok.code).toBe(0);
      const tooLong = await server.request("/api/v1/bootstrap/admin", {
        method: "POST",
        json: {
          token: tok.json.token,
          email: ADMIN_EMAIL,
          displayName: "Admin",
          password: "a".repeat(129),
        },
      });
      expect(tooLong.status).toBe(400);

      const password128 = "b".repeat(128);
      const exact128 = await server.request("/api/v1/bootstrap/admin", {
        method: "POST",
        json: {
          token: tok.json.token,
          email: ADMIN_EMAIL,
          displayName: "Admin",
          password: password128,
        },
      });
      expect(exact128.status).toBe(201);
      const adminSignIn = await server.signIn(ADMIN_EMAIL, password128);
      expect(adminSignIn.status).toBe(200);
      const adminJar = adminSignIn.jar;

      // 2) Create workspace, invite a regular member, add them to a private project,
      //    subscribe to workspace-wide SSE, then remove them from the private project.
      const wsRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        adminJar,
        { method: "POST", json: { name: "SSE Private WS", slug: "sse-private-ws" } },
      );
      expect(wsRes.status).toBe(201);
      const wsId = wsRes.data.workspace.id;

      const invRes = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${wsId}/invitations`,
        adminJar,
        { method: "POST", json: { email: "private-member@example.com", role: "member" } },
      );
      expect(invRes.status).toBe(201);
      const accRes = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invRes.data.token,
          displayName: "Private Member",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accRes.status).toBe(201);
      const memberUserId = ((await accRes.json()) as { user: { id: string } }).user.id;
      const memberSignIn = await server.signIn("private-member@example.com");
      expect(memberSignIn.status).toBe(200);

      const projRes = await server.webJson<ProjectResponse>(
        `/api/v1/workspaces/${wsId}/projects`,
        adminJar,
        {
          method: "POST",
          json: { name: "Secret Project", visibility: "private", kind: "general" },
        },
      );
      expect(projRes.status).toBe(201);
      const privateProjId = projRes.data.project.id;

      const addProjMem = await server.webJson(
        `/api/v1/projects/${privateProjId}/members`,
        adminJar,
        { method: "POST", json: { userId: memberUserId, role: "member" } },
      );
      expect(addProjMem.status).toBe(201);

      const sse = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${wsId}/events`,
        { jar: memberSignIn.jar },
      );
      expect(sse.status).toBe(200);
      await sse.stream.waitForFrame((f) => f.event === "ready", "ready");

      const removeProjMem = await server.webJson(
        `/api/v1/projects/${privateProjId}/members/${memberUserId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/projects/${privateProjId}/members`, adminJar, memberUserId))}`,
        adminJar,
        { method: "DELETE" },
      );
      expect(removeProjMem.status).toBe(200);
      expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
        e.eventType === "project.member.updated" && e.projectId === privateProjId && e.outcome === "succeeded"))
        .toHaveLength(2);

      const changeFrame = await sse.stream.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "project.member.updated",
        "removed member receives project.member.updated",
      );
      const payload = changeFrame.data as RealtimeChangeEventDto;
      expect(payload.workspaceId).toBe(wsId);
      expect(payload.projectId).toBeNull();
    },
    60_000,
  );

  it(
    "emits workspace.member.updated SSE events when adding or accepting members and serializes concurrent password reset token issuance",
    async () => {
      const ctx = await createIsolatedDb();
      const db = ctx.openClient();
      await db.migrate();
      const server = await startTestHttpServer(db);

      const admin = await server.bootstrapAdmin();
      const wsARes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "SSE Add WS A", slug: "sse-add-ws-a" } },
      );
      expect(wsARes.status).toBe(201);
      const wsA = wsARes.data.workspace.id;

      const wsBRes = await server.webJson<CreateWorkspaceResponse>(
        "/api/v1/workspaces",
        admin.jar,
        { method: "POST", json: { name: "SSE Add WS B", slug: "sse-add-ws-b" } },
      );
      expect(wsBRes.status).toBe(201);
      const wsB = wsBRes.data.workspace.id;

      // Subscribe admin to WS A and WS B SSE streams.
      const sseA = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${wsA}/events`,
        { jar: admin.jar },
      );
      expect(sseA.status).toBe(200);
      await sseA.stream.waitForFrame((f) => f.event === "ready", "ready wsA");

      const sseB = await connectSseClient(
        `${server.baseURL}/api/v1/workspaces/${wsB}/events`,
        { jar: admin.jar },
      );
      expect(sseB.status).toBe(200);
      await sseB.stream.waitForFrame((f) => f.event === "ready", "ready wsB");

      // 1) Anonymous invitation acceptance emits workspace.member.updated on WS A.
      const invA = await server.webJson<CreateWorkspaceInvitationResponse>(
        `/api/v1/workspaces/${wsA}/invitations`,
        admin.jar,
        { method: "POST", json: { email: "joined-via-invite@example.com", role: "member" } },
      );
      expect(invA.status).toBe(201);
      const accA = await server.request("/api/v1/invitations/accept", {
        method: "POST",
        json: {
          token: invA.data.token,
          displayName: "Joined Via Invite",
          password: MEMBER_PASSWORD,
        },
      });
      expect(accA.status).toBe(201);
      const joinedUserId = ((await accA.json()) as { user: { id: string } }).user.id;

      const inviteChange = await sseA.stream.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "workspace.member.updated after invite accept",
      );
      expect((inviteChange.data as RealtimeChangeEventDto).workspaceId).toBe(wsA);

      // 2) Adding an existing user directly to WS B emits workspace.member.updated on WS B.
      const addB = await server.webJson(
        `/api/v1/workspaces/${wsB}/members`,
        admin.jar,
        { method: "POST", json: { userId: joinedUserId, role: "member" } },
      );
      expect(addB.status).toBe(201);

      const addChange = await sseB.stream.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "workspace.member.updated after addWorkspaceMember",
      );
      expect((addChange.data as RealtimeChangeEventDto).workspaceId).toBe(wsB);

      // 3) Concurrent password-reset-token issuances for the same user leave only 1 active token.
      const [reset1, reset2] = await Promise.all([
        server.webJson<IssuePasswordResetTokenResponse>(
          `/api/v1/workspaces/${wsA}/members/${joinedUserId}/password-reset-token`,
          admin.jar,
          { method: "POST", json: {} },
        ),
        server.webJson<IssuePasswordResetTokenResponse>(
          `/api/v1/workspaces/${wsA}/members/${joinedUserId}/password-reset-token`,
          admin.jar,
          { method: "POST", json: {} },
        ),
      ]);
      expect(reset1.status).toBe(201);
      expect(reset2.status).toBe(201);

      const activeTokens = await db.kysely
        .selectFrom("password_reset_tokens")
        .select(["id", "used_at", "revoked_at"])
        .where("user_id", "=", joinedUserId)
        .where("used_at", "is", null)
        .where("revoked_at", "is", null)
        .execute();
      expect(activeTokens).toHaveLength(1);

      const redeem1 = await server.request("/api/v1/auth/password-reset/complete", {
        method: "POST",
        json: { token: reset1.data.token, newPassword: "new-password-one-123" },
      });
      const redeem2 = await server.request("/api/v1/auth/password-reset/complete", {
        method: "POST",
        json: { token: reset2.data.token, newPassword: "new-password-two-123" },
      });
      expect([redeem1.status, redeem2.status].sort()).toEqual([200, 403]);

      // 4) Disabling and re-enabling a user who belongs to both WS A and WS B
      //    broadcasts workspace.member.updated to BOTH workspaces over SSE.
      const sseACountBefore = sseA.stream.frames.length;
      const sseBCountBefore = sseB.stream.frames.length;
      const badDisable = await server.webJson<ApiErrorResponse>(
        `/api/v1/workspaces/${wsA}/members/${joinedUserId}/disable`,
        admin.jar,
        { method: "POST", json: { disabled: true } },
      );
      expect(badDisable.status).toBe(400);
      expect(badDisable.data).toMatchObject({ error: { details: { fields: ["disabled"] } } });
      const disableRes = await server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${wsA}/members/${joinedUserId}/disable`,
        admin.jar,
        { method: "POST" },
      );
      expect(disableRes.status).toBe(200);

      await sseA.stream.waitForFrame(
        (f) =>
          sseA.stream.frames.indexOf(f) >= sseACountBefore &&
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "wsA receives workspace.member.updated on user disable",
      );
      await sseB.stream.waitForFrame(
        (f) =>
          sseB.stream.frames.indexOf(f) >= sseBCountBefore &&
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "wsB receives workspace.member.updated on user disable",
      );

      const sseACountBeforeEnable = sseA.stream.frames.length;
      const sseBCountBeforeEnable = sseB.stream.frames.length;
      const enableRes = await server.webJson<UpdateUserDisabledResponse>(
        `/api/v1/workspaces/${wsA}/members/${joinedUserId}/enable`,
        admin.jar,
        { method: "POST" },
      );
      expect(enableRes.status).toBe(200);

      await sseA.stream.waitForFrame(
        (f) =>
          sseA.stream.frames.indexOf(f) >= sseACountBeforeEnable &&
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "wsA receives workspace.member.updated on user enable",
      );
      await sseB.stream.waitForFrame(
        (f) =>
          sseB.stream.frames.indexOf(f) >= sseBCountBeforeEnable &&
          f.event === "change" &&
          (f.data as RealtimeChangeEventDto).eventType === "workspace.member.updated",
        "wsB receives workspace.member.updated on user enable",
      );
    },
    60_000,
  );
});


async function displayedMembership(server: Awaited<ReturnType<typeof startTestHttpServer>>, path: string, jar: CookieJar, id: string) {
  type Members = { members: { userId: string; membershipVersion?: string }[] };
  const response = await server.webJson<Members>(path, jar);
  const version = response.data.members.find(m => m.userId === id)?.membershipVersion;
  if (!version) throw new Error("missing displayed membership");
  return version;
}
