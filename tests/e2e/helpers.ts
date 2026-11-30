import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  CreateWorkspaceInvitationResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  ProjectResponse,
  TaskDto,
  TaskResponse,
} from "@prood/contracts";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-fastmcp";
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
  shutdownServerResources,
} from "@prood/server";

export const AUTH_SECRET = "prood-stage2-12-e2e-secret-at-least-32-chars";
export const ADMIN_EMAIL = "e2e-admin@example.com";
export const ADMIN_PASSWORD = "e2e-admin-password-123";
export const MEMBER_EMAIL = "e2e-member@example.com";
export const VIEWER_EMAIL = "e2e-viewer@example.com";
export const USER_PASSWORD = "e2e-member-password-123";

export function targetDriver(): DbDriverKind {
  const driver = process.env.PROOD_TEST_DB;
  if (driver !== "sqlite" && driver !== "postgres") {
    throw new Error(
      `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(driver)})`,
    );
  }
  return driver;
}

export class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) continue;
      const eq = firstPart.indexOf("=");
      if (eq <= 0) continue;
      const name = firstPart.slice(0, eq).trim();
      const value = firstPart.slice(eq + 1).trim();
      if (value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

export interface E2EServer {
  baseURL: string;
  db: KyselyBackedDatabaseClient;
  close(): Promise<void>;
}

export async function startE2EServer(): Promise<E2EServer> {
  const driver = targetDriver();
  let sqliteDir: string | null = null;
  let schema: string | null = null;
  let db: KyselyBackedDatabaseClient;
  if (driver === "sqlite") {
    sqliteDir = mkdtempSync(join(tmpdir(), "prood-e2e-sqlite-"));
    db = createSqliteDatabase({ filePath: join(sqliteDir, "prood.sqlite") });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
    }
    schema = `prood_e2e_${Date.now().toString(36)}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    await createPostgresSchema(connectionString, schema);
    db = createPostgresDatabase({ connectionString, schema });
  }
  await db.migrate();

  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", resolveListen);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected an ephemeral TCP port");
  }
  const baseURL = `http://127.0.0.1:${address.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const clock = { now: () => new Date() };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const shutdown = new AbortController();

  const auth = createBetterAuthAdapter({
    db,
    baseURL,
    secret: AUTH_SECRET,
    mcpResource,
    trustedOrigins: [baseURL],
    clock,
  });
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    auth,
  });
  const mcpHandler = createProodMcpServer({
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
    trustedOrigins: [baseURL],
    realtimeHub,
    realtime: {
      pollIntervalMs: 50,
      heartbeatIntervalMs: 15_000,
      shutdownSignal: shutdown.signal,
    },
  });
  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  return {
    baseURL,
    db,
    async close() {
      shutdown.abort();
      await shutdownServerResources({
        server: httpServer,
        closeMcp: () => mcpHandler.close?.() ?? Promise.resolve(),
        closeDb: () => Promise.resolve(),
        timeoutMs: 3000,
      });
      await db.close();
      if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
      if (schema && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, schema);
      }
    },
  };
}

