import { fixtureWrite } from "../fixture-submission.ts";
import {createWorkerService} from "@prood/persistence-common";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Page } from "@playwright/test";
import {
  createAttachmentUseCases,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuditLogReaderPort,
  type OutboxEventRecord,
} from "@prood/application";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import type {
  AccessKitMode,
  CreateWorkspaceInvitationResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  ProjectResponse,
  TaskDto,
  TaskResponse,
} from "@prood/contracts";
import { DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone } from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createAiSecretCipher } from "@prood/integration-llm";
import {
  formatProjectAuditGroupId,
  formatWorkspaceAuditGroupId,
  mapOutboxEventToRetraced,
  normalizeRetracedNodeToAuditEvent,
  RETRACED_VIEWER_TOKEN_TTL_SECONDS,
  SYSTEM_ENTRY_AUDIT_GROUP_ID,
  type RetracedEventNode,
} from "@prood/integration-retraced";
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
  runAdminCli,
  shutdownServerResources,
} from "@prood/server";
import { createProodWorker } from "@prood/worker";

export const AUTH_SECRET = "prood-stage2-12-e2e-secret-at-least-32-chars";
// 1x1 RGB red. Keep the IDAT checksum valid for strict PNG decoders.
export const VALID_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC";

export const ADMIN_EMAIL = "e2e-admin@example.com";
export const ADMIN_PASSWORD = "e2e-admin-password-123";
export const MEMBER_EMAIL = "e2e-member@example.com";
export const VIEWER_EMAIL = "e2e-viewer@example.com";
export const USER_PASSWORD = "e2e-member-password-123";

export async function toggleSidebarTheme(page: Page): Promise<void> {
  const direct = page.locator("[data-sidebar-footer] [data-theme-toggle]");
  if (await direct.isVisible()) {
    await direct.click();
    return;
  }
  await page.locator("[data-sidebar-account-toggle]").click();
  await page.locator("[data-sidebar-account-menu] [data-theme-toggle]").click();
}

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

export interface StartE2EServerOptions {
  sourceUrlPolicy?: import("@prood/domain").SourceUrlPolicy;
  timelineHistory?: { newer: boolean; summary: boolean; navigation?: boolean; bookmark?: boolean };
  webDistDir?: string;
  now?: () => Date;
  /**
   * Wires the unified `createProodWorker` (embedded on SQLite, separate DB pool on PostgreSQL)
   * and an in-memory Retraced-compatible `AuditLogReaderPort` so Playwright specs can verify
   * end-to-end outbox delivery and the Audit Log Viewer UI.
   */
  withAuditWorker?: boolean;
  /**
   * Optional AccessKit enforcement mode (`"off" | "shadow" | "dual"`).
   */
  accessKitMode?: AccessKitMode;
  /**
   * Optional LLM gateway mock for AI UI E2E tests (Phase 27).
   */
  llmGateway?: import("@prood/application").LlmGatewayPort;
  // Resolve after the browser fixture has created its isolated project.
  lunaProject?: () => string;
}

export interface E2EServer {
  workerRequest(path: string, init: RequestInit): Promise<Response>;
  baseURL: string;
  db: KyselyBackedDatabaseClient;
  driver: DbDriverKind;
  sqliteFilePath: string | null;
  pgSchema: string | null;
  pgConnectionString: string | null;
  receivedAudit(): RetracedEventNode[];
  flushWorker(): Promise<void>;
  close(): Promise<void>;
}

