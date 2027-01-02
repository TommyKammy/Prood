import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, mutationState, taskTargets } from "./rejected-write.js";
import { taskReorderPreconditions } from "@prood/domain";
import { grantTestClient } from "../grant-mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  type DbDriverKind,
  type DeleteTaskResponse,
  type McpToolErrorPayload,
  type MeResponse,
  type ProjectResponse,
  type RealtimeChangeEventDto,
  type RealtimeReadyEventDto,
  type RealtimeResyncEventDto,
  type StartTaskResponse,
  type TaskListResponse,
  type TaskResponse,
  type TaskSearchResponse,
  type WorkspaceSettingsResponse,
} from "@prood/contracts";
import { compareSortOrder, type ProjectId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { enableExampleDomainSignups } from "./v12-helpers.js";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import {
  createSqliteDatabase,
  openSqliteConnection,
} from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  mountWebShellAssets,
  shutdownServerResources,
} from "@prood/server";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-v11-contracts-secret-32chars!";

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
    const dir = mkdtempSync(join(tmpdir(), "prood-v11-sqlite-"));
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
  const schema = `prood_v11_${Date.now().toString(36)}_${Math.random()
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
                // ignore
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
      timeoutMs = 6000,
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

async function startTestHttpServer(db: KyselyBackedDatabaseClient) {
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date() };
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
  });

  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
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
  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  async function signUpUser(email: string, name: string) {
    const jar = new CookieJar();
    const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({
        email,
        password: "v11-test-password-123",
        name,
      }),
    });
    expect(res.status).toBe(200);
    jar.updateFrom(res);
    const meRes = await fetch(`${baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    return { jar, userId: me.user.id, email: me.user.email };
  }

  async function webJson<T>(
    path: string,
    jar: CookieJar,
    init: {
      method?: string;
      json?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseURL}${path}`, fixtureWrite(path, {
      method: init.method ?? "GET",
      headers: {
        origin: baseURL,
        cookie: jar.toHeader(),
        ...(init.json !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...init.headers,
      },
      body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
    }));
    return { status: res.status, data: (await res.json()) as T };
  }

  async function issueOAuthAccessToken(jar: CookieJar, scope: string) {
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
          client_name: "Prood v11 Test Client",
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

    return tokenJson.access_token;
  }

  async function connectMcpClient(accessToken: string) {
    const client = new Client({ name: "prood-v11-client", version: "1.0.0" });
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

  return {
    baseURL,
    workUseCases,
    ids: idGenerator,
    signUpUser,
    webJson,
    issueOAuthAccessToken,
    connectMcpClient,
  };
}

function parseToolSuccess<T>(result: unknown): T {
  const rec = result as { isError?: unknown; content?: Array<{ type: string; text?: string }> };
  expect(rec.isError).not.toBe(true);
  const text = rec.content?.find((c) => c.type === "text")?.text;
  return JSON.parse(text!) as T;
}

function parseToolError(result: unknown): McpToolErrorPayload {
  const rec = result as { isError?: unknown; content?: Array<{ type: string; text?: string }> };
  expect(rec.isError).toBe(true);
  const text = rec.content?.find((c) => c.type === "text")?.text;
  return JSON.parse(text!) as McpToolErrorPayload;
}

describe(`Stage 2 PR 11b-2 v11 schema & API contracts (${targetDb})`, () => {
  it("upgrades v10 data-populated DB to v11: backfills sort_order by (position, created_at, id), epoch, timezone=UTC, zero parent recreate", async () => {
    const ctx = await createIsolatedDb();
    const dbV10 = ctx.openClient();
    const v10 = await dbV10.migrate({ targetVersion: 10 });
    expect(v10.currentVersion).toBe(10);

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const prjId = ids.next("prj");
    const parentId = ids.next("tsk");
    const tPos1 = ids.next("tsk");
    const tPos0Later = ids.next("tsk");
    const tPos0Earlier = ids.next("tsk");
    const subA = ids.next("tsk");
    const subB = ids.next("tsk");

    await dbV10.kysely
      .insertInto("workspaces")
      .values({
        id: wksId,
        slug: "v10-upgrade-ws",
        name: "V10 Upgrade WS",
        created_at: "2026-11-28T00:00:00.000Z",
        updated_at: "2026-11-28T00:00:00.000Z",
      })
      .execute();
    await dbV10.kysely
      .insertInto("workspace_settings")
      .values({
        workspace_id: wksId,
        default_locale: "en",
        dev_projects_enabled: 0,
        updated_at: "2026-11-28T00:00:00.000Z",
      })
      .execute();
    await dbV10.kysely
      .insertInto("projects")
      .values({
        id: prjId,
        workspace_id: wksId,
        kind: "general",
        visibility: "workspace",
        name: "Legacy V10 Board",
        description: "",
        archived_at: null,
        created_at: "2026-11-28T00:00:00.000Z",
        updated_at: "2026-11-28T00:00:00.000Z",
      })
      .execute();

    // Insert tasks in scrambled order of (position, created_at, id)
    for (const row of [
      { id: tPos1, parent: null, title: "Third (pos 1)", pos: 1, at: "2026-11-28T01:00:00.000Z" },
      { id: tPos0Later, parent: null, title: "Second (pos 0 later)", pos: 0, at: "2026-11-28T02:00:00.000Z" },
      { id: parentId, parent: null, title: "Fourth (pos 2)", pos: 2, at: "2026-11-28T00:30:00.000Z" },
      { id: tPos0Earlier, parent: null, title: "First (pos 0 earlier)", pos: 0, at: "2026-11-28T01:00:00.000Z" },
      { id: subB, parent: parentId, title: "Sub B (pos 2)", pos: 2, at: "2026-11-28T01:00:00.000Z" },
      { id: subA, parent: parentId, title: "Sub A (pos 0)", pos: 0, at: "2026-11-28T02:00:00.000Z" },
    ]) {
      await dbV10.kysely
        .insertInto("tasks")
        .values({
          id: row.id,
          workspace_id: wksId,
          project_id: row.parent ? null : prjId,
          parent_task_id: row.parent,
          status_id: null,
          title: row.title,
          description: "",
          assignee_id: null,
          created_by: null,
          due_on: null,
          completed_at: null,
          position: row.pos,
          created_at: row.at,
          updated_at: row.at,
        })
        .execute();
    }
    await dbV10.close();

    const dbV11 = ctx.openClient();
    const upgraded = await dbV11.migrate();
    expect(upgraded).toEqual({ appliedVersions: [11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    const { topTasks, subtasks, settings, retention } = await dbV11.uow.run(
      async (repos) => ({
        topTasks: await repos.tasks.listTopLevelByProject(prjId),
        subtasks: await repos.tasks.listSubtasks(parentId),
        settings: await repos.workspaceSettings.findByWorkspaceId(wksId),
        retention: await repos.realtimeEvents.readSnapshotState(wksId),
      }),
    );

    expect(topTasks.map((t) => t.id)).toEqual([
      tPos0Earlier,
      tPos0Later,
      tPos1,
      parentId,
    ]);
    expect(topTasks.every((t) => t.version === 1)).toBe(true);
    expect(subtasks.map((t) => t.id)).toEqual([subA, subB]);
    expect(settings?.timezone).toBe("UTC");
    expect(retention.retention.epoch).toMatch(/^epc_[0-9a-z]{26}$/);

    if (targetDb === "sqlite" && ctx.sqliteFilePath) {
      await dbV11.close();
      const raw = openSqliteConnection(ctx.sqliteFilePath);
      try {
        expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
        expect(raw.pragma("foreign_key_check")).toEqual([]);
      } finally {
        raw.close();
      }
    }
  });

  it("soft-deletes parent + descendants with shared deleted_batch_id, hides across all entrypoints (404), and never reuses keys", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("del-admin@example.com", "Del Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "del-ws", name: "Del WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
      await r.workspaceSettings.upsert({
        workspaceId: wksId,
        defaultLocale: "en",
        devProjectsEnabled: true,
        updatedAt: now,
      });
    });

    const proj = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Del Dev Proj", visibility: "workspace" },
      })
    ).data.project;
    const enableDev = () => server.webJson(`/api/v1/projects/${proj.id}/dev-settings/enable`, admin.jar, {
      method: "POST",
      json: { prefix: "DEL" },
    });
    const enabled = await Promise.all([enableDev(), enableDev()]);
    expect(enabled.map(r => r.status).sort()).toEqual([200, 409]);

    const parent = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Parent To Delete", idempotencyKey: "soft-del-idem-1" },
      })
    ).data.task;
    const child = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Child To Delete", parentTaskId: parent.id },
      })
    ).data.task;
    const grandchild = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Grandchild To Delete", parentTaskId: child.id },
      })
    ).data.task;

    expect(parent.issueKey).toBe("DEL-1");
    expect(child.issueKey).toBe("DEL-2");
    expect(grandchild.issueKey).toBe("DEL-3");

    // Rename DEL -> NEWDEL so we also test old-key resolution after soft delete
    await server.webJson(`/api/v1/projects/${proj.id}/dev-settings`, admin.jar, {
      method: "PATCH",
      json: {
        expectedUpdatedAt: (await server.webJson<{dev: {updatedAt: string}}>(`/api/v1/projects/${proj.id}/dev-settings`, admin.jar)).data.dev.updatedAt,
        prefix: "NEWDEL",
      },
    });

    const delRes = await server.webJson<DeleteTaskResponse>(
      `/api/v1/tasks/${parent.id}?expectedVersion=${parent.version}`,
      admin.jar,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(200);
    expect(delRes.data.deletedTaskId).toBe(parent.id);
    expect(delRes.data.deletedBatchId).toMatch(/^del_/);

    // DB rows remain physically intact with deleted_at + shared deleted_batch_id + bumped version + preserved keys
    await db.uow.run(async (repos) => {
      for (const tid of [parent.id, child.id, grandchild.id]) {
        expect(await repos.tasks.findById(tid)).toBeNull();
        const rawRow = await repos.tasks.findByIdIncludingDeleted(tid);
        expect(rawRow?.deletedAt).toBeTruthy();
        expect(rawRow?.deletedBatchId).toBe(delRes.data.deletedBatchId);
        expect(rawRow?.version).toBe(2);
        expect(await repos.issueKeys.findByTaskId(tid)).not.toBeNull();
      }
    });

    // Read, update, move, copy, start, search, old/current keys ALL return 404 (or empty search)
    for (const ref of [parent.id, child.id, "DEL-1", "NEWDEL-1", "DEL-2", "NEWDEL-3"]) {
      expect((await server.webJson(`/api/v1/tasks/${ref}`, admin.jar)).status).toBe(404);
      expect(
        (
          await server.webJson(`/api/v1/tasks/${ref}`, admin.jar, {
            method: "PATCH",
            json: { title: "Zombie Edit", expectedVersion: 1 },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await server.webJson(`/api/v1/tasks/${ref}/move`, admin.jar, {
            method: "POST",
            json: { projectId: proj.id, expectedVersion: 1 },
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await server.webJson(`/api/v1/tasks/${ref}/copy`, admin.jar, {
            method: "POST",
            json: {},
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await server.webJson(`/api/v1/tasks/${ref}/start`, admin.jar, {
            method: "POST",
            json: {},
          })
        ).status,
      ).toBe(404);
    }

    const listRes = await server.webJson<TaskListResponse>(
      `/api/v1/projects/${proj.id}/tasks`,
      admin.jar,
    );
    expect(listRes.data.tasks).toEqual([]);

    const searchRes = await server.webJson<TaskSearchResponse>(
      `/api/v1/workspaces/${wksId}/tasks/search?q=Parent`,
      admin.jar,
    );
    expect(searchRes.data.items).toEqual([]);

    const searchOldKey = await server.webJson<TaskSearchResponse>(
      `/api/v1/workspaces/${wksId}/tasks/search?q=DEL-1`,
      admin.jar,
    );
    expect(searchOldKey.data.items).toEqual([]);

    // Idempotent creation replay for a deleted task MUST also return 404!
    const idemReplay = await server.webJson<ApiErrorResponse>(
      `/api/v1/projects/${proj.id}/tasks`,
      admin.jar,
      {
        method: "POST",
        json: { title: "Parent To Delete", idempotencyKey: "soft-del-idem-1" },
      },
    );
    expect(idemReplay.status).toBe(404);

    // Next created task gets NEWDEL-4 (never reusing 1..3)
    const nextTask = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Fresh Task" },
      })
    ).data.task;
    expect(nextTask.issueKey).toBe("NEWDEL-4");
  });

  it("enforces optimistic locking (409 VERSION_CONFLICT + currentVersion), MCP required version, start_task version bump, and SSE version", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("lock-admin@example.com", "Lock Admin");
    const member = await server.signUpUser("lock-member@example.com", "Lock Member");
    const viewer = await server.signUpUser("lock-viewer@example.com", "Lock Viewer");
    const outsider = await server.signUpUser("lock-outsider@example.com", "Lock Outsider");

    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "lock-ws", name: "Lock WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: member.userId,
        role: "member",
        createdAt: now,
      });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: viewer.userId,
        role: "viewer",
        createdAt: now,
      });
    });

    const projA = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Priv Lock A", visibility: "private" },
      })
    ).data.project;
    await db.uow.run(async (r) => {
      await r.projects.upsertMembership({
        id: server.ids.next("mbr"),
        projectId: projA.id,
        userId: member.userId,
        role: "member",
        createdAt: now,
      });
      await r.projects.upsertMembership({
        id: server.ids.next("mbr"),
        projectId: projA.id,
        userId: viewer.userId,
        role: "viewer",
        createdAt: now,
      });
    });

    const created = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${projA.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Versioned Task" },
      })
    ).data.task;
    expect(created.version).toBe(1);

    const sse = await connectSseClient(`${server.baseURL}/api/v1/workspaces/${wksId}/events`, {
      jar: member.jar,
    });
    await sse.stream.waitForFrame((f) => f.event === "ready", "ready");

    // 1. Web PATCH & move without expectedVersion -> 400 VALIDATION_ERROR
    const verifyOriginal = await guardRejectedWrite(db, taskTargets);
    const missingVerPatch = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}`,
      member.jar,
      { method: "PATCH", json: { title: "Missing Version" } },
    );
    expect(missingVerPatch.status).toBe(400);
    await verifyOriginal();

    const missingVerMove = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}/move`,
      member.jar,
      { method: "POST", json: { projectId: projA.id } },
    );
    expect(missingVerMove.status).toBe(400);
    await verifyOriginal();

    // 2. Web PATCH with matching expectedVersion=1 -> 200, version=2, SSE emits version=2
    const patchOk = await server.webJson<TaskResponse>(`/api/v1/tasks/${created.id}`, member.jar, {
      method: "PATCH",
      json: { title: "V2 Title", expectedVersion: 1 },
    });
    expect(patchOk.status).toBe(200);
    expect(patchOk.data.task.version).toBe(2);

    const updateFrame = await sse.stream.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as RealtimeChangeEventDto).eventType === "task.updated" &&
        (f.data as RealtimeChangeEventDto).taskId === created.id,
      "SSE task.updated with version 2",
    );
    expect((updateFrame.data as RealtimeChangeEventDto).version).toBe(2);

    // 3. Stale Web PATCH / move with expectedVersion=1 -> 409 VERSION_CONFLICT + currentVersion=2
    const verifyEdited = await guardRejectedWrite(db, taskTargets);
    const stalePatch = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}`,
      member.jar,
      { method: "PATCH", json: { title: "Stale Clobber", expectedVersion: 1 } },
    );
    expect(stalePatch.status).toBe(409);
    expect(stalePatch.data.error.code).toBe("VERSION_CONFLICT");
    expect(stalePatch.data.error.currentVersion).toBe(2);
    await verifyEdited();

    const staleMove = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}/move`,
      member.jar,
      { method: "POST", json: { projectId: projA.id, expectedVersion: 1 } },
    );
    expect(staleMove.status).toBe(409);
    expect(staleMove.data.error.code).toBe("VERSION_CONFLICT");
    expect(staleMove.data.error.currentVersion).toBe(2);
    await verifyEdited();

    // 4. Viewer and outsider NEVER receive currentVersion even with wrong expectedVersion
    const viewerConflictProbe = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}`,
      viewer.jar,
      { method: "PATCH", json: { title: "Viewer Probe", expectedVersion: 999 } },
    );
    expect(viewerConflictProbe.status).toBe(403);
    expect(viewerConflictProbe.data.error.currentVersion).toBeUndefined();

    const outsiderProbe = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${created.id}`,
      outsider.jar,
      { method: "PATCH", json: { title: "Outsider Probe", expectedVersion: 999 } },
    );
    expect(outsiderProbe.status).toBe(404);
    expect(outsiderProbe.data.error.currentVersion).toBeUndefined();

    // 5. MCP update_task: require expectedVersion and reject stale writes
    const memberToken = await server.issueOAuthAccessToken(
      member.jar,
      `openid profile email ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
    );
    const mcp = await server.connectMcpClient(memberToken);

    const inProgressId = projA.statuses.find((s) => s.category === "in_progress")!.id;
    const verifyMissing = await guardRejectedWrite(db, taskTargets);
    const missingVersion = await mcp.callTool({
      name: "update_task", arguments: { taskId: created.id, statusId: inProgressId },
    });
    expect(missingVersion.isError).toBe(true);
    expect(JSON.stringify(missingVersion.content)).toContain("expectedVersion");
    await verifyMissing();
    const mcpLastWrite = parseToolSuccess<TaskResponse>(
      await mcp.callTool({
        name: "update_task",
        arguments: { taskId: created.id, statusId: inProgressId, expectedVersion: 2 },
      }),
    );
    expect(mcpLastWrite.task.version).toBe(3);

    const verifyMcpEdit = await guardRejectedWrite(db, taskTargets);
    const mcpStale = parseToolError(
      await mcp.callTool({
        name: "update_task",
        arguments: { taskId: created.id, statusId: null, expectedVersion: 1 },
      }),
    );
    expect(mcpStale.error.status).toBe(409);
    expect(mcpStale.error.code).toBe("VERSION_CONFLICT");
    expect(mcpStale.error.currentVersion).toBe(3);
    await verifyMcpEdit();

    // 6. start_task increments version when changed=true, keeps version unchanged on changed=false replay
    const start1 = parseToolSuccess<StartTaskResponse>(
      await mcp.callTool({ name: "start_task", arguments: { taskRef: created.id } }),
    );
    expect(start1.changed).toBe(true);
    expect(start1.task.version).toBe(4);

    const start2 = parseToolSuccess<StartTaskResponse>(
      await mcp.callTool({ name: "start_task", arguments: { taskRef: created.id } }),
    );
    expect(start2.changed).toBe(false);
    expect(start2.task.version).toBe(4);

    // Both channels saw the same version. A fresh task isolates the winner's events.
    const race = (await server.webJson<TaskResponse>(`/api/v1/projects/${projA.id}/tasks`, admin.jar, {
      method: "POST", json: { title: "Shared version" },
    })).data.task;
    const path = `/api/v1/tasks/${race.id}`;
    const [http, tool] = await Promise.all([
      server.webJson<TaskResponse | ApiErrorResponse>(path, admin.jar, {
        method: "PATCH", json: { dueOn: "2027-04-01", expectedVersion: race.version },
      }),
      mcp.callTool({ name: "update_task", arguments: {
        taskId: race.id, dueOn: "2027-04-02", expectedVersion: race.version,
      } }),
    ]);
    const httpWon = http.status === 200;
    const winner = httpWon ? http.data as TaskResponse : parseToolSuccess<TaskResponse>(tool);
    const conflict = httpWon ? parseToolError(tool).error : { ...(http.data as ApiErrorResponse).error, status: http.status };
    expect(conflict).toMatchObject({ status: 409, code: "VERSION_CONFLICT", currentVersion: race.version + 1 });
    const expected = { id: race.id, dueOn: httpWon ? "2027-04-01" : "2027-04-02", version: race.version + 1 };
    expect(winner.task).toMatchObject(expected);
    expect((await server.webJson<TaskResponse>(path, admin.jar, {})).data.task).toMatchObject(expected);
    const audit = await db.kysely.selectFrom("outbox_events").select(["event_id", "actor_user_id"])
      .where("target_id", "=", race.id).where("event_type", "=", "task.updated")
      .where("outcome", "=", "succeeded").execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(httpWon ? admin.userId : member.userId);
    const published = await db.kysely.selectFrom("realtime_events").select("event_id")
      .where("target_id", "=", race.id).where("event_type", "=", "task.updated").execute();
    expect(published).toEqual([{ event_id: audit[0]!.event_id }]);
  });

  it("guards workspace task aliases against stale writes and concurrent starts", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("alias-admin@example.com", "Alias Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "alias-ws", name: "Alias WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    const project = async (name: string) => (await server.webJson<ProjectResponse>(
      `/api/v1/workspaces/${wksId}/projects`, admin.jar,
      { method: "POST", json: { name, visibility: "workspace" } },
    )).data.project;
    const source = await project("Source");
    const target = await project("Target");
    const create = async (title: string) => (await server.webJson<TaskResponse>(
      `/api/v1/projects/${source.id}/tasks`, admin.jar, { method: "POST", json: { title } },
    )).data.task;
    const anchor = await create("Anchor");
    const task = await create("Original");
    const path = `/api/v1/workspaces/${wksId}/tasks/${task.id}`;
    const snapshot = () => mutationState(db, taskTargets);
    const original = await snapshot();
    const patch = await server.webJson<TaskResponse>(path, admin.jar, {
      method: "PATCH", json: { title: "Updated", expectedVersion: task.version },
    });
    expect(patch.status).toBe(200);
    const current = patch.data.task;
    expect(current.version).toBe(task.version + 1);
    const before = await snapshot();
    // Positive control: the same probes must detect a real update and its published effects.
    for (const table of ["tasks", "outbox_events", "realtime_events"]) {
      expect(before[table], table).not.toEqual(original[table]);
    }
    const verifyWorkspaceTask = await guardRejectedWrite(db, taskTargets);
    for (const [suffix, body] of [
      ["", { title: "Rejected" }],
      ["/move", { projectId: target.id }],
      ["/reorder", { ...taskReorderPreconditions(task, null, anchor), afterTaskId: anchor.id }],
    ] as const) {
      for (const expectedVersion of [undefined, task.version]) {
        const res = await server.webJson<ApiErrorResponse>(path + suffix, admin.jar, {
          method: suffix ? "POST" : "PATCH", json: { ...body, expectedVersion },
        });
        expect(res.status, suffix).toBe(expectedVersion === undefined ? 400 : 409);
        if (expectedVersion) expect(res.data.error.code).toBe("VERSION_CONFLICT");
        await verifyWorkspaceTask();
      }
    }
    const reorder = await server.webJson<TaskResponse>(path + "/reorder", admin.jar, {
      method: "POST", json: { ...taskReorderPreconditions(current, null, anchor), afterTaskId: anchor.id },
    });
    expect(reorder.status).toBe(200);
    expect(compareSortOrder(reorder.data.task.sortOrder, anchor.sortOrder)).toBeLessThan(0);
    const moved = await server.webJson<TaskResponse>(path + "/move", admin.jar, {
      method: "POST", json: { projectId: target.id, expectedVersion: current.version },
    });
    expect(moved.status).toBe(200);
    expect(moved.data.task.projectId).toBe(target.id);
    const start = () => server.webJson<StartTaskResponse>(path + "/start", admin.jar, { method: "POST", json: {} });
    const starts = await Promise.all([start(), start()]);
    expect(starts.map(r => r.status)).toEqual([200, 200]);
    expect(starts.map(r => r.data.changed).sort()).toEqual([false, true]);
    for (const result of starts) expect(result.data.task.version).toBe(moved.data.task.version + 1);

    const startAnchor = () => server.webJson<StartTaskResponse>(
      `/api/v1/tasks/${anchor.id}/start`, admin.jar, { method: "POST", json: {} });
    const pair = await Promise.all([startAnchor(), startAnchor()]);
    expect(pair.map(r => r.status)).toEqual([200, 200]);
    expect(pair.map(r => r.data.changed).sort()).toEqual([false, true]);
    for (const result of pair) expect(result.data.task.version).toBe(anchor.version + 1);
  });

  it("maintains Base62 COLLATE C sort_order, reorders without bumping version, and rebalances >48-char / equal keys under FOR UPDATE without deadlock", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("sort-admin@example.com", "Sort Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "sort-ws", name: "Sort WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    const proj = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Sort Board", visibility: "workspace" },
      })
    ).data.project;

    const t1 = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Task 1" },
      })
    ).data.task;
    const t2 = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Task 2" },
      })
    ).data.task;
    const t3 = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Task 3" },
      })
    ).data.task;

    expect(compareSortOrder(t1.sortOrder, t2.sortOrder)).toBeLessThan(0);
    expect(compareSortOrder(t2.sortOrder, t3.sortOrder)).toBeLessThan(0);

    // Move t3 between t1 and t2 -> sort-only moves preserve the content version
    const reorderMid = await server.webJson<TaskResponse>(
      `/api/v1/tasks/${t3.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(t3, t1, t2), beforeTaskId: t1.id, afterTaskId: t2.id } },
    );
    expect(reorderMid.status).toBe(200);
    expect(reorderMid.data.task.version).toBe(1);

    // The source is unchanged, but a sort-only move invalidated its anchor.
    const verifyOrdering = await guardRejectedWrite(db, taskTargets);
    const byAnchor = (body: object) => server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${t1.id}/reorder`, admin.jar, { method: "POST", json: body },
    );
    expect((await byAnchor({ ...taskReorderPreconditions(t1), beforeTaskId: t3.id })).status).toBe(400);
    await verifyOrdering();
    for (const body of [
      { ...taskReorderPreconditions(t1, t3), beforeTaskId: t3.id },
      { ...taskReorderPreconditions(t1, null, t3), afterTaskId: t3.id },
    ]) {
      const rejected = await byAnchor(body);
      expect(rejected.status).toBe(409);
      expect(rejected.data.error.code).toBe("VERSION_CONFLICT");
      await verifyOrdering();
    }
    const listMid = (
      await server.webJson<TaskListResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar)
    ).data.tasks;
    expect(listMid.map((t) => t.id)).toEqual([t1.id, t3.id, t2.id]);
    expect(listMid.every((t) => t.version === 1)).toBe(true);

    // A successful reorder must also invalidate a conditional drag from the old list.
    const reorderPath = `/api/v1/tasks/${t3.id}/reorder`;
    for (const invalid of [null, 123, "not-an-instant"]) {
      const rejected = await server.webJson<ApiErrorResponse>(reorderPath, admin.jar, {
        method: "POST", json: { ...taskReorderPreconditions(t3, null, t1), afterTaskId: t1.id, expectedUpdatedAt: invalid },
      });
      expect(rejected.status).toBe(400);
      await verifyOrdering();
    }
    const stale = await server.webJson<ApiErrorResponse>(reorderPath, admin.jar, {
      method: "POST", json: { ...taskReorderPreconditions(t3, null, t1), afterTaskId: t1.id, expectedUpdatedAt: t3.updatedAt },
    });
    expect(stale.status).toBe(409);
    expect(stale.data.error.code).toBe("VERSION_CONFLICT");

    await verifyOrdering();
    // Check PostgreSQL COLLATE "C" / SQLite BINARY behavior across case ('Zz' < 'a0')
    await db.kysely
      .updateTable("tasks")
      .set({ sort_order: "Zz" })
      .where("id", "=", t2.id)
      .execute();
    const listCollated = (
      await server.webJson<TaskListResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar)
    ).data.tasks;
    expect(listCollated.map((t) => t.id)).toEqual([t2.id, t1.id, t3.id]);

    // Force identical adjacent sort_order AND >48-char sort_order -> reorder MUST immediately rebalance with version remaining 1
    await db.kysely
      .updateTable("tasks")
      .set({ sort_order: "a0V" })
      .where("id", "in", [t1.id, t2.id])
      .execute();

    const snapshot = async () => {
      const rows = (await server.webJson<TaskListResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar)).data.tasks;
      return [t1, t2, t3].map(task => rows.find(row => row.id === task.id)!) as [typeof t1, typeof t2, typeof t3];
    };
    const [equal1, equal2, equal3] = await snapshot();
    const reorderEqual = await server.webJson<TaskResponse>(
      `/api/v1/tasks/${t3.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(equal3, equal1, equal2), beforeTaskId: t1.id, afterTaskId: t2.id } },
    );
    expect(reorderEqual.status).toBe(200);
    expect(reorderEqual.data.task.version).toBe(1);

    const afterRebalance = (
      await server.webJson<TaskListResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar)
    ).data.tasks;
    expect(afterRebalance.every((t) => t.version === 1)).toBe(true);
    expect(new Set(afterRebalance.map((t) => t.sortOrder)).size).toBe(3);

    // Exceed max length (>48 chars) -> rebalance triggers and shortens keys without advancing version
    await db.kysely
      .updateTable("tasks")
      .set({ sort_order: "a0" + "V".repeat(48) })
      .where("id", "=", t1.id)
      .execute();
    await db.kysely
      .updateTable("tasks")
      .set({ sort_order: "a0" + "V".repeat(49) })
      .where("id", "=", t2.id)
      .execute();

    const [long1, long2, long3] = await snapshot();
    const rebalanceLong = await server.webJson<TaskResponse>(
      `/api/v1/tasks/${t3.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(long3, long1, long2), beforeTaskId: t1.id, afterTaskId: t2.id } },
    );
    expect(rebalanceLong.status).toBe(200);
    expect(rebalanceLong.data.task.sortOrder.length).toBeLessThanOrEqual(4);
    expect(rebalanceLong.data.task.version).toBe(1);

    // Competing conditional writes after a rebalance have exactly one winner.
    const [fresh1, fresh2] = await snapshot();
    const competing = await Promise.all([t1.id, t2.id].map((afterTaskId) =>
      server.webJson(reorderPath, admin.jar, {
        method: "POST", json: { ...taskReorderPreconditions(rebalanceLong.data.task, null, afterTaskId === t1.id ? fresh1 : fresh2), afterTaskId, expectedUpdatedAt: rebalanceLong.data.task.updatedAt },
      }),
    ));
    expect(competing.map((res) => res.status).sort()).toEqual([200, 409]);

    // Subtasks keep their own sibling sort_order distinct from top-level tasks
    const sub1 = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Sub 1", parentTaskId: t1.id },
      })
    ).data.task;
    const sub2 = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Sub 2", parentTaskId: t1.id },
      })
    ).data.task;
    const reorderSub = await server.webJson<TaskResponse>(
      `/api/v1/tasks/${sub2.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(sub2, null, sub1), beforeTaskId: null, afterTaskId: sub1.id } },
    );
    expect(reorderSub.status).toBe(200);

    // Mixed explicit (inheritParentProject: false) and inherited siblings stay sorted by (sortOrder, id) on REST reload
    const subExplicit = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Sub Explicit", parentTaskId: t1.id, inheritParentProject: false },
      })
    ).data.task;
    const subInheritedAfter = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Sub Inherited", parentTaskId: t1.id, inheritParentProject: true },
      })
    ).data.task;
    const reorderMixed = await server.webJson<TaskResponse>(
      `/api/v1/tasks/${subInheritedAfter.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(subInheritedAfter, null, reorderSub.data.task), beforeTaskId: null, afterTaskId: sub2.id } },
    );
    expect(reorderMixed.status).toBe(200);
    const listMixed = (
      await server.webJson<TaskListResponse>(`/api/v1/projects/${proj.id}/tasks`, admin.jar)
    ).data.tasks.filter((t) => t.parentTaskId === t1.id);
    expect(listMixed.map((t) => t.id)).toEqual([
      subInheritedAfter.id,
      sub2.id,
      sub1.id,
      subExplicit.id,
    ]);

    // Cross-scope neighbor rejected cleanly (400)
    const crossScope = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${sub2.id}/reorder`,
      admin.jar,
      { method: "POST", json: { ...taskReorderPreconditions(reorderSub.data.task, t1), beforeTaskId: t1.id, afterTaskId: null } },
    );
    expect(crossScope.status).toBe(400);

    // Concurrent forced rebalances must complete cleanly without deadlocks (40P01) or errors
    await db.kysely
      .updateTable("tasks")
      .set({ sort_order: "a0V" })
      .where("id", "in", [t1.id, t2.id])
      .execute();
    const [race1, race2, race3] = await snapshot();
    const [conc1, conc2] = await Promise.all([
      server.webJson<TaskResponse>(`/api/v1/tasks/${t3.id}/reorder`, admin.jar, {
        method: "POST",
        json: { ...taskReorderPreconditions(race3, race1, race2), beforeTaskId: t1.id, afterTaskId: t2.id },
      }),
      server.webJson<TaskResponse>(`/api/v1/tasks/${t3.id}/reorder`, admin.jar, {
        method: "POST",
        json: { ...taskReorderPreconditions(race3, null, race1), beforeTaskId: null, afterTaskId: t1.id },
      }),
    ]);
    expect([conc1.status, conc2.status].sort()).toEqual([200, 409]);

    // Reject { beforeTaskId: null, afterTaskId: null } (400)
    const emptyReorder = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${t3.id}/reorder`,
      admin.jar,
      { method: "POST", json: { beforeTaskId: null, afterTaskId: null } },
    );
    expect(emptyReorder.status).toBe(400);

    // Mutual sibling reorders referencing each other concurrently must not deadlock
    const [mut1, mut2] = await snapshot();
    const [mutual1, mutual2] = await Promise.all([
      server.webJson<TaskResponse>(`/api/v1/tasks/${t1.id}/reorder`, admin.jar, {
        method: "POST",
        json: { ...taskReorderPreconditions(mut1, mut2), beforeTaskId: t2.id, afterTaskId: null },
      }),
      server.webJson<TaskResponse>(`/api/v1/tasks/${t2.id}/reorder`, admin.jar, {
        method: "POST",
        json: { ...taskReorderPreconditions(mut2, mut1), beforeTaskId: t1.id, afterTaskId: null },
      }),
    ]);
    expect([mutual1.status, mutual2.status].sort()).toEqual([200, 409]);

    // Cross-project unreadable subtask sharing parentTaskId must be rejected (400) when used as neighbor
    const memberUser = await server.signUpUser("sort-member@example.com", "Sort Member");
    await db.uow.run(async (r) => {
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: memberUser.userId,
        role: "member",
        createdAt: new Date().toISOString(),
      });
    });
    const privProj = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Secret Subtask Project", visibility: "private" },
      })
    ).data.project;
    const privSub = await db.uow.run((r) =>
      r.tasks.create({
        id: server.ids.next("tsk"),
        workspaceId: wksId,
        projectId: privProj.id,
        parentTaskId: t1.id,
        statusId: null,
        title: "Private Child",
        description: "",
        assigneeId: null,
        createdBy: admin.userId,
        dueOn: null,
        position: 0,
        sortOrder: "a5",
        createdAt: new Date().toISOString(),
      }),
    );
    const crossPrivateNeighbor = await server.webJson<ApiErrorResponse>(
      `/api/v1/tasks/${sub1.id}/reorder`,
      memberUser.jar,
      { method: "POST", json: { ...taskReorderPreconditions(sub1, privSub), beforeTaskId: privSub.id, afterTaskId: null } },
    );
    expect(crossPrivateNeighbor.status).toBe(400);
  });

  it("validates workspace_settings.timezone (default Asia/Tokyo, accepts IANA, rejects invalid) and SSE v2 cursor / epoch rotation", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("tz-admin@example.com", "TZ Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "tz-ws", name: "TZ WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    const initial = await server.webJson<WorkspaceSettingsResponse>(
      `/api/v1/workspaces/${wksId}/settings`,
      admin.jar,
    );
    expect(initial.status).toBe(200);
    expect(initial.data.settings.timezone).toBe("Asia/Tokyo");

    const invalidTz = await server.webJson<ApiErrorResponse>(
      `/api/v1/workspaces/${wksId}/settings`,
      admin.jar,
      { method: "PATCH", json: { timezone: "Mars/Phobos" } },
    );
    expect(invalidTz.status).toBe(400);

    const bareOffsetTz = await server.webJson<ApiErrorResponse>(
      `/api/v1/workspaces/${wksId}/settings`,
      admin.jar,
      { method: "PATCH", json: { timezone: "+09:00" } },
    );
    expect(bareOffsetTz.status).toBe(400);

    const updated = await server.webJson<WorkspaceSettingsResponse>(
      `/api/v1/workspaces/${wksId}/settings`,
      admin.jar,
      { method: "PATCH", json: { expectedUpdatedAt: initial.data.settings.updatedAt, timezone: "UTC" } },
    );
    expect(updated.status).toBe(200);
    expect(updated.data.settings.timezone).toBe("UTC");

    // SSE cursor v2 format + v1 fallback to resync + rotated epoch resync
    const sseReady = await connectSseClient(
      `${server.baseURL}/api/v1/workspaces/${wksId}/events`,
      { jar: admin.jar },
    );
    const readyFrame = await sseReady.stream.waitForFrame((f) => f.event === "ready", "ready");
    const v2Cursor = (readyFrame.data as RealtimeReadyEventDto).cursor;
    expect(v2Cursor.startsWith("v2:")).toBe(true);
    sseReady.stream.close();

    // Legacy v1 cursor -> resync (cursor_invalid)
    const v1Sse = await connectSseClient(
      `${server.baseURL}/api/v1/workspaces/${wksId}/events`,
      { jar: admin.jar, lastEventId: `v1:sq:${wksId}:0` },
    );
    const v1Resync = await v1Sse.stream.waitForFrame((f) => f.event === "resync", "v1 resync");
    expect((v1Resync.data as RealtimeResyncEventDto).reason).toBe("cursor_invalid");
    v1Sse.stream.close();

    // Rotate epoch (simulating prood restore finalize) -> stale v2 cursor gets resync (cursor_expired)
    await db.uow.run(async (repos) => {
      await repos.realtimeEvents.rotateEpoch(
        server.ids.next("epc"),
        new Date().toISOString(),
      );
    });
    const epochMismatchSse = await connectSseClient(
      `${server.baseURL}/api/v1/workspaces/${wksId}/events`,
      { jar: admin.jar, lastEventId: v2Cursor },
    );
    const epochResync = await epochMismatchSse.stream.waitForFrame(
      (f) => f.event === "resync",
      "epoch mismatch resync",
    );
    expect((epochResync.data as RealtimeResyncEventDto).reason).toBe("cursor_expired");
  });

  it("enforces outbox_events per-column FK rules (RESTRICT workspace, SET NULL project/actor + snapshot) and decoupled automation_deliveries", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const now = "2026-11-29T12:00:00.000Z";

    const wksId = ids.next("wks");
    const usrId = ids.next("usr");
    const prjId = ids.next("prj");
    const evtId = ids.next("evt");

    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "fk-ws", name: "FK WS", createdAt: now });
      await r.users.create({ id: usrId, email: "fk@example.com", displayName: "FK User", createdAt: now });
      await r.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: usrId,
        role: "admin",
        createdAt: now,
      });
      await r.projects.create({
        id: prjId,
        workspaceId: wksId,
        kind: "general",
        visibility: "workspace",
        name: "FK Proj",
        description: "",
        createdAt: now,
      });
      await r.outbox.append({
        id: ids.next("out"),
        eventId: evtId,
        schemaVersion: 1,
        workspaceId: wksId,
        projectId: prjId,
        eventType: "task.created",
        action: "task.create",
        outcome: "succeeded",
        actorUserId: usrId,
        actorType: "user",
        channel: "web",
        targetType: "task",
        targetId: ids.next("tsk"),
        reasonCode: null,
        payload: { workspaceId: wksId, projectId: prjId, actorUserId: usrId },
        occurredAt: now,
      });
      await r.automation.enqueue(
        {
          organization: wksId,
          project: prjId,
          event: evtId,
          rule: "r1",
          revision: 1,
          proposal: {
            delegate: usrId,
            delegation: 1,
            origin: usrId,
            task: ids.next("tsk"),
            version: 1,
            ancestry: [],
            cause: null,
            definition: {
              when: "manual",
              apply: false,
              reversible: false,
              ifUnassigned: false,
              action: { field: "assigneeId", value: usrId },
            },
            fields: { statusId: null, assigneeId: usrId },
          },
        },
        null,
      );
    });

    // 1. Deleting workspace is BLOCKED by ON DELETE RESTRICT while outbox_events exist
    await expect(
      db.kysely.deleteFrom("workspaces").where("id", "=", wksId).execute(),
    ).rejects.toThrow();

    // 2. Deleting outbox_events SUCCEEDS even while automation_deliveries references event_id (decoupled FK),
    // and automation.routed() still returns the delivery without crashing!
    await db.kysely.deleteFrom("outbox_events").where("event_id", "=", evtId).execute();
    const routedAfterOutboxPrune = await db.uow.run((r) =>
      r.automation.routed(prjId),
    );
    expect(routedAfterOutboxPrune).toHaveLength(1);
    expect(routedAfterOutboxPrune[0]?.delivery.event).toBe(evtId);

    // 3. Deleting project & user sets outbox_events.project_id / actor_user_id to NULL while preserving payload snapshot
    const evt2 = ids.next("evt");
    await db.uow.run((r) =>
      r.outbox.append({
        id: ids.next("out"),
        eventId: evt2,
        schemaVersion: 1,
        workspaceId: wksId,
        projectId: prjId,
        eventType: "project.updated",
        action: "project.update",
        outcome: "succeeded",
        actorUserId: usrId,
        actorType: "user",
        channel: "web",
        targetType: "project",
        targetId: prjId,
        reasonCode: null,
        payload: { workspaceId: wksId, projectId: prjId, actorUserId: usrId },
        occurredAt: now,
      }),
    );
    await db.kysely.deleteFrom("automation_deliveries").where("project_id", "=", prjId).execute();
    await db.kysely.deleteFrom("projects").where("id", "=", prjId).execute();
    await db.kysely.deleteFrom("users").where("id", "=", usrId).execute();

    const retainedOutbox = await db.uow.run((r) => r.outbox.listAll());
    const survived = retainedOutbox.find((e) => e.eventId === evt2);
    expect(survived).toBeTruthy();
    expect(survived?.workspaceId).toBe(wksId);
    expect(survived?.projectId).toBeNull();
    expect(survived?.actorUserId).toBeNull();
    expect(survived?.payload.projectId).toBe(prjId);
    expect(survived?.payload.actorUserId).toBe(usrId);

    // Verify outbox_events row count after project/user deletes
    const remainingOutboxRows = await db.kysely.selectFrom("outbox_events").select("id").execute();
    expect(remainingOutboxRows).toHaveLength(1);
  });

  it("enforces Sec-Fetch-Site, JSON Content-Type on mutating /api/v1/* routes, and baseline HTML CSP", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);
    const admin = await server.signUpUser("sec-admin@example.com", "Sec Admin");
    const wksId = server.ids.next("wks");
    await db.uow.run(async (r) => {
      const now = new Date().toISOString();
      await r.workspaces.create({ id: wksId, slug: "sec-ws", name: "Sec WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    // HTML baseline CSP
    const htmlRes = await fetch(`${server.baseURL}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toBe(
      "default-src 'self'; frame-ancestors 'none'",
    );

    // Cross-site mutating request blocked 403
    const crossSiteRes = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wksId}/projects`,
      {
        method: "POST",
        headers: {
          origin: server.baseURL,
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ name: "CSRF Blocked" }),
      },
    );
    expect(crossSiteRes.status).toBe(403);

    // Wrong Content-Type rejected 400
    const badCtRes = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wksId}/projects`,
      {
        method: "POST",
        headers: {
          origin: server.baseURL,
          cookie: admin.jar.toHeader(),
          "content-type": "text/plain",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ name: "Text Plain Blocked" }),
      },
    );
    expect(badCtRes.status).toBe(400);

    // Form-encoded body rejected 400
    const formRes = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wksId}/projects`,
      {
        method: "POST",
        headers: {
          origin: server.baseURL,
          cookie: admin.jar.toHeader(),
          "content-type": "application/x-www-form-urlencoded",
          "sec-fetch-site": "same-origin",
        },
        body: "name=FormBlocked",
      },
    );
    expect(formRes.status).toBe(400);

    // PATCH without Content-Type rejected 400
    const missingCtPatch = await fetch(
      `${server.baseURL}/api/v1/workspaces/${wksId}/settings`,
      {
        method: "PATCH",
        headers: {
          origin: server.baseURL,
          cookie: admin.jar.toHeader(),
          "sec-fetch-site": "same-origin",
        },
      },
    );
    expect(missingCtPatch.status).toBe(400);
  });

  it("soft-deletes complete subtrees deeper than 16 hops when inheritParentProject resets chain depth", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("deep-admin@example.com", "Deep Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "deep-ws", name: "Deep WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    const proj = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Deep Hierarchy Project", visibility: "workspace" },
      })
    ).data.project;

    const chainIds: string[] = [];
    let parentTaskId: string | null = null;
    for (let depth = 0; depth < 18; depth += 1) {
      const currentParentId: string | null = parentTaskId;
      const created: { status: number; data: TaskResponse } =
        await server.webJson<TaskResponse>(
          `/api/v1/projects/${proj.id}/tasks`,
          admin.jar,
          {
            method: "POST",
            json: {
              title: `Depth ${depth}`,
              ...(currentParentId ? { parentTaskId: currentParentId } : {}),
              ...(depth === 10 ? { inheritParentProject: false } : {}),
            },
          },
        );
      expect(created.status).toBe(201);
      const nextId: string = created.data.task.id;
      parentTaskId = nextId;
      chainIds.push(nextId);
    }

    const delRes = await server.webJson<DeleteTaskResponse>(
      `/api/v1/tasks/${chainIds[0]}?expectedVersion=1`,
      admin.jar,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(200);
    const batchId = delRes.data.deletedBatchId;

    // Every single descendant including depths 17 and 18 must return 404 and share deleted_batch_id
    for (const id of chainIds) {
      const readRes = await server.webJson<ApiErrorResponse>(
        `/api/v1/tasks/${id}`,
        admin.jar,
      );
      expect(readRes.status).toBe(404);
      const row = await db.uow.run((r) => r.tasks.findByIdIncludingDeleted(id as never));
      expect(row?.deletedAt).toBeTruthy();
      expect(row?.deletedBatchId).toBe(batchId);
    }
  });

  it("revalidates locked subtree in deleteTask so an explicit-project descendant moved concurrently is never deleted", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const server = await startTestHttpServer(db);

    const admin = await server.signUpUser("move-del-admin@example.com", "Move Del Admin");
    const wksId = server.ids.next("wks");
    const now = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({ id: wksId, slug: "move-del-ws", name: "Move Del WS", createdAt: now });
      await r.memberships.create({
        id: server.ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
    });

    const p1 = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Source Project", visibility: "workspace" },
      })
    ).data.project;
    const p2 = (
      await server.webJson<ProjectResponse>(`/api/v1/workspaces/${wksId}/projects`, admin.jar, {
        method: "POST",
        json: { name: "Destination Project", visibility: "workspace" },
      })
    ).data.project;

    const root = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${p1.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Root Task" },
      })
    ).data.task;
    const explicitChild = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${p1.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Explicit Child", parentTaskId: root.id, inheritParentProject: false },
      })
    ).data.task;
    const grandchild = (
      await server.webJson<TaskResponse>(`/api/v1/projects/${p1.id}/tasks`, admin.jar, {
        method: "POST",
        json: { title: "Inherited Grandchild", parentTaskId: explicitChild.id, inheritParentProject: true },
      })
    ).data.task;

    if (targetDb === "postgres") {
      // Deterministic PG interleaving:
      // tx1 updates explicitChild (moving it to p2 & clearing parent_task_id) and holds its row lock
      // while deleteTask(root) runs collectAllDescendantsInTx([root]) and blocks on explicitChild's row lock.
      // Once tx1 commits, deleteTask(root) wakes up with the updated row, revalidates reachability,
      // and must NOT delete explicitChild or grandchild.
      const db2 = ctx.openClient();
      let releaseTx1!: () => void;
      let tx1Done!: Promise<void>;
      const tx1Updated = new Promise<void>((resolveReady) => {
        const tx1Wait = new Promise<void>((resolveDone) => {
          releaseTx1 = resolveDone;
        });
        tx1Done = db2.kysely.transaction().execute(async (trx) => {
          await trx
            .updateTable("tasks")
            .set({
              project_id: p2.id,
              parent_task_id: null,
              updated_at: new Date().toISOString(),
            })
            .where("id", "=", explicitChild.id)
            .execute();
          resolveReady();
          await tx1Wait;
        });
      });

      await tx1Updated;
      const deletePromise = server.webJson<DeleteTaskResponse>(
        `/api/v1/tasks/${root.id}?expectedVersion=${root.version}`,
        admin.jar,
        { method: "DELETE" },
      );
      await new Promise((r) => setTimeout(r, 150));
      releaseTx1();
      await tx1Done;

      const delRes = await deletePromise;
      expect(delRes.status).toBe(200);
    } else {
      const [delRes, moveRes] = await Promise.all([
        server.webJson<DeleteTaskResponse>(`/api/v1/tasks/${root.id}?expectedVersion=${root.version}`, admin.jar, {
          method: "DELETE",
        }),
        server.webJson<TaskResponse>(`/api/v1/tasks/${explicitChild.id}/move`, admin.jar, {
          method: "POST",
          json: { projectId: p2.id, expectedVersion: explicitChild.version },
        }),
      ]);
      expect(delRes.status).toBe(200);
      if (moveRes.status !== 200) {
        // Move lost to delete: both must be deleted cleanly
        expect(moveRes.status).toBe(404);
        return;
      }
    }

    // Root is soft-deleted, while moved explicitChild and its grandchild stay alive in P2
    const rootRead = await server.webJson<ApiErrorResponse>(`/api/v1/tasks/${root.id}`, admin.jar);
    expect(rootRead.status).toBe(404);

    const childRead = await server.webJson<TaskResponse>(`/api/v1/tasks/${explicitChild.id}`, admin.jar);
    expect(childRead.status).toBe(200);
    expect(childRead.data.task.effectiveProjectId).toBe(p2.id);
    expect(childRead.data.task.parentTaskId).toBeNull();

    const grandchildRead = await server.webJson<TaskResponse>(`/api/v1/tasks/${grandchild.id}`, admin.jar);
    expect(grandchildRead.status).toBe(200);
    expect(grandchildRead.data.task.effectiveProjectId).toBe(p2.id);
  });
});