export async function api<T>(
  baseURL: string,
  path: string,
  init: {
    method?: string;
    json?: unknown;
    jar?: CookieJar;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
  const res = await fetch(`${baseURL}${path}`, {
    method: init.method ?? "GET",
    headers: {
      origin: baseURL,
      ...(init.jar ? { cookie: init.jar.toHeader() } : {}),
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : null) as T,
    headers: res.headers,
  };
}

export async function bootstrapAdmin(
  server: E2EServer,
): Promise<CookieJar> {
  const output: string[] = [];
  const code = await runAdminCli(["admin", "bootstrap-token"], {
    db: server.db,
    env: {
      ...process.env,
      PROOD_BASE_URL: server.baseURL,
      PROOD_AUTH_SECRET: AUTH_SECRET,
    },
    writeLine: (line) => output.push(line),
  });
  if (code !== 0) throw new Error(`bootstrap-token failed: ${output.join("\n")}`);
  const token = JSON.parse(output[output.length - 1]!).token as string;
  const res = await api(server.baseURL, "/api/v1/bootstrap/admin", {
    method: "POST",
    json: {
      token,
      email: ADMIN_EMAIL,
      displayName: "E2E Admin",
      password: ADMIN_PASSWORD,
    },
  });
  if (res.status !== 201) {
    throw new Error(`bootstrap failed: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return signInWithJar(server.baseURL, ADMIN_EMAIL, ADMIN_PASSWORD);
}

export async function signIn(
  baseURL: string,
  email: string,
  password: string,
): Promise<CookieJar> {
  return signInWithJar(baseURL, email, password);
}

export async function signInWithJar(
  baseURL: string,
  email: string,
  password: string,
): Promise<CookieJar> {
  const jar = new CookieJar();
  const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseURL },
    body: JSON.stringify({ email, password }),
  });
  jar.updateFrom(res);
  if (res.status !== 200) throw new Error(`sign-in failed for ${email}: ${res.status}`);
  return jar;
}

export async function createWorkspace(
  server: E2EServer,
  jar: CookieJar,
  name: string,
  slug: string,
): Promise<CreateWorkspaceResponse["workspace"] & { id: string }> {
  const res = await api<CreateWorkspaceResponse>(server.baseURL, "/api/v1/workspaces", {
    method: "POST",
    jar,
    json: { name, slug },
  });
  if (res.status !== 201) {
    throw new Error(`create workspace failed: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.workspace;
}

export async function inviteUser(
  server: E2EServer,
  adminJar: CookieJar,
  workspaceId: string,
  email: string,
  role: "member" | "viewer",
): Promise<CookieJar> {
  const invitation = await api<CreateWorkspaceInvitationResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/invitations`,
    { method: "POST", jar: adminJar, json: { email, role } },
  );
  if (invitation.status !== 201) {
    throw new Error(`invite failed: ${invitation.status} ${JSON.stringify(invitation.data)}`);
  }
  const accepted = await api<{ user: { id: string } }>(
    server.baseURL,
    "/api/v1/invitations/accept",
    {
      method: "POST",
      json: {
        token: invitation.data.token,
        displayName: email.split("@")[0],
        password: USER_PASSWORD,
      },
    },
  );
  if (accepted.status !== 201) {
    throw new Error(`invitation accept failed: ${accepted.status}`);
  }
  return signInWithJar(server.baseURL, email, USER_PASSWORD);
}

export async function createProject(
  server: E2EServer,
  jar: CookieJar,
  workspaceId: string,
  name: string,
  visibility: "workspace" | "private" = "workspace",
): Promise<ProjectResponse["project"]> {
  const res = await api<ProjectResponse>(
    server.baseURL,
    `/api/v1/workspaces/${workspaceId}/projects`,
    { method: "POST", jar, json: { name, visibility, kind: "general" } },
  );
  if (res.status !== 201) {
    throw new Error(`create project failed: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.project;
}

export async function createTask(
  server: E2EServer,
  jar: CookieJar,
  projectId: string,
  body: Record<string, unknown>,
): Promise<TaskDto> {
  const res = await api<TaskResponse>(
    server.baseURL,
    `/api/v1/projects/${projectId}/tasks`,
    { method: "POST", jar, json: body },
  );
  if (res.status !== 201) {
    throw new Error(`create task failed: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.task;
}

export async function getTask(
  server: E2EServer,
  jar: CookieJar,
  taskId: string,
): Promise<{ status: number; task: TaskDto | null }> {
  const res = await api<TaskResponse>(
    server.baseURL,
    `/api/v1/tasks/${taskId}`,
    { jar },
  );
  return {
    status: res.status,
    task: res.status === 200 ? res.data.task : null,
  };
}

export async function patchTask(
  server: E2EServer,
  jar: CookieJar,
  taskId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; task: TaskDto | null; body: unknown }> {
  const res = await api<TaskResponse>(
    server.baseURL,
    `/api/v1/tasks/${taskId}`,
    { method: "PATCH", jar, json: body },
  );
  return {
    status: res.status,
    task: res.status === 200 ? res.data.task : null,
    body: res.data,
  };
}

interface OAuthToken {
  accessToken: string;
}

export async function issueMcpToken(
  baseURL: string,
  jar: CookieJar,
): Promise<OAuthToken> {
  const redirectUri = "http://127.0.0.1:49152/callback";
  const scope = "openid profile email prood:read prood:write";
  const meta = (await (
    await fetch(`${baseURL}/.well-known/oauth-authorization-server`)
  ).json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };
  const client = (await (
    await fetch(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Prood Stage2 12 E2E",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      }),
    })
  ).json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL(meta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("resource", `${baseURL}/mcp`);
  authUrl.searchParams.set("state", randomBytes(8).toString("hex"));
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  const authRes = await fetch(authUrl.toString(), {
    headers: { accept: "text/html", cookie: jar.toHeader() },
    redirect: "manual",
  });
  jar.updateFrom(authRes);
  let location = authRes.headers.get("location");
  if (authRes.status === 200) {
    location = ((await authRes.json()) as { url?: string }).url ?? null;
  }
  const redirect = new URL(location!, baseURL);
  let code = redirect.searchParams.get("code");
  if (!code) {
    const consent = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL,
        cookie: jar.toHeader(),
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: redirect.search.replace(/^\?/, ""),
      }),
    });
    jar.updateFrom(consent);
    code = new URL(((await consent.json()) as { url: string }).url).searchParams.get(
      "code",
    );
  }
  const token = (await (
    await fetch(meta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: redirectUri,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${baseURL}/mcp`,
      }).toString(),
    })
  ).json()) as { access_token: string };
  return { accessToken: token.access_token };
}

export async function connectMcp(
  baseURL: string,
  accessToken: string,
): Promise<Client> {
  const client = new Client({ name: "prood-stage2-12-e2e", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseURL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  return client;
}

export async function callMcpTool<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  const record = result as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = record.content?.find((entry) => entry.type === "text")?.text;
  const parsed = JSON.parse(text ?? "{}") as T;
  if (record.isError) {
    throw new Error(`MCP tool ${name} failed: ${text ?? "unknown error"}`);
  }
  return parsed;
}

export function cookieHeader(cookies: Array<{ name: string; value: string }>): string {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

export function todayIso(offsetDays = 0): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}