function createInMemoryRetracedAuditHarness() {
  const nodesByExternalId = new Map<string, RetracedEventNode>();

  function toNode(event: OutboxEventRecord): RetracedEventNode {
    const mapped = mapOutboxEventToRetraced(event);
    return {
      id: `rtr_${event.eventId}`,
      action: mapped.action,
      crud: mapped.crud,
      created: mapped.created,
      canonical_time: mapped.created,
      received: new Date().toISOString(),
      external_id: mapped.external_id,
      is_anonymous: mapped.is_anonymous,
      is_failure: mapped.is_failure,
      group: { id: mapped.group.id, name: mapped.group.name ?? mapped.group.id },
      actor: mapped.actor
        ? {
            id: mapped.actor.id,
            name: mapped.actor.name ?? null,
            fields: mapped.actor.fields
              ? Object.entries(mapped.actor.fields).map(([key, value]) => ({
                  key,
                  value,
                }))
              : [],
          }
        : null,
      target: mapped.target
        ? {
            id: mapped.target.id,
            name: mapped.target.name ?? null,
            type: mapped.target.type ?? null,
          }
        : null,
      fields: mapped.fields
        ? Object.entries(mapped.fields).map(([key, value]) => ({
            key,
            value,
          }))
        : [],
    };
  }

  function filterNodes(
    predicate: (node: RetracedEventNode) => boolean,
    query: string | undefined,
    limit: number,
  ) {
    const trimmed = query?.trim().toLowerCase() ?? "";
    const matched = Array.from(nodesByExternalId.values())
      .filter((node) => {
        // Never leak sys:entry tenantless failures into workspace or project scopes.
        if (node.group?.id === SYSTEM_ENTRY_AUDIT_GROUP_ID) {
          return false;
        }
        if (!predicate(node)) {
          return false;
        }
        if (!trimmed) {
          return true;
        }
        return JSON.stringify(node).toLowerCase().includes(trimmed);
      })
      .sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));
    return {
      events: matched.slice(0, limit).map(normalizeRetracedNodeToAuditEvent),
      hasMore: matched.length > limit,
      nextCursor: null,
    };
  }

  const outboxDispatcher = async (event: OutboxEventRecord): Promise<void> => {
    const node = toNode(event);
    nodesByExternalId.set(event.eventId, node);
  };

  const auditLog: AuditLogReaderPort = {
    viewerTokenTtlSeconds: RETRACED_VIEWER_TOKEN_TTL_SECONDS,
    async searchProjectScope(input) {
      const expectedGroupId = formatProjectAuditGroupId(
        input.workspaceId,
        input.projectId,
      );
      return filterNodes(
        (node) => node.group?.id === expectedGroupId,
        input.query,
        input.limit,
      );
    },
    async searchWorkspaceScope(input) {
      const workspaceGroupId = formatWorkspaceAuditGroupId(input.workspaceId);
      const projectPrefix = `${workspaceGroupId}:prj:`;
      return filterNodes(
        (node) => {
          const gid = node.group?.id ?? "";
          return gid === workspaceGroupId || gid.startsWith(projectPrefix);
        },
        input.query,
        input.limit,
      );
    },
  };

  return { outboxDispatcher, auditLog, received: () => [...nodesByExternalId.values()] };
}

export async function startE2EServer(
  options: StartE2EServerOptions = {},
): Promise<E2EServer> {
  const driver = targetDriver();
  let sqliteDir: string | null = null;
  let sqliteFilePath: string | null = null;
  let schema: string | null = null;
  let pgConnectionString: string | null = null;
  let db: KyselyBackedDatabaseClient;
  let separateWorkerDb: KyselyBackedDatabaseClient | null = null;

  if (driver === "sqlite") {
    sqliteDir = mkdtempSync(join(tmpdir(), "prood-e2e-sqlite-"));
    sqliteFilePath = join(sqliteDir, "prood.sqlite");
    db = createSqliteDatabase({ filePath: sqliteFilePath });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
    }
    pgConnectionString = connectionString;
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
  const clock = { now: options.now ?? (() => new Date()) };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const shutdown = new AbortController();

  const auditHarness = options.withAuditWorker
    ? createInMemoryRetracedAuditHarness()
    : null;

  let worker: ReturnType<typeof createProodWorker> | null = null;
  if (auditHarness) {
    // Match production deployment topologies:
    //   - SQLite: embedded worker shares the process DB client.
    //   - PostgreSQL: separate worker uses its own independent DB connection pool.
    if (driver === "postgres" && pgConnectionString && schema) {
      separateWorkerDb = createPostgresDatabase({
        connectionString: pgConnectionString,
        schema,
      });
    }
    worker = createProodWorker({
      uow: (separateWorkerDb ?? db).uow,
      clock,
      idGenerator,
      pollIntervalMs: 100,
      outboxDispatcher: auditHarness.outboxDispatcher,
    });
    await worker.start();
  }

  const authzEvaluator = options.accessKitMode
    ? createProodAccessKitEvaluator({ mode: options.accessKitMode })
    : undefined;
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
    ...(authzEvaluator ? { authzEvaluator } : {}),
  });
  const attachmentDir = mkdtempSync(join(tmpdir(), "prood-e2e-att-"));
  const attachmentStorage = createLocalFsAttachmentStorage({
    rootDir: attachmentDir,
  });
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
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    knowledgeUseCases,
    attachmentUseCases,
    ...(authzEvaluator ? { authzEvaluator } : {}),
    trustedOrigins: [baseURL],
    onAuthFailure: (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "mcp",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      }),
  });
  const workerService = createWorkerService(db,{now:clock.now,evaluator:authzEvaluator});
  // Keep worker HTTPS handling separate from the public HTTP test listener.
  let pilot: ReturnType<typeof createApp> | undefined;
  const app = createApp({
    workerService,
    ...(options.sourceUrlPolicy && { sourceUrlPolicy: options.sourceUrlPolicy }),
    ...(options.timelineHistory && { timelineHistory: options.timelineHistory }),
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    ...(authzEvaluator ? { authzEvaluator } : {}),
    ...(options.llmGateway ? { llmGateway: options.llmGateway } : {}),
    aiSecretCipher: createAiSecretCipher(AUTH_SECRET),
    ...(auditHarness ? { auditLog: auditHarness.auditLog } : {}),
    attachmentStorage,
    trustedOrigins: [baseURL],
    realtimeHub,
    realtime: {
      pollIntervalMs: 50,
      heartbeatIntervalMs: 15_000,
      shutdownSignal: shutdown.signal,
    },
  });
  mountWebShellAssets(app, options.webDistDir ?? resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  return {
    baseURL,
    async workerRequest(path, init) {
      const headers = new Headers(init.headers);
      const policyRead = path === "/api/v1/replay-policy" && init.method === "GET" &&
        !headers.has("authorization") && !headers.has("cookie");
      if (!policyRead && !path.startsWith("/api/worker/")) throw Error("Unexpected pilot route");
      pilot ??= createApp({workerService, businessAppHttps:true, clock, dbHealth: db, auth,
        ...(options.lunaProject && {
          lunaAnnouncementProjectId: options.lunaProject(),
          llmGateway: options.llmGateway,
          aiSecretCipher: createAiSecretCipher(AUTH_SECRET),
        }),
        uow:db.uow, idGenerator, trustedOrigins:["https://prood.test"]});
      return pilot.request("https://prood.test"+path, init);
    },
    db,
    driver,
    sqliteFilePath,
    pgSchema: schema,
    pgConnectionString,
    receivedAudit: () => auditHarness?.received() ?? [],
    async flushWorker() {
      if (!worker) return;
      for (let i = 0; i < 20; i++) {
        const processed = await worker.runOutboxBatchOnce();
        if (processed === 0) {
          break;
        }
      }
    },
    async close() {
      shutdown.abort();
      if (worker) {
        await worker.stop();
      }
      await shutdownServerResources({
        server: httpServer,
        closeMcp: () => mcpHandler.close?.() ?? Promise.resolve(),
        closeDb: () => Promise.resolve(),
        timeoutMs: 3000,
      });
      if (separateWorkerDb) {
        await separateWorkerDb.close();
      }
      await db.close();
      rmSync(attachmentDir, { recursive: true, force: true });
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
  const res = await fetch(`${baseURL}${path}`, fixtureWrite(path, {
    method: init.method ?? "GET",
    headers: {
      origin: baseURL,
      ...(init.jar ? { cookie: init.jar.toHeader() } : {}),
      ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  }));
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
  clientId: string;
  accessToken: string;
}

export async function issueGrantedToken(host: E2EServer, jar: CookieJar) {
  const { grantTestClient } = await import("../grant-mcp.js");
  const token = await issueMcpToken(host.baseURL, jar);
  await grantTestClient(host.db.uow, token.clientId);
  return token;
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
  return { accessToken: token.access_token, clientId: client.client_id };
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

// Keep the API clock and dated fixtures on the same workspace day across reloads.
// Tests that explicitly configure UTC still use todayIso below.
export function defaultWorkspaceClock() {
  const instant = Date.now();
  const now = () => new Date(instant);
  return { now, today: formatDateInTimezone(now(), DEFAULT_WORKSPACE_TIMEZONE) };
}

// Portfolio routes use the Japanese business day, even in UTC browsers.
export function portfolioPeriod(offset = 0) {
  const day = new Date(defaultWorkspaceClock().today + "T00:00:00Z");
  day.setUTCMonth(day.getUTCMonth() + 3 * offset, 1);
  const year = day.getUTCFullYear();
  const number = Math.floor(day.getUTCMonth() / 3) + 1;
  return { year, number, quarter: year + "-Q" + number };
}

export function todayIso(offsetDays = 0): string {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}
